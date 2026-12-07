// pages/index/index.js — 课程首页：今日复习建议 + 课程网格 + 最近笔记
const api = require('../../api/api.js');

Page({
  data: {
    userInfo: null,
    isLoggedIn: false,
    digest: {
      loaded: false,
      hasTasks: false,
      flashcardDue: 0,
      mistakeDue: 0
    },
    courseList: [],
    recentNotes: []
  },

  onLoad() {
    // [M1 修复]: onLoad 不再重复拉取，冷启动统一由 onShow 拉一次（消除 4 次重复查 notes）
  },

  onShow() {
    this.loadUserData();
  },

  onPullDownRefresh() {
    return this.loadUserData().then(() => wx.stopPullDownRefresh());
  },

  async loadUserData() {
    const app = getApp();
    const token = wx.getStorageSync('token');
    const userInfo = wx.getStorageSync('userInfo');
    const isLoggedIn = !!(token && userInfo);

    this.setData({
      isLoggedIn: isLoggedIn,
      userInfo: userInfo || app.globalData.userInfo
    });
    app.globalData.isLoggedIn = isLoggedIn;
    if (userInfo) {
      app.globalData.userInfo = userInfo;
    }

    // [M1 修复]: 单次并发拉取 [courses, notes, mistakes] 共享给课程统计与最近笔记，
    // 消除冷启动重复查 notes；摘要接口并行、失败降级为端侧聚合
    await Promise.all([
      this.loadDigest(),
      this.loadCourseList()
    ]);
  },

  // 今日复习建议：优先 dashboardSummary 云函数聚合，未部署时端侧兜底计算
  async loadDigest() {
    try {
      if (api.getDashboardSummary) {
        const summary = await api.getDashboardSummary();
        if (summary) {
          this.setData({
            digest: {
              loaded: true,
              hasTasks: (summary.flashcardDue || 0) + (summary.mistakeDue || 0) > 0,
              flashcardDue: summary.flashcardDue || 0,
              mistakeDue: summary.mistakeDue || 0
            }
          });
          return;
        }
      }
      throw new Error('no summary api');
    } catch (e) {
      // 端侧兜底：实时聚合到期闪卡/错题
      try {
        const [flashcards, mistakes] = await Promise.all([
          api.getFlashcards ? api.getFlashcards() : Promise.resolve([]),
          api.getMistakes()
        ]);
        const now = Date.now();
        const isDue = (t) => !t || new Date(t).getTime() <= now;
        const flashcardDue = (flashcards || []).filter(c => !c.mastered && isDue(c.nextReviewAt)).length;
        const mistakeDue = (mistakes || []).filter(m => !m.fixed && isDue(m.nextReviewAt)).length;
        this.setData({
          digest: {
            loaded: true,
            hasTasks: flashcardDue + mistakeDue > 0,
            flashcardDue,
            mistakeDue
          }
        });
      } catch (error) {
        console.warn('今日复习统计失败:', error);
        this.setData({ digest: { loaded: false, hasTasks: false, flashcardDue: 0, mistakeDue: 0 } });
      }
    }
  },

  startDailyReview() {
    // [M1 修复]: 只有错题到期时直达错题本，不再一律跳闪卡页
    const { flashcardDue, mistakeDue } = this.data.digest;
    if (flashcardDue === 0 && mistakeDue > 0) {
      wx.navigateTo({ url: '/pages/mistakes/mistakes' });
      return;
    }
    wx.navigateTo({ url: '/pages/flashcard/flashcard' });
  },

  goRecord() {
    wx.switchTab({ url: '/pages/record/record' });
  },

  async loadCourseList() {
    try {
      const [courses, notes, mistakes] = await Promise.all([
        api.getCourses(),
        api.getNotes().catch(() => []),
        api.getMistakes().catch(() => [])
      ]);

      const courseList = courses.map(course => {
        const courseId = course._id || course.id;
        const match = n => String(n.courseId) === String(course.id) || String(n.courseId) === String(courseId);
        const noteCount = notes.filter(match).length;
        const mistakeCount = mistakes.filter(m => !m.fixed && match(m)).length;

        return {
          ...course,
          id: courseId,
          noteCount,
          mistakeCount
        };
      });

      // 最近 3 条笔记复用同一份 notes，不再单独查库
      const recentNotes = (notes || []).slice(0, 3).map(note => ({
        ...note,
        createTime: this.formatTimeAgo(note.createTime || note.updateTime)
      }));

      this.setData({ courseList, recentNotes });
    } catch (error) {
      console.error('加载课程失败:', error);
      this.setData({ courseList: [], recentNotes: [] });
    }
  },

  formatTimeAgo(timeStr) {
    if (!timeStr) return '';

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

  // 未登录一键登录引导
  // [M1 修复]: 调用真实存在的 app.wxLogin()（原 app.login() 不存在）
  async doLogin() {
    const app = getApp();
    if (app && app.wxLogin) {
      try {
        await app.wxLogin();
        this.loadUserData();
      } catch (error) {
        console.warn('首页登录失败:', error);
      }
      return;
    }
    wx.showToast({ title: '请在「我的」页完成登录', icon: 'none' });
  },

  viewAllCourses() {
    wx.navigateTo({ url: '/pages/courses/courses' });
  },

  viewAllNotes() {
    wx.navigateTo({ url: '/pages/notes/notes' });
  },

  goToCourse(e) {
    const courseId = e.currentTarget.dataset.id;
    wx.navigateTo({ url: `/pages/course/course?id=${courseId}` });
  },

  goToNote(e) {
    const noteId = e.currentTarget.dataset.id;
    wx.navigateTo({ url: `/pages/note/note?id=${noteId}` });
  },

  goToSearch() {
    wx.navigateTo({ url: '/pages/search/search' });
  },

  // 网格末尾虚线卡：弹窗快速创建课程
  createCourse() {
    wx.showModal({
      title: '新建课程',
      editable: true,
      placeholderText: '输入课程名称，如：数据结构',
      success: async (res) => {
        if (!res.confirm || !res.content || !res.content.trim()) return;
        try {
          const course = await api.saveCourse({ name: res.content.trim() });
          wx.showToast({ title: '创建成功', icon: 'success' });
          this.loadCourseList();
          if (course && (course._id || course.id)) {
            wx.navigateTo({ url: `/pages/course/course?id=${course._id || course.id}` });
          }
        } catch (error) {
          console.error('创建课程失败:', error);
          wx.showToast({ title: '创建失败', icon: 'none' });
        }
      }
    });
  }
});
