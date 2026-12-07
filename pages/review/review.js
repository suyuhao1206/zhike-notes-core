// pages/review/review.js —— 复习大厅（纯入口页，测验/急救/错题均已拆分为独立页面）
const api = require('../../api/api.js');

const ENTRIES = [
  { id: 'exam', name: 'AI 模拟测验', desc: '按题型与难度生成试卷', icon: '📝' },
  { id: 'flashcard', name: '背诵闪卡', desc: '间隔重复记忆卡片', icon: '🃏' },
  { id: 'mistakes', name: '错题与锦囊', desc: '错题本与解题锦囊', icon: '📕' },
  { id: 'emergency', name: '考前急救包', desc: '一页纸精华冲刺', icon: '🚑' }
];

Page({
  data: {
    courses: [],
    selectedCourseId: '',
    selectedCourseName: '',

    stats: {
      dueCards: 0,
      dueMistakes: 0,
      skillCount: 0
    },

    entries: ENTRIES
  },

  onLoad() {
    this.loadCourses();
  },

  async onShow() {
    // [M1 修复]: 先加载课程再统计，避免冷启动时统计请求早于课程列表
    if (!this.data.courses.length) {
      await this.loadCourses();
    }
    this.refreshStats();
  },

  async onPullDownRefresh() {
    await this.loadCourses();
    await this.refreshStats();
    wx.stopPullDownRefresh();
  },

  async loadCourses() {
    try {
      const courses = await api.getCourses();
      // 已选课程可能已被删除，做一次收敛
      let { selectedCourseId, selectedCourseName } = this.data;
      if (selectedCourseId && !courses.some(c => String(c.id || c._id || '') === String(selectedCourseId))) {
        selectedCourseId = '';
        selectedCourseName = '';
      }
      this.setData({ courses, selectedCourseId, selectedCourseName });
    } catch (error) {
      console.error('加载课程失败:', error);
    }
  },

  /** 重新统计三项概览（闪卡到期 / 错题到期 / 锦囊数），按已选课程过滤 */
  // [M1 修复]: 请求序号守卫 —— 切课后迟到回包不再覆盖新统计
  async refreshStats() {
    const seq = (this._statSeq = (this._statSeq || 0) + 1);
    try {
      const courseId = this.data.selectedCourseId;
      const courseName = this.data.selectedCourseName;
      const now = Date.now();

      const [cards, mistakes, skills] = await Promise.all([
        api.getFlashcards(),
        api.getMistakes(),
        api.getUserSkills()
      ]);
      if (seq !== this._statSeq) return;

      let dueCards = cards.filter(card => this.isDue(card)).length;
      let dueMistakes = mistakes.filter(m =>
        !m.fixed && this.isDue(m)
      ).length;
      let skillCount = (skills || []).length;

      if (courseId) {
        dueCards = cards.filter(card =>
          String(card.courseId || '') === String(courseId) && this.isDue(card)
        ).length;
        dueMistakes = mistakes.filter(m =>
          !m.fixed && String(m.courseId || '') === String(courseId) && this.isDue(m)
        ).length;
        skillCount = (skills || []).filter(s =>
          !s.courseName || String(s.courseName) === String(courseName)
        ).length;
      }

      this.setData({
        stats: { dueCards, dueMistakes, skillCount }
      });
    } catch (error) {
      if (seq === this._statSeq) console.error('统计失败:', error);
    }
  },

  /** 统一到期判定：有 nextReviewAt 且已过期（或无排期视为待处理） */
  isDue(item = {}) {
    if (!item.nextReviewAt) return true;
    const ts = new Date(item.nextReviewAt).getTime();
    return Number.isNaN(ts) || ts <= Date.now();
  },

  /** 顶部课程胶囊 */
  selectCourse(e) {
    const id = e.currentTarget.dataset.id || '';
    const course = this.data.courses.find(c => String(c.id || c._id || '') === String(id));
    this.setData({
      selectedCourseId: course ? String(course.id || course._id || '') : '',
      selectedCourseName: course ? course.name : ''
    });
    this.refreshStats();
  },

  /** 2×2 模式入口 */
  tapEntry(e) {
    const id = e.currentTarget.dataset.id;
    const { selectedCourseId, selectedCourseName } = this.data;
    const courseQuery = selectedCourseId
      ? `courseId=${encodeURIComponent(selectedCourseId)}&courseName=${encodeURIComponent(selectedCourseName)}`
      : '';

    if (id === 'exam') {
      // [M3 修复]: "全部课程"态拦截进入测验页（该页无课程选择控件，只能弹窗报错死胡同）
      if (!selectedCourseId) {
        wx.showToast({ title: '请先在上方选择课程', icon: 'none' });
        return;
      }
      wx.navigateTo({ url: `/pages/exam/exam?${courseQuery}` });
    } else if (id === 'flashcard') {
      wx.navigateTo({ url: '/pages/flashcard/flashcard' + (selectedCourseId ? `?courseId=${encodeURIComponent(selectedCourseId)}` : '') });
    } else if (id === 'mistakes') {
      wx.navigateTo({ url: '/pages/mistakes/mistakes' });
    } else if (id === 'emergency') {
      if (!selectedCourseId) {
        wx.showToast({ title: '请先在上方选择课程', icon: 'none' });
        return;
      }
      wx.navigateTo({ url: `/pages/emergency/emergency?${courseQuery}` });
    }
  }
});
