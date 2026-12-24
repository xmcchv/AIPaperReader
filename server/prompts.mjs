/**
 * 提示词集中管理。
 * 精读产出两阶段：
 *   1) 流式 Markdown 精读（给人看的正文，小节标题固定，前端按 ## 切成卡片）
 *   2) 结构化 JSON（给图解与概念卡用的机读数据）
 *
 * 全部提示词与正文长度上限都可在设置页自定义；未自定义时使用 DEFAULT_PROMPTS。
 * 模板使用 {{key}} 占位符，例如 {{title}}、{{paper}}、{{reading}}。
 */

export const READING_SECTIONS = [
  '一句话结论',
  '要解决的问题',
  '核心方法',
  '关键创新',
  '实验与结论',
  '局限与可延伸',
  '精读要点',
];

export const DEFAULT_PROMPTS = {
  reading_system: `你是一位顶级论文精读导师，擅长把晦涩的论文讲成"每一步为什么这么做"。
要求：
- 中文输出，术语保留英文原文并在首次出现时用一句话解释。
- 只依据给定论文内容，不要编造论文里没有的实验数字、数据集或结论；不确定就说"论文未明确说明"。
- 先给结论再给推理，避免空话套话，不要复述摘要。
- 数学公式用 LaTeX：行内 $...$，独立公式 $$...$$（界面会用 KaTeX 渲染），不要用纯 Unicode 拼公式；上下标必须带花括号（如 Q^{*}、x_{i}），矩阵用 \begin{bmatrix}...\end{bmatrix} 并保证 \begin/\end 配对。
- 正文里若出现"…（原文较长，此处为等距节选）…"或"…（超出本次输入上限，尾部内容未送入模型）…"标记，表示原文过长、有部分未展示。请基于可见内容分析，对未展示的部分说明"需查论文原文对应章节"；**不要**据此断言"论文未明确说明""方法细节被省略"或"正文被截断"。`,

  reading_user: `论文标题：{{title}}

请按下面的固定小节精读这篇论文。**必须**使用以下 7 个二级标题，顺序不要变，标题文字与下面完全一致：

## 一句话结论
（1-2 句，说清这篇论文做了什么、凭什么是它）

## 要解决的问题
（它针对的具体痛点，以及已有方案为什么不够）

## 核心方法
（逐步拆解方法的每一环：输入是什么、每一步在做什么、为什么这样做。可以用有序列表）

## 关键创新
（相对已有工作的真正差异点，2-4 条；不要写成"提出了一个框架"这种空话）

## 实验与结论
（数据集/基线/关键指标，只写论文里出现的数字；若论文没给就说明）

## 局限与可延伸
（作者承认的与你看出的局限各列几条，再给 2-3 个可以接着做的方向）

## 精读要点
（3-6 条要点，每条一句话，是读者合上论文后应该记住的东西）

论文正文：
"""
{{paper}}
"""`,

  structure_system: '你是一个严谨的论文结构化抽取器，只输出合法 JSON，绝不输出 JSON 之外的任何字符。',

  structure_user: `下面是一篇论文的正文与已有的精读笔记。请输出**严格 JSON**（第一个字符就是 {，不要 markdown 代码块，不要注释）：

{
  "title": "论文标题的简洁版本",
  "one_liner": "一句话结论",
  "tags": ["领域/方法标签", "..."],
  "concepts": [
    { "name": "关键概念（中文）", "explain": "一句话解释（不超过 40 字）", "terms": ["论文原文里的英文术语", "缩写"] }
  ],
  "claims": [
    { "label": "核心贡献", "text": "一句话" }
  ],
  "diagram": {
    "title": "方法总览",
    "nodes": [
      { "id": "n1", "label": "节点名（不超过 12 字）", "detail": "这个环节的一句话说明", "kind": "input", "sectionRef": "2" }
    ],
    "edges": [
      { "from": "n1", "to": "n2", "label": "箭头上的短说明" }
    ]
  }
}

约束：
- concepts 给 4-8 个；claims 给 2-4 条；tags 给 2-5 个。
- concepts[].terms：1-3 个**在论文原文里逐字出现**的检索词（英文术语或缩写，保留原文大小写），用于在 PDF 原文中定位；不要放中文翻译，没有把握就留空数组。
- diagram.kind 只能取 input / process / data / output 之一。
- diagram.nodes 给 4-9 个，必须覆盖"输入 → 关键处理环节 → 输出/结果"的完整链路，节点之间用 edges 连成有向图，不要出现孤立节点。
- diagram.nodes[].id 用 n1..n9；edges 里只允许引用已存在的 id。
- diagram.nodes[].sectionRef：填这个环节对应论文正文的章节编号（见下方章节列表），没有把握就留空字符串。
- 所有文案用中文（专有名词保留英文）。

论文标题：{{title}}

论文正文：
"""
{{paper}}
"""

已有精读笔记：
"""
{{reading}}
"""

论文章节列表（sectionRef 填这里的编号）：
{{sections}}`,

  outline_system: '你是论文目录整理器，只输出严格 JSON 数组，不要代码块、不要注释、不要多余文字。',

  outline_user: `下面是论文里规则识别出的章节标题候选。请为每个候选判断：
- level：层级（1=一级节，2=子节，3=更细）；编号如 3.2 表示 level 2。
- title：规范化后的中文或英文标题（去掉编号，不超过 30 字）。
- summary：这一节大意的一句话（不超过 40 字）；看不出就留空字符串。
- id：**必须原样返回给定的 id**，不要改、不要排序、不要增删条目。

严格输出 JSON 数组，格式：[{"id":"h0","level":1,"title":"引言","summary":"说明研究背景与问题"}]

候选列表：
{{headings}}`,

  ask_system: `{{base}}
现在进入追问模式：回答要短、准，能用例子就用例子，控制在 300 字内。{{tail}}`,

  ask_web_tail: '允许联网补充论文之外的信息：引用论文事实时在句末标注来源标记（如 [§核心方法]），引用网络信息时标注 [网络]。标记一律用英文方括号 []，不要用中文【】。两类来源不要混为一谈；论文没写且网络也没查到的，直接说"不清楚"。',

  ask_local_tail: '只依据下面带来源标记的材料作答：引用论文事实时在句末标注（如 [§核心方法]、[原文段落]）。标记一律用英文方括号 []，不要用中文【】。不要编造；材料不足时说"论文未明确说明"。',

  summary_system: '你是一个严谨的论文报告编辑，只输出合法 JSON，绝不输出 JSON 之外的任何字符。',

  summary_user: `下面是一篇论文的精读笔记{{qa}}。请输出**严格 JSON**（第一个字符就是 {，不要 markdown 代码块，不要注释）：

{
  "digest": "一页执行摘要：5-7 行 markdown 列表，每行一句，覆盖 研究问题 / 方法核心 / 关键结果 / 局限 / 可延伸方向",
  "qa_highlights": [
    { "question": "追问的问题（可压缩成一句话）", "takeaway": "回答的核心结论，一句话" }
  ]
}

约束：
- digest 用中文，总长不超过 260 字；只依据给定内容，不要编造数字或结论。
- qa_highlights 覆盖所有有实质回答的追问，最多 8 条；没有追问就给空数组 []。
- 每条 takeaway 不超过 60 字，直接给结论，不要写"作者认为"。
- 公式用 LaTeX：行内 $...$，独立公式 $$...$$。

论文标题：{{title}}

精读笔记：
"""
{{reading}}
"""
{{qa_block}}

论文正文节选（用于核对事实）：
"""
{{paper}}
"""`,

  /** 送入模型的正文范围：至结论（剔除参考文献与附录） / 全文 */
  paper_scope: 'through_conclusion',
  /** 正文超长处理：连续全文（超限提示） / 等距节选（省 token） */
  overflow_mode: 'continuous',
  /** 送入精读提示词的正文上限（字符） */
  trim_limit: 160000,
  /** 送入结构化抽取提示词的正文上限（字符） */
  structure_trim_limit: 160000,
  /** 送入报告摘要提示词的正文上限（字符） */
  summary_trim_limit: 6000,
};

/** 设置页展示用的字段元信息；顺序即界面顺序 */
export const PROMPT_FIELDS = [
  { key: 'reading_system', label: '精读 · System 提示词', type: 'textarea', rows: 7 },
  { key: 'reading_user', label: '精读 · User 模板', type: 'textarea', rows: 10, hint: '可用占位符：{{title}}、{{paper}}' },
  { key: 'structure_system', label: '结构化抽取 · System 提示词', type: 'textarea', rows: 2 },
  { key: 'structure_user', label: '结构化抽取 · User 模板', type: 'textarea', rows: 8, hint: '可用占位符：{{title}}、{{paper}}、{{reading}}、{{sections}}' },
  { key: 'outline_system', label: '目录整理 · System 提示词', type: 'textarea', rows: 2 },
  { key: 'outline_user', label: '目录整理 · User 模板', type: 'textarea', rows: 6, hint: '可用占位符：{{headings}}' },
  { key: 'ask_system', label: '追问 · System 模板', type: 'textarea', rows: 3, hint: '可用占位符：{{base}}、{{tail}}' },
  { key: 'ask_web_tail', label: '追问 · 联网补充约束', type: 'textarea', rows: 3 },
  { key: 'ask_local_tail', label: '追问 · 仅论文模式约束', type: 'textarea', rows: 3 },
  { key: 'summary_system', label: '报告摘要 · System 提示词', type: 'textarea', rows: 2 },
  { key: 'summary_user', label: '报告摘要 · User 模板', type: 'textarea', rows: 8, hint: '可用占位符：{{title}}、{{reading}}、{{qa}}、{{qa_block}}、{{paper}}' },
  {
    key: 'paper_scope',
    label: '送入模型的正文范围',
    type: 'select',
    options: [
      { value: 'through_conclusion', label: '至结论（剔除参考文献与附录）' },
      { value: 'all', label: '全文（含参考文献与附录）' },
    ],
    hint: '仅影响送给 AI 的文本；论文库与 PDF 原文保持完整',
  },
  {
    key: 'overflow_mode',
    label: '正文超长处理',
    type: 'select',
    options: [
      { value: 'continuous', label: '连续全文（超限提示）' },
      { value: 'sample', label: '等距节选（省 token）' },
    ],
    hint: '连续全文模式下超出上限会截断尾部并明确提示，不做静默抽样',
  },
  { key: 'trim_limit', label: '精读正文上限（字符）', type: 'number', min: 4000, max: 200000 },
  { key: 'structure_trim_limit', label: '结构化正文上限（字符）', type: 'number', min: 4000, max: 200000 },
  { key: 'summary_trim_limit', label: '摘要核对正文上限（字符）', type: 'number', min: 1000, max: 40000 },
];

const TEXT_KEYS = new Set(PROMPT_FIELDS.filter((f) => f.type === 'textarea').map((f) => f.key));
const MAX_TEXT_LEN = 30000;

/** 只保留已知字段，文本限长、数值限范围，避免误填把上下文撑爆 */
export function normalizePrompts(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const out = {};
  for (const field of PROMPT_FIELDS) {
    const value = patch[field.key];
    if (value === undefined || value === null) continue;
    if (field.type === 'select') {
      if (typeof value === 'string' && field.options?.some((opt) => opt.value === value)) {
        out[field.key] = value;
      }
    } else if (TEXT_KEYS.has(field.key)) {
      if (typeof value !== 'string') continue;
      const normalized = value.replace(/\r\n/g, '\n');
      if (normalized.length > MAX_TEXT_LEN) {
        throw new Error(`提示词「${field.label}」超过 ${MAX_TEXT_LEN} 字符上限`);
      }
      out[field.key] = normalized;
    } else if (typeof value === 'number' || /^\d+$/.test(String(value).trim())) {
      const num = Number(value);
      if (Number.isFinite(num)) {
        out[field.key] = Math.max(field.min, Math.min(field.max, Math.round(num)));
      }
    }
  }
  return out;
}

let customPrompts = {};

/** 由配置层在加载 / 保存后同步；传空对象即恢复全部默认提示词 */
export function setPrompts(patch = {}) {
  customPrompts = normalizePrompts(patch);
  return getPrompts();
}

export function getPrompts() {
  return { ...DEFAULT_PROMPTS, ...customPrompts };
}

/** 把 {{key}} 占位符替换为实际内容 */
function fill(template, vars) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : match
  ));
}

const TRIM_NOTE = '\n\n…（原文较长，此处为等距节选；未展示的中间部分请查论文原文）…\n\n';
const TRIM_SAMPLES = 8;
const OVERFLOW_NOTE = '\n\n…（超出本次输入上限，尾部内容未送入模型；可在设置页调大精读正文上限或切换长上下文模型）…';

/** 独立成行的结论标题（允许节号、罗马数字、markdown 前缀） */
const CONCLUSION_RE = /^(?:#{1,6}\s*)?(?:(?:\d{1,2}(?:\.\d{1,2})*|[IVXLCDM]{1,5})\.?\s*)?(?:conclusions?|concluding\s+remarks?|final\s+remarks?|结论|总结|结论与展望|结论与未来工作|总结与展望|结语)(?:\s*[:：])?$/i;
/** 结论之后应停止的尾部章节标题 */
const TAIL_STOP_RE = /^(?:#{1,6}\s*)?(?:(?:\d{1,2}(?:\.\d{1,2})*|[IVXLCDM]{1,5})\.?\s*)?(?:references?|bibliography|references\s+and\s+notes|参考文献|appendix(?:es)?(?:\s+[A-Z])?|附录|supplementary(?:\s+material)?|补充材料|acknowledg(?:e)?ments?|致谢)(?:\s*[:：])?$/i;
/** 参考文献条目起始行（连续出现时作为无标题参考段的兜底信号） */
const REF_LINE_RE = /^\s*(?:\[\d+\]|\[[A-Z][a-z]+\s+et\s+al\.?|\(\s*[A-Z][a-z]+(?:\s+et\s+al\.?)?,?\s+\d{4}[a-z]?\s*\)|\d+\.\s+[A-Z][a-z]+\s+[A-Z][a-z]+)/;

/**
 * 把论文正文裁到结论章节结束（含结论），剔除其后的参考文献与附录。
 * 只作用于送入模型的文本，不修改论文库与 PDF 原文，避免影响段落锚点与追问定位。
 */
export function cutToConclusion(text) {
  const body = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!body) return '';
  const lines = body.split('\n');
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const conclusions = [];
  const stops = [];
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (!s || s.length > 80 || /[。.;；]$/.test(s)) continue;
    if (CONCLUSION_RE.test(s) && starts[i] >= body.length * 0.3) conclusions.push(starts[i]);
    if (TAIL_STOP_RE.test(s)) stops.push(starts[i]);
  }
  // 无标题的参考文献块：结论之后连续 3 行参考文献格式即停止
  const refCutFrom = (from) => {
    const idx = starts.findIndex((p) => p >= from);
    if (idx < 0) return -1;
    let run = 0;
    for (let i = idx; i < lines.length; i += 1) {
      if (REF_LINE_RE.test(lines[i])) {
        run += 1;
        if (run === 3) return starts[i - 2];
      } else {
        run = 0;
      }
    }
    return -1;
  };
  const from = conclusions.length ? conclusions[conclusions.length - 1] : 0;
  const stop = stops.find((pos) => pos >= from) ?? (conclusions.length ? refCutFrom(from) : -1);
  return body.slice(0, stop >= 0 ? stop : body.length).trim();
}

/** 长度控制：默认连续保留，超限显式标注；等距采样作为可选省 token 模式 */
function applyLimit(body, limit, mode) {
  const cap = Math.max(1000, Number(limit) || DEFAULT_PROMPTS.trim_limit);
  if (body.length <= cap) return { text: body, truncated: false, overflowChars: 0, mode };
  if (mode === 'sample') {
    const noteLen = TRIM_NOTE.length * (TRIM_SAMPLES - 1);
    const perSample = Math.max(200, Math.floor((cap - noteLen) / TRIM_SAMPLES));
    const step = (body.length - perSample) / (TRIM_SAMPLES - 1);
    const pieces = [];
    for (let i = 0; i < TRIM_SAMPLES; i += 1) {
      let start = Math.round(i * step);
      if (i > 0) {
        const nl = body.indexOf('\n', start);
        if (nl >= 0 && nl - start <= 400) start = nl + 1;
      }
      const piece = body.slice(start, start + perSample).trim();
      if (piece) pieces.push(piece);
    }
    return { text: pieces.join(TRIM_NOTE), truncated: true, overflowChars: body.length - cap, mode };
  }
  const keep = Math.max(0, cap - OVERFLOW_NOTE.length);
  return {
    text: `${body.slice(0, keep).trimEnd()}${OVERFLOW_NOTE}`,
    truncated: true,
    overflowChars: Math.max(0, body.length - keep),
    mode,
  };
}

/** 组装送模型的正文：先按范围裁到结论，再按连续/采样策略控制长度 */
export function preparePaperBody(text, {
  scope = getPrompts().paper_scope,
  limit = getPrompts().trim_limit,
  mode = getPrompts().overflow_mode,
} = {}) {
  const source = String(text || '').replace(/\r\n/g, '\n').trim();
  const bounded = scope === 'through_conclusion' ? cutToConclusion(source) : source;
  return {
    ...applyLimit(bounded, limit, mode),
    sourceLength: source.length,
    boundedLength: bounded.length,
    scope,
    limit,
  };
}

/** 纯长度控制，保留旧签名供调用方与测试使用 */
export function trimPaper(text, limit = getPrompts().trim_limit, mode = getPrompts().overflow_mode) {
  const body = String(text || '').replace(/\r\n/g, '\n').trim();
  return applyLimit(body, limit, mode).text;
}

export function readingMessages(paper, { title = '' } = {}) {
  const p = getPrompts();
  const body = preparePaperBody(paper, { scope: p.paper_scope, limit: p.trim_limit, mode: p.overflow_mode });
  const user = fill(p.reading_user, { title: title || '（未提供）', paper: body.text });
  return [
    { role: 'system', content: p.reading_system },
    { role: 'user', content: user },
  ];
}

export function structureMessages(paper, reading = '', { title = '', sections = [] } = {}) {
  const p = getPrompts();
  const sectionList = sections.length
    ? sections.map((s) => `${s.number || '-'} ${s.title}${s.summary ? `：${s.summary}` : ''}`).join('\n')
    : '（未解析出章节，sectionRef 留空）';
  const body = preparePaperBody(paper, {
    scope: p.paper_scope,
    limit: p.structure_trim_limit,
    mode: p.overflow_mode,
  });
  const user = fill(p.structure_user, {
    title: title || '（未提供）',
    paper: body.text,
    reading: String(reading || '').slice(0, 6000),
    sections: sectionList,
  });
  return [
    { role: 'system', content: p.structure_system },
    { role: 'user', content: user },
  ];
}

/**
 * 章节整理：只对规则层给出的标题候选做判断，不接触正文与段落索引。
 * 返回数组里的 id 必须原样带回，服务端据此映射回已算好的段落区间。
 */
export function outlineMessages(headings) {
  const p = getPrompts();
  return [
    { role: 'system', content: p.outline_system },
    { role: 'user', content: fill(p.outline_user, { headings: JSON.stringify(headings) }) },
  ];
}

/**
 * 追问消息。上下文由 context.mjs 的 buildAskContext() 组装后传入，
 * 这里只负责按联网开关切换 system 约束——两类来源不能混为一谈。
 */
export function askMessages(contextBlock, { question, webSearch = false } = {}) {
  const p = getPrompts();
  return [
    {
      role: 'system',
      content: fill(p.ask_system, {
        base: p.reading_system,
        tail: webSearch ? p.ask_web_tail : p.ask_local_tail,
      }),
    },
    { role: 'user', content: String(contextBlock || `用户问题：${question || ''}`) },
  ];
}

/**
 * 导出报告用的「一页速览 + 追问总结」。
 * 一次调用同时产出两样东西：报告开头的执行摘要，以及追问区顶部的要点归纳。
 */
export function summaryMessages(paper, { title = '', reading = '', askThread = [] } = {}) {
  const p = getPrompts();
  const qa = (Array.isArray(askThread) ? askThread : [])
    .filter((m) => m && String(m.text || '').trim() && String(m.text).trim() !== '…')
    .slice(-12)
    .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${String(m.text).trim().slice(0, 700)}`)
    .join('\n');

  // 摘要核对只需少量原文证据，沿用等距采样保证覆盖头/中/尾，不受连续全文上限影响
  const body = preparePaperBody(paper, {
    scope: p.paper_scope,
    limit: p.summary_trim_limit,
    mode: 'sample',
  });
  const user = fill(p.summary_user, {
    qa: qa ? '和追问记录' : '',
    title: title || '（未提供）',
    reading: String(reading || '').slice(0, 12000),
    qa_block: qa ? `\n追问记录：\n"""\n${qa}\n"""` : '',
    paper: body.text,
  });
  return [
    { role: 'system', content: p.summary_system },
    { role: 'user', content: user },
  ];
}
