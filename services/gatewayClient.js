/**
 * 网关客户端（端侧）
 * 端侧唯一允许的 AI 调用出口：全部转发至云函数 aiGateway，密钥不出端。
 */

let callSeq = 0

/**
 * 调用云端网关
 * @param {string} action - chat | vision | embedding | asr | coze
 * @param {Object} payload - 业务参数
 * @param {Object} options - { timeoutMs }
 * @returns {Promise<Object>} data（网关返回的 data 字段）
 */
function callGateway(action, payload = {}, options = {}) {
  const timeoutMs = options.timeoutMs || 60000
  const requestId = `req_${Date.now()}_${++callSeq}`

  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error(`网关请求超时（${action}）`))
      }
    }, timeoutMs)

    wx.cloud.callFunction({
      name: 'aiGateway',
      data: { action, payload, requestId },
      success: (res) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const result = res.result || {}
        if (result.ok) {
          resolve(result.data)
        } else {
          reject(new Error(result.error || '网关返回失败'))
        }
      },
      fail: (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(err.errMsg || '云函数调用失败'))
      }
    })
  })
}

/** 快模型通道：意图路由、摘要、记忆提炼 */
function chatFast(messages, options = {}) {
  return callGateway('chat', {
    channel: 'fast',
    // [修复防御]: 端侧把 systemPrompt 并入 messages 而非依赖透传——
    // 网关 chatWithFailover 只消费 messages/temperature/maxTokens，
    // 透传的 systemPrompt 会被静默丢弃，导致 JSON 输出约束失效（错题诊断重试变多）
    messages: options.systemPrompt
      ? [{ role: 'system', content: options.systemPrompt }, ...messages]
      : messages,
    temperature: options.temperature,
    maxTokens: options.maxTokens
  }, options)
}

/** 慢模型通道：DeepSolve 推导、组卷、错题归因 */
function chatSlow(messages, options = {}) {
  return callGateway('chat', {
    channel: 'slow',
    messages: options.systemPrompt
      ? [{ role: 'system', content: options.systemPrompt }, ...messages]
      : messages,
    temperature: options.temperature,
    maxTokens: options.maxTokens
  }, { timeoutMs: 90000, ...options })
}

/** 简单文本问答封装 */
async function chatText(userText, options = {}) {
  // systemPrompt 由 chatFast/chatSlow 内部统一并入 messages，此处不重复注入
  const messages = []
  if (Array.isArray(options.history)) {
    messages.push(...options.history)
  }
  messages.push({ role: 'user', content: userText })

  const result = await (options.channel === 'slow' ? chatSlow(messages, options) : chatFast(messages, options))
  return result.content
}

/** 文本向量化 */
function embed(texts, options = {}) {
  return callGateway('embedding', { texts }, { timeoutMs: 30000, ...options })
}

/** 图片 OCR */
function visionOCR(imageBase64, options = {}) {
  return callGateway('vision', {
    imageBase64,
    mimeType: options.mimeType || 'image/jpeg',
    prompt: options.prompt
  }, { timeoutMs: 45000, ...options })
}

/**
 * 语音转写
 * [M5 修复]: 拆分为 asrCreate + asrPoll 异步任务（单次云函数调用 <3s），
 * 端侧每 4s 轮询直至完成，不再依赖云函数内 5 分钟同步轮询（必撞 20s/60s 超时墙）。
 */
async function transcribe({ fileID, audioBase64, fileName }, options = {}) {
  const taskId = options.taskId || `asr_${Date.now()}`
  const createResult = await callGateway('asrCreate', { fileID, audioBase64, fileName, taskId }, { timeoutMs: 30000 })
  const serverTaskId = createResult && createResult.serverTaskId
  if (!serverTaskId) throw new Error('ASR_CREATE_NO_TASK_ID')

  const maxMs = options.maxPollMs || 10 * 60 * 1000
  const deadline = Date.now() + maxMs
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error('语音转写超时，请稍后在录音记录中重试')
    }
    await new Promise(resolve => setTimeout(resolve, 4000))
    const pollResult = await callGateway('asrPoll', { serverTaskId, taskId }, { timeoutMs: 30000 })
    if (pollResult && pollResult.done) {
      return {
        text: pollResult.text || '',
        analysis: pollResult.analysis || [],
        provider: 'xfyun-voice-insight'
      }
    }
  }
}

/** Coze Bot 转发 */
function cozeBot(botType, query, options = {}) {
  return callGateway('coze', {
    botType,
    query,
    contentType: options.contentType,
    userId: options.userId
  }, { timeoutMs: 90000, ...options })
}

/** 视频理解：录课视频 → 结构化学习笔记（云开发内置视频模型） */
function understandVideo({ fileID, videoURL }, options = {}) {
  return callGateway('video', { fileID, videoURL, prompt: options.prompt }, { timeoutMs: 300000, ...options })
}

/** 翻译：教育场景中英互译（云开发内置翻译模型） */
function translate(text, options = {}) {
  return callGateway('translate', {
    text,
    targetLang: options.targetLang || 'zh'
  }, { timeoutMs: 60000, ...options })
}

module.exports = {
  callGateway,
  chatFast,
  chatSlow,
  chatText,
  embed,
  visionOCR,
  transcribe,
  understandVideo,
  translate,
  cozeBot
}
