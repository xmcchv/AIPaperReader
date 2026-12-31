/**
 * Markdown 表格渲染单元测试（追问回答 / AI 精读 / 导出报告共用的 renderBlocks）。
 *   node scripts/test-markdown-table.mjs
 */
import assert from 'node:assert/strict';
import { markAskCitations, renderBlocks } from '../public/text.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed}. ${name}`);
}

const count = (html, re) => (html.match(re) || []).length;

await test('TEB-CA 追问表格渲染为标准表格，单元格内公式与粗体保留', () => {
  const md = [
    '论文只给出了 TEB-CA 总代价函数的形式（$\\gamma_{nh}$），**未报告具体数值**。',
    '| 约束项 | 作用 | 建议取值范围 | 理由 |',
    '|---|---|---|---|',
    '| **$f_{nh}$**（非完整运动学） | 惩罚不满足非完整约束的速度 | **1000** | 等式约束 |',
    '| $f_{ob}$ | 保持与障碍的最小距离 | **50**（范围 0–1000） | ROS 默认 50 |',
    '| $f_{ORCA}$ | ORCA 避碰速度 | 略低于 $f_{ob}$ | 未给数值 |',
    '',
    '**调参提醒**：权重高度耦合。',
  ].join('\n');
  const html = renderBlocks(md.split('\n'));
  assert.equal(count(html, /<table class="md-table">/g), 1);
  assert.equal(count(html, /<thead><tr>/g), 1);
  assert.equal(count(html, /<th>/g), 4);
  assert.equal(count(html, /<tbody><tr>/g), 1);
  assert.equal(count(html, /<tr>/g), 4); // 1 表头 + 3 数据行
  assert.equal(count(html, /<td>/g), 12);
  assert(html.includes('$f_{nh}$'));
  assert(html.includes('$f_{ORCA}$'));
  assert(html.includes('<strong>1000</strong>'));
  assert(html.includes('未报告具体数值'));
  assert(html.includes('<strong>调参提醒</strong>') && html.includes('权重高度耦合'));
});

await test('分隔行支持左/居中/右对齐标记', () => {
  const html = renderBlocks(['| A | B | C |', '| :--- | :---: | ---: |', '| 1 | 2 | 3 |'].join('\n').split('\n'));
  assert(html.includes('<th style="text-align:left">A</th>'));
  assert(html.includes('<th style="text-align:center">B</th>'));
  assert(html.includes('<th style="text-align:right">C</th>'));
  assert(html.includes('<td style="text-align:left">1</td>'));
  assert(html.includes('<td style="text-align:center">2</td>'));
  assert(html.includes('<td style="text-align:right">3</td>'));
});

await test('省略首尾竖线与列数不齐的表格按表头列数补齐/截断', () => {
  const html = renderBlocks(['A | B | C', '---|---|---', '1 | 2', '4 | 5 | 6 | 7'].join('\n').split('\n'));
  assert.equal(count(html, /<th>/g), 3);
  assert.equal(count(html, /<tr>/g), 3);
  const cells = html.match(/<td>([^<]*)<\/td>/g) || [];
  assert.deepEqual(cells, ['<td>1</td>', '<td>2</td>', '<td></td>', '<td>4</td>', '<td>5</td>', '<td>6</td>']);
});

await test('单元格内转义竖线不拆列，行内代码正常显示', () => {
  const html = renderBlocks(['| 项 | 示例 |', '|---|---|', '| a | `x \\| y` |'].join('\n').split('\n'));
  assert.equal(count(html, /<td>/g), 2);
  assert(html.includes('<code>x | y</code>'));
});

await test('表格与段落、列表、代码块混排互不干扰', () => {
  const md = [
    '前面的段落。',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
    '| 3 | 4 |',
    '',
    '- 列表项一',
    '- 列表项二',
    '',
    '```',
    '| code | not | table |',
    '```',
    '结尾段落。',
  ].join('\n');
  const html = renderBlocks(md.split('\n'));
  assert.equal(count(html, /<table class="md-table">/g), 1);
  assert.equal(count(html, /<tbody><tr>/g), 1);
  assert.equal(count(html, /<tr>/g), 3);
  assert.equal(count(html, /<ul>/g), 1);
  assert.equal(count(html, /<li>/g), 2);
  assert(html.includes('<pre><code>| code | not | table |</code></pre>'));
});

await test('普通含竖线的文本及流式未完整表格不被误判', () => {
  const plain = renderBlocks(['A | B', '公式：$a | b$ 是条件概率'].join('\n').split('\n'));
  assert(!plain.includes('<table'));
  assert(plain.includes('<p>'));
  const stream = renderBlocks(['| 约束项 | 作用 |', '| **$f_{nh}$** | 部分内容'].join('\n').split('\n'));
  assert(!stream.includes('<table'));
  assert(stream.includes('$f_{nh}$'));
});

await test('表格单元格内的来源角标仍会转成角标元素', () => {
  const html = markAskCitations(renderBlocks(['| 来源 | 说明 |', '|---|---|', '| [原文段落] | 结论 |'].join('\n').split('\n')));
  assert(html.includes('<span class="ask-cite" title="来源：原文段落">原文段落</span>'));
});

console.log(`\n${passed} 项 Markdown 表格渲染测试通过`);
