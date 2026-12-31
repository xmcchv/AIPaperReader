/**
 * Markdown 扩展语法单测（P0：链接 / 嵌套与任务列表 / 多行引用 / 代码语言；
 * P1：分隔线 / 删除线 / 有序起始编号与混合列表）。
 *   node scripts/test-markdown-ext.mjs
 */
import assert from 'node:assert/strict';
import { inlineMd, markAskCitations, renderBlocks } from '../public/text.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed}. ${name}`);
}

const count = (html, re) => (html.match(re) || []).length;

await test('P0 链接：[文字](URL) 与 <URL> 输出安全外链，链接文字支持强调', () => {
  const html = inlineMd('见 [arXiv 论文](https://arxiv.org/abs/2401.01234?a=1&b=2) 与 <https://github.com/x/y>，还有 **加粗链接**。');
  assert(html.includes('<a href="https://arxiv.org/abs/2401.01234?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">arXiv 论文</a>'));
  assert(html.includes('<a href="https://github.com/x/y" target="_blank" rel="noopener noreferrer">https://github.com/x/y</a>'));
  assert.equal(count(html, /<a /g), 2);
  const bold = inlineMd('[**粗体链接**](https://example.com)');
  assert(bold.includes('<strong>粗体链接</strong>'));
});

await test('P0 链接安全：拒绝 javascript:/data:/vbscript:，不误伤来源角标与图片语法', () => {
  const bad = inlineMd('[点我](javascript:alert(1)) [数据](data:text/html,x) [脚本](vbscript:msgbox)');
  assert(!bad.includes('<a '));
  assert(bad.includes('javascript:alert(1)'));
  const cite = markAskCitations(inlineMd('结论 [§核心方法] [原文段落] [网络] [3+L16-L19]'));
  assert.equal(count(cite, /<a /g), 0);
  // [网络] [3+L16-L19] 按既有逻辑合并为一个网络角标，共 3 个
  assert.equal(count(cite, /class="ask-cite/g), 3);
  const img = inlineMd('![示意图](https://example.com/a.png)');
  assert(!img.includes('<a '));
});

await test('P0 嵌套列表：按缩进生成多层 ul/ol，缩进续行不中断列表', () => {
  const md = [
    '- 第一层',
    '  - 第二层 A',
    '    1. 第三层有序',
    '    2. 第三层有序二',
    '  - 第二层 B',
    '    续行文字',
    '- 回到第一层',
  ].join('\n');
  const html = renderBlocks(md.split('\n'));
  assert.equal(count(html, /<ul>/g), 2);
  assert.equal(count(html, /<ol>/g), 1);
  assert.equal(count(html, /<li>/g), 6);
  assert(html.includes('第二层 B 续行文字'));
  assert(html.indexOf('<ul>') < html.indexOf('<ol>'));
});

await test('P0 任务列表：禁用复选框，[x] 勾选，[ ] 未勾选', () => {
  const html = renderBlocks([
    '- [x] 已完成项',
    '- [ ] 待办项',
    '  - [X] 嵌套完成项',
  ].join('\n').split('\n'));
  assert.equal(count(html, /<input class="md-task" type="checkbox" disabled/g), 3);
  assert.equal(count(html, / disabled checked>/g), 2);
  assert.equal(count(html, / disabled>/g), 1);
  assert(html.includes('已完成项') && html.includes('待办项'));
  assert(!html.includes('[x]'));
});

await test('P0 多行引用：连续 > 行合成一个 blockquote，空 > 分段，内部 markdown 生效', () => {
  const html = renderBlocks([
    '> 第一段引用，**加粗**。',
    '>',
    '> - 引用内列表',
    '> - 第二项 $x^2$',
    '',
    '引用后的正文。',
  ].join('\n').split('\n'));
  assert.equal(count(html, /<blockquote>/g), 1);
  assert(html.includes('<strong>加粗</strong>'));
  assert(html.includes('<ul>') && html.includes('<li>引用内列表</li>'));
  assert(html.includes('$x^2$'));
  assert(html.includes('<p>引用后的正文。</p>'));
});

await test('P0 代码语言：输出 language-* 类与语言标签，无语言保持原样，流式未闭合完整闭合', () => {
  const py = renderBlocks(['```python', 'a = 1 < 2', '```'].join('\n').split('\n'));
  assert(py.includes('<pre><code class="language-python">a = 1 &lt; 2</code></pre>'));
  assert(py.includes('<span class="md-code-lang">python</span>'));
  const plain = renderBlocks(['```', 'raw code', '```'].join('\n').split('\n'));
  assert(plain.includes('<pre><code>raw code</code></pre>'));
  assert(!plain.includes('md-code-lang'));
  const weird = renderBlocks(['```c++..",', 'int a;', '```'].join('\n').split('\n'));
  assert(weird.includes('language-c++'));
  assert(!weird.includes('c++..'));
  const streaming = renderBlocks(['```python', 'x = 1'].join('\n').split('\n'));
  assert(streaming.includes('<pre><code class="language-python">x = 1</code></pre>'));
});

await test('P1 分隔线：--- / *** / ___ / - - - 转 hr，不误伤表格与竖线文本', () => {
  const html = renderBlocks([
    '上一段',
    '---',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
    '***',
    '___',
    '- - -',
    'A | B',
  ].join('\n').split('\n'));
  assert.equal(count(html, /<hr>/g), 4);
  assert.equal(count(html, /<table class="md-table">/g), 1);
  assert(html.includes('A | B'));
});

await test('P1 删除线：~~text~~ 与粗体、算法名、公式共存', () => {
  const html = inlineMd('~~旧方案~~ **新方案 A*** 优于 RRT*，代价 $c^* < 1$。');
  assert(html.includes('<del>旧方案</del>'));
  assert(html.includes('<strong>新方案 A*</strong>'));
  assert(html.includes('RRT*'));
  assert(html.includes('$c^* < 1$'));
  assert.equal(count(html, /<del>/g), 1);
});

await test('P1 有序起始编号与同缩进混合列表', () => {
  const html = renderBlocks([
    '3. 第三项起',
    '4. 第四项',
    '- 无序另起',
    '- 无序第二项',
  ].join('\n').split('\n'));
  assert(html.includes('<ol start="3">'));
  assert.equal(count(html, /<ol start="3">/g), 1);
  assert.equal(count(html, /<ul>/g), 1);
  assert.equal(count(html, /<li>/g), 4);
  const normal = renderBlocks(['1. 第一项', '2. 第二项'].join('\n').split('\n'));
  assert.equal(normal, '<ol><li>第一项</li><li>第二项</li></ol>');
});

await test('综合混排：链接 + 表格 + 嵌套/任务列表 + 引用 + 分隔线 + 代码 + 删除线 + 来源角标', () => {
  const md = [
    '## 权重建议',
    '参见 [TEB 文档](https://wiki.ros.org/teb_local_planner) 与 ~~旧权重~~。',
    '',
    '| 项 | 建议 |',
    '|---|---|',
    '| $f_{nh}$ [原文段落] | **1000** |',
    '',
    '---',
    '',
    '> 提示：权重高度耦合。',
    '',
    '- [x] 标定 $f_{ob}$',
    '  - 观察绕行行为',
    '- [ ] 标定 $\\gamma_{ORCA}$',
    '',
    '```python',
    'weights = {"ob": 50}',
    '```',
  ].join('\n');
  const html = markAskCitations(renderBlocks(md.split('\n')));
  assert(html.includes('<h3>权重建议</h3>'));
  assert(html.includes('<a href="https://wiki.ros.org/teb_local_planner"'));
  assert(html.includes('<del>旧权重</del>'));
  assert(html.includes('<table class="md-table">'));
  assert(html.includes('$f_{nh}$'));
  assert(html.includes('<span class="ask-cite" title="来源：原文段落">原文段落</span>'));
  assert(html.includes('<hr>') && html.includes('<blockquote>'));
  assert(html.includes('type="checkbox" disabled checked>') && html.includes('type="checkbox" disabled>'));
  assert(html.includes('<ul><li><input') || html.includes('<li><input'));
  assert(html.includes('<pre><code class="language-python">'));
  // 所有标签完整闭合，无流式残缺
  assert.equal(count(html, /<div/g), count(html, /<\/div>/g));
  assert.equal(count(html, /<ul>/g), count(html, /<\/ul>/g));
  assert.equal(count(html, /<li>/g), count(html, /<\/li>/g));
  assert.equal(count(html, /<blockquote>/g), count(html, /<\/blockquote>/g));
});

await test('流式截断：半截链接、删除线、嵌套列表、引用不吐出残缺 HTML', () => {
  const cases = [
    ['[未写完的链接](https://exa'],
    ['~~未闭合删除线'],
    ['- 第一项', '  - 第二项'],
    ['> 引用第一行', '> 引用第二行'],
  ];
  for (const lines of cases) {
    const html = renderBlocks(lines);
    assert.equal(count(html, /<a /g), count(html, /<\/a>/g), lines.join('|'));
    assert.equal(count(html, /<del>/g), count(html, /<\/del>/g), lines.join('|'));
    assert.equal(count(html, /<ul>/g), count(html, /<\/ul>/g), lines.join('|'));
    assert.equal(count(html, /<li>/g), count(html, /<\/li>/g), lines.join('|'));
    assert.equal(count(html, /<blockquote>/g), count(html, /<\/blockquote>/g), lines.join('|'));
  }
});

console.log(`\n${passed} 项 Markdown 扩展语法测试通过`);
