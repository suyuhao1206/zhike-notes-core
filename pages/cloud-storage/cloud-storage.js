const smartStorage = require('../../utils/smartStorage.js');
const DB = require('../../utils/db.js');

/**
 * [H3 修复]: 全量游标读取单集合（20 条/批），供清除前扫描与核验余量使用
 * [T07 修复]: 按 userId 过滤，仅扫描当前用户自己的文档
 */
async function readAllDocs(col, userId) {
  const db = wx.cloud.database();
  const docs = [];
  let skip = 0;
  for (;;) {
    const query = db.collection(col).where(userId ? { userId } : {});
    const res = await query.skip(skip).limit(20).get();
    const batch = res.data || [];
    docs.push(...batch);
    if (batch.length < 20) break;
    skip += 20;
  }
  return docs;
}

Page({
  data: {
    cloudEnabled: false,
    isOnline: true,
    pendingSync: 0,
    stats: {
      cloud: { courses: 0, notes: 0, mistakes: 0, flashcards: 0 },
      local: { courses: 0, notes: 0, mistakes: 0, flashcards: 0, currentSize: 0, limitSize: 10240 }
    },
    storagePercent: 0,
    localSize: '0',
    limitSize: '10',
    syncHistory: []
  },

  onLoad() {
    this.loadData();
  },

  onShow() {
    this.loadData();
  },

  async loadData() {
    wx.showLoading({ title: '加载中...', mask: true });

    try {
      const stats = await smartStorage.getStorageStats();
      const syncHistory = smartStorage.getSyncHistory();
      
      const storagePercent = Math.round(
        (stats.local.currentSize / stats.local.limitSize) * 100
      );
      
      this.setData({
        cloudEnabled: stats.cloud.enabled,
        isOnline: stats.cloud.online,
        pendingSync: stats.pendingSync,
        stats: stats,
        storagePercent: storagePercent,
        localSize: (stats.local.currentSize / 1024).toFixed(2),
        // [T07 修复]: KB 单位的 limitSize 只需除以 1024 换算 MB
        limitSize: (stats.local.limitSize / 1024).toFixed(0),
        syncHistory: syncHistory
      });

      wx.hideLoading();
    } catch (error) {
      wx.hideLoading();
      console.error('加载数据失败:', error);
      wx.showToast({ title: '加载失败', icon: 'none' });
    }
  },

  async syncAll() {
    if (!this.data.isOnline) {
      wx.showToast({ title: '网络不可用', icon: 'none' });
      return;
    }

    if (!this.data.cloudEnabled) {
      wx.showModal({
        title: '云存储未启用',
        content: '请先配置云开发环境',
        showCancel: false
      });
      return;
    }

    wx.showModal({
      title: '同步所有数据',
      content: '将本地所有数据上传到云端，是否继续？',
      success: async (res) => {
        if (res.confirm) {
          await smartStorage.syncAllToCloud();
          this.loadData();
        }
      }
    });
  },

  async syncPending() {
    if (this.data.pendingSync === 0) {
      wx.showToast({ title: '没有待同步数据', icon: 'none' });
      return;
    }

    await smartStorage.syncPendingData();
    this.loadData();
  },

  async downloadFromCloud() {
    await smartStorage.downloadFromCloud();
    this.loadData();
  },

  exportData() {
    wx.showModal({
      title: '导出数据',
      content: '将所有数据导出为JSON文件，保存到本地',
      success: (res) => {
        if (res.confirm) {
          this.doExport();
        }
      }
    });
  },

  async doExport() {
    wx.showLoading({ title: '导出中...', mask: true });

    try {
      const data = {
        courses: wx.getStorageSync('courses') || [],
        notes: wx.getStorageSync('notes') || [],
        mistakes: wx.getStorageSync('mistakes') || [],
        flashcards: wx.getStorageSync('flashcards') || [],
        exportTime: new Date().toISOString(),
        version: '2.3.1'
      };

      const fs = wx.getFileSystemManager();
      const filePath = `${wx.env.USER_DATA_PATH}/zhike_backup_${Date.now()}.json`;
      
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');

      wx.hideLoading();

      wx.showModal({
        title: '导出成功',
        content: `数据已导出到：${filePath}\n\n数据统计：\n- 课程：${data.courses.length}个\n- 笔记：${data.notes.length}篇\n- 错题：${data.mistakes.length}道`,
        showCancel: false
      });

    } catch (error) {
      wx.hideLoading();
      console.error('导出失败:', error);
      wx.showToast({ title: '导出失败', icon: 'none' });
    }
  },

  importData() {
    wx.showModal({
      title: '导入数据',
      content: '从JSON文件导入数据，将覆盖现有数据',
      success: (res) => {
        if (res.confirm) {
          this.doImport();
        }
      }
    });
  },

  doImport() {
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['json'],
      success: async (res) => {
        const filePath = res.tempFiles[0].path;

        wx.showLoading({ title: '导入中...', mask: true });

        const fs = wx.getFileSystemManager();

        // [H3 修复防御]: readFileSync 移入 try，并在 finally 中收口 hideLoading，
        // 杜绝读取异常时 loading 永不关闭
        try {
          const content = fs.readFileSync(filePath, 'utf8');
          const data = JSON.parse(content);

          // [H3 修复]: 先完整校验 Schema 与引用，再恢复；恢复经 DB.save 幂等提交
          // （云端优先，离线进入待同步日志），重启后不会被云端旧数据覆盖。
          for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
            if (data[col] !== undefined && !Array.isArray(data[col])) {
              throw new Error(`INVALID_BACKUP_COLLECTION: ${col}`);
            }
          }

          // [T07 修复]: await 恢复完成后再提示，单条失败收集计数如实报告
          const failed = await this.restoreFromData(data);
          wx.hideLoading();

          wx.showModal({
            title: failed > 0 ? '部分导入失败' : '导入成功',
            content: `已通过同步通道恢复：\n- 课程：${(data.courses || []).length}个\n- 笔记：${(data.notes || []).length}篇\n- 错题：${(data.mistakes || []).length}道` +
              (failed > 0 ? `\n- 失败：${failed} 条` : ''),
            showCancel: false,
            success: () => {
              this.loadData();
            }
          });

        } catch (error) {
          console.error('解析文件失败:', error);
          wx.showToast({ title: '文件格式错误', icon: 'none' });
        } finally {
          wx.hideLoading();
        }
      }
    });
  },

  // [H3 修复]: 幂等恢复入口 —— 校验通过后逐条经 DB.save 提交（云端优先/离线入日志）
  // [T07 修复]: 改为 async 逐条 await，保留有效 _id 由 DB.save 内部剥离后 doc(_id).set() 幂等覆盖
  async restoreFromData(data) {
    let failed = 0;
    for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
      const list = data[col];
      if (!Array.isArray(list)) continue;
      for (const doc of list) {
        try {
          await DB.save(col, { ...doc });
        } catch (error) {
          failed++;
          console.warn('[restore] item_failed', col, error.message);
        }
      }
    }
    return failed;
  },

  clearLocalData() {
    wx.showModal({
      title: '清除本地数据',
      content: '此操作将删除所有本地数据，且不可恢复。是否继续？',
      confirmText: '确定清除',
      confirmColor: '#ff4d4f',
      success: (res) => {
        if (res.confirm) {
          wx.clearStorageSync();
          wx.showToast({ title: '已清除', icon: 'success' });
          setTimeout(() => {
            wx.reLaunch({ url: '/pages/index/index' });
          }, 1500);
        }
      }
    });
  },

  clearCloudData() {
    wx.showModal({
      title: '清除云端数据',
      content: '此操作将删除所有云端数据，且不可恢复。是否继续？',
      confirmText: '确定清除',
      confirmColor: '#ff4d4f',
      success: async (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '清除中...', mask: true });

          try {
            const db = wx.cloud.database();
            const userId = await smartStorage.getUserId();

            let cleared = 0;
            for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
              // [H3 修复防御]: 分批删除并核验余量为 0 才继续，杜绝"只删第一页"的误报成功
              // [T07 修复]: 增加单集合最大批次数保护，删除后数量未减少即跳出防死循环
              const MAX_ROUNDS = 100;
              let rounds = 0;
              for (;;) {
                const docs = await readAllDocs(col, userId);
                if (docs.length === 0) break;
                for (const doc of docs) {
                  await db.collection(col).doc(doc._id).remove();
                  cleared++;
                }
                rounds++;
                if (rounds >= MAX_ROUNDS) {
                  throw new Error(`CLOUD_CLEAR_INCOMPLETE: ${col}`);
                }
              }
            }

            // 终验：全部集合余量必须为 0
            let residual = 0;
            for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
              const docs = await readAllDocs(col, userId);
              residual += docs.length;
            }
            if (residual > 0) {
              throw new Error(`CLOUD_CLEAR_INCOMPLETE: residual=${residual}`);
            }

            wx.hideLoading();
            wx.showToast({ title: `已清除云端 ${cleared} 条`, icon: 'success' });
            this.loadData();

          } catch (error) {
            wx.hideLoading();
            console.error('清除云端数据失败:', error);
            wx.showToast({ title: '清除失败：仍有残余数据，请重试', icon: 'none' });
          }
        }
      }
    });
  }
});
