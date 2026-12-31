/** 规则层单测：表格还原、章节树、公式保留、原文栏热区一致性 */
import assert from 'node:assert/strict';
import { reconstructTables, tableRowsToMarkdown } from '../public/table-rules.mjs';
import { parseHeading, annotateSections } from '../public/outline-tree.mjs';
import { extractDocumentBlocks } from '../public/blocks.js';
import { buildPageParagraphs, blocksToParas } from '../public/pdfview.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

function item(str, x, baseline, size = 10, fontName = 'F1') {
  const w = str.length * size * 0.5;
  return { str, transform: [size, 0, 0, size, x, baseline], width: w, height: size, fontName };
}

test('parseHeading 识别编号、罗马数字、附录与具名章节', () => {
  assert.deepEqual(parseHeading('1 Introduction'), { level: 1, number: '1', title: 'Introduction' });
  assert.deepEqual(parseHeading('3.2.1 Velocity Obstacle'), { level: 3, number: '3.2.1', title: 'Velocity Obstacle' });
  assert.equal(parseHeading('IV. Experiments').number, 'IV');
  assert.equal(parseHeading('Appendix A. Proof').number, 'Appendix A');
  assert.equal(parseHeading('Abstract').level, 1);
  assert.equal(parseHeading('We propose a novel method.'), null);
});

test('annotateSections 生成层级路径并标注每个块', () => {
  const blocks = [
    { text: '1 Introduction', kind: 'heading' },
    { text: 'Some body text.', kind: 'body' },
    { text: '1.1 Background', kind: 'heading' },
    { text: 'More body text.', kind: 'body' },
    { text: '2 Method', kind: 'heading' },
    { text: 'Final text.', kind: 'body' },
  ];
  const { sections, byBlock } = annotateSections(blocks);
  assert.equal(sections.length, 3);
  assert.equal(sections[1].parent, sections[0].id);
  assert.equal(byBlock[1], '1 Introduction');
  assert.equal(byBlock[3], '1 Introduction / 1.1 Background');
  assert.equal(byBlock[5], '2 Method');
});

test('tableRowsToMarkdown 转义单元格竖线并保留对齐行', () => {
  const md = tableRowsToMarkdown([['A', 'B | C'], ['1', '2']]);
  assert.equal(md, '| A | B \\| C |\n| --- | --- |\n| 1 | 2 |');
});

test('reconstructTables 从三线表字形还原行列与 Markdown', () => {
  const rows = [
    ['Method', 'Success', 'Time'],
    ['TEB', '92.5', '0.12'],
    ['TEB-CA', '97.8', '0.14'],
  ];
  const cols = [60, 220, 360];
  const items = [];
  rows.forEach((r, ri) => {
    const baseline = 700 - ri * 18;
    r.forEach((cell, ci) => items.push(item(cell, cols[ci], baseline, 10)));
  });
  const tables = reconstructTables(items, { pageWidth: 612, pageHeight: 792 });
  assert.equal(tables.length, 1);
  assert.equal(tables[0].rows.length, 3);
  assert.equal(tables[0].rows[0].join('|'), 'Method|Success|Time');
  assert.ok(tables[0].markdown.includes('| TEB-CA | 97.8 | 0.14 |'));
  assert.ok(tables[0].x0 >= 60 && tables[0].x1 <= 430);
});

test('reconstructTables 不把普通正文行误判为表格', () => {
  const items = [];
  for (let i = 0; i < 8; i += 1) {
    items.push(item('We present a survey of velocity obstacle methods for', 60, 700 - i * 14, 10));
  }
  assert.equal(reconstructTables(items, { pageWidth: 612, pageHeight: 792 }).length, 0);
});

test('extractDocumentBlocks 保留表格与独立公式，并附章节路径', async () => {
  const items = [
    item('1 Introduction', 60, 740, 14, 'F2'),
    item('We study planning under uncertainty in dense', 60, 710, 10),
    item('traffic scenarios with dynamic obstacles.', 60, 695, 10),
    item('x = argmin', 60, 660, 10, 'F3'),
    item('Method', 60, 620, 10),
    item('Rate', 260, 620, 10),
    item('TEB', 60, 602, 10),
    item('92.5', 260, 602, 10),
    item('TEB-CA', 60, 584, 10),
    item('97.8', 260, 584, 10),
    item('2 Conclusion', 60, 540, 14, 'F2'),
    item('The proposed method is effective.', 60, 510, 10),
  ];
  const content = {
    items,
    styles: { F1: { fontFamily: 'sans-serif' }, F2: { fontFamily: 'sans-serif' }, F3: { fontFamily: 'serif' } },
  };
  const doc = {
    numPages: 1,
    getPage: async () => ({
      getViewport: () => ({ width: 612, height: 792 }),
      getTextContent: async () => content,
      cleanup() {},
    }),
  };
  const blocks = await extractDocumentBlocks(doc);
  const kinds = blocks.map((b) => b.kind);
  assert.ok(kinds.includes('table'), `expected table block, got ${kinds}`);
  assert.ok(kinds.includes('formula'), `expected formula block, got ${kinds}`);
  const table = blocks.find((b) => b.kind === 'table');
  assert.ok(table.text.includes('| TEB-CA | 97.8 |'));
  assert.ok(blocks.every((b) => typeof b.section === 'string'));
  assert.ok(blocks.some((b) => b.section === '1 Introduction'));
  assert.ok(blocks.some((b) => b.section === '2 Conclusion'));
});

test('buildPageParagraphs 与 blocksToParas 对表格给出一致热区', () => {
  const items = [
    item('Method', 60, 700, 10),
    item('Rate', 260, 700, 10),
    item('TEB', 60, 682, 10),
    item('92.5', 260, 682, 10),
    item('TEB-CA', 60, 664, 10),
    item('97.8', 260, 664, 10),
  ];
  const { paras } = buildPageParagraphs(items, 612, 792, 0);
  const tables = paras.filter((p) => p.kind === 'table');
  assert.equal(tables.length, 1);
  assert.ok(tables[0].text.includes('| TEB-CA | 97.8 |'));
  assert.equal(tables[0].rects[0].y0, 82);
  assert.equal(tables[0].rects[0].y1, 128);

  const mapped = blocksToParas(
    [{ page: 0, order: 0, text: tables[0].text, x: 60, y: 700, w: 205, h: 46, kind: 'table', section: '1 Introduction' }],
    [{ width: 612, height: 792 }],
  );
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].kind, 'table');
  assert.equal(mapped[0].section, '1 Introduction');
  assert.equal(mapped[0].rects[0].y0, 92);
});

console.log(`\n${passed} tests passed`);
