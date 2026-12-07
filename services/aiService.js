/**
 * AI服务 (AI Service) — 网关适配层（重构版）
 * 端侧不再持有任何密钥：所有模型调用统一转发至云函数 aiGateway。
 * - chat(): 默认快通道；options.channel === 'slow' 时走强推理通道
 * - getEmbeddings(): 云端向量化（网关内置本地哈希降级）
 * - transcribeAudio(): 云端讯飞转写
 * 保留原方法签名，兼容 capabilities/knowledge 层既有调用。
 */

const gatewayClient = require('./gatewayClient')

class AIService {
  constructor() {
    this.provider = 'gateway'
    this.config = {}
  }

  /**
   * 初始化服务（兼容旧调用，仅保留通道元数据）
   */
  init(config = {}) {
    this.config = {
      provider: 'gateway',
      gatewayFunction: (config.gateway && config.gateway.functionName) || 'aiGateway',
      ...config
    }
    this.provider = 'gateway'
  }

  isOpenAICompatibleProvider() {
    return false
  }

  /**
   * 聊天对话（统一走云端网关，密钥托管 + 主备容灾）
   * @param {Object} options - { messages, temperature, maxTokens, channel: 'fast'|'slow' }
   */
  async chat(options) {
    const {
      messages,
      temperature = 0.7,
      maxTokens = 2000,
      channel = 'fast'
    } = options

    const result = await gatewayClient.callGateway('chat', {
      channel,
      messages,
      temperature,
      maxTokens
    }, { timeoutMs: channel === 'slow' ? 90000 : 60000 })

    return {
      content: result.content,
      model: result.model,
      route: result.route,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    }
  }

  /**
   * 获取向量嵌入
   * @param {Array} texts - 文本数组
   */
  async getEmbeddings(texts, options = {}) {
    const result = await gatewayClient.embed(texts, options)
    return result.embeddings || []
  }

  /**
   * 语音转文字（云端转写，避免端侧超时断连）
   * @param {string} filePath - 本地音频路径（先上传云存储后传 fileID 更稳）
   * @param {Object} options - { fileID }
   */
  async transcribeAudio(filePath, options = {}) {
    const result = await gatewayClient.transcribe({
      fileID: options.fileID || '',
      audioBase64: options.audioBase64 || '',
      fileName: options.fileName || (filePath || '').split('/').pop() || 'record.mp3'
    }, options)
    return {
      text: result.text || '',
      duration: result.duration || 0
    }
  }

  /**
   * 流式聊天：网关通道暂不支持端侧流式，降级为整段返回
   */
  async *streamChat(options) {
    const result = await this.chat({ ...options, stream: false })
    yield result.content
  }
}

let instance = null

function getAIService() {
  if (!instance) {
    instance = new AIService()
  }
  return instance
}

module.exports = {
  AIService,
  getAIService
}
