/**
 * 编排器 (Orchestrator)
 * 统一入口：意图路由 -> 能力调度 -> 工具编排，全程通过 EventBus 透出推理阶段
 */

const EventBus = require('./eventBus')
const ToolRegistry = require('./toolRegistry')
const CapabilityRegistry = require('./capabilityRegistry')
const { getIntentRouter } = require('./intentRouter')

class Orchestrator {
  constructor() {
    this.eventBus = new EventBus()
    this.toolRegistry = new ToolRegistry()
    this.capabilityRegistry = new CapabilityRegistry()
    this.intentRouter = getIntentRouter()
    this.initialized = false
  }

  /**
   * 初始化编排器
   */
  async init() {
    if (this.initialized) return

    await this.toolRegistry.loadTools()
    await this.capabilityRegistry.loadCapabilities()

    this.initialized = true
  }

  /**
   * 处理用户请求（完整编排流程）
   * @param {UnifiedContext} context - 统一上下文
   * @returns {Promise<Object>} 处理结果 { success, content, metadata }
   */
  async processRequest(context) {
    if (!this.initialized) {
      await this.init()
    }

    try {
      this.eventBus.emit('request:start', {
        sessionId: context.sessionId,
        message: context.userMessage
      })

      // 1. 意图路由（显式能力优先，LLM 识别次之，关键词兜底）
      let activeCapability = context.activeCapability
      if (!activeCapability) {
        this.eventBus.emit('stage', {
          capability: 'orchestrator',
          stage: 'routing',
          message: '识别意图中...'
        })
        const route = await this.intentRouter.route(context.userMessage, {
          hasAttachment: (context.attachments || []).length > 0
        })
        activeCapability = route.intent
        context.activeCapability = activeCapability
        context.metadata = context.metadata || {}
        context.metadata.intentRoute = route
        this.eventBus.emit('stage', {
          capability: 'orchestrator',
          stage: 'routed',
          message: `意图: ${activeCapability}（${route.router}, 置信度 ${route.confidence}）`
        })
      }

      // 2. 能力调度
      const result = await this.capabilityRegistry.execute(context, this.eventBus)

      this.eventBus.emit('request:complete', {
        sessionId: context.sessionId,
        result
      })

      return result
    } catch (error) {
      this.eventBus.emit('request:error', {
        sessionId: context.sessionId,
        error: error.message
      })
      throw error
    }
  }

  /**
   * 直接执行指定工具
   */
  async executeTool(toolName, params) {
    if (!this.initialized) {
      await this.init()
    }
    return this.toolRegistry.executeTool(toolName, params, this.eventBus)
  }

  /**
   * 注册事件监听器
   * @param {string} event - 事件名
   * @param {Function} callback - 回调函数
   */
  on(event, callback) {
    this.eventBus.on(event, callback)
  }

  off(event, callback) {
    this.eventBus.off(event, callback)
  }

  /**
   * 获取可用的工具列表
   */
  getAvailableTools() {
    return this.toolRegistry.getToolNames()
  }

  /**
   * 获取可用的能力列表
   */
  getAvailableCapabilities() {
    return this.capabilityRegistry.getCapabilityNames()
  }
}

let instance = null

function getOrchestrator() {
  if (!instance) {
    instance = new Orchestrator()
  }
  return instance
}

module.exports = {
  Orchestrator,
  getOrchestrator
}
