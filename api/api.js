/**
 * API 模块 - 封装所有 API 调用
 */

const DB = require('../utils/db.js');
const { hmacSha1Base64 } = require('../utils/crypto.js');
const officialKB = require('../knowledge/officialKnowledge.js');
const gatewayClient = require('../services/gatewayClient.js');
const { getKnowledgeHub } = require('../services/knowledgeHub.js');
const { getMemoryService } = require('../services/memoryService.js');
const { buildSubjectPrompt } = require('../config/subjectSkills.js');

const XFYUN_BASE_URL = 'https://office-api-ist-dx.iflyaisol.com';

function getAIConfig() {
  const app = getApp();
  return app.globalData.aiConfig || {
    provider: 'xiaomi',
    providers: {
      xiaomi: {
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
        apiKey: '',
        model: 'mimo-v2.5-pro'
      },
      coze: { baseUrl: 'https://api.coze.cn/v1', apiKey: '', bots: {} }
    }
  };
}

function getActiveProvider() {
  const aiConfig = getAIConfig();
  return aiConfig.provider || 'xiaomi';
}

function getProviderConfig(provider) {
  const aiConfig = getAIConfig();
  return (aiConfig.providers && aiConfig.providers[provider]) || {};
}

function normalizeBaseUrl(baseUrl = '') {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

// 兼容旧代码：返回 coze 配置结构
function getCozeConfig() {
  const coze = getProviderConfig('coze');
  return {
    baseUrl: coze.baseUrl || 'https://api.coze.cn/v1',
    token: coze.apiKey || '',
    bots: coze.bots || {}
  };
}

function getXfyunConfig() {
  const xfyun = getProviderConfig('xfyun');
  return {
    appId: xfyun.appId || '',
    apiKey: xfyun.apiKey || '',
    apiSecret: xfyun.apiSecret || '',
    baseUrl: xfyun.baseUrl || XFYUN_BASE_URL
  };
}

function maskSecret(value, left = 4, right = 4) {
  const text = String(value || '');
  if (!text) return '(empty)';
  if (text.length <= left + right) return `${text.slice(0, 1)}***${text.slice(-1)}`;
  return `${text.slice(0, left)}***${text.slice(-right)}`;
}

/**
 * 解析 Coze API 响应
 * @param {object} response Coze API 响应数据
 * @returns {object} 解析后的数据
 */
function parseCozeResponse(response) {
  if (!response || typeof response !== 'object') {
    return { text: String(response) };
  }

  // 处理 chat.completions 响应格式
  if (response.choices && response.choices[0]) {
    const choice = response.choices[0];
    const contentValue = choice.message?.content || choice.message?.reasoning_content || choice.text || '';
    const content = Array.isArray(contentValue)
      ? contentValue.map(item => item.text || item.content || '').filter(Boolean).join('\n')
      : contentValue;

    // 尝试解析 JSON
    try {
      const jsonMatch = content.match(/```json\s*([\s\S]*?)```/) ||
                       content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const jsonStr = jsonMatch[1] || jsonMatch[0];
        return JSON.parse(jsonStr.trim());
      }
    } catch (e) {
      // 不是 JSON 格式，返回原文本
    }

    return { text: content, answer: content };
  }

  // 处理文本响应
  if (typeof response === 'string') {
    try {
      return JSON.parse(response);
    } catch (e) {
      return { text: response, answer: response };
    }
  }

  return response;
}

function normalizeCompatibleModel(provider, model) {
  const value = String(model || '').trim();
  if (provider === 'xiaomi') {
    return (value || 'mimo-v2.5-pro').toLowerCase();
  }
  return value;
}

function getResponseErrorMessage(data) {
  if (!data) return '';
  if (typeof data === 'string') return data;
  if (typeof data.error === 'string') return data.error;
  return data.msg || data.message || (data.error && data.error.message) || '';
}

function getChatRequestShape(data = {}) {
  return {
    model: data.model,
    stream: data.stream,
    temperature: data.temperature,
    hasMaxTokens: Object.prototype.hasOwnProperty.call(data, 'max_tokens'),
    hasMaxCompletionTokens: Object.prototype.hasOwnProperty.call(data, 'max_completion_tokens'),
    messageCount: Array.isArray(data.messages) ? data.messages.length : 0
  };
}

function parseJsonFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text
    .replace(/```json/gi, '```')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch (e2) {}
    }
  }

  return null;
}

function normalizeQuestionType(type) {
  const raw = String(type || '').toLowerCase();
  if (raw.includes('choice') || raw.includes('select') || raw.includes('选择')) return '选择题';
  if (raw.includes('blank') || raw.includes('fill') || raw.includes('填空')) return '填空题';
  if (raw.includes('short') || raw.includes('简答')) return '简答题';
  return type || '选择题';
}

function cleanLooseField(value) {
  return String(value || '')
    .replace(/^[\s"'“”]+|[\s"'“”,，]+$/g, '')
    .replace(/鈫\?/g, '\n')
    .trim();
}

function parseLooseExamText(text) {
  if (!text || typeof text !== 'string') return null;

  const titleMatch = text.match(/"title"\s*:\s*"([\s\S]*?)"\s*,\s*"questions"/);
  const title = titleMatch ? cleanLooseField(titleMatch[1]) : 'AI复习卷';
  const questions = [];
  const blocks = text.split(/\{\s*"type"\s*:/).slice(1);

  blocks.forEach((part, index) => {
    const block = `"type":${part}`;
    const typeMatch = block.match(/"type"\s*:\s*"([\s\S]*?)"\s*,\s*"content"/);
    const contentMatch = block.match(/"content"\s*:\s*"([\s\S]*?)"\s*,\s*"(?:options|answer)"/);
    const optionsMatch = block.match(/"options"\s*:\s*\[([\s\S]*?)\]\s*,\s*"answer"/);
    const answerMatch = block.match(/"answer"\s*:\s*"([\s\S]*?)"\s*,\s*"explanation"/);
    const explanationMatch = block.match(/"explanation"\s*:\s*"([\s\S]*?)(?:"\s*\}|\}\s*,|\}\s*\])/);

    if (!typeMatch || !contentMatch) return;

    const options = optionsMatch
      ? optionsMatch[1]
        .split(/",\s*"/)
        .map(item => cleanLooseField(item.replace(/^\[/, '').replace(/\]$/, '')))
        .filter(Boolean)
      : [];

    questions.push({
      id: `q_${Date.now()}_${index}`,
      type: normalizeQuestionType(cleanLooseField(typeMatch[1])),
      content: cleanLooseField(contentMatch[1]),
      options,
      answer: cleanLooseField(answerMatch ? answerMatch[1] : ''),
      explanation: cleanLooseField(explanationMatch ? explanationMatch[1] : '')
    });
  });

  return questions.length > 0 ? { title, questions } : null;
}

/**
 * [H9 修复]: 选项/答案确定性规范化 —— 选项字母与文本拆分为唯一映射，
 * 非法模型输出拦截在入卷前（重试生成），避免"展示串 vs 答案字母"误判污染错题本。
 */
function normalizeText9(value, caseSensitive = false) {
  const normalized = String(value === undefined || value === null ? '' : value).normalize('NFC').trim().replace(/\s+/g, ' ');
  return caseSensitive ? normalized : normalized.toLowerCase();
}

function normalizeChoice(question) {
  const rawOptions = Array.isArray(question.options) ? question.options : [];
  if (rawOptions.length < 2 || rawOptions.length > 4) {
    throw new Error('INVALID_CHOICE_OPTIONS');
  }
  const options = rawOptions.map((option, index) => {
    if (typeof option !== 'string') throw new Error('INVALID_CHOICE_OPTION');
    const id = String.fromCharCode(65 + index);
    const text = option.trim().replace(/^[A-D][.、)）．]\s*/i, '').trim();
    if (!text) throw new Error('EMPTY_CHOICE_OPTION');
    return { id, text };
  });
  const rawAnswer = String(question.answer !== undefined ? question.answer : question.correctAnswer || '').trim();
  const labeled = rawAnswer.match(/^([A-D])(?:$|[.、)）．]\s*)/i);
  const matches = labeled
    ? options.filter(option => option.id === labeled[1].toUpperCase())
    : options.filter(option => normalizeText9(option.text, true) === normalizeText9(rawAnswer, true));
  if (matches.length !== 1) throw new Error('UNRESOLVED_CHOICE_KEY');
  if (new Set(options.map(o => normalizeText9(o.text, true))).size !== options.length) {
    throw new Error('DUPLICATE_CHOICE_OPTION');
  }
  return { options, answerKey: matches[0].id };
}

function normalizeExamData(result) {
  if (!result) return null;

  let exam = result.exam || result;
  if (!exam.questions) {
    const rawText = result.text || result.answer || result.content;
    const parsed = parseJsonFromText(rawText) || parseLooseExamText(rawText);
    exam = parsed ? (parsed.exam || parsed) : exam;
  }

  if (!exam || !Array.isArray(exam.questions) || exam.questions.length === 0) {
    return null;
  }

  const questions = exam.questions.map((question, index) => {
    const type = normalizeQuestionType(question.type || question.questionType);

    // [H9 修复]: 选择题统一走 normalizeChoice 确定性规范化
    if (type === '选择题') {
      const { options, answerKey } = normalizeChoice(question);
      return {
        id: question.id || `q_${Date.now()}_${index}`,
        type,
        content: question.content || question.question || question.title || '',
        options: options.map(o => o.text),           // 纯文本，WXML 渲染时拼字母
        optionIds: options.map(o => o.id),           // 字母 id
        answer: answerKey,                           // 答案统一为字母
        answerKey,
        explanation: question.explanation || question.analysis || question.reason || ''
      };
    }

    const rawOptions = Array.isArray(question.options) ? question.options : [];
    const options = rawOptions.map((option, optionIndex) => {
      const text = String(option || '').trim();
      if (/^[A-D][.、]/.test(text)) return text;
      return `${String.fromCharCode(65 + optionIndex)}. ${text}`;
    });

    return {
      id: question.id || `q_${Date.now()}_${index}`,
      type,
      content: question.content || question.question || question.title || '',
      options,
      answer: question.answer || question.correctAnswer || '',
      explanation: question.explanation || question.analysis || question.reason || ''
    };
  }).filter(question => question.content && (question.type !== '选择题' || question.options.length > 0));

  if (questions.length === 0) return null;

  return {
    title: exam.title || 'AI复习卷',
    questions
  };
}

function stringifyContent(value) {
  if (Array.isArray(value)) {
    return value.map(item => stringifyContent(item)).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    if (value.name || value.content) {
      return [value.name, value.content].filter(Boolean).join('：');
    }
    return Object.keys(value)
      .map(key => `${key}：${stringifyContent(value[key])}`)
      .filter(Boolean)
      .join('\n');
  }
  return String(value || '').trim();
}

function normalizeEmergencyData(result) {
  if (!result) return null;

  let data = result;
  if (typeof result === 'string') {
    data = parseJsonFromText(result) || { text: result };
  } else if (!result.sections) {
    const rawText = result.text || result.answer || result.content;
    const parsed = parseJsonFromText(rawText);
    if (parsed) data = parsed;
  }

  if (data.sections && Array.isArray(data.sections)) {
    return {
      title: data.title || '急救模式',
      sections: data.sections
        .map(section => ({
          title: section.title || section.name || '重点',
          content: stringifyContent(section.content || section.text || section.items)
        }))
        .filter(section => section.content)
    };
  }

  const sections = [];
  const pushSection = (title, content) => {
    const normalized = stringifyContent(content);
    if (normalized) sections.push({ title, content: normalized });
  };

  pushSection('核心概述', data.summary || data.overview || data.text || data.answer || data.content);
  pushSection('关键知识点', data.keyPoints || data.points || data.highlights);
  pushSection('公式/规则', data.formulas || data.rules);
  pushSection('例题/思路', data.examples || data.methods || data.steps);
  pushSection('考前速记', data.tips || data.suggestions || data.memoryTips);

  if (sections.length === 0) {
    const rawText = stringifyContent(result.text || result.answer || result.content || result);
    if (rawText) {
      sections.push({
        title: '核心内容',
        content: rawText
      });
    }
  }

  return {
    title: data.title || '急救模式 - 核心要点',
    sections
  };
}

function normalizeFlashcardList(result) {
  if (!result) return [];

  if (Array.isArray(result)) return result;

  if (Array.isArray(result.flashcards)) return result.flashcards;
  if (Array.isArray(result.cards)) return result.cards;

  const text = result.text || result.answer || result.content;
  const parsed = parseJsonFromText(text);
  if (parsed) {
    if (Array.isArray(parsed.flashcards)) return parsed.flashcards;
    if (Array.isArray(parsed.cards)) return parsed.cards;
    if (Array.isArray(parsed)) return parsed;
  }

  return [];
}

function getLLMText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  return result.text || result.answer || result.content || '';
}

function parseStructuredResult(result) {
  if (!result) return null;
  if (typeof result === 'object' && !result.text && !result.answer && !result.content) {
    return result;
  }
  const text = getLLMText(result);
  return parseJsonFromText(text);
}

function normalizeMindMapChildren(children) {
  if (!Array.isArray(children)) return [];
  return children
    .map(item => {
      if (typeof item === 'string') {
        return { name: item, children: [] };
      }
      return {
        name: item.name || item.title || item.text || item.label || '知识点',
        children: normalizeMindMapChildren(item.children || item.items || item.points || [])
      };
    })
    .filter(item => item.name);
}

function sanitizeMermaidText(text) {
  return String(text || '')
    .replace(/[()\[\]{}"<>:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36) || '知识点';
}

function buildMermaidMindMap(mindMap) {
  const title = sanitizeMermaidText((mindMap && mindMap.title) || '课程笔记');
  const lines = ['mindmap', `  root((${title}))`];
  const appendNode = (node, depth) => {
    const indent = '  '.repeat(depth);
    lines.push(`${indent}${sanitizeMermaidText(node.name)}`);
    (node.children || []).slice(0, 6).forEach(child => appendNode(child, depth + 1));
  };
  ((mindMap && mindMap.children) || []).slice(0, 8).forEach(child => appendNode(child, 2));
  return lines.join('\n');
}

function buildFallbackMindMap(content, fallbackTitle = '课程笔记') {
  const lines = String(content || '')
    .split(/[\n。！？!?；;]+/)
    .map(line => line.replace(/^[-*\d.、\s]+/, '').trim())
    .filter(line => line.length > 6)
    .slice(0, 12);

  const children = lines.length > 0
    ? lines.map(line => ({ name: line.slice(0, 32), children: [] }))
    : [
      { name: '核心概念', children: [] },
      { name: '重要公式', children: [] },
      { name: '高频考点', children: [] }
    ];

  const mindMap = { title: fallbackTitle, children };
  return {
    summary: lines.slice(0, 3).join('；') || '已根据笔记内容生成知识结构。',
    tags: children.slice(0, 5).map(item => item.name),
    mindMap,
    mermaid: buildMermaidMindMap(mindMap)
  };
}

function normalizeMindMapResult(result, content, fallbackTitle = '课程笔记') {
  const parsed = parseStructuredResult(result) || result || {};
  const fallback = buildFallbackMindMap(content, fallbackTitle);
  const rawMindMap = parsed.mindMap || parsed.mindmap || parsed.structure || parsed;
  const children = normalizeMindMapChildren(rawMindMap.children || rawMindMap.nodes || rawMindMap.items || []);
  const mindMap = {
    title: rawMindMap.title || rawMindMap.name || fallbackTitle,
    children: children.length > 0 ? children : fallback.mindMap.children
  };

  return {
    summary: parsed.summary || parsed.overview || fallback.summary,
    tags: Array.isArray(parsed.tags) && parsed.tags.length > 0 ? parsed.tags : fallback.tags,
    mindMap,
    mermaid: parsed.mermaid || parsed.mermaidMindMap || buildMermaidMindMap(mindMap)
  };
}

function tokenizeForSearch(text) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .match(/[a-z0-9]+|[\u4e00-\u9fa5]{2,}/g) || [];
  const tokens = [];
  rawTokens.forEach(token => {
    tokens.push(token);
    if (/^[\u4e00-\u9fa5]+$/.test(token) && token.length > 2) {
      for (let i = 0; i < token.length - 1; i++) {
        tokens.push(token.slice(i, i + 2));
      }
    }
  });
  return Array.from(new Set(tokens.filter(token => token.length > 1)));
}

function chunkDocument(doc) {
  const content = String(doc.content || '').trim();
  if (!content) return [];
  const parts = content
    .replace(/[。！？!?；;]/g, '$&\n')
    .split(/\n+/)
    .map(part => part.trim())
    .filter(Boolean);

  const chunks = [];
  let buffer = '';
  parts.forEach(part => {
    if ((buffer + part).length > 420 && buffer) {
      chunks.push(buffer);
      buffer = part;
    } else {
      buffer = buffer ? `${buffer}\n${part}` : part;
    }
  });
  if (buffer) chunks.push(buffer);

  return chunks.map((chunk, index) => ({
    id: `${doc.id || doc.title || 'doc'}_${index}`,
    title: doc.title || '课程资料',
    sourceType: doc.sourceType || 'note',
    content: chunk
  }));
}

function scoreChunk(queryTokens, chunk) {
  const text = String(chunk.content || '').toLowerCase();
  let score = 0;
  queryTokens.forEach(token => {
    if (text.includes(token)) score += token.length > 2 ? 3 : 1;
  });
  if (chunk.sourceType === 'currentNote') score += 1;
  return score;
}

async function collectCourseKnowledge(options = {}) {
  const { noteId, courseId, noteContext = '' } = options;
  const docs = [];
  let targetCourseId = courseId || '';
  let courseName = options.courseName || '';

  if (noteId) {
    const note = await getNoteById(noteId);
    if (note) {
      targetCourseId = targetCourseId || note.courseId || '';
      courseName = courseName || note.courseName || '';
      docs.push({
        id: note._id || note.id || noteId,
        title: note.title || '当前笔记',
        content: note.content || '',
        sourceType: 'currentNote'
      });
    }
  }

  if (targetCourseId) {
    const notes = await getNotes(targetCourseId);
    (notes || []).forEach(note => {
      const id = note._id || note.id || '';
      if (noteId && String(id) === String(noteId)) return;
      docs.push({
        id,
        title: note.title || '课程笔记',
        content: note.content || '',
        sourceType: 'note'
      });
      if (!courseName && note.courseName) courseName = note.courseName;
    });
  }

  if (!targetCourseId && !noteId) {
    const notes = await getNotes();
    (notes || []).slice(0, 80).forEach(note => {
      docs.push({
        id: note._id || note.id || '',
        title: note.title || '课程笔记',
        content: note.content || '',
        sourceType: 'note'
      });
      if (!courseName && note.courseName) courseName = note.courseName;
    });
  }

  if (!targetCourseId && noteContext) {
    docs.push({
      id: 'provided_context',
      title: '当前上下文',
      content: noteContext,
      sourceType: 'currentNote'
    });
  }

  if (courseName && officialKB && officialKB.getByCourse) {
    const officialItems = officialKB.getByCourse(courseName) || [];
    officialItems.forEach((item, index) => {
      docs.push({
        id: `official_${index}`,
        title: item.title || `${courseName}资料`,
        content: item.content || '',
        sourceType: 'official'
      });
    });
  }

  return { docs, courseName, courseId: targetCourseId };
}

async function retrieveCourseSnippets(question, options = {}) {
  // P0 重构：优先走云端 kb_chunks 双源混合检索（关键词 ∥ 向量 → RRF）
  // - 未命中/低于硬阈值 → 代码层直接拒答，不再"强行塞前 5 条无关片段"
  // - kb_chunks 尚未迁移时降级为本地关键词打分，但同样不强制填充
  const courseId = options.courseId || '';
  try {
    const hubResult = await getKnowledgeHub().retrieve(question, {
      courseId,
      topK: options.topK || 5
    });
    if (hubResult.hit) {
      return {
        courseName: options.courseName || '',
        courseId,
        snippets: hubResult.snippets,
        hasKnowledge: true,
        retrievalMode: 'hybrid'
      };
    }
    if (hubResult.fusedScores && hubResult.fusedScores.length) {
      // 知识库非空但低于硬阈值 → 确定性拒答
      return {
        courseName: options.courseName || '',
        courseId,
        snippets: [],
        hasKnowledge: false,
        refused: true,
        refusalReason: hubResult.refusalReason,
        retrievalMode: 'hybrid'
      };
    }
  } catch (error) {
    console.warn('[api] 混合检索失败，降级本地关键词检索:', error.message);
  }

  // 降级路径：本地关键词打分（仅保留真实命中，不再强制填充）
  const { docs, courseName, courseId: resolvedCourseId } = await collectCourseKnowledge(options);
  const queryTokens = tokenizeForSearch(question);
  const chunks = [];
  docs.forEach(doc => chunks.push(...chunkDocument(doc)));

  const scored = chunks
    .map(chunk => ({ ...chunk, score: scoreChunk(queryTokens, chunk) }))
    .filter(chunk => chunk.score > 0)
    .sort((a, b) => b.score - a.score);

  const selected = scored.slice(0, options.topK || 5).map((chunk, index) => ({
    index: index + 1,
    title: chunk.title,
    sourceType: chunk.sourceType,
    content: chunk.content.slice(0, 520),
    score: chunk.score || 0
  }));

  return {
    courseName,
    courseId: resolvedCourseId,
    snippets: selected,
    hasKnowledge: selected.length > 0,
    retrievalMode: 'keyword'
  };
}

function getNextReviewAt(stage = 0, status = 'new') {
  const intervals = status === 'difficult'
    ? [1, 2, 4, 7, 15, 30]
    : status === 'uncertain'
      ? [1, 2, 4, 7, 15, 30]
      : [1, 3, 7, 15, 30, 60];
  const safeStage = Math.max(0, Math.min(stage, intervals.length - 1));
  const next = new Date();
  next.setDate(next.getDate() + intervals[safeStage]);
  return {
    reviewStage: Math.min(safeStage + 1, intervals.length - 1),
    intervalDays: intervals[safeStage],
    nextReviewAt: next.toISOString()
  };
}

function formatDateText(dateString) {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

function normalizeMistakeAnalysis(result, fallback) {
  const parsed = parseStructuredResult(result) || {};
  const similarQuestions = Array.isArray(parsed.similarQuestions)
    ? parsed.similarQuestions
    : Array.isArray(parsed.similar)
      ? parsed.similar
      : fallback.similarQuestions;

  return {
    errorReason: parsed.errorReason || parsed.reason || fallback.errorReason,
    fixStrategy: parsed.fixStrategy || parsed.strategy || fallback.fixStrategy,
    similarQuestions: similarQuestions.slice(0, 3).map((item, index) => {
      if (typeof item === 'string') {
        return { question: item, answer: '', explanation: '' };
      }
      return {
        question: item.question || item.content || `同类题 ${index + 1}`,
        answer: item.answer || item.correctAnswer || '',
        explanation: item.explanation || item.analysis || ''
      };
    }),
    reviewHint: parsed.reviewHint || fallback.reviewHint
  };
}

function makeFallbackMistakeAnalysis(mistake = {}) {
  const correctAnswer = mistake.correctAnswer || mistake.answer || '';
  return {
    errorReason: '可能是概念边界、题干关键词或公式条件没有对齐。',
    fixStrategy: '先回看对应笔记，再把题干条件、解题步骤和正确答案逐项对照。',
    similarQuestions: [
      {
        question: `请围绕「${String(mistake.question || '').slice(0, 24)}」重新解释关键概念。`,
        answer: correctAnswer,
        explanation: '同类题用于检查是否真正理解原题所考知识点。'
      }
    ],
    reviewHint: '建议在明天进行第一次复习。'
  };
}

function sameId(a, b) {
  return String(a || '') === String(b || '');
}

/**
 * Bot 人设 → 网关通道映射（Coze 已退役）
 * 原 Coze 各 Bot 的角色描述转接为中转站模型的系统提示词：
 *   noteSummary  → 快通道（摘要/结构化 JSON）
 *   qaAssistant  → 快通道（答疑）
 *   examGenerator→ 慢通道（组卷，强推理）
 *   flashcardGen → 快通道（背诵卡片 JSON）
 *   ocrVision    → 已由 gateway vision 通道替代（recognizeImageText）
 */
const BOT_PERSONAS = {
  noteSummary: {
    channel: 'fast',
    systemPrompt: '你是课程笔记结构化专家。总结、提取知识点并生成思维导图结构时只输出可解析 JSON，不要 Markdown 代码块。'
  },
  qaAssistant: {
    channel: 'fast',
    systemPrompt: '你是学习答疑助手。回答简洁准确、结构清晰，不输出任何链接与外部资源推荐，遇到不确定的内容诚实说明。'
  },
  examGenerator: {
    channel: 'fast',
    systemPrompt: '你是专业组卷老师，依据给定资料出题，题目准确无歧义、答案明确有依据。只输出可解析 JSON，不要 Markdown 代码块。'
  },
  flashcardGen: {
    channel: 'fast',
    systemPrompt: '你是背诵卡片生成专家，基于笔记生成问答式卡片，问题聚焦核心概念，答案简明扼要。只输出可解析 JSON。'
  },
  ocrVision: {
    channel: 'fast',
    systemPrompt: '你是 OCR 识别专家，按原排版输出图片中的文字与公式。'
  }
}

/**
 * 统一 Bot 调用入口（原 Coze Bot → 网关快/慢通道）
 * 保持原返回结构 { text, answer }，所有调用方无需改动。
 */
function callCozeBot(botType, query, options = {}) {
  const persona = BOT_PERSONAS[botType] || { channel: 'fast', systemPrompt: '你是学习助手，请输出清晰、结构化内容。' };
  const channel = options.channel || persona.channel;

  return gatewayClient.callGateway('chat', {
    channel,
    messages: [
      { role: 'system', content: options.systemPrompt || persona.systemPrompt },
      { role: 'user', content: query }
    ],
    temperature: options.temperature,
    maxTokens: options.maxTokens
  }, { timeoutMs: channel === 'slow' ? 90000 : 60000 }).then(result => ({
    text: result.content || '',
    answer: result.content || ''
  }));
}

function callCozeBotWithImage(botType, query, fileId, options = {}) {
  // Coze 文件直传已退役：图片识别统一走 recognizeImageText（网关 vision 通道）。
  // 保留函数签名以兼容旧调用，明确报错引导迁移。
  return Promise.reject(new Error('图片识别已迁移至网关 vision 通道，请使用 recognizeImageText(filePath)'));
}

function callCozeBotInternal(botType, query, options = {}) {
  const config = getProviderConfig('coze');
  const botId = (config.bots || {})[botType];

  console.log('Coze 配置:', {
    hasApiKey: !!config.apiKey,
    botType: botType,
    botId: botId
  });

  if (!config.apiKey) {
    return Promise.reject(new Error('Coze API Token 未配置'));
  }

  if (!botId) {
    return Promise.reject(new Error(`Bot ${botType} ID 未配置`));
  }

  return new Promise((resolve, reject) => {
    console.log("🚀 【V3接口】开始请求，问题:", query);
    
    wx.request({
      url: 'https://api.coze.cn/v3/chat',
      method: 'POST',
      header: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json'
      },
      data: {
        bot_id: botId,
        user_id: options.userId || 'wx_miniprogram_user',
        additional_messages: [
          {
            role: 'user',
            content: query,
            content_type: options.contentType || 'text'
          }
        ],
        stream: false,
        auto_save_history: true
      },
      timeout: 60000,
      success: (res) => {
        console.log("📦 【V3接口】完整响应:", JSON.stringify(res.data, null, 2));
        
        if (res.statusCode === 200 && res.data.code === 0) {
          const data = res.data.data;
          
          if (data.status === 'completed' && data.messages) {
            const aiMsg = data.messages.find(m => m.role === 'assistant');
            if (aiMsg?.content) {
              console.log("✅ 【V3接口】直接拿到回答:", aiMsg.content);
              return resolve({ text: aiMsg.content, answer: aiMsg.content });
            }
          }
          
          if (data.status === 'in_progress') {
            console.log("⏳ 【V3接口】AI生成中，启动查询...");
            return pollV3Result(config.apiKey, data.id, data.conversation_id, resolve, reject);
          }
          
          let aiAnswer = '';
          if (data.messages && Array.isArray(data.messages)) {
            for (const msg of data.messages) {
              if (
                msg.role === 'assistant' || 
                msg.type === 'answer' ||
                msg.role === 'bot' ||
                msg.type === 'bot_message'
              ) {
                aiAnswer = msg.content || msg.text || '';
                if (aiAnswer) {
                  console.log('找到 AI 回答:', aiAnswer);
                  break;
                }
              }
            }
          } else if (data.answer) {
            aiAnswer = data.answer;
          } else if (data.content) {
            aiAnswer = data.content;
          }
          
          if (aiAnswer) {
            resolve({ text: aiAnswer, answer: aiAnswer });
          } else {
            console.error('提取失败，data 结构为:', data);
            reject(new Error('AI 回答结构异常，请查看控制台日志'));
          }
        } else {
          reject(new Error(res.data?.msg || `接口返回错误，状态码：${res.statusCode}`));
        }
      },
      fail: (err) => {
        console.error('Coze API 请求失败:', err);
        reject(new Error(`网络请求失败：${err.errMsg}`));
      }
    });
  });
}

function pollV3Result(apiKey, chatId, conversationId, resolve, reject, retryCount = 0) {
  if (retryCount > 60) {
    return reject(new Error("AI响应超时，请稍后重试"));
  }

  setTimeout(() => {
    wx.request({
      url: `https://api.coze.cn/v3/chat/retrieve?chat_id=${chatId}&conversation_id=${conversationId}`,
      method: 'GET',
      timeout: 30000,
      header: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      success: (res) => {
        console.log(`🔍 【V3查询】第${retryCount + 1}次:`, JSON.stringify(res.data, null, 2));
        
        if (res.statusCode === 200 && res.data.code === 0) {
          const data = res.data.data;
          
          if (data.status === 'completed') {
            fetchV3Messages(apiKey, chatId, conversationId, resolve, reject);
          } else if (data.status === 'in_progress') {
            return pollV3Result(apiKey, chatId, conversationId, resolve, reject, retryCount + 1);
          } else {
            return reject(new Error(`查询失败，状态：${data.status}`));
          }
        } else {
          reject(new Error(res.data?.msg || "查询请求失败"));
        }
      },
      fail: (err) => reject(err)
    });
  }, 1500);
}

function fetchV3Messages(apiKey, chatId, conversationId, resolve, reject) {
  wx.request({
    url: `https://api.coze.cn/v3/chat/message/list?chat_id=${chatId}&conversation_id=${conversationId}`,
    method: 'GET',
    header: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    success: (res) => {
      console.log("📋 【V3消息列表】:", JSON.stringify(res.data, null, 2));
      
      if (res.statusCode === 200 && res.data.code === 0) {
        const messages = res.data.data;
        
        if (messages && Array.isArray(messages)) {
          for (const msg of messages) {
            if (msg.role === 'assistant' || msg.type === 'answer') {
              const content = msg.content || msg.text || '';
              if (content) {
                console.log("✅ 【V3消息】拿到回答:", content);
                return resolve({ text: content, answer: content });
              }
            }
          }
        }
        
        reject(new Error("未找到回答内容"));
      } else {
        reject(new Error(res.data?.msg || "获取消息失败"));
      }
    },
    fail: (err) => reject(err)
  });
}

function callCompatibleLLM(query, options = {}) {
  // 门面化：统一走云端网关快/慢通道（密钥托管 + 主备容灾）
  const channel = options.channel === 'slow' ? 'slow' : 'fast';
  const messages = [
    { role: 'system', content: options.systemPrompt || '你是学习助手，请输出清晰、结构化内容。' },
    { role: 'user', content: query }
  ];
  return gatewayClient.callGateway('chat', {
    channel,
    messages,
    temperature: options.temperature || 0.3,
    maxTokens: options.maxCompletionTokens || options.maxTokens || options.max_tokens || 2000
  }, { timeoutMs: channel === 'slow' ? 90000 : 60000 }).then(result => ({
    text: result.content || '',
    answer: result.content || ''
  })).catch(error => {
    // 网关不可达时明确报错，不再回退端侧直连（端侧已无密钥）
    console.error('网关模型调用失败:', error.message);
    throw error;
  });
}

function getImageMimeType(filePath = '') {
  const cleanPath = String(filePath || '').split('?')[0].toLowerCase();
  if (cleanPath.endsWith('.png')) return 'image/png';
  if (cleanPath.endsWith('.webp')) return 'image/webp';
  if (cleanPath.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

function getXiaomiVisionModelCandidates(config = {}, provider = 'xiaomi') {
  const candidates = [
    config.visionModel,
    config.model,
    'mimo-v2.5',
    'mimo-v2-omni'
  ];
  const seen = new Set();
  return candidates
    .filter(Boolean)
    .map(model => normalizeCompatibleModel(provider, model))
    .filter(model => {
      if (!model || seen.has(model)) return false;
      seen.add(model);
      return true;
    });
}

function compressImageForVision(filePath) {
  return new Promise(resolve => {
    if (!wx.compressImage) {
      resolve(filePath);
      return;
    }

    wx.compressImage({
      src: filePath,
      quality: 40,
      compressedWidth: 1080,
      success: res => resolve(res.tempFilePath || filePath),
      fail: err => {
        console.warn('图片压缩失败，使用原图识别:', err);
        resolve(filePath);
      }
    });
  });
}

function readLocalFileAsBase64(filePath) {
  return new Promise((resolve, reject) => {
    if (!wx.getFileSystemManager) {
      reject(new Error('当前基础库不支持读取本地图片文件'));
      return;
    }

    wx.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: res => resolve(String(res.data || '')),
      fail: err => reject(new Error(err.errMsg || '读取图片文件失败'))
    });
  });
}

function callXiaomiVisionOCR(filePath, options = {}) {
  const provider = options.provider || 'bai';
  const config = getProviderConfig(provider);
  const baseUrl = normalizeBaseUrl(config.baseUrl);

  if (!baseUrl || !config.apiKey) {
    return Promise.reject(new Error('小米 MiMo 配置不完整，请先在设置页填写 API Key'));
  }

  const prompt = options.prompt || '请识别这张课堂图片中的文字、公式和题目，并整理成适合作为笔记保存的结构化内容。只输出识别结果、知识点、公式、题目解析和学习建议，不要输出链接。';
  const tokenLimit = options.maxCompletionTokens || options.maxTokens || 2200;
  const modelCandidates = getXiaomiVisionModelCandidates(config, provider);

  if (modelCandidates.length === 0) {
    return Promise.reject(new Error('小米 MiMo 视觉模型未配置'));
  }

  return compressImageForVision(filePath)
    .then(compressedPath => readLocalFileAsBase64(compressedPath).then(base64 => ({
      compressedPath,
      base64
    })))
    .then(({ compressedPath, base64 }) => {
      if (!base64) {
        throw new Error('图片内容为空，无法识别');
      }

      const imageUrl = `data:${getImageMimeType(compressedPath)};base64,${base64}`;
      const createData = (model, useMaxTokens = false) => ({
        model,
        temperature: options.temperature || 0.1,
        stream: false,
        messages: [
          {
            role: 'system',
            content: '你是课堂图片 OCR 与学习笔记整理助手，优先忠实识别图片文字、公式、题目和板书结构。'
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'image_url',
                image_url: { url: imageUrl }
              }
            ]
          }
        ]
      });

      return new Promise((resolve, reject) => {
        let modelIndex = 0;

        const sendRequest = (model, useMaxTokens = false) => {
          const requestData = createData(model, useMaxTokens);
          if (useMaxTokens) {
            requestData.max_tokens = tokenLimit;
          } else {
            requestData.max_completion_tokens = tokenLimit;
          }

          wx.request({
            url: `${baseUrl}/chat/completions`,
            method: 'POST',
            header: {
              'Authorization': `Bearer ${config.apiKey}`,
              'Content-Type': 'application/json'
            },
            data: requestData,
            timeout: options.timeout || 90000,
            success: res => {
              if (res.statusCode === 200 && res.data) {
                const parsed = parseCozeResponse(res.data);
                const text = getLLMText(parsed) || stringifyContent(parsed);
                if (text) {
                  resolve({ text, provider: 'xiaomi' });
                } else {
                  reject(new Error('小米视觉识别未返回有效文本'));
                }
                return;
              }

              const errorMessage = getResponseErrorMessage(res.data);
              if (!useMaxTokens && res.statusCode === 400 && /param|max_completion_tokens|max_tokens/i.test(errorMessage)) {
                console.warn('小米视觉 OCR 参数兼容重试：max_completion_tokens -> max_tokens');
                sendRequest(model, true);
                return;
              }

              const canTryNextModel = res.statusCode === 404 || /model|not found|unsupported|vision|image/i.test(errorMessage);
              if (canTryNextModel && modelIndex < modelCandidates.length - 1) {
                modelIndex += 1;
                const nextModel = modelCandidates[modelIndex];
                console.warn(`小米视觉模型 ${model} 不可用，尝试 ${nextModel}`);
                sendRequest(nextModel, false);
                return;
              }

              console.error('小米视觉 OCR 请求失败:', {
                model,
                statusCode: res.statusCode,
                request: getChatRequestShape(requestData),
                response: res.data
              });
              reject(new Error(errorMessage || '小米视觉识别请求失败'));
            },
            fail: reject
          });
        };

        sendRequest(modelCandidates[modelIndex], false);
      });
    });
}

function parseDocument(filePath) {
  const config = getProviderConfig('bai'); // Force use Kimi for doc parsing
  if (!config || !config.apiKey) {
    return Promise.reject(new Error('Kimi API 密钥未配置'));
  }
  
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: `${config.baseUrl}/files`,
      filePath: filePath,
      name: 'file',
      formData: { purpose: 'file-extract' },
      header: { 'Authorization': `Bearer ${config.apiKey}` },
      success: (uploadRes) => {
        try {
          const data = JSON.parse(uploadRes.data);
          if (data.id) {
            const fileId = data.id;
            wx.request({
              url: `${config.baseUrl}/files/${fileId}/content`,
              method: 'GET',
              header: { 'Authorization': `Bearer ${config.apiKey}` },
              success: (contentRes) => {
                if (contentRes.data && contentRes.data.content) {
                  resolve({ text: contentRes.data.content });
                } else {
                  reject(new Error('提取文档内容为空或失败'));
                }
              },
              fail: reject
            });
          } else {
            reject(new Error(data.error?.message || data.message || '文件上传失败'));
          }
        } catch (e) {
          reject(new Error('解析文档上传响应失败'));
        }
      },
      fail: reject
    });
  });
}

async function recognizeImageText(filePath, options = {}) {
  // P0 重构：OCR 走云端网关 vision 通道（密钥托管），端侧仅负责压缩与读码
  const compressed = await compressImageForVision(filePath);
  const base64 = await readLocalFileAsBase64(compressed);
  if (!base64) {
    throw new Error('图片读取失败');
  }
  const result = await gatewayClient.visionOCR(base64, {
    mimeType: getImageMimeType(compressed),
    prompt: options.prompt || '请识别图片中的文字、公式与图表信息，按原排版输出'
  });
  return { text: result.content || '', provider: 'vision-cloud' };
}

/**
 * 录音转写 API
 * @param {string} filePath 音频文件路径
 * @param {object} options 其他参数
 */
function transcribeAudioWithXfyun(filePath, options = {}) {
  const config = getXfyunConfig();
  if (!config.appId || !config.apiKey || !config.apiSecret) {
    return Promise.reject(new Error('讯飞密钥未配置，请先在设置页填写 APPID、APIKey 和 APISecret'));
  }

  return readLocalFileAsArrayBuffer(filePath).then(audioBuffer => {
    const fileName = guessAudioFileName(filePath);
    const signatureRandom = randomString(16);
    const uploadParams = {
      appId: config.appId,
      accessKeyId: config.apiKey,
      dateTime: formatXfyunDateTime(new Date()),
      signatureRandom,
      fileSize: String(audioBuffer.byteLength || audioBuffer.length || 0),
      fileName,
      language: options.language || 'autodialect',
      durationCheckDisable: 'true',
      audioMode: 'fileStream',
      eng_smoothproc: options.smooth === false ? 'false' : 'true',
      eng_colloqproc: options.colloq === false ? 'false' : 'true',
      pd: options.pd || 'edu'
    };

    console.log('🎙️ 讯飞转写请求摘要:', {
      appId: maskSecret(config.appId, 3, 2),
      apiKey: maskSecret(config.apiKey, 6, 4),
      apiSecret: maskSecret(config.apiSecret, 6, 4),
      baseUrl: config.baseUrl,
      fileName,
      fileSize: uploadParams.fileSize,
      language: uploadParams.language,
      pd: uploadParams.pd,
      dateTime: uploadParams.dateTime,
      signatureRandom
    });

    return requestXfyun('/v2/upload', uploadParams, config.apiSecret, audioBuffer, {
      'Content-Type': 'application/octet-stream'
    }, config.baseUrl).then(uploadResult => {
      if (String(uploadResult.code) !== '000000') {
        throw new Error(uploadResult.descInfo || '讯飞上传失败');
      }

      const orderId = uploadResult.content && uploadResult.content.orderId;
      if (!orderId) {
        throw new Error('讯飞未返回 orderId');
      }

      return pollXfyunResult(orderId, signatureRandom, config, uploadResult.content.taskEstimateTime).then(result => ({
        text: extractXfyunText(result),
        duration: options.duration || 0,
        provider: 'xfyun',
        orderId
      }));
    });
  });
}

async function transcribeAudio(filePath, options = {}) {
  // P1 闭环重构：录音先上传云存储获取 fileID，再由云端 aiGateway(action='asr') 调用
  // 讯飞 voice-insight 异步转写（服务端拉取音频外链），避免端侧超时断连。
  let fileID = options.fileID || '';

  if (!fileID && filePath && wx.cloud && wx.cloud.uploadFile) {
    try {
      const cloudPath = `transcripts/${Date.now()}_${(filePath || '').split('/').pop() || 'record.mp3'}`;
      const uploadRes = await wx.cloud.uploadFile({ cloudPath, filePath });
      fileID = uploadRes.fileID;
    } catch (error) {
      console.error('[api] 录音上传云存储失败:', error.message);
    }
  }

  if (!fileID) {
    // voice-insight 需要 URL 拉取音频，端侧 base64 兜底已不支持
    throw new Error('语音上传云存储失败，无法转写（需要 fileID）');
  }

  try {
    const result = await gatewayClient.transcribe({ fileID, fileName: guessAudioFileName(filePath) }, options);
    return {
      text: result.text || '',
      analysis: result.analysis || [],
      duration: options.duration || 0,
      provider: 'xfyun-voice-insight',
      fileID
    };
  } catch (error) {
    console.error('[api] 云端语音转写失败:', error.message);
    throw error;
  }
}

function transcribeAudioByCoze(filePath, options = {}) {
  const provider = getActiveProvider();
  const config = getProviderConfig(provider);

  // 语音文件上传与转写流程当前仅对 Coze 工作流开放
  if (provider !== 'coze') {
    return Promise.resolve({
      text: '当前模型提供商暂不支持音频文件直传转写，已返回示例转写文本。建议切换到 Coze 或接入专用 ASR 服务。',
      duration: options.duration || 0
    });
  }

  if (!config.apiKey) {
    // 模拟转写数据
    console.log('使用模拟数据：录音转写');
    return Promise.resolve({
      text: '这是模拟的录音转写内容。在实际配置 Coze API 后，这里将返回 AI 转写的真实文字内容。\n\n今天我们学习了以下几个重点：\n1. 概念一：定义与理解\n2. 概念二：应用与实践\n3. 概念三：总结与拓展',
      duration: 120
    });
  }

  return new Promise((resolve, reject) => {
    // 先上传文件
    wx.uploadFile({
      url: `${config.baseUrl}/files/upload`,
      filePath: filePath,
      name: 'file',
      header: {
        'Authorization': `Bearer ${config.apiKey}`
      },
      success: (uploadRes) => {
        try {
          const data = JSON.parse(uploadRes.data);
          if (data.code === 0 || data.id) {
            const fileId = data.data?.id || data.id;

            // 调用转写 Bot
            const botType = (config.bots || {}).audioTranscribe ? 'audioTranscribe' : 'noteSummary';
            const botId = (config.bots || {})[botType];
            if (!botId) {
              reject(new Error('笔记总结 Bot 未配置'));
              return;
            }

            callCozeBot(botType, `请将以下音频转写为课堂笔记文字，只输出转写正文和必要的分段标题：file_id:${fileId}`, options)
              .then(result => {
                resolve({
                  text: result.text || result.answer || result,
                  duration: options.duration || 0
                });
              })
              .catch(reject);
          } else {
            reject(new Error(data.msg || '文件上传失败'));
          }
        } catch (e) {
          reject(new Error('解析响应失败'));
        }
      },
      fail: (err) => {
        reject(err);
      }
    });
  });
}

function createMockTranscriptionResult(options = {}, sourceError) {
  if (sourceError) {
    console.warn('使用模拟录音转写结果:', sourceError);
  } else {
    console.log('使用模拟录音转写结果');
  }

  return {
    text: '这是自动生成的模拟录音转写内容。当前真实音频转写服务暂不可用，因此先为你生成一份占位课堂笔记内容。\n\n1. 本节课讲解了核心概念与基本原理。\n2. 重点内容包括定义、应用场景和常见题型。\n3. 建议课后根据课堂录音补充细节，并整理成正式笔记。',
    duration: options.duration || 0,
    provider: 'mock'
  };
}

function readLocalFileAsArrayBuffer(filePath) {
  return new Promise((resolve, reject) => {
    if (!wx.getFileSystemManager) {
      reject(new Error('当前基础库不支持读取本地录音文件'));
      return;
    }

    wx.getFileSystemManager().readFile({
      filePath,
      success: res => resolve(res.data),
      fail: err => reject(new Error(err.errMsg || '读取录音文件失败'))
    });
  });
}

function buildSignedQuery(params) {
  return Object.keys(params)
    .filter(key => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
    .join('&');
}

function signXfyunRequest(apiSecret, params) {
  const baseString = Object.keys(params)
    .filter(key => key !== 'signature' && params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map(key => `${key}=${encodeURIComponent(String(params[key]))}`)
    .join('&');
  return hmacSha1Base64(apiSecret, baseString);
}

function requestXfyun(path, params, apiSecret, data, header = {}, baseUrl = XFYUN_BASE_URL) {
  const signature = signXfyunRequest(apiSecret, params);
  const query = buildSignedQuery(params);

  console.log('🧾 讯飞签名摘要:', {
    path,
    accessKeyId: maskSecret(params.accessKeyId, 6, 4),
    appId: maskSecret(params.appId, 3, 2),
    orderId: params.orderId || '',
    dateTime: params.dateTime,
    signatureRandom: params.signatureRandom,
    signature: maskSecret(signature, 8, 6)
  });

  return new Promise((resolve, reject) => {
    wx.request({
      url: `${baseUrl}${path}?${query}`,
      method: 'POST',
      data,
      timeout: 60000,
      header: {
        ...header,
        signature
      },
      success: res => {
        if (res.statusCode >= 200 && res.statusCode < 300 && res.data) {
          let payload = res.data;
          if (typeof payload === 'string') {
            try {
              payload = JSON.parse(payload);
            } catch (error) {
              reject(new Error(`讯飞响应解析失败：${payload}`));
              return;
            }
          }
          resolve(payload);
          return;
        }
        reject(new Error((res.data && res.data.descInfo) || `讯飞接口请求失败：${res.statusCode}`));
      },
      fail: err => reject(new Error(err.errMsg || '讯飞接口请求失败'))
    });
  });
}

async function pollXfyunResult(orderId, signatureRandom, config, estimateTime) {
  const initialDelay = Math.min(Math.max(Number(estimateTime || 3000), 3000), 10000);
  await sleep(initialDelay);

  for (let index = 0; index < 36; index++) {
    const params = {
      accessKeyId: config.apiKey,
      dateTime: formatXfyunDateTime(new Date()),
      signatureRandom,
      orderId,
      resultType: 'transfer'
    };

    const result = await requestXfyun('/v2/getResult', params, config.apiSecret, '{}', {
      'Content-Type': 'application/json'
    }, config.baseUrl);

    if (String(result.code) !== '000000') {
      const code = String(result.code || '');
      if (code !== '100013') {
        throw new Error(result.descInfo || `讯飞查询失败：${code}`);
      }
    }

    const orderInfo = result.content && result.content.orderInfo;
    const status = orderInfo && Number(orderInfo.status);

    if (status === 4 && result.content && result.content.orderResult) {
      return result;
    }
    if (status === -1) {
      throw new Error(`讯飞转写失败，failType=${orderInfo.failType}`);
    }

    await sleep(3000);
  }

  throw new Error('讯飞转写超时，请稍后重试');
}

function extractXfyunText(result) {
  const orderResult = result && result.content && result.content.orderResult;
  if (!orderResult) return '';

  let parsed = orderResult;
  if (typeof orderResult === 'string') {
    try {
      parsed = JSON.parse(orderResult);
    } catch (error) {
      return String(orderResult || '').trim();
    }
  }

  const lattice = parsed.lattice2 || parsed.lattice || [];
  const segments = [];

  lattice.forEach(item => {
    const jsonBest = item.json_1best || item.json_1Best;
    if (!jsonBest) return;

    try {
      const best = typeof jsonBest === 'string' ? JSON.parse(jsonBest) : jsonBest;
      const words = (((best.st || {}).rt || [])[0] || {}).ws || [];
      const text = words.map(word => (((word.cw || [])[0] || {}).w || '')).join('');
      if (text) segments.push(text);
    } catch (error) {
      // Ignore malformed segment and keep extracting the rest.
    }
  });

  return segments.join('').replace(/\s+/g, ' ').trim();
}

function formatXfyunDateTime(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}+0800`;
}

function randomString(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let index = 0; index < length; index++) {
    text += chars[Math.floor(Math.random() * chars.length)];
  }
  return text;
}

function guessAudioFileName(filePath) {
  const cleanPath = String(filePath || '').split('?')[0];
  const name = cleanPath.split('/').pop() || `record_${Date.now()}.mp3`;
  return name.includes('.') ? name : `${name}.mp3`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 获取实时转写 WebSocket 票据（云端签名，密钥不出端）
 * @returns {Promise<{url, uuid}>}
 */
async function getRtasrTicket() {
  return await gatewayClient.callGateway('asrTicket', {}, { timeoutMs: 15000 });
}

/**
 * 视频理解：录课视频 → 结构化学习笔记（云开发内置视频模型）
 * @param {Object} params - { fileID 或 videoURL, title, courseId, courseName }
 */
async function summarizeVideo(params = {}) {
  const result = await gatewayClient.understandVideo({
    fileID: params.fileID || '',
    videoURL: params.videoURL || ''
  }, { prompt: params.prompt })

  const content = result.content || ''
  if (!content) throw new Error('视频理解返回为空')

  // 可选：直接落成笔记并触发知识入库闭环
  if (params.saveAsNote) {
    const note = await saveNote({
      title: params.title || '录课视频笔记',
      content,
      courseId: params.courseId || '',
      courseName: params.courseName || '',
      source: 'video'
    })
    return { content, noteId: (note && note._id) || '', model: result.model }
  }
  return { content, model: result.model }
}

/**
 * 翻译（教育场景中英互译，云开发内置翻译模型）
 * @param {string} text - 待翻译文本
 * @param {Object} options - { targetLang: 'zh'|'en' }
 */
async function translateText(text, options = {}) {
  const result = await gatewayClient.translate(text, options)
  return { content: result.content || '', model: result.model }
}

/**
 * 笔记总结 API
 * @param {string} content 笔记内容
 * @param {object} options 其他参数
 */
function summarizeNote(content, options = {}) {
  const provider = getActiveProvider();
  const config = getProviderConfig(provider);
  const botId = (config.bots || {}).noteSummary;

  // P0 重构：摘要走快模型通道（云端网关），网关侧自带主备容灾，无需端侧密钥检查。
  const query = `请总结以下笔记内容，提取关键知识点，并生成思维导图结构：

${content}

请按以下 JSON 格式返回：
{
  "summary": "总结内容",
  "tags": ["标签1", "标签2"],
  "mindMap": {
    "title": "主题",
    "children": [{"name": "要点", "children": []}]
  }
}`;

  return callCozeBot('noteSummary', query, options).then(result => {
    console.log('summarizeNote 原始返回:', result);
    
    if (result && result.text && typeof result.text === 'string') {
      try {
        const parsed = JSON.parse(result.text);
        console.log('解析后的数据:', parsed);
        return parsed;
      } catch (e) {
        console.log('JSON解析失败，尝试提取JSON');
        try {
          const jsonMatch = result.text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            console.log('提取并解析后的数据:', parsed);
            return parsed;
          }
        } catch (e2) {
          console.error('JSON提取失败:', e2);
        }
      }
    }
    
    return result;
  });
}

/**
 * 生成结构化脑图和 Mermaid mindmap。
 */
function generateMindMap(content, options = {}) {
  const provider = 'bai';
  const config = getProviderConfig(provider);
  const title = options.title || '课程笔记';

  if (!config.apiKey || !config.baseUrl || !config.model) {
    return Promise.resolve(buildFallbackMindMap(content, title));
  }

  const query = `请把下面的课堂笔记/录音转写整理为学习脑图，并同时生成 Mermaid mindmap 代码。

笔记标题：${title}

内容：
${String(content || '').slice(0, 12000)}

要求：
1. 提取 5-8 个一级知识点，每个一级知识点保留 2-5 个二级要点。
2. 公式、定义、高频考点必须保留。
3. Mermaid 使用 mindmap 语法，节点文字不要带括号、引号或冒号。
4. 只返回 JSON，不要 Markdown 代码块。

JSON 格式：
{
  "summary": "100字以内摘要",
  "tags": ["标签1", "标签2"],
  "mindMap": {
    "title": "标题",
    "children": [
      { "name": "一级知识点", "children": [{ "name": "二级要点", "children": [] }] }
    ]
  },
  "mermaid": "mindmap\\n  root((标题))\\n    一级知识点\\n      二级要点"
}`;

  return callCompatibleLLM(query, {
    ...options,
    provider,
    temperature: 0.2,
    maxTokens: 2200,
    systemPrompt: '你是课程笔记结构化专家，只输出可解析 JSON。'
  }).then(result => normalizeMindMapResult(result, content, title));
}

/**
 * AI 答疑 API
 * @param {string} question 问题
 * @param {string} noteContext 笔记上下文（可选）
 * @param {object} options 其他参数
 */
function askQuestion(question, noteContext = '', options = {}) {
  // P0 重构：密钥检查已删除。答疑统一走网关快通道（Bot 人设已转接中转站模型）。
  const systemPrompt = `你是学习助手，回答问题需遵守：
1. 回答控制在150字以内，简洁明了
2. 禁止输出任何链接、URL、网址
3. 禁止推荐外部资源或参考资料
4. 直接给出答案，不要开场白和结束语
5. 重点内容用分点或序号呈现`;

  const query = noteContext
    ? `笔记内容：
${noteContext.substring(0, 500)}

问题：${question}

请简短回答，禁止输出链接。`
    : `${question}\n\n请简短回答，控制在150字内，禁止输出任何链接。`;

  return callCozeBot('qaAssistant', query, { ...options, systemPrompt }).then(result => ({
    answer: cleanAnswer(result.text || result.answer || result),
    references: [],
    hasAI: true
  }));
}

/**
 * 基于课程资料检索增强答疑。只允许使用检索到的笔记/官方资料作答。
 */
async function askQuestionWithRAG(question, options = {}) {
  const memory = getMemoryService();

  // 1) 混合检索（含硬阈值拒答）
  const retrieval = await retrieveCourseSnippets(question, options);

  if (!retrieval.hasKnowledge) {
    const refusalAnswer = retrieval.refused
      ? '当前课程知识库未覆盖该知识点，建议补充对应笔记后再提问。'
      : '当前课程知识库里没有检索到足够依据，建议先补充相关笔记后再提问。';
    return {
      answer: refusalAnswer,
      references: [],
      hasAI: false,
      hasRAG: true,
      refused: true
    };
  }

  // 2) 画像 / 课程记忆 / 跨会话历史 注入（全部带超时兜底，不阻塞）
  const [profileContext, memoryContext, historyContext] = await Promise.all([
    memory.getProfileContext(),
    options.courseId ? memory.getCourseMemoryContext(options.courseId) : Promise.resolve(''),
    memory.recallHistory(question, { courseId: options.courseId || '', noteId: options.noteId || '' })
  ]);

  const referencesText = retrieval.snippets
    .map(item => `[${item.index}] ${item.title}
${item.content}`)
    .join('\n\n');

  // 3) RAG 答疑（强制片段级引用标注 [n]）
  const query = `问题：${question}

课程资料片段：
${referencesText}
${historyContext && historyContext.length ? '\n相关历史问答：\n' + historyContext.join('\n') : ''}

请严格依据资料片段回答：
1. 关键结论后必须标注对应的片段编号，如 [1]、[2]，与资料片段一一对应。
2. 如果资料片段无法支持答案，请明确说"当前笔记未覆盖"。
3. 不要编造资料外的事实。
4. 回答控制在 300 字以内。
5. 使用纯文本回答，不要使用 Markdown 标题、加粗、代码块或表格。
6. 不要在正文里重复输出"依据"或"参考资料"。`;

  const result = await callCozeBot('qaAssistant', query, {
    ...options,
    temperature: 0.1,
    maxTokens: 900,
    systemPrompt: '你是 RAG 学习答疑助手，只能依据给定资料回答，不能编造。'
  });

  const answer = cleanAnswer(getLLMText(result));

  // 4) 异步落 qa_logs（跨会话召回），不阻塞返回
  memory.logQA({
    sessionId: options.sessionId || '',
    noteId: options.noteId || '',
    courseId: options.courseId || '',
    question,
    answer,
    references: retrieval.snippets
  }).catch(() => {});

  return {
    answer,
    references: retrieval.snippets,
    hasAI: true,
    hasRAG: true,
    retrievalMode: retrieval.retrievalMode,
    profileInjected: !!profileContext,
    memoryInjected: !!memoryContext
  };
}

function cleanAnswer(text) {
  if (!text) return text;
  
  let cleaned = text
    .replace(/https?:\/\/[^\s<>"{}|\\^`\[\]]+/gi, '[链接已移除]')
    .replace(/www\.[^\s<>"{}|\\^`\[\]]+/gi, '[链接已移除]')
    .replace(/```[\s\S]*?```/g, block => block.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, ''))
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/参考.*?:\s*/gi, '')
    .replace(/参考资料.*?\n/gi, '')
    .replace(/推荐阅读.*?\n/gi, '')
    .replace(/相关链接.*?\n/gi, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  
  return cleaned.trim();
}

function generateSmartMockAnswer(question, context) {
  const questionLower = question.toLowerCase();
  
  if (context && context.length > 50) {
    const keywords = extractKeywords(question);
    const relevantParts = findRelevantContext(context, keywords);
    
    if (relevantParts.length > 0) {
      return `相关内容：\n${relevantParts.slice(0, 2).join('\n')}`;
    }
  }
  
  if (questionLower.includes('什么是') || questionLower.includes('定义')) {
    return `概念要点：\n1. 核心定义\n2. 关键特征\n3. 应用场景`;
  }
  
  if (questionLower.includes('怎么') || questionLower.includes('如何')) {
    return `解决步骤：\n1. 明确要求\n2. 选择方法\n3. 逐步实施`;
  }
  
  if (questionLower.includes('为什么') || questionLower.includes('原因')) {
    return `主要原因：\n1. 核心原理\n2. 关键因素`;
  }
  
  return `建议：\n1. 查阅笔记相关内容\n2. 理解核心概念`;
}

function extractKeywords(text) {
  const stopWords = ['的', '是', '在', '了', '和', '与', '或', '等', '这', '那', '有', '为', '对', '把', '被', '让', '给', '向', '从', '到', '中', '上', '下', '不', '都', '很', '也', '就', '着', '过', '会', '能', '要', '想', '什么', '怎么', '如何', '为什么', '哪', '谁', '多少'];
  const words = text.split(/[\s，。！？、；：""''（）【】《》]+/);
  return words.filter(word => word.length > 1 && !stopWords.includes(word));
}

function findRelevantContext(context, keywords) {
  const sentences = context.split(/[。\n]/);
  const relevant = [];
  
  for (const sentence of sentences) {
    if (sentence.trim().length < 10) continue;
    
    const matchCount = keywords.filter(kw => sentence.includes(kw)).length;
    if (matchCount > 0) {
      relevant.push(sentence.trim());
    }
  }
  
  return relevant.slice(0, 3);
}

/**
 * 生成复习卷 API
 * @param {string} content 笔记内容
 * @param {object} config 配置（题型、题量、难度）
 * @param {object} options 其他参数
 */
async function generateExam(content, config, options = {}) {
  // P0/P1 重构闭环：先经 ragTool 拉取课程高频考点与用户历史错题/解题锦囊，
  // 再走强推理慢模型通道组卷，最后做确定性 JSON Schema 校验（不合法自动重试一次）。
  const memory = getMemoryService();
  const courseId = options.courseId || '';
  const courseName = options.courseName || '';

  // 1) 检索高频考点
  let retrievalText = '';
  try {
    const hubResult = await getKnowledgeHub().retrieve(
      `${courseName} 高频考点 重点 公式`,
      { courseId, topK: 5 }
    );
    if (hubResult.hit) {
      retrievalText = hubResult.snippets
        .map(item => `[${item.index}] ${item.title}
${item.content}`)
        .join('\n\n');
    }
  } catch (error) {
    console.warn('[api] 组卷检索降级，使用传入内容:', error.message);
  }

  // 2) 拉取历史错题要点 + 解题锦囊（自进化注入）
  let mistakeContext = '';
  let skillsContext = '';
  try {
    const mistakes = await getMistakes();
    const related = (mistakes || []).filter(m => !courseId || String(m.courseId) === String(courseId)).slice(0, 5);
    if (related.length) {
      mistakeContext = '用户历史错题（需针对性出题）：\n' + related
        .map(m => `- ${String(m.question || '').slice(0, 80)}`)
        .join('\n');
    }
    skillsContext = await memory.getSkillsContext(courseName,
      String(content || '').split(/[，。\s]+/).slice(0, 10));
  } catch (error) {
    console.warn('[api] 错题/锦囊上下文获取失败:', error.message);
  }

  const buildQuery = () => `请基于以下课程资料生成复习卷：

配置要求：
- 题型：${config.types.join('、')}
- 题量：${config.count}题
- 难度：${config.difficulty === 'easy' ? '简单' : config.difficulty === 'medium' ? '中等' : '困难'}

课程检索片段：
${retrievalText || '（无，以笔记内容为准）'}

${mistakeContext}
${skillsContext ? '\n个人解题锦囊（参考薄弱点）：\n' + skillsContext : ''}

笔记内容：
${String(content || '').slice(0, 12000)}

请按以下 JSON 格式返回试卷（不要 Markdown 代码块）：
{
  "title": "试卷标题",
  "questions": [
    {
      "type": "题型",
      "content": "题目内容",
      "options": ["选项A", "选项B", "选项C", "选项D"],
      "answer": "答案",
      "explanation": "解释说明"
    }
  ]
}`;

  // 3) 快模型通道（glm-5.3-flash：慢通道 kimi 组卷实测超时）+ Schema 校验重试一次
  const invoke = async (extraMessages) => {
    return callCompatibleLLM(buildQuery(), {
      ...options,
      channel: 'fast',
      temperature: 0.4,
      maxTokens: 3000,
      systemPrompt: '你是专业组卷老师，只输出可解析 JSON，不要 Markdown 代码块。'
    });
  };

  const validateExam = (exam) => {
    return exam && Array.isArray(exam.questions) && exam.questions.length > 0 &&
      exam.questions.every(q => q && q.content && (q.answer !== undefined && q.answer !== ''));
  };

  let exam = null;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await invoke();
      const parsed = normalizeExamData(result);
      if (validateExam(parsed)) {
        exam = parsed;
        break;
      }
      lastError = new Error('试卷 JSON Schema 校验未通过');
    } catch (error) {
      lastError = error;
    }
  }

  if (!exam) {
    // 明确报错：不再回退静态假题
    console.error('组卷失败:', lastError);
    throw new Error(`试卷生成失败：${lastError ? lastError.message : 'AI 返回结构不合规'}`);
  }

  return exam;
}

function generateFlashcards(content, options = {}) {
  const provider = getActiveProvider();
  const config = getProviderConfig(provider);
  const botId = (config.bots || {}).flashcardGen;

  // P0 重构：走网关快通道，无需端侧密钥检查。
  const query = `请基于以下笔记内容生成背诵卡片（问答形式）：

${content}

请按以下 JSON 格式返回：
{
  "flashcards": [
    { "question": "问题", "answer": "答案" }
  ]
}`;

  return callCozeBot('flashcardGen', query, options).then(result => ({
    ...result,
    flashcards: normalizeFlashcardList(result)
  }));
}

/**
 * 生成急救模式内容
 * @param {string} content 笔记内容
 * @param {object} options 其他参数
 */
function generateEmergency(content, options = {}) {
  const provider = getActiveProvider();
  const config = getProviderConfig(provider);
  const botId = (config.bots || {}).noteSummary;

  // P0 重构：走网关快通道，无需端侧密钥检查。
  const query = `请将以下笔记内容压缩为"急救模式"（2页纸精华）：

${content}

要求：
1. 提取最核心的概念和公式
2. 保留最重要的例题和解题思路
3. 用简洁的语言表达
4. 适合考前快速复习

请按以下 JSON 格式返回：
{
  "title": "标题",
  "summary": "总体概述",
  "keyPoints": ["要点1", "要点2"],
  "formulas": [{"name": "公式名", "content": "公式内容"}]
}`;

  return callCozeBot('noteSummary', query, options).then(result => {
    const emergency = normalizeEmergencyData(result);
    if (!emergency || emergency.sections.length === 0) {
      console.warn('急救模式解析失败，原始返回:', result);
      return result;
    }
    return emergency;
  });
}

/**
 * AI 分析错题原因、生成同类题，并给出艾宾浩斯复习时间。
 */
async function analyzeMistake(mistake, context = '', options = {}) {
  const fallback = makeFallbackMistakeAnalysis(mistake);
  const schedule = getNextReviewAt(0, 'difficult');
  // [修复防御]: 网关化后无需端侧密钥前置检查——原判断在 providers.bai 无 apiKey 时恒为真，
  // 使 AI 归因分支成为永远不可达的死代码，交卷后错题诊断静默降级为本地兜底

  const query = `请分析这道错题，并生成错题闭环数据。

课程资料：
${String(context || '').slice(0, 6000)}

错题：
${mistake.question || ''}

学生答案：
${mistake.userAnswer || mistake.wrongAnswer || ''}

正确答案：
${mistake.correctAnswer || mistake.answer || ''}

解析：
${mistake.explanation || ''}

要求只返回 JSON：
{
  "errorReason": "错误原因，指出概念/公式/审题/步骤中的具体问题",
  "fixStrategy": "下一次怎么避免",
  "reviewHint": "复习提醒话术",
  "similarQuestions": [
    { "question": "同类题", "answer": "答案", "explanation": "解析" }
  ]
}`;

  try {
    const result = await callCozeBot('qaAssistant', query, {
      ...options,
      provider: 'bai',
      temperature: 0.2,
      maxTokens: 1500,
      systemPrompt: '你是错题诊断老师，只输出可解析 JSON。'
    });
    return {
      ...normalizeMistakeAnalysis(result, fallback),
      ...schedule,
      nextReviewText: formatDateText(schedule.nextReviewAt)
    };
  } catch (error) {
    console.warn('错题 AI 分析失败，使用本地闭环数据:', error);
    return {
      ...fallback,
      ...schedule,
      nextReviewText: formatDateText(schedule.nextReviewAt)
    };
  }
}

/**
 * 保存课程
 * @param {object} course 课程信息
 */
async function saveCourse(course) {
  const data = { ...course };
  delete data._openid;
  delete data._createTime;
  delete data._updateTime;
  
  if (!data.id && !data._id) {
    data.id = `course_${Date.now()}`;
  }
  if (course.id && !course._id) {
    data.id = course.id;
  }
  if (course._id) {
    return await DB.update('courses', course._id, data);
  }
  return await DB.add('courses', data);
}

/**
 * 获取课程列表
 */
async function getCourses() {
  return await DB.list('courses', { limit: 100 });
}

async function deleteCourse(courseId) {
  return await DB.remove('courses', courseId);
}

/**
 * 保存笔记
 * @param {object} note 笔记信息
 * @param {object} [options] 写入模式：{ partial: true } 局部更新派生字段；
 *                           { upsert: true } 带稳定 _id 的幂等新建；缺省保持旧语义
 */
async function saveNote(note, options = {}) {
  const data = { ...note };
  delete data._openid;
  delete data._createTime;
  delete data._updateTime;

  if (note.id && !note._id) {
    data.id = note.id;
  }

  const hasContentField = Object.prototype.hasOwnProperty.call(data, 'content');
  let saved;
  if (options.partial === true || (note._id && !options.upsert && !hasContentField)) {
    // [T03 修复]: 局部更新派生字段（未携带 content 字段），不覆盖整文档
    saved = await DB.update('notes', note._id, data);
  } else if (options.upsert === true) {
    // [T03 修复]: 客户端预分配 _id 的幂等新建，首次建档与失败重试均为覆盖写入
    saved = await DB.save('notes', data);
  } else {
    saved = note._id
      ? await DB.update('notes', note._id, data)
      : await DB.add('notes', data);
  }

  // P0/P1 闭环钩子：笔记保存后异步触发 kb_chunks 切块向量入库（双源之"个人动态笔记"）
  // 以及 course_memory 后台异步提炼（写时整理，超时降级不阻塞回复）
  const savedId = (saved && saved._id) || note._id || data.id || '';
  const contentText = hasContentField ? String(data.content || '').trim() : '';
  if (hasContentField && contentText) {
    // [H8 修复]: 切块携带 bodyVersion 代际标记，仅最新版本对外可检索
    triggerKnowledgeIngestion({
      id: String(savedId),
      title: data.title || '课程笔记',
      content: data.content,
      sourceType: data.source || 'note',
      courseId: data.courseId || '',
      bodyVersion: saved && Number.isInteger(saved.version) ? saved.version : 0
    }).catch(() => {});
  } else if (hasContentField && !contentText && savedId && ((saved && saved._id) || note._id)) {
    // [T03 修复]: 仅当调用方显式传入空正文时清理旧切块；局部更新派生字段（未传 content）绝不删切块
    getKnowledgeHub().removeByNoteId(String(savedId)).catch(() => {});
  }

  if (hasContentField && contentText && data.courseId) {
    getMemoryService().distillCourseMemory(
      String(data.courseId), data.courseName || '', data.content
    ).catch(() => {});
  }

  return saved;
}

/**
 * 异步知识入库（错误静默，绝不阻塞笔记保存主流程）
 */
async function triggerKnowledgeIngestion(doc) {
  try {
    const result = await getKnowledgeHub().ingestDocument(doc);
    console.log('[api] kb_chunks 入库完成:', doc.title, result.chunkCount, '块');
    return result;
  } catch (error) {
    console.warn('[api] kb_chunks 入库失败（不影响保存）:', error.message);
    return null;
  }
}

/**
 * 获取笔记列表
 * @param {number} courseId 课程ID（可选）
 */
async function getNotes(courseId) {
  const notes = await DB.list('notes', { limit: 500 });
  if (!courseId) return notes;

  const courseIds = new Set([String(courseId)]);
  try {
    const courses = await getCourses();
    const matchedCourse = courses.find(course => sameId(course.id, courseId) || sameId(course._id, courseId));
    if (matchedCourse) {
      if (matchedCourse.id) courseIds.add(String(matchedCourse.id));
      if (matchedCourse._id) courseIds.add(String(matchedCourse._id));
    }
  } catch (error) {
    console.warn('匹配课程ID失败，使用原始courseId筛选:', error);
  }

  return notes.filter(note => courseIds.has(String(note.courseId || '')));
}

/**
 * 获取笔记详情
 * @param {number} noteId 笔记ID
 */
async function getNoteById(noteId) {
  return await DB.get('notes', noteId);
}

/**
 * 删除笔记
 * @param {number} noteId 笔记ID
 */
async function deleteNote(noteId) {
  // 同步清理知识库中的对应切块
  getKnowledgeHub().removeByNoteId(String(noteId)).catch(() => {});
  return await DB.remove('notes', noteId);
}

/**
 * 保存错题
 * @param {object} mistake 错题信息
 */
async function saveMistake(mistake) {
  const schedule = mistake.nextReviewAt ? {} : getNextReviewAt(0, 'difficult');
  const data = {
    createTime: new Date().toISOString(),
    fixed: false,
    reviewStage: 0,
    ...schedule,
    ...mistake
  };
  if (!data.wrongAnswer && data.userAnswer) {
    data.wrongAnswer = data.userAnswer;
  }
  if (!data.nextReviewText && data.nextReviewAt) {
    data.nextReviewText = formatDateText(data.nextReviewAt);
  }
  if (mistake.id && !mistake._id) {
    data.id = mistake.id;
  }
  const saved = await DB.add('mistakes', data);

  // P1 闭环钩子：沉淀高频错因标签到学习者画像（异步，不阻塞）
  if (data.question) {
    getMemoryService().appendErrorTag(
      String(data.errorReason || data.question).slice(0, 16)
    ).catch(() => {});
  }

  return saved;
}

/**
 * 获取错题列表
 */
async function getMistakes() {
  return await DB.list('mistakes', { limit: 100 });
}

async function updateMistake(mistakeId, data) {
  const result = await DB.update('mistakes', mistakeId, data);

  // P1 自进化钩子：错题标记"已掌握"时，触发"解题锦囊"提炼写入 user_skills
  if (data && data.fixed === true) {
    try {
      const mistakes = await getMistakes();
      const mistake = (mistakes || []).find(m => sameId(m._id, mistakeId) || sameId(m.id, mistakeId));
      if (mistake) {
        const skill = await getMemoryService().extractSkillFromMistake(mistake);
        console.log('[api] 解题锦囊已沉淀:', skill && skill.title);
      }
    } catch (error) {
      console.warn('[api] 锦囊提炼失败（不影响标记已掌握）:', error.message);
    }
  }

  return result;
}

async function deleteMistake(mistakeId) {
  return await DB.remove('mistakes', mistakeId);
}

/**
 * 搜索笔记
 * @param {string} query 搜索关键词
 * @param {object} options 搜索选项
 */
async function searchNotes(query, options = {}) {
  const { courseId, tag, limit = 20 } = options;

  let notes = await DB.list('notes', { limit: 100 });
  const lowerQuery = query.toLowerCase();
  const courseIds = new Set(courseId ? [String(courseId)] : []);

  if (courseId) {
    try {
      const courses = await getCourses();
      const matchedCourse = courses.find(course => sameId(course.id, courseId) || sameId(course._id, courseId));
      if (matchedCourse) {
        if (matchedCourse.id) courseIds.add(String(matchedCourse.id));
        if (matchedCourse._id) courseIds.add(String(matchedCourse._id));
      }
    } catch (error) {
      console.warn('搜索时匹配课程ID失败，使用原始courseId:', error);
    }
  }

  const filtered = notes.filter(note => {
    const matchTitle = note.title && note.title.toLowerCase().includes(lowerQuery);
    const matchContent = note.content && note.content.toLowerCase().includes(lowerQuery);
    const matchTags = note.tags && note.tags.some(t => t.toLowerCase().includes(lowerQuery));

    let matches = matchTitle || matchContent || matchTags;

    if (courseId && !courseIds.has(String(note.courseId || ''))) matches = false;
    if (tag && (!note.tags || !note.tags.includes(tag))) matches = false;

    return matches;
  });

  return {
    query,
    notes: filtered.slice(0, limit)
  };
}

async function saveFlashcard(flashcard) {
  const data = { ...flashcard };
  delete data._openid;
  delete data._createTime;
  delete data._updateTime;
  
  if (flashcard.id && !flashcard._id) {
    data.id = flashcard.id;
  }
  if (flashcard._id) {
    try {
      return await DB.update('flashcards', flashcard._id, data);
    } catch (error) {
      console.warn('云端更新卡片失败，已保留本地缓存:', error);
      wx.setStorageSync('flashcards', upsertLocalFlashcard(data));
      return data;
    }
  }
  try {
    return await DB.add('flashcards', data);
  } catch (error) {
    console.warn('云端保存卡片失败，已保留本地缓存:', error);
    wx.setStorageSync('flashcards', upsertLocalFlashcard(data));
    return data;
  }
}

function upsertLocalFlashcard(card) {
  const cards = wx.getStorageSync('flashcards') || [];
  const cardId = card._id || card.id;
  const index = cards.findIndex(item => String(item._id || item.id || '') === String(cardId || ''));
  if (index > -1) {
    cards[index] = { ...cards[index], ...card };
  } else {
    cards.unshift(card);
  }
  return cards;
}

/**
 * [H6 修复]: 单卡评级 API —— 评级走 saveFlashcard 单卡提交（离线落 upsert 本地单卡），
 * 绝不整表覆写全量 flashcards 缓存，其他课程的离线卡片不受影响。
 */
async function rateFlashcard(card, status) {
  const schedule = typeof planFlashcardReview === 'function'
    ? planFlashcardReview(card, status)
    : {};
  return await saveFlashcard({
    ...card,
    status,
    ...schedule,
    updateTime: new Date().toISOString()
  });
}

async function saveFlashcards(cards, meta = {}) {
  const savedCards = [];
  const now = new Date().toISOString();
  const initialSchedule = getNextReviewAt(0, 'new');

  for (let index = 0; index < (cards || []).length; index++) {
    const card = cards[index] || {};
    const normalized = {
      id: card.id || `${meta.noteId || meta.courseId || 'card'}_${Date.now()}_${index}`,
      question: card.question || card.front || card.title || '',
      answer: card.answer || card.back || card.content || '',
      status: card.status || 'new',
      noteId: card.noteId || meta.noteId || '',
      courseId: card.courseId || meta.courseId || '',
      courseName: card.courseName || meta.courseName || '',
      noteTitle: card.noteTitle || meta.noteTitle || '',
      reviewStage: card.reviewStage || 0,
      intervalDays: card.intervalDays || initialSchedule.intervalDays,
      nextReviewAt: card.nextReviewAt || now,
      nextReviewText: card.nextReviewText || '今天',
      createTime: card.createTime || now,
      updateTime: now
    };

    if (!normalized.question && !normalized.answer) continue;
    savedCards.push(await saveFlashcard(normalized));
  }

  return savedCards;
}

async function getFlashcards(noteId) {
  let allCards = [];
  try {
    allCards = await DB.list('flashcards', { limit: 500 });
  } catch (error) {
    console.warn('云端读取卡片失败，改用本地缓存:', error);
    allCards = wx.getStorageSync('flashcards') || [];
  }

  if (noteId) {
    return allCards.filter(card => 
      String(card.noteId) === String(noteId) || card.noteId === noteId
    );
  }
  return allCards;
}

async function getFlashcardsByCourse(courseId) {
  const allCards = await getFlashcards();
  const courseIds = new Set([String(courseId || '')]);
  try {
    const courses = await getCourses();
    const matchedCourse = courses.find(course => sameId(course.id, courseId) || sameId(course._id, courseId));
    if (matchedCourse) {
      if (matchedCourse.id) courseIds.add(String(matchedCourse.id));
      if (matchedCourse._id) courseIds.add(String(matchedCourse._id));
    }
  } catch (error) {
    console.warn('匹配卡片课程ID失败，使用原始courseId筛选:', error);
  }
  return allCards.filter(card => courseIds.has(String(card.courseId || '')));
}

async function deleteFlashcard(flashcardId) {
  return await DB.remove('flashcards', flashcardId);
}

function planFlashcardReview(card = {}, status = 'new') {
  const schedule = getNextReviewAt(card.reviewStage || 0, status);
  return {
    ...schedule,
    nextReviewText: formatDateText(schedule.nextReviewAt)
  };
}

// ---------- 新版信息架构门面（课程首页 / 课程记忆 / 锦囊 / 画像 / 复习包） ----------

/** 首页聚合：1 次调用拿 今日复习概览 + 课程 + 最近笔记（< 300ms） */
async function getDashboardSummary() {
  try {
    const res = await wx.cloud.callFunction({
      name: 'dashboardSummary',
      data: {}
    });
    if (res.result && res.result.ok) return res.result.data;
    return null;
  } catch (error) {
    console.warn('[api] dashboardSummary 调用失败，端侧降级聚合:', error.message);
    return null;
  }
}

/** 课程提炼记忆（course_memory：已学章节/高频公式/易混概念），800ms 超时兜底 */
async function getCourseMemory(courseId) {
  if (!courseId) return null;
  let timer;
  try {
    // [T04 修复]: 复用 memoryService 读取（小程序端按 _openid 权限隔离，兼容历史无 userId 文档），
    // 保留 800ms Promise.race 超时兜底与 clearTimeout
    const query = getMemoryService().getCourseMemory(courseId);
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        console.warn('[course_memory] timeout');
        resolve(null);
      }, 800);
    });
    const memory = await Promise.race([query, timeout]);
    return memory || null;
  } catch (error) {
    console.warn('[api] course_memory 读取失败:', error.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 错题自进化解题锦囊（user_skills），可按课程过滤 */
async function getUserSkills(courseName) {
  try {
    // [T04 修复]: 复用 memoryService.listSkills（按 _openid 权限隔离，兼容历史无 userId 文档）
    const skills = await getMemoryService().listSkills(courseName);
    return skills || [];
  } catch (error) {
    console.warn('[api] user_skills 读取失败:', error.message);
    return [];
  }
}

/** 学习者画像（user_profile：偏好/高频错因标签） */
async function getUserProfile() {
  try {
    // [T04 修复]: 复用 memoryService.getProfile（按 _openid 权限隔离，兼容历史无 userId 文档）
    return await getMemoryService().getProfile();
  } catch (error) {
    console.warn('[api] user_profile 读取失败:', error.message);
    return null;
  }
}

/** 标记今日复习包完成（同步首页状态） */
async function completeDailyDigest(digestId) {
  if (!digestId) return;
  try {
    // [T04 修复]: 同时写入 read 与 completed，与 dashboardSummary 的 digest.read 对齐并兼容旧消费方
    await wx.cloud.database().collection('daily_digest').doc(digestId).update({
      data: { read: true, completed: true, completedAt: new Date().toISOString() }
    });
  } catch (error) {
    console.warn('[api] daily_digest 完成标记失败:', error.message);
  }
}

module.exports = {
  getAIConfig,
  getCozeConfig,
  callCozeBot,
  callCompatibleLLM,
  callCozeBotWithImage,
  transcribeAudio,
  getRtasrTicket,
  parseDocument,
  recognizeImageText,
  summarizeVideo,
  translateText,
  summarizeNote,
  generateMindMap,
  askQuestion,
  askQuestionWithRAG,
  generateExam,
  generateFlashcards,
  generateEmergency,
  analyzeMistake,

  saveCourse,
  getCourses,
  deleteCourse,
  saveNote,
  getNotes,
  getNoteById,
  deleteNote,
  saveMistake,
  getMistakes,
  updateMistake,
  deleteMistake,

  searchNotes,

  // 知识库与记忆闭环（新增）
  triggerKnowledgeIngestion,

  saveFlashcard,
  saveFlashcards,
  getFlashcards,
  getFlashcardsByCourse,
  planFlashcardReview,
  rateFlashcard,
  deleteFlashcard,

  // 新版信息架构门面
  getDashboardSummary,
  getCourseMemory,
  getUserSkills,
  getUserProfile,
  completeDailyDigest
};
