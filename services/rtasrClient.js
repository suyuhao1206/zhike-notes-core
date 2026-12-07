/**
 * 实时语音转写大模型客户端（rtasr_llm，WebSocket 流式）
 *
 * 流程：
 *   1. start(): 向云函数 aiGateway(action='asrTicket') 请求已签名的 wss URL（密钥不出端）
 *   2. pushFrame(): RecorderManager onFrameRecorded 的 pcm 帧实时上送
 *   3. finish(): 发送结束帧，等待最终转写全文
 *
 * [H5 修复]:
 *   - start() 握手幂等结算：收到 started 立即 settle(true) 并冲刷缓存帧；
 *     超时（2.5s）/报错立即关闭旧 Socket 并 settle(false)，不再出现 started 后 Promise 永不 resolve 的死锁
 *   - finish() 区分 complete / partial：仅在收到 ls === true 且无帧丢失时 complete=true，
 *     断线/超时残缺文本只作 partial，页面据此降级整段转写
 *   - SocketTask.send 补齐 fail 回调置 _frameLoss，规避丢帧被误判完整
 */

class RTASRSession {
  constructor(options = {}) {
    this.onPartial = options.onPartial || null   // 实时部分文本回调 (text) => void
    this.socketTask = null
    this.started = false
    this.finished = false
    this.sessionId = ''
    this.segments = new Map()     // seg_id -> { text, final }
    this._startPromise = null
    this._finishPromise = null
    this._pendingFrames = []
    this._frameLoss = false
  }

  get collectedText() {
    return [...this.segments.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, seg]) => seg.text)
      .join('')
      .trim()
  }

  /**
   * 请求票据并建立 WebSocket 连接
   * @returns {Promise<boolean>} 是否成功建立连接并收到 started
   */
  start(timeoutMs = 2500) {
    if (this._startPromise) return this._startPromise
    this._startPromise = new Promise((resolve) => {
      let settled = false
      const settle = (ready, reason) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._settleStart = null
        if (!ready) {
          // [修复防御]: 握手失败/超时立即关旧 Socket，规避迟到回包引发幽灵录音
          console.warn('[rtasr] start_unavailable', reason)
          this.close()
        }
        resolve(ready)
      }
      const timer = setTimeout(() => settle(false, 'start_timeout'), timeoutMs)
      this._settleStart = settle

      const api = require('../api/api.js')
      api.getRtasrTicket().then(ticket => {
        if (settled) return
        if (!ticket || !ticket.url) return settle(false, 'missing_ticket')
        this.sessionId = ticket.uuid || ''
        const task = wx.connectSocket({ url: ticket.url, fail: () => settle(false, 'connect_failed') })
        this.socketTask = task

        task.onMessage((msg) => {
          if (this.finished) return
          this._handleMessage(msg)
          // [修复防御]: 仅在引擎 started 确认后冲刷缓存帧，规避 onOpen 时死循环丢帧
          if (this.started && this._pendingFrames.length) {
            this._pendingFrames.splice(0).forEach(frame => this.pushFrame(frame))
          }
        })

        task.onError(() => {
          if (!this.started) settle(false, 'socket_error')
          else this._notifyFinish(false, 'socket_error')
        })

        task.onClose(() => {
          if (!this.started) settle(false, 'closed_before_started')
          else this._notifyFinish(false, 'socket_closed')
        })
      }).catch((error) => {
        console.warn('[rtasr] ticket_failed', error && (error.message || error.errMsg))
        settle(false, 'ticket_failed')
      })
    })
    return this._startPromise
  }

  _handleMessage(msg) {
    let data
    try {
      data = JSON.parse(typeof msg.data === 'string' ? msg.data : '')
    } catch (e) {
      return
    }
    if (!data) return

    if (data.action === 'started') {
      this.started = true
      if (data.sid) this.sessionId = data.sid
      // [H5 修复]: started 到达立即结算握手 Promise，不再永久挂起
      if (this._settleStart) this._settleStart(true)
      return
    }
    if (data.action === 'error') {
      console.error('[rtasr] 引擎错误:', data.code, data.desc)
      this._engineError = `code=${data.code} desc=${data.desc || ''}`
      if (this._settleStart && !this.started) this._settleStart(false, 'engine_error')
      this._notifyFinish(false, 'engine_error')
      return
    }
    if (data.msg_type === 'result' && data.res_type === 'asr' && data.data && data.data.cn && data.data.cn.st) {
      const segId = data.data.seg_id || 0
      const st = data.data.cn.st
      const text = (st.rt || [])
        .map(rt => (rt.ws || []).map(ws => (ws.cw || []).map(cw => cw.w || '').join('')).join(''))
        .join('')
      if (text) {
        this.segments.set(segId, { text, final: st.type === '0' })
        if (typeof this.onPartial === 'function') {
          this.onPartial(this.collectedText)
        }
      }
      if (data.data.ls === true) {
        this.finished = true
        this._notifyFinish(true, 'provider_final')
      }
    }
  }

  /**
   * 上送音频帧（pcm_s16le 16k 单声道）
   */
  pushFrame(frameBuffer) {
    if (this.socketTask && this.started) {
      try {
        // [修复防御]: send 失败置帧丢失标记，杜绝丢帧文本被误判完整转写
        this.socketTask.send({
          data: frameBuffer,
          fail: () => {
            this._frameLoss = true
            console.warn('[rtasr] 帧发送失败，已标记帧丢失')
          }
        })
      } catch (e) {
        this._frameLoss = true
        console.warn('[rtasr] 帧发送失败:', e.message)
      }
    } else {
      // 连接尚未就绪时缓存，started 后补发（避免早开录音丢字）
      if (this._pendingFrames.length < 500) {
        this._pendingFrames.push(frameBuffer)
      }
    }
  }

  /**
   * 结束录音：发送结束帧并等待全部转写结果
   * @param {number} timeoutMs 等待超时
   * @returns {Promise<{text, provider, complete, reason}>}
   */
  finish(timeoutMs = 10000) {
    if (this._finishPromise) return this._finishPromise
    this._finishPromise = new Promise((resolve) => {
      const settle = (result) => {
        const terminal = result || {
          complete: false,
          reason: this._frameLoss ? 'frame_loss' : 'finish_timeout',
          text: this.collectedText,
          provider: 'rtasr'
        }
        if (typeof terminal.text !== 'string') {
          terminal.text = String(terminal.text || this.collectedText || '').trim()
        }
        resolve(terminal)
      }

      this._finishResolver = settle
      this._finishTimer = setTimeout(() => {
        this._notifyFinish(false, 'finish_timeout')
      }, timeoutMs)

      if (this.socketTask && this.started) {
        try {
          this.socketTask.send({
            data: JSON.stringify({ end: true, sessionId: this.sessionId }),
            fail: () => {
              this._frameLoss = true
              this._notifyFinish(false, 'end_frame_send_failed')
            }
          })
        } catch (e) {
          this._frameLoss = true
          console.warn('[rtasr] 结束帧发送失败:', e.message)
          this._notifyFinish(false, 'end_frame_send_failed')
        }
      } else {
        // 从未建立成功，直接以已收内容结算（partial）
        this._notifyFinish(false, 'never_started')
      }
    })
    return this._finishPromise
  }

  /**
   * [H5 修复]: 区分 complete 与 partial ——
   * 仅在收到 ls === true 且无帧丢失时 complete=true，防止断线/超时残缺文本被误标为完整转写
   */
  _notifyFinish(complete, reason) {
    if (this._terminal) return
    this._terminal = {
      complete: complete === true && !this._frameLoss,
      reason: reason || '',
      text: this.collectedText,
      provider: 'rtasr',
      analysis: []
    }
    clearTimeout(this._finishTimer)
    const resolve = this._finishResolver
    this._finishResolver = null
    if (resolve) resolve(this._terminal)
  }

  close() {
    this.finished = true
    if (this.socketTask) {
      try { this.socketTask.close({ code: 1000 }) } catch (e) { /* noop */ }
      this.socketTask = null
    }
  }
}

module.exports = RTASRSession
