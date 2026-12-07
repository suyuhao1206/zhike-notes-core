/**
 * 云函数 aiGateway
 * 统一安全网关：密钥托管 + 快慢模型分流 + 主备容灾
 *
 * 支持的 action：
 *  - chat      文本对话/推理（payload: { channel, messages, temperature, maxTokens, systemPrompt }）
 *  - vision    板书/公式 OCR（payload: { imageBase64, mimeType, prompt }）
 *  - embedding 文本向量化（payload: { texts: [] }）
 *  - asr       语音转写（payload: { fileID 或 audioBase64, fileName }）
 *
 * 所有 API Key 均从云函数环境变量读取，端侧不再持有任何密钥。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

// ---------- [H1 修复] 归属校验与执行权认领 ----------
function requireCaller(ctx) {
  const { OPENID } = ctx
  if (typeof OPENID !== 'string' || !OPENID) {
    console.warn('[identity] missing_cloud_caller')
    throw new Error('AUTH_REQUIRED')
  }
  return OPENID
}

/**
 * [H1 修复防御]: 流式会话增量/终态写入统一走条件更新
 * （_id + _openid + executionId + status:'running'），
 * 已停止/已取消/丧失执行权的迟到回调命中 0 行并安全退出，不会覆盖终态。
 */
async function writeRunningSession(session, patch) {
  const result = await db.collection('ai_stream_sessions').where({
    _id: session.id,
    _openid: session.owner,
    executionId: session.executionId,
    status: 'running'
  }).update({ data: patch })
  if (result.stats && result.stats.updated === 1) return true
  console.info('[chat] session_write_skipped', session.executionId)
  return false
}

/**
 * [H1 修复]: 发起模型调用前校验会话归属并原子认领 executionId。
 * 会话必须存在且属于当前调用者；返回认领后的会话上下文，失败返回 null。
 */
async function claimStreamSession(streamDocId, openId) {
  if (!streamDocId) return null
  try {
    const doc = await db.collection('ai_stream_sessions').doc(streamDocId).get()
    // 兼容 wx-server-sdk 返回单文档对象（非数组）的情况
    const session = Array.isArray(doc.data) ? doc.data[0] : doc.data
    if (!session || session._openid !== openId) {
      console.warn('[chat] session_owner_mismatch', streamDocId)
      return null
    }
    const executionId = randomString(12)
    const claimed = await db.collection('ai_stream_sessions').where({
      _id: streamDocId,
      _openid: openId,
      status: _.nin(['done', 'error', 'stopped'])
    }).update({
      data: { executionId, status: 'running', updatedAt: db.serverDate() }
    })
    if (!(claimed.stats && claimed.stats.updated === 1)) return null
    return { id: streamDocId, owner: openId, executionId }
  } catch (e) {
    console.warn('[chat] session_claim_failed:', e.message)
    return null
  }
}

/**
 * [H1 修复]: async_tasks 回写统一带归属校验（仅允许更新属于当前调用者的任务）
 */
async function updateAsyncTask(taskId, patch, openId) {
  if (!taskId) return
  try {
    const where = openId
      ? { _id: taskId, _openid: openId }
      : { _id: taskId }
    await db.collection('async_tasks').where(where).update({
      data: { ...patch, updatedAt: db.serverDate() }
    })
  } catch (e) {
    console.warn('async_tasks 更新失败:', e.message)
  }
}

// ---------- 模型通道配置（环境变量托管） ----------
function env(key, fallback = '') {
  return process.env[key] || fallback
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function randomString(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let text = ''
  for (let i = 0; i < length; i++) {
    text += chars[Math.floor(Math.random() * chars.length)]
  }
  return text
}

// 快模型通道（意图路由/摘要/记忆提炼）与慢模型通道（DeepSolve/组卷/归因）
// 每个通道: [主路 openai-compatible, 备路 hunyuan(云开发内置)]
// 当前方案：快通道 glm-5.3-flash（低延迟），慢通道 kimi-k3.1-pro（强推理），
// 备选 deepseek-v4.1-flash（详见 README.md）
function buildChannels() {
  return {
    fast: {
      primary: {
        type: 'openai',
        baseUrl: env('FAST_MODEL_BASE_URL'),
        apiKey: env('FAST_MODEL_API_KEY'),
        model: env('FAST_MODEL_NAME', 'glm-5.3-flash')
      },
      fallback: {
        type: 'hunyuan',
        model: 'hunyuan-turbos-latest'
      },
      timeoutMs: 8000
    },
    slow: {
      primary: {
        type: 'openai',
        baseUrl: env('SLOW_MODEL_BASE_URL', env('FAST_MODEL_BASE_URL')),
        apiKey: env('SLOW_MODEL_API_KEY', env('FAST_MODEL_API_KEY')),
        model: env('SLOW_MODEL_NAME', 'kimi-k3.1-pro')
      },
      fallback: {
        type: 'hunyuan',
        model: 'hunyuan-turbos-latest'
      },
      timeoutMs: 30000
    }
  }
}

function visionConfig() {
  return {
    baseUrl: env('VISION_MODEL_BASE_URL', env('FAST_MODEL_BASE_URL')),
    apiKey: env('VISION_MODEL_API_KEY', env('FAST_MODEL_API_KEY')),
    // glm-5.3-flash 为多模态模型，未单独配置 VISION_* 时直接复用快模型通道识图
    model: env('VISION_MODEL_NAME', 'glm-5.3-flash')
  }
}

function embeddingConfig() {
  return {
    baseUrl: env('EMBEDDING_BASE_URL'),
    apiKey: env('EMBEDDING_API_KEY'),
    model: env('EMBEDDING_MODEL', 'text-embedding-3-small')
  }
}

function asrConfig() {
  // 密钥统一由云函数环境变量托管（XFYUN_APP_ID/XFYUN_API_KEY/XFYUN_API_SECRET），
  // 代码内不内置任何明文密钥；未配置时 asrTranscribe 会抛 ASR_NOT_CONFIGURED 明确报错
  return {
    // 讯飞星火「实时语音转写大模型」rtasr_llm（WebSocket 流式）
    appId: env('XFYUN_APP_ID'),
    apiKey: env('XFYUN_API_KEY'),
    apiSecret: env('XFYUN_API_SECRET'),
    wsBase: env('XFYUN_WS_BASE', 'wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1'),
    baseUrl: env('XFYUN_BASE_URL', 'http://spark-openapi.cn-huawei-1.xf-yun.com'),
    createPath: '/api/v1/voice-insight/create',
    taskPath: '/api/v1/voice-insight/tasks',
    modelCode: env('XFYUN_ASR_MODEL', 'xdeepseekv31')
  }
}

function cozeConfig() {
  return {
    token: env('COZE_PAT'),
    bots: {
      noteSummary: env('COZE_BOT_NOTE_SUMMARY'),
      qaAssistant: env('COZE_BOT_QA'),
      examGenerator: env('COZE_BOT_EXAM'),
      flashcardGen: env('COZE_BOT_FLASHCARD'),
      ocrVision: env('COZE_BOT_OCR')
    }
  }
}

// ---------- 通用 HTTP ----------
function httpRequest(url, options = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false
    const https = require('https')
    const http = require('http')
    const lib = url.startsWith('https') ? https : http
    const urlObj = new URL(url)
    const req = lib.request({
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'POST',
      headers: options.headers || {}
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ statusCode: res.statusCode, body })
      })
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      req.destroy(new Error('GATEWAY_TIMEOUT'))
      reject(new Error('GATEWAY_TIMEOUT'))
    }, timeoutMs)
    req.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    if (options.body) req.write(options.body)
    req.end()
  })
}

function isRetryable(status) {
  return status === 429 || status >= 500 || status === 0
}

// ---------- OpenAI 兼容通道 ----------
async function chatViaOpenAI(endpoint, messages, { temperature = 0.7, maxTokens = 2000 }, timeoutMs) {
  const body = JSON.stringify({
    model: endpoint.model,
    messages,
    temperature,
    max_completion_tokens: maxTokens
  })
  const res = await httpRequest(`${endpoint.baseUrl}/chat/completions`, {
    headers: {
      'Authorization': `Bearer ${endpoint.apiKey}`,
      'Content-Type': 'application/json'
    },
    body
  }, timeoutMs)

  if (res.statusCode !== 200) {
    const err = new Error(`UPSTREAM_${res.statusCode}`)
    err.retryable = isRetryable(res.statusCode)
    throw err
  }
  const data = JSON.parse(res.body)
  const choice = (data.choices || [])[0] || {}
  return {
    content: choice.message?.content || choice.message?.reasoning_content || '',
    model: data.model || endpoint.model
  }
}

// ---------- OpenAI 兼容通道 · SSE 流式（streamDocId 答疑提速） ----------
// 逐 delta 解析 SSE，onDelta(text) 节流回调；整体仍受 timeoutMs 硬约束
function chatViaOpenAIStream(endpoint, messages, { temperature = 0.7, maxTokens = 2000 }, timeoutMs, onDelta) {
  return new Promise((resolve, reject) => {
    const https = require('https')
    const urlObj = new URL(`${endpoint.baseUrl}/chat/completions`)
    const body = JSON.stringify({
      model: endpoint.model,
      messages,
      temperature,
      max_completion_tokens: maxTokens,
      stream: true
    })
    const req = https.request({
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${endpoint.apiKey}`,
        'Content-Type': 'application/json'
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        let errBody = ''
        res.on('data', c => { errBody += c })
        res.on('end', () => {
          const err = new Error(`UPSTREAM_${res.statusCode}`)
          err.retryable = isRetryable(res.statusCode)
          reject(err)
        })
        return
      }

      let buffer = ''
      let content = ''
      let reasoning = ''
      let finishReason = ''
      let modelName = endpoint.model
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        // SSE 事件以空行分隔；逐行解析 data: 前缀
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (payload === '[DONE]') continue
          try {
            const json = JSON.parse(payload)
            if (json.model) modelName = json.model
            const choice = json.choices && json.choices[0]
            if (choice && choice.finish_reason) finishReason = choice.finish_reason
            // [H7 修复]: 区分 reasoning_content（思考链）与最终 content，仅 content 进流式正文
            const delta = choice && choice.delta
            const piece = (delta && delta.content) || ''
            if (piece) {
              content += piece
              onDelta(piece)
            } else if (delta && delta.reasoning_content) {
              reasoning += delta.reasoning_content
            }
          } catch (e) { /* 非 JSON 行忽略 */ }
        }
      })
      res.on('end', () => {
        // [H7 修复防御]: 主路 content 为空时以 reasoning 兜底，避免正文丢失
        const finalText = content || reasoning
        if (finalText) {
          resolve({ content: finalText, model: modelName, finishReason })
        } else {
          reject(new Error('STREAM_EMPTY'))
        }
      })
      res.on('error', reject)
    })

    const hardTimer = setTimeout(() => {
      req.destroy(new Error('GATEWAY_TIMEOUT'))
    }, timeoutMs)
    req.on('error', (err) => { clearTimeout(hardTimer); reject(err) })
    req.on('close', () => clearTimeout(hardTimer))
    if (body) req.write(body)
    req.end()
  })
}

// ---------- 流式答疑编排：failover + streamDocId 节流写库 ----------
// 复用 chatWithFailover 的主/备/兜底链路；任一路命中即切换为流式回传。
// 写库节流 180ms（约等于 40~60 字一批），完成时写入终态 content。
async function chatWithStreaming(channelName, payload, openId) {
  const { streamDocId } = payload
  if (!streamDocId) return chatWithFailover(channelName, payload)

  // [H1 修复]: 先校验归属并原子认领执行权；认领失败直接抛错，不做任何模型调用
  const session = await claimStreamSession(streamDocId, openId)
  if (!session) throw new Error('STREAM_SESSION_CLAIM_FAILED')

  const channels = buildChannels()
  const channel = channels[channelName] || channels.fast
  const messages = payload.messages || []
  const options = { temperature: payload.temperature, maxTokens: payload.maxTokens }

  let pendingText = ''
  let lastFlush = 0
  // [H7 修复防御]: flushChain 串行写库 + finalized 标记，杜绝慢 flush 晚于 finalize 覆盖终态
  let flushChain = Promise.resolve()
  let finalized = false
  const flush = (force = false) => {
    if (!pendingText || finalized) return
    const now = Date.now()
    if (!force && now - lastFlush < 180) return
    const text = pendingText
    lastFlush = now
    flushChain = flushChain.then(async () => {
      if (finalized) return
      await writeRunningSession(session, { content: text, updatedAt: db.serverDate() })
    }).catch(e => console.warn('stream doc flush failed:', e.message))
  }
  const onDelta = (piece) => {
    pendingText += piece
    flush()
  }

  const finalize = async (result) => {
    try {
      await flushChain
      finalized = true
      await writeRunningSession(session, {
        status: 'done',
        content: result.content,
        citations: result.citations || [],
        refused: !!result.refused,
        model: result.model || '',
        updatedAt: db.serverDate()
      })
    } catch (e) {
      console.warn('stream doc finalize failed:', e.message)
    }
  }
  const fail = async (err) => {
    try {
      await flushChain
      finalized = true
      await writeRunningSession(session, {
        status: 'error',
        error: String(err.message || err).slice(0, 300),
        updatedAt: db.serverDate()
      })
    } catch (e) { /* ignore */ }
  }

  // 主路流式（stream:true 仅主路 openai 兼容通道支持）
  if (channel.primary && channel.primary.apiKey) {
    try {
      const result = await chatViaOpenAIStream(channel.primary, messages, options, channel.timeoutMs, onDelta)
      await flush(true)
      await finalize(result)
      return { ...result, channel: channelName, route: 'primary', streamed: true }
    } catch (error) {
      // 流式失败：已输出的增量文本保留，重置后走非流式容灾链路
      pendingText = ''
    }
  }

  // 备路 / 兜底：非流式，一次性终态写库
  try {
    const result = await chatWithFailover(channelName, payload)
    pendingText = result.content
    await flush(true)
    await finalize(result)
    return { ...result, streamed: true }
  } catch (error) {
    await fail(error)
    throw error
  }
}

// ---------- 微信云开发内置大模型通道（备路容灾，零外部 Key） ----------
// 已在云开发控制台开通：hy4-flash / hy4 / deepseek-v4.1-flash（生文）、
// hunyuan-turbos-vision-video（视频理解）、hy-mt2 系列（翻译）
//
// AI+ 扩展获取兼容层：wx-server-sdk 部分版本挂载 cloud.extend.AI；
// @cloudbase/node-sdk v3.x 提供 app.ai().createModel()。两者取其一。
let _cachedAI = null
function getCloudAI() {
  if (_cachedAI) return _cachedAI
  if (cloud.extend && cloud.extend.AI) {
    _cachedAI = cloud.extend.AI
    return _cachedAI
  }
  try {
    const nodeSdk = require('@cloudbase/node-sdk')
    const app = nodeSdk.init({ env: cloud.DYNAMIC_CURRENT_ENV })
    if (app && typeof app.ai === 'function') {
      _cachedAI = app.ai()
      return _cachedAI
    }
  } catch (e) {
    console.warn('node-sdk AI 通道初始化失败:', e.message)
  }
  throw new Error('CLOUD_AI_UNAVAILABLE')
}

function getAIModel(modelName) {
  return getCloudAI().createModel(modelName)
}

async function chatViaCloudAI(messages, { temperature = 0.7, maxTokens = 2000 }, model) {
  const modelObj = getAIModel(model)
  // node-sdk v3 的模型 API 为 generateText（返回 { text }），与 js-sdk 的 chatCompletion 不同
  const res = await modelObj.generateText({
    model,
    messages: messages.map(m => ({ role: m.role, content: m.content })),
    temperature,
    max_tokens: maxTokens
  })
  let content = ''
  if (typeof res === 'string') {
    content = res
  } else if (res && typeof res.text === 'string') {
    content = res.text
  } else if (res && res.choices && res.choices[0]) {
    content = res.choices[0].message?.content || res.choices[0].message?.reasoning_content || ''
  }
  if (!content) throw new Error('CLOUD_AI_EMPTY')
  return { content, model }
}

// 内置通道模型选择：快通道兜底用 hy4-flash（低延迟），慢通道兜底用 hy4（更强）
function cloudFallbackModel(channelName) {
  if (channelName === 'slow') {
    return env('CLOUD_FALLBACK_SLOW_MODEL', 'hy4')
  }
  return env('CLOUD_FALLBACK_FAST_MODEL', 'hy4-flash')
}

// ---------- 通道执行 + Failover ----------
async function chatWithFailover(channelName, payload) {
  const channels = buildChannels()
  const channel = channels[channelName] || channels.fast
  const messages = payload.messages || []
  const options = {
    temperature: payload.temperature,
    maxTokens: payload.maxTokens
  }

  const attempts = []
  // 主路
  if (channel.primary && channel.primary.apiKey) {
    try {
      const result = await chatViaOpenAI(channel.primary, messages, options, channel.timeoutMs)
      if (result.content) {
        return { ...result, channel: channelName, route: 'primary' }
      }
      attempts.push('primary_empty')
    } catch (error) {
      attempts.push(`primary: ${error.message}`)
      if (error.message === 'GATEWAY_TIMEOUT' || (error.retryable !== false)) {
        // 进入备路
      }
    }
  } else {
    attempts.push('primary_not_configured')
  }

  // 第二主路：同中转站备用模型（默认 deepseek-v4.1-flash），主路单模型故障时的首选容灾
  const backupModelName = env('BACKUP_MODEL_NAME', 'deepseek-v4.1-flash')
  if (backupModelName && channel.primary && channel.primary.apiKey) {
    try {
      const backupEndpoint = { ...channel.primary, model: backupModelName }
      const result = await chatViaOpenAI(backupEndpoint, messages, options, channel.timeoutMs)
      if (result.content) {
        return { ...result, channel: channelName, route: 'backup', model: backupModelName }
      }
      attempts.push('backup_empty')
    } catch (error) {
      attempts.push(`backup: ${error.message}`)
    }
  }

  // 末路：云开发内置大模型（零 Key；体验版环境可能未开放该路由，404 时记录日志即可）
  try {
    const result = await chatViaCloudAI(messages, options, cloudFallbackModel(channelName))
    if (result.content) {
      return { ...result, channel: channelName, route: 'fallback' }
    }
    attempts.push('fallback_empty')
  } catch (error) {
    attempts.push(`fallback: ${error.message}`)
  }

  throw new Error(`ALL_ROUTES_FAILED [${attempts.join(' | ')}]`)
}

// ---------- vision OCR ----------
async function visionOCR(payload) {
  const cfg = visionConfig()
  if (!cfg.apiKey) throw new Error('VISION_NOT_CONFIGURED')

  const body = JSON.stringify({
    model: cfg.model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: payload.prompt || '请识别图片中的文字、公式与图表信息' },
          {
            type: 'image_url',
            image_url: { url: `data:${payload.mimeType || 'image/jpeg'};base64,${payload.imageBase64}` }
          }
        ]
      }
    ]
  })

  const res = await httpRequest(`${cfg.baseUrl}/chat/completions`, {
    headers: {
      'Authorization': `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json'
    },
    body
  }, 30000)

  if (res.statusCode !== 200) throw new Error(`VISION_UPSTREAM_${res.statusCode}`)
  const data = JSON.parse(res.body)
  return { content: data.choices?.[0]?.message?.content || '', model: cfg.model }
}

// ---------- embedding ----------
async function embedTexts(payload) {
  const cfg = embeddingConfig()
  const texts = payload.texts || []
  if (!texts.length) return { embeddings: [] }

  if (cfg.apiKey && cfg.baseUrl) {
    try {
      const res = await httpRequest(`${cfg.baseUrl}/embeddings`, {
        headers: {
          'Authorization': `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model: cfg.model, input: texts })
      }, 15000)
      if (res.statusCode === 200) {
        const data = JSON.parse(res.body)
        const embeddings = (data.data || []).map(item => item.embedding)
        if (embeddings.length === texts.length) {
          return { embeddings, model: cfg.model }
        }
      }
    } catch (error) {
      console.warn('embedding upstream failed, degrade to local hash embedding:', error.message)
    }
  }

  // 降级：确定性哈希向量（保证检索链路可用）
  return { embeddings: texts.map(localHashEmbedding), model: 'local-hash-256' }
}

function localHashEmbedding(text) {
  const DIM = 256
  const vec = new Array(DIM).fill(0)
  const tokens = String(text || '').toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fa5]{2}/g) || []
  tokens.forEach(token => {
    let h = 0
    for (let i = 0; i < token.length; i++) {
      h = ((h * 31) + token.charCodeAt(i)) >>> 0
    }
    vec[h % DIM] += 1
  })
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1
  return vec.map(v => v / norm)
}

// ---------- ASR 语音转写（讯飞星火「语音分析 API」voice-insight，异步任务式） ----------
// 鉴权：标准 Spark HTTP URL 鉴权（https://www.xfyun.cn/doc/spark/http_url_authentication.html）
//   date(RFC1123 GMT) + host + request-line → HMAC-SHA256(apiSecret) → base64 → 再嵌入 authorization 后二次 base64
//   三参数 authorization/date/host 走 URL query。
/**
 * [M5 修复]: 拆分为短耗时异步任务（单次 <3s，端侧每 4s 轮询 asrPoll），
 * 不再在云函数内同步轮询 5 分钟撞超时墙。
 * asrCreateTask: 创建讯飞任务并在 async_tasks 登记 serverTaskId
 * asrPollTask: 轮询一次，Finish 时落终态并返回转写文本
 */

async function asrCreateTask(payload, openId) {
  const cfg = asrConfig()
  if (!cfg.appId || !cfg.apiKey || !cfg.apiSecret) throw new Error('ASR_NOT_CONFIGURED')
  if (!payload.fileID) throw new Error('ASR_NEED_FILE_ID(语音需先上传云存储)')

  await updateAsyncTask(payload.taskId, { status: 'processing', progress: 10, stepText: '上传音频完成' }, openId)
  const tempRes = await cloud.getTempFileURL({ fileList: [payload.fileID] })
  const audioUrl = tempRes.fileList && tempRes.fileList[0] && tempRes.fileList[0].tempFileURL
  if (!audioUrl) throw new Error('ASR_TEMP_URL_FAILED')

  const createBody = {
    taskType: 'audioFile',
    audioFileURL: audioUrl,
    modelCode: cfg.modelCode,
    subTasks: [
      {
        is_customize: true,
        name: '课堂笔记提取',
        customize_prompt: '请将${chat_content}中的课堂内容整理为：1.核心知识点；2.关键公式/定义；3.重点与易错点。',
        fields: [
          { name: 'key_points', desc: '核心知识点列表' },
          { name: 'formulas', desc: '关键公式与定义' },
          { name: 'highlights', desc: '重点与易错点' }
        ]
      }
    ]
  }

  const createRes = await sparkPost(cfg, cfg.createPath, 'POST', JSON.stringify(createBody), {
    'Content-Type': 'application/json'
  }, 30000)
  if (createRes.statusCode !== 200) throw new Error(`ASR_CREATE_${createRes.statusCode}: ${createRes.body.slice(0, 200)}`)
  const createData = JSON.parse(createRes.body)
  if (createData.code !== 0 || !createData.data || !createData.data.task_id) {
    throw new Error(`ASR_CREATE_FAIL: ${createData.message || JSON.stringify(createData).slice(0, 200)}`)
  }
  await updateAsyncTask(payload.taskId, {
    status: 'generating', progress: 30, stepText: '语音转写中', serverTaskId: createData.data.task_id
  }, openId)
  return { serverTaskId: createData.data.task_id }
}

async function asrPollTask(payload, openId) {
  const cfg = asrConfig()
  if (!cfg.appId || !cfg.apiKey || !cfg.apiSecret) throw new Error('ASR_NOT_CONFIGURED')
  const serverTaskId = payload.serverTaskId
  if (!serverTaskId) throw new Error('ASR_NEED_SERVER_TASK_ID')

  const pollRes = await sparkPost(cfg, `${cfg.taskPath}/${serverTaskId}`, 'GET', '', {}, 20000)
  if (pollRes.statusCode !== 200) throw new Error(`ASR_POLL_${pollRes.statusCode}`)
  const pollData = JSON.parse(pollRes.body)
  if (pollData.code !== 0 || !pollData.data) throw new Error(`ASR_POLL_FAIL: ${JSON.stringify(pollData).slice(0, 200)}`)

  const status = String(pollData.data.status || '')
  if (status === 'Finish') {
    const transcript = typeof pollData.data.content === 'string'
      ? pollData.data.content
      : JSON.stringify(pollData.data.content || '')
    const analysis = Array.isArray(pollData.data.sub_task_results)
      ? pollData.data.sub_task_results.map(t => t && t.result).filter(Boolean)
      : []
    await updateAsyncTask(payload.taskId, { status: 'done', progress: 80, stepText: '转写完成', serverTaskId }, openId)
    return { done: true, text: transcript.trim(), serverTaskId, analysis }
  }
  if (status === 'Error' || status === 'error') {
    throw new Error(`ASR_TASK_ERROR: ${JSON.stringify(pollData.data).slice(0, 200)}`)
  }
  await updateAsyncTask(payload.taskId, { status: 'generating', progress: 50, stepText: '语音转写中', serverTaskId }, openId)
  return { done: false, serverTaskId }
}

// 兼容旧 action='asr'：仅负责建任务并立即返回（真正结果由端侧轮询 asrPoll 获取）
async function asrTranscribe(payload, openId) {
  return asrCreateTask(payload, openId)
}

// Spark HTTP URL 鉴权请求：在 URL 上拼 authorization/date/host 三参数
function sparkPost(cfg, path, method, body, extraHeaders = {}, timeoutMs = 30000) {
  const crypto = require('crypto')
  const host = new URL(cfg.baseUrl).hostname
  const date = new Date().toUTCString()

  const signatureBase = `host: ${host}
date: ${date}
${method} ${path} HTTP/1.1`
  const signature = crypto.createHmac('sha256', cfg.apiSecret)
    .update(signatureBase, 'utf8')
    .digest('base64')
  const authorization = Buffer.from(
    // 官方 demo 使用双引号包裹值（文档写的单引号实测会被 401 拒绝）
    `api_key="${cfg.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
    'utf8'
  ).toString('base64')

  const query = new URLSearchParams({ authorization, date, host }).toString()
  return httpRequest(`${cfg.baseUrl}${path}?${query}`, {
    method,
    headers: extraHeaders,
    body: body || undefined
  }, timeoutMs)
}

// ---------- 实时语音转写大模型（rtasr_llm，WebSocket 流式） ----------
// 文档：https://www.xfyun.cn/doc/spark/asr_llm/rtasr_llm.html
// 签名：除 signature 外参数按名升序 → key/value 均 URL 编码 → k=v& 拼接去尾 →
//       HmacSHA1(apiSecret 为密钥) → Base64。参数与 signature 均拼在 WS URL query 上。
const RTASR_WS_BASE = 'wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1' // 兼容保留，实际取 cfg.wsBase

function rtasrSignedQuery(cfg, extra = {}) {
  const crypto = require('crypto')
  const params = {
    appId: cfg.appId,
    accessKeyId: cfg.apiKey,
    utc: xfyunLocalTime(),
    uuid: randomString(16),
    lang: 'autodialect',
    audio_encode: 'pcm_s16le',
    samplerate: '16000',
    pd: 'edu',
    eng_punc: '1',
    ...extra
  }
  const baseString = Object.keys(params)
    .filter(key => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
    .join('&')
  const signature = crypto.createHmac('sha1', cfg.apiSecret)
    .update(baseString, 'utf8')
    .digest('base64')
  const query = `${baseString}&signature=${encodeURIComponent(signature)}`
  return { query, uuid: params.uuid }
}

function xfyunLocalTime() {
  const now = new Date()
  const beijing = new Date(now.getTime() + (8 * 60 + now.getTimezoneOffset()) * 60000)
  const pad = v => String(v).padStart(2, '0')
  return `${beijing.getFullYear()}-${pad(beijing.getMonth() + 1)}-${pad(beijing.getDate())}T${pad(beijing.getHours())}:${pad(beijing.getMinutes())}:${pad(beijing.getSeconds())}+0800`
}

/**
 * 生产票据：云端完成签名，端侧拿临时 wss URL 直连（密钥不出端）
 * payload: { lang?, roleType? }
 * 返回 { url, uuid }
 */
function buildRtasrTicket(payload) {
  const cfg = asrConfig()
  if (!cfg.appId || !cfg.apiKey || !cfg.apiSecret) throw new Error('ASR_NOT_CONFIGURED')
  const extra = {}
  if (payload.lang) extra.lang = payload.lang
  if (payload.roleType) extra.role_type = String(payload.roleType)
  const { query, uuid } = rtasrSignedQuery(cfg, extra)
  return { url: `${cfg.wsBase}?${query}`, uuid }
}

/**
 * 探测：云函数内直连 WebSocket，验证 DNS/鉴权/握手
 * 预期：收到 action=started（code 0）→ 全通 ✅；error 帧 → 返回具体错误码定位问题
 */
async function rtasrProbe() {
  const cfg = asrConfig()
  if (!cfg.appId || !cfg.apiKey || !cfg.apiSecret) return { error: 'ASR_NOT_CONFIGURED' }

  const WebSocket = require('ws')
  const { query, uuid } = rtasrSignedQuery(cfg)
  const url = `${cfg.wsBase}?${query}`

  return new Promise(resolve => {
    const events = []
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      try { ws.close() } catch (e) { /* noop */ }
      resolve(result)
    }

    const ws = new WebSocket(url)
    const hardTimer = setTimeout(() => finish({ timeout: true, events }), 20000)

    ws.on('open', () => {
      events.push({ event: 'open' })
      // 发送 1 秒静音 PCM（16k/16bit 单声道），每 40ms 1280 字节
      const silence = Buffer.alloc(1280)
      let sent = 0
      const timer = setInterval(() => {
        try { ws.send(silence) } catch (e) { /* ignore */ }
        if (++sent >= 25) {
          clearInterval(timer)
          // 发送结束帧
          setTimeout(() => {
            try { ws.send(JSON.stringify({ end: true, sessionId: uuid })) } catch (e) { /* ignore */ }
          }, 400)
        }
      }, 40)
    })

    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString())
        events.push({ action: msg.action, code: msg.code, desc: msg.desc, msgType: msg.msg_type, resType: msg.res_type })
        if (msg.action === 'started') {
          events.push({ event: 'STARTED_OK' })
        }
        if (msg.action === 'error') {
          clearTimeout(hardTimer)
          finish({ ok: false, error: `WS_ERROR code=${msg.code} desc=${msg.desc}`, events })
        }
      } catch (e) {
        events.push({ event: 'binary_frame', bytes: raw.length })
      }
    })

    ws.on('close', (code) => {
      clearTimeout(hardTimer)
      const started = events.some(e => e.event === 'STARTED_OK')
      finish({
        ok: started,
        verdict: started ? 'DNS+鉴权+握手全部通过 ✅' : '未收到 started 帧',
        events: events.slice(0, 30)
      })
    })

    ws.on('unexpected-response', (req, res) => {
      clearTimeout(hardTimer)
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => finish({
        ok: false,
        error: `HANDSHAKE_HTTP_${res.statusCode}`,
        body: body.slice(0, 300),
        events
      }))
    })

    ws.on('error', err => {
      clearTimeout(hardTimer)
      finish({ ok: false, error: `WS_CLIENT_ERROR ${err.message}`, events })
    })
  })
}

// ---------- 视频理解（hunyuan-turbos-vision-video：录课视频 → 结构化笔记） ----------
async function videoUnderstand(payload) {
  let videoURL = payload.videoURL || ''
  if (!videoURL && payload.fileID) {
    // 云存储 fileID 换临时外链（视频模型需要可访问 URL）
    const tempRes = await cloud.getTempFileURL({ fileList: [payload.fileID] })
    videoURL = tempRes.fileList && tempRes.fileList[0] && tempRes.fileList[0].tempFileURL || ''
  }
  if (!videoURL) throw new Error('VIDEO_NO_URL')

  const modelObj = getAIModel(env('VIDEO_MODEL_NAME', 'hunyuan-turbos-vision-video'))
  const prompt = payload.prompt || '请将这段课程视频整理为学习笔记：1. 核心知识点清单；2. 关键公式/定义（原样保留）；3. 课堂重点与易错点；4. 适合出题的考点标注。'
  const reqPayload = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'video_url', video_url: { url: videoURL } },
          { type: 'text', text: prompt }
        ]
      }
    ],
    stream: false
  }
  // [M5 修复防御]: node-sdk v3 接口名为 generateText，兼容旧 js-sdk 的 chatCompletion
  const res = typeof modelObj.generateText === 'function'
    ? await modelObj.generateText(reqPayload)
    : await modelObj.chatCompletion(reqPayload)
  const content = (res && res.choices && res.choices[0] && res.choices[0].message?.content)
    || (res && typeof res.text === 'string' ? res.text : '')
    || (typeof res === 'string' ? res : '')
  if (!content) throw new Error('VIDEO_EMPTY')
  return { content, model: env('VIDEO_MODEL_NAME', 'hunyuan-turbos-vision-video') }
}

// ---------- 翻译（hy-mt2 系列，教育场景中英互译） ----------
async function translateText(payload) {
  const text = String(payload.text || '').trim()
  if (!text) throw new Error('TRANSLATE_NO_TEXT')

  const targetLang = payload.targetLang || 'zh' // zh | en
  const modelObj = getAIModel(env('TRANSLATE_MODEL_NAME', 'hy-mt2-lite'))
  const res = await modelObj.generateText({
    model: env('TRANSLATE_MODEL_NAME', 'hy-mt2-lite'),
    messages: [
      {
        role: 'system',
        content: targetLang === 'en'
          ? '你是学术翻译引擎，将中文译为英文。只输出译文，保留公式与专有名词规范写法，不加任何解释。'
          : '你是学术翻译引擎，将英文译为中文。只输出译文，保留公式与专有名词规范写法，术语首次出现可括注英文原文。'
      },
      { role: 'user', content: text.slice(0, 8000) }
    ]
  })
  const content = (typeof res === 'string' ? res : (res && res.text)) || ''
  if (!content) throw new Error('TRANSLATE_EMPTY')
  return { content, model: env('TRANSLATE_MODEL_NAME', 'hy-mt2-lite') }
}

// ---------- Coze Bot 转发（可选通道，环境变量未配置时明确报错） ----------
async function cozeBot(payload) {
  const cfg = cozeConfig()
  const botId = (cfg.bots || {})[payload.botType]
  if (!cfg.token || !botId) throw new Error('COZE_NOT_CONFIGURED')

  const res = await httpRequest('https://api.coze.cn/v3/chat', {
    headers: {
      'Authorization': `Bearer ${cfg.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      bot_id: botId,
      user_id: payload.userId || 'wx_miniprogram_user',
      additional_messages: [
        { role: 'user', content: payload.query, content_type: payload.contentType || 'text' }
      ],
      stream: false,
      auto_save_history: true
    })
  }, 60000)

  if (res.statusCode !== 200) throw new Error(`COZE_${res.statusCode}`)
  const data = JSON.parse(res.body).data || {}
  if (data.status === 'completed' && Array.isArray(data.messages)) {
    const aiMsg = data.messages.find(m => m.role === 'assistant' && m.content)
    if (aiMsg) return { content: aiMsg.content, model: `coze:${payload.botType}` }
  }
  if (data.id && data.conversation_id) {
    // 轮询补齐
    for (let i = 0; i < 20; i++) {
      await sleep(1500)
      const pollRes = await httpRequest(
        `https://api.coze.cn/v3/chat/retrieve?chat_id=${data.id}&conversation_id=${data.conversation_id}`,
        { method: 'GET', headers: { 'Authorization': `Bearer ${cfg.token}` } }, 15000)
      if (pollRes.statusCode !== 200) continue
      const pollData = JSON.parse(pollRes.body).data || {}
      if (pollData.status === 'completed') {
        const listRes = await httpRequest(
          `https://api.coze.cn/v3/chat/message/list?chat_id=${data.id}&conversation_id=${data.conversation_id}`,
          { method: 'GET', headers: { 'Authorization': `Bearer ${cfg.token}` } }, 15000)
        if (listRes.statusCode === 200) {
          const messages = JSON.parse(listRes.body).data || []
          const aiMsg = messages.find(m => m.role === 'assistant' && m.content)
          if (aiMsg) return { content: aiMsg.content, model: `coze:${payload.botType}` }
        }
      }
    }
  }
  throw new Error('COZE_EMPTY')
}

// ---------- 入口 ----------
exports.main = async (event, context) => {
  const { action, payload = {}, requestId } = event
  const startedAt = Date.now()

  // [H1 修复]: 所有 action 强制校验调用者身份，缺失直接拒绝（零查库、零上游调用）
  let openId
  try {
    openId = requireCaller(cloud.getWXContext())
  } catch (e) {
    return { ok: false, errorCode: 'AUTH_REQUIRED', error: '缺少调用者身份', requestId }
  }

  try {
    let result
    switch (action) {
      case 'chat':
        // streamDocId 存在时走流式编排（SSE + 180ms 节流写 ai_stream_sessions），
        // 否则保持原 failover 行为
        result = await chatWithStreaming(payload.channel || 'fast', payload, openId)
        break
      case 'vision':
        result = await visionOCR(payload)
        break
      case 'embedding':
        result = await embedTexts(payload)
        break
      case 'asr':
        result = await asrTranscribe(payload, openId)
        break
      case 'asrCreate':
        result = await asrCreateTask(payload, openId)
        break
      case 'asrPoll':
        result = await asrPollTask(payload, openId)
        break
      case 'asrWsProbe':
        result = await rtasrProbe()
        break
      case 'asrTicket':
        result = buildRtasrTicket(payload)
        break
      case 'video':
        result = await videoUnderstand(payload)
        break
      case 'translate':
        result = await translateText(payload)
        break
      case 'coze':
        result = await cozeBot(payload)
        break
      default:
        return { ok: false, error: `UNKNOWN_ACTION: ${action}`, requestId }
    }

    // 异步审计日志（不阻塞返回）
    try {
      db.collection('gateway_logs').add({
        data: {
          action,
          requestId: requestId || '',
          route: result.route || 'primary',
          model: result.model || '',
          durationMs: Date.now() - startedAt,
          ok: true,
          createdAt: db.serverDate()
        }
      }).catch(() => {})
    } catch (e) { /* 忽略日志失败 */ }

    return { ok: true, data: result, durationMs: Date.now() - startedAt, requestId }
  } catch (error) {
    try {
      db.collection('gateway_logs').add({
        data: {
          action,
          requestId: requestId || '',
          error: String(error.message || error).slice(0, 500),
          durationMs: Date.now() - startedAt,
          ok: false,
          createdAt: db.serverDate()
        }
      }).catch(() => {})
    } catch (e) { /* 忽略 */ }

    return { ok: false, error: String(error.message || error), requestId }
  }
}
