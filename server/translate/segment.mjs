/**
 * AI 分段：把一页「候选行」（已预先剔除页眉页脚、表格行、图内短标注、代码/伪代码）交给大模型，
 * 让它只切正文 body、图注/表题 caption、章节标题 heading，并把独立公式 formula 与残留噪声 skip 单独标出。
 * 原文由前端按行号拼装，模型无法改写内容；输出不合法或整页异常合并时回退到规则切分。
 */

import crypto from 'node:crypto';

import * as store from './cache.mjs';
import { chatComplete, normalizeConfig } from './translate.mjs';

/* AI 分段结果按页缓存在 SQLite 的 segments 表（segv3：只切正文/图注的新协议） */
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const MODEL_KINDS = new Set(['body', 'caption', 'heading', 'formula', 'skip']);

const SYSTEM_PROMPT = `你在做学术论文 PDF 的正文与图注提取。输入是一页论文剔除页眉页脚、表格行列、图内短标签、代码/伪代码后剩下的候选文本行，里面仍可能混有少量残留噪声。

输入每行格式：序号|栏|字号|特征|文本
- 序号：从 1 开始的连续整数，你输出的 from/to 必须使用这里的序号。
- 栏：L=左栏，R=右栏，W=通栏。不同栏的行绝不能合并到同一段。
- 特征（逗号分隔，- 表示无）：
  I=行首缩进（新自然段常见起点）；G=与上一行垂直间距偏大（新段/新块起点）；
  J=原始行号跳跃，本行与上一候选行之间隔着公式、表格、插图或代码等非正文内容；
  H=接近满栏宽的齐行（正文段落典型行）；N=较窄的短行（可能是残留标签或标题）；
  M=一行内有多处大空白；F=疑似数学公式；B=粗体（标题常见）；E=紧贴页面顶部或底部边缘。

类型 type 只能是下面五种之一：
- body：正文段落（摘要正文、完整论述句、自然段、列表项）。只有语义连贯的正文句子才能合并成 body。
- caption：图注（Figure / Fig. N 开头的图说明）和表题标题句（Table N 开头的标题行本身）。多行图注合并成一组 caption，但严禁把后面的图内坐标轴刻度、图例、节点短标签并进来；表格内容不属于 caption。
- heading：正文的章节标题（如 Abstract、1 Introduction、3.2 Method）。
- formula：独立成行的数学公式。不要并进正文 body。
- skip：一切不属于上述类别的残留噪声：页眉页脚页码、DOI/版权/arXiv 戳记、作者单位/基金/邮箱脚注、图内坐标轴/图例/节点/箭头文字、流程图文字、表格单元格与数字行、伪代码/算法步骤/代码行、页边批注。

规则：
1. 只能按顺序合并相邻行，严禁跨栏合并（L 与 R、W 与 L/R 不并）；严禁把 heading 或 caption 与 body 混成一段；
2. 遇到 J 特征说明中间隔了非正文内容：只有前后确属同一句话的上下半句才可放在同一个 body（前端会自动剔除中间跳过行），否则断开；
3. 正文断段线索：上一行以句末标点结束且下一行带 I 缩进、出现 G 大间距、栏位变化、标题/图注起始，都应另起新组，不要把多个自然段硬揉成一个超长 body；
4. 图注 caption 只框图注文字本身，后面紧跟的图内短标签行标 skip；
5. 拿不准的短标签、孤立碎片、疑似图表/代码内容，宁可标 skip 也不要塞进 body 污染正文；
6. from、to 为闭区间序号，不重叠、不越界；只输出紧凑的单行 JSON（不要 markdown 代码块、不要换行缩进、不要思考过程或解释）。

输出格式：{"groups":[{"from":1,"to":4,"type":"body"},{"from":5,"to":5,"type":"formula"},{"from":6,"to":7,"type":"skip"}]}`;

function buildUserPrompt(lines, columns) {
  // 估算各栏正文左边界，用来计算首行缩进特征
  const marginByCol = new Map();
  for (const l of lines) {
    const c = l.col || 'W';
    const arr = marginByCol.get(c) || [];
    arr.push(Number(l.x0) || 0);
    marginByCol.set(c, arr);
  }
  const marginMode = new Map();
  for (const [c, arr] of marginByCol) {
    const buckets = new Map();
    for (const x of arr) {
      const k = Math.round(x / 3) * 3;
      buckets.set(k, (buckets.get(k) || 0) + 1);
    }
    let bestK = arr[0] || 0;
    let bestN = -1;
    for (const [k, n] of buckets) if (n > bestN) { bestN = n; bestK = k; }
    marginMode.set(c, bestK);
  }

  const body = lines
    .map((l, idx) => {
      const col = l.col || (columns === 1 ? 'W' : 'L');
      const size = Number(l.size) || 10;
      const tags = [];
      if ((Number(l.x0) || 0) - (marginMode.get(col) || 0) > 0.55 * size) tags.push('I');
      const prev = idx > 0 ? lines[idx - 1] : null;
      if (prev) {
        const prevBase = (Number(prev.yBottom) || 0) + 0.24 * (Number(prev.size) || size);
        const curBase = (Number(l.yTop) || 0) - 0.78 * size;
        const vGap = prevBase - curBase;
        if (vGap > size * 0.62 && vGap < size * 3) tags.push('G');
        // 原始页内行号跳跃：候选行之间隔了被本地预剔除的非正文块
        const prevOrig = Number(prev.i) || 0;
        const curOrig = Number(l.i) || 0;
        if (prevOrig > 0 && curOrig > prevOrig + 1) tags.push('J');
      }
      if (l.wRatio != null && Number(l.wRatio) >= 0.85) tags.push('H');
      if (l.wRatio != null && Number(l.wRatio) < 0.5) tags.push('N');
      if (Number(l.gaps) >= 2) tags.push('M');
      if (l.bold) tags.push('B');
      if (l.yTopRatio != null && (Number(l.yTopRatio) > 0.92 || Number(l.yTopRatio) < 0.08)) tags.push('E');
      const txt = String(l.text).slice(0, 200);
      const strong = (txt.match(/[=+−×÷<>≤≥∈∑∫√±≈≠]/g) || []).length;
      const words3 = (txt.match(/[A-Za-z]{3,}/g) || []).length;
      if (strong >= 2 && words3 === 0) tags.push('F');
      return `${idx + 1}|${col}|${l.size}|${tags.join(',') || '-'}|${txt}`;
    })
    .join('\n');
  return `共 ${lines.length} 行候选行，${columns === 2 ? '双栏' : '单栏'}。\n\n${body}`;
}

/** 从模型输出里抠出分组 JSON（兼容代码围栏、前言、尾逗号） */
function extractCandidates(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const cleaned = raw.replace(/,\s*([}\]])/g, '$1');
  const candidates = [];
  const tryParse = (str) => {
    if (!str) return;
    try {
      candidates.push(JSON.parse(str));
    } catch {}
  };

  tryParse(cleaned);
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) tryParse(fence[1].trim());

  const aS = cleaned.indexOf('[');
  const aE = cleaned.lastIndexOf(']');
  if (aS >= 0 && aE > aS) tryParse(cleaned.slice(aS, aE + 1));

  const oS = cleaned.indexOf('{');
  const oE = cleaned.lastIndexOf('}');
  if (oS >= 0 && oE > oS) tryParse(cleaned.slice(oS, oE + 1));

  const objs = cleaned.match(/\{[^{}]*?"from"[^{}]*?\}/g);
  if (objs && objs.length) {
    const arr = [];
    for (const o of objs) {
      try {
        arr.push(JSON.parse(o));
      } catch {}
    }
    if (arr.length) candidates.push(arr);
  }
  return candidates;
}

function normalizeGroups(text, n) {
  if (!n || n < 1) return null;
  for (const c of extractCandidates(text)) {
    const arr = Array.isArray(c) ? c : c && Array.isArray(c.groups) ? c.groups : null;
    if (!arr || !arr.length) continue;
    const groups = normalizeRanges(arr, n);
    if (groups) return groups;
  }
  return null;
}

/**
 * 规范化 from/to（基于候选行 1..n 序号）：
 * - 模型 type 白名单之外的类型一律按 skip 处理（绝不再默认改成 body，防止噪声被误翻）；
 * - 模型显式返回的 skip 区间保留为 skip；
 * - 模型漏掉的缝隙区间标为 auto（前端用本地规则合并成正文兜底，避免模型漏序号导致丢句子）。
 */
function normalizeRanges(arr, n) {
  const valid = [];
  for (const g of arr) {
    const from = Math.round(Number(g?.from));
    const to = Math.round(Number(g?.to));
    if (!isFinite(from) || !isFinite(to)) continue;
    const a = Math.max(1, Math.min(from, n));
    const b = Math.max(1, Math.min(to, n));
    if (b < a) continue;
    const type = MODEL_KINDS.has(g?.type) ? g.type : 'skip';
    valid.push({ from: a, to: b, type });
  }
  if (!valid.length) return null;

  valid.sort((x, y) => x.from - y.from || x.to - y.to);

  const groups = [];
  let cursor = 1;
  for (const g of valid) {
    if (g.to < cursor) continue;
    if (g.from > cursor) groups.push({ from: cursor, to: g.from - 1, type: 'auto' });
    groups.push({ from: Math.max(g.from, cursor), to: g.to, type: g.type });
    cursor = g.to + 1;
  }
  if (cursor <= n) groups.push({ from: cursor, to: n, type: 'auto' });

  // 明显不合理的输出：整页坍缩塞进 1~2 个超大 body -> 判失败交回本地规则切分
  //（注意：按候选总行数比例判断，密页正常切成多个自然段时非 skip 行数超 65 是完全正常的）
  const bodyLines = groups.filter((g) => g.type === 'body').reduce((s, g) => s + (g.to - g.from + 1), 0);
  const bodyGroupCount = groups.filter((g) => g.type === 'body').length;
  if (n >= 24 && bodyLines > n * 0.88 && bodyGroupCount <= 2) return null;

  return groups;
}

async function segmentPage({ lines, columns = 2 }, rawCfg) {
  if (!Array.isArray(lines) || !lines.length) {
    throw Object.assign(new Error('缺少待分段的文本行'), { status: 400, code: 'no_lines' });
  }
  if (lines.length > 400) {
    throw Object.assign(new Error('单页候选行数异常（>400），已跳过 AI 分段'), { status: 400, code: 'too_many_lines' });
  }

  const cfg = normalizeConfig(rawCfg);
  const key = sha1(
    `segv3|${cfg.provider}|${cfg.model}|${columns}|${lines.length}|${lines.map((l) => l.text).join(' || ')}`
  );

  const hit = store.getSegment(key);
  if (hit) return { groups: hit, cached: true };

  const maxTokens = Math.min(16384, Math.max(4096, lines.length * 120));
  const raw = await chatComplete({
    system: SYSTEM_PROMPT,
    user: buildUserPrompt(lines, columns),
    cfg,
    maxTokens,
    validate: (txt) => Boolean(normalizeGroups(txt, lines.length)),
  });

  const groups = normalizeGroups(raw, lines.length);
  if (!groups) {
    const peek = String(raw || '').replace(/\s+/g, ' ').slice(0, 160);
    throw Object.assign(new Error(`模型返回的分段结果无法解析：${peek || '(空响应)'}`), {
      status: 502,
      code: 'bad_segments',
      retryable: true,
    });
  }

  store.setSegment(key, groups);
  return { groups, cached: false };
}

export { segmentPage, normalizeGroups, buildUserPrompt };
