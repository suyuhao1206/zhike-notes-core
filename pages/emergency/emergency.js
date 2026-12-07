// pages/emergency/emergency.js - 考前急救包独立页
const api = require('../../api/api.js');

Page({
  data: {
    courseId: '',
    courseName: '',
    loading: false,
    failed: false,
    errorMsg: '',
    empty: false,
    title: '',
    sections: [],
    expanded: {} // { index: true/false }
  },

  onLoad(options) {
    this.setData({
      courseId: options.courseId || '',
      courseName: decodeURIComponent(options.courseName || '')
    });
    this.generateEmergency();
  },

  async generateEmergency() {
    if (this.data.loading) return;
    if (!this.data.courseId) {
      this.setData({
        failed: true,
        loading: false,
        errorMsg: '缺少课程信息，请从课程页进入急救包'
      });
      return;
    }

    this.setData({ loading: true, failed: false, empty: false, errorMsg: '' });

    try {
      // 读取整门课的笔记作为急救资料
      const notes = await api.getNotes(this.data.courseId);
      const content = (notes || []).map(n => n.content || '').filter(Boolean).join('\n\n');

      if (!content || content.trim().length < 50) {
        this.setData({
          loading: false,
          empty: true,
          sections: []
        });
        return;
      }

      const courseName = this.data.courseName || (notes[0] && notes[0].courseName) || '课程';
      const result = await api.generateEmergency(content, {
        title: `${courseName} - 考前急救包`
      });

      const emergency = result && result.sections && result.sections.length > 0
        ? result
        : {
          title: `${courseName} - 考前急救包`,
          sections: [{
            title: '核心内容',
            content: typeof result === 'string'
              ? result
              : (result && (result.text || result.answer || result.content)) || ''
          }].filter(s => s.content)
        };

      if (!emergency.sections || emergency.sections.length === 0) {
        throw new Error('AI 返回内容为空');
      }

      this.setData({
        loading: false,
        title: emergency.title,
        sections: emergency.sections,
        expanded: { 0: true } // 默认展开第一章
      });
    } catch (error) {
      console.error('生成急救包失败:', error);
      this.setData({
        loading: false,
        failed: true,
        errorMsg: error.message || '生成失败，请稍后重试'
      });
    }
  },

  toggleSection(e) {
    const index = e.currentTarget.dataset.index;
    const expanded = { ...this.data.expanded, [index]: !this.data.expanded[index] };
    this.setData({ expanded });
  },

  goExam() {
    const courseId = this.data.courseId;
    const courseName = encodeURIComponent(this.data.courseName || '');
    wx.navigateTo({
      url: `/pages/exam/exam?courseId=${courseId}&courseName=${courseName}`
    });
  },

  retry() {
    this.generateEmergency();
  }
});
