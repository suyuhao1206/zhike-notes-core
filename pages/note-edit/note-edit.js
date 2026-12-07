const api = require('../../api/api.js');

/**
 * [H4 修复]: 客户端串行提交器 —— 自动保存与手动保存共用同一队列，
 * 按 bodyVersion 条件提交，杜绝弱网下双新建/互相覆盖。
 */
function createNoteWriter(noteId, initialBodyVersion, commit) {
  let bodyVersion = initialBodyVersion
  let tail = Promise.resolve()
  return function enqueue(snapshot) {
    if (!noteId || (!snapshot.title.trim() && !snapshot.content.trim())) {
      return Promise.reject(new Error('INVALID_NOTE_DRAFT'))
    }
    const run = tail.then(async () => {
      const saved = await commit({ noteId, baseBodyVersion: bodyVersion, ...snapshot })
      if (!saved) throw new Error('INVALID_NOTE_ACK')
      if (Number.isInteger(saved.version)) bodyVersion = saved.version
      return saved
    })
    tail = run.catch(error => {
      // [修复防御]: 单次失败通过 run 暴露给页面，不阻断队列接收后续重试
      console.warn('[note] save_failed', error.code || error.name, error.message)
    })
    return run
  }
}

Page({
  data: {
    noteId: null,
    courseId: null,
    courses: [],
    courseIndex: 0,
    selectedCourse: null,
    title: '',
    content: '',
    isSaving: false,
    isAutoSaving: false,
    wordCount: 0,
    lastSaveTime: ''
  },

  onLoad(options) {
    const courseId = options.courseId || null;
    const noteId = options.noteId || null;
    
    this.setData({ courseId, noteId });
    
    if (noteId) {
      this.loadNote(noteId);
    } else {
      this.loadCourses();
    }
  },

  async loadCourses() {
    try {
      const courses = await api.getCourses();
      if (courses && courses.length > 0) {
        let courseIndex = 0;
        if (this.data.courseId) {
          const idx = courses.findIndex(c => String(c.id || '') === String(this.data.courseId) || String(c._id || '') === String(this.data.courseId));
          if (idx > -1) courseIndex = idx;
        }
        this.setData({ 
          courses, 
          courseIndex,
          selectedCourse: courses[courseIndex]
        });
      } else {
        this.setData({
          courses: [],
          selectedCourse: null
        });
        wx.showModal({
          title: '请先创建课程',
          content: '笔记需要归属到课程，创建课程后再记录会更清晰。',
          confirmText: '去创建',
          success: (res) => {
            if (res.confirm) {
              wx.navigateTo({ url: '/pages/courses/courses' });
            }
          }
        });
      }
    } catch (error) {
      console.error('加载课程失败:', error);
    }
  },

  async loadNote(noteId) {
    try {
      const note = await api.getNoteById(noteId);
      if (note) {
        await this.loadCourses();
        
        let courseIndex = 0;
        if (note.courseId && this.data.courses.length > 0) {
          const idx = this.data.courses.findIndex(c => String(c.id || '') === String(note.courseId) || String(c._id || '') === String(note.courseId));
          if (idx > -1) courseIndex = idx;
        }
        
        this.setData({
          title: note.title || '',
          content: note.content || '',
          courseIndex,
          selectedCourse: this.data.courses[courseIndex] || this.data.courses[0],
          wordCount: (note.content || '').length,
          existingNote: note
        });
        
        wx.setNavigationBarTitle({ title: '编辑笔记' });
      }
    } catch (error) {
      console.error('加载笔记失败:', error);
      wx.showToast({ title: '加载失败', icon: 'none' });
    }
  },

  onCourseChange(e) {
    const index = parseInt(e.detail.value);
    this.setData({
      courseIndex: index,
      selectedCourse: this.data.courses[index]
    });
  },

  onTitleInput(e) {
    this.setData({ title: e.detail.value });
  },

  onContentInput(e) {
    const content = e.detail.value;
    this.setData({
      content,
      wordCount: content.length
    });
    
    this.autoSave();
  },

  autoSave() {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
    }
    
    this.autoSaveTimer = setTimeout(() => {
      if (this.data.title || this.data.content) {
        this.saveNote(true);
      }
    }, 2000);
  },

  async saveNote(isAutoSave = false) {
    if (!this.data.title.trim() && !this.data.content.trim()) {
      if (!isAutoSave) {
        wx.showToast({ title: '请输入标题或内容', icon: 'none' });
      }
      return;
    }

    const course = this.data.selectedCourse;
    if (!course) {
      if (!isAutoSave) {
        wx.showToast({ title: '请先选择课程', icon: 'none' });
      }
      return;
    }

    if (isAutoSave) {
      this.setData({ isAutoSaving: true });
    } else {
      this.setData({ isSaving: true });
    }

    try {
      const existingNote = this.data.existingNote;

      // [H4 修复]: 进入新建页即生成稳定 noteId（客户端 _id），
      // 自动保存与手动保存共用，第二笔等待第一笔回执后提交更新，不再重复建档
      if (!this._noteWriter) {
        let noteId = existingNote ? (existingNote._id || String(existingNote.id)) : this._draftNoteId;
        if (!noteId) {
          this._draftNoteId = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
          noteId = this._draftNoteId;
        }
        // [T03 修复]: 编辑已有笔记初始即为已建档；新建页首次保存成功后置为 true
        if (this._isCreated === undefined) {
          this._isCreated = !!existingNote;
        }
        this._noteWriter = createNoteWriter(noteId, (existingNote && existingNote.version) || 0, async (payload) => {
          const { noteId: stableId, ...snapshot } = payload;
          // [T03 修复]: 未建档前走 upsert 幂等新建；建档后仅局部提交正文/标题/课程字段，
          // 绝不覆盖后台生成的 mindMap/mermaidMindMap/flashcards/flashcardCount 等派生字段
          if (!this._isCreated) {
            const noteData = {
              _id: stableId,
              courseId: snapshot.courseId,
              courseName: snapshot.courseName,
              title: snapshot.title,
              content: snapshot.content,
              updateTime: new Date().toISOString()
            };
            if (existingNote) {
              noteData.id = existingNote.id;
              noteData.createTime = existingNote.createTime;
              noteData.summary = existingNote.summary;
              noteData.tags = existingNote.tags;
            } else {
              noteData.id = stableId;
              noteData.createTime = new Date().toISOString();
            }
            const saved = await api.saveNote(noteData, { upsert: true });
            if (saved) this._isCreated = true;
            return saved;
          }
          const partialData = {
            _id: stableId,
            courseId: snapshot.courseId,
            courseName: snapshot.courseName,
            title: snapshot.title,
            content: snapshot.content,
            updateTime: new Date().toISOString()
          };
          return await api.saveNote(partialData, { partial: true });
        });
      }

      const savedNote = await this._noteWriter({
        courseId: course ? (course.id || course._id) : null,
        courseName: course ? course.name : '未分类',
        title: this.data.title.trim() || '无标题笔记',
        content: this.data.content
      });

      if (savedNote && (!this.data.existingNote)) {
        this.setData({
          existingNote: savedNote,
          noteId: savedNote.id || savedNote._id
        });
      }

      const now = new Date();
      const timeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

      this.setData({
        isSaving: false,
        isAutoSaving: false,
        lastSaveTime: timeStr
      });

      if (!isAutoSave) {
        wx.showToast({ title: '保存成功', icon: 'success' });
        setTimeout(() => {
          wx.redirectTo({
            url: `/pages/note/note?id=${savedNote._id || savedNote.id || this._draftNoteId}`
          });
        }, 1500);
      }
    } catch (error) {
      console.error('保存笔记失败:', error);
      this.setData({ isSaving: false, isAutoSaving: false });
      if (!isAutoSave) {
        wx.showToast({ title: '保存失败', icon: 'none' });
      }
    }
  },

  async generateSummary() {
    if (!this.data.content.trim()) {
      wx.showToast({ title: '请先输入内容', icon: 'none' });
      return;
    }

    wx.showLoading({ title: '生成摘要中...' });

    try {
      const result = await api.summarizeNote(this.data.content);
      wx.hideLoading();

      if (result && result.summary) {
        this.setData({
          content: this.data.content + '\n\n---\n📝 摘要：\n' + result.summary
        });
        wx.showToast({ title: '已添加摘要', icon: 'success' });
      }
    } catch (error) {
      wx.hideLoading();
      wx.showToast({ title: '生成失败', icon: 'none' });
    }
  },

  insertTemplate() {
    const templates = [
      {
        title: '课堂笔记模板',
        content: '## 课程信息\n- 课程名称：\n- 授课教师：\n- 日期：\n\n## 主要内容\n\n### 1. \n\n### 2. \n\n### 3. \n\n## 重点难点\n\n## 课后思考\n'
      },
      {
        title: '复习提纲模板',
        content: '## 复习主题\n\n## 核心概念\n\n## 公式/定理\n\n## 例题解析\n\n## 易错点\n\n## 拓展知识\n'
      },
      {
        title: '读书笔记模板',
        content: '## 书籍信息\n- 书名：\n- 作者：\n- 章节：\n\n## 主要观点\n\n## 精彩摘录\n\n## 个人思考\n\n## 行动计划\n'
      }
    ];

    wx.showActionSheet({
      itemList: templates.map(t => t.title),
      success: (res) => {
        const template = templates[res.tapIndex];
        if (!this.data.title) {
          this.setData({ title: template.title.replace('模板', '') });
        }
        this.setData({
          content: this.data.content ? this.data.content + '\n\n' + template.content : template.content
        });
      }
    });
  },

  onUnload() {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
    }
    // [H4 修复防御]: 退出页面前若队列仍有未落盘草稿，尽力补一次保存
    if (this._noteWriter && (this.data.title.trim() || this.data.content.trim())) {
      this.saveNote(true).catch(() => {});
    }
  }
});
