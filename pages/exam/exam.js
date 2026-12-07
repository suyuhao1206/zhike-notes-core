// pages/exam/exam.js - AI 模拟测验独立页
const api = require('../../api/api.js');

Page({
  data: {
    courseId: '',
    noteId: '',
    courseName: '',

    // 页面阶段：config | waiting | exam | result
    stage: 'config',

    // 配置
    typeOptions: [
      { name: '选择题', selected: true },
      { name: '填空题', selected: false },
      { name: '简答题', selected: false }
    ],
    selectedTypes: ['选择题'],
    countOptions: [5, 10, 15],
    questionCount: 10,
    difficultyOptions: [
      { value: 'easy', name: '基础' },
      { value: 'medium', name: '进阶' },
      { value: 'hard', name: '挑战' }
    ],
    difficulty: 'medium',

    // 等待进度（阶段推进，不做假百分比）
    waitStep: 0,
    waitSteps: [
      '检索高频考点',
      '关联历史错题',
      '注入解题锦囊',
      '命制试卷'
    ],

    // 答题
    exam: null,
    questions: [],
    currentIndex: 0,
    currentQuestion: null,
    answers: {},
    total: 0,

    // 结果
    score: 0,
    correctCount: 0,
    wrongCount: 0,
    resultQuestions: [],
    mistakesSaved: 0,
    isGenerating: false
  },

  onLoad(options) {
    const courseId = options.courseId || '';
    const noteId = options.noteId || '';
    const courseName = decodeURIComponent(options.courseName || '课程测验');

    this.setData({ courseId, noteId, courseName });

    // 防误退提醒（答题进行中生效）
    if (wx.enableAlertBeforeUnload) {
      wx.enableAlertBeforeUnload({
        message: '测验尚未完成，确定要退出吗？'
      });
    }
  },

  onUnload() {
    if (wx.disableAlertBeforeUnload) {
      wx.disableAlertBeforeUnload({});
    }
  },

  // ---------- 配置段 ----------
  // [M3 修复]: toggleType 改用不可变映射，不再原地修改数组内对象
  toggleType(e) {
    const name = e.currentTarget.dataset.type;
    const typeOptions = this.data.typeOptions.map(item =>
      item.name === name ? { ...item, selected: !item.selected } : item
    );
    const selectedTypes = typeOptions.filter(item => item.selected).map(item => item.name);
    if (selectedTypes.length === 0) {
      wx.showToast({ title: '至少选择一种题型', icon: 'none' });
      return;
    }
    this.setData({ typeOptions, selectedTypes });
  },

  setCount(e) {
    const questionCount = parseInt(e.currentTarget.dataset.count, 10);
    this.setData({ questionCount });
  },

  setDifficulty(e) {
    this.setData({ difficulty: e.currentTarget.dataset.difficulty });
  },

  // ---------- 等待段：阶段推进提示 ----------
  async showWaitStep(step) {
    await new Promise(resolve => setTimeout(resolve, 400));
    this.setData({ waitStep: step });
  },

  async generateExam() {
    if (this.data.isGenerating) return;
    if (this.data.selectedTypes.length === 0) {
      wx.showToast({ title: '请选择题型', icon: 'none' });
      return;
    }
    if (!this.data.courseId && !this.data.noteId) {
      wx.showModal({
        title: '提示',
        content: '缺少课程信息，请从课程页或急救包进入本页面',
        showCancel: false
      });
      return;
    }

    this.setData({ isGenerating: true, stage: 'waiting', waitStep: 0 });

    try {
      // 进度阶段 1：检索高频考点
      await this.showWaitStep(1);

      // 组卷资料：优先整门课笔记（courseId），无课则退回单篇笔记
      let content = '';
      let courseName = this.data.courseName;
      if (this.data.courseId) {
        try {
          const notes = await api.getNotes(this.data.courseId);
          content = (notes || []).map(n => n.content || '').filter(Boolean).join('\n\n');
        } catch (error) {
          console.warn('读取课程笔记失败:', error);
        }
      }
      if (!content && this.data.noteId) {
        const note = await api.getNoteById(this.data.noteId);
        if (note) {
          content = note.content || '';
          courseName = note.courseName || courseName;
        }
      }

      // 进度阶段 2：关联历史错题 / 阶段 3：解题锦囊（api.generateExam 内部闭环完成）
      await this.showWaitStep(2);
      await this.showWaitStep(3);

      const result = await api.generateExam(content, {
        types: this.data.selectedTypes,
        count: this.data.questionCount,
        difficulty: this.data.difficulty
      }, {
        // generateExam 第三参 options 支持 courseId/courseName 做云端 RAG 检索
        courseId: this.data.courseId,
        courseName
      });

      // 进度阶段 4：命制试卷
      await this.showWaitStep(4);

      const examData = result.exam || result;
      if (!examData || !Array.isArray(examData.questions) || examData.questions.length === 0) {
        throw new Error('AI 返回的试卷为空，请稍后重试');
      }

      const questions = examData.questions.map(q => ({
        ...q,
        // [H9 修复]: 选择题展示项为 {raw: 字母id, label, text}，data-answer 传字母，
        // 杜绝展示串 "A. xxx" 与标准答案 "A" 直比误判
        optionsDisplay: (q.options || []).map((option, oi) => {
          const id = (q.optionIds && q.optionIds[oi]) || String.fromCharCode(65 + oi);
          return { raw: id, label: id, text: option };
        })
      }));

      // [H9 修复]: 每场分配 attemptId，错题以 attemptId + questionId 幂等收录
      this._attemptId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this._savedMistakeKeys = new Set();

      this.setData({
        isGenerating: false,
        stage: 'exam',
        exam: examData,
        questions,
        total: questions.length,
        currentIndex: 0,
        currentQuestion: questions[0],
        answers: {},
        score: 0,
        correctCount: 0,
        wrongCount: 0,
        resultQuestions: [],
        mistakesSaved: 0
      });
    } catch (error) {
      console.error('生成试卷失败:', error);
      this.setData({ isGenerating: false, stage: 'config' });
      wx.showModal({
        title: '生成失败',
        content: error.message || '请稍后重试',
        showCancel: false
      });
    }
  },

  // ---------- 答题段 ----------
  selectAnswer(e) {
    const answer = e.currentTarget.dataset.answer;
    const currentIndex = this.data.currentIndex;
    const answers = { ...this.data.answers, [currentIndex]: answer };
    this.setData({ answers });
  },

  inputAnswer(e) {
    const currentIndex = this.data.currentIndex;
    const answers = { ...this.data.answers, [currentIndex]: e.detail.value };
    this.setData({ answers });
  },

  prevQuestion() {
    if (this.data.currentIndex > 0) {
      const currentIndex = this.data.currentIndex - 1;
      this.setData({ currentIndex, currentQuestion: this.data.questions[currentIndex] });
    }
  },

  nextQuestion() {
    if (this.data.currentIndex < this.data.total - 1) {
      const currentIndex = this.data.currentIndex + 1;
      this.setData({ currentIndex, currentQuestion: this.data.questions[currentIndex] });
    } else {
      this.submitExam();
    }
  },

  // ---------- 结果段：批改 + 错题收录 ----------
  // [H9 修复]: 确定性批改 —— 选择题比字母 answerKey；填空比归一化文本（支持多答案）；
  // 简答题 self_review 不强行自动判错；总分按总正确率四舍五入（15 题全对 = 100 分）。
  gradeExam(questions, answers) {
    const resultQuestions = questions.map((q, index) => {
      const raw = answers[index] || '';
      if (q.type === '简答题') {
        return { ...q, userAnswer: raw || '未作答', isCorrect: null, verdict: 'self_review' };
      }
      let correct = false;
      if (q.type === '选择题') {
        correct = String(raw).trim().toUpperCase() === String(q.answerKey || q.answer).trim().toUpperCase();
      } else {
        const normalizedAnswer = String(raw).normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
        const accepted = (q.acceptedAnswers && q.acceptedAnswers.length ? q.acceptedAnswers : [q.answer])
          .map(v => String(v === undefined || v === null ? '' : v).normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' '));
        correct = normalizedAnswer !== '' && accepted.some(v => v === normalizedAnswer);
      }
      return { ...q, userAnswer: raw || '未作答', isCorrect: correct, verdict: correct ? 'correct' : 'wrong' };
    });

    const autoGraded = resultQuestions.filter(q => q.verdict !== 'self_review');
    const correctCount = autoGraded.filter(q => q.verdict === 'correct').length;
    const wrongItems = autoGraded.filter(q => q.verdict === 'wrong');
    const score = autoGraded.length ? Math.round(100 * correctCount / autoGraded.length) : 0;
    return { score, correctCount, wrongItems, resultQuestions };
  },

  async submitExam() {
    // [H9 修复防御]: 交卷幂等锁 —— 连点/弱网重试不会重复收录错题
    if (this._submitting) return;
    this._submitting = true;
    try {
      const { score, correctCount, wrongItems, resultQuestions } =
        this.gradeExam(this.data.questions, this.data.answers);

      this.setData({
        stage: 'result',
        score,
        correctCount,
        wrongCount: wrongItems.length,
        resultQuestions
      });

      // 答错的题自动收录错题本（attemptId + questionId 幂等，AI 归因失败时自带本地兜底）
      if (wrongItems.length > 0) {
        const baseMistake = {
          courseId: this.data.courseId,
          courseName: this.data.courseName || '未知课程',
          noteId: this.data.noteId,
          attemptId: this._attemptId || ''
        };
        let savedCount = 0;
        for (const wrong of wrongItems) {
          const dedupeKey = `${this._attemptId}/${wrong.id || wrong.index}`;
          if (this._savedMistakeKeys && this._savedMistakeKeys.has(dedupeKey)) continue;
          try {
            const mistake = { ...baseMistake, ...wrong };
            const analysis = await api.analyzeMistake(mistake, '');
            await api.saveMistake({ ...mistake, ...analysis });
            this._savedMistakeKeys.add(dedupeKey);
            savedCount += 1;
          } catch (error) {
            console.error('错题收录失败:', error);
            // 兜底：直接带 errorReason 落库，保证错题不丢
            try {
              await api.saveMistake({
                ...baseMistake,
                ...wrong,
                errorReason: '保存时 AI 分析失败，可回看笔记自查'
              });
              this._savedMistakeKeys.add(dedupeKey);
              savedCount += 1;
            } catch (e2) {
              console.error('错题兜底保存失败:', e2);
            }
          }
        }
        if (savedCount > 0) {
          this.setData({ mistakesSaved: (this.data.mistakesSaved || 0) + savedCount });
          wx.showToast({ title: `已收录 ${savedCount} 道错题`, icon: 'none' });
        }
      }
    } finally {
      this._submitting = false;
    }
  },

  retryExam() {
    // [H9 修复]: 重练生成新 attemptId，旧场次异步回调只回写原场不碰新界面
    this._attemptId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._savedMistakeKeys = new Set();
    this.setData({
      stage: 'config',
      waitStep: 0,
      exam: null,
      questions: [],
      currentIndex: 0,
      currentQuestion: null,
      answers: {},
      resultQuestions: [],
      score: 0,
      correctCount: 0,
      wrongCount: 0,
      mistakesSaved: 0
    });
  },

  goBack() {
    wx.navigateBack();
  }
});
