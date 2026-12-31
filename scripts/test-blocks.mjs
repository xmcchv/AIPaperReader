/**
 * PDF 切块与公式/特殊样式处理单元测试（纯 Node 运行 public/blocks.js，不访问网络、不触碰真实库）。
 *
 * 覆盖：
 *  1. 数学斜体 Unicode / 连字 / Word Symbol 私有区项目符号归一化
 *  2. 上下标吸附：不拆成独立碎行、不抬高主行基线
 *  3. 公式判定精确性：et al. (2023)、(a) 不再误判；真公式可识别
 *  4. 跨公式断句接回：多 spans、文本不含公式、行区间互不重叠完整覆盖
 *  5. 双栏混排通栏图注：不拦腰插入左栏序列，左/右栏行号区间各自连续
 *  6. 表格多列大间隙行归入 annotation，不混进正文段落
 *  7. 紧凑列表项各自成段，不揉成一坨
 *  8. 跨页重复页眉页脚剔除与跨页断句续接（extractDocumentBlocks）
 */
import assert from 'node:assert/strict';
import {
  extractPageBlocks,
  extractPageLines,
  extractDocumentBlocks,
  buildBlocksFromSpans,
  dropRunningHeaders,
  isFormulaLike,
  lineIsFormula,
  buildBlocksFromAiGroups,
} from '../public/blocks.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed}. ${name}`);
}

/** 构造 pdf.js textContent item（水平书写，坐标原点左下） */
function item(str, { x = 50, base = 700, size = 10, font = 'NimbusRom-Regular', width } = {}) {

  const w = width != null ? width : str.length * size * 0.48;
  return {
    str,
    transform: [size, 0, 0, size, x, base],
    width: w,
    height: size,
    fontName: font,
  };
}

/** 把一行按单词拆成多个字形 item（模拟真实 PDF 按词/按段吐字形），wordSpace 为词间额外空隙 */
function lineItems(text, { x = 50, base = 700, size = 10, wordSpace = 4, widthPerChar, font } = {}) {
  const out = [];
  let cx = x;
  const parts = text.split(' ');
  for (let i = 0; i < parts.length; i++) {
    const word = parts[i];
    if (!word) continue;
    const w = widthPerChar != null ? word.length * widthPerChar : word.length * size * 0.46;
    out.push(item(word, { x: cx, base, size, font, width: w }));
    cx += w + (i < parts.length - 1 ? wordSpace : 0);
  }
  return out;
}

function tc(items) {
  return { items };
}

await test('数学斜体、连字与私有区项目符号归一化', () => {
  // 数学斜体 𝐿 / 𝑥，加一条带连字 ﬁ 和 Word Symbol bullet 的行
  const res = extractPageBlocks(
    tc([
      item('', { x: 50, base: 720, size: 10 }), // U+F0B7 Symbol bullet
      item('𝐿', { x: 66, base: 720, size: 10 }), // U+1D43F 数学粗体 L
      item('=', { x: 75, base: 720, size: 10 }),
      item('𝑥', { x: 84, base: 720, size: 10 }), // U+1D465 数学斜体 x
      item('+', { x: 95, base: 720, size: 10 }),
      item('1', { x: 105, base: 720, size: 10 }),
      ...lineItems('Configuration allows efficient fine tuning of networks', { x: 50, base: 680 }),
      item('𝑔', { x: 50, base: 664, size: 10, width: 6 }),
      ...lineItems('hidden states in transformer models effectively', { x: 64, base: 664 }),
    ]),
    612,
    792,
  );
  const allText = res.blocks.map((b) => b.text).join('\n');
  assert(allText.includes('•'), `Symbol bullet 应还原为 •：${allText}`);
  assert(/L\s*=\s*x/.test(allText), `数学字母应归一化成 L 与 x：${allText}`);
  assert(!/[\uE000-\uF8FF]/.test(allText), '正文里不应残留私有区乱码');
});

await test('上下标吸附到主行，不拆成独立碎行也不抬高基线基准', () => {
  const rows = [];
  // 多行正文确定主字号 10pt
  for (let i = 0; i < 6; i++) {
    rows.push(...lineItems(`Line ${i + 1} describes the network architecture and training procedure clearly`, { x: 50, base: 740 - i * 14 }));
  }
  // 公式行：E + 上标 mc2 + 下标 i 的混排
  const by = 560;
  rows.push(
    item('E', { x: 180, base: by, size: 11, width: 8 }),
    item('i', { x: 189, base: by - 3.5, size: 7, width: 3 }),
    item('=', { x: 196, base: by, size: 11, width: 8 }),
    item('m', { x: 208, base: by, size: 11, width: 9 }),
    item('c', { x: 218, base: by, size: 11, width: 7 }),
    item('2', { x: 225, base: by + 4.5, size: 7, width: 4 }), // 上标 2
    item('+', { x: 236, base: by, size: 11, width: 8 }),
    item('b', { x: 248, base: by, size: 11, width: 8 }),
    item('k', { x: 257, base: by - 3.5, size: 7, width: 4 }), // 下标 k
  );
  for (let i = 0; i < 4; i++) {
    rows.push(...lineItems(`Further details about optimization settings are given in section two`, { x: 50, base: 535 - i * 14 }));
  }
  const lr = extractPageLines(tc(rows), 612, 792);
  const eqLine = lr.lines.find((l) => l.text.includes('E') && l.text.includes('m'));
  assert(eqLine, `公式行应存在：${JSON.stringify(lr.lines.map((l) => l.text))}`);
  assert(!lr.lines.some((l) => l.text.trim() === '2' || l.text.trim() === 'k'), '上下标不应成为孤立行');
  assert(eqLine.text.includes('^2') || eqLine.text.includes('2'), `上标应标记在行内：${eqLine.text}`);
});

await test('公式判定区分真公式与括号引用/子图标签', () => {
  assert.equal(isFormulaLike('et al. (2023)'), false, 'et al. (2023) 不是公式');
  assert.equal(isFormulaLike('(a)'), false, '(a) 不是公式');
  assert.equal(isFormulaLike('Figure 3'), false, 'Figure 3 不是公式');
  assert.equal(isFormulaLike('where x is the input'), false, '含 where 正文短句不是公式');
  assert.equal(isFormulaLike('x + y = z'), true, 'x + y = z 是公式');
  assert.equal(lineIsFormula('L = E + b', 10), true);
  assert.equal(lineIsFormula('Theorem 1 holds for all', 10), false, '含 Theorem 单词的行按正文处理');
});

await test('跨公式断句接回成多 spans 段，公式文本不混入正文且行区间不相交', () => {
  const items = [];
  const para1 = [
    "The proposed encoder architecture converts raw input token sequences into rich contextual representations",
    "with respect to the surrounding document context and positional embeddings for each individual token",
  ];
  para1.forEach((t, i) => items.push(...lineItems(t, { x: 50, base: 700 - i * 14, wordSpace: 3.6 })));
  // 独立公式行（短于栏宽、居中、无英文单词、含强运算符）
  items.push(item("H = W X + b", { x: 225, base: 664, size: 11, width: 60 }));
  const para2 = [
    "where each projection matrix is initialized randomly before training begins on the target data samples",
    "drawn from a stationary empirical distribution for optimization.",
  ];
  para2.forEach((t, i) => items.push(...lineItems(t, { x: 50, base: 640 - i * 14, wordSpace: 3.6 })));
  // 右侧补几行正文，使整页覆盖真实栏宽（双栏外检不会把空白右半当成右栏）
  for (let r = 0; r < 5; r++) items.push(...lineItems("Additional benchmark results confirm stable convergence across multiple random seeds", { x: 50, base: 590 - r * 14, wordSpace: 3.2 }));
  const res = extractPageBlocks(tc(items), 612, 792);
  const bodies = res.blocks.filter((b) => b.kind === 'body');
  const formulas = res.blocks.filter((b) => b.kind === 'formula');

  assert.equal(formulas.length, 1, `独立公式应单独识别为 1 个公式块：${JSON.stringify(res.blocks.map((b) => [b.kind, b.text]))}`);
  const joined = bodies.find((b) => b.text.includes('hidden') || b.text.includes('representations'));
  assert(joined, `应找到正文块：${JSON.stringify(bodies.map((b) => b.text))}`);
  assert(joined.text.includes('each projection matrix'), `公式前后的半句应接回成一个块：${joined.text}`);
  assert(!joined.text.includes('W X'), `公式本体不应混进正文文本：${joined.text}`);
  assert(Array.isArray(joined.spans) && joined.spans.length >= 2, `跨公式段应有两个 spans：${JSON.stringify(joined.spans)}`);
  assert(Array.isArray(joined.extraBoxes) && joined.extraBoxes.length >= 1, '第二段片段应有独立高亮框 extraBoxes');

  // 用 groupsOf 同款规则把 blocks 还原成 groups，验证各行被不重不漏覆盖且重建文本无重复
  const groupBlocks = res.blocks.filter((b) => b.kind !== 'annotation' && b.from && b.to);
  const groups = groupBlocks.map((b) => ({
    spans: b.spans && b.spans.length ? b.spans : [[b.from, b.to]],
    type: b.kind,
  }));
  const rebuilt = buildBlocksFromSpans(res.lines, groups, res.stats.dominant);
  const rebuiltText = rebuilt.map((b) => b.text).join(' ');
  const countOcc = (hay, needle) => hay.split(needle).length - 1;
  assert.equal(countOcc(rebuiltText, 'rich contextual'), 1, '重建后前半段不应重复出现');
  assert.equal(countOcc(rebuiltText, 'each projection matrix'), 1, '重建后后半段不应重复出现');
});

await test('双栏混排跨栏图注不打断左栏行序列，左栏 from/to 不夹带通栏图注', () => {
  const items = [];
  // 顶部跨栏标题（y 高于 0.76*792=602）
  items.push(item('A Study of Cross Column Figures in Academic Layouts', { x: 120, base: 745, size: 15, width: 370 }));
  // 左栏上半段（y=680..598）
  for (let i = 0; i < 7; i++) {
    items.push(...lineItems(`Left upper paragraph line ${i + 1} about method details`, { x: 50, base: 680 - i * 13.6, widthPerChar: 4.3 }));
  }
  // 左栏下半段（在通栏图注下方继续，y=420..393）
  for (let i = 0; i < 3; i++) {
    items.push(...lineItems(`Left lower continuation line ${i + 1} keeps flowing here`, { x: 50, base: 420 - i * 13.6, widthPerChar: 4.3 }));
  }
  // 跨栏图注（y=450，横跨左右栏，宽度 > 0.62*612=379 使其进入 wide 组）
  items.push(item('Figure 2: Overview of the complete model architecture across all stages.', { x: 45, base: 450, size: 9, width: 520 }));
  // 右栏正文（y=680..620）
  for (let i = 0; i < 5; i++) {
    items.push(...lineItems(`Right column line ${i + 1} discusses evaluation results today`, { x: 335, base: 680 - i * 14, widthPerChar: 4.3 }));
  }

  const res = extractPageBlocks(tc(items), 612, 792);
  assert.equal(res.columns, 2, `应识别为双栏：${JSON.stringify(res.stats)}`);
  const lIdx = res.lines.filter((l) => l.col === 'L').map((l) => l.i);
  const rIdx = res.lines.filter((l) => l.col === 'R').map((l) => l.i);
  assert.equal(Math.max(...lIdx) - Math.min(...lIdx) + 1, lIdx.length, '左栏行在 lines 中索引必须连续');
  assert.equal(Math.max(...rIdx) - Math.min(...rIdx) + 1, rIdx.length, '右栏行在 lines 中索引必须连续');

  const caption = res.blocks.find((b) => b.text.includes('Figure 2:'));
  assert(caption && caption.kind === 'caption', `跨栏图注应识别为 caption：${JSON.stringify(caption)}`);
  const polluted = res.blocks.find(
    (b) => b.kind === 'body' && b.text.includes('Left lower') && b.text.includes('Figure 2'),
  );
  assert(!polluted, '左栏下半段正文不应把跨栏图注吞进正文');
  const orderMono = res.blocks.every((b, i) => i === 0 || b.kind === 'annotation' || (b.from ?? 0) >= (res.blocks[i - 1].from ?? 0) || res.blocks[i - 1].kind === 'annotation');
  assert(orderMono, '正文/公式块的 from 应单调递增');
});

await test('表格多列大间隙行归入 annotation，不并入正文段落', () => {
  const items = [];
  for (let i = 0; i < 6; i++) {
    items.push(...lineItems(`Our method achieves strong accuracy on standard benchmark datasets`, { x: 50, base: 700 - i * 14, wordSpace: 3.5 }));
  }
  // 表格行：4 列，列间距 32pt（>2.5*10=25 触发 gaps，<6*10=60 不被 splitByBigGaps 切开）
  const rowsData = [
    ['Method', 'Accuracy', 'Precision', 'Recall'],
    ['Baseline', '81.2', '80.5', '82.1'],
    ['Ours', '89.7', '89.1', '90.2'],
    ['Ablation', '85.4', '84.9', '85.8'],
  ];
  rowsData.forEach((cols, ri) => {
    let cx = 70;
    cols.forEach((c) => {
      items.push(item(c, { x: cx, base: 560 - ri * 16, size: 9.5, width: c.length * 4.6 }));
      cx += 110;
    });
  });
  for (let i = 0; i < 4; i++) {
    items.push(...lineItems(`After reviewing the table we conclude that improvements are consistent`, { x: 50, base: 490 - i * 14, wordSpace: 3.5 }));
  }
  const res = extractPageBlocks(tc(items), 612, 792);
  const bodyText = res.blocks.filter((b) => b.kind === 'body').map((b) => b.text).join('\n');
  assert(!bodyText.includes('81.2') && !bodyText.includes('89.7'), `表格数值不应混入正文：${bodyText}`);
  const annoText = res.blocks.filter((b) => b.kind === 'annotation').map((b) => b.text).join(' ');
  assert(annoText.includes('Baseline') || annoText.includes('81.2'), '表格数据应归入 annotation 区域');
});

await test('紧凑排列的项目符号列表各自成段', () => {
  const items = [];
  for (let i = 0; i < 4; i++) {
    items.push(...lineItems(`Regular body sentence number ${i + 1} introducing the approach`, { x: 50, base: 720 - i * 13, wordSpace: 3.2 }));
  }
  const bullets = ['• First contribution improves recall significantly', '• Second contribution reduces latency greatly', '• Third contribution simplifies deployment'];
  bullets.forEach((b, i) => {
    items.push(...lineItems(b, { x: 56, base: 640 - i * 12.2, wordSpace: 3 }));
  });
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  const bulletBlocks = res.blocks.filter((b) => b.text.includes('contribution'));
  assert.equal(bulletBlocks.length, 3, `三条紧凑 bullet 应各自成段，实际：${JSON.stringify(bulletBlocks.map((b) => b.text))}`);
});

await test('跨页重复页眉剔除 + 精读整篇跨页断句续接（extractDocumentBlocks）', async () => {
  const mkPage = (pNo) => {
    const items = [item('Journal of Synthetic Experiments 2026', { x: 170, base: 770, size: 9, width: 250 })];
    if (pNo === 1) {
      for (let i = 0; i < 5; i++) {
        items.push(...lineItems(`Body text line ${i} on page one explains background well`, { x: 50, base: 720 - i * 14 }));
      }
      // 页底未写完的句子（y=120，页面底部 28% 以下）
      items.push(...lineItems('The final stage aggregates token embeddings into a single', { x: 50, base: 120, widthPerChar: 4.6 }));
      items.push(...lineItems('representation vector through mean pooling', { x: 50, base: 106, widthPerChar: 4.6 }));
    } else {
      items.push(...lineItems('vector before the classifier head computes logits', { x: 50, base: 716, widthPerChar: 4.6 }));
      for (let i = 0; i < 4; i++) {
        items.push(...lineItems(`More body content on page ${pNo} follows afterwards`, { x: 50, base: 690 - i * 14 }));
      }
    }
    items.push(item(String(pNo), { x: 300, base: 26, size: 9, width: 6 }));
    return tc(items);
  };

  const fakeDoc = {
    numPages: 2,
    getPage: async (n) => ({
      getViewport: () => ({ width: 612, height: 792 }),
      getTextContent: async () => {
        const items = mkPage(n).items;
        return { items };
      },
      cleanup() {},
    }),
  };
  const blocks = await extractDocumentBlocks(fakeDoc);
  const textAll = blocks.map((b) => b.text).join('\n');
  assert(!textAll.includes('Journal of Synthetic Experiments'), '跨页页眉应被过滤');
  const cross = blocks.find((b) => b.text.includes('aggregates token'));
  assert(cross, `跨页句首块应存在：${JSON.stringify(blocks.map((b) => b.text))}`);
  assert(cross.text.includes('before the classifier head'), `跨页断句应拼成完整一句：${cross.text}`);
  assert(Array.isArray(cross.extraBoxes) && cross.extraBoxes.some((eb) => eb.page === 1), '跨页段落的第 2 页片段应有 page=1 的续接框');
});

await test('非正文预剔除：页码/arXiv/版权/脚注、图中标注、流程图、伪代码、表格行列不混入正文，图注表题保留', () => {
  const items = [];
  const putLine = (text, opts) => items.push(...lineItems(text, opts));

  // 页眉区页码（避开 <5.5%/>94.5% 的极限边缘剔除）与 arXiv 戳记
  putLine('14', { x: 300, base: 735, size: 10 });
  putLine('arXiv:2401.12345v2 [cs.CL] 15 Mar 2024', { x: 50, base: 720, size: 8.5 });

  // 正文段 1
  const b1 = [
    'Transformer based language models encode long range contextual dependencies',
    'through stacked self attention layers and position wise feed forward blocks',
    'enabling efficient parallel training across large corpora of scientific text',
    'while preserving semantic consistency across multiple document domains.',
  ];
  b1.forEach((t, i) => putLine(t, { x: 50, base: 692 - i * 14, size: 10, widthPerChar: 4.1 }));

  // 图中坐标轴刻度 + 图例文字
  ['0', '0.2', '0.4', '0.6', '0.8', '1.0'].forEach((t, i) =>
    putLine(t, { x: 75, base: 628 - i * 14, size: 9 }),
  );
  ['Baseline', 'ResNet50', 'BERT-base', 'Transformer', 'Ours'].forEach((t, i) =>
    putLine(t, { x: 145, base: 624 - i * 14, size: 9, widthPerChar: 4.1 }),
  );

  // 图注
  putLine('Figure 3: Overview of the proposed model architecture and training pipeline.', {
    x: 50, base: 534, size: 9.5, widthPerChar: 4.1,
  });

  // 伪代码块（Algorithm 标题 + Courier 等宽步骤行）
  putLine('Algorithm 1: Mini-batch optimization', { x: 50, base: 504, size: 9.5, widthPerChar: 4.4 });
  [
    '1: Require: Training set D, step size eta',
    '2: for t = 1 to T do',
    '3: update weights <- weights minus eta grad',
    '4: if converged then return weights',
    '5: end for',
  ].forEach((t, i) =>
    putLine(t, { x: 58, base: 490 - i * 12, size: 9, font: 'Courier', widthPerChar: 4.8 }),
  );

  // 正文段 2
  const b2 = [
    'After convergence the model achieves competitive accuracy on held out benchmarks',
    'and generalizes reliably to previously unseen document distributions.',
  ];
  b2.forEach((t, i) => putLine(t, { x: 50, base: 414 - i * 14, size: 10, widthPerChar: 4.1 }));

  // 流程图节点与 yes 分支标签
  putLine('Start', { x: 120, base: 366, size: 9 });
  putLine('Preprocess input', { x: 108, base: 346, size: 9, widthPerChar: 4.1 });
  putLine('Validate tensor', { x: 108, base: 326, size: 9, widthPerChar: 4.1 });
  putLine('Encode features', { x: 108, base: 306, size: 9, widthPerChar: 4.1 });
  putLine('yes', { x: 145, base: 335, size: 8.5 });

  // 表题（保留）+ 表头 + 两行数字表格（剔除）
  putLine('Table 2: Comparison of accuracy on three benchmarks.', { x: 50, base: 278, size: 9.5, widthPerChar: 4.1 });
  items.push(...lineItems('Model', { x: 60, base: 262, size: 9.5, widthPerChar: 4.5 }));
  items.push(...lineItems('Acc', { x: 240, base: 262, size: 9.5, widthPerChar: 4.5 }));
  items.push(...lineItems('F1', { x: 300, base: 262, size: 9.5, widthPerChar: 4.5 }));
  for (const [name, acc, f1, base] of [
    ['Baseline A', '81.2', '79.5', 248],
    ['Proposed', '86.7', '85.1', 234],
  ]) {
    items.push(...lineItems(name, { x: 60, base, size: 9.5, widthPerChar: 4.5 }));
    items.push(...lineItems(acc, { x: 240, base, size: 9.5, widthPerChar: 4.5 }));
    items.push(...lineItems(f1, { x: 300, base, size: 9.5, widthPerChar: 4.5 }));
  }

  // 正文段 3（靠近页底但属正文，绝不能被当脚注误杀）
  const b3 = [
    'Detailed ablation studies further confirm the contribution of each component',
    'under several standard evaluation protocols and dataset splits.',
  ];
  b3.forEach((t, i) => putLine(t, { x: 50, base: 214 - i * 14, size: 10, widthPerChar: 4.1 }));

  // 页底脚注（单位/邮箱/版权）与底部页码
  putLine('† Corresponding author. Email: alice@example-university.edu', { x: 50, base: 95, size: 8 });
  putLine('Department of Computer Science, Example University', { x: 50, base: 84, size: 8 });
  putLine('Copyright (c) 2025 IEEE. All rights reserved.', { x: 50, base: 62, size: 8 });
  putLine('2', { x: 306, base: 50, size: 10 });

  const lr = extractPageLines(tc(items), 612, 792);
  const byText = (sub) => lr.lines.find((l) => l.text.includes(sub));

  const mustSkip = [
    ['noise', byText('14')],
    ['noise', byText('arXiv:2401')],
    ['noise', byText('Corresponding author')],
    ['noise', byText('Department of Computer Science')],
    ['noise', byText('Copyright (c)')],
    ['noise', byText('2') && lr.lines.find((l) => l.text.trim() === '2')],
    ...['Require:', 'for t =', 'end for', 'Mini-batch optimization'].map((s) => ['code', byText(s)]),
    ...['Baseline', 'ResNet50', 'Transformer'].map((s) => ['figure', lr.lines.find((l) => l.text.trim() === s)]),
    ...['0.2', '0.4', '1.0'].map((s) => ['figure', lr.lines.find((l) => l.text.trim() === s)]),
    ...['Start', 'Preprocess input', 'Validate tensor', 'Encode features', 'yes'].map((s) => ['figure', byText(s)]),
  ];
  for (const [want, line] of mustSkip) {
    assert(line, `测试夹具行未找到：${want}`);
    assert.equal(line.skip, want, `行「${line.text}」应标 ${want}，实际 skip=${line.skip}`);
  }

  const mustKeepCandidate = [
    ...b1.slice(0, 2).map((t) => byText(t.slice(0, 20))),
    ...b2.map((t) => byText(t.slice(0, 20))),
    ...b3.map((t) => byText(t.slice(0, 20))),
    byText('Figure 3:'),
    byText('Table 2:'),
  ];
  for (const line of mustKeepCandidate) {
    assert(line && !line.skip, `正文/图注/表题行不应被预剔除：${line && line.text} (skip=${line && line.skip})`);
  }

  // 规则切块（也是 AI 失败时的兜底）同样不把这些非正文混进正文块
  const rb = extractPageBlocks(tc(items), 612, 792).blocks.filter((b) => b.kind !== 'annotation');
  const bodyText = rb.map((b) => b.text).join('\n');
  for (const bad of ['arXiv:', 'Copyright', 'Corresponding', 'Require:', 'Mini-batch', 'ResNet50', 'Preprocess input', '81.2', '85.1', 'Start']) {
    assert(!bodyText.includes(bad), `非正文内容不应混入规则正文块：${bad}\n实际正文：\n${bodyText}`);
  }
  for (const good of ['Figure 3: Overview', 'Table 2: Comparison', 'ablation studies']) {
    assert(bodyText.includes(good), `正文/图注/表题应保留：${good}`);
  }
});

await test('buildBlocksFromAiGroups：skip 组与预标行剔除、跨栏不并、跨跳号行不强拼、auto 兜底且不重叠', () => {
  const cand = [
    { i: 1, col: 'L', size: 10, x0: 50, x1: 240, yTop: 700, yBottom: 690, text: 'Alpha beta gamma delta epsilon', skip: '' },
    { i: 2, col: 'L', size: 10, x0: 50, x1: 240, yTop: 686, yBottom: 676, text: 'zeta eta theta iota kappa', skip: '' },
    { i: 5, col: 'L', size: 10, x0: 50, x1: 230, yTop: 640, yBottom: 630, text: 'Lambda mu nu xi', skip: '' }, // i=3,4 是被预剔除的图/公式行
    { i: 6, col: 'R', size: 10, x0: 330, x1: 520, yTop: 700, yBottom: 690, text: 'Right column opening sentence here', skip: '' },
    { i: 7, col: 'R', size: 10, x0: 330, x1: 520, yTop: 686, yBottom: 676, text: 'and its continuation follows here', skip: '' },
    { i: 8, col: 'L', size: 10, x0: 50, x1: 200, yTop: 620, yBottom: 610, text: 'Residual noisy label text', skip: 'figure' },
    { i: 10, col: 'L', size: 10, x0: 50, x1: 260, yTop: 590, yBottom: 580, text: 'Figure 9: Caption text for the architecture.', skip: '' },
  ];
  const groups = [
    { from: 1, to: 3, type: 'body' },   // 候选 1..3：i=1,2 连续合并；i=5 因中间跳过行断开为另一块
    { from: 4, to: 5, type: 'body' },   // 候选 4..5：col R 两行合并，绝不能和前面的 col L 并
    { from: 6, to: 6, type: 'body' },   // 候选 6 带预标 skip='figure'，即使模型误给 body 也不产出
    { from: 7, to: 7, type: 'caption' }, // 图注保留
  ];
  const blocks = buildBlocksFromAiGroups(cand, groups, 10, { joinFormulas: false });
  assert.equal(blocks.length, 4, `应恰好 4 个块，实际 ${JSON.stringify(blocks.map((b) => [b.from, b.to, b.text]))}`);
  assert.equal(blocks[0].from, 1);
  assert.equal(blocks[0].to, 2);
  assert(blocks[0].text.includes('Alpha') && !blocks[0].text.includes('Lambda'), '块 1 不应跨跳号行拼接');
  assert.equal(blocks[1].from, 5);
  assert.equal(blocks[1].to, 5);
  assert(blocks[2].text.includes('Right column') && blocks[2].text.includes('continuation'), '右栏两句应合并');
  assert.equal(blocks[3].kind, 'caption');
  assert(!blocks.some((b) => b.text.includes('noisy')), '预标 skip 行不得进入输出');
  // 区间两两不重叠
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      assert(blocks[i].to < blocks[j].from || blocks[j].to < blocks[i].from, 'AI 块行区间不得重叠');
    }
  }
});

await test('pdf.js styles[fontName].fontFamily=monospace 可识别代码行并预剔除', () => {
  const t = {
    items: [
      item('theta', { x: 60, base: 500, size: 9, font: 'F_mono' }),
      item('=', { x: 95, base: 500, size: 9, font: 'F_mono' }),
      item('update(x)', { x: 110, base: 500, size: 9, font: 'F_mono' }),
      ...lineItems('Normal academic prose explains the empirical findings in detail', { x: 50, base: 480, size: 10 }),
      ...lineItems('with sufficient contextual background for readers of this paper', { x: 50, base: 466, size: 10 }),
    ],
    styles: { F_mono: { fontFamily: 'monospace' } },
  };
  const lr = extractPageLines(t, 612, 792);
  const codeLine = lr.lines.find((l) => l.text.includes('theta'));
  assert(codeLine && codeLine.mono === true && codeLine.skip === 'code', `styles monospace 行应识别为 code：${JSON.stringify(codeLine)}`);
});

await test('两端对齐 + 首行缩进 + 等行距（LaTeX 常见版式）按段落切分，不并成整栏也不逐行拆', () => {
  const items = [];
  items.push(item('A Study of Rule Based Paragraph Reconstruction', { x: 60, base: 760, size: 16, width: 470 }));
  items.push(item('for Academic Papers', { x: 170, base: 742, size: 16, width: 240 }));
  const paras = [
    [
      'First paragraph begins with an indented opening line that is justified across the column width with many words',
      'and continues on the second line with additional text so the line reaches the right margin exactly as expected',
      'short closing line.',
    ],
    [
      'Second paragraph begins indented after a short previous line even though there is no extra vertical space added',
      'and its second line also runs to the right margin to preserve a clean justified appearance throughout the text',
      'another short ending here.',
    ],
    [
      'Third paragraph opens with an indent as well and should be separated from the second paragraph reliably by local rules',
      'while the continuation line stays inside the same paragraph without creating extra fragments at every line break',
      'final short line.',
    ],
  ];
  let y = 700;
  for (const para of paras) {
    para.forEach((text, li) => {
      const x = li === 0 ? 60 : 50;
      const width = li === para.length - 1 ? Math.min(220, text.length * 4.5) : 500;
      items.push(item(text, { x, base: y, size: 10, width }));
      y -= 12;
    });
  }
  const res = extractPageBlocks(tc(items), 612, 792);
  const bodies = res.blocks.filter((b) => b.kind === 'body');
  assert.equal(bodies.length, 3, `应切出 3 段正文，实际：${JSON.stringify(res.blocks.map((b) => [b.kind, b.text.slice(0, 26)]))}`);
  assert(
    bodies[0].text.startsWith('First paragraph') &&
      bodies[1].text.startsWith('Second paragraph') &&
      bodies[2].text.startsWith('Third paragraph'),
    `各段文本不应错串：${JSON.stringify(bodies.map((b) => b.text.slice(0, 24)))}`,
  );
  const titleBlock = res.blocks.find((b) => b.text.includes('Rule Based Paragraph'));
  assert(
    titleBlock && titleBlock.kind === 'heading' && titleBlock.text.includes('Academic Papers'),
    `两行标题应合并为一个 heading：${JSON.stringify(titleBlock)}`,
  );
});

await test('无缩进、右缘参差正文：按段间额外行距分块，段内句号换行不误拆', () => {
  const items = [];
  const widths = [330, 410, 280, 360, 400, 300];
  const lines = [
    [720, 'This line ends with a full stop near the margin.'],
    [708, 'The next line starts with uppercase inside the same paragraph'],
    [696, 'and closes the paragraph without any extra punctuation'],
    [680, 'Another paragraph starts after a little extra vertical space'],
    [668, 'and continues with ordinary ragged right lines that vary'],
    [656, 'in length across the column without a stable right edge'],
  ];
  lines.forEach(([base, text], i) => {
    items.push(item(text, { x: 50, base, size: 10, width: widths[i] }));
  });
  const res = extractPageBlocks(tc(items), 612, 792);
  const bodies = res.blocks.filter((b) => b.kind === 'body');
  assert.equal(bodies.length, 2, `应有 2 段，实际：${JSON.stringify(bodies.map((b) => b.text.slice(0, 30)))}`);
  assert(bodies[0].text.includes('full stop') && bodies[0].text.includes('starts with uppercase'), '段内句号换行不应拆段');
  assert(bodies[1].text.startsWith('Another paragraph'), '第二段应按额外行距切开');
});

await test('项目符号列表：换行的续行不拆碎，条目之间保持独立', () => {
  const items = [];
  items.push(...lineItems('Regular body text introducing a list of contributions in this section', { x: 50, base: 720, widthPerChar: 4.4 }));
  items.push(...lineItems('and explaining the context for the following bullet points', { x: 50, base: 707, widthPerChar: 4.4 }));
  items.push(...lineItems('• First contribution improves recall significantly and reduces the', { x: 50, base: 690, widthPerChar: 4.4 }));
  items.push(...lineItems('overall inference latency across many standard benchmark datasets', { x: 62, base: 677, widthPerChar: 4.4 }));
  items.push(...lineItems('• Second contribution simplifies deployment of the complete system', { x: 50, base: 660, widthPerChar: 4.4 }));
  items.push(...lineItems('without requiring any additional external runtime dependencies', { x: 62, base: 647, widthPerChar: 4.4 }));
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  const bulletBlocks = res.blocks.filter((b) => /First contribution|Second contribution/.test(b.text));
  assert.equal(bulletBlocks.length, 2, `应保留 2 个列表条目，实际：${JSON.stringify(bulletBlocks.map((b) => b.text))}`);
  assert(bulletBlocks[0].text.includes('overall inference latency'), '首条续行应并入同一条目');
  assert(bulletBlocks[1].text.includes('external runtime'), '次条续行应并入同一条目');
});

await test('悬挂缩进的参考文献条目保持完整并按条目分开', () => {
  const items = [];
  items.push(...lineItems('Prior work has established the importance of layout analysis', { x: 50, base: 720, widthPerChar: 4.4 }));
  items.push(...lineItems('References', { x: 50, base: 690, widthPerChar: 4.4 }));
  const refs = [
    ['Smith, J. and Doe, A. (2020). A study of layout analysis for', 'scientific documents. Journal of Document Engineering, 12(3), 45-67.', 'doi:10.1000/jde.2020.123'],
    ['Brown, C. and Green, D. (2021). Another approach to paragraph', 'reconstruction in academic articles. Proceedings of the Conference', 'on Document Intelligence, pages 100-112.'],
  ];
  let y = 665;
  for (const r of refs) {
    r.forEach((text, i) => {
      const x = i === 0 ? 50 : 62;
      items.push(item(text, { x, base: y, size: 9, width: text.length * 4.3 }));
      y -= 11.5;
    });
  }
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  const refBlocks = res.blocks.filter((b) => /Smith, J\.|Brown, C\./.test(b.text));
  assert.equal(refBlocks.length, 2, `应切出 2 条文献，实际：${JSON.stringify(res.blocks.map((b) => b.text.slice(0, 30)))}`);
  assert(refBlocks[0].text.includes('Journal of Document Engineering') && refBlocks[0].text.includes('doi:'), '第一条续行应并入同一文献');
  assert(refBlocks[1].text.includes('Proceedings of the Conference') && refBlocks[1].text.includes('pages 100-112'), '第二条续行应并入同一文献');
  const refHead = res.blocks.find((b) => b.text.trim() === 'References');
  assert(refHead && refHead.kind === 'heading', `References 应识别为 heading：${JSON.stringify(refHead)}`);
});

await test('双栏页顶部通栏摘要排在各栏之前，不与左栏正文交叉重叠', () => {
  const items = [];
  items.push(item('A Wide Title Spanning Both Columns Of The Page', { x: 60, base: 770, size: 16, width: 490 }));
  items.push(item('Wide abstract first line introducing the whole paper across columns', { x: 50, base: 725, size: 10, width: 500 }));
  items.push(item('and the wide abstract second line continues contiguously below it', { x: 50, base: 712, size: 10, width: 470 }));
  for (let i = 0; i < 4; i++) {
    items.push(...lineItems(`Left column line ${i + 1} spans this narrow column width`, { x: 50, base: 660 - i * 13, widthPerChar: 3.8 }));
  }
  for (let i = 0; i < 4; i++) {
    items.push(...lineItems(`Right column line ${i + 1} fills this side neatly`, { x: 320, base: 660 - i * 13, widthPerChar: 3.8 }));
  }
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  assert.equal(res.columns, 2, `应识别双栏：${JSON.stringify(res.stats)}`);
  const absBlock = res.blocks.find((b) => b.text.includes('Wide abstract first line'));
  assert(absBlock && absBlock.text.includes('second line continues'), `通栏摘要两行应合为一块：${JSON.stringify(absBlock)}`);
  assert(!absBlock.text.includes('Left column') && !absBlock.text.includes('Right column'), '通栏摘要不得混入栏内正文');
  const leftBlock = res.blocks.find((b) => b.text.includes('Left column line'));
  assert(leftBlock && leftBlock.from > absBlock.from && leftBlock.to > absBlock.to, `摘要应排在左栏之前：abs=${absBlock.from}-${absBlock.to} left=${leftBlock.from}-${leftBlock.to}`);
  const nonOverlap = res.blocks.filter((b) => b.kind !== 'annotation' && b.from && b.to);
  for (let i = 0; i < nonOverlap.length; i++) {
    for (let j = i + 1; j < nonOverlap.length; j++) {
      const a = nonOverlap[i];
      const b = nonOverlap[j];
      assert(a.to < b.from || b.to < a.from, `块行区间不应重叠：${JSON.stringify(res.blocks.map((x) => [x.from, x.to, x.text.slice(0, 18)]))}`);
    }
  }
});

await test('整行由多个词块拼成的单栏正文不误判为双栏', () => {
  const items = [];
  for (let i = 0; i < 8; i++) {
    items.push(
      ...lineItems('This is a single column body line with many ordinary words spanning the page width nicely', {
        x: 50,
        base: 720 - i * 12,
        widthPerChar: 5.2,
      }),
    );
  }
  const res = extractPageBlocks(tc(items), 612, 792);
  assert.equal(res.columns, 1, `单栏词块正文不应被判成双栏：${JSON.stringify(res.stats)}`);
  const bodies = res.blocks.filter((b) => b.kind === 'body');
  assert.equal(bodies.length, 1, `同一段单栏正文不应被拆开：${JSON.stringify(bodies.map((b) => b.text.slice(0, 30)))}`);
});

await test('窄栏缝（12pt）双栏 + 左右基线错位 + 每行单文本项：仍能识别栏缝且不跨栏拼行', () => {
  const items = [];
  for (let i = 0; i < 14; i++) {
    items.push(
      item(`Left column sentence number ${i + 1} discusses obstacle avoidance in dense scenes`, {
        x: 49,
        base: 700 - i * 12,
        size: 10,
        width: 251,
      }),
    );
  }
  for (let i = 0; i < 14; i++) {
    items.push(
      item(`Right column sentence number ${i + 1} evaluates reciprocal velocity obstacles`, {
        x: 312,
        base: 698.5 - i * 12.4,
        size: 10,
        width: 251,
      }),
    );
  }
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  assert.equal(res.columns, 2, `应识别双栏：${JSON.stringify(res.stats)}`);
  assert(res.gutter > 295 && res.gutter < 318, `栏缝应落在两栏之间：${res.gutter}`);
  const bodies = res.blocks.filter((b) => b.kind === 'body');
  assert.equal(bodies.length, 2, `左右栏应各合为一段：${JSON.stringify(res.blocks.map((b) => b.text.slice(0, 30)))}`);
  for (const b of bodies) {
    const hasL = b.text.includes('Left column');
    const hasR = b.text.includes('Right column');
    assert(hasL !== hasR, `块不得同时混入左右两栏：${b.text.slice(0, 90)}`);
  }
  const lBlock = bodies.find((b) => b.text.includes('Left column'));
  const rBlock = bodies.find((b) => b.text.includes('Right column'));
  assert(
    lBlock && lBlock.text.includes('sentence number 14') && rBlock && rBlock.text.includes('sentence number 14'),
    '两栏全部行都应保留',
  );
});

await test('行首引用 [1] 不误当列表项拆段，参考文献条目 [16] 仍各自成段', () => {
  const items = [];
  const body = [
    'Obstacle avoidance is essential in path planning and navigation tasks.',
    'RVO extends the concept of velocity obstacles in crowded scenes',
    '[1] by defining the set of velocities that keep agents separated',
    'and continues on the following line with additional details here',
  ];
  body.forEach((t, i) => items.push(item(t, { x: 50, base: 720 - i * 12, size: 10, width: 480 })));
  items.push(item('References', { x: 50, base: 560, size: 11, width: 80 }));
  const refs = [
    ['[1] K. Anam, P. Prihastono, “Embedded learning robot with fuzzy q-learning', 'for obstacle avoidance,” in Proc. Conf., 2009, pp. 1-6.'],
    ['[2] C. Deng, M. Er, and J. Xu, “Dynamic fuzzy q-learning and control of', 'mobile robots,” IEEE Trans. Robot., vol. 21, no. 3, 2005.'],
  ];
  let y = 540;
  for (const r of refs) {
    r.forEach((t, i) => {
      items.push(item(t, { x: i === 0 ? 50 : 64, base: y, size: 9, width: t.length * 4.3 }));
      y -= 11;
    });
  }
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  const bodyBlocks = res.blocks.filter((b) => b.text.includes('RVO extends the concept'));
  assert(
    bodyBlocks.length === 1 && bodyBlocks[0].text.includes('[1] by defining') && bodyBlocks[0].text.includes('additional details'),
    `行首引用标记不应拆段：${JSON.stringify(bodyBlocks.map((b) => b.text))}`,
  );
  const refBlocks = res.blocks.filter((b) => /^\[[12]\]\s/.test(b.text.trim()));
  assert.equal(refBlocks.length, 2, `两条参考文献应各自成段：${JSON.stringify(res.blocks.map((b) => b.text.slice(0, 24)))}`);
  assert(!refBlocks[0].text.includes('[2]') && !refBlocks[1].text.includes('[1]'), '参考文献条目不得互相吞并');
});

await test('公式密集左栏 + 整行右栏（band 数悬殊）仍识别窄栏缝不跨栏', () => {
  // 复现 MEM 论文第 5 页：左栏含大量公式碎片，band 数约为右栏的 5 倍，
  // 旧逻辑要求两侧 band 各占 18% 会漏判栏缝，导致左右栏跨栏拼接。
  const items = [];
  for (let i = 0; i < 8; i++) {
    const t = `Left column prose line ${i + 1} discusses the posterior distribution details`;
    items.push(item(t, { x: 54, base: 700 - i * 12, size: 10, width: 245 }));
  }
  for (let i = 0; i < 42; i++) {
    const t = i % 2 ? `(${i})` : 'θ_j,k';
    items.push(item(t, { x: i % 2 ? 274 : 180, base: 600 - i * 11, size: 9, width: t.length * 4.2 }));
  }
  for (let i = 0; i < 10; i++) {
    const t = `Right column line ${i + 1} explains additional layers and plugin behaviour`;
    items.push(item(t, { x: 313, base: 700 - i * 12, size: 10, width: 245 }));
  }
  const res = extractPageBlocks(tc(items), 612, 792, { joinFormulas: false });
  assert.equal(res.columns, 2, `应识别双栏：${JSON.stringify(res.stats)}`);
  assert(res.gutter > 299 && res.gutter < 313, `栏缝应落在 299~313 之间，实际 ${res.gutter}`);
  const box = (b) => ({ x0: b.x, x1: b.x + b.w });
  const cross = res.blocks.filter((b) => box(b).x0 < res.gutter && box(b).x1 > res.gutter);
  assert.equal(cross.length, 0, `不应有跨栏块：${JSON.stringify(cross.map((b) => b.text.slice(0, 60)))}`);
  const left = res.blocks.filter((b) => box(b).x0 < res.gutter);
  const right = res.blocks.filter((b) => box(b).x0 >= res.gutter);
  assert(left.length && right.length, '左右栏都应产出正文块');
  assert(left.every((b) => !b.text.includes('Right column')), '左栏块不得混入右栏正文');
  assert(right.every((b) => !b.text.includes('Left column')), '右栏块不得混入左栏正文');
});

await test('OCR 词块碎片单栏页不误判栏缝，整行不被切成碎块', () => {
  // 复现 VO_Fiorini 1998 第 26 页：OCR 文本层把每行切成 3 个词块，
  // 加上大量图内短标签垫高 band 总数后，旧的按行数穿越比例会放行假栏缝，
  // 导致每行被拆成左/中/右三段，选行新建一段就变成多个碎框。
  const items = [];
  const lines = [
    ['every one second. Obstacle 2 is on', 'a collision course with the robot with which', 'it collides'],
    ['approximately at t = 5S, as shown', 'by the grey circle in', 'Figure 15.'],
    ['Computing a single avoidance', 'maneuver resulted in the trajectory shown', 'in Figure 16,'],
    ['where the robot avoids obstacle 4', 'with a front maneuver, obstacle 2', 'with a rear maneuver,'],
    ['and obstacle 3', 'with a right maneuver', 'for the robot'],
    ['The environment consists', 'of five circles representing', 'a robot and four obstacles'],
    ['The velocities are represented', 'by bars attached to the', 'robot and the obstacles'],
    ['Each moving obstacle', 'has a constant velocity', 'in this example'],
  ];
  lines.forEach((parts, li) => {
    const base = 400 - li * 28;
    let x = 115;
    parts.forEach((s) => {
      const w = s.length * 5.0;
      items.push(item(s, { x, base, size: 8, width: w }));
      x += w + 8; // OCR 词块间约 8pt 空隙，远小于栏缝
    });
  });
  // 图内/公式区的大量短碎片（真实 OCR 页面常见），把 band 总数垫高
  for (let i = 0; i < 64; i++) {
    const x = i % 2 ? 520 + (i % 8) * 5 : 120 + (i % 8) * 5;
    items.push(item('.', { x, base: 760 - i * 4, size: 8, width: 2 }));
  }
  const res = extractPageBlocks(tc(items), 631, 808, { joinFormulas: false });
  assert.equal(res.columns, 1, `OCR 单栏页不应检出栏缝：${JSON.stringify(res.stats)} gutter=${res.gutter}`);
  const target = res.lines.find((l) => String(l.text).includes('every one second'));
  assert(target, '应保留整行文本');
  assert(target.text.includes('it collides'), `整行应包含右侧词块：${target.text}`);
  assert(target.x1 > 500, `整行应横跨整个栏宽而非碎成三段：${Math.round(target.x1)}`);
});

console.log(`\nblocks tests ok (${passed} groups)`);
