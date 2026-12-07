// components/ai-chat/ai-chat.js — 统一 AI 答疑组件（流式 + RAG 溯源 + 硬拒答引导）
const { startStreamChat } = require('../../services/streamClient')
const { getKnowledgeHub } = require('../../services/knowledgeHub')
const { renderMarkdown } = require('../../utils/markdown')
const { haptic } = require('../../utils/util')

const DEFAULT_FOLLOWUPS = ['举个代码例子', '出一道练习题', '容易错在哪里？']
let msgSeq = 0

Component({
  properties: {
    courseId: { type: String, value: '' },
    courseName: { type: String, value: '' },
    noteId: { type: String, value: '' },
    placeholder: { type: String, value: '输入你的问题...' }
  },

  data: {
    messages: [],
    inputValue: '',
    isStreaming: false,
    deepMode: false,
    scrollInto: '',
    showFollowups: true,
    followups: DEFAULT_FOLLOWUPS
  },

  lifetimes: {
    attached() {
      this._history = []
      // [H7 修复]: 轮次锁 —— send/stop/切换课程/卸载时递增，旧轮次回调一律丢弃
      this._turn = 0
      this._lastRenderAt = 0
      this._stream = null
      this.updateScopeName()
    },
    // [H7 修复防御]: 组件卸载时终止流式会话并递增轮次，杜绝悬挂 timer 与卸载后 setData
    detached() {
      this._turn++
      if (this._stream) {
        try { this._stream.stop() } catch (e) { /* noop */ }
        this._stream = null
      }
    }
  },

  observers: {
    'courseId, courseName'() {
      this.updateScopeName()
    }
  },

  methods: {
    updateScopeName() {
      const { courseId, courseName } = this.data
      const scopeName = courseId ? `《${courseName || courseId}》（官方考点 + 你的笔记）` : '全部课程（官方考点 + 你的笔记）'
      this.setData({ scopeName })
    },

    toggleDeep() {
      haptic('light') // [P2] 视触联动
      this.setData({ deepMode: !this.data.deepMode })
      wx.showToast({ title: this.data.deepMode ? '已切换深度推导（慢模型）' : '已切换快速回答', icon: 'none' })
    },

    onInput(e) {
      this.setData({ inputValue: e.detail.value })
    },

    onFollowup(e) {
      this.setData({ inputValue: e.currentTarget.dataset.q })
      this.send()
    },

    // 检索 + 组装上下文
    async buildContext(query) {
      const stageTexts = []
      try {
        const hub = getKnowledgeHub()
        const result = await hub.retrieve(query, { courseId: this.data.courseId, topK: 5 })
        if (result && result.hit && result.snippets.length) {
          const citations = result.snippets.map(s => ({
            title: s.title || '课程资料',
            sourceType: s.sourceType === 'official' ? 'official' : 'note',
            noteId: s.noteId || '',
            content: s.content || ''
          }))
          const officialCount = citations.filter(c => c.sourceType === 'official').length
          stageTexts.push(`📚 已命中 ${officialCount} 条官方考点、${citations.length - officialCount} 条个人笔记，正在组织回答...`)
          const contextBlock = citations.map((c, i) => `[${i + 1}] ${c.title}（${c.sourceType === 'official' ? '官方考点' : '个人笔记'}）\n${c.content}`).join('\n\n')
          return {
            refused: false,
            citations,
            stageText: stageTexts[0],
            messages: [
              { role: 'system', content: '你是课程答疑助手。只依据下方课程资料回答问题，回答中用 [编号] 标注引用来源；若资料不足以回答，直接说明资料未覆盖该问题，不要编造。\n\n【课程资料】\n' + contextBlock },
              ...this._history.slice(-4),
              { role: 'user', content: query }
            ]
          }
        }
        return { refused: true, refusalReason: (result && result.refusalReason) || '', citations: [], stageText: '🔍 未命中课程资料', messages: [] }
      } catch (error) {
        console.warn('[ai-chat] 检索失败，直接走模型:', error)
        stageTexts.push('🔍 检索暂不可用，直接回答...')
        return {
          refused: false,
          citations: [],
          stageText: stageTexts[0],
          messages: [
            { role: 'system', content: '你是课程答疑助手，用清晰的步骤回答学习问题。' },
            ...this._history.slice(-4),
            { role: 'user', content: query }
          ]
        }
      }
    },

    async send() {
      const query = (this.data.inputValue || '').trim()
      if (!query || this.data.isStreaming) return

      haptic('light') // [P2] 发送瞬间轻触反馈，复刻 Telegram iOS

      // [H7 修复]: 新一轮开始前终止上一轮可能残留的流式会话并递增轮次
      this._turn++
      const turn = this._turn
      if (this._stream) {
        try { this._stream.stop() } catch (e) { /* noop */ }
        this._stream = null
      }

      const messages = [...this.data.messages]
      messages.push({ key: `u${++msgSeq}`, role: 'user', content: query })
      const aiMsg = { key: `a${++msgSeq}`, role: 'ai', content: '', html: '', citations: [], stageText: '🔍 正在检索课程资料...', done: false, refused: false }
      messages.push(aiMsg)
      const aiIndex = messages.length - 1
      this.setData({ messages, inputValue: '', isStreaming: true, scrollInto: `msg-${aiIndex}` })

      // RAG 检索（带阶段提示）；检索返回后先校验轮次
      const context = await this.buildContext(query)
      if (turn !== this._turn) return

      if (context.refused) {
        aiMsg.refused = true
        aiMsg.stageText = ''
        aiMsg.done = true
        this.setData({ [`messages[${aiIndex}]`]: aiMsg, isStreaming: false })
        this._history.push({ role: 'user', content: query }, { role: 'assistant', content: '（拒答：课程资料未覆盖）' })
        return
      }

      aiMsg.stageText = context.stageText
      this.setData({ [`messages[${aiIndex}]`]: aiMsg })

      this._stream = startStreamChat({
        messages: context.messages,
        channel: this.data.deepMode ? 'slow' : 'fast',
        options: { temperature: 0.4, maxTokens: 2000 },
        onText: (fullText) => {
          // [H7 修复防御]: 旧轮次回调一律丢弃，杜绝跨轮串台
          if (turn !== this._turn) return
          aiMsg.content = fullText
          aiMsg.html = renderMarkdown(fullText)
          // [H7 修复]: 80ms 节流增量更新，替代 40FPS 全量 setData
          const now = Date.now()
          if (now - this._lastRenderAt < 80) return
          this._lastRenderAt = now
          this.setData({ [`messages[${aiIndex}]`]: aiMsg, scrollInto: 'msg-bottom' })
        },
        onDone: (result) => {
          if (turn !== this._turn) return
          aiMsg.done = true
          aiMsg.stageText = ''
          aiMsg.content = result.content || aiMsg.content
          aiMsg.html = renderMarkdown(aiMsg.content)
          aiMsg.citations = context.citations || []
          aiMsg.elapsed = ''
          this.setData({
            [`messages[${aiIndex}]`]: aiMsg,
            isStreaming: false,
            scrollInto: 'msg-bottom'
          })
          this._history.push({ role: 'user', content: query }, { role: 'assistant', content: aiMsg.content })
          this.triggerEvent('answerdone', { question: query, answer: aiMsg.content, citations: aiMsg.citations, refused: false })
        },
        onError: (err) => {
          if (turn !== this._turn) return
          aiMsg.done = true
          aiMsg.stageText = ''
          if (!aiMsg.content) aiMsg.content = '抱歉，回答生成失败：' + err.message
          aiMsg.html = renderMarkdown(aiMsg.content)
          this.setData({ [`messages[${aiIndex}]`]: aiMsg, isStreaming: false })
          this.triggerEvent('answererror', { error: err.message })
        }
      })
    },

    stop() {
      // [H7 修复]: 停止即递增轮次，检索/建档/流式各阶段的旧回调全部失效
      this._turn++
      if (this._stream) {
        try { this._stream.stop() } catch (e) { /* noop */ }
        this._stream = null
      }
      // 保留已输出内容
      this.setData({ isStreaming: false })
      const messages = this.data.messages
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'ai' && !messages[i].done) {
          const aiMsg = { ...messages[i], done: true, stageText: '' }
          aiMsg.html = renderMarkdown(aiMsg.content || '（已停止生成）')
          this.setData({ [`messages[${i}]`]: aiMsg })
          break
        }
      }
    },

    copyAnswer(e) {
      const idx = e.currentTarget.dataset.msg
      const msg = this.data.messages[idx]
      if (!msg) return
      wx.setClipboardData({ data: msg.content, success: () => wx.showToast({ title: '已复制', icon: 'success' }) })
    },

    saveToNote(e) {
      const idx = e.currentTarget.dataset.msg
      const msg = this.data.messages[idx]
      if (!msg) return
      this.triggerEvent('savetonote', { question: '', answer: msg.content })
    },

    viewCitation(e) {
      const { msg, cite } = e.currentTarget.dataset
      const citation = (this.data.messages[msg] || {}).citations?.[cite]
      if (!citation) return
      if (citation.sourceType === 'official') {
        wx.showModal({ title: `官方考点 · ${citation.title}`, content: citation.content, showCancel: false })
      } else if (citation.noteId) {
        wx.navigateTo({ url: `/pages/note/note?id=${citation.noteId}` })
      } else {
        wx.showModal({ title: citation.title || '个人笔记', content: citation.content, showCancel: false })
      }
    },

    expandScope() {
      this.setData({ courseId: '', courseName: '' })
      this.updateScopeName()
      wx.showToast({ title: '已切换为全部课程范围', icon: 'none' })
    },

    goQuickNote() {
      wx.switchTab({ url: '/pages/record/record' })
    }
  }
})
