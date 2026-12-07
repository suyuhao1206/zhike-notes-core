/**
 * 云函数 dashboardSummary
 * 首页聚合提速：1 次调用返回 今日复习概览 + 课程统计 + 最近 3 条笔记（不含正文）
 * 替代端侧串行 4~5 次查库，目标 < 300ms
 *
 * [H1 修复]: 全部查询强制归属当前调用者 OPENID，缺身份零查询直接拒绝；
 * 单次 where(and(...)) 组合归属与业务条件，杜绝双 .where() 静默覆盖；
 * notes 加 .field() 投影，出包不含正文。
 */
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

// [H1 修复防御]: 身份缺失时零查询、零上游调用直接拒绝，规避多租户越权
function requireCaller(ctx) {
  const { OPENID } = ctx
  if (typeof OPENID !== 'string' || !OPENID) {
    console.warn('[identity] missing_cloud_caller')
    throw new Error('AUTH_REQUIRED')
  }
  return OPENID
}

// [H1 修复防御]: 合并为单次 where(and(...))，避免链式 .where() 静默覆盖前序条件
function ownedCollection(name, ownerField, openId, predicate) {
  const owner = { [ownerField]: openId }
  return db.collection(name).where(
    predicate ? _.and([owner, predicate]) : owner
  )
}

// [M1 修复]: 统一到期口径 —— ISO 字符串与 Date 均兼容，脏日期按待复习处理
function duePredicate(nowMs) {
  return _.or([
    { nextReviewAt: _.exists(false) },
    { nextReviewAt: _.lte(new Date(nowMs).toISOString()) },
    { nextReviewAt: _.lte(new Date(nowMs)) }
  ])
}

exports.main = async (event, context) => {
  let openId
  try {
    openId = requireCaller(cloud.getWXContext())
  } catch (e) {
    return { ok: false, errorCode: 'AUTH_REQUIRED', error: '缺少调用者身份' }
  }

  const nowMs = Date.now()
  const now = new Date(nowMs)

  const [
    flashcardsDue,
    mistakesDue,
    courses,
    recentNotes,
    digestDocs
  ] = await Promise.all([
    // 到期闪卡数：排除 suspended / mastered，掌握后到期仍复习（间隔重复语义）
    ownedCollection('flashcards', '_openid', openId, _.and([
      duePredicate(nowMs),
      { mastered: _.neq(true) },
      { status: _.neq('suspended') }
    ]))
      .count()
      .catch(() => ({ total: 0 })),
    // 待攻克错题数（未修复即计入）
    ownedCollection('mistakes', '_openid', openId, { fixed: _.neq(true) })
      .count()
      .catch(() => ({ total: 0 })),
    // 全部课程（仅归属本用户）
    ownedCollection('courses', '_openid', openId).limit(100).get().catch(() => ({ data: [] })),
    // 最近 3 条笔记：仅投影标题/摘要等展示字段，绝不拉 content 正文
    ownedCollection('notes', '_openid', openId)
      .field({
        _id: true, id: true, title: true, summary: true,
        courseName: true, updateTime: true, createTime: true
      })
      .orderBy('updateTime', 'desc')
      .limit(3)
      .get()
      .catch(() => ({ data: [] })),
    // 今日复习包（studyHeartbeat 产物），统一以服务端写入的 ownerOpenId 过滤
    ownedCollection('daily_digest', 'ownerOpenId', openId)
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get()
      .catch(() => ({ data: [] }))
  ])

  const coursesList = (courses.data || []).map(c => ({
    _id: c._id,
    id: c.id,
    name: c.name,
    color: c.color || ''
  }))

  const recentNotesList = (recentNotes.data || []).map(n => ({
    _id: n._id,
    id: n.id,
    title: n.title || '',
    summary: (n.summary || '').slice(0, 120),
    courseName: n.courseName || '',
    updateTime: n.updateTime || n.createTime || ''
  }))

  const digest = digestDocs.data && digestDocs.data[0]

  // [H1 修复]: daily_digest 对齐服务端真实字段（read/reviewCards/mistakeAlerts），
  // 不再读取不存在的 completed/sections
  return {
    ok: true,
    data: {
      flashcardDue: flashcardsDue.total || 0,
      mistakeDue: mistakesDue.total || 0,
      courses: coursesList,
      recentNotes: recentNotesList,
      digest: digest ? {
        _id: digest._id,
        read: !!digest.read,
        reviewCards: digest.reviewCards || null,
        mistakeAlerts: digest.mistakeAlerts || null,
        learningDate: digest.learningDate || ''
      } : null,
      generatedAt: now.toISOString()
    }
  }
}
