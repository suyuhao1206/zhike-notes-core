/**
 * utils/markdown.js — 全站统一轻量 Markdown 渲染
 * 输出 rich-text nodes 可用的 HTML 字符串。覆盖：标题、加粗、行内代码、
 * 代码块（带复制标识）、列表、表格、引用、[1][2] 引用角标。
 * 安全：先 HTML 转义，再受控还原白名单标签。
 */

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function inline(text) {
  let html = escapeHtml(text)
  // 行内代码
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')
  // 加粗
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  // 斜体
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  // 引用角标 [1][2] → 可视化角标样式
  html = html.replace(/\[(\d{1,2})\]/g, '<span class="md-cite">[$1]</span>')
  return html
}

function renderMarkdown(md) {
  const src = String(md || '').replace(/\r\n/g, '\n')
  const lines = src.split('\n')
  const out = []
  let inCode = false
  let codeLines = []
  let listType = null
  let tableBuffer = []

  const flushList = () => {
    if (listType) {
      out.push(`</${listType}>`)
      listType = null
    }
  }
  const flushTable = () => {
    if (!tableBuffer.length) return
    const rows = tableBuffer
      .filter(r => !/^\s*\|[\s:|-]+\|\s*$/.test(r))
      .map(r => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|'))
    if (rows.length) {
      const [head, ...body] = rows
      out.push('<table class="md-table"><thead><tr>')
      head.forEach(c => out.push(`<th>${inline(c.trim())}</th>`))
      out.push('</tr></thead><tbody>')
      body.forEach(r => {
        out.push('<tr>')
        r.forEach(c => out.push(`<td>${inline(c.trim())}</td>`))
        out.push('</tr>')
      })
      out.push('</tbody></table>')
    }
    tableBuffer = []
  }

  for (const raw of lines) {
    const line = raw

    if (inCode) {
      if (/^```/.test(line)) {
        out.push(
          `<view class="md-codeblock"><text class="md-code-text">${escapeHtml(codeLines.join('\n'))}</text></view>`
        )
        inCode = false
        codeLines = []
      } else {
        codeLines.push(line)
      }
      continue
    }

    if (/^```/.test(line)) {
      flushList()
      flushTable()
      inCode = true
      continue
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushList()
      tableBuffer.push(line)
      continue
    }
    flushTable()

    // 引用
    const quoteMatch = line.match(/^>\s?(.*)$/)
    if (quoteMatch) {
      flushList()
      out.push(`<view class="md-quote">${inline(quoteMatch[1])}</view>`)
      continue
    }

    // 标题
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/)
    if (headingMatch) {
      flushList()
      const level = Math.min(headingMatch[1].length + 2, 6)
      out.push(`<h${level} class="md-h${headingMatch[1].length}">${inline(headingMatch[2])}</h${level}>`)
      continue
    }

    // 无序列表
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/)
    if (ulMatch) {
      if (listType !== 'ul') { flushList(); out.push('<ul class="md-ul">'); listType = 'ul' }
      out.push(`<li>${inline(ulMatch[1])}</li>`)
      continue
    }

    // 有序列表
    const olMatch = line.match(/^\s*\d+[.、]\s+(.*)$/)
    if (olMatch) {
      if (listType !== 'ol') { flushList(); out.push('<ol class="md-ol">'); listType = 'ol' }
      out.push(`<li>${inline(olMatch[1])}</li>`)
      continue
    }

    flushList()

    if (!line.trim()) continue
    out.push(`<p class="md-p">${inline(line)}</p>`)
  }

  if (inCode && codeLines.length) {
    out.push(`<view class="md-codeblock"><text class="md-code-text">${escapeHtml(codeLines.join('\n'))}</text></view>`)
  }
  flushList()
  flushTable()

  return out.join('')
}

module.exports = { renderMarkdown }
