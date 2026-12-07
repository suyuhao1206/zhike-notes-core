const DB = require('./db.js');

class SmartStorage {
  constructor() {
    this.isOnline = true;
    // [H2 修复]: 统一为 DB 单一分账号操作日志，废弃独立 pendingQueue 双队列
    this.cloudEnabled = false;
    this.db = null;
    this.syncInProgress = false;
  }

  pendingCount() {
    return DB.readJournal().length;
  }

  /**
   * [T07 修复]: 幂等初始化入口 —— 全仓此前从未调用 init()，cloudEnabled 恒为 false；
   * 云存储页各入口统一先 ensureInit()
   */
  ensureInit() {
    if (!this._initPromise) {
      this._initPromise = this.init();
    }
    return this._initPromise;
  }

  async init() {
    try {
      wx.onNetworkStatusChange((res) => {
        const wasOffline = !this.isOnline;
        this.isOnline = res.isConnected;

        if (wasOffline && this.isOnline && this.pendingCount() > 0) {
          wx.showToast({
            title: '网络已恢复，开始同步',
            icon: 'none'
          });
          setTimeout(() => this.syncPendingData(), 1000);
        }
      });

      const networkRes = await wx.getNetworkType();
      this.isOnline = networkRes.networkType !== 'none';

      if (typeof wx !== 'undefined' && wx.cloud) {
        await wx.cloud.init({
          traceUser: true
        });
        this.db = wx.cloud.database();
        this.cloudEnabled = true;
        console.log('✅ 云存储初始化成功');
      }

    } catch (error) {
      console.error('云存储初始化失败:', error);
      this.cloudEnabled = false;
    }
  }

  async save(collection, data) {
    const timestamp = Date.now();
    const userId = await this.getUserId();
    
    const doc = {
      ...data,
      userId: userId,
      createTime: data.createTime || timestamp,
      updateTime: timestamp,
      version: (data.version || 0) + 1,
      cloudSynced: false
    };

    this.saveLocal(collection, doc);

    if (this.cloudEnabled && this.isOnline) {
      try {
        const result = await this.saveCloud(collection, doc);
        doc._id = result._id;
        doc.cloudSynced = true;
        this.updateLocal(collection, doc);
        
        console.log('✅ 云端保存成功:', collection, doc.id || doc._id);
        return { success: true, location: 'cloud', data: doc };
      } catch (error) {
        console.warn('⚠️ 云端保存失败，已保存到本地:', error.message);
        this.addToPendingQueue(collection, doc, 'save');
      }
    } else {
      this.addToPendingQueue(collection, doc, 'save');
      console.log('📱 离线模式：数据已保存到本地');
    }

    return { success: true, location: 'local', data: doc };
  }

  async get(collection, id) {
    if (this.cloudEnabled && this.isOnline) {
      try {
        const cloudData = await this.getCloud(collection, id);
        if (cloudData) {
          this.updateLocal(collection, cloudData);
          return { data: cloudData, source: 'cloud' };
        }
      } catch (error) {
        console.warn('云端获取失败，使用本地数据:', error.message);
      }
    }

    const localData = this.getLocal(collection, id);
    return { data: localData, source: 'local' };
  }

  async list(collection, options = {}) {
    const { where = {}, orderBy = 'updateTime', order = 'desc', limit = 100, skip = 0 } = options;

    if (this.cloudEnabled && this.isOnline) {
      try {
        const userId = await this.getUserId();
        let query = this.db.collection(collection).where({ userId, ...where });
        
        if (orderBy) {
          query = query.orderBy(orderBy, order);
        }
        
        const res = await query.skip(skip).limit(limit).get();
        
        if (res.data && res.data.length > 0) {
          this.syncListToLocal(collection, res.data);
          return { data: res.data, source: 'cloud' };
        }
      } catch (error) {
        console.warn('云端查询失败，使用本地数据:', error.message);
      }
    }

    const localList = this.listFromLocal(collection, where);
    return { data: localList, source: 'local' };
  }

  async update(collection, id, data) {
    const doc = {
      ...data,
      updateTime: Date.now(),
      version: (data.version || 0) + 1,
      cloudSynced: false
    };

    this.updateLocal(collection, id, doc);

    if (this.cloudEnabled && this.isOnline) {
      try {
        if (id && id.startsWith('cloud_')) {
          await this.db.collection(collection).doc(id).update({ data: doc });
          doc.cloudSynced = true;
          this.updateLocal(collection, id, doc);
          return { success: true, location: 'cloud' };
        }
      } catch (error) {
        console.warn('云端更新失败:', error.message);
        this.addToPendingQueue(collection, { ...doc, _id: id }, 'update');
      }
    } else {
      this.addToPendingQueue(collection, { ...doc, _id: id }, 'update');
    }

    return { success: true, location: 'local' };
  }

  async remove(collection, id) {
    this.removeFromLocal(collection, id);

    if (this.cloudEnabled && this.isOnline && id) {
      try {
        await this.db.collection(collection).doc(id).remove();
        return { success: true, location: 'cloud' };
      } catch (error) {
        console.warn('云端删除失败:', error.message);
      }
    }

    return { success: true, location: 'local' };
  }

  /**
   * [H2 修复]: 委托 DB 单一同步执行器（幂等 opId + remove 墓碑 + 冲突暂停）
   */
  async syncPendingData() {
    await this.ensureInit();
    if (this.syncInProgress) return;
    this.syncInProgress = true;
    try {
      return await DB.syncPendingData();
    } finally {
      this.syncInProgress = false;
    }
  }

  async syncAllToCloud() {
    await this.ensureInit();
    if (!this.cloudEnabled || !this.isOnline) {
      wx.showToast({ title: '网络不可用', icon: 'none' });
      return;
    }

    wx.showLoading({ title: '上传数据中...', mask: true });

    const collections = ['courses', 'notes', 'mistakes', 'flashcards'];
    let totalSynced = 0;

    for (const collection of collections) {
      const localList = wx.getStorageSync(collection) || [];
      
      for (const item of localList) {
        if (!item.cloudSynced) {
          try {
            await this.saveCloud(collection, item);
            item.cloudSynced = true;
            totalSynced++;
          } catch (error) {
            console.error(`同步 ${collection} 失败:`, error);
          }
        }
      }
      
      wx.setStorageSync(collection, localList);
    }

    wx.hideLoading();
    
    wx.showToast({
      title: `已上传 ${totalSynced} 条数据`,
      icon: 'success'
    });

    this.saveSyncHistory({
      type: 'upload',
      count: totalSynced,
      success: true
    });
  }

  async downloadFromCloud() {
    await this.ensureInit();
    if (!this.cloudEnabled || !this.isOnline) {
      wx.showToast({ title: '网络不可用', icon: 'none' });
      return;
    }

    // [T07 修复]: 确认弹窗与全量分批下载包装为 Promise，等待完成后再 resolve
    return new Promise((resolve) => {
      wx.showModal({
        title: '下载云端数据',
        content: '这将覆盖本地数据，是否继续？',
        success: async (res) => {
          if (!res.confirm) return resolve({ success: false, count: 0 });
          wx.showLoading({ title: '下载中...', mask: true });

          const collections = ['courses', 'notes', 'mistakes', 'flashcards'];
          let totalDownloaded = 0;

          for (const collection of collections) {
            try {
              const userId = await this.getUserId();
              // [T07 修复]: 小程序端单次 get() 上限 20 条，按 20 条一批循环直至拉完
              const BATCH = 20;
              const docs = [];
              let offset = 0;
              // eslint-disable-next-line no-constant-condition
              while (true) {
                const pageRes = await this.db.collection(collection)
                  .where({ userId })
                  .skip(offset)
                  .limit(BATCH)
                  .get();
                const batch = (pageRes && pageRes.data) || [];
                docs.push(...batch);
                if (batch.length < BATCH) break;
                offset += BATCH;
              }

              if (docs.length > 0) {
                const dataWithFlag = docs.map(item => ({
                  ...item,
                  cloudSynced: true
                }));
                wx.setStorageSync(collection, dataWithFlag);
                totalDownloaded += docs.length;
              }
            } catch (error) {
              console.error(`下载 ${collection} 失败:`, error);
            }
          }

          wx.hideLoading();

          wx.showToast({
            title: `已下载 ${totalDownloaded} 条数据`,
            icon: 'success'
          });

          this.saveSyncHistory({
            type: 'download',
            count: totalDownloaded,
            success: true
          });
          resolve({ success: true, count: totalDownloaded });
        },
        fail: () => resolve({ success: false, count: 0 })
      });
    });
  }

  async saveCloud(collection, doc) {
    // [T07 修复]: 剥离 _id/_openid 等保留字段后再写入，杜绝 doc(id).set({ data }) 含 _id 报错
    const payload = DB.filterInvalidFields(doc);
    delete payload._id;
    if (doc._id) {
      await this.db.collection(collection).doc(doc._id).set({ data: payload });
      return { _id: doc._id };
    } else {
      const result = await this.db.collection(collection).add({ data: payload });
      return { _id: result._id };
    }
  }

  async getCloud(collection, id) {
    const res = await this.db.collection(collection).doc(id).get();
    return res.data;
  }

  saveLocal(collection, doc) {
    const key = collection;
    let list = wx.getStorageSync(key) || [];
    
    const index = list.findIndex(item => 
      (item._id && item._id === doc._id) || 
      (item.id && item.id === doc.id)
    );
    
    if (index > -1) {
      list[index] = { ...list[index], ...doc };
    } else {
      list.unshift(doc);
    }
    
    wx.setStorageSync(key, list);
  }

  // [T07 修复]: 兼容 2 参 (collection, doc) 与 3 参 (collection, id, doc) 调用
  updateLocal(collection, idOrDoc, maybeDoc) {
    if (maybeDoc !== undefined) {
      const id = idOrDoc;
      const list = wx.getStorageSync(collection) || [];
      const index = list.findIndex(item =>
        (item._id && item._id === id) ||
        (item.id && String(item.id) === String(id))
      );
      if (index > -1) {
        list[index] = { ...list[index], ...maybeDoc };
        wx.setStorageSync(collection, list);
        return list[index];
      }
      return this.saveLocal(collection, maybeDoc);
    }
    return this.saveLocal(collection, idOrDoc);
  }

  getLocal(collection, id) {
    const list = wx.getStorageSync(collection) || [];
    return list.find(item => 
      (item._id && item._id === id) || 
      (item.id && item.id === id)
    );
  }

  listFromLocal(collection, where = {}) {
    let list = wx.getStorageSync(collection) || [];
    
    if (Object.keys(where).length > 0) {
      list = list.filter(item => {
        return Object.keys(where).every(k => {
          if (k === 'userId') return true;
          return item[k] === where[k];
        });
      });
    }
    
    return list;
  }

  removeFromLocal(collection, id) {
    let list = wx.getStorageSync(collection) || [];
    // [T07 修复]: 仅移除 ID 精确匹配的条目，避免缺 _id 或缺 id 的条目被全部误清空
    list = list.filter(item =>
      String(item._id || item.id || '') !== String(id || '')
    );
    wx.setStorageSync(collection, list);
  }

  syncListToLocal(collection, docs) {
    const localMap = new Map();
    const existingList = wx.getStorageSync(collection) || [];
    
    existingList.forEach(item => {
      const id = item._id || item.id;
      localMap.set(id, item);
    });
    
    docs.forEach(doc => {
      const id = doc._id || doc.id;
      localMap.set(id, { ...doc, cloudSynced: true });
    });
    
    const mergedList = Array.from(localMap.values()).sort((a, b) => {
      return new Date(b.updateTime) - new Date(a.updateTime);
    });
    
    wx.setStorageSync(collection, mergedList);
  }

  addToPendingQueue(collection, data, action) {
    // [H2 修复]: 统一走 DB 分账号操作日志
    DB.markPendingSync(collection, data && (data._id || data.id), data, action);
  }

  async getUserId() {
    // [H2 修复]: 与 DB.getUserId 同源 —— 真实云身份落 dataOwnerOpenId，不缓存 local_user_
    let openId = wx.getStorageSync('dataOwnerOpenId');
    if (typeof openId === 'string' && openId &&
      !openId.startsWith('mock_openid_') && !openId.startsWith('local_user_')) {
      return openId;
    }

    if (this.cloudEnabled) {
      try {
        const res = await wx.cloud.callFunction({ name: 'getOpenId' });
        const realOpenId = res.result && res.result.openid;
        if (typeof realOpenId === 'string' && realOpenId) {
          wx.setStorageSync('dataOwnerOpenId', realOpenId);
          return realOpenId;
        }
      } catch (error) {
        console.warn('获取用户ID失败:', error);
      }
    }

    return 'local_user_' + Date.now();
  }

  async getStorageStats() {
    await this.ensureInit();
    const stats = {
      cloud: {
        enabled: this.cloudEnabled,
        online: this.isOnline,
        courses: 0,
        notes: 0,
        mistakes: 0,
        flashcards: 0
      },
      local: {
        courses: 0,
        notes: 0,
        mistakes: 0,
        flashcards: 0,
        currentSize: 0,
        limitSize: 10240
      },
      pendingSync: this.pendingCount()
    };

    if (this.cloudEnabled && this.isOnline) {
      try {
        const userId = await this.getUserId();
        const db = wx.cloud.database();
        
        for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
          const countRes = await db.collection(col).where({ userId }).count();
          stats.cloud[col] = countRes.total;
        }
      } catch (error) {
        console.error('获取云端统计失败:', error);
      }
    }

    for (const col of ['courses', 'notes', 'mistakes', 'flashcards']) {
      const list = wx.getStorageSync(col) || [];
      stats.local[col] = list.length;
    }

    try {
      const storageInfo = await wx.getStorageInfo();
      stats.local.currentSize = storageInfo.currentSize;
      stats.local.limitSize = storageInfo.limitSize;
    } catch (error) {
      console.error('获取存储信息失败:', error);
    }

    return stats;
  }

  saveSyncHistory(record) {
    const history = wx.getStorageSync('syncHistory') || [];
    history.unshift({
      ...record,
      timestamp: Date.now(),
      time: new Date().toLocaleString('zh-CN')
    });
    
    if (history.length > 20) {
      history.pop();
    }
    
    wx.setStorageSync('syncHistory', history);
  }

  getSyncHistory() {
    return wx.getStorageSync('syncHistory') || [];
  }
}

module.exports = new SmartStorage();
