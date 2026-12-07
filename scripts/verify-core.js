/**
 * verify-core.js —— 首轮执行单轻量回归脚本（本地 Node mock，不打包进生产业务依赖）
 *
 * 用法：
 *   node scripts/verify-core.js --case=V01
 *   node scripts/verify-core.js --case=all   （含 V11 全量语法检查 + 复跑）
 *
 * 覆盖：V01（流式认领）、V03（DB 初始化/覆盖/分页）、V04（离线重放幂等）、
 *       V05（saveNote 三模式）、V06（知识库可见性）、V07（记忆闭环+心跳清理）、
 *       V08（录音复位/资源/后缀）、V09（云存储初始化/分批下载/幂等恢复）、
 *       V10（模块加载）、V11（全量语法 + 全量复跑）
 * V02 为真机/开发者工具端到端验证，不在本脚本范围。
 */

const path = require('path')
const fs = require('fs')
const Module = require('module')
const EventEmitter = require('events')

const ROOT = path.resolve(__dirname, '..')

// ==================== mock 云数据库 ====================

function tsOf(v) {
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'string' && !isNaN(Date.parse(v))) return Date.parse(v)
  return v
}

function evalCmd(fieldVal, cmd) {
  switch (cmd.__cmd) {
    case 'lt': return tsOf(fieldVal) < tsOf(cmd.value)
    case 'lte': return tsOf(fieldVal) <= tsOf(cmd.value)
    case 'gt': return tsOf(fieldVal) > tsOf(cmd.value)
    case 'gte': return tsOf(fieldVal) >= tsOf(cmd.value)
    case 'neq': return fieldVal !== cmd.value
    case 'nin': return !cmd.value.includes(fieldVal)
    default: throw new Error('UNSUPPORTED_CMD: ' + cmd.__cmd)
  }
}

function matchWhere(doc, cond) {
  if (!cond) return true
  if (cond.__cmd === 'or') return cond.conds.some(c => matchWhere(doc, c))
  if (cond.__cmd === 'and') return cond.conds.every(c => matchWhere(doc, c))
  return Object.entries(cond).every(([k, v]) => {
    if (v && typeof v === 'object' && v.__cmd) {
      if (v.__cmd === 'or') return v.conds.some(c => matchWhere(doc, c))
      if (v.__cmd === 'and') return v.conds.every(c => matchWhere(doc, c))
      return evalCmd(doc[k], v)
    }
    return doc[k] === v
  })
}

function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v))
}

function createCloudDb() {
  const stores = new Map()
  const getStore = (n) => {
    if (!stores.has(n)) stores.set(n, { docs: [] })
    return stores.get(n)
  }
  const db = {
    _stores: stores,
    _lastSetHasId: null, // 记录最近一次 doc().set 的 data 是否含 _id
    command: {
      lt: v => ({ __cmd: 'lt', value: v }),
      lte: v => ({ __cmd: 'lte', value: v }),
      gt: v => ({ __cmd: 'gt', value: v }),
      gte: v => ({ __cmd: 'gte', value: v }),
      neq: v => ({ __cmd: 'neq', value: v }),
      nin: (...vs) => ({ __cmd: 'nin', value: vs.flat() }),
      or: (...conds) => ({ __cmd: 'or', conds: conds.flat() }),
      and: (...conds) => ({ __cmd: 'and', conds: conds.flat() })
    },
    serverDate: () => new Date(),
    collection(name) {
      const store = getStore(name)
      const state = { cond: null, skip: 0, limit: undefined, orderBy: null }

      function finalize() {
        let docs = store.docs.filter(d => (state.cond ? matchWhere(d, state.cond) : true))
        if (state.orderBy) {
          const { field, order } = state.orderBy
          docs = [...docs].sort((a, b) => {
            const av = tsOf(a[field]); const bv = tsOf(b[field])
            const cmp = av > bv ? 1 : av < bv ? -1 : 0
            return order === 'asc' ? cmp : -cmp
          })
        }
        return docs
      }

      const builder = {
        get: async () => {
          let docs = finalize().slice(state.skip || 0)
          if (state.limit !== undefined) docs = docs.slice(0, state.limit)
          return { data: docs.map(clone) }
        },
        count: async () => ({ total: finalize().length }),
        update: async ({ data }) => {
          const matched = finalize()
          matched.forEach(d => Object.assign(d, clone(data)))
          return { stats: { updated: matched.length } }
        },
        remove: async () => {
          const matched = finalize()
          store.docs = store.docs.filter(d => !matched.includes(d))
          return { stats: { removed: matched.length } }
        }
      }
      const chain = {
        where: c => { state.cond = c; return chain },
        orderBy: (f, o) => { state.orderBy = { field: f, order: o }; return chain },
        skip: n => { state.skip = n; return chain },
        limit: n => { state.limit = n; return chain },
        get: builder.get,
        count: builder.count,
        update: builder.update,
        remove: builder.remove
      }

      const docApi = (id) => ({
        get: async () => {
          const d = store.docs.find(x => x._id === id)
          if (!d) throw new Error('document.get:fail document not exists')
          return { data: clone(d) }
        },
        set: async ({ data }) => {
          db._lastSetHasId = Object.prototype.hasOwnProperty.call(data || {}, '_id')
          if (db._lastSetHasId) throw new Error('doc().set data must not contain _id')
          const idx = store.docs.findIndex(x => x._id === id)
          const next = { ...clone(data), _id: id }
          if (idx > -1) store.docs[idx] = next
          else store.docs.push(next)
          return { _id: id }
        },
        update: async ({ data }) => {
          const idx = store.docs.findIndex(x => x._id === id)
          if (idx < 0) throw new Error('document.update:fail Document not exists')
          store.docs[idx] = { ...store.docs[idx], ...clone(data) }
          return { stats: { updated: 1 } }
        },
        remove: async () => {
          const idx = store.docs.findIndex(x => x._id === id)
          if (idx < 0) throw new Error('document.remove:fail document not exists')
          store.docs.splice(idx, 1)
          return { stats: { removed: 1 } }
        }
      })

      return {
        doc: docApi,
        where: c => chain.where(c),
        orderBy: (f, o) => chain.orderBy(f, o),
        skip: n => chain.skip(n),
        limit: n => chain.limit(n),
        get: builder.get,
        count: builder.count,
        add: async ({ data }) => {
          const _id = (data && data._id) || 'gen_' + Math.random().toString(36).slice(2, 10)
          const d = { ...clone(data), _id }
          delete d._id_dup
          store.docs.push(d)
          return { _id }
        }
      }
    }
  }
  return db
}

// ==================== mock wx-server-sdk ====================

let currentCloudDb = null
let currentOpenId = 'user1'

const wxServerSdkMock = {
  init() {},
  DYNAMIC_CURRENT_ENV: '~env',
  getWXContext: () => ({ OPENID: currentOpenId }),
  database: () => currentCloudDb
}

const origModuleLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return wxServerSdkMock
  return origModuleLoad.apply(this, arguments)
}

// ==================== mock wx（小程序端） ====================

function createWxMock({ network = 'wifi', networkDelayMs = 0 } = {}) {
  const storage = new Map()
  const recorderCallbacks = {}
  const wxMock = {
    _storage: storage,
    _recorderCallbacks: recorderCallbacks,
    _netCb: null,
    _modalConfirm: true,
    _openId: 'openid_real',

    getStorageSync: k => (storage.has(k) ? clone(storage.get(k)) : ''),
    setStorageSync: (k, v) => storage.set(k, clone(v)),
    removeStorageSync: k => storage.delete(k),
    clearStorageSync: () => storage.clear(),
    getStorageInfo: async () => ({ currentSize: 120, limitSize: 10240 }),

    getNetworkType: () => new Promise(resolve =>
      setTimeout(() => resolve({ networkType: network }), networkDelayMs)),
    onNetworkStatusChange: cb => { wxMock._netCb = cb },

    cloud: {
      init: async () => {},
      database: () => currentCloudDb,
      callFunction: async ({ name }) => {
        if (name === 'getOpenId') {
          if (!wxMock._openId) throw new Error('cloud.callFunction:fail network')
          return { result: { openid: wxMock._openId } }
        }
        return { result: { ok: false, error: 'mock_no_upstream' } }
      }
    },

    showLoading() {}, hideLoading() {}, showToast() {},
    showModal(opts) {
      if (wxMock._modalConfirm !== false && opts && opts.success) {
        opts.success({ confirm: wxMock._modalConfirm })
      }
    },

    env: { USER_DATA_PATH: '/user' },
    getFileSystemManager: () => ({
      saveFile({ success }) { success() },
      readFileSync: () => { throw new Error('mock_fs') }
    }),

    getRecorderManager: () => ({
      onStart: cb => { recorderCallbacks.onStart = cb },
      onPause: cb => { recorderCallbacks.onPause = cb },
      onResume: cb => { recorderCallbacks.onResume = cb },
      onStop: cb => { recorderCallbacks.onStop = cb },
      onError: cb => { recorderCallbacks.onError = cb },
      onFrameRecorded: cb => { recorderCallbacks.onFrameRecorded = cb },
      start() {}, stop() {}
    })
  }
  return wxMock
}

// ==================== 工具 ====================

function purgeProjectCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ROOT) && key.endsWith('.js') && key !== __filename) {
      delete require.cache[key]
    }
  }
}

function requireFresh(p) {
  purgeProjectCache()
  return require(path.resolve(ROOT, p))
}

const results = []
function report(caseId, desc, pass, detail) {
  results.push({ caseId, desc, pass, detail })
  console.log(`${pass ? '✅ PASS' : '❌ FAIL'} [${caseId}] ${desc}${detail ? ' — ' + detail : ''}`)
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assert failed')
}

async function runCase(name) {
  currentCloudDb = createCloudDb()
  // V03 需要模拟冷启动 init 延迟 50ms
  const wx = createWxMock(name === 'V03' ? { networkDelayMs: 50 } : {})
  global.wx = wx
  purgeProjectCache()

  switch (name) {
    case 'V01': return caseV01(wx)
    case 'V03': return caseV03(wx)
    case 'V04': return caseV04(wx)
    case 'V05': return caseV05(wx)
    case 'V06': return caseV06(wx)
    case 'V07': return caseV07(wx)
    case 'V08': return caseV08(wx)
    case 'V09': return caseV09(wx)
    case 'V10': return caseV10(wx)
    default: throw new Error('unknown case ' + name)
  }
}

// ==================== V01：流式会话认领与状态防重 ====================

async function caseV01(wx) {
  process.env.FAST_MODEL_BASE_URL = 'https://mock-upstream.local'
  process.env.FAST_MODEL_API_KEY = 'mock-key'
  process.env.FAST_MODEL_NAME = 'mock-model'

  const sessions = currentCloudDb._stores.get('ai_stream_sessions') || { docs: [] }
  currentCloudDb._stores.set('ai_stream_sessions', sessions)

  // mock https.request：返回 SSE 流式响应
  const https = require('https')
  const origRequest = https.request
  const sseChunks = [
    'data: ' + JSON.stringify({ model: 'mock-model', choices: [{ delta: { content: '你好' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ model: 'mock-model', choices: [{ delta: { content: '，世界' }, finish_reason: 'stop' }] }) + '\n\n',
    'data: [DONE]\n\n'
  ]
  let upstreamCalls = 0
  https.request = function (opts, cb) {
    upstreamCalls++
    const req = new EventEmitter()
    req.write = () => {}
    req.end = () => {
      setImmediate(() => {
        const res = new EventEmitter()
        res.setEncoding = () => {}
        res.statusCode = 200
        cb(res)
        setImmediate(() => {
          sseChunks.forEach(c => res.emit('data', c))
          res.emit('end')
        })
      })
    }
    req.destroy = () => {}
    return req
  }

  try {
    const gateway = requireFresh('cloudfunctions/aiGateway/index.js')

    // --- routing 会话：应成功认领 ---
    sessions.docs.push({ _id: 's1', _openid: 'user1', status: 'routing' })
    const result1 = await gateway.main({
      action: 'chat',
      payload: { channel: 'fast', streamDocId: 's1', messages: [{ role: 'user', content: '问' }] }
    })
    const errText1 = String((result1 && (result1.error || result1.errorCode)) || '')
    assert(!errText1.includes('STREAM_SESSION_CLAIM_FAILED'), 'routing 会话被误拒: ' + errText1)
    const s1 = sessions.docs.find(d => d._id === 's1')
    assert(s1.status === 'done', 'routing 会话未写入终态 done，实际: ' + s1.status)
    assert(String(s1.content || '').includes('你好'), '终态 content 缺少流式正文')
    assert(upstreamCalls >= 1, '认领成功但未发起上游调用')

    // --- stopped 会话：应拒绝认领且不触发上游 ---
    const callsBefore = upstreamCalls
    sessions.docs.push({ _id: 's2', _openid: 'user1', status: 'stopped' })
    const result2 = await gateway.main({
      action: 'chat',
      payload: { channel: 'fast', streamDocId: 's2', messages: [{ role: 'user', content: '问' }] }
    })
    const errText2 = String((result2 && (result2.error || result2.errorCode)) || '')
    assert(/STREAM_SESSION_CLAIM_FAILED/.test(errText2), 'stopped 会话未被拒绝: ' + errText2)
    const s2 = sessions.docs.find(d => d._id === 's2')
    assert(s2.status === 'stopped', 'stopped 会话被覆写回: ' + s2.status)
    assert(upstreamCalls === callsBefore, '拒绝认领后仍发起了上游模型调用')

    report('V01', '流式会话认领与状态防重', true,
      `routing→done，stopped 拒绝（上游调用 ${upstreamCalls} 次，其中 stopped 0 次）`)
  } finally {
    https.request = origRequest
    delete process.env.FAST_MODEL_BASE_URL
    delete process.env.FAST_MODEL_API_KEY
    delete process.env.FAST_MODEL_NAME
  }
}

// ==================== V03：冷启动初始化、云端覆盖与本地分页 ====================

async function caseV03(wx) {
  const DB = requireFresh('utils/db.js')

  // 预置：本地缓存 [A, B]，云端全量仅 [A]（B 已删）；init 延迟 50ms
  const noteA = { _id: 'a', title: 'A', updateTime: '2026-01-01T00:00:00Z', userId: 'openid_real' }
  const noteB = { _id: 'b', title: 'B', updateTime: '2026-01-02T00:00:00Z' }
  wx.setStorageSync('notes', [noteA, noteB])
  currentCloudDb._stores.set('notes', { docs: [{ ...noteA }] })

  // 1) 冷启动立即调用 list —— 应等待 init 完成后走云端
  const t0 = Date.now()
  const list1 = await DB.list('notes')
  assert(list1.length === 1 && list1[0]._id === 'a', '冷启动云端查询结果异常')
  assert(Date.now() - t0 >= 40, '冷启动未等待 init 完成')

  // 2) 全量拉取后本地缓存仅剩 [A]，B 不复活
  const cached = wx.getStorageSync('notes')
  assert(cached.length === 1 && cached[0]._id === 'a', '云端已删记录 B 在本地缓存复活')

  // 3) 分页末页 [] 不清空本地缓存
  const list2 = await DB.list('notes', { skip: 20, limit: 20 })
  assert(list2.length === 0, '分页末页应返回空')
  const cached2 = wx.getStorageSync('notes')
  assert(cached2.length === 1 && cached2[0]._id === 'a', '分页末页清空了本地缓存')

  // 4) 离线分页返回第 2 条而非重复首条
  const c = wx._storage.get('notes') // 直改内部状态模拟离线
  wx._storage.set('notes', [
    { _id: 'n1', title: 'one', updateTime: '2026-01-01T00:00:00Z' },
    { _id: 'n2', title: 'two', updateTime: '2026-01-02T00:00:00Z' },
    { _id: 'n3', title: 'three', updateTime: '2026-01-03T00:00:00Z' }
  ])
  DB.isOnline = false
  const list3 = await DB.list('notes', { skip: 1, limit: 1 })
  assert(list3.length === 1 && list3[0]._id === 'n2', '离线分页返回异常: ' + JSON.stringify(list3.map(d => d._id)))

  report('V03', '冷启动初始化、云端覆盖与本地分页', true,
    `云端1条、缓存不复活、末页不清空、离线分页=n2`)
}

// ==================== V04：离线无身份新建 → 联网认领重放幂等 ====================

async function caseV04(wx) {
  const wxOffline = createWxMock({ network: 'none' })
  wxOffline._openId = '' // 离线无身份
  global.wx = wxOffline
  currentCloudDb = createCloudDb()
  wxOffline.cloud.database = () => currentCloudDb
  purgeProjectCache()
  const DB = requireFresh('utils/db.js')

  // 1) 离线新建
  const saved = await DB.save('notes', { title: '离线笔记', content: '正文' })
  assert(saved._id, '离线保存未分配客户端 _id')
  const unclaimed = wxOffline.getStorageSync('pendingOps_unclaimed')
  assert(unclaimed.length === 1, '离线操作未写入 pendingOps_unclaimed')

  // 2) 切换在线并同步
  wxOffline._openId = 'openid_real'
  wxOffline._netCb && wxOffline._netCb({ isConnected: true })
  DB.isOnline = true
  const sync1 = await DB.syncPendingData()
  assert(sync1.ok === true && sync1.applied === 1 && sync1.failed === 0, '首次同步结果异常: ' + JSON.stringify(sync1))

  const cloudNotes = currentCloudDb._stores.get('notes').docs
  assert(cloudNotes.length === 1, '云端建档数量异常: ' + cloudNotes.length)
  const cloudDoc = cloudNotes[0]
  assert(cloudDoc.userId === 'openid_real', '云端归属未认领为真实 openId: ' + cloudDoc.userId)
  assert(cloudDoc._id === saved._id, '云端 _id 与本地稳定 ID 不一致')
  assert(currentCloudDb._lastSetHasId === false, 'set data 携带了 _id 保留字段')

  // 3) 重复同步幂等
  const sync2 = await DB.syncPendingData()
  assert(sync2.applied === 0, '二次同步重复应用: ' + JSON.stringify(sync2))
  assert(currentCloudDb._stores.get('notes').docs.length === 1, '重复同步产生重复建档')

  report('V04', '离线无身份新建→联网认领重放幂等', true,
    `unclaimed 1 条 → applied 1 → userId=openid_real → 二次 applied 0`)
}

// ==================== V05：新建笔记 upsert 与局部更新防误删 ====================

async function caseV05(wx) {
  purgeProjectCache()
  const api = require(path.resolve(ROOT, 'api/api.js'))
  const { getKnowledgeHub } = require(path.resolve(ROOT, 'services/knowledgeHub.js'))

  const hub = getKnowledgeHub()
  let removeCalls = 0
  const origRemove = hub.removeByNoteId.bind(hub)
  hub.removeByNoteId = async (...a) => { removeCalls++; return origRemove(...a) }

  // 1) 带稳定 _id 的幂等新建 → 走 set()，只生成 1 条文档
  const saved = await api.saveNote({
    _id: 'n1', id: 'n1', title: '标题', content: '正文内容', courseId: 'c1', courseName: '数学'
  }, { upsert: true })
  assert(saved && (saved._id === 'n1'), 'upsert 新建返回异常')
  const notes = currentCloudDb._stores.get('notes').docs
  assert(notes.length === 1 && notes[0]._id === 'n1', '新建建档数量异常: ' + notes.length)
  assert(notes[0].title === '标题' && notes[0].content === '正文内容', '新建字段缺失')
  assert(currentCloudDb._lastSetHasId === false, 'set data 携带 _id')

  // 等待异步入库钩子收敛（ingestDocument 内部的切块替换也走 removeByNoteId，属正常流程）
  await new Promise(r => setTimeout(r, 150))
  removeCalls = 0

  // 2) 局部回写派生字段 → 走 update()，正文/标题完好且不删切块
  const partial = await api.saveNote({
    _id: 'n1', id: 'n1', flashcards: [{ q: 1 }], flashcardCount: 1
  }, { partial: true })
  assert(partial, '局部更新返回异常')
  const n1 = currentCloudDb._stores.get('notes').docs.find(d => d._id === 'n1')
  assert(n1.title === '标题' && n1.content === '正文内容', '局部更新丢失原有字段')
  assert(n1.flashcards.length === 1, '局部更新未写入派生字段')
  assert(removeCalls === 0, '局部更新误删了知识库切块')

  // 3) 显式清空正文 → 才调用 removeByNoteId
  await api.saveNote({ _id: 'n1', content: '' })
  assert(removeCalls === 1, '显式清空正文未清理旧切块，或误触发多次: ' + removeCalls)

  // 等待异步入库钩子收敛
  await new Promise(r => setTimeout(r, 120))

  report('V05', '新建笔记 upsert 与局部更新防误删', true,
    `upsert 1 条；partial 保留正文；清空正文 removeByNoteId=1`)
}

// ==================== V06：笔记入库后即时 RAG 检索与故障降级 ====================

async function caseV06(wx) {
  purgeProjectCache()
  const DB = require(path.resolve(ROOT, 'utils/db.js'))
  const { getKnowledgeHub } = require(path.resolve(ROOT, 'services/knowledgeHub.js'))
  const hub = getKnowledgeHub()

  // 预置身份与笔记（同时含 id 与 _id）、切块（noteId = _id）
  await DB.getUserId() // 缓存 openid_real
  currentCloudDb._stores.set('notes', {
    docs: [{ _id: 'cloud_abc', id: '1001', title: '笔记', version: 3, userId: 'openid_real', updateTime: '2026-01-01T00:00:00Z' }]
  })
  currentCloudDb._stores.set('kb_chunks', {
    docs: [{ _id: 'k1', noteId: 'cloud_abc', sourceType: 'note', bodyVersion: 1, content: '关键考点片段', courseId: 'c1' }]
  })

  hub._invalidateCache()
  assert(hub._notesVersionCache === null, '_invalidateCache 未重置 _notesVersionCache')

  // 1) 双键命中，切块可见
  const visible = await hub._filterVisibleChunks([
    { noteId: 'cloud_abc', sourceType: 'note', bodyVersion: 1, content: '关键考点片段' }
  ])
  assert(visible.length === 1, 'id/_id 双键场景下切块被误过滤')
  assert(hub._notesVersionCache && hub._notesVersionCache.map.has('cloud_abc') &&
    hub._notesVersionCache.map.has('1001'), 'versionMap 未按 _id 与 id 双键索引')

  // 2) DB.list 抛错 → 不写空缓存，切块按可见放行
  const origList = DB.list.bind(DB)
  DB.list = async () => { throw new Error('mock list failure') }
  hub._notesVersionCache = null
  let degraded
  try {
    degraded = await hub._filterVisibleChunks([
      { noteId: 'cloud_abc', sourceType: 'note', bodyVersion: 1, content: '关键考点片段' }
    ])
  } finally {
    DB.list = origList
  }
  assert(degraded.length === 1, '读笔记失败导致个人笔记切块全部消失')
  assert(hub._notesVersionCache === null, '拉取失败仍写入了空版本缓存')

  report('V06', '笔记双键可见性与故障降级', true, `双键命中可见；list 抛错降级放行`)
}

// ==================== V07：记忆闭环读写一致性与心跳清理 ====================

async function caseV07(wx) {
  const api = requireFresh('api/api.js')

  // 预置：历史无 userId 的旧文档 + 新文档
  currentCloudDb._stores.set('user_skills', {
    docs: [
      { _id: 'sk1', courseName: '数学', title: '旧锦囊', userId: undefined },
      { _id: 'sk2', courseName: '数学', title: '新锦囊', userId: 'openid_real' }
    ]
  })
  currentCloudDb._stores.set('course_memory', {
    docs: [{ _id: 'cm1', courseId: 'c1', keyFormulas: '公式A' }]
  })
  currentCloudDb._stores.set('user_profile', {
    docs: [{ _id: 'up1', preferences: '先直觉后证明' }]
  })
  currentCloudDb._stores.set('daily_digest', {
    docs: [{ _id: 'd1', ownerOpenId: 'openid_real', learningDate: '2026-01-01' }]
  })

  const skills = await api.getUserSkills()
  assert(skills.length === 2, '锦囊新旧文档未全部读出: ' + skills.length)
  const memory = await api.getCourseMemory('c1')
  assert(memory && memory.keyFormulas === '公式A', '课程记忆读取失败')
  const profile = await api.getUserProfile()
  assert(profile && profile.preferences === '先直觉后证明', '画像读取失败')

  await api.completeDailyDigest('d1')
  const d1 = currentCloudDb._stores.get('daily_digest').docs.find(d => d._id === 'd1')
  assert(d1.read === true && d1.completed === true, 'daily_digest 缺少 read/completed 标记')

  // 心跳清理：BSON Date 与历史 ISO 字符串两种 createdAt 都要命中
  const oldDate = new Date(Date.now() - 5 * 24 * 3600 * 1000)
  const oldISO = oldDate.toISOString()
  currentCloudDb._stores.set('ai_stream_sessions', {
    docs: [
      { _id: 'x1', createdAt: new Date(oldDate) },
      { _id: 'x2', createdAt: oldISO }
    ]
  })
  currentCloudDb._stores.set('gateway_logs', {
    docs: [
      { _id: 'l1', createdAt: new Date(Date.now() - 40 * 24 * 3600 * 1000) },
      { _id: 'l2', createdAt: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString() }
    ]
  })

  purgeProjectCache()
  const heartbeat = require('path').resolve(ROOT, 'cloudfunctions/studyHeartbeat/index.js')
  delete require.cache[heartbeat]
  const hb = require(heartbeat)
  const res = await hb.main({})
  assert(res.cleanup.sessionsRemoved === 2, '过期会话清理数异常: ' + JSON.stringify(res.cleanup))
  assert(res.cleanup.logsRemoved === 2, '过期日志清理数异常: ' + JSON.stringify(res.cleanup))
  assert(currentCloudDb._stores.get('ai_stream_sessions').docs.length === 0, '过期会话未删除')
  assert(currentCloudDb._stores.get('gateway_logs').docs.length === 0, '过期日志未删除')

  report('V07', '记忆闭环读写一致性与心跳清理', true,
    `锦囊2条；课程记忆/画像可读；digest read=true；清理 2+2`)
}

// ==================== V08：录音转写失败复位与后缀保留 ====================

async function caseV08(wx) {
  global.Page = (config) => { global.__recordPage = config }
  requireFresh('pages/record/record.js')
  const recordPage = global.__recordPage

  // 1) persistAudio 保留真实后缀
  const ctxA = Object.create(recordPage)
  const savedPath = await ctxA.persistAudio('/tmp/a.pcm')
  assert(/record_\d+\.pcm$/.test(savedPath), 'persistAudio 未保留 .pcm 后缀: ' + savedPath)

  // 2) onError 清理 _timer 与 _rtasr
  const ctx = Object.create(recordPage)
  ctx.setData = () => {}
  ctx._timer = setInterval(() => {}, 1000)
  ctx._rtasr = { close() { ctx._rtasrClosed = true } }
  ctx.initRecorder()
  assert(typeof wx._recorderCallbacks.onError === 'function', 'onError 回调未注册')
  wx._recorderCallbacks.onError(new Error('mock record error'))
  assert(ctx._timer === null, 'onError 未清理 _timer')
  assert(ctx._rtasr === null && ctx._rtasrClosed, 'onError 未关闭/清理 _rtasr')
  assert(ctx._recState === 'idle', 'onError 后状态未复位')

  // 3) 云端兜底转写失败后状态机复位，可再次录音
  const ctx2 = Object.create(recordPage)
  ctx2.setData = () => {}
  ctx2._recState = 'saved'
  ctx2._recordTarget = { noteId: 'n1' }
  await ctx2.transcribeRecordWithXfyun(
    { id: 'r1', filePath: '/tmp/x.pcm', duration: 1, courseId: '', courseName: '' },
    { transcribeAudio: async () => { throw new Error('ASR_DOWN') } }
  )
  assert(ctx2._recState === 'idle', '转写失败后 _recState 未复位: ' + ctx2._recState)
  assert(ctx2._recordTarget === null, '转写失败后 _recordTarget 未清空')

  clearInterval(ctx._timer)
  report('V08', '录音转写失败复位与后缀保留', true, `.pcm 保留；onError 清理；失败后 idle`)
}

// ==================== V09：云存储页初始化、同步与备份恢复 ====================

async function caseV09(wx) {
  const SS = requireFresh('utils/smartStorage.js')
  const DB = requireFresh('utils/db.js')

  // 预置云端 25 条文档（>20 触发分批）
  const notesDocs = []
  for (let i = 0; i < 25; i++) {
    notesDocs.push({ _id: 'c' + i, title: 'n' + i, userId: 'openid_real', updateTime: '2026-01-01T00:00:0' + (i % 10) + 'Z' })
  }
  currentCloudDb._stores.set('notes', { docs: notesDocs })

  // 1) ensureInit 后 cloudEnabled=true；容量换算 KB→MB
  await SS.ensureInit()
  assert(SS.cloudEnabled === true, 'ensureInit 后 cloudEnabled 仍为 false')
  const stats = await SS.getStorageStats()
  assert(stats.cloud.notes === 25, '云端计数异常: ' + stats.cloud.notes)
  const mb = (stats.local.limitSize / 1024).toFixed(0)
  assert(mb === '10', 'limitSize 换算异常: ' + mb + '（期望 10 MB）')

  // 2) 全量下载分批拿全 25 条
  const dl = await SS.downloadFromCloud()
  assert(dl && dl.success === true && dl.count === 25, '下载结果异常: ' + JSON.stringify(dl))
  const localNotes = wx.getStorageSync('notes')
  assert(localNotes.length === 25, '分批下载不足 25 条: ' + localNotes.length)

  // 3) saveCloud 上传剥离 _id
  await SS.saveCloud('notes', { _id: 'u1', _openid: 'someone', title: 'upload' })
  assert(currentCloudDb._lastSetHasId === false, 'saveCloud set data 携带 _id')

  // 4) 恢复幂等：同一 _id 导入两次不重复建档
  await DB.save('notes', { _id: 'r1', title: 'restore', userId: 'openid_real' })
  await DB.save('notes', { _id: 'r1', title: 'restore', userId: 'openid_real' })
  const r1Count = currentCloudDb._stores.get('notes').docs.filter(d => d._id === 'r1').length
  assert(r1Count === 1, '重复导入产生重复记录: ' + r1Count)

  report('V09', '云存储初始化/分批下载/上传剥离 _id/恢复幂等', true,
    `cloudEnabled；10 MB；25 条分批；set 无 _id；幂等 1 条`)
}

// ==================== V10：模块加载与接口导出回归 ====================

async function caseV10() {
  const UnifiedContext = requireFresh('core/context.js')
  const c = new UnifiedContext()
  assert(c.sessionId, 'sessionId 未生成')
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(c.sessionId),
    'sessionId 非 RFC4122 v4 格式: ' + c.sessionId)

  const kbModule = requireFresh('knowledge/knowledgeBase.js')
  // knowledge/knowledgeBase.js 直接导出 KnowledgeBase 类
  assert(typeof kbModule === 'function' && kbModule.prototype && typeof kbModule.prototype.getEmbeddings === 'function',
    'KnowledgeBase 类导出异常')
  const aiService = requireFresh('services/aiService.js')
  assert(typeof aiService.getAIService === 'function', 'aiService.getAIService 导出缺失')
  report('V10', '模块加载与接口导出回归', true, `OK ${c.sessionId}`)
}

// ==================== V11：全量语法检查 + 全量复跑 ====================

async function caseV11() {
  const { execFileSync } = require('child_process')
  const jsFiles = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const p = path.join(dir, name)
      const stat = fs.statSync(p)
      if (stat.isDirectory()) walk(p)
      else if (name.endsWith('.js')) jsFiles.push(p)
    }
  }
  walk(ROOT)
  const failures = []
  for (const f of jsFiles) {
    try {
      execFileSync('node', ['--check', f], { stdio: 'pipe' })
    } catch (e) {
      failures.push(path.relative(ROOT, f) + ': ' + String(e.stderr || e.message).split('\n')[0])
    }
  }
  assert(failures.length === 0, '语法检查失败: ' + failures.join(' | '))
  report('V11', '全量 JS 语法检查', true, `${jsFiles.length} 个文件 node --check 全部通过`)
}

// ==================== 主流程 ====================

const CASES = ['V01', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10']
const CASE_DESC = {
  V01: 'T01 · 流式会话认领与状态防重',
  V03: 'T02 · 冷启动初始化、云端覆盖与本地分页',
  V04: 'T02 · 离线无身份新建→联网认领重放幂等',
  V05: 'T03 · 新建笔记 upsert 与局部更新防误删',
  V06: 'T03+T05 · 笔记双键可见性与故障降级',
  V07: 'T04 · 记忆闭环读写一致性与心跳清理',
  V08: 'T06 · 录音转写失败复位与后缀保留',
  V09: 'T07 · 云存储初始化/同步/恢复',
  V10: 'T08 · 模块加载与接口导出回归',
  V11: '全量语法检查与无回归复跑'
}

async function main() {
  const arg = process.argv.find(a => a.startsWith('--case='))
  const target = arg ? arg.split('=')[1] : 'all'

  if (target === 'V11') {
    try { await caseV11() } catch (e) { report('V11', CASE_DESC.V11, false, e.message) }
    return finish()
  }

  const list = target === 'all' ? CASES : [target]
  for (const name of list) {
    try {
      await runCase(name)
    } catch (e) {
      report(name, CASE_DESC[name] || name, false, e.message)
    }
  }

  if (target === 'all') {
    try { await caseV11() } catch (e) { report('V11', CASE_DESC.V11, false, e.message) }
  }
  finish()
}

function finish() {
  const failed = results.filter(r => !r.pass)
  console.log('\n========== 汇总 ==========')
  results.forEach(r => console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.caseId}  ${r.desc}`))
  console.log(`共 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
