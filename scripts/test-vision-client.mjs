/** 前端版面客户端纯函数单测 */
import assert from 'node:assert/strict';
import { shouldUseVision, imageBoxToPdf, ocrLinesToBlocks, hasSuspectedTable, rebuildDigitalTables } from '../public/vision-client.js';
import { textContentToItems, findTableCandidates, reconstructTables, tableRowsToMarkdown } from '../public/table-rules.mjs';
import { detectColumnSplit, orderLines } from '../server/vision/order.mjs';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

test('shouldUseVision 按模式与文字稀疏度分级触发（数字页不跑 OCR）', () => {
  assert.equal(shouldUseVision({ textChars: 1200, mode: 'off' }), null);
  assert.equal(shouldUseVision({ textChars: 1200, mode: 'auto' }), null);
  assert.deepEqual(shouldUseVision({ textChars: 1200, hasTables: true, mode: 'auto' }), ['layout']);
  assert.deepEqual(shouldUseVision({ textChars: 1200, complexLayout: true, mode: 'auto' }), ['layout']);
  assert.deepEqual(shouldUseVision({ textChars: 10, mode: 'auto' }), ['layout', 'table', 'ocr']);
  assert.deepEqual(shouldUseVision({ textChars: 1200, mode: 'on' }), ['layout']);
});

test('imageBoxToPdf 把图像像素坐标换算回 PDF 左下原点空间', () => {
  const result = { pdfWidth: 612, pdfHeight: 792, imageWidth: 306, imageHeight: 396 };
  const box = imageBoxToPdf({ x0: 30, y0: 40, x1: 270, y1: 80 }, result);
  assert.equal(box.x0, 60);
  assert.equal(box.x1, 540);
  assert.equal(box.yTop, 712);
  assert.equal(box.yBottom, 632);
});

test('ocrLinesToBlocks 用表格 Markdown 替换零散 OCR 行并保留坐标', () => {
  const result = {
    pdfWidth: 612, pdfHeight: 792, imageWidth: 306, imageHeight: 396,
    regions: [
      { kind: 'heading', x0: 10, y0: 10, x1: 200, y1: 30 },
      { kind: 'table', x0: 10, y0: 100, x1: 280, y1: 180 },
    ],
    ocrLines: [
      { text: '1 Introduction', x0: 12, y0: 12, x1: 180, y1: 28 },
      { text: 'Method', x0: 12, y0: 102, x1: 60, y1: 116 },
      { text: 'TEB', x0: 12, y0: 130, x1: 50, y1: 144 },
      { text: 'Body text here.', x0: 12, y0: 210, x1: 260, y1: 224 },
    ],
    tables: [{ x0: 10, y0: 100, x1: 280, y1: 180, markdown: '| Method |\n| --- |\n| TEB |' }],
  };
  const blocks = ocrLinesToBlocks(result, 2);
  assert.equal(blocks.length, 3);
  assert.ok(blocks.every((b) => b.page === 2 && b.engine === 'vision'));
  const table = blocks.find((b) => b.kind === 'table');
  assert.ok(table.text.includes('| TEB |'));
  assert.equal(table.y, 592); // 792 - 100*2
  assert.ok(blocks.some((b) => b.kind === 'heading' && b.text === '1 Introduction'));
  assert.ok(blocks.some((b) => b.kind === 'body' && b.text === 'Body text here.'));
});

test('detectColumnSplit 与 orderLines 保持宽标题先于双栏内容', () => {
  const items = [
    { x0: 40, y0: 20, x1: 540, y1: 40, text: 'Wide title' },
    { x0: 40, y0: 60, x1: 240, y1: 75, text: 'L1' },
    { x0: 340, y0: 60, x1: 540, y1: 75, text: 'R1' },
    { x0: 40, y0: 80, x1: 240, y1: 95, text: 'L2' },
    { x0: 340, y0: 80, x1: 540, y1: 95, text: 'R2' },
  ];
  const split = detectColumnSplit(items, 580, 200);
  assert.ok(split && split.x > 260 && split.x < 320);
  assert.deepEqual(orderLines(items, { pageWidth: 580, pageHeight: 200 }).map((i) => i.text), ['Wide title', 'L1', 'L2', 'R1', 'R2']);
});

test('ocrLinesToBlocks 保留双栏阅读顺序并按位置插入表格', () => {
  const result = {
    pdfWidth: 612, pdfHeight: 792, imageWidth: 306, imageHeight: 396,
    regions: [],
    ocrLines: [
      { text: 'Wide title', x0: 12, y0: 10, x1: 280, y1: 24 },
      { text: 'L1', x0: 12, y0: 40, x1: 140, y1: 54 },
      { text: 'L2', x0: 12, y0: 60, x1: 140, y1: 74 },
      { text: 'R1', x0: 170, y0: 40, x1: 290, y1: 54 },
      { text: 'R2', x0: 170, y0: 60, x1: 290, y1: 74 },
      { text: 'After', x0: 12, y0: 200, x1: 280, y1: 214 },
    ],
    tables: [{ x0: 12, y0: 120, x1: 280, y1: 180, markdown: '| A |\n| --- |\n| 1 |' }],
  };
  const blocks = ocrLinesToBlocks(result, 0);
  assert.deepEqual(
    blocks.map((b) => b.text),
    ['Wide title', 'L1', 'L2', 'R1', 'R2', '| A |\n| --- |\n| 1 |', 'After'],
  );
  assert.equal(blocks.find((b) => b.kind === 'table').y, 552); // 792 - 120*2
});

function item(str, x, baseline, size = 10) {
  const w = str.length * size * 0.5;
  return { str, transform: [size, 0, 0, size, x, baseline], width: w, height: size };
}

test('textContentToItems 与 findTableCandidates 零模型发现疑似漏表', () => {
  const content = { items: [] };
  const cols = [60, 220, 360];
  ['Method', 'TEB', 'TEB-CA'].forEach((row, ri) => {
    ['A', 'B', 'C'].forEach((cell, ci) => content.items.push(item(cell, cols[ci], 700 - ri * 18)));
  });
  const items = textContentToItems(content);
  assert.equal(items.length, 9);
  assert.ok(items[0].x0 === 60 && items[0].size === 10);
  assert.equal(findTableCandidates(items).length, 1);
  assert.equal(hasSuspectedTable(items), true);
  assert.equal(hasSuspectedTable(items, [{ x0: 50, x1: 450, yTop: 710, yBottom: 650 }]), false);
});

test('rebuildDigitalTables 用版面框+文本层还原表格，跳过已有规则表格', () => {
  const cols = [60, 220, 360];
  const items = [];
  ['Method', 'TEB', 'TEB-CA'].forEach((row, ri) => {
    ['A', 'B', 'C'].forEach((cell, ci) => items.push(item(cell, cols[ci], 700 - ri * 18)));
  });
  const result = {
    pdfWidth: 612, pdfHeight: 792, imageWidth: 306, imageHeight: 396,
    regions: [{ kind: 'table', x0: 25, y0: 40, x1: 230, y1: 80 }],
  };
  const glyphs = textContentToItems({ items });
  const hits = rebuildDigitalTables(glyphs, result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].block.engine, 'vision-text');
  assert.ok(hits[0].block.text.includes('| A | B | C |'));
  assert.equal(rebuildDigitalTables(glyphs, result, [hits[0].block]).length, 0);
});

console.log(`\n${passed} tests passed`);
