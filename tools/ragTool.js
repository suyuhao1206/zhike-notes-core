/**
 * RAG工具 (RAG Tool) — 重构版
 * 委托 KnowledgeHub 执行双源混合检索（关键词 ∥ 向量 → RRF），
 * 低置信度由代码层硬拒答，命中片段带 [n] 编号供模型引用。
 */

const BaseTool = require('./baseTool')
const { getKnowledgeHub } = require('../services/knowledgeHub')

class RAGTool extends BaseTool {
  getDefinition() {
    return {
      name: 'rag',
      description: '从课程知识库（官方考点+个人笔记）中混合检索相关片段，带引用编号；未覆盖时返回拒答标记',
      parameters: [
        {
          name: 'query',
          type: 'string',
          description: '搜索查询文本',
          required: true
        },
        {
          name: 'courseId',
          type: 'string',
          description: '课程ID，用于限定知识范围',
          required: false
        },
        {
          name: 'topK',
          type: 'number',
          description: '返回结果数量，默认5',
          required: false
        },
        {
          name: 'threshold',
          type: 'number',
          description: '融合分数硬阈值，默认0.55，低于则拒答',
          required: false
        }
      ]
    }
  }

  async execute(params) {
    const errors = this.validateParams(params)
    if (errors.length > 0) {
      throw new Error(`Parameter validation failed: ${errors.join(', ')}`)
    }

    const { query, courseId = '', topK = 5, threshold } = params

    try {
      const hub = getKnowledgeHub()
      const result = await hub.retrieve(query, { courseId, topK, refusalThreshold: threshold })

      if (!result.hit) {
        return {
          success: false,
          refused: true,
          content: result.refusalReason || '当前课程知识库未覆盖该知识点。',
          sources: [],
          metadata: { query, courseId }
        }
      }

      return {
        success: true,
        content: this.formatResults(result.snippets),
        sources: result.snippets.map(s => ({
          index: s.index,
          source: s.title,
          noteId: s.noteId,
          content: s.content,
          score: s.fusedScore,
          sourceType: s.sourceType
        })),
        metadata: {
          totalResults: result.snippets.length,
          query,
          courseId,
          fusedScores: result.fusedScores
        }
      }
    } catch (error) {
      console.error('RAG tool execution failed:', error)
      return {
        success: false,
        content: `知识库检索失败: ${error.message}`,
        sources: []
      }
    }
  }

  formatResults(snippets) {
    if (!snippets || snippets.length === 0) {
      return '当前课程知识库未覆盖该知识点。'
    }
    return snippets
      .map(s => `[${s.index}] ${s.title}（${s.sourceType}）\n${s.content}`)
      .join('\n\n')
  }
}

module.exports = RAGTool
