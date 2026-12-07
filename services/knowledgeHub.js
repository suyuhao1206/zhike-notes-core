/**
 * 知识中枢 (Knowledge Hub)
 * 云端 kb_chunks 集合的双源混合检索：
 *  - 双源：官方核心考点(official) + 个人动态笔记(note/currentNote/ocr/transcript)
 *  - 混合检索：关键词/BM25 匹配 ∥ 余弦相似度向量检索 → 倒数排名融合(RRF) 取 Top-K
 *  - 确定性边界护栏：最高融合分低于硬阈值时代码层直接拒答，不让模型自由发挥
 *  - 片段级溯源：命中片段带 [n] 编号供模型标注引用
 *
 * 数据结构 kb_chunks: {
 *   courseId, noteId, title, sourceType, content, embedding, keywords, createdAt
 * }
 */

const DocumentProcessor = require('../knowledge/documentProcessor')
const gatewayClient = require('./gatewayClient')

// 硬拒答阈值（融合归一化分数）
const REFUSAL_THRESHOLD = 0.55
const TOP_K = 5

class KnowledgeHub {
  constructor() {
    this.docProcessor = new DocumentProcessor({
      chunkSize: 450,      // 400~500 字
      chunkOverlap: 60,    // 重叠 60 字
      minChunkSize: 80
    })
    this._cache = {
      chunks: null,
      loadedAt: 0
    }
  }

  get db() {
    if (!wx.cloud) throw new Error('云能力不可用')
    return wx.cloud.database()
  }

  // ---------- 入库 ----------

  /**
   * 将文档切块并向量化后写入 kb_chunks
   * @param {Object} doc - { id, title, content, sourceType, courseId, bodyVersion }
   * [H8 修复]: 切块带 bodyVersion 代际标记；入库前先移除同笔记旧版本切块，
   * 杜绝反复编辑后残留重复索引与已删版本。
   */
  async ingestDocument(doc) {
    const content = String(doc.content || '').trim()
    if (!content) return { chunkCount: 0 }

    // 旧版本切块先出库（含 v(n-1) 迟到作业防重）
    if (doc.id) {
      await this.removeByNoteId(doc.id)
    }

    const texts = await this.docProcessor.chunk(content)
    if (!texts.length) return { chunkCount: 0 }

    let embeddings = []
    try {
      const embedRes = await gatewayClient.embed(texts)
      embeddings = embedRes.embeddings || []
    } catch (error) {
      console.warn('[knowledgeHub] 向量化失败，降级为空向量入库:', error.message)
    }

    const db = this.db
    const now = new Date().toISOString()
    let saved = 0

    for (let i = 0; i < texts.length; i++) {
      const chunk = {
        courseId: doc.courseId || '',
        noteId: doc.id || '',
        title: doc.title || '课程资料',
        sourceType: doc.sourceType || 'note',   // official | note | currentNote | ocr | transcript
        content: texts[i],
        embedding: embeddings[i] || [],
        keywords: this.docProcessor.extractKeywords(texts[i]).join(' '),
        bodyVersion: Number(doc.bodyVersion) || 0,   // [H8 修复] 版本化代际索引
        createdAt: now
      }
      try {
        await db.collection('kb_chunks').add({ data: chunk })
        saved++
      } catch (error) {
        console.warn('[knowledgeHub] chunk 入库失败:', error.message)
      }
    }

    this._invalidateCache()
    return { chunkCount: saved }
  }

  /**
   * 删除指定笔记的全部切块
   */
  async removeByNoteId(noteId) {
    try {
      const db = this.db
      await db.collection('kb_chunks').where({ noteId: String(noteId) }).remove()
      this._invalidateCache()
    } catch (error) {
      console.warn('[knowledgeHub] 删除切块失败:', error.message)
    }
  }

  /**
   * 官方知识库批量入库（标杆课程最小知识库）
   */
  async ingestOfficial(courseName, items) {
    let total = 0
    for (const item of items) {
      const res = await this.ingestDocument({
        id: item.id || `official_${Date.now()}_${total}`,
        title: item.title || `${courseName}官方考点`,
        content: item.content,
        sourceType: 'official',
        courseId: item.courseId || ''
      })
      total += res.chunkCount
    }
    return { chunkCount: total }
  }

  // ---------- 检索 ----------

  /**
   * 混合检索：关键词 ∥ 向量 → RRF 融合
   * @param {string} query
   * @param {Object} options - { courseId, topK, refusalThreshold, sourceTypes }
   * @returns {Promise<{ hit: boolean, snippets: Array, refusalReason?: string, fusedScores: Array }>}
   */
  async retrieve(query, options = {}) {
    const { courseId = '', topK = TOP_K, refusalThreshold = REFUSAL_THRESHOLD } = options

    const chunks = await this._loadChunks(courseId)
    const visibleChunks = await this._filterVisibleChunks(chunks)
    if (!visibleChunks.length) {
      return {
        hit: false,
        snippets: [],
        refusalReason: '知识库为空，请先导入课程笔记或官方考点。',
        fusedScores: []
      }
    }

    // 1) 关键词/BM25 打分
    const queryTokens = this._tokenize(query)
    const keywordRanked = visibleChunks
      .map(chunk => ({ chunk, score: this._keywordScore(queryTokens, chunk) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)

    // 2) 向量余弦相似度
    let vectorRanked = []
    let vectorAvailable = false
    try {
      const embedRes = await gatewayClient.embed([query])
      const queryVec = (embedRes.embeddings || [])[0]
      if (queryVec && queryVec.length) {
        vectorRanked = visibleChunks
          .filter(c => Array.isArray(c.embedding) && c.embedding.length)
          .map(chunk => ({ chunk, score: this._cosine(queryVec, chunk.embedding) }))
          .filter(item => item.score > 0.05)
          .sort((a, b) => b.score - a.score)
        vectorAvailable = vectorRanked.length > 0
      }
    } catch (error) {
      console.warn('[knowledgeHub] 向量检索降级，仅用关键词通道:', error.message)
    }

    // 3) RRF 倒数排名融合（k=60）
    const fused = this._rrfFuse(
      keywordRanked.map(item => item.chunk),
      vectorRanked.map(item => item.chunk),
      visibleChunks
    )

    const top = fused.slice(0, topK)
    const snippets = top.map((chunk, index) => ({
      index: index + 1,
      noteId: chunk.noteId,
      title: chunk.title,
      sourceType: chunk.sourceType,
      content: String(chunk.content || '').slice(0, 520),
      fusedScore: Number(chunk._fused.toFixed(4))
    }))

    // 4) 确定性边界护栏：低置信度硬拒答
    //  - 向量通道可用：融合分（RRF）低于硬阈值即拒答
    //  - 仅关键词降级：RRF 分量级过小，改按「命中词数 / 查询词数」覆盖率判定
    const bestScore = top.length ? top[0]._fused : 0
    let belowThreshold = false
    if (!top.length) {
      belowThreshold = true
    } else if (vectorAvailable) {
      // [修复防御]: RRF 单通道满分是 1/(k+1)，双通道才是 2/(k+1)。
      // 原公式固定按双通道归一化，当关键词通道零命中时，即使余弦相似度 1.0 的
      // 完美向量命中（最高分 1/61≈0.0164）也会低于 0.55*2/61≈0.018 被硬拒答。
      // 改按实际贡献通道数归一化。
      const contributing = 1 + (keywordRanked.length ? 1 : 0)
      belowThreshold = bestScore < refusalThreshold * contributing / (60 + 1)
    } else {
      // 纯关键词降级：存在强命中（score>=3，即至少一个完整词）或
      // 覆盖率（命中分/查询词数）达标才放行，否则拒答
      const bestKeywordScore = keywordRanked.length ? keywordRanked[0].score : 0
      const coverage = bestKeywordScore / Math.max(1, queryTokens.length)
      belowThreshold = !(bestKeywordScore >= 3 || coverage >= 0.3)
    }
    if (belowThreshold) {
      return {
        hit: false,
        snippets: [],
        refusalReason: '当前课程知识库未覆盖该知识点，建议补充对应笔记后再提问。',
        fusedScores: snippets.map(s => s.fusedScore)
      }
    }

    return { hit: true, snippets, fusedScores: snippets.map(s => s.fusedScore) }
  }

  /**
   * [H8 修复]: RRF 融合改为纯函数 —— 局部 Map 计分并返回浅拷贝新对象，
   * 规避把 _fused 原地写入共享缓存数组元素导致的跨轮脏分污染（击穿硬拒答护栏）。
   */
  _rrfFuse(keywordList, vectorList, allChunks, k = 60) {
    const scores = new Map()
    const keyOf = chunk => `${chunk.noteId || chunk._id || ''}#${chunk._idx}`
    const addRanks = list => list.forEach((chunk, rank) => {
      const key = keyOf(chunk)
      scores.set(key, (scores.get(key) || 0) + 1 / (k + rank + 1))
    })

    addRanks(keywordList)
    addRanks(vectorList)

    return allChunks
      .filter(chunk => scores.has(keyOf(chunk)))
      .map(chunk => ({ ...chunk, _fused: scores.get(keyOf(chunk)) }))
      .sort((a, b) => b._fused - a._fused)
  }

  // ---------- 内部 ----------

  /**
   * [H8 修复]: 代际可见性过滤 —— 个人笔记切块仅在父笔记仍存在且
   * chunk.bodyVersion 不高于笔记当前版本时对外可见；
   * 官方切块（无 noteId）与旧格式切块（无 bodyVersion）保持兼容放行。
   * 杜绝已删笔记仍被引用、旧版本正文露出。
   */
  async _filterVisibleChunks(chunks) {
    const noteChunkIds = new Set(
      chunks.filter(c => c.noteId && c.sourceType !== 'official').map(c => String(c.noteId))
    )
    if (!noteChunkIds.size) return chunks

    if (!this._notesVersionCache || Date.now() - this._notesVersionCache.loadedAt > 30000) {
      const DB = require('../utils/db.js')
      let notes = []
      try {
        notes = await DB.list('notes', { limit: 500 })
      } catch (error) {
        // [T05 修复]: 拉取失败时不写入空缓存，直接按可见降级放行，杜绝个人笔记切块被误杀
        console.warn('[knowledgeHub] 笔记版本拉取失败，按可见处理:', error.message)
        return chunks
      }
      const versionMap = new Map()
      // [T05 修复]: 同时索引 _id 与 id 双键，兼容切块 noteId 取 saved._id 而笔记带时间戳 id 的情况
      notes.forEach(n => {
        if (n._id) versionMap.set(String(n._id), n)
        if (n.id) versionMap.set(String(n.id), n)
      })
      this._notesVersionCache = { map: versionMap, loadedAt: Date.now() }
    }

    const versionMap = this._notesVersionCache.map
    return chunks.filter(chunk => {
      if (!chunk.noteId || chunk.sourceType === 'official') return true
      const note = versionMap.get(String(chunk.noteId))
      if (!note) return false // 父笔记已删除 → 切块不可见
      if (chunk.bodyVersion === undefined || chunk.bodyVersion === null) return true // 旧格式兼容
      return Number(chunk.bodyVersion) <= Number(note.version || 0)
    })
  }

  async _loadChunks(courseId) {
    // 短 TTL 缓存，避免每次提问全量拉取
    if (this._cache.chunks && Date.now() - this._cache.loadedAt < 30000) {
      return courseId
        ? this._cache.chunks.filter(c => !courseId || String(c.courseId) === String(courseId) || !c.courseId)
        : this._cache.chunks
    }

    const db = this.db
    const MAX = 1000
    let chunks = []
    try {
      // [修复防御]: 小程序端数据库单次 get() 上限 20 条（云函数端才是 100），
      // 按 20 条一批循环，否则首批 <100 即 break，检索池永远只有 ≤20 条切块
      for (let skip = 0; skip < MAX; skip += 20) {
        const res = await db.collection('kb_chunks')
          .skip(skip)
          .limit(20)
          .get()
        chunks.push(...(res.data || []))
        if ((res.data || []).length < 20) break
      }
    } catch (error) {
      console.warn('[knowledgeHub] kb_chunks 拉取失败（集合可能未创建）:', error.message)
    }

    chunks.forEach((c, idx) => { c._idx = idx })
    this._cache = { chunks, loadedAt: Date.now() }

    return courseId
      ? chunks.filter(c => !c.courseId || String(c.courseId) === String(courseId))
      : chunks
  }

  _invalidateCache() {
    this._cache = { chunks: null, loadedAt: 0 }
    // [T05 修复]: 同步失效笔记版本缓存，新建/编辑笔记后立即可检索
    this._notesVersionCache = null
  }

  _tokenize(text) {
    const rawTokens = String(text || '').toLowerCase()
      .match(/[a-z0-9]+|[\u4e00-\u9fa5]{2,}/g) || []
    const tokens = []
    rawTokens.forEach(token => {
      tokens.push(token)
      if (/^[\u4e00-\u9fa5]+$/.test(token) && token.length > 2) {
        for (let i = 0; i < token.length - 1; i++) {
          tokens.push(token.slice(i, i + 2))
        }
      }
    })
    return Array.from(new Set(tokens.filter(t => t.length > 1)))
  }

  _keywordScore(queryTokens, chunk) {
    const text = String(chunk.content || '').toLowerCase()
    const keywords = String(chunk.keywords || '').toLowerCase()
    let score = 0
    queryTokens.forEach(token => {
      if (text.includes(token)) score += token.length > 2 ? 3 : 1
      else if (keywords.includes(token)) score += 1
    })
    // 官方考点与当前笔记加权
    if (chunk.sourceType === 'official') score *= 1.15
    if (chunk.sourceType === 'currentNote') score *= 1.1
    return score
  }

  _cosine(vecA, vecB) {
    if (!vecA || !vecB || vecA.length !== vecB.length) return 0
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < vecA.length; i++) {
      dot += vecA[i] * vecB[i]
      normA += vecA[i] * vecA[i]
      normB += vecB[i] * vecB[i]
    }
    if (!normA || !normB) return 0
    return dot / (Math.sqrt(normA) * Math.sqrt(normB))
  }
}

let instance = null

function getKnowledgeHub() {
  if (!instance) {
    instance = new KnowledgeHub()
  }
  return instance
}

module.exports = {
  KnowledgeHub,
  getKnowledgeHub,
  REFUSAL_THRESHOLD,
  TOP_K
}
