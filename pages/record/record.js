Page({
  data: {
    pageError: '',
    isRecording: false,
    recordingTime: 0,
    recordingTimeText: '00:00',
    courseList: [],
    courseIndex: 0,
    selectedCourseName: '选择课程',
    noteList: [],
    selectedNote: null,
    selectedNoteTitle: '选择笔记（可选）',
    recordList: [],
    liveTranscript: '',
    // 速记中心三段式
    mode: 'audio', // audio | photo | text
    appendMode: false, // 追加到已有笔记（轻量开关）
    appendNoteIndex: 0,
    quickNoteTitle: '',
    quickNoteContent: ''
  },

  // [H5 修复防御]: recorderManager / timer 属非序列化对象，移出 data 改挂实例属性，
  // 避免塞入 setData 触发序列化报错与性能损耗
  _recorderManager: null,
  _timer: null,
  _recState: 'idle', // idle | authorizing | starting | recording | stopping | saved
  _rtasr: null,
  _lastPartialAt: 0,

  onLoad() {
    try {
      this.initRecorder();
      this.loadCourseList().catch((error) => {
        console.error('加载课程列表异常:', error);
        this.setData({ pageError: error.message || '加载课程失败' });
      });
      this.loadRecordList();
    } catch (e) {
      console.error('录音页初始化失败:', e);
      this.setData({ pageError: e.message || '录音页初始化失败' });
    }
  },

  onUnload() {
    if (this.data.isRecording) {
      this.stopRecord();
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._rtasr) {
      this._rtasr.close();
      this._rtasr = null;
    }
  },

  // [H4 修复]: onShow 同步刷新课程与录音列表（跨页新建课程/删除录音后回来可见）
  onShow() {
    this.applyPresetCourse();
    this.loadRecordList();
    if (!this.data.isRecording) {
      this.loadCourseList().catch(() => {});
    }
  },

  initRecorder() {
    if (!wx.getRecorderManager) {
      throw new Error('当前微信版本不支持录音接口，请升级微信后重试');
    }
    const recorderManager = wx.getRecorderManager();

    recorderManager.onStart(() => {
      console.log('录音开始');
      this._recState = 'recording';
      this.startTimer();
    });

    recorderManager.onPause(() => {
      console.log('录音暂停');
    });

    recorderManager.onResume(() => {
      console.log('录音恢复');
    });

    recorderManager.onStop((res) => {
      console.log('录音停止', res);
      this.handleRecordStop(res);
    });

    recorderManager.onError((err) => {
      console.error('录音错误', err);
      wx.showToast({
        title: '录音失败',
        icon: 'none'
      });
      // [T06 修复]: 报错后清理计时器与实时转写连接，避免计时器持续跳动、WebSocket 泄漏
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }
      if (this._rtasr) {
        try { this._rtasr.close(); } catch (e) { /* 忽略关闭异常 */ }
        this._rtasr = null;
      }
      this._recState = 'idle';
      this.setData({ isRecording: false });
    });

    // 实时转写：音频帧回调（format: 'pcm' + frameSize 才会触发）
    recorderManager.onFrameRecorded((res) => {
      if (res && res.frameBuffer && this._rtasr) {
        this._rtasr.pushFrame(res.frameBuffer);
      }
    });

    this._recorderManager = recorderManager;
  },

  retryInit() {
    this.setData({ pageError: '' });
    this.onLoad();
  },

  async loadCourseList() {
    try {
      const api = require('../../api/api.js');
      const courses = await api.getCourses();

      if (courses && courses.length > 0) {
        // 课程默认值优先级：globalData 预设（跨页带入）> 上次选择缓存 > 第一门
        const presetId = getApp().globalData.recordCourseId;
        const lastCourseId = wx.getStorageSync('record_last_course');
        let courseIndex = 0;
        if (presetId) {
          const i = courses.findIndex(c => String(c.id || c._id || '') === String(presetId));
          if (i > -1) courseIndex = i;
        } else if (lastCourseId) {
          const i = courses.findIndex(c => String(c.id || c._id || '') === String(lastCourseId));
          if (i > -1) courseIndex = i;
        }
        const selectedCourse = courses[courseIndex];
        const firstName = selectedCourse && selectedCourse.name ? selectedCourse.name : '选择课程';
        this.setData({ courseList: courses, courseIndex, selectedCourseName: firstName });
        wx.setStorageSync('record_last_course', selectedCourse.id || selectedCourse._id || '');
        this.loadNotesForCourse(selectedCourse.id || selectedCourse._id);
      } else {
        this.setData({
          courseList: [],
          selectedCourseName: '请先创建课程'
        });
      }
    } catch (error) {
      console.error('加载课程失败:', error);
      this.setData({
        courseList: [],
        selectedCourseName: '加载失败'
      });
      throw error;
    }
  },

  applyPresetCourse() {
    const presetId = getApp().globalData.recordCourseId;
    if (!presetId || this.data.courseList.length === 0) return;

    const index = this.data.courseList.findIndex(c => String(c.id || c._id || '') === String(presetId));
    if (index < 0 || index === this.data.courseIndex) return;

    const course = this.data.courseList[index];
    this.setData({
      courseIndex: index,
      selectedCourseName: course.name
    });
    this.loadNotesForCourse(course.id || course._id);
  },

  async loadNotesForCourse(courseId) {
    try {
      const api = require('../../api/api.js');
      const notes = await api.getNotes(courseId);
      this.setData({ 
        noteList: notes || [],
        selectedNote: null,
        selectedNoteTitle: notes && notes.length > 0 ? '选择笔记（可选）' : '该课程暂无笔记'
      });
    } catch (error) {
      console.error('加载笔记失败:', error);
      this.setData({ 
        noteList: [],
        selectedNote: null,
        selectedNoteTitle: '加载笔记失败'
      });
    }
  },

  loadRecordList() {
    const records = wx.getStorageSync('records') || [];
    const recordList = records.slice(0, 5).map(r => ({
      ...r,
      createTime: r.createTime || this.formatDateTime(new Date(r.id)),
      durationText: this.formatTime(r.duration || 0),
      statusText: this.getStatusText(r.status)
    }));

    this.setData({ recordList });
  },

  onCourseChange(e) {
    const index = parseInt(e.detail.value);
    const course = this.data.courseList[index];

    if (course) {
      this.setData({
        courseIndex: index,
        selectedCourseName: course.name
      });
      wx.setStorageSync('record_last_course', course.id || course._id || '');
      this.loadNotesForCourse(course.id || course._id);
    }
  },

  // ---- 速记中心三段式 ----
  switchMode(e) {
    if (this.data.isRecording) {
      wx.showToast({ title: '录音中，请先结束录音', icon: 'none' });
      return;
    }
    this.setData({ mode: e.currentTarget.dataset.mode || 'audio' });
  },

  // 拍图识别：直接跳 OCR 页（ocr 页已支持 courseId 入参）
  goOcr() {
    const course = this.data.courseList[this.data.courseIndex];
    if (!course) {
      wx.showToast({ title: '请先选择课程', icon: 'none' });
      return;
    }
    const courseId = course.id || course._id || '';
    wx.navigateTo({ url: `/pages/ocr/ocr?courseId=${courseId}` });
  },

  onQuickTitleInput(e) {
    this.setData({ quickNoteTitle: e.detail.value });
  },

  onQuickContentInput(e) {
    this.setData({ quickNoteContent: e.detail.value });
  },

  async quickSaveNote() {
    const title = (this.data.quickNoteTitle || '').trim();
    const content = (this.data.quickNoteContent || '').trim();
    if (!content) {
      wx.showToast({ title: '请输入正文内容', icon: 'none' });
      return;
    }
    const course = this.data.courseList[this.data.courseIndex];
    if (!course) {
      wx.showToast({ title: '请先选择课程', icon: 'none' });
      return;
    }
    try {
      wx.showLoading({ title: '保存中...', mask: true });
      const api = require('../../api/api.js');
      await api.saveNote({
        title: title || `${course.name} - 文字速记 ${this.formatDateTime(new Date())}`,
        content,
        courseId: course.id || course._id,
        courseName: course.name,
        createTime: new Date().toISOString(),
        updateTime: new Date().toISOString(),
        source: 'quick-text'
      });
      wx.hideLoading();
      this.setData({ quickNoteTitle: '', quickNoteContent: '' });
      wx.showToast({ title: '已保存到当前课程', icon: 'success' });
    } catch (error) {
      wx.hideLoading();
      console.error('快速保存失败:', error);
      wx.showToast({ title: '保存失败：' + (error.message || '未知错误'), icon: 'none' });
    }
  },

  openFullEditor() {
    const course = this.data.courseList[this.data.courseIndex];
    if (!course) {
      wx.showToast({ title: '请先选择课程', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/note-edit/note-edit?courseId=${course.id || course._id || ''}`
    });
  },

  // 「追加到已有笔记」轻量开关（替代原弹窗交互）
  onAppendModeChange(e) {
    const on = !!e.detail.value;
    if (on && this.data.noteList.length === 0) {
      wx.showToast({ title: '该课程暂无笔记，将创建新笔记', icon: 'none' });
      this.setData({ appendMode: false });
      return;
    }
    this.setData({ appendMode: on, selectedNote: null, selectedNoteTitle: '选择笔记（可选）' });
  },

  // 无课程时的新建课程入口
  goCreateCourse() {
    wx.navigateTo({ url: '/pages/courses/courses' });
  },

  onAppendNoteChange(e) {
    const index = parseInt(e.detail.value);
    const note = this.data.noteList[index];
    if (note) {
      this.setData({
        appendNoteIndex: index,
        selectedNote: note,
        selectedNoteTitle: note.title
      });
    }
  },

  clearSelectedNote() {
    this.setData({
      selectedNote: null,
      selectedNoteTitle: '选择笔记（可选）'
    });
  },

  toggleRecord() {
    if (this.data.isRecording) {
      this.stopRecord();
    } else {
      if (this.data.courseList.length === 0) {
        wx.showModal({
          title: '提示',
          content: '请先创建课程',
          confirmText: '去创建',
          success: (res) => {
            if (res.confirm) {
              wx.navigateTo({ url: '/pages/courses/courses' });
            }
          }
        });
        return;
      }
      
      this.ensureRecordPermission().then((granted) => {
        if (granted) {
          this.startRecord();
        }
      });
    }
  },

  ensureRecordPermission() {
    return new Promise((resolve) => {
      wx.getSetting({
        success: (res) => {
          const hasAuth = res.authSetting['scope.record'];
          if (hasAuth === true) {
            resolve(true);
            return;
          }

          wx.authorize({
            scope: 'scope.record',
            success: () => resolve(true),
            fail: () => {
              wx.showModal({
                title: '需要麦克风权限',
                content: '录音功能需要麦克风权限，请在设置中开启后重试。',
                confirmText: '去设置',
                success: (modalRes) => {
                  if (modalRes.confirm) {
                    wx.openSetting({
                      success: (settingRes) => {
                        resolve(!!settingRes.authSetting['scope.record']);
                      },
                      fail: () => resolve(false)
                    });
                  } else {
                    resolve(false);
                  }
                },
                fail: () => resolve(false)
              });
            }
          });
        },
        fail: () => resolve(false)
      });
    });
  },

  // 开始录音
  async startRecord() {
    // [H5 修复]: 点击即进入有限状态机，防止连点并发多条 Socket / 双录音
    if (this._recState !== 'idle') return;
    this._recState = 'authorizing';

    if (this.data.courseList.length === 0) {
      wx.showToast({
        title: '请先选择课程',
        icon: 'none'
      });
      this._recState = 'idle';
      return;
    }

    const recorderManager = this._recorderManager;
    if (!recorderManager) {
      wx.showToast({ title: '录音组件初始化失败', icon: 'none' });
      this._recState = 'idle';
      return;
    }

    // [H4 修复]: 开始录音即锁定目标快照（课程/笔记），杜绝转写收尾时写错目标笔记
    const selectedCourse = this.data.courseList[this.data.courseIndex] || {};
    this._recordTarget = {
      courseId: selectedCourse.id || selectedCourse._id || null,
      courseName: selectedCourse.name || '未分类课程',
      noteId: this.data.selectedNote ? (this.data.selectedNote._id || this.data.selectedNote.id) : null,
      noteSnapshot: this.data.selectedNote ? { ...this.data.selectedNote } : null
    };

    try {
      // 实时转写：录音开始前先建立 WebSocket 会话（拿票据 + 连接 + started 握手）
      const RTASRSession = require('../../services/rtasrClient.js');
      this._recState = 'starting';
      const session = new RTASRSession({
        onPartial: (text) => {
          // [P2] 实时字幕上屏：200ms 节流，避免高频 setData
          const now = Date.now();
          if (now - this._lastPartialAt < 200) return;
          this._lastPartialAt = now;
          this.setData({ liveTranscript: text });
        }
      });
      const sessionReady = await session.start();
      if (sessionReady) {
        this._rtasr = session;
        console.log('[rtasr] 实时转写会话已建立');
      } else {
        this._rtasr = null;
        console.warn('[rtasr] 实时转写会话建立失败，录音继续（结束后走云端转写）');
      }
    } catch (sessionError) {
      console.warn('[rtasr] 会话初始化异常:', sessionError.message);
      this._rtasr = null;
    }

    try {
      // format 用 pcm 才能拿到 onFrameRecorded 原始帧（实时转写要求 pcm_s16le 16k）
      recorderManager.start({
        duration: 5400000, // 最大 90 分钟
        sampleRate: 16000,
        numberOfChannels: 1,
        format: 'pcm',
        frameSize: 4 // KB，每 4KB 触发一次帧回调
      });
    } catch (e) {
      console.error('开始录音失败:', e);
      wx.showToast({ title: '无法开始录音', icon: 'none' });
      this._recState = 'idle';
      return;
    }

    this.setData({
      isRecording: true,
      recordingTime: 0,
      recordingTimeText: '00:00',
      liveTranscript: ''
    });
  },

  // 停止录音
  stopRecord() {
    const recorderManager = this._recorderManager;
    if (!recorderManager || this._recState === 'stopping') return;
    this._recState = 'stopping';
    try {
      recorderManager.stop();
    } catch (e) {
      console.error('停止录音失败:', e);
      this._recState = 'idle';
    }
  },

  // [H5 修复]: 临时音频持久化 —— 重启小程序后仍可重试转写
  persistAudio(tempFilePath) {
    return new Promise((resolve) => {
      const fs = wx.getFileSystemManager();
      // [T06 修复]: 从临时路径动态提取真实后缀（录音格式为 pcm，不再硬编码 .aac）
      const extMatch = /\.([a-zA-Z0-9]+)(?:\?.*)?$/.exec(String(tempFilePath || ''));
      const ext = extMatch ? extMatch[1].toLowerCase() : 'pcm';
      const savedPath = `${wx.env.USER_DATA_PATH}/record_${Date.now()}.${ext}`;
      fs.saveFile({
        tempFilePath,
        filePath: savedPath,
        success: () => resolve(savedPath),
        fail: (err) => {
          console.warn('[record] 音频持久化失败，退回临时路径:', err);
          resolve(tempFilePath);
        }
      });
    });
  },

  // 处理录音停止
  async handleRecordStop(res) {
    const { tempFilePath, duration } = res;
    // [H4 修复]: 课程取录音开始时的目标快照，而非停止时刻的页面残留状态
    const target = this._recordTarget || {};
    const courseId = target.courseId;
    const courseName = target.courseName || '未分类课程';

    // [H5 修复]: 先持久化音频到用户目录再入库
    const savedPath = await this.persistAudio(tempFilePath);

    // 创建记录
    const record = {
      id: Date.now(),
      courseId: courseId,
      courseName: courseName,
      noteId: target.noteId || null,
      duration: Math.floor(duration / 1000),
      status: 'processing',
      statusText: this.getStatusText('processing'),
      createTime: this.formatDateTime(new Date()),
      filePath: savedPath
    };

    // 保存到本地
    const records = wx.getStorageSync('records') || [];
    records.unshift(record);
    wx.setStorageSync('records', records);

    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }

    this._recState = 'saved';
    this.setData({
      isRecording: false,
      recordingTime: 0,
      recordingTimeText: '00:00',
      liveTranscript: '',
      recordList: [{ ...record, durationText: this.formatTime(record.duration || 0) }, ...this.data.recordList].slice(0, 5)
    });

    wx.showToast({
      title: '录音已保存',
      icon: 'success'
    });

    // 开始转写
    this.transcribeRecord(record);
  },

  async transcribeRecord(record) {
    const api = require('../../api/api.js');

    // P1 闭环：优先实时转写（录音期间已通过 WebSocket 流式上送）
    if (this._rtasr) {
      const session = this._rtasr;
      this._rtasr = null;
      wx.showLoading({ title: '实时转写收尾中...', mask: true });
      try {
        const result = await session.finish(10000);
        wx.hideLoading();
        session.close();
        const text = (result && result.text) || '';
        // [H5 修复防御]: 仅在 complete === true 时归档；断线/超时残缺文本只作预览，
        // 自动降级用持久化音频走云端整段转写
        if (text.length > 0 && result && result.complete) {
          return this.finalizeRecordTranscription(record, text, result.provider || 'rtasr');
        }
        console.warn('[rtasr] 实时转写不完整（complete=' + (result && result.complete) + '），降级整段转写');
      } catch (e) {
        wx.hideLoading();
        console.warn('[rtasr] 实时转写收尾失败:', e.message);
        session.close();
      }
    }

    return this.transcribeRecordWithXfyun(record, api);
  },

  /**
   * 转写收口：文本 → 结构化笔记 → 自动入库（kb_chunks）→ 脑图 → 完成弹窗
   * [H4 修复]: 目标锁定 —— 课程/笔记取录音开始快照；追加模式先拉取云端最新正文再幂等追加
   * （appendTranscript 语义：lastRecordId 已含本次录音则跳过，绝不重复追加）；
   * 脑图/摘要等派生字段局部更新，不回写整篇正文。
   */
  async finalizeRecordTranscription(record, transcribeResult, provider, analysis) {
    const api = require('../../api/api.js');
    wx.showLoading({ title: '整理笔记中...', mask: true });

    try {
      // 课程优先取录音开始时的快照（record.courseId/courseName）
      const course = (record.courseId || record.courseName)
        ? { id: record.courseId, name: record.courseName }
        : (this.data.courseList[this.data.courseIndex] || { id: null, name: '未分类' });
      const timestamp = this.formatDateTime(new Date());
      const providerLabel = provider === 'coze' ? 'Coze 转写' : provider === 'mock' ? '模拟转写' : '讯飞语音识别';
      const recordHeader = `【录音转写】\n时间：${timestamp}\n时长：${this.formatTime(record.duration)}\n来源：${providerLabel}\n\n${transcribeResult}`;

      let targetNoteId = record.noteId || (this._recordTarget && this._recordTarget.noteId) || null;
      let savedNote = null;
      let note = null;

      if (targetNoteId) {
        // 追加模式：先拉取云端最新正文，避免用旧快照覆盖另一设备的编辑
        const fresh = await api.getNoteById(targetNoteId).catch(() => null);
        if (fresh) {
          if (String(fresh.lastRecordId || '') === String(record.id)) {
            // [H4 修复防御]: 幂等 —— 该录音已追加过，直接跳过
            wx.hideLoading();
            // [T06 修复]: 幂等跳过分支同样复位录音状态机，防止后续无法再次录音
            this._recState = 'idle';
            this._recordTarget = null;
            this.updateRecordStatus(record.id, 'completed');
            return;
          }
          note = {
            ...fresh,
            content: `${fresh.content || ''}\n\n---\n${recordHeader}`,
            duration: (fresh.duration || 0) + record.duration,
            updateTime: new Date().toISOString(),
            lastRecordId: record.id,
            hasAI: provider !== 'mock',
            transcribeProvider: provider
          };
        } else {
          // 目标笔记已删除：转入待归档草稿（新建），不静默丢失转写文本
          targetNoteId = null;
        }
      }

      if (!targetNoteId) {
        note = {
          id: Date.now(),
          courseId: course.id || course._id,
          courseName: course.name,
          title: `${course.name} - 录音笔记 ${timestamp.split(' ')[0]}`,
          content: recordHeader,
          summary: '',
          duration: record.duration,
          createTime: new Date().toISOString(),
          fromRecord: true,
          recordId: record.id,
          hasAI: provider !== 'mock',
          transcribeProvider: provider
        };
      }

      savedNote = await api.saveNote(note);
      if (savedNote) {
        note.id = savedNote.id || note.id;
        note._id = savedNote._id;
      }

      try {
        wx.showLoading({ title: '生成脑图中...', mask: true });
        const mindMapResult = await api.generateMindMap(transcribeResult, {
          title: note.title || `${course.name} 录音笔记`
        });
        // [H4 修复]: 脑图/标签/摘要为派生字段，仅按源版本条件局部更新，绝不回写 content
        await api.saveNote({
          _id: note._id,
          id: note.id,
          summary: mindMapResult.summary || note.summary || '',
          tags: mindMapResult.tags || note.tags || [],
          mindMap: mindMapResult.mindMap,
          mermaidMindMap: mindMapResult.mermaid,
          updateTime: new Date().toISOString()
        }, { partial: true });
        note.summary = mindMapResult.summary || note.summary || '';
        note.mindMap = mindMapResult.mindMap;
      } catch (mindMapError) {
        console.warn('录音脑图生成失败，已保留转写笔记:', mindMapError);
      }
      wx.hideLoading();

      this.updateRecordStatus(record.id, 'completed');
      this._recState = 'idle';
      this._recordTarget = null;

      const doneTitle = provider === 'coze' ? '转写完成（已切换 Coze）' : provider === 'mock' ? '转写完成（模拟结果）' : '转写完成';
      const doneContent = provider === 'coze'
        ? `讯飞鉴权失败，已自动切换到 Coze 转写，共${transcribeResult.length}字。是否立即查看？`
        : provider === 'mock'
          ? `讯飞不可用，已返回模拟转写内容。是否立即查看？`
          : `讯飞转写完成，共${transcribeResult.length}字。是否立即查看？`;

      wx.showModal({
        title: doneTitle,
        content: doneContent,
        confirmText: '查看笔记',
        cancelText: '稍后再看',
        success: (res) => {
          if (res.confirm) {
            // [修复防御]: savedNote 可能为 falsy（云端保存异常被吞后返回空），
            // 原写法回调一触发即抛 Cannot read property '_id' of undefined
            const targetId = (savedNote && (savedNote._id || savedNote.id)) || note._id || note.id;
            if (!targetId) {
              wx.showToast({ title: '笔记已保存但无法定位', icon: 'none' });
              return;
            }
            wx.navigateTo({
              url: `/pages/note/note?id=${targetId}`
            });
          }
        }
      });
    } catch (error) {
      wx.hideLoading();
      console.error('转写收口失败:', error);
      this.updateRecordStatus(record.id, 'failed');
      this._recState = 'idle';
      this._recordTarget = null;

      wx.showModal({
        title: '转写失败',
        content: this.getTranscribeErrorHint(error),
        showCancel: false
      });
    }
  },

  /**
   * 兜底：实时会话不可用时，录音结束后走云端整段转写（aiGateway asr 通道）
   */
  async transcribeRecordWithXfyun(record, api) {
    wx.showLoading({ title: '云端转写中...', mask: true });

    try {
      const result = await api.transcribeAudio(record.filePath, { duration: record.duration });
      wx.hideLoading();

      const transcribeResult = String(result.text || result.answer || '').trim();
      if (!transcribeResult) {
        throw new Error('未返回有效转写文本，请检查录音音量或稍后重试');
      }

      return this.finalizeRecordTranscription(record, transcribeResult, result.provider || 'xfyun', result.analysis || []);
    } catch (error) {
      wx.hideLoading();
      console.error('云端转写失败:', error);
      this.updateRecordStatus(record.id, 'failed');

      // [T06 修复]: 兜底转写失败后复位录音状态机，防止再次点击录音被永久拦截
      this._recState = 'idle';
      this._recordTarget = null;

      wx.showModal({
        title: '转写失败',
        content: this.getTranscribeErrorHint(error),
        showCancel: false
      });
    }
  },

  getTranscribeErrorHint(error) {
    const message = (error && error.message) || String(error || '');

    if (message.includes('环境变量') || message.includes('XFYUN_') || message.includes('讯飞密钥未配置')) {
      return '讯飞密钥还没有配置完整。\n\n请到“开发配置”页面填写：\n讯飞 APPID\n讯飞 APIKey\n讯飞 APISecret\n\n保存后重新测试录音转写。';
    }

    if (message.includes('accessKeyId is not exist or forbidden') || message.includes('accessKeySecret')) {
      return '讯飞鉴权失败：当前 APIKey / APISecret 在讯飞侧无效、已停用，或没有这项服务权限。\n\n请到讯飞开放平台确认：\n1. 这组密钥是否仍然有效\n2. 是否开通了录音文件转写服务\n3. APIKey 与 APISecret 是否配对\n\n如果你愿意，我可以下一步直接帮你把默认转写改成优先走 Coze，讯飞只作为备选。';
    }

    if (message.includes('FunctionName') || message.includes('cloud.callFunction')) {
      return '当前版本的讯飞转写已经不再依赖云函数。\n\n请直接到“开发配置”页面填写讯飞 APPID、APIKey、APISecret，然后重新录音测试。';
    }

    return `讯飞转写失败：${message}\n\n请检查录音音量、网络连接，以及开发配置页里的讯飞密钥是否填写正确。`;
  },

  generateMockTranscription(record) {
    const templates = [
      '今天我们学习了以下重要内容：\n\n一、核心概念\n本节课主要讲解了基本概念和原理，需要重点理解其定义和内涵。\n\n二、重点知识\n1. 知识点一：这是本节课的第一个重点，需要熟练掌握。\n2. 知识点二：这是本节课的第二个重点，注意理解其应用场景。\n3. 知识点三：这是本节课的第三个重点，需要反复练习。\n\n三、难点解析\n本节课的难点在于如何将理论知识应用到实际问题中，需要多加练习。\n\n四、课后作业\n请完成教材P45页的练习题，下节课进行讲解。',
      '课程记录：\n\n本节课内容概要：\n\n1. 开篇回顾了上节课的重点内容\n2. 引入了新的概念和方法\n3. 通过实例讲解了具体应用\n4. 讨论了常见问题和解决方案\n\n关键要点：\n- 要点一：理解基本原理\n- 要点二：掌握核心方法\n- 要点三：注意实际应用\n\n补充说明：\n建议课后多做练习，巩固所学知识。',
      '课堂笔记：\n\n【课程主题】\n本节课的主题是......\n\n【主要内容】\n1. 第一部分：基础知识的讲解\n2. 第二部分：重点难点的分析\n3. 第三部分：实例演示和练习\n\n【重要结论】\n通过本节课的学习，我们得出了以下结论...\n\n【思考题】\n课后请思考以下问题...'
    ];
    
    const randomTemplate = templates[Math.floor(Math.random() * templates.length)];
    const course = this.data.courseList[this.data.courseIndex] || { name: '课程' };
    
    return `【${course.name}】录音转写\n\n时间：${this.formatDateTime(new Date())}\n时长：${this.formatTime(record.duration)}\n\n${randomTemplate}`;
  },

  // 更新记录状态
  updateRecordStatus(recordId, status) {
    const records = wx.getStorageSync('records') || [];
    const index = records.findIndex(r => r.id === recordId);
    if (index > -1) {
      records[index].status = status;
      wx.setStorageSync('records', records);
    }

    // 更新页面显示
    const recordList = this.data.recordList.map(r => {
      if (r.id === recordId) {
        return { ...r, status, statusText: this.getStatusText(status) };
      }
      return r;
    });
    this.setData({ recordList });
  },

  // 开始计时
  startTimer() {
    if (this._timer) {
      clearInterval(this._timer);
    }
    this._timer = setInterval(() => {
      const nextSeconds = this.data.recordingTime + 1;
      this.setData({
        recordingTime: nextSeconds,
        recordingTimeText: this.formatTime(nextSeconds)
      });
    }, 1000);
  },

  // 添加录音记录
  addRecordToList(record) {
    const recordList = this.data.recordList;
    const newRecord = {
      id: Date.now(),
      ...record,
      createTime: this.formatDateTime(new Date())
    };
    
    recordList.unshift(newRecord);
    this.setData({ recordList });
  },

  // 课程选择变化
  onCourseChangeLegacy(e) {
    const newIndex = parseInt(e.detail.value);
    const course = this.data.courseList[newIndex];
    this.setData({
      courseIndex: newIndex,
      selectedCourseName: (course && course.name) ? course.name : '选择课程',
      selectedNote: null,
      selectedNoteTitle: '选择笔记（可选）'
    });
    if (course) {
      this.loadNotesForCourse(course.id || course._id);
    }
  },

  // 查看录音详情
  async viewRecord(e) {
    const recordId = e.currentTarget.dataset.id;
    const records = wx.getStorageSync('records') || [];
    const record = records.find(item => String(item.id) === String(recordId));

    if (!record) {
      wx.showToast({
        title: '未找到录音记录',
        icon: 'none'
      });
      return;
    }

    try {
      const api = require('../../api/api.js');
      const notes = await api.getNotes();
      const matchedNote = (notes || []).find(note =>
        String(note.recordId || '') === String(record.id) ||
        String(note.lastRecordId || '') === String(record.id)
      );

      if (matchedNote) {
        wx.navigateTo({
          url: `/pages/note/note?id=${matchedNote._id || matchedNote.id}`
        });
        return;
      }
    } catch (error) {
      console.warn('查找录音关联笔记失败:', error);
    }

    if (record.status === 'failed') {
      wx.showModal({
        title: '转写失败',
        content: `这条录音暂未生成笔记。\n\n课程：${record.courseName || '未分类课程'}\n时长：${this.formatTime(record.duration || 0)}\n时间：${record.createTime || '未知'}\n\n是否重新转写？`,
        confirmText: '重新转写',
        cancelText: '关闭',
        success: (res) => {
          if (res.confirm) {
            this.retryTranscribeRecord(record);
          }
        }
      });
      return;
    }

    wx.showModal({
      title: '录音记录',
      content: `课程：${record.courseName || '未分类课程'}\n时长：${this.formatTime(record.duration || 0)}\n时间：${record.createTime || '未知'}\n状态：${this.getStatusText(record.status)}`,
      showCancel: false
    });
  },

  retryTranscribeRecord(record) {
    if (!record || !record.filePath) {
      wx.showToast({
        title: '找不到原始录音文件',
        icon: 'none'
      });
      return;
    }

    this.updateRecordStatus(record.id, 'processing');
    this.transcribeRecord(record);
  },

  deleteRecord(e) {
    const recordId = e.currentTarget.dataset.id;
    const record = this.data.recordList.find(item => String(item.id) === String(recordId));

    if (!record) {
      wx.showToast({
        title: '未找到录音记录',
        icon: 'none'
      });
      return;
    }

    wx.showModal({
      title: '删除录音记录',
      content: `将删除这条录音记录：\n\n课程：${record.courseName || '未分类课程'}\n时长：${this.formatTime(record.duration || 0)}\n时间：${record.createTime || '未知'}\n\n关联笔记不会被删除。`,
      confirmText: '删除',
      confirmColor: '#ff4d4f',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return;

        const records = wx.getStorageSync('records') || [];
        const nextRecords = records.filter(item => String(item.id) !== String(recordId));
        wx.setStorageSync('records', nextRecords);

        this.setData({
          recordList: this.data.recordList.filter(item => String(item.id) !== String(recordId))
        });

        wx.showToast({
          title: '已删除',
          icon: 'success'
        });
      }
    });
  },

  // 格式化时间（秒 -> MM:SS）
  formatTime(seconds) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  },

  getStatusText(status) {
    if (status === 'completed') return '已完成';
    if (status === 'processing') return '处理中';
    if (status === 'failed') return '失败';
    return '待处理';
  },

  // 格式化日期时间
  formatDateTime(date) {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    
    return `${year}-${month}-${day} ${hours}:${minutes}`;
  }
})
