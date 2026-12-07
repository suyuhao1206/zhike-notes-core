// pages/qa/qa.js — AI 答疑页（聊天主体由 components/ai-chat 承载）
// 本页只负责：接收路由参数、解析课程名传给组件、处理「存入笔记」事件
const api = require('../../api/api.js');

Page({
  data: {
    noteId: null,
    courseId: null,
    courseName: ''
  },

  onLoad(options) {
    const noteId = options.noteId || '';
    const courseId = options.courseId || '';
    this.setData({ noteId, courseId });

    if (noteId) {
      this.resolveNamesByNote(noteId);
    } else if (courseId) {
      this.resolveCourseName(courseId);
    }
  },

  async resolveNamesByNote(noteId) {
    try {
      const note = await api.getNoteById(noteId);
      if (note) {
        const courseId = note.courseId || this.data.courseId || '';
        this.setData({ courseId: String(courseId), courseName: note.courseName || '' });
      }
    } catch (error) {
      console.warn('解析笔记所属课程失败:', error);
    }
  },

  async resolveCourseName(courseId) {
    try {
      const courses = await api.getCourses();
      const matched = (courses || []).find(c => String(c.id) === String(courseId) || String(c._id) === String(courseId));
      this.setData({ courseName: matched ? matched.name : '' });
    } catch (error) {
      console.warn('解析课程名失败:', error);
    }
  },

  // 组件「存入笔记」事件：把回答追加为当前课程笔记
  onSaveToNote(e) {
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
            courseId: this.data.courseId || null,
            courseName: this.data.courseName || '未分类',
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
  }
});
