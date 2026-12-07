/**
 * 声明式学科 Skill (Subject Skills)
 * 源自 OpenClaw 的声明式 Skill 思想：
 * 用结构化配置定义不同学科的推导规范、检查项与输出模板，
 * 新增学科辅导能力无需重写 Capability 代码。
 *
 * 使用方式：capabilities 在构造 system prompt 时按课程名/关键词
 * 匹配 getSubjectSkill(courseName)，把规范注入系统提示词。
 */

const SUBJECT_SKILLS = {
  math: {
    name: '高等数学（微积分）',
    aliases: ['高等数学', '高数', '微积分', '数学分析', 'calculus'],
    derivationRules: [
      '求导/积分前先明确函数定义域与连续性',
      '洛必达法则使用前必须验证 0/0 或 ∞/∞ 型',
      '不定积分结果必须 +C',
      '级数审敛先判断正项/交错/任意项，再选判别法',
      '泰勒展开注明展开点与余项类型'
    ],
    checks: [
      '每一步变形是否等价',
      '极值点是否需要二阶判别',
      '边界条件与开闭区间是否处理'
    ],
    outputTemplate: '【思路】→【逐行推导(标注依据)】→【结果】→【自检(验证定义域/边界)】'
  },
  ds: {
    name: '数据结构',
    aliases: ['数据结构', '算法', 'data structure'],
    derivationRules: [
      '先说明所选数据结构与理由（时间/空间复杂度）',
      '给出关键操作的状态变化图或伪代码',
      '递归解法必须写明递归出口',
      '排序/查找题注明平均与最坏复杂度'
    ],
    checks: [
      '边界输入（空/单元素/重复元素）是否正确',
      '复杂度分析与代码是否一致'
    ],
    outputTemplate: '【数据结构选型】→【算法步骤/伪代码】→【复杂度分析】→【边界自检】'
  },
  english: {
    name: '大学英语',
    aliases: ['英语', 'english', '四六级', '六级'],
    derivationRules: [
      '长难句先划分主谓宾与从句层次再翻译',
      '改错/完形先定位考点（时态/搭配/逻辑词）',
      '作文按"观点-论据-让步-总结"四段式'
    ],
    checks: [
      '语法点是否标注规则出处',
      '译文是否兼顾信达雅'
    ],
    outputTemplate: '【考点定位】→【解析(标注语法规则)】→【参考译文/范文】→【积累(短语/搭配)】'
  }
}

// 兜底通用学科规范
const GENERIC_SKILL = {
  name: '通用学科',
  aliases: [],
  derivationRules: [
    '先复述问题考查的核心知识点',
    '解题/论证每一步标注依据',
    '结论后给出一句自检说明'
  ],
  checks: ['结论是否完整回答了问题', '依据是否可追溯到笔记'],
  outputTemplate: '【考点】→【过程】→【结论】→【自检】'
}

/**
 * 按课程名或内容关键词匹配学科 Skill
 */
function getSubjectSkill(courseName) {
  const text = String(courseName || '').toLowerCase()
  if (!text) return GENERIC_SKILL
  for (const skill of Object.values(SUBJECT_SKILLS)) {
    if (skill.aliases.some(alias => text.includes(alias.toLowerCase()))) {
      return skill
    }
  }
  return GENERIC_SKILL
}

/**
 * 生成注入 system prompt 的学科规范文本
 */
function buildSubjectPrompt(courseName) {
  const skill = getSubjectSkill(courseName)
  const lines = [
    `当前学科规范（${skill.name}）：`,
    '- 推导规则：',
    ...skill.derivationRules.map(r => `  · ${r}`),
    '- 自检项：',
    ...skill.checks.map(c => `  · ${c}`),
    `- 输出模板：${skill.outputTemplate}`
  ]
  return lines.join('\n')
}

module.exports = {
  SUBJECT_SKILLS,
  GENERIC_SKILL,
  getSubjectSkill,
  buildSubjectPrompt
}
