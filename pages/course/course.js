const api = require('../../api/api.js');

function sameId(a, b) {
  return String(a || '') === String(b || '');
}

Page({
  data: {
    courseId: null,
    courseInfo: {
      name: '',
      noteCount: 0,
      createTime: ''
    },
    noteList: [],
    currentTab: 'source',

    // 课程记忆摘要（可折叠）
    courseMemory: null,
    memoryExpanded: false,
    memoryText: '',

    // Chat state
    messages: [],
    inputValue: '',
    isSending: false,
    currentQuestion: '',
    scrollToId: '',

    // 练习（脑图生成）state
    isGeneratingWorkbench: false,
    workbenchTitle: '',
    workbenchOutput: ''
  },

  onLoad(options) {
    if (options.id) {
      this.setData({ courseId: options.id });
      this.loadCourseInfo();
      this.loadNoteList();
      this.loadCourseMemory();
    }
  },

  onShow() {
    this.loadNoteList();
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.tab;
    this.setData({ currentTab: tab });
  },

  toggleMemory() {
    this.setData({ memoryExpanded: !this.data.memoryExpanded });
  },

  async loadCourseInfo() {
    try {
      const courses = await api.getCourses();
      const course = courses.find(c => sameId(c._id, this.data.courseId) || sameId(c.id, this.data.courseId));

      if (course) {
        this.setData({
          courseInfo: {
            id: course._id || course.id,
            name: course.name,
            noteCount: 0,
            createTime: course.createTime || ''
          }
        });
      }
    } catch (error) {
      console.error('加载课程信息失败:', error);
    }
  },

  async loadNoteList() {
    try {
      const notes = await api.getNotes(this.data.courseId);

      const noteList = notes.map(note => ({
        ...note,
        createTime: this.formatTime(note.createTime || note.updateTime),
        summary: note.summary || (note.content ? note.content.substring(0, 50) + '...' : '暂无摘要')
      }));

      const courseInfo = { ...this.data.courseInfo, noteCount: noteList.length };
      this.setData({ noteList, courseInfo });
    } catch (error) {
      console.error('加载笔记列表失败:', error);
    }
  },

  /**
   * 课程记忆摘要（course_memory：已学章节/高频公式/易混概念）
   * api.getCourseMemory 自带 800ms 超时兜底，失败/无数据返回 null（隐藏记忆条）
   */
  async loadCourseMemory() {
    try {
      const memory = await api.getCourseMemory(this.data.courseId);
      if (!memory) {
        this.setData({ courseMemory: null, memoryText: '' });
        return;
      }
      const parts = [];
      if (memory.learnedChapters) parts.push(`已学章节：${memory.learnedChapters}`);
      if (memory.keyFormulas) parts.push(`高频公式：${memory.keyFormulas}`);
      if (memory.confusable) parts.push(`易混概念：${memory.confusable}`);
      this.setData({
        courseMemory: memory,
        memoryText: parts.join('；')
      });
    } catch (error) {
      console.warn('课程记忆读取失败:', error.message);
      this.setData({ courseMemory: null, memoryText: '' });
    }
  },

  formatTime(timeStr) {
    if (!timeStr) return '未知时间';
    const date = new Date(timeStr);
    const now = new Date();
    const diff = now - date;

    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes}分钟前`;
    if (hours < 24) return `${hours}小时前`;
    if (days < 7) return `${days}天前`;

    return `${date.getMonth() + 1}月${date.getDate()}日`;
  },

  // --- 笔记 Tab：快捷操作（全部自动带当前 courseId） ---
  goToNote(e) {
    const noteId = e.currentTarget.dataset.id;
    wx.navigateTo({
      url: `/pages/note/note?id=${noteId}`
    });
  },

  createTextNote() {
    wx.navigateTo({
      url: `/pages/note-edit/note-edit?courseId=${this.data.courseId}`
    });
  },

  recordForCourse() {
    // switchTab 无法带参：通过 globalData 暂存，record 页 onShow 读取
    const app = getApp();
    app.globalData.recordCourseId = this.data.courseId;
    wx.switchTab({
      url: '/pages/record/record'
    });
  },

  photoForCourse() {
    wx.navigateTo({
      url: `/pages/ocr/ocr?courseId=${this.data.courseId}`
    });
  },

  // --- 问 AI（组件化：流式答疑 + RAG 溯源，见 components/ai-chat） ---
  // 组件「存入笔记」事件：把回答追加为该课程笔记
  onAiChatSaveToNote(e) {
    const { answer } = e.detail || {};
    if (!answer) return;
    wx.showModal({
      title: '存入笔记',
      editable: true,
      placeholderText: '输入标题（留空用「AI 答疑整理」）',
      success: async (res) => {
        if (!res.confirm) return;
        const title = (res.content || '').trim() || `AI 答疑整理 ${new Date().toLocaleDateString()}`;
        try {
          await api.saveNote({
            id: Date.now(),
            courseId: this.data.courseInfo.id || this.data.courseInfo._id || null,
            courseName: this.data.courseInfo.name || '未分类',
            title,
            content: answer,
            summary: '',
            createTime: new Date().toISOString()
          });
          wx.showToast({ title: '已存入笔记', icon: 'success' });
        } catch (error) {
          console.error('存入笔记失败:', error);
          wx.showToast({ title: '保存失败', icon: 'none' });
        }
      }
    });
  },


  // --- 练习 Tab ---
  /**
   * 聚合整门课的笔记文本（每篇 title+summary+content，总长截断 ~8000 字）
   * 默认取前 3 篇笔记参与聚合
   */
  getCourseContext(maxNotes = 3, maxTotalLength = 8000) {
    const notes = this.data.noteList.slice(0, maxNotes);
    let context = '';
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const piece = `【笔记 ${i + 1}：${n.title}】\n${n.summary || ''}\n${n.content || ''}\n\n`;
      if (context.length + piece.length > maxTotalLength) {
        context += piece.substring(0, Math.max(0, maxTotalLength - context.length));
        break;
      }
      context += piece;
    }
    return context.trim();
  },

  async generateMindMap() {
    const context = this.getCourseContext();
    if (!context) {
      wx.showToast({ title: '暂无笔记内容', icon: 'none' });
      return;
    }

    this.setData({
      isGeneratingWorkbench: true,
      workbenchTitle: '课程知识脑图',
      workbenchOutput: ''
    });

    try {
      const result = await api.generateMindMap(context, { title: this.data.courseInfo.name });
      const mermaidText = result.mermaid || result.mermaidMindMap || JSON.stringify(result.mindMap, null, 2);
      this.setData({ workbenchOutput: mermaidText });
      wx.showToast({ title: '生成完毕', icon: 'success' });
    } catch (e) {
      this.setData({ workbenchOutput: '思维导图生成失败' });
    } finally {
      this.setData({ isGeneratingWorkbench: false });
    }
  },

  // 生成本课测验（整课维度，exam 页按 courseId 加载资料）
  generateExam() {
    if (this.data.noteList.length === 0) {
      wx.showToast({ title: '请先创建笔记', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/exam/exam?courseId=${this.data.courseId}`
    });
  },

  // 本课背诵闪卡（按课程维度）
  reviewCards() {
    if (this.data.noteList.length === 0) {
      wx.showToast({ title: '请先创建笔记', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/flashcard/flashcard?courseId=${this.data.courseId}`
    });
  },

  // 考前急救包（按课程维度）
  openEmergency() {
    if (this.data.noteList.length === 0) {
      wx.showToast({ title: '请先创建笔记', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/emergency/emergency?courseId=${this.data.courseId}`
    });
  },

  copyWorkbenchOutput() {
    if (!this.data.workbenchOutput) return;
    wx.setClipboardData({
      data: this.data.workbenchOutput,
      success: () => wx.showToast({ title: '已复制全部内容', icon: 'success' })
    });
  }
})
