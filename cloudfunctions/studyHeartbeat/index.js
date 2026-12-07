/**
 * 云函数 studyHeartbeat — 学习心跳（源自 OpenClaw Heartbeat + HEARTBEAT_OK 思想）
 *
 * 定时触发器每日巡检：flashcards 与 mistakes 中 nextReviewAt <= now 的到期项。
 * - 无到期项或 24h 内已提醒 → HEARTBEAT_OK 静默退出（零大模型消耗）
 * - 错题积压 → 预生成「今日 3 分钟微复习包」写入 daily_digest 集合
 *
 * [M1 修复]:
 *   - 改按稳定游标分批巡检（20 条/批），按 ownerOpenId + 学习日幂等生成 daily_digest，
 *     消除全局 limit(50)/limit(20) 让后排用户饿死的问题
 *   - daily_digest 统一以 ownerOpenId 过滤（dashboardSummary 同口径）
 *   - 查库失败返回 PARTIAL/ERROR，不再静默吞错
 *   - 末尾自动清理 3 天前 ai_stream_sessions 与 30 天前 gateway_logs（前后端协同优化）
 *
 * 部署：上传后需在云开发控制台为其添加定时触发器（config.json 已内置，每日 08:00）
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

// 提醒静默窗口：24 小时内已生成过复习包则跳过
const SILENT_WINDOW_MS = 24 * 3600 * 1000
const BATCH = 20
const MAX_BATCHES = 50 // 单次执行上限，超出留待下次心跳（避免超时）

// [M1 修复]: 分批游标巡检，返回全部到期项与失败标记
async function scanDue(collection, predicate, maxBatches) {
  const docs = []
  let skip = 0
  try {
    for (let b = 0; b < maxBatches; b++) {
      const res = await db.collection(collection)
        .where(predicate)
        .skip(skip)
        .limit(BATCH)
        .get()
      const batch = res.data || []
      docs.push(...batch)
      if (batch.length < BATCH) break
      skip += BATCH
    }
    return { docs, failed: false }
  } catch (error) {
    console.warn(`[heartbeat] ${collection} 巡检失败:`, error.message)
    return { docs, failed: true }
  }
}

exports.main = async (event) => {
  const now = new Date()
  const nowISO = now.toISOString()
  const learningDate = nowISO.slice(0, 10)

  try {
    // 1. 分批巡检到期的 flashcards / mistakes（不再全局 50/20 上限饿死后排用户）
    const cardsScan = await scanDue('flashcards', _.and([
      { nextReviewAt: _.lte(nowISO) },
      { status: _.neq('suspended') }
    ]), MAX_BATCHES)
    const mistakesScan = await scanDue('mistakes', _.and([
      { nextReviewAt: _.lte(nowISO) },
      { fixed: _.neq(true) }
    ]), MAX_BATCHES)

    const dueCards = cardsScan.docs
    const dueMistakes = mistakesScan.docs

    // 2. HEARTBEAT_OK：无到期项 → 静默退出（仍执行日志清理）
    if (!dueCards.length && !dueMistakes.length) {
      const cleanup = await cleanupExpired()
      if (cardsScan.failed || mistakesScan.failed) {
        return { heartbeat: 'PARTIAL', checkedAt: nowISO, dueCards: 0, dueMistakes: 0, cleanup }
      }
      return { heartbeat: 'HEARTBEAT_OK', checkedAt: nowISO, dueCards: 0, dueMistakes: 0, cleanup }
    }

    // 3. 按用户分组（以 _openid 为准）
    const byUser = {}
    dueCards.forEach(card => {
      const uid = card._openid || card.userId || 'anonymous'
      ;(byUser[uid] = byUser[uid] || { cards: [], mistakes: [] }).cards.push(card)
    })
    dueMistakes.forEach(m => {
      const uid = m._openid || m.userId || 'anonymous'
      ;(byUser[uid] = byUser[uid] || { cards: [], mistakes: [] }).mistakes.push(m)
    })

    const digests = []
    let userFailures = 0
    for (const [uid, payload] of Object.entries(byUser)) {
      try {
        // [M1 修复]: 按 ownerOpenId + 学习日幂等生成（重复心跳不重复推送）
        const recent = await db.collection('daily_digest')
          .where({ ownerOpenId: uid, learningDate })
          .limit(1)
          .get()
        if (recent.data && recent.data.length) {
          continue // 今日已生成，静默
        }

        // 4. 预生成「今日 3 分钟微复习包」（确定性组装，零大模型消耗）
        const digest = {
          ownerOpenId: uid,   // [M1 修复]: 统一 ownerOpenId 归属（与 dashboardSummary 对齐）
          learningDate,
          date: learningDate,
          type: 'micro_review',
          title: '今日 3 分钟微复习包',
          reviewCards: payload.cards.slice(0, 5).map(card => ({
            id: card._id,
            question: card.question || card.front || '',
            answer: card.answer || card.back || '',
            courseId: card.courseId || '',
            courseName: card.courseName || ''
          })),
          mistakeAlerts: payload.mistakes.slice(0, 3).map(m => ({
            id: m._id,
            question: String(m.question || '').slice(0, 100),
            courseName: m.courseName || '',
            errorReason: m.errorReason || ''
          })),
          summary: buildSummary(payload.cards.length, payload.mistakes.length),
          createdAt: nowISO,
          read: false
        }

        const res = await db.collection('daily_digest').add({ data: digest })
        digests.push({ _id: res._id, ownerOpenId: uid })
      } catch (error) {
        userFailures++
        console.warn('daily_digest 生成失败:', uid, error.message)
      }
    }

    const cleanup = await cleanupExpired()

    return {
      heartbeat: userFailures > 0 ? 'PARTIAL' : 'DIGEST_GENERATED',
      checkedAt: nowISO,
      dueCards: dueCards.length,
      dueMistakes: dueMistakes.length,
      digestsGenerated: digests.length,
      cleanup
    }
  } catch (error) {
    console.error('studyHeartbeat 执行失败:', error)
    return { heartbeat: 'ERROR', error: String(error.message || error) }
  }
}

// [前后端协同优化]: 历史会话与日志自动清理（3 天前流式会话 / 30 天前网关日志）
// [T04 修复]: 使用 Date 对象并兼容 BSON Date 与历史 ISO 字符串两种 createdAt 类型
async function cleanupExpired() {
  const result = { sessionsRemoved: 0, logsRemoved: 0 }
  try {
    const sessionDeadline = new Date(Date.now() - 3 * 24 * 3600 * 1000)
    const sessions = await db.collection('ai_stream_sessions')
      .where(_.or([
        { createdAt: _.lt(sessionDeadline) },
        { createdAt: _.lt(sessionDeadline.toISOString()) }
      ]))
      .limit(100)
      .get()
    for (const doc of (sessions.data || [])) {
      await db.collection('ai_stream_sessions').doc(doc._id).remove().catch(() => {})
      result.sessionsRemoved++
    }
  } catch (error) {
    console.warn('[heartbeat] 会话清理失败:', error.message)
  }
  try {
    const logDeadline = new Date(Date.now() - 30 * 24 * 3600 * 1000)
    const logs = await db.collection('gateway_logs')
      .where(_.or([
        { createdAt: _.lt(logDeadline) },
        { createdAt: _.lt(logDeadline.toISOString()) }
      ]))
      .limit(100)
      .get()
    for (const doc of (logs.data || [])) {
      await db.collection('gateway_logs').doc(doc._id).remove().catch(() => {})
      result.logsRemoved++
    }
  } catch (error) {
    console.warn('[heartbeat] 日志清理失败:', error.message)
  }
  return result
}

function buildSummary(cardCount, mistakeCount) {
  const parts = []
  if (cardCount > 0) parts.push(`${cardCount} 张背诵卡片到期`)
  if (mistakeCount > 0) parts.push(`${mistakeCount} 道错题待巩固`)
  return `今日有${parts.join('、')}，预计 3 分钟完成第一轮复习。`
}
