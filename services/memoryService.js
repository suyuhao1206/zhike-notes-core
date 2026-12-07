/**
 * 记忆服务 (Memory Service)
 * 四大云端记忆集合的统一读写：
 *  - user_profile  学习者画像（跨课程偏好 + 高频错因标签）——源自 Hermes USER.md
 *  - user_skills   错题自进化"解题锦囊"——源自 Hermes Self-Improving Skills
 *  - course_memory 课程提炼层（已学章节/高频公式/易混概念）——源自 OpenClaw Two-Tier Memory
 *  - qa_logs       跨会话答疑历史（供追问召回）
 *
 * 工程准则（源自 OpenClaw）：
 *  - 记忆故障绝不阻塞主回复：所有读取带 800ms 超时兜底，超时降级返回空。
 *  - 写时整理：新增笔记/答疑/攻克错题后异步触发提炼，不阻塞前台。
 */

const REFUSE_TIMEOUT = 800

// [T04 修复]: 写入记忆文档时附带 userId，与端侧 DB.list({ userId }) 查询对齐
const DB = require('../utils/db.js')

async function safeUserId() {
  try {
    const uid = await DB.getUserId()
    return DB.isValidOpenId(uid) ? uid : ''
  } catch (e) {
    return ''
  }
}

function safeDb() {
  if (!wx.cloud) return null
  try {
    return wx.cloud.database()
  } catch (e) {
    return null
  }
}

function withTimeout(promise, ms = REFUSE_TIMEOUT, fallback = null) {
  return Promise.race([
    promise,
    new Promise(resolve => setTimeout(() => resolve(fallback), ms))
  ])
}

class MemoryService {
  // ---------- user_profile ----------

  async getProfile() {
    const db = safeDb()
    if (!db) return null
    try {
      const res = await withTimeout(
        db.collection('user_profile').limit(1).get()
      )
      return (res && res.data && res.data[0]) || null
    } catch (e) {
      return null
    }
  }

  /**
   * 画像上下文注入（UnifiedContext 初始化时调用）
   * @returns {string} 形如「偏好：先看直觉类比再看严格证明；高频错因：常忘常数C」
   */
  async getProfileContext() {
    const profile = await this.getProfile()
    if (!profile) return ''
    const parts = []
    if (profile.preferences) parts.push(`学习偏好：${profile.preferences}`)
    if (Array.isArray(profile.errorTags) && profile.errorTags.length) {
      parts.push(`高频错因标签：${profile.errorTags.join('、')}`)
    }
    if (profile.goals) parts.push(`学习目标：${profile.goals}`)
    return parts.join('；')
  }

  /**
   * 更新画像（手动编辑或自动沉淀）
   */
  async saveProfile(patch) {
    const db = safeDb()
    if (!db) return null
    try {
      const existing = await this.getProfile()
      if (existing && existing._id) {
        await db.collection('user_profile').doc(existing._id).update({ data: patch })
        return { _id: existing._id, ...existing, ...patch }
      }
      const res = await db.collection('user_profile').add({ data: { ...patch, userId: await safeUserId(), createdAt: new Date().toISOString() } })
      return { _id: res._id, ...patch }
    } catch (e) {
      console.warn('[memory] 画像保存失败:', e.message)
      return null
    }
  }

  /**
   * 沉淀高频错因标签（错题入库时调用）
   */
  async appendErrorTag(tag) {
    if (!tag) return
    try {
      const profile = await this.getProfile()
      const tags = (profile && Array.isArray(profile.errorTags) ? profile.errorTags : [])
        .filter(t => t !== tag)
      tags.unshift(tag)
      await this.saveProfile({ errorTags: tags.slice(0, 10) })
    } catch (e) { /* 记忆失败不阻塞 */ }
  }

  // ---------- user_skills 解题锦囊 ----------

  async listSkills(courseName = '') {
    const db = safeDb()
    if (!db) return []
    try {
      const res = await withTimeout(
        courseName
          ? db.collection('user_skills').where({ courseName }).limit(20).get()
          : db.collection('user_skills').limit(20).get()
      )
      return (res && res.data) || []
    } catch (e) {
      return []
    }
  }

  /**
   * 攻克错题后提炼"解题锦囊"并写入 user_skills
   * @param {Object} mistake - 错题记录
   * @returns {Promise<Object|null>} 锦囊记录
   */
  async extractSkillFromMistake(mistake) {
    const gatewayClient = require('./gatewayClient')

    const query = `请将这道已掌握的错题提炼为一条结构化"个人解题锦囊"。

课程：${mistake.courseName || '未指定'}
题目：${mistake.question || ''}
正确答案：${mistake.correctAnswer || mistake.answer || ''}
解析：${mistake.explanation || '无'}

只返回 JSON：
{
  "title": "锦囊标题（题型一句话）",
  "pattern": "题型特征识别口诀",
  "keyMove": "核心破题口",
  "pitfall": "个人易错避坑点",
  "steps": ["标准解法第1步", "第2步", "第3步"]
}`

    let skill = null
    try {
      const result = await gatewayClient.chatFast([
        { role: 'user', content: query }
      ], { temperature: 0.3, maxTokens: 600 })
      const match = String(result.content || '').match(/\{[\s\S]*\}/)
      if (match) skill = JSON.parse(match[0])
    } catch (error) {
      console.warn('[memory] 锦囊提炼失败，使用本地降级:', error.message)
    }

    if (!skill) {
      // 确定性降级：不用模型也能沉淀结构
      skill = {
        title: `${String(mistake.question || '').slice(0, 18)}… 同类题型`,
        pattern: '该题考查的知识点与易错条件识别',
        keyMove: '对照笔记中对应结论/公式直接套用',
        pitfall: mistake.errorReason || '注意题干隐藏条件',
        steps: ['识别题型与考查知识点', '套用对应公式/定理', '代入验证答案']
      }
    }

    const record = {
      courseName: mistake.courseName || '',
      courseId: mistake.courseId || '',
      userId: await safeUserId(),
      sourceMistakeId: mistake._id || mistake.id || '',
      question: mistake.question || '',
      ...skill,
      steps: Array.isArray(skill.steps) ? skill.steps.slice(0, 5) : [],
      createdAt: new Date().toISOString()
    }

    const db = safeDb()
    if (!db) return record
    try {
      const res = await db.collection('user_skills').add({ data: record })
      record._id = res._id
      return record
    } catch (e) {
      console.warn('[memory] 锦囊入库失败:', e.message)
      return record
    }
  }

  /**
   * 组卷/答疑时检索相关锦囊并注入上下文
   */
  async getSkillsContext(courseName, keywords = []) {
    const skills = await this.listSkills(courseName)
    if (!skills.length) return ''
    const scored = skills.map(skill => {
      const text = `${skill.title}${skill.pattern}${skill.question || ''}`
      const hits = keywords.filter(kw => kw && text.includes(kw)).length
      return { skill, hits }
    }).sort((a, b) => b.hits - a.hits)

    return scored.slice(0, 3)
      .map(({ skill }) => `[锦囊] ${skill.title}\n破题口：${skill.keyMove || ''}\n避坑：${skill.pitfall || ''}`)
      .join('\n')
  }

  // ---------- course_memory 课程提炼层 ----------

  async getCourseMemory(courseId) {
    const db = safeDb()
    if (!db) return null
    try {
      const res = await withTimeout(
        db.collection('course_memory').where({ courseId: String(courseId) }).limit(1).get()
      )
      return (res && res.data && res.data[0]) || null
    } catch (e) {
      return null
    }
  }

  /**
   * 课程记忆上下文（800ms 超时兜底，超时降级跳过不阻塞回复）
   */
  async getCourseMemoryContext(courseId) {
    const memory = await this.getCourseMemory(courseId)
    if (!memory) return ''
    const parts = []
    if (memory.learnedChapters) parts.push(`已学章节：${memory.learnedChapters}`)
    if (memory.keyFormulas) parts.push(`高频公式：${memory.keyFormulas}`)
    if (memory.confusable) parts.push(`易混概念对照：${memory.confusable}`)
    return parts.join('；')
  }

  /**
   * 后台异步提炼课程记忆（写时整理）
   */
  async distillCourseMemory(courseId, courseName, recentNotesText) {
    const gatewayClient = require('./gatewayClient')

    const query = `请基于课程「${courseName || '未指定'}」的近期学习材料，提炼课程记忆。

近期材料摘要：
${String(recentNotesText || '').slice(0, 6000)}

只返回 JSON：
{
  "learnedChapters": "已覆盖章节，顿号分隔",
  "keyFormulas": "高频公式/定理清单",
  "confusable": "易混概念对照（A vs B：区别要点）"
}`

    try {
      const result = await gatewayClient.chatFast([
        { role: 'user', content: query }
      ], { temperature: 0.2, maxTokens: 600 })
      const match = String(result.content || '').match(/\{[\s\S]*\}/)
      if (!match) return null
      const distilled = JSON.parse(match[0])

      const db = safeDb()
      if (!db) return distilled
      const existing = await this.getCourseMemory(courseId)
      if (existing && existing._id) {
        await db.collection('course_memory').doc(existing._id).update({ data: distilled })
      } else {
        await db.collection('course_memory').add({
          data: { courseId: String(courseId || ''), courseName: courseName || '', userId: await safeUserId(), ...distilled, updatedAt: new Date().toISOString() }
        })
      }
      return distilled
    } catch (error) {
      console.warn('[memory] 课程记忆提炼失败（不阻塞）:', error.message)
      return null
    }
  }

  // ---------- qa_logs 跨会话历史 ----------

  /**
   * 同步本地答疑历史到云端（幂等，失败静默）
   */
  async logQA(entry) {
    const db = safeDb()
    if (!db) return
    try {
      await db.collection('qa_logs').add({
        data: {
          sessionId: entry.sessionId || '',
          noteId: entry.noteId || '',
          courseId: entry.courseId || '',
          question: String(entry.question || '').slice(0, 500),
          answer: String(entry.answer || '').slice(0, 2000),
          references: entry.references || [],
          createdAt: new Date().toISOString()
        }
      })
    } catch (e) { /* 静默 */ }
  }

  /**
   * 跨会话历史召回：检索与当前问题相关的历史问答
   */
  async recallHistory(question, { courseId = '', noteId = '', limit = 3 } = {}) {
    const db = safeDb()
    if (!db) return []
    try {
      const where = courseId ? { courseId: String(courseId) } : {}
      const res = await withTimeout(
        db.collection('qa_logs').where(where).orderBy('createdAt', 'desc').limit(50).get(),
        REFUSE_TIMEOUT + 700
      )
      const logs = (res && res.data) || []
      const tokens = String(question || '').toLowerCase()
      return logs
        .filter(log => String(log.noteId || '') !== String(noteId))
        .map(log => ({
          log,
          score: (log.question || '').split(/[\s，。？、]+/)
            .filter(seg => seg && tokens.includes(seg.toLowerCase())).length
        }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(item => `[历史问答] 问：${item.log.question}\n答：${String(item.log.answer || '').slice(0, 150)}`)
    } catch (e) {
      return []
    }
  }
}

let instance = null

function getMemoryService() {
  if (!instance) {
    instance = new MemoryService()
  }
  return instance
}

module.exports = {
  MemoryService,
  getMemoryService
}
