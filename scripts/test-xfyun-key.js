/**
 * 讯飞长语音转写 Key 存活测试（独立脚本，不依赖小程序环境）
 *
 * 原理：向 /v2/getResult 发送一个随机 orderId 的已签名请求。
 *   - 返回 code=100013（订单不存在）→ 说明 AppId/APIKey/APISecret 鉴权通过，Key 可用
 *   - 返回鉴权类错误（如 10105/11200 等）→ Key 已失效或套餐过期
 *
 * 运行：node scripts/test-xfyun-key.js
 */

const crypto = require('crypto')
const https = require('https')

// [L2 修复]: 明文密钥已移除 —— 改读环境变量 XFYUN_APP_ID / XFYUN_API_KEY / XFYUN_API_SECRET，
// 并请在讯飞控制台重置此前已暴露的旧凭证
const CONFIG = {
  appId: process.env.XFYUN_APP_ID || '',
  apiKey: process.env.XFYUN_API_KEY || '',
  apiSecret: process.env.XFYUN_API_SECRET || '',
  baseUrl: 'https://office-api-ist-dx.iflyaisol.com'
}

if (!CONFIG.appId || !CONFIG.apiKey || !CONFIG.apiSecret) {
  console.error('缺少环境变量：请设置 XFYUN_APP_ID / XFYUN_API_KEY / XFYUN_API_SECRET 后重试')
  process.exit(1)
}

function formatXfyunDateTime(date) {
  const pad = v => String(v).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}+0800`
}

function randomString(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let text = ''
  for (let i = 0; i < length; i++) {
    text += chars[Math.floor(Math.random() * chars.length)]
  }
  return text
}

// 与 api/api.js signXfyunRequest 完全一致：参数按 key 排序后 HMAC-SHA1 → Base64
function signXfyunRequest(apiSecret, params) {
  const baseString = Object.keys(params)
    .filter(key => key !== 'signature' && params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map(key => `${key}=${encodeURIComponent(String(params[key]))}`)
    .join('&')
  return crypto.createHmac('sha1', apiSecret).update(baseString).digest('base64')
}

function buildSignedQuery(params) {
  return Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&')
}

function post(urlPath, query, body, signature) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath + '?' + query, CONFIG.baseUrl)
    const headers = { 'Content-Type': 'application/json' }
    if (signature) headers.signature = signature
    const req = https.request({
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      family: 4,
      headers
    }, res => {
      let data = ''
      res.on('data', c => { data += c })
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }))
    })
    req.on('error', err => reject(new Error(`${err.message || '(空消息)'} code=${err.code || 'N/A'}`)))
    req.setTimeout(20000, () => { req.destroy(new Error('请求超时')) })
    req.write(body || '{}')
    req.end()
  })
}

async function main() {
  const signatureRandom = randomString(16)
  const orderId = `probe_${Date.now()}` // 随机订单号，仅用于鉴权探测

  const params = {
    accessKeyId: CONFIG.apiKey,
    dateTime: formatXfyunDateTime(new Date()),
    signatureRandom,
    orderId,
    resultType: 'transfer'
  }

  const signature = signXfyunRequest(CONFIG.apiSecret, params)
  const query = buildSignedQuery(params)

  console.log('探测讯飞长语音转写鉴权...')
  console.log(`  baseUrl : ${CONFIG.baseUrl}`)
  console.log(`  appId   : ${CONFIG.appId.slice(0, 3)}***`)
  console.log(`  apiKey  : ${CONFIG.apiKey.slice(0, 6)}***${CONFIG.apiKey.slice(-4)}`)

  let res
  try {
    // 与原代码一致：signature 放在请求头
    res = await post('/v2/getResult', query, '{}', signature)
  } catch (error) {
    console.error('\n❌ 网络请求失败:', error.message)
    console.error('   （可能是网络不通或域名不可达，与 Key 有效性无关）')
    process.exit(2)
  }

  console.log(`  HTTP ${res.statusCode}`)
  let payload
  try { payload = JSON.parse(res.body) } catch (e) { payload = null }

  if (!payload) {
    console.error('\n⚠️ 响应不是 JSON:', String(res.body).slice(0, 300))
    process.exit(2)
  }

  const code = String(payload.code || '')
  console.log(`  返回 code: ${code}`)
  console.log(`  descInfo: ${payload.descInfo || '(无)'}`)

  if (code === '000000') {
    console.log('\n✅ 鉴权通过（甚至返回了订单信息，意外但说明 Key 有效）')
    process.exit(0)
  }
  if (code === '100013') {
    console.log('\n✅ 鉴权通过！返回 100013（订单不存在）证明 AppId/APIKey/APISecret 有效，')
    console.log('   可以正式接入云函数 aiGateway 的 asr 通道。')
    process.exit(0)
  }

  console.log('\n❌ 鉴权未通过或服务不可用。常见错误码含义：')
  console.log('   10105=签名/APIKey 非法  11200=配额耗尽  11201=日限流')
  console.log('   10015=参数问题  11500=服务内部错误')
  console.log('   若为套餐过期，需到讯飞控制台（office-api-ist-dx 为讯飞办公转写服务）续费或换新 Key。')
  process.exit(1)
}

main()
