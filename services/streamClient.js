/**
 * 流式答疑客户端（端侧）
 * 链路：插入 ai_stream_sessions 初始记录拿 docId → 开 db.watch 监听 →
 *      并行调 aiGateway(chat + streamDocId) → watch 增量喂入打字机缓冲队列平滑渲染。
 * 停止生成：关闭 watch、标记中止，保留已输出内容。
 *
 * [H7 修复]:
 *   - createStreamSettlement 单终态收口：watch 零增量或备路兜底时 finish() 直接落盘最终文本，
 *     杜绝打字机 rendered>=target 死等导致的永久假死
 *   - stop() 与完成/失败互斥，cancelled 状态下迟到回调一律丢弃
 */

const STREAM_COLLECTION = 'ai_stream_sessions'

/**
 * 单终态收口器：running → done | error | cancelled，状态迁移后所有回调失效
 */
function createStreamSettlement({ cleanup, onDone, onError, showFinalText }) {
  let state = 'running'
  return {
    active: () => state === 'running',
    state: () => state,
    finish(result) {
      if (state !== 'running') return
      if (!result || typeof result.content !== 'string') return this.fail(new Error('INVALID_STREAM_RESULT'))
      state = 'done'
      cleanup()
      // [修复防御]: watch 零增量或备路兜底时直接落盘终态，规避打字机永久死锁
      if (showFinalText) showFinalText(result.content)
      if (onDone) onDone(result)
    },
    fail(error) {
      if (state !== 'running') return
      state = 'error'
      cleanup()
      console.warn('[chat] stream_failed', (error && (error.code || error.name)) || '', (error && error.message) || '')
      if (onError) onError(error)
    },
    stop() {
      if (state !== 'running') return false
      state = 'cancelled'
      cleanup()
      return true
    }
  }
}

/**
 * 发起流式答疑
 * @returns {{ stop: Function, docId: Promise<string> }}
 */
function startStreamChat({ messages, channel = 'fast', options = {}, onText, onDone, onError }) {
  const db = wx.cloud.database()
  let watcher = null
  let lastWatchedLength = 0

  // 打字机缓冲：watch 推送可能一次跳几十字，按 ~25ms/2-3 字平滑吐出
  let target = ''
  let rendered = 0
  let typerTimer = null
  const startTyper = () => {
    if (typerTimer) return
    typerTimer = setInterval(() => {
      if (rendered >= target.length) {
        if (typerTimer) {
          clearInterval(typerTimer)
          typerTimer = null
        }
        return
      }
      rendered = Math.min(target.length, rendered + 2)
      if (onText) onText(target.slice(0, rendered))
    }, 25)
  }

  const settlement = createStreamSettlement({
    cleanup() {
      if (watcher) { try { watcher.close() } catch (e) { /* noop */ } watcher = null }
      if (typerTimer) { clearInterval(typerTimer); typerTimer = null }
    },
    onDone,
    onError,
    // 终态直接落盘全部文本并触发一次渲染（替代死等 rendered 追平）
    showFinalText(fullText) {
      target = fullText
      rendered = fullText.length
      if (typerTimer) { clearInterval(typerTimer); typerTimer = null }
      if (onText) onText(fullText)
    }
  })

  // 1) 插入初始会话记录
  const docIdPromise = db.collection(STREAM_COLLECTION).add({
    data: {
      status: 'routing',
      stageText: '思考中...',
      content: '',
      citations: [],
      refused: false,
      createdAt: db.serverDate(),
      updatedAt: db.serverDate()
    }
  }).then(res => {
    const docId = res._id

    if (!settlement.active()) return docId

    // 2) 开启实时监听
    watcher = db.collection(STREAM_COLLECTION).doc(docId).watch({
      onChange(snapshot) {
        if (!settlement.active()) return
        const doc = (snapshot.docs && snapshot.docs[0]) || (snapshot.docChanges && snapshot.docChanges[0] && snapshot.docChanges[0].doc)
        if (!doc) return
        const text = doc.content || ''
        if (text.length > lastWatchedLength) {
          lastWatchedLength = text.length
          target = text
          startTyper()
        }
        if (doc.status === 'done') {
          settlement.finish({ content: doc.content || '', citations: doc.citations || [], refused: !!doc.refused, model: doc.model || '', docId })
        } else if (doc.status === 'error') {
          settlement.fail(new Error(doc.error || 'AI 服务异常'))
        }
      },
      onError(err) {
        console.warn('[streamClient] watch 断开:', err)
        // watch 异常但网关请求仍在跑：不立刻 fail，等网关回调兜底
      }
    })

    // 3) 并行触发网关（流式写库）
    wx.cloud.callFunction({
      name: 'aiGateway',
      data: { action: 'chat', payload: { channel, messages, ...options, streamDocId: docId } }
    }).then(res => {
      if (!settlement.active()) return
      const result = res.result || {}
      if (!result.ok) {
        settlement.fail(new Error(result.error || '网关返回失败'))
        return
      }
      // 网关已终态写库；watch 丢失/零增量时用返回值兜底直接落盘
      settlement.finish({ content: result.data.content || '', citations: [], refused: false, model: result.data.model || '', docId })
    }).catch(err => {
      settlement.fail(new Error(err.errMsg || '云函数调用失败'))
    })

    return docId
  }).catch(err => {
    settlement.fail(new Error(err.errMsg || '创建流式会话失败'))
    return null
  })

  return {
    docId: docIdPromise,
    // 停止生成：关 watch 保留已输出内容
    stop() {
      const stoppedNow = settlement.stop()
      docIdPromise.then(docId => {
        if (!docId) return
        db.collection(STREAM_COLLECTION).doc(docId).update({
          data: { status: 'stopped', updatedAt: db.serverDate() }
        }).catch(() => {})
      })
      return stoppedNow
    }
  }
}

module.exports = { startStreamChat, createStreamSettlement }
