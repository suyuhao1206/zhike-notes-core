/**
 * 错题诊断能力 (Mistake Diagnose Capability)
 * 闭环：错题 → 归因诊断 → 原笔记片段定位 → 同类变式题（1~2 道）
 * 快模型通道 + JSON Schema 确定性校验（不合法自动重试一次）
 */

const BaseCapability = require('./baseCapability')
const gatewayClient = require('../services/gatewayClient')
const { getKnowledgeHub } = require('../services/knowledgeHub')
const { buildSubjectPrompt } = require('../config/subjectSkills')

const RESPONSE_SCHEMA_KEYS = ['errorReason', 'fixStrategy', 'similarQuestions']

class MistakeDiagnoseCapability extends BaseCapability {
  getManifest() {
    return {
      name: 'mistake_diagnose',
      description: '错题归因诊断：错因分析 + 笔记溯源 + 变式训练',
      stages: ['locate', 'diagnose', 'variation', 'validate'],
      toolsUsed: ['rag'],
      cliAliases: ['mistake', 'md'],
      configDefaults: {
        temperature: 0.3,
        maxTokens: 1500
      }
    }
  }

  async run(context, eventBus) {
    try {
      const mistake = (context.metadata && context.metadata.mistake) || {}
      const courseId = (context.metadata && context.metadata.courseId) || ''

      // 1. 定位原笔记片段
      this.emitStage(eventBus, 'locate', '定位相关笔记片段...')
      let ragContext = ''
      let references = []
      try {
        const ragResult = await getKnowledgeHub().retrieve(
          mistake.question || context.userMessage,
          { courseId, topK: 3 }
        )
        if (ragResult.hit) {
          references = ragResult.snippets
          ragContext = ragResult.snippets.map(s => `[${s.index}] ${s.title}\n${s.content}`).join('\n\n')
        }
      } catch (e) {
        console.warn('[mistakeDiagnose] 笔记定位失败，跳过:', e.message)
      }

      // 2. 错因诊断 + 变式题（快模型通道：诊断 prompt 已注入"只输出 JSON"约束
      this.emitStage(eventBus, 'diagnose', '错因诊断中...')
      const subjectPrompt = buildSubjectPrompt(mistake.courseName || '')

      const buildPrompt = () => `请分析这道错题，并生成错题闭环数据。

${subjectPrompt}

课程资料片段：
${ragContext || '（无）'}

错题：
${mistake.question || ''}

学生答案：
${mistake.userAnswer || mistake.wrongAnswer || '无'}

正确答案：
${mistake.correctAnswer || mistake.answer || '无'}

解析：
${mistake.explanation || '无'}

要求只返回 JSON：
{
  "errorReason": "错误原因，指出概念/公式/审题/步骤中的具体问题",
  "fixStrategy": "下一次怎么避免",
  "reviewHint": "复习提醒话术",
  "referenceIndexes": [引用的资料片段编号，如 [1]],
  "similarQuestions": [
    { "question": "同类变式题（最多2道）", "answer": "答案", "explanation": "解析" }
  ]
}`

      const messages = [{ role: 'user', content: buildPrompt() }]

      this.emitStage(eventBus, 'variation', '生成变式训练题...')
      let analysis = await this.invokeWithSchemaRetry(messages, 1)

      // 3. 确定性校验失败重试一次后仍失败 → 结构化降级
      if (!analysis) {
        analysis = {
          errorReason: '可能是概念边界、题干关键词或公式条件没有对齐。',
          fixStrategy: '先回看对应笔记，再把题干条件、解题步骤和正确答案逐项对照。',
          reviewHint: '建议在明天进行第一次复习。',
          referenceIndexes: [],
          similarQuestions: [{
            question: `请围绕「${String(mistake.question || '').slice(0, 24)}」重新解释关键概念。`,
            answer: mistake.correctAnswer || '',
            explanation: '同类题用于检查是否真正理解原题所考知识点。'
          }]
        }
      }

      // 4. 变式题校验
      this.emitStage(eventBus, 'validate', '校验输出结构...')
      analysis.similarQuestions = (analysis.similarQuestions || [])
        .slice(0, 2)
        .map((item, index) => typeof item === 'string'
          ? { question: item, answer: '', explanation: '' }
          : {
              question: item.question || `同类题 ${index + 1}`,
              answer: item.answer || item.correctAnswer || '',
              explanation: item.explanation || item.analysis || ''
            })

      const content = [
        `错因：${analysis.errorReason}`,
        `对策：${analysis.fixStrategy}`,
        references.length ? `笔记依据：${analysis.referenceIndexes?.length
          ? analysis.referenceIndexes.map(i => `[${i}]`).join(' ')
          : references.map(r => `[${r.index}] ${r.title}`).join('、')}` : '',
        `变式题 ${analysis.similarQuestions.length} 道已生成`
      ].filter(Boolean).join('\n')

      context.addToHistory('assistant', content)

      return {
        success: true,
        content,
        metadata: {
          errorReason: analysis.errorReason,
          fixStrategy: analysis.fixStrategy,
          reviewHint: analysis.reviewHint,
          similarQuestions: analysis.similarQuestions,
          references
        }
      }
    } catch (error) {
      this.emitError(eventBus, error)
      throw error
    }
  }

  /**
   * 确定性 JSON Schema 校验：不合法自动重试一次
   */
  async invokeWithSchemaRetry(messages, retryCount) {
    try {
      const result = await gatewayClient.chatFast(messages, {
        temperature: 0.2,
        maxTokens: 1500,
        systemPrompt: '你是错题诊断老师，只输出可解析 JSON，不要 Markdown 代码块。'
      })
      const match = String(result.content || '').match(/\{[\s\S]*\}/)
      if (!match) throw new Error('NO_JSON')

      const parsed = JSON.parse(match[0])
      const missing = RESPONSE_SCHEMA_KEYS.filter(key => !(key in parsed))
      if (missing.length) throw new Error(`SCHEMA_MISSING: ${missing.join(',')}`)

      if (!Array.isArray(parsed.similarQuestions) || parsed.similarQuestions.length === 0) {
        throw new Error('SCHEMA_EMPTY_VARIATIONS')
      }

      return parsed
    } catch (error) {
      if (retryCount > 0) {
        console.warn('[mistakeDiagnose] Schema 校验失败，重试:', error.message)
        // 补一条纠错消息后重试
        const retryMessages = [
          ...messages,
          { role: 'assistant', content: '上一次输出不合规' },
          { role: 'user', content: '上次输出缺少必需字段或变式题为空。请严格按要求的 JSON 结构重新输出，必须包含 errorReason/fixStrategy/similarQuestions，且 similarQuestions 为 1~2 个对象的数组。只输出 JSON。' }
        ]
        return this.invokeWithSchemaRetry(retryMessages, retryCount - 1)
      }
      console.error('[mistakeDiagnose] 两次校验均失败:', error.message)
      return null
    }
  }
}

module.exports = MistakeDiagnoseCapability
