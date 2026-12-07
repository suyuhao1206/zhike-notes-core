/**
 * 云优先存储引擎
 * 核心理念：云端是主力存储，本地是缓存和离线备份
 * 
 * 数据流向：用户操作 → 云端存储 → 本地缓存
 * 降级策略：仅在网络中断等不可抗力时使用本地
 */

const CloudFirstStorage = {
  isCloudReady: false,
  db: null,
  isOnline: true,
  // [H2 修复防御]: 缓存初始化 Promise，云查询前先 await 初始化，避免未就绪查询失败
  _initPromise: null,

  init() {
    if (!this._initPromise) {
      this._initPromise = this._doInit();
    }
    return this._initPromise;
  },

  /**
   * [T02 修复]: 所有读写入口先确保初始化完成，消除冷启动竞态
   */
  async ensureReady() {
    if (this._initPromise) {
      await this._initPromise;
    } else {
      await this.init();
    }
  },

  async _doInit() {
    try {
      // 监听网络状态
      wx.onNetworkStatusChange((res) => {
        this.isOnline = res.isConnected;
        console.log(`网络状态: ${res.isConnected ? '在线' : '离线'}`);
      });

      // 检查当前网络
      const networkRes = await wx.getNetworkType();
      this.isOnline = networkRes.networkType !== 'none';

      // 初始化云数据库（不指定 env，自动跟随账号默认环境）
      if (typeof wx !== 'undefined' && wx.cloud) {
        await wx.cloud.init({
          traceUser: true
        });
        this.db = wx.cloud.database();
        this.isCloudReady = true;
        console.log('✅ 云数据库初始化成功 - 云优先模式');
      }
    } catch (error) {
      console.error('云数据库初始化失败:', error);
      this.isCloudReady = false;
    }
  },

  /**
   * 保存数据 - 云优先
   * 流程：云端保存 → 本地缓存
   * 直接返回保存的文档（兼容旧代码）
   */
  async save(collection, data) {
    await this.ensureReady();
    const timestamp = Date.now();
    const isoTime = new Date().toISOString();
    const userId = await this.getUserId();
    
    const doc = this.filterInvalidFields({
      ...data,
      userId: userId,
      createTime: data.createTime || isoTime,
      updateTime: isoTime,
      version: (data.version || 0) + 1
    });

    if (this.isOnline && this.isCloudReady) {
      try {
        console.log(`☁️ 云端保存: ${collection}`);
        
        let result;
        if (doc._id) {
          const docId = doc._id;
          const docWithoutId = { ...doc };
          delete docWithoutId._id;
          result = await this.db.collection(collection).doc(docId).set({ data: docWithoutId });
          console.log(`✅ 云端更新成功: ${docId}`);
          doc._id = docId;
        } else {
          const docForAdd = { ...doc };
          delete docForAdd._id;
          result = await this.db.collection(collection).add({ data: docForAdd });
          doc._id = result._id;
          console.log(`✅ 云端创建成功: ${doc._id}`);
        }
        
        this.saveToLocal(collection, doc);
        console.log(`📱 已同步到本地缓存`);
        
        return doc;
        
      } catch (cloudError) {
        console.error('❌ 云端保存失败:', cloudError);
        
        if (this.isNetworkError(cloudError) || this.isMissingCollectionError(cloudError)) {
          console.log('云端暂不可写，降级到本地存储');
          return this.saveToLocalFallback(collection, doc);
        } else {
          throw new Error(`云端保存失败: ${cloudError.message}`);
        }
      }
    }
    
    console.log('📴 离线模式，保存到本地');
    return this.saveToLocalFallback(collection, doc);
  },

  /**
   * 获取数据 - 云优先
   * 直接返回数据对象（兼容旧代码）
   */
  async get(collection, id) {
    await this.ensureReady();
    if (this.isOnline && this.isCloudReady && id) {
      try {
        console.log(`☁️ 云端获取: ${collection}/${id}`);
        
        try {
          const res = await this.db.collection(collection).doc(id).get();
          if (res.data) {
            console.log(`✅ 云端获取成功`);
            this.saveToLocal(collection, res.data);
            return res.data;
          }
        } catch (docError) {
          console.log('通过_id查询失败，尝试通过id字段查询');
          
          const userId = await this.getUserId();
          const queryRes = await this.db.collection(collection)
            .where({ userId, id: id })
            .limit(1)
            .get();
          
          if (queryRes.data && queryRes.data.length > 0) {
            console.log(`✅ 通过id字段查询成功`);
            this.saveToLocal(collection, queryRes.data[0]);
            return queryRes.data[0];
          }
          
          throw docError;
        }
      } catch (cloudError) {
        console.error('云端获取失败:', cloudError);
        
        if (this.isNetworkError(cloudError)) {
          console.log('⚠️ 网络错误，尝试本地缓存');
        } else if (cloudError.errMsg && cloudError.errMsg.includes('not found')) {
          console.log('云端文档不存在，检查本地缓存');
        } else {
          throw new Error(`云端获取失败: ${cloudError.message}`);
        }
      }
    }
    
    console.log(`📱 从本地获取: ${collection}/${id}`);
    const localData = this.getFromLocal(collection, id);
    return localData;
  },

  /**
   * 查询列表 - 云优先
   * [H2 修复]: 单次 get() 上限 20 条，按游标分批拉取；云端成功返回 []（含全量拉取后为空）
   * 视为权威结果覆盖本地缓存（保留未同步新增项），杜绝已删数据复活。
   */
  async list(collection, options = {}) {
    await this.ensureReady();
    const { where = {}, orderBy = 'updateTime', order = 'desc', limit = 100, skip = 0 } = options;

    // 场景1: 在线且云端可用 → 云端查询
    if (this.isOnline && this.isCloudReady) {
      try {
        console.log(`☁️ 云端查询: ${collection}`);

        const userId = await this.getUserId();
        const BATCH = 20; // 小程序单次 get() 硬上限
        const all = [];
        let offset = 0;
        let lastBatchLength = 0;
        while (all.length < limit) {
          let query = this.db.collection(collection).where({ userId, ...where });
          if (orderBy) {
            query = query.orderBy(orderBy, order);
          }
          const res = await query.skip(skip + offset).limit(BATCH).get();
          const batch = res.data || [];
          all.push(...batch);
          lastBatchLength = batch.length;
          if (batch.length < BATCH) break;
          offset += BATCH;
        }
        const reachedEnd = lastBatchLength < BATCH;

        console.log(`✅ 云端查询成功: ${all.length}条（reachedEnd=${reachedEnd}）`);
        // 仅在无过滤、无跳页且实际拉取到末尾时整表覆盖；否则增量合并，避免分页末页清空缓存
        if (skip === 0 && Object.keys(where).length === 0 && reachedEnd) {
          this.replaceListFromCloud(collection, all);
        } else {
          this.syncListToLocal(collection, all);
        }
        return all;
      } catch (cloudError) {
        console.error('云端查询失败:', cloudError);

        if (!this.isNetworkError(cloudError) && !this.isMissingCollectionError(cloudError)) {
          throw new Error(`云端查询失败: ${cloudError.message}`);
        }
        console.log('云端暂不可读，使用本地数据');
      }
    }

    // 场景2: 离线 → 本地查询
    console.log(`📱 本地查询: ${collection}`);
    const localList = this.listFromLocal(collection, where, { orderBy, order, skip, limit });
    return localList;
  },

  /**
   * [T02 修复]: 以云端快照直接覆盖本地缓存（不再走并集合并导致已删数据复活），
   * 仅保留处于待同步队列中的本地新增项
   */
  replaceListFromCloud(collection, cloudDocs, where = {}) {
    const key = this.getLocalKey(collection);
    const localList = wx.getStorageSync(key) || [];
    const pendingIds = new Set(
      this.readJournal()
        .filter(op => op.collection === collection && op.action === 'save' && op.entityId)
        .map(op => op.entityId)
    );
    const keptLocal = localList.filter(item => {
      const id = String(item._id || item.id || '');
      return id && pendingIds.has(id);
    });
    const merged = [...cloudDocs, ...keptLocal].sort((a, b) => {
      return new Date(b.updateTime || 0) - new Date(a.updateTime || 0);
    });
    wx.setStorageSync(key, merged);
  },

  /**
   * 更新数据 - 云优先
   * 直接返回更新后的文档（兼容旧代码）
   */
  async update(collection, id, data) {
    await this.ensureReady();
    const doc = this.filterInvalidFields({
      ...data,
      updateTime: new Date().toISOString(),
      version: (data.version || 0) + 1
    });

    if (this.isOnline && this.isCloudReady && id) {
      try {
        console.log(`☁️ 云端更新: ${collection}/${id}`);

        const docForUpdate = { ...doc };
        delete docForUpdate._id;

        await this.db.collection(collection).doc(id).update({ data: docForUpdate });
        console.log(`✅ 云端更新成功`);

        const updatedDoc = { ...doc, _id: id };
        this.updateLocal(collection, id, updatedDoc);

        return updatedDoc;
      } catch (cloudError) {
        console.error('云端更新失败:', cloudError);

        if (this.isNetworkError(cloudError)) {
          console.log('⚠️ 网络错误，降级到本地');
          const localDoc = this.updateLocal(collection, id, { ...doc, _id: id });
          // [T02 修复]: 本地不存在该文档时兜底落盘，避免返回 null
          const fallbackDoc = localDoc || this.saveToLocal(collection, { ...doc, _id: id });
          this.markPendingSync(collection, id, doc, 'update');
          return fallbackDoc;
        } else {
          throw new Error(`云端更新失败: ${cloudError.message}`);
        }
      }
    }

    console.log('📴 离线模式，更新本地');
    const localDoc = this.updateLocal(collection, id, { ...doc, _id: id });
    // [T02 修复]: 本地不存在该文档时兜底落盘，避免返回 null
    const offlineDoc = localDoc || this.saveToLocal(collection, { ...doc, _id: id });
    this.markPendingSync(collection, id, doc, 'update');
    return offlineDoc;
  },

  /**
   * 删除数据 - 云优先
   * 直接返回 true（兼容旧代码）
   */
  async remove(collection, id) {
    await this.ensureReady();
    // 场景1: 在线且云端可用 → 云端删除
    if (this.isOnline && this.isCloudReady && id) {
      try {
        console.log(`☁️ 云端删除: ${collection}/${id}`);
        
        await this.db.collection(collection).doc(id).remove();
        console.log(`✅ 云端删除成功`);
        
        // 删除本地缓存
        this.removeFromLocal(collection, id);
        
        return true;
      } catch (cloudError) {
        console.error('云端删除失败:', cloudError);
        
        if (this.isNetworkError(cloudError)) {
          console.log('⚠️ 网络错误，仅删除本地');
          this.removeFromLocal(collection, id);
          this.markPendingSync(collection, id, null, 'remove');
          return true;
        } else {
          throw new Error(`云端删除失败: ${cloudError.message}`);
        }
      }
    }
    
    // 场景2: 离线 → 本地删除
    this.removeFromLocal(collection, id);
    this.markPendingSync(collection, id, null, 'remove');
    return true;
  },

  // ==================== 本地存储方法 ====================

  saveToLocal(collection, doc) {
    const key = this.getLocalKey(collection);
    let list = wx.getStorageSync(key) || [];
    
    const index = list.findIndex(item => 
      (item._id && item._id === doc._id) || 
      (item.id && doc.id && String(item.id) === String(doc.id))
    );
    
    if (index > -1) {
      list[index] = doc;
    } else {
      list.unshift(doc);
    }

    wx.setStorageSync(key, list);
    return doc;
  },

  getFromLocal(collection, id) {
    const key = this.getLocalKey(collection);
    const list = wx.getStorageSync(key) || [];
    return list.find(item => 
      (item._id && item._id === id) || 
      (item.id && String(item.id) === String(id))
    );
  },

  listFromLocal(collection, where = {}, options = {}) {
    const key = this.getLocalKey(collection);
    let list = wx.getStorageSync(key) || [];

    if (Object.keys(where).length > 0) {
      list = list.filter(item => {
        return Object.keys(where).every(k => {
          if (k === 'userId') return true;
          return item[k] === where[k];
        });
      });
    }

    // [T02 修复]: 本地查询支持排序与分页，避免离线分页拉回重复首批
    const { orderBy = 'updateTime', order = 'desc', skip = 0, limit = 0 } = options || {};
    if (orderBy) {
      list = [...list].sort((a, b) => {
        const av = new Date(a[orderBy] || 0).getTime() || 0;
        const bv = new Date(b[orderBy] || 0).getTime() || 0;
        return order === 'asc' ? av - bv : bv - av;
      });
    }
    const start = Number(skip) || 0;
    list = list.slice(start, limit ? start + limit : undefined);
    return list;
  },

  updateLocal(collection, id, doc) {
    const key = this.getLocalKey(collection);
    let list = wx.getStorageSync(key) || [];
    const index = list.findIndex(item => 
      (item._id && item._id === id) || 
      (item.id && item.id === id)
    );
    
    if (index > -1) {
      list[index] = { ...list[index], ...doc };
      wx.setStorageSync(key, list);
      return list[index];
    }
    return null;
  },

  removeFromLocal(collection, id) {
    const key = this.getLocalKey(collection);
    let list = wx.getStorageSync(key) || [];
    list = list.filter(item => {
      const itemId = item._id || item.id;
      return String(itemId || '') !== String(id || '');
    });
    wx.setStorageSync(key, list);
  },

  syncListToLocal(collection, docs) {
    const key = this.getLocalKey(collection);
    const localMap = new Map();
    const existingList = wx.getStorageSync(key) || [];
    
    existingList.forEach(item => {
      const id = item._id || item.id;
      localMap.set(id, item);
    });
    
    docs.forEach(doc => {
      const id = doc._id || doc.id;
      localMap.set(id, doc);
    });
    
    const mergedList = Array.from(localMap.values()).sort((a, b) => {
      return new Date(b.updateTime) - new Date(a.updateTime);
    });
    
    wx.setStorageSync(key, mergedList);
  },

  getLocalKey(collection) {
    const keyMap = {
      'courses': 'courses',
      'notes': 'notes',
      'mistakes': 'mistakes',
      'flashcards': 'flashcards',
      'exams': 'exams'
    };
    return keyMap[collection] || collection;
  },

  // ==================== 辅助方法 ====================

  saveToLocalFallback(collection, doc) {
    // [H2 修复防御]: 离线新建即分配客户端稳定 _id，后续重放可幂等 set，不产生重复建档
    if (!doc._id) {
      doc._id = this.genId();
    }
    this.saveToLocal(collection, doc);
    this.markPendingSync(collection, doc._id || doc.id, doc, 'save');
    return doc;
  },

  genId() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  },

  /**
   * [H2 修复]: 统一为单一分账号操作日志（opId 幂等键 + 实体 ID + 墓碑删除）
   * 兼容旧 pendingSync/pendingQueue 双队列：首次读取时一次性合并迁移。
   */
  readJournal() {
    const owner = wx.getStorageSync('dataOwnerOpenId') || 'unclaimed';
    const key = `pendingOps_${owner}`;
    let journal = wx.getStorageSync(key) || [];
    // 旧双队列一次性迁移（只做一次）
    const legacySync = wx.getStorageSync('pendingSync') || [];
    const legacyQueue = wx.getStorageSync('pendingQueue') || [];
    if (legacySync.length || legacyQueue.length) {
      const known = new Set(journal.map(op => op.opId));
      [...legacySync, ...legacyQueue].forEach(item => {
        const opId = item.opId || `legacy_${item.timestamp || Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        if (known.has(opId)) return;
        journal.push({
          opId,
          collection: item.collection,
          entityId: String(item.entityId || item.id || (item.data && item.data._id) || ''),
          data: item.data || null,
          action: item.action === 'remove' ? 'remove' : (item.action || 'save'),
          baseVersion: (item.data && item.data.version) || 0,
          timestamp: item.timestamp || Date.now()
        });
      });
      wx.setStorageSync(key, journal);
      wx.removeStorageSync('pendingSync');
      wx.removeStorageSync('pendingQueue');
      console.log(`🔁 已合并旧待同步队列 ${journal.length} 条`);
    }
    // [T02 修复]: 已获得真实身份时，合并无身份期间积压的待认领队列，防止离线数据失踪
    if (owner !== 'unclaimed' && this.isValidOpenId(owner)) {
      const unclaimed = wx.getStorageSync('pendingOps_unclaimed') || [];
      if (unclaimed.length) {
        const known = new Set(journal.map(op => op.opId));
        unclaimed.forEach(op => {
          if (op && op.opId && !known.has(op.opId)) journal.push(op);
        });
        wx.setStorageSync(key, journal);
        wx.removeStorageSync('pendingOps_unclaimed');
        console.log(`🔁 已合并待认领队列 ${unclaimed.length} 条至 ${key}`);
      }
    }
    return journal;
  },

  writeJournal(journal) {
    const owner = wx.getStorageSync('dataOwnerOpenId') || 'unclaimed';
    wx.setStorageSync(`pendingOps_${owner}`, journal);
  },

  markPendingSync(collection, id, data, action) {
    const journal = this.readJournal();
    journal.push({
      opId: 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
      collection,
      entityId: String(id || (data && data._id) || ''),
      data: data || null,
      action: action || 'save',
      baseVersion: (data && data.version) || 0,
      timestamp: Date.now()
    });
    this.writeJournal(journal);
    console.log(`📝 已登记待同步操作: ${action} ${collection}/${id}`);
  },

  /**
   * add 是 save 的别名（兼容旧代码）
   */
  async add(collection, data) {
    return await this.save(collection, data);
  },

  filterInvalidFields(data) {
    const reservedFields = ['_id', '_openid', '_createTime', '_updateTime'];
    const filtered = { ...data };
    
    for (const field of reservedFields) {
      if (field !== '_id' && filtered.hasOwnProperty(field)) {
        console.log(`⚠️ 移除保留字段: ${field}`);
        delete filtered[field];
      }
    }
    
    return filtered;
  },

  isNetworkError(error) {
    if (!error) return false;
    
    const errorMsg = error.errMsg || error.message || '';
    const networkKeywords = [
      'network',
      'timeout',
      'request:fail',
      '网络',
      '超时'
    ];
    
    return networkKeywords.some(keyword => 
      errorMsg.toLowerCase().includes(keyword.toLowerCase())
    );
  },

  isMissingCollectionError(error) {
    const errorMsg = (error && (error.errMsg || error.message || String(error))) || '';
    return errorMsg.includes('collection not exists') ||
      errorMsg.includes('DATABASE_COLLECTION_NOT_EXIST') ||
      errorMsg.includes('Db or Table not exist') ||
      errorMsg.includes('ResourceNotFound');
  },

  /**
   * [H2 修复]: 数据归属固定使用 dataOwnerOpenId（真实云身份），
   * 资料登录态不再覆写该键；无真实身份时离线操作入独立待认领分区（不落缓存，不阻塞联网后拉取真实 openId）。
   */
  isValidOpenId(value) {
    return typeof value === 'string' && value.length > 0 &&
      !value.startsWith('mock_openid_') && !value.startsWith('local_user_');
  },

  async getUserId() {
    let openId = wx.getStorageSync('dataOwnerOpenId');
    if (!this.isValidOpenId(openId)) {
      openId = wx.getStorageSync('openId');
      if (!this.isValidOpenId(openId)) openId = '';
    }

    if (!openId && this.isCloudReady) {
      try {
        const res = await wx.cloud.callFunction({ name: 'getOpenId' });
        const realOpenId = res.result && res.result.openid;
        if (this.isValidOpenId(realOpenId)) {
          openId = realOpenId;
          // [H2 修复]: 仅真实身份落缓存；local_user_/mock_openid_ 一律不缓存
          wx.setStorageSync('dataOwnerOpenId', openId);
        }
      } catch (error) {
        console.warn('获取用户ID失败:', error);
      }
    }

    if (!openId) {
      // 无身份时的离线操作入独立待认领分区：临时 ID 不写入缓存，
      // 联网后 userId 变化由待同步日志按实体 ID 幂等重放认领
      openId = 'local_user_' + Date.now();
    }

    return openId;
  },

  /**
   * [H2 修复]: 单一同步执行器 —— 带 opId 幂等、remove 墓碑分支、实体级冲突暂停。
   * 网络恢复与云存储页共用本入口。
   */
  _drainRunning: false,

  async syncPendingData() {
    await this.ensureReady();
    if (this._drainRunning) {
      console.log('[sync] drain already running, skip');
      return { ok: false, reason: 'already_running' };
    }
    this._drainRunning = true;
    try {
      return await this._drainJournal();
    } finally {
      this._drainRunning = false;
    }
  },

  async _drainJournal() {
    const journal = this.readJournal();
    if (journal.length === 0) {
      console.log('没有待同步数据');
      return { ok: true, applied: 0, conflict: 0, failed: 0 };
    }

    if (!this.isOnline || !this.isCloudReady) {
      console.log('离线或云端不可用，跳过同步');
      return { ok: false, reason: 'offline' };
    }

    console.log(`🔄 开始同步 ${journal.length} 条待同步操作`);
    wx.showLoading({ title: '同步中...', mask: true });

    const blocked = new Set(); // 同实体冲突后暂停后续操作
    const remaining = [];
    let successCount = 0;
    let conflictCount = 0;
    let failedCount = 0;

    for (const op of journal) {
      const entityKey = `${op.collection}/${op.entityId}`;
      try {
        if (blocked.has(entityKey)) {
          remaining.push(op);
          continue;
        }
        await this._commitOperation(op);
        successCount++;
        // [H2 修复防御]: 后续针对同一实体的旧变更因墓碑/版本可能失效，逐条提交即串行处理
      } catch (error) {
        if (error && error.conflict) {
          // [H2 修复防御]: 版本冲突立即暂停该实体后续操作，保留本地草稿，不阻塞其他实体
          blocked.add(entityKey);
          remaining.push(op);
          conflictCount++;
          console.warn('[sync] version_conflict', op.opId);
        } else {
          console.error('同步失败:', error);
          remaining.push(op);
          failedCount++;
        }
      }
    }

    this.writeJournal(remaining);
    // [T04 修复]: 已获得真实身份后，本次已消费的待认领队列随之作废（剩余项已并入 remaining 写回身份分区），
    // 避免重复重放已应用操作
    const ownerNow = wx.getStorageSync('dataOwnerOpenId');
    if (this.isValidOpenId(ownerNow)) {
      wx.removeStorageSync('pendingOps_unclaimed');
    }
    wx.hideLoading();

    if (successCount > 0) {
      wx.showToast({
        title: `成功同步 ${successCount} 条`,
        icon: 'success'
      });
    }

    console.log(`同步完成: 成功${successCount}条，冲突${conflictCount}条，失败${failedCount}条`);
    return { ok: true, applied: successCount, conflict: conflictCount, failed: failedCount };
  },

  async _commitOperation(op) {
    const data = op.data || {};
    // [T02 修复]: 重放前过滤保留字段并剥离 _id，且将无身份期间的 local_user_* 归属改为真实 openId
    const realUserId = await this.getUserId();
    const payload = this.filterInvalidFields(data);
    delete payload._id;
    if (!this.isValidOpenId(payload.userId) && this.isValidOpenId(realUserId)) {
      payload.userId = realUserId;
    }
    if (op.action === 'save') {
      // 带稳定实体 ID 幂等提交：重复重放为覆盖而非重复建档（data 中禁止携带 _id）
      await this.db.collection(op.collection).doc(op.entityId).set({ data: payload });
    } else if (op.action === 'update') {
      await this.db.collection(op.collection).doc(op.entityId).update({ data: payload });
    } else if (op.action === 'remove') {
      // [H2 修复]: 删除以墓碑重放，杜绝旧逻辑静默跳过 remove 导致删除丢失
      await this.db.collection(op.collection).doc(op.entityId).remove().catch(err => {
        // 文档不存在视为已删除成功（幂等）
        if (err && (err.errMsg || err.message || '').includes('not exist')) return;
        throw err;
      });
    } else {
      throw new Error(`UNKNOWN_SYNC_ACTION: ${op.action}`);
    }
  },

  async getStorageStats() {
    await this.ensureReady();
    const stats = {
      cloud: {
        enabled: this.isCloudReady,
        online: this.isOnline,
        courses: 0,
        notes: 0,
        mistakes: 0
      },
      local: {
        courses: 0,
        notes: 0,
        mistakes: 0,
        currentSize: 0,
        limitSize: 10240
      },
      pendingSync: this.readJournal().length
    };

    // 云端统计
    if (this.isCloudReady && this.isOnline) {
      try {
        const userId = await this.getUserId();
        
        for (const col of ['courses', 'notes', 'mistakes']) {
          const countRes = await this.db.collection(col).where({ userId }).count();
          stats.cloud[col] = countRes.total;
        }
      } catch (error) {
        console.error('获取云端统计失败:', error);
      }
    }

    // 本地统计
    for (const col of ['courses', 'notes', 'mistakes']) {
      const list = wx.getStorageSync(col) || [];
      stats.local[col] = list.length;
    }

    // 存储空间
    try {
      const storageInfo = await wx.getStorageInfo();
      stats.local.currentSize = storageInfo.currentSize;
      stats.local.limitSize = storageInfo.limitSize;
    } catch (error) {
      console.error('获取存储信息失败:', error);
    }

    return stats;
  }
};

module.exports = CloudFirstStorage;
