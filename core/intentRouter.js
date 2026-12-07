/**
 * 意图路由器 (Intent Router)
 * 轻量级 LLM 意图识别 + 确定性关键词兜底：
 * - 优先调用快模型通道识别意图（带 1.2s 竞速超时）
 * - 超时/失败时降级为硬编码关键词匹配（绝不阻塞主流程）
 *
 * 输出意图 -> 能力映射：
 *   chat            溯源答疑（RAG）
 *   deep_solve      复杂推导（规划-检索-推导-验证）
 *   quiz_generation 智能组卷
 *   mistake_diagnose 错题归因
 */

const gatewayClient = require('../services/gatewayClient')

const INTENTS = ['chat', 'deep_solve', 'quiz_generation', 'mistake_diagnose']

// 确定性关键词兜底规则（按优先级排序）
const KEYWORD_RULES = [
  { intent: 'quiz_generation', keywords: ['出一份', '生成试卷', '组卷', '复习卷', '出题', '考一考', '测验', '试卷'] },
  { intent: 'mistake_diagnose', keywords: ['错题', '我做错了', '为什么错', '错因', '分析错题', '变式'] },
  { intent: 'deep_solve', keywords: ['推导', '证明', '求解', '解题', '怎么算', '计算', '为什么', '详细过程', '步骤'] },
  { intent: 'chat', keywords: [] }
]

class IntentRouter {
  /**
   * 路由意图
   * @param {string} message - 用户消息
   * @param {Object} hints - 附加线索 { activeCapability, hasAttachment, source }
   * @returns {Promise<{intent, confidence, router}>}
   */
  async route(message, hints = {}) {
    // 显式指定能力时直接尊重
    if (hints.activeCapability && INTENTS.includes(hints.activeCapability)) {
      return { intent: hints.activeCapability, confidence: 1, router: 'explicit' }
    }

    // LLM 竞速识别
    const llmResult = await this.routeByLLM(message)
    if (llmResult) return llmResult

    // 关键词兜底
    return this.routeByKeywords(message)
  }

  async routeByLLM(message) {
    try {
      const result = await Promise.race([
        gatewayClient.chatFast([
          {
            role: 'system',
            content: `你是意图分类器。把用户消息分类为以下意图之一，只输出意图名：
- chat：概念解释、知识点提问、一般答疑
- deep_solve：需要逐步推导、证明、计算求解的复杂题目
- quiz_generation：要求生成试卷、出题、测验
- mistake_diagnose：分析错题原因、要变式练习
只输出一个意图名，不要任何其他内容。`
          },
          { role: 'user', content: String(message || '').slice(0, 300) }
        ], { temperature: 0.1, maxTokens: 20 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('INTENT_TIMEOUT')), 1200))
      ])

      const intent = String(result.content || '').trim().toLowerCase()
      if (INTENTS.includes(intent)) {
        return { intent, confidence: 0.9, router: 'llm' }
      }
      return null
    } catch (error) {
      return null
    }
  }

  routeByKeywords(message) {
    const text = String(message || '')
    for (const rule of KEYWORD_RULES) {
      if (rule.keywords.some(keyword => text.includes(keyword))) {
        return { intent: rule.intent, confidence: 0.6, router: 'keyword' }
      }
    }
    return { intent: 'chat', confidence: 0.4, router: 'keyword' }
  }
}

let instance = null

function getIntentRouter() {
  if (!instance) {
    instance = new IntentRouter()
  }
  return instance
}

module.exports = {
  IntentRouter,
  getIntentRouter,
  INTENTS
}
