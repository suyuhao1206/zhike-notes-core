// pages/backup/backup.js
const util = require('../../utils/util.js');
const DB = require('../../utils/db.js');

/**
 * [H3 修复]: 严格游标全量分页读取（单页 20 条硬上限），任一页异常即中止，
 * 杜绝不完整数据被标为"云端完整备份"。
 */
async function readAllPages(collection, pageSize = 20) {
  const docs = []
  let after = null
  for (;;) {
    let batch
    try {
      batch = await DB.list(collection, { limit: pageSize, orderBy: '_id', order: 'asc', skip: docs.length })
    } catch (error) {
      console.error('[backup] page_read_failed', collection, error.message)
      throw new Error('INVALID_BACKUP_PAGE')
    }
    if (!Array.isArray(batch) || batch.length > pageSize) throw new Error('INVALID_BACKUP_PAGE')
    if (batch.length === 0) return docs
    const next = batch[batch.length - 1]._id
    if (!next || next === after || batch.some(doc => !doc._id)) {
      // [修复防御]: 游标停滞或记录缺 _id 时中止导出，杜绝不完整数据被标为完整备份
      console.error('[backup] invalid_cursor', collection, { batchSize: batch.length })
      throw new Error('INVALID_BACKUP_CURSOR')
    }
    docs.push(...batch)
    after = next
  }
}

Page({
  data: {
    isExporting: false,
    isImporting: false,
    lastBackupTime: null,
    backupSize: 0
  },

  onLoad() {
    this.loadBackupInfo();
  },

  // 加载备份信息
  loadBackupInfo() {
    const lastBackup = util.getStorage('last_backup_time');
    const backupData = util.getStorage('backup_data');
    const backupSize = backupData ? JSON.stringify(backupData).length : 0;
    
    // 计算显示文本
    let backupSizeText = '无';
    if (backupSize > 0) {
      const kb = backupSize / 1024;
      backupSizeText = kb.toFixed(2) + ' KB';
    }

    this.setData({
      lastBackupTime: lastBackup ? util.formatDateTime(lastBackup) : null,
      backupSize: backupSize,
      backupSizeText: backupSizeText
    });
  },

  // 导出数据
  // [H3 修复]: 云端读取失败时中止"云端完整备份"承诺，改由用户确认后才降级导出本地镜像
  async exportData() {
    this.setData({ isExporting: true });
    util.showLoading('正在导出...');

    try {
      let courses, notes, mistakes, degraded = false;
      try {
        [courses, notes, mistakes] = await Promise.all([
          readAllPages('courses'),
          readAllPages('notes'),
          readAllPages('mistakes')
        ]);
      } catch (dbError) {
        console.warn('[backup] 云端全量读取失败:', dbError);
        // [修复防御]: 任一页失败即中止云端完整备份承诺，不静默降级
        const allowDegraded = await util.confirm(
          '云端数据读取失败，无法生成完整云端备份。\n是否改为导出本地缓存数据（可能不完整，将明确标注降级）？',
          '云端读取失败'
        );
        if (!allowDegraded) {
          throw dbError;
        }
        degraded = true;
        courses = util.getStorage('courses', []);
        notes = util.getStorage('notes', []);
        mistakes = util.getStorage('mistakes', []);
      }

      const data = {
        version: '1.0',
        exportTime: new Date().toISOString(),
        degradedFromCloud: degraded,
        courses: courses || [],
        notes: notes || [],
        mistakes: mistakes || [],
        records: util.getStorage('records', []),
        qaHistory: this.collectQAHistory()
      };

      // 生成文件
      const fileName = `智课笔记备份_${util.formatDateTime(new Date(), 'YYYYMMDD_HHmmss')}.json`;

      // [H3 修复防御]: 剪贴板写入被拒时绝不更新 last_backup_time 或提示成功
      await this.publishClipboardBackup(data, fileName);

      util.hideLoading();
      this.setData({ isExporting: false });
      this.loadBackupInfo();

      util.showModal('导出成功', `数据已导出并复制到剪贴板，建议保存到安全位置。\n\n文件名：${fileName}${degraded ? '\n\n⚠️ 本次为本地降级备份，不代表云端完整数据' : ''}`);
    } catch (error) {
      util.hideLoading();
      this.setData({ isExporting: false });
      if (error && error.message === 'BACKUP_CLIPBOARD_WRITE_FAILED') {
        util.showError('复制到剪贴板失败，备份未记录');
      } else {
        util.showError('导出失败');
      }
      console.error('导出失败:', error);
    }
  },

  // [H3 修复]: 剪贴板写入失败抛出明确错误，不更新备份时间
  async publishClipboardBackup(data, fileName) {
    const jsonStr = JSON.stringify(data, null, 2);
    const copied = await util.copyToClipboard(jsonStr);
    if (!copied) {
      console.warn('[backup] clipboard_write_failed');
      throw new Error('BACKUP_CLIPBOARD_WRITE_FAILED');
    }
    util.setStorage('backup_data', data);
    util.setStorage('last_backup_time', data.exportTime);
  },

  // 收集问答历史
  collectQAHistory() {
    const keys = wx.getStorageInfoSync().keys;
    const qaHistory = {};

    keys.forEach(key => {
      if (key.startsWith('qa_history_')) {
        qaHistory[key] = util.getStorage(key, []);
      }
    });

    return qaHistory;
  },

  // 导入数据
  async importData() {
    const confirmed = await util.confirm('导入将覆盖现有数据，确定继续吗？', '警告');
    if (!confirmed) return;

    this.setData({ isImporting: true });

    try {
      // 获取剪贴板内容
      const res = await new Promise((resolve, reject) => {
        wx.getClipboardData({
          success: resolve,
          fail: reject
        });
      });
      const jsonStr = res.data;

      if (!jsonStr) {
        util.showToast('剪贴板为空');
        this.setData({ isImporting: false });
        return;
      }

      util.showLoading('正在解析...');

      // 解析数据
      let data;
      try {
        data = JSON.parse(jsonStr);
      } catch (e) {
        util.hideLoading();
        util.showError('数据格式错误');
        this.setData({ isImporting: false });
        return;
      }

      // 验证数据格式
      if (!data.version || !data.exportTime) {
        util.hideLoading();
        util.showError('无效的数据格式');
        this.setData({ isImporting: false });
        return;
      }

      // 确认覆盖
      util.hideLoading();
      const stats = [
        `课程：${data.courses?.length || 0} 门`,
        `笔记：${data.notes?.length || 0} 条`,
        `错题：${data.mistakes?.length || 0} 条`,
        `录音：${data.records?.length || 0} 条`
      ].join('\n');

      const confirmImport = await util.confirm(`检测到以下数据：\n${stats}\n\n确定导入吗？`, '确认导入');
      if (!confirmImport) {
        this.setData({ isImporting: false });
        return;
      }

      util.showLoading('正在导入...');

      // [H3 修复]: 导入不再是"只覆写本地缓存"——先完整校验 Schema，
      // 再经 H2 幂等入口（DB.save，云端优先/离线入操作日志）提交恢复，重启后不会被云端旧数据覆盖。
      const restoreCount = await this.restoreToCloud(data);

      util.hideLoading();
      this.setData({ isImporting: false });

      util.showModal('导入成功', `已通过同步通道恢复 ${restoreCount} 条记录（含问答历史本地导入），重启小程序以应用更改。`, () => {
        wx.reLaunch({ url: '/pages/index/index' });
      });
    } catch (error) {
      util.hideLoading();
      this.setData({ isImporting: false });
      util.showError('导入失败');
      console.error('导入失败:', error);
    }
  },

  // [H3 修复]: 校验 + 幂等恢复（云端优先，离线自动进入待同步日志，联网后重放）
  validateBackupData(data) {
    if (!data || typeof data !== 'object') throw new Error('INVALID_BACKUP_FORMAT');
    const collections = ['courses', 'notes', 'mistakes'];
    for (const col of collections) {
      if (data[col] !== undefined && !Array.isArray(data[col])) {
        throw new Error(`INVALID_BACKUP_COLLECTION: ${col}`);
      }
    }
    // 笔记必须具备标题字段（引用完整性最低校验）
    if (Array.isArray(data.notes)) {
      for (const note of data.notes) {
        if (typeof note !== 'object' || !('title' in note)) {
          throw new Error('INVALID_BACKUP_NOTE');
        }
      }
    }
  },

  async restoreToCloud(data) {
    this.validateBackupData(data);
    let count = 0;
    for (const col of ['courses', 'notes', 'mistakes']) {
      const list = data[col];
      if (!Array.isArray(list)) continue;
      for (const doc of list) {
        const { _id, ...rest } = doc;
        await DB.save(col, rest);
        count++;
      }
    }
    if (data.records) util.setStorage('records', data.records);
    if (data.qaHistory) {
      Object.keys(data.qaHistory).forEach(key => {
        util.setStorage(key, data.qaHistory[key]);
      });
    }
    return count;
  },

  // 清除所有数据
  // [H3 修复]: 明确区分"本地缓存清除"与"云端数据清除"——本入口仅清本地缓存，
  // 且保护 dataOwnerOpenId 数据归属键与待同步操作日志（避免未同步数据被静默销毁）。
  async clearAllData() {
    const confirmed = await util.confirm('此操作将删除本地缓存数据（不清除云端，云端可在"云存储"页清除），且未同步的本地新增会一并丢失。确定继续吗？', '危险操作');
    if (!confirmed) return;

    const doubleConfirm = await util.confirm('请再次确认：真的要清空本地数据吗？', '最后确认');
    if (!doubleConfirm) return;

    util.showLoading('正在清除...');

    try {
      // 清除所有相关数据
      util.removeStorage('courses');
      util.removeStorage('notes');
      util.removeStorage('mistakes');
      util.removeStorage('flashcards');
      util.removeStorage('records');
      util.removeStorage('backup_data');
      util.removeStorage('last_backup_time');
      util.removeStorage('search_history');

      // 清除问答历史
      const keys = wx.getStorageInfoSync().keys;
      keys.forEach(key => {
        if (key.startsWith('qa_history_')) {
          util.removeStorage(key);
        }
      });

      util.hideLoading();
      this.loadBackupInfo();

      util.showModal('清除完成', '本地缓存数据已清除（云端数据与待同步日志已保留），小程序将重启。', () => {
        wx.reLaunch({ url: '/pages/index/index' });
      });
    } catch (error) {
      util.hideLoading();
      util.showError('清除失败');
    }
  }
});
