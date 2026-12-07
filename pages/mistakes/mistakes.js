const api = require('../../api/api.js');

Page({
  data: {
    activeTab: 'mistakes', // 'mistakes' | 'skills'
    mistakes: [],
    skills: [],
    skillsLoading: false,
    filterCourse: 'all',
    filterCourseIndex: 0,
    filterCourseName: '全部',
    courses: [],
    courseOptions: [{ id: 'all', name: '全部' }],
    isLoading: false,
    stats: {
      total: 0,
      fixed: 0,
      pending: 0
    }
  },

  onLoad() {
    this.loadMistakes();
    this.loadCourses();
  },

  onShow() {
    this.loadMistakes();
    if (this.data.activeTab === 'skills') {
      this.loadSkills();
    }
  },

  // 加载错题列表
  async loadMistakes() {
    this.setData({ isLoading: true });

    try {
      const mistakes = (await api.getMistakes()).map(item => ({
        ...item,
        id: item._id || item.id,
        dueText: item.nextReviewAt
          ? (new Date(item.nextReviewAt).getTime() <= Date.now() ? '今日复习' : `下次 ${item.nextReviewText || ''}`)
          : '待安排'
      }));

      // 更新统计
      const stats = {
        total: mistakes.length,
        fixed: mistakes.filter(m => m.fixed).length,
        pending: mistakes.filter(m => !m.fixed && (!m.nextReviewAt || new Date(m.nextReviewAt).getTime() <= Date.now())).length
      };

      // 按时间排序（最新的在前面）
      mistakes.sort((a, b) => new Date(b.createTime) - new Date(a.createTime));

      this.setData({
        mistakes,
        stats,
        isLoading: false
      });
    } catch (error) {
      console.error('加载错题失败:', error);
      this.setData({ isLoading: false });
    }
  },

  // 切换双 Tab：错题列表 / 我的解题锦囊
  onTabChange(e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.activeTab) return;
    this.setData({ activeTab: tab });
    if (tab === 'skills') this.loadSkills();
  },

  // 加载解题锦囊（user_skills），与课程筛选联动
  async loadSkills() {
    this.setData({ skillsLoading: true });
    try {
      const courseName = this.data.filterCourse === 'all' ? '' : this.data.filterCourseName;
      const skills = await api.getUserSkills(courseName === '全部' ? '' : courseName);
      this.setData({
        skills: (skills || []).map(s => ({
          ...s,
          id: s._id || s.id,
          steps: Array.isArray(s.steps) ? s.steps.slice(0, 3) : [],
          courseName: s.courseName || '未分类'
        })),
        skillsLoading: false
      });
    } catch (error) {
      console.error('加载锦囊失败:', error);
      this.setData({ skills: [], skillsLoading: false });
    }
  },

  // 加载课程列表（用于筛选）
  async loadCourses() {
    try {
      const courses = await api.getCourses();
      const courseOptions = [{ id: 'all', name: '全部' }, ...courses];
      this.setData({ 
        courses,
        courseOptions
      });
    } catch (error) {
      console.error('加载课程失败:', error);
    }
  },

  // 筛选课程
  onFilterChange(e) {
    const index = parseInt(e.detail.value);
    const selectedCourse = this.data.courseOptions[index];
    
    this.setData({ 
      filterCourseIndex: index,
      filterCourse: selectedCourse.id,
      filterCourseName: selectedCourse.name
    });
    
    if (this.data.activeTab === 'skills') {
      this.loadSkills();
    } else {
      this.filterMistakes(selectedCourse.id);
    }
  },

  // 筛选错题
  filterMistakes(courseId) {
    let mistakes = wx.getStorageSync('mistakes') || [];

    if (courseId !== 'all') {
      mistakes = mistakes.filter(m => String(m.courseId) === String(courseId));
    }

    mistakes.sort((a, b) => new Date(b.createTime) - new Date(a.createTime));

    this.setData({ mistakes });
  },

  // 查看错题详情
  viewMistake(e) {
    const mistakeId = e.currentTarget.dataset.id;
    const mistake = this.data.mistakes.find(item => String(item._id || item.id || '') === String(mistakeId));
    if (!mistake) {
      wx.showToast({ title: '未找到错题', icon: 'none' });
      return;
    }

    wx.showModal({
      title: '错题详情',
      content: `${mistake.question || ''}\n\n你的答案：${mistake.userAnswer || mistake.wrongAnswer || ''}\n正确答案：${mistake.correctAnswer || mistake.answer || ''}\n\n解析：${mistake.explanation || '暂无解析'}\n\nAI诊断：${mistake.errorReason || '暂无'}\n建议：${mistake.fixStrategy || '暂无'}\n复习：${mistake.dueText || '待安排'}`,
      showCancel: false
    });
  },

  // 标记为已掌握
  async markAsFixed(e) {
    const mistakeId = e.currentTarget.dataset.id;

    try {
      // [修复防御]: 不再依赖本地镜像查找——镜像未命中（清缓存/被其他页覆盖）时
      // 原逻辑静默无操作；且整对象回传 update 会把 _id 等云端字段写坏
      await api.updateMistake(mistakeId, {
        fixed: true,
        fixedTime: new Date().toISOString()
      });

      wx.showToast({
        title: '已标记为掌握',
        icon: 'success'
      });

      this.loadMistakes();
    } catch (error) {
      console.error('标记失败:', error);
      wx.showToast({
        title: '操作失败',
        icon: 'none'
      });
    }
  },

  // 重新练习
  retryMistake(e) {
    const mistakeId = e.currentTarget.dataset.id;
    this.viewMistake({ currentTarget: { dataset: { id: mistakeId } } });
  },

  // 删除错题
  deleteMistake(e) {
    const mistakeId = e.currentTarget.dataset.id;

    wx.showModal({
      title: '确认删除',
      content: '确定要删除这道错题吗？',
      confirmColor: '#ff4d4f',
      success: async (res) => {
        if (res.confirm) {
          let mistakes = wx.getStorageSync('mistakes') || [];
          mistakes = mistakes.filter(m => String(m._id || m.id || '') !== String(mistakeId));
          wx.setStorageSync('mistakes', mistakes);
          await api.deleteMistake(mistakeId);

          wx.showToast({
            title: '删除成功',
            icon: 'success'
          });

          this.loadMistakes();
        }
      }
    });
  },

  // 开始错题复习
  startReview() {
    const pendingMistakes = this.data.mistakes.filter(m =>
      !m.fixed && (!m.nextReviewAt || new Date(m.nextReviewAt).getTime() <= Date.now())
    );

    if (pendingMistakes.length === 0) {
      wx.showToast({
        title: '没有待复习的错题',
        icon: 'none'
      });
      return;
    }

    getApp().globalData.reviewPresetMode = 'mistakes';
    wx.switchTab({
      url: '/pages/review/review'
    });
  },

  // 下拉刷新（双 Tab 各自刷新）
  async onPullDownRefresh() {
    if (this.data.activeTab === 'skills') {
      await this.loadSkills();
    } else {
      await this.loadMistakes();
    }
    wx.stopPullDownRefresh();
  },

  // 分享
  onShareAppMessage() {
    return {
      title: '我的错题本 - 智课笔记',
      path: '/pages/mistakes/mistakes'
    };
  }
});
