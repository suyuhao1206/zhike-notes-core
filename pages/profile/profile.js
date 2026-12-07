// pages/profile/profile.js
const api = require('../../api/api.js');

function toFiniteNumber(value) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function sumDuration(items = []) {
  return items.reduce((sum, item) => sum + Math.max(toFiniteNumber(item.duration), 0), 0);
}

function sumStudyStatMinutes(stats = {}) {
  return Object.keys(stats).reduce((sum, key) => {
    const item = stats[key] || {};
    return sum + Math.max(toFiniteNumber(item.minutes), 0);
  }, 0);
}

function formatHours(seconds) {
  return Math.round((seconds / 3600) * 10) / 10;
}

async function loadCollection(loader, storageKey) {
  try {
    const result = await loader();
    return Array.isArray(result) ? result : [];
  } catch (error) {
    console.warn(`读取${storageKey}失败，改用本地缓存:`, error);
    return wx.getStorageSync(storageKey) || [];
  }
}

Page({
  data: {
    userInfo: null,
    isLoggedIn: false,
    version: '1.0',
    showDevTools: false,
    _versionTaps: 0,
    weakTags: [],
    stats: {
      totalNotes: 0,
      totalCourses: 0,
      studyHours: 0,
      qaCount: 0,
      studyDays: 0
    }
  },

  onLoad() {
    this.loadUserData();
  },

  onShow() {
    this.loadUserData();
  },

  // 加载用户数据
  async loadUserData() {
    const app = getApp();

    // 获取登录状态
    this.setData({
      isLoggedIn: app.globalData.isLoggedIn,
      userInfo: app.globalData.userInfo
    });

    if (app.globalData.isLoggedIn) {
      // 加载统计数据
      await this.loadStats();
    }
  },

  // 加载统计数据
  async loadStats() {
    // 从统一数据层获取真实数据，失败时再回落到本地缓存
    const [notes, courses, mistakes] = await Promise.all([
      loadCollection(() => api.getNotes(), 'notes'),
      loadCollection(() => api.getCourses(), 'courses'),
      loadCollection(() => api.getMistakes(), 'mistakes')
    ]);
    const qaHistory = wx.getStorageSync('qa_history_general') || [];
    const records = wx.getStorageSync('records') || [];
    const studyStats = wx.getStorageSync('studyStats') || {};

    // 笔记时长和录音时长可能来自同一批数据，取较大值避免重复累计。
    const noteDurationSeconds = sumDuration(notes);
    const recordDurationSeconds = sumDuration(records);
    const cardStudySeconds = sumStudyStatMinutes(studyStats) * 60;
    const studyHours = formatHours(Math.max(noteDurationSeconds, recordDurationSeconds) + cardStudySeconds);

    const stats = {
      totalNotes: notes.length,
      totalCourses: courses.length,
      studyHours,
      qaCount: qaHistory.length,
      // 坚持学习天数：有学习痕迹的自然日去重计数（笔记/录音/答疑任一）
      studyDays: this.calcStudyDays(notes, records, qaHistory)
    };

    this.setData({ stats });

    // AI 学习画像（user_profile 高频错因标签），读取失败静默留白
    this.loadWeakTags();
  },

  calcStudyDays(notes, records, qaHistory) {
    const days = new Set();
    const push = (t) => { if (t) { const d = new Date(t); if (!isNaN(d.getTime())) days.add(d.toDateString()); } };
    notes.forEach(n => push(n.createTime || n.updateTime));
    records.forEach(r => push(r.createTime));
    qaHistory.forEach(q => push(q.createTime || q.time));
    return days.size;
  },

  async loadWeakTags() {
    try {
      // [M6 修复]: 改为直接读记忆服务画像（原 aiGateway action='userProfile' 不存在，
      // 每次进入"我的"都会在 gateway_logs 写入 UNKNOWN_ACTION 错误日志）
      let tags = [];
      try {
        const { getMemoryService } = require('../../services/memoryService.js');
        const profile = await getMemoryService().getProfile();
        tags = (profile && profile.errorTags) || [];
      } catch (memError) {
        console.warn('[profile] 记忆画像读取失败:', memError.message);
      }
      if (tags.length) {
        this.setData({ weakTags: tags.slice(0, 5) });
        return;
      }
      const mistakes = wx.getStorageSync('mistakes') || [];
      const counts = {};
      mistakes.forEach(m => {
        const reason = String(m.errorReason || '').slice(0, 12);
        if (reason) counts[reason] = (counts[reason] || 0) + 1;
      });
      const sorted = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 5);
      this.setData({ weakTags: sorted });
    } catch (e) {
      console.warn('学习画像加载失败:', e);
    }
  },

  // 微信登录
  async wxLogin() {
    const app = getApp();

    try {
      await app.wxLogin();

      // 刷新页面数据
      this.setData({
        isLoggedIn: app.globalData.isLoggedIn,
        userInfo: app.globalData.userInfo
      });

      // 加载统计数据
      await this.loadStats();
    } catch (error) {
      console.error('登录失败:', error);
    }
  },

  // 我的资产入口
  goToNotes() {
    wx.navigateTo({ url: '/pages/notes/notes' });
  },

  goToCourses() {
    wx.navigateTo({ url: '/pages/courses/courses' });
  },

  // 设置项点击
  toggleSetting(e) {
    const settingId = e.currentTarget.dataset.id;

    if (settingId === 'backup') {
      wx.navigateTo({ url: '/pages/backup/backup' });
    } else if (settingId === 'reminder') {
      wx.showToast({ title: '每日 08:00 学习心跳提醒', icon: 'none' });
    }
  },

  // 版本号彩蛋：连续点击 5 次展开开发者工具
  onVersionTap() {
    this._versionTaps = (this._versionTaps || 0) + 1;
    if (this._versionTaps >= 5) {
      this._versionTaps = 0;
      this.setData({ showDevTools: !this.data.showDevTools });
    }
  },

  // 清除缓存
  clearCache() {
    wx.showModal({
      title: '提示',
      content: '确定要清除所有缓存数据吗？',
      success: (res) => {
        if (res.confirm) {
          wx.clearStorage({
            success: () => {
              const app = getApp();
              app.logout();
              this.loadUserData();
            }
          });
        }
      }
    });
  },

  // 退出登录
  logout() {
    const app = getApp();
    app.logout();

    this.setData({
      isLoggedIn: false,
      userInfo: null,
      weakTags: [],
      stats: {
        totalNotes: 0,
        totalCourses: 0,
        studyHours: 0,
        qaCount: 0,
        studyDays: 0
      }
    });
  },

  // 关于我们
  showAbout() {
    wx.showModal({
      title: '关于智课笔记',
      content: '智课笔记 v1.0\n基于大语言模型的智能笔记与答疑平台\n\n开发者：AI-GROUP-20\n© 2026',
      showCancel: false
    });
  },

  // 帮助中心
  goToHelp() {
    wx.navigateTo({ url: '/pages/help/help' });
  },

  // 云存储管理
  goToCloudStorage() {
    wx.navigateTo({ url: '/pages/cloud-storage/cloud-storage' });
  },

  // API配置
  goToConfig() {
    wx.navigateTo({ url: '/pages/config/config' });
  },

  // 清理重复数据
  async cleanupDuplicates() {
    wx.showModal({
      title: '清理重复数据',
      content: '检测并清理重复的课程数据，保留最新的。是否继续？',
      success: async (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '清理中...', mask: true });
          
          try {
            const courses = wx.getStorageSync('courses') || [];
            
            const seenNames = new Map();
            const uniqueCourses = [];
            let removedCount = 0;
            
            for (const course of courses) {
              const name = course.name;
              
              if (!seenNames.has(name)) {
                seenNames.set(name, course);
                uniqueCourses.push(course);
              } else {
                const existing = seenNames.get(name);
                const existingTime = new Date(existing.createTime || existing.updateTime || 0).getTime();
                const currentTime = new Date(course.createTime || course.updateTime || 0).getTime();
                
                if (currentTime > existingTime) {
                  const index = uniqueCourses.findIndex(c => c.name === name);
                  uniqueCourses[index] = course;
                  seenNames.set(name, course);
                  removedCount++;
                } else {
                  removedCount++;
                }
              }
            }
            
            wx.setStorageSync('courses', uniqueCourses);
            wx.hideLoading();
            
            wx.showModal({
              title: '清理完成',
              content: `原有：${courses.length}个课程\n清理：${removedCount}个重复\n保留：${uniqueCourses.length}个课程`,
              showCancel: false,
              success: () => {
                this.loadStats();
              }
            });
            
          } catch (error) {
            wx.hideLoading();
            wx.showToast({ title: '清理失败', icon: 'none' });
          }
        }
      }
    });
  }
})
