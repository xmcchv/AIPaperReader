/**
 * 精读正文里的数学公式渲染。
 *
 * 优先使用仓库内置的 KaTeX（public/vendor/katex，随仓库分发），离线可用；
 * 本地文件缺失时回退 CDN。加载失败则保留 LaTeX 原文，不影响阅读。
 * 支持 $...$ / $$...$$ / \(...\) / \[...\]，代码块里不处理。
 */

const KATEX_VERSION = '0.16.11';
const KATEX_LOCAL = '/vendor/katex/';
const KATEX_CDN = `https://cdn.jsdelivr.net/npm/katex@${KATEX_VERSION}/dist/`;

let katexPromise = null;

function ensureKatexCss(base) {
  const old = document.querySelector('link[data-katex]');
  if (old) old.remove();
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = `${base}katex.min.css`;
  link.dataset.katex = '1';
  document.head.appendChild(link);
}

async function importKatex(base) {
  const mod = await import(`${base}katex.mjs`);
  return mod.default || mod;
}

function loadKatex() {
  if (katexPromise) return katexPromise;
  katexPromise = (async () => {
    try {
      const mod = await importKatex(KATEX_LOCAL);
      ensureKatexCss(KATEX_LOCAL);
      return mod;
    } catch {
      const mod = await importKatex(KATEX_CDN);
      ensureKatexCss(KATEX_CDN);
      return mod;
    }
  })().catch(() => null);
  return katexPromise;
}

// 独立公式的分支必须在行内之前，否则 $$ 会被当成两个空的 $...$
// 行内分支额外允许 `$ ... $`（首尾各带水平空格），模型输出的 LaTeX 常见这种写法
const MATH_SPLIT_RE =
  /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<![\\$])\$(?!\s)[^$\n]+?(?<![\s\\])\$|(?<![\\$])\$[ \t]+[^$\n]+?[ \t]+\$)/g;

/** 带空格定界符时，需要出现 LaTeX 命令或数学符号才认定为公式，避免误伤货币/普通文本 */
const MATH_HINT = /\\|[=^_{}<>+*×÷∈∉≤≥≠≈∑∫√∨∧⟺⟹]|\b(?:sin|cos|tan|log|ln|exp|min|max|arg|lim|sum|mathbf|mathrm|mathbb|hat|vec|alpha|beta|gamma|delta|sigma|infty)\b/i;

/** "$5" / "$1,200" / "$5 and $10" 这类价格不是公式 */
function looksLikeMoney(tex) {
  const s = String(tex || '').trim();
  if (/[\\^_{}=<>+*×÷∈∉≤≥≠≈∑∫√∨∧⟺⟹]/.test(s)) return false;
  return /^[\d\s.,]+$/.test(s) || /^[\d\s.,]+\s*(?:-|–|to|and|~)\s*[\d\s.,]*$/i.test(s);
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * 模型偶尔会写出缺参数的上下标（如 `Q^=`、`\breve Q^ Z`），KaTeX 会整块报错。
 * 这里只做保守修复：^ / _ 后面不是 {、字母数字或反斜杠命令时，补一个空组。
 */
export function repairLatex(tex) {
  return String(tex || '').replace(/([\^_])(?![{])(?=\s|$|[=,;:)\]}])/g, '$1{}');
}

/** 按顶层换行 / \\ 拆分独立公式，避免一处语法错误拖垮整块 */
export function splitTopLevel(tex) {
  const parts = [];
  let buf = '';
  let depth = 0;
  let envDepth = 0;
  for (let i = 0; i < tex.length; i += 1) {
    const ch = tex[i];
    if (ch === '\\') {
      const rest = tex.slice(i);
      if (rest.startsWith('\\begin{')) envDepth += 1;
      else if (rest.startsWith('\\end{')) envDepth = Math.max(0, envDepth - 1);
      if (rest.startsWith('\\\\') && depth === 0 && envDepth === 0) {
        parts.push(buf);
        buf = '';
        i += 1;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '\n' && depth === 0 && envDepth === 0) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** 中文/全角标点段：模型漏写一个 $ 时，错误配对会把正文吞进公式 */
const CJK_RUN = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+/;
const CJK_ONLY = new RegExp(`^${CJK_RUN.source}$`);

/**
 * 当 $...$ 因漏写定界符而跨过中文正文配对时，按中文/全角标点切段：
 * LaTeX 片段逐个渲染，中文片段按普通文本保留，避免整块公式报错后原文残留。
 */
function renderMixedProse(katex, tex, displayMode, renderOne) {
  if (!CJK_RUN.test(tex)) return null;
  const chunks = tex.split(new RegExp(`(${CJK_RUN.source})`));
  if (chunks.length < 3) return null;
  let rendered = 0;
  const html = chunks.map((chunk) => {
    if (!chunk) return '';
    if (CJK_ONLY.test(chunk)) return escapeHtml(chunk);
    const candidates = [chunk, chunk.replace(/\\\\/g, '\\'), repairLatex(chunk)];
    for (const candidate of candidates) {
      const one = renderOne(candidate);
      if (one && !one.includes('katex-error')) {
        rendered += 1;
        return one;
      }
    }
    return escapeHtml(chunk);
  }).join('');
  return rendered ? html : null;
}

/**
 * 渲染一个公式片段：原样 → 保守修复 → 跨中文误配对修复 → 宽松降级 → 拆段渲染。
 * 只要有一部分成功，就返回拼接后的 HTML；全部失败返回 null（调用方保留原文）。
 */
export function renderMathPart(katex, tex, displayMode) {
  const renderOne = (value) => {
    try {
      return katex.renderToString(value, {
        displayMode,
        throwOnError: true,
        strict: 'ignore',
        output: 'html',
      });
    } catch {
      return null;
    }
  };

  const direct = renderOne(tex);
  if (direct) return direct;
  // 精读文本里常见双反斜杠（模型输出/JSON 二次转义），如 "\\sum" 应为 "\sum"。
  // KaTeX 会把 \\ 解释为换行命令，导致整块公式渲染失败、原文残留。
  const unescaped = tex.replace(/\\\\/g, '\\');
  if (unescaped !== tex) {
    const fixed = renderOne(unescaped);
    if (fixed) return fixed;
  }
  const repaired = repairLatex(tex);
  if (repaired !== tex) {
    const fixed = renderOne(repaired);
    if (fixed) return fixed;
  }
  // 漏写 $ 造成的「公式 + 中文 + 公式」误配对
  const mixed = renderMixedProse(katex, tex, displayMode, renderOne);
  if (mixed) return mixed;
  // 严格模式失败时降级：KaTeX 用 throwOnError:false 仍能渲染出可读的公式结构，
  // 比把整段 LaTeX 原样丢给用户强（模型常写出语义怪但可容忍的写法）
  const lenient = (value) => {
    try {
      return katex.renderToString(value, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        output: 'html',
      });
    } catch {
      return null;
    }
  };
  const loose = lenient(tex) || (repaired !== tex && lenient(repaired));
  if (loose && !loose.includes('katex-error')) return loose;

  if (!displayMode) return null;
  const chunks = splitTopLevel(tex);
  if (chunks.length < 2) return null;
  const rendered = chunks.map((chunk) => {
    const html = renderOne(chunk) || renderOne(repairLatex(chunk));
    return html || `<span class="math-raw">${escapeHtml(chunk)}</span>`;
  });
  const hasRendered = rendered.some((html) => !html.startsWith('<span class="math-raw">'));
  return hasRendered ? rendered.join('<br>') : null;
}

/** 把一段文本切成「普通文本 / 公式」片段 */
/** 模型漏写左定界符时出现「$K_{MM}$、K_{MM}$ 和 $z_M$」，补齐以恢复配对 */
export function repairMissingOpenDollar(text) {
  const dollars = text.match(/(?<!\\)\$/g) || [];
  if (dollars.length % 2 === 0) return text;
  return text.replace(
    /([、，；：\s])([\\A-Za-z][\\A-Za-z0-9_{}^]*)\$(?=\s|[，。、；：）)])/g,
    (_, sep, token) => `${sep}$${token}$`,
  );
}

export function splitMath(text) {
  // 模型偶尔把公式定界符写成 \$...\$（JSON/Markdown 二次转义），先还原
  const source = repairMissingOpenDollar(String(text ?? '').replace(/\\\$/g, '$'));
  const parts = [];
  let last = 0;
  MATH_SPLIT_RE.lastIndex = 0;
  let match;
  while ((match = MATH_SPLIT_RE.exec(source))) {
    if (match.index > last) parts.push({ text: source.slice(last, match.index) });
    const raw = match[0];
    const display = raw.startsWith('$$') || raw.startsWith('\\[');
    const body = raw.startsWith('\\(') || raw.startsWith('\\[') || raw.startsWith('$$')
      ? raw.slice(2, -2)
      : raw.slice(1, -1);
    const spaced = /^\$[ \t]/.test(raw);
    if (looksLikeMoney(body) || (spaced && !MATH_HINT.test(body))) parts.push({ text: raw });
    else parts.push({ math: body, display, raw });
    last = match.index + raw.length;
  }
  if (last < source.length) parts.push({ text: source.slice(last) });
  return parts;
}

const SKIP_TAGS = new Set(['CODE', 'PRE', 'SCRIPT', 'STYLE', 'TEXTAREA', 'SVG']);

function collectTextNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const value = node.nodeValue || '';
      if (!value.includes('$') && !value.includes('\\(') && !value.includes('\\[')) {
        return NodeFilter.FILTER_REJECT;
      }
      const parent = node.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest('.katex, [data-no-math]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

/**
 * 渲染 root 里的公式（就地替换文本节点）。
 * 流式输出时公式可能还没写完：解析失败就保留原文，下一次渲染再试。
 */
export async function renderMathIn(root) {
  if (!root) return;
  const nodes = collectTextNodes(root);
  if (!nodes.length) return;

  const work = [];
  for (const node of nodes) {
    const parts = splitMath(node.nodeValue);
    if (parts.some((part) => part.math)) work.push({ node, parts });
  }
  if (!work.length) return;

  const katex = await loadKatex();
  if (!katex) return; // 离线：保留 LaTeX 原文

  // 首次加载 KaTeX 期间，流式渲染可能已把文本节点换掉；若全部失效，
  // 对当前 DOM 重新扫描一次，否则这批公式会永远停在 LaTeX 原文。
  if (work.every((w) => !w.node.isConnected)) {
    if ((root.__mathRetries || 0) < 3) {
      root.__mathRetries = (root.__mathRetries || 0) + 1;
      await renderMathIn(root);
    }
    return;
  }

  for (const { node, parts } of work) {
    if (!node.isConnected) continue; // 等待加载期间被下一次流式渲染替换了
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (!part.math) {
        frag.appendChild(document.createTextNode(part.text));
        continue;
      }
      const html = renderMathPart(katex, part.math, part.display);
      if (!html) {
        frag.appendChild(document.createTextNode(part.raw));
        continue;
      }
      const holder = document.createElement(part.display ? 'div' : 'span');
      holder.className = part.display ? 'math-display' : 'math-inline';
      holder.innerHTML = html;
      frag.appendChild(holder);
    }
    node.parentNode.replaceChild(frag, node);
  }
}
