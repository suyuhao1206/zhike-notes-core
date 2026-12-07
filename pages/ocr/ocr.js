const api = require('../../api/api.js');

function cleanDisplayText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, block => block.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, ''))
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

Page({
  data: {
    imagePath: '',
    recognizedText: '',
    isRecognizing: false,
    courseList: [],
    courseIndex: 0,
    presetCourseId: '',
    saveAsNote: true,
    noteTitle: '',
    ocrNotice: ''
  },

  onLoad(options) {
    // 支持从其它页面带 courseId/courseName 跳入，自动选中对应课程
    if (options && (options.courseId || options.courseName)) {
      this.setData({ presetCourseId: options.courseId || '' });
    }
    this.loadCourseList();
  },

  // 加载课程列表
  async loadCourseList() {
    try {
      const courses = await api.getCourses();
      if (courses && courses.length > 0) {
        const presetId = String(this.data.presetCourseId || '');
        let courseIndex = 0;
        if (presetId) {
          const idx = courses.findIndex(c => String(c.id || c._id || '') === presetId);
          if (idx > -1) courseIndex = idx;
        }
        this.setData({ courseList: courses, courseIndex });
      } else {
        this.setData({
          courseList: []
        });
        wx.showModal({
          title: '请先创建课程',
          content: '拍照识别结果需要保存到课程下，请先创建课程。',
          confirmText: '去创建',
          success: (res) => {
            if (res.confirm) {
              wx.navigateTo({ url: '/pages/courses/courses' });
            }
          }
        });
      }
    } catch (error) {
      console.error('加载课程失败:', error);
    }
  },

  // 选择图片
  chooseImage() {
    wx.showActionSheet({
      itemList: ['拍照', '从相册选择'],
      success: (res) => {
        if (res.tapIndex === 0) {
          this.takePhoto();
        } else {
          this.selectFromAlbum();
        }
      }
    });
  },

  // 拍照
  takePhoto() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera'],
      success: (res) => {
        const tempFilePath = res.tempFiles[0].tempFilePath;
        this.setData({
          imagePath: tempFilePath,
          noteTitle: `拍照笔记 - ${this.formatDateTime(new Date())}`
        });
        this.recognizeImage(tempFilePath);
      },
      fail: (err) => {
        console.error('拍照失败:', err);
      }
    });
  },

  // 从相册选择
  selectFromAlbum() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album'],
      success: (res) => {
        const tempFilePath = res.tempFiles[0].tempFilePath;
        this.setData({
          imagePath: tempFilePath,
          noteTitle: `图片笔记 - ${this.formatDateTime(new Date())}`
        });
        this.recognizeImage(tempFilePath);
      },
      fail: (err) => {
        console.error('选择图片失败:', err);
      }
    });
  },

  // 识别图片
  async recognizeImage(filePath) {
    this.setData({ isRecognizing: true });

    wx.showLoading({ title: '识别中...', mask: true });

    try {
      // 调用 Coze API 进行图像识别
      const result = await this.callOCRAPI(filePath);

      wx.hideLoading();

      this.setData({
        recognizedText: cleanDisplayText(result.text || '识别失败，请重试'),
        isRecognizing: false,
        ocrNotice: result.isMock ? '未配置真实 OCR/视觉 Bot，当前显示的是示例整理结果；保存后仍可进入笔记、答疑和复习流程。' : ''
      });

      wx.showToast({
        title: '识别完成',
        icon: 'success'
      });

    } catch (error) {
      wx.hideLoading();
      console.error('识别失败:', error);

      this.setData({ isRecognizing: false });

      wx.showModal({
        title: '识别失败',
        content: error.message || '请检查网络连接或 Coze API 配置',
        showCancel: false
      });
    }
  },

  // 调用 OCR API（网关 vision 通道）
  callOCRAPI(filePath) {
    const prompt = '请识别这张课堂图片中的文字、公式和题目，并整理成适合作为笔记保存的结构化内容。只输出识别结果、知识点、公式、题目解析和学习建议，不要输出链接。';

    // [修复防御]: 原 Coze 兜底为必死的死路径——callCozeBotWithImage 已被网关化改造
    // 改为无条件 reject，任何网关失败都会流入该分支并返回模板假文本冒充识别结果。
    // 现在失败直接抛错，由 recognizeImage 的 catch 弹窗告知用户真实失败原因。
    return api.recognizeImageText(filePath, { prompt });
  },

  // 重新识别
  retryRecognize() {
    if (this.data.imagePath) {
      this.recognizeImage(this.data.imagePath);
    }
  },

  // 标题输入
  onTitleInput(e) {
    this.setData({ noteTitle: e.detail.value });
  },

  // 切换保存选项
  toggleSaveAsNote(e) {
    this.setData({ saveAsNote: e.detail.value });
  },

  // 课程选择变化
  onCourseChange(e) {
    this.setData({ courseIndex: parseInt(e.detail.value) });
  },

  // 保存为笔记
  async saveAsNoteHandler() {
    if (!this.data.recognizedText) {
      wx.showToast({
        title: '没有可保存的内容',
        icon: 'none'
      });
      return;
    }

    const course = this.data.courseList[this.data.courseIndex];
    if (!course) {
      wx.showToast({ title: '请先选择课程', icon: 'none' });
      return;
    }

    const note = {
      id: Date.now(),
      courseId: course.id || course._id,
      courseName: course.name,
      title: this.data.noteTitle || `拍图笔记 - ${this.formatDateTime(new Date())}`,
      content: this.data.recognizedText,
      summary: '',
      imagePath: this.data.imagePath,
      createTime: new Date().toISOString(),
      source: 'ocr',
      isMockOcr: !!this.data.ocrNotice
    };

    try {
      await api.saveNote(note);

      wx.showToast({
        title: '保存成功',
        icon: 'success'
      });

      // 清空当前内容
      this.setData({
        imagePath: '',
        recognizedText: '',
        noteTitle: '',
        ocrNotice: ''
      });

    } catch (error) {
      console.error('保存失败:', error);
      wx.showToast({
        title: '保存失败',
        icon: 'none'
      });
    }
  },

  // 复制文本
  copyText() {
    if (!this.data.recognizedText) return;

    wx.setClipboardData({
      data: this.data.recognizedText,
      success: () => {
        wx.showToast({
          title: '已复制到剪贴板',
          icon: 'success'
        });
      }
    });
  },

  // 清空
  clearAll() {
    wx.showModal({
      title: '确认清空',
      content: '确定要清空当前内容吗？',
      success: (res) => {
        if (res.confirm) {
          this.setData({
            imagePath: '',
            recognizedText: '',
            noteTitle: '',
            ocrNotice: ''
          });
        }
      }
    });
  },

  // 格式化日期时间
  formatDateTime(date) {
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `${year}-${month}-${day} ${hours}:${minutes}`;
  }
});
