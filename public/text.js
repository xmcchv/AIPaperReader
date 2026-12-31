/**
 * 纯文本工具：原文分段、精读 markdown 解析与渲染。
 * 抽成独立模块便于单测（不依赖 DOM）。
 */
import { splitMath, repairMissingOpenDollar } from './math.js';

export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * 判断一行末尾的公式定界符是否尚未闭合。
 * 模型常在行内公式中间软换行，renderBlocks 会把两半拆进不同 <li>/<p>，
 * 使 renderMathIn 在单个文本节点里找不到成对的 $ 而保留 LaTeX 原文。
 */
function hasUnclosedMath(line) {
  let singles = 0;
  let displayDollar = false;
  let displayBracket = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\') {
      const next = line[i + 1];
      if (next === '\\' || next === '$' || next === '(' || next === ')' || next === '[' || next === ']') i += 1;
      continue;
    }
    if (ch === '$') {
      if (line[i + 1] === '$') {
        displayDollar = !displayDollar;
        i += 1;
      } else if (!displayDollar) singles += 1;
    } else if (ch === '[' && line[i - 1] === '\\') {
      displayBracket = true;
    } else if (ch === ']' && line[i - 1] === '\\') {
      displayBracket = false;
    }
  }
  return singles % 2 === 1 || displayDollar || displayBracket;
}

/** 把被软换行切断的公式重新拼回同一行，再交给 markdown 分块 */
export function normalizeMathLines(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n').map(repairMissingOpenDollar);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    // 软换行最多跨两行；遇到新的列表项/标题/块级公式就停，避免把整段正文粘成一行
    let merges = 0;
    while (merges < 2 && i + 1 < lines.length && hasUnclosedMath(line)) {
      const next = lines[i + 1];
      // 表格行不能和下一行拼接，否则表头/分隔行/单元格会被粘成一行
      if (/^\s*\|/.test(line) || /^\s*(?:[-*•]|\d+[.)]|#{1,6}\s|\$\$|\||_{3,})/.test(next)) break;
      i += 1;
      merges += 1;
      line += (line.endsWith('$$') || line.endsWith('\\[') ? '\n' : ' ') + next;
    }
    out.push(line);
  }
  return out.join('\n');
}

/** URL 协议白名单：输入已 escapeHtml，这里只放行 http(s)/mailto 且拒绝会干扰来源角标的字符 */
function safeMdUrl(url) {
  const s = String(url || '').trim();
  if (!s || /[\u0000-\u001f\u007f[\]]/.test(s)) return null;
  return /^(?:https?:\/\/|mailto:)/i.test(s) ? s : null;
}

function linkOpen(url) {
  return `<a href="${url}" target="_blank" rel="noopener noreferrer">`;
}

/**
 * 极简内联 markdown：**粗体**、*斜体*、~~删除线~~、`code`、[链接](URL)、<URL>。
 * 难点：A* / RRT* / Theta* / D* Lite 这类算法名里的星号不是强调标记，
 * 直接 replace 会把 A* … A* 配成一对斜体，把星号吃掉。
 * 策略：先占位公式/代码/链接标签与转义星号/算法名星号，再处理强调与删除线，最后逆序还原。
 */
export function inlineMd(text) {
  const holds = [];
  const hold = (html) => {
    const key = `\u0000${holds.length}\u0000`;
    holds.push(html);
    return key;
  };

  // 公式整体占位：避免 escapeHtml 把 < > & 转成实体后 KaTeX 解析失败，
  // 也避免星号（如 x^*）被误当成斜体标记
  const raw = String(text ?? '');
  const guarded = splitMath(raw).map((part) => (part.math ? hold(part.raw) : part.text)).join('');
  // 表格单元格里的 \| 是字面竖线，先于行内代码解析占位，代码块内也能还原
  let out = escapeHtml(guarded.replace(/\\\|/g, () => hold('|'))).replace(
    /`([^`]+)`/g,
    (_, code) => hold(`<code>${code}</code>`),
  );
  // 链接与自动链接：只占位 <a> 开闭标签，链接文字继续参与强调处理；
  // 协议白名单挡住 javascript:/data: 等，_blank + noopener 避免新页回写
  out = out.replace(/(?<!!)\[([^\]\n]+)\]\(([^()\s]+)\)/g, (whole, label, url) => {
    const safe = safeMdUrl(url);
    return safe ? `${hold(linkOpen(safe))}${label}${hold('</a>')}` : whole;
  });
  out = out.replace(/&lt;((?:https?:\/\/|mailto:)[^\s]+?)&gt;/gi, (whole, url) => {
    const safe = safeMdUrl(url);
    return safe ? `${hold(linkOpen(safe))}${safe}${hold('</a>')}` : whole;
  });
  // 删除线放在强调之前，避免与 ** 嵌套时互相吞掉
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 转义的 \* 是字面星号
  out = out.replace(/\\\*/g, () => hold('*'));
  // 算法名 + 粗体结束连写：RRT*** = RRT* + **（后接标点或行尾）
  out = out.replace(/([A-Za-z])\*\*\*(?=$|[，。、：；）\s])/g, (_, ch) => `${ch}${hold('*')}**`);
  // 算法名星号：字母后跟单个 *（A* / RRT* / D* Lite），保护起来
  out = out.replace(/([A-Za-z])\*(?![A-Za-z*])/g, (_, ch) => `${ch}${hold('*')}`);

  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  // 逆序还原：外层行内代码可能包着内层占位符（如 `x \| y`），先还原外层再还原内层
  for (let i = holds.length - 1; i >= 0; i -= 1) {
    out = out.split(`\u0000${i}\u0000`).join(holds[i]);
  }
  return out;
}

/**
 * 把回答里的来源标记转成角标 HTML。输入是已渲染的 HTML 字符串。
 * 模型可能输出英文 [] 或中文【】，两种都认；网络来源加 .web 类。
 * 服务商托管联网工具会在 [网络] 后追加 [3+L16-L19] 这类「结果序号 + 行号区间」，
 * 合并为一个角标展示，原始出处保留在 title 提示里。
 */
export function markAskCitations(html) {
  const source = String(html || '').replace(
    /((?:\[|【)网络(?:\]|】))?\s*\[(\d+)[+/]L(\d+)(?:-L?(\d+))?\]/g,
    (_, __, idx, from, to) =>
      `<span class="ask-cite web" title="联网检索结果 #${idx}（第 ${from}${to ? `–${to}` : ''} 行）">网络</span>`,
  );
  return source.replace(
    /(?:\[|【)(§[^\]【】\[]{1,24}|原文段落[^\]【】\[]{0,12}|选中片段|网络)(?:\]|】)/g,
    (whole, label) =>
      `<span class="ask-cite${label === '网络' ? ' web' : ''}" title="来源：${escapeHtml(label)}">${escapeHtml(label)}</span>`,
  );
}

// 章节标题识别。中文标题后面没有 \b 边界（\w 不含中文），所以关键字分支用显式后向断言；
// 数字编号分支要求「编号 1-2 位 + 大写字母或中文」，避免把「1 512 512」表格行、
// 「2015 classification」年份开头的正文、脚注行当成标题
// 编号支持阿拉伯数字(1 / 2.1)与罗马数字(I / II / IV)，学术论文常见罗马数字章节
const ROMAN = 'IVXLCDM';
const SECTION_RE = new RegExp(
  `^(?:(?:\\d{1,2}(?:\\.\\d{1,2})*\\.?|[${ROMAN}]{1,5}\\.|[A-Z]\\.)\\s+[A-Z\\u4e00-\\u9fff]` +
    `|(?:摘要|abstract|引言|introduction|相关工作|related work|方法|methodology|method|实验|experiments?|结果|results|讨论|discussion|结论|conclusions?|局限|limitations?|参考文献|references)(?=$|[\\s:：、.．,，)）—–-]))`,
  'i',
);

/** 判断某一段是否是章节标题（用于原文区的视觉分层） */
export function isSectionTitle(para) {
  if (!para || para.length >= 90) return false;
  if (!SECTION_RE.test(para) && !/^[一二三四五六七八九十]+[、.]/.test(para)) return false;
  // SECTION_RE 带 i 标志，表格行（"18 layers 27.94"）和 "method error" 之类也会命中，这里收紧：
  // 编号标题后面必须紧跟大写字母或中文；非编号标题必须以大写字母或中文开头
  const romanNum = /^[IVXLCDM]{1,5}\.\s/;
  if (/^\d/.test(para)) {
    if (!/^\d{1,2}(?:\.\d{1,2})*\.?\s*[A-Z\u4e00-\u9fff]/.test(para)) return false;
  } else if (romanNum.test(para)) {
    if (!new RegExp(`^[${ROMAN}]{1,5}\\.\\s+(?:[A-Z\\u4e00-\\u9fff]|\\d)`).test(para)) return false;
  } else if (!/^[\u4e00-\u9fff]/.test(para) && !/^[A-Z]/.test(para)) {
    return false;
  }
  // 折行的脚注/正文常在连字符处被切断，不是标题
  if (/[-‐‑]$/.test(para)) return false;
  // 纯英文的「标题」超过 4 个词，基本都是正文句子
  if (/^[A-Za-z]/.test(para) && para.split(/\s+/).length > 4) return false;
  if (/^\d/.test(para)) {
    const words = para.trim().split(/\s+/);
    if (words.length > 8) return false;
    // 去掉编号前缀再判断是不是一整句话（"3.4. Implementation" 里的句点属于编号）
    const rest = para.replace(/^\d{1,2}(?:\.\d{1,2})*\.?\s+/, '');
    if (/[.!?]\s+[A-Z]/.test(rest)) return false;
  }
  return true;
}

/** 块内多行合并成段落：章节标题独占一段，完整句子后断段，其余按软换行拼接 */
function mergeLines(lines) {
  const out = [];
  let buffer = '';
  let bufferIsTitle = false;
  const flush = () => {
    if (buffer) out.push(buffer);
    buffer = '';
    bufferIsTitle = false;
  };

  for (const line of lines) {
    const t = line.trim().replace(/^#{1,6}\s+/, '');
    if (!t) {
      flush();
      continue;
    }
    if (SECTION_RE.test(t) && t.length < 90) {
      flush();
      buffer = t;
      bufferIsTitle = true;
      continue;
    }
    if (!buffer) {
      buffer = t;
      continue;
    }
    if (bufferIsTitle) {
      out.push(buffer);
      buffer = t;
      bufferIsTitle = false;
      continue;
    }
    if (/[。！？.!?]$/.test(buffer) && buffer.length > 15) {
      out.push(buffer);
      buffer = t;
      continue;
    }
    buffer += /[a-z0-9]$/i.test(buffer) && /^[A-Za-z]/.test(t) ? ` ${t}` : t;
  }
  flush();
  return out;
}

/**
 * 把论文正文切成段落。
 * 先按空行分块，再在块内合并软换行（PDF 提取的文本常见一行一句）。
 */
export function splitParagraphs(raw) {
  const text = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  if (!text) return [];

  const parts = [];
  for (const block of text.split(/\n\s*\n+/)) {
    const lines = block.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) continue;
    parts.push(...mergeLines(lines));
  }
  return parts;
}

/** 把精读 markdown 按 ## 标题切成 section 数组 */
export function parseReading(md) {
  const sections = [];
  let current = { title: '', lines: [] };
  for (const line of String(md || '').split('\n')) {
    const m = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (m) {
      if (current.title || current.lines.some((l) => l.trim())) sections.push(current);
      current = { title: m[1].replace(/^[一二三四五六七]、\s*/, ''), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.title || current.lines.some((l) => l.trim())) sections.push(current);
  return sections.filter((s) => s.title || s.lines.some((l) => l.trim()));
}

/** 拆分 GFM 表格行：支持转义 \| 与省略首尾竖线 */
function splitTableRow(line) {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '\\|';
      i += 1;
      continue;
    }
    if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** 表格分隔行：|---|---|、| :---: | ---: |、---|--- 等 */
function isTableSeparator(line) {
  if (!line.includes('|') || !line.includes('-')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function tableAlign(cell) {
  const s = cell.trim();
  if (s.startsWith(':') && s.endsWith(':')) return 'center';
  if (s.endsWith(':')) return 'right';
  if (s.startsWith(':')) return 'left';
  return '';
}

const HR_RE = /^\s{0,3}(?:[-*_]\s*){3,}$/;
const QUOTE_RE = /^\s{0,3}> ?/;
const LIST_RE = /^(\s*)(?:[-*•]|\d+[.)])\s+/;

/** 嵌套列表节点 → HTML（支持任务项、有序起始编号与子列表） */
function renderListNode(node) {
  const tag = node.ordered ? 'ol' : 'ul';
  const start = node.ordered && node.start !== 1 ? ` start="${node.start}"` : '';
  const items = node.items
    .map((item) => {
      let text = item.text;
      let prefix = '';
      const task = text.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        prefix = `<input class="md-task" type="checkbox" disabled${task[1].toLowerCase() === 'x' ? ' checked' : ''}> `;
        text = task[2];
      }
      const children = item.children.map(renderListNode).join('');
      return `<li>${prefix}${inlineMd(text)}${children}</li>`;
    })
    .join('');
  return `<${tag}${start}>${items}</${tag}>`;
}

/** 缩进列表行 → 嵌套 <ul>/<ol>；同缩进换类型时另起列表，缩进更深时挂到上一项下 */
function renderListLines(lines) {
  const roots = [];
  const stack = [];
  for (const raw of lines) {
    const m = raw.match(/^(\s*)([-*•]|\d+[.)])\s+([\s\S]*)$/);
    if (!m) continue;
    let indent = m[1].replace(/\t/g, '    ').length;
    const ordered = /^\d+[.)]/.test(m[2]);
    const start = ordered ? parseInt(m[2], 10) : 1;
    const body = m[3].trim();

    while (stack.length && indent < stack[stack.length - 1].indent) stack.pop();
    let top = stack[stack.length - 1];
    if (top && indent > top.indent) {
      const parentItem = top.node.items[top.node.items.length - 1];
      if (parentItem) {
        const child = { ordered, start, items: [] };
        parentItem.children.push(child);
        stack.push({ indent, ordered, start, node: child });
        top = stack[stack.length - 1];
      } else {
        indent = top.indent;
      }
    } else if (top && indent === top.indent && ordered !== top.ordered) {
      stack.pop();
      top = stack[stack.length - 1];
    }
    if (!top) {
      const node = { ordered, start, items: [] };
      roots.push(node);
      stack.push({ indent, ordered, start, node });
      top = stack[stack.length - 1];
    }
    top.node.items.push({ text: body, children: [] });
  }
  return roots.map(renderListNode).join('');
}

/** section 的若干行 → HTML（段落 / 表格 / 标题 / 嵌套与任务列表 / 引用 / 分隔线 / 代码块） */
export function renderBlocks(lines) {
  const srcLines = normalizeMathLines(Array.isArray(lines) ? lines.join('\n') : String(lines || '')).split('\n');
  const out = [];
  let para = [];
  let table = null; // { header, aligns, rows }
  let listLines = [];
  let quoteLines = null;
  let quoteBlank = false;

  const flushTable = () => {
    if (!table) return;
    const alignAttr = (a) => (a ? ` style="text-align:${a}"` : '');
    const head = table.header
      .map((c, i) => `<th${alignAttr(table.aligns[i])}>${inlineMd(c)}</th>`)
      .join('');
    const body = table.rows
      .map(
        (row) =>
          `<tr>${table.header
            .map((_, i) => `<td${alignAttr(table.aligns[i])}>${inlineMd(row[i] ?? '')}</td>`)
            .join('')}</tr>`,
      )
      .join('');
    out.push(
      `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`,
    );
    table = null;
  };

  const flushList = () => {
    if (!listLines.length) return;
    out.push(renderListLines(listLines));
    listLines = [];
  };

  const flushQuote = () => {
    if (quoteLines === null) return;
    out.push(`<blockquote>${renderBlocks(quoteLines)}</blockquote>`);
    quoteLines = null;
    quoteBlank = false;
  };

  const flushPara = () => {
    if (!para.length) return;
    // 保留行间换行：普通段落渲染时会被折叠成空格，多行公式（$$...$$）则需要它来分隔
    out.push(`<p>${para.map(inlineMd).join('\n')}</p>`);
    para = [];
  };

  let inFence = false;
  let fenceLang = '';
  let fence = [];
  const closeFence = () => {
    const lang = fenceLang.trim().split(/\s+/)[0].replace(/[^A-Za-z0-9_+-]/g, '');
    const cls = lang ? ` class="language-${lang}"` : '';
    const code = `<pre><code${cls}>${escapeHtml(fence.join('\n'))}</code></pre>`;
    out.push(lang ? `<div class="md-code"><span class="md-code-lang">${escapeHtml(lang)}</span>${code}</div>` : code);
    fence = [];
    fenceLang = '';
  };

  for (const rawLine of srcLines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    const fenceOpen = line.match(/^\s*```(.*)$/);
    if (fenceOpen) {
      flushPara();
      flushList();
      flushTable();
      flushQuote();
      if (inFence) closeFence();
      else fenceLang = fenceOpen[1];
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      fence.push(rawLine);
      continue;
    }
    if (!trimmed) {
      flushPara();
      flushList();
      flushTable();
      if (quoteLines !== null) quoteBlank = true;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      flushPara();
      flushList();
      flushTable();
      if (quoteLines === null) quoteLines = [];
      if (quoteBlank && quoteLines.length) quoteLines.push('');
      quoteBlank = false;
      quoteLines.push(line.replace(QUOTE_RE, ''));
      continue;
    }
    flushQuote();

    // 表头 + 分隔行成对出现才认定为表格，避免把普通含 | 的文本误判
    if (isTableSeparator(line) && para.length) {
      const headerLine = para[para.length - 1];
      const headerCells = splitTableRow(headerLine);
      const sepCells = splitTableRow(line);
      if (headerLine.includes('|') && headerCells.length === sepCells.length) {
        flushList();
        para.pop();
        flushPara();
        table = { header: headerCells, aligns: sepCells.map(tableAlign), rows: [] };
        continue;
      }
    }
    if (table) {
      flushList();
      if (isTableSeparator(line)) {
        flushTable();
        continue;
      }
      if (line.includes('|')) {
        table.rows.push(splitTableRow(line));
        continue;
      }
      flushTable();
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushPara();
      flushList();
      flushTable();
      const level = Math.min(heading[1].length + 1, 6); // # → h2，给正文标题留 h1
      out.push(`<h${level}>${inlineMd(heading[2])}</h${level}>`);
      continue;
    }
    if (HR_RE.test(line) && !line.includes('|')) {
      flushPara();
      flushList();
      flushTable();
      out.push('<hr>');
      continue;
    }
    if (LIST_RE.test(line)) {
      flushPara();
      flushTable();
      listLines.push(line);
      continue;
    }
    // 列表项的缩进续行：拼到上一项，避免中断列表
    if (listLines.length && /^\s{2,}\S/.test(line)) {
      listLines[listLines.length - 1] += ` ${trimmed}`;
      continue;
    }
    flushList();
    para.push(trimmed);
  }
  if (inFence && fence.length) closeFence();
  flushList();
  flushQuote();
  flushPara();
  flushTable();
  return out.join('');
}
