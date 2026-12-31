/** 本地轻量 ONNX 解析模块纯函数单测（不依赖模型权重） */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { resizeRgb, cropRgb, toNchw, decodeBase64Bytes } from '../server/vision/image.mjs';
import { decodeStructure, parseTableHtml, tableMatrixToMarkdown } from '../server/vision/table.mjs';
import { decodeDetMap, decodeRec } from '../server/vision/ocr.mjs';
import { orderLines, detectColumnSplit } from '../server/vision/order.mjs';
import { LAYOUT_LABELS, LAYOUT_KIND } from '../server/vision/layout.mjs';
import { MODELS, MODEL_DIR, modelPath, requireModel, repairModels, visionStatus } from '../server/vision/models.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

await test('resizeRgb 双线性缩放保持 RGB 通道数', () => {
  const src = new Uint8Array([0, 0, 0, 255, 255, 255, 0, 0, 0, 255, 255, 255]);
  const out = resizeRgb(src, 2, 2, 1, 1, 3);
  assert.equal(out.length, 3);
  assert.ok(Math.abs(out[0] - 127.5) < 1);
  assert.ok(Math.abs(out[1] - 127.5) < 1);
  assert.ok(Math.abs(out[2] - 127.5) < 1);
});

await test('cropRgb 裁剪越界自动收敛', () => {
  const src = new Uint8Array(4 * 3 * 3).fill(7);
  const c = cropRgb(src, 2, 2, { x0: -5, y0: 0, x1: 10, y1: 10 }, 3);
  assert.equal(c.width, 2);
  assert.equal(c.height, 2);
  assert.equal(c.data.length, 12);
  assert.equal(c.data[0], 7);
});

await test('toNchw 归一化并按通道重排', () => {
  const hwc = new Float32Array([255, 0, 0]);
  const out = toNchw(hwc, 1, 1, { mean: [0, 0, 0], std: [1, 1, 1] });
  assert.equal(out[0], 1);
  assert.equal(out[1], 0);
  assert.equal(out[2], 0);
});

await test('decodeBase64Bytes 拒绝非法或超大输入', () => {
  assert.equal(decodeBase64Bytes(''), null);
  assert.equal(decodeBase64Bytes('x'.repeat(12 * 1024 * 1024)), null);
  assert.deepEqual([...decodeBase64Bytes(Buffer.from([1, 2, 3]).toString('base64'))], [1, 2, 3]);
});

await test('decodeStructure 折叠 CTC blank 与连续重复并停在 eos', () => {
  const C = 50;
  const probs = new Float32Array(8 * C);
  const set = (t, idx) => { probs[t * C + idx] = 0.99; };
  set(0, 4); set(1, 6); set(2, 48); set(3, 48); set(4, 5); set(5, 49); set(6, 0);
  const dict = ['<thead>', '</thead>', '<tbody>', '</tbody>', '<tr>', '</tr>', '<td>', '<td', '>'];
  const { html, tokenCount } = decodeStructure(probs, [1, 8, C], dict);
  assert.equal(html, '<tr><td></tr>');
  assert.equal(tokenCount, 3);
});

await test('parseTableHtml 与 tableMatrixToMarkdown 还原合并单元格', () => {
  const html = '<html><body><table><tr><td colspan="2">A</td></tr><tr><td>1</td><td>2</td></tr></table></body></html>';
  const matrix = parseTableHtml(html);
  assert.equal(matrix.length, 2);
  assert.equal(matrix[0][0].colspan, 2);
  const md = tableMatrixToMarkdown(matrix);
  assert.equal(md, '| A |  |\n| --- | --- |\n| 1 | 2 |');
});

await test('decodeRec 过滤 blank 与连续重复并映射字符表', () => {
  const C = 6;
  const probs = new Float32Array(7 * C);
  const set = (t, idx) => { probs[t * C + idx] = 0.9; };
  set(0, 1); set(1, 1); set(2, 0); set(3, 2); set(4, 0); set(5, 3); set(6, 0);
  assert.equal(decodeRec(probs, [1, 7, C], ['T', 'E', 'B']), 'TEB');
});

await test('decodeDetMap 合并相邻像素并过滤极小噪点', () => {
  const pw = 20, ph = 12;
  const prob = new Float32Array(pw * ph);
  for (let y = 2; y <= 4; y += 1) for (let x = 2; x <= 10; x += 1) prob[y * pw + x] = 0.9;
  prob[10 * pw + 18] = 0.9; // 单个噪点
  const boxes = decodeDetMap(prob, pw, ph, { minArea: 12 });
  assert.equal(boxes.length, 1);
  assert.ok(boxes[0].x0 >= 0 && boxes[0].x1 <= pw);
  assert.ok(boxes[0].y0 >= 0 && boxes[0].y1 <= ph);
});

await test('detectColumnSplit 与 orderLines 恢复双栏阅读顺序', () => {
  const lines = [
    { x0: 40, y0: 30, x1: 240, y1: 42, text: 'title' },
    { x0: 40, y0: 60, x1: 240, y1: 72, text: 'L1' },
    { x0: 340, y0: 60, x1: 540, y1: 72, text: 'R1' },
    { x0: 40, y0: 80, x1: 240, y1: 92, text: 'L2' },
    { x0: 340, y0: 80, x1: 540, y1: 92, text: 'R2' },
  ];
  const split = detectColumnSplit(lines, 580, 200);
  assert.ok(split && split.x > 260 && split.x < 320);
  const ordered = orderLines(lines, { pageWidth: 580, pageHeight: 200 });
  assert.deepEqual(ordered.map((l) => l.text), ['title', 'L1', 'L2', 'R1', 'R2']);
});

await test('内置模型注册表、类别映射与文件完整性', () => {
  assert.equal(LAYOUT_LABELS.length, 23);
  assert.equal(LAYOUT_KIND.table, 'table');
  assert.equal(LAYOUT_KIND.formula, 'formula');
  assert.ok(MODELS.layout && MODELS.table && MODELS.tableConfig && MODELS.ocrDet && MODELS.ocrRec && MODELS.ocrDict);
  const st = visionStatus();
  assert.equal(st.bundled, true);
  assert.equal(st.modelDir, MODEL_DIR);
  assert.equal(Object.keys(st.models).length, Object.keys(MODELS).length);
  for (const name of Object.keys(MODELS)) {
    assert.ok(MODELS[name].url.startsWith('https://'), `${name} 应有补齐下载地址`);
    assert.ok(modelPath(name).startsWith(MODEL_DIR), `${name} 应指向内置目录`);
    assert.equal(requireModel(name), modelPath(name), `${name} 内置文件应完好`);
    assert.equal(st.models[name].intact, true, `${name} 应完好`);
  }
});

await test('repairModels 对完好文件不联网，仅补齐缺失/损坏文件', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('完好文件不应触发联网');
  };
  try {
    const ok = await repairModels(Object.keys(MODELS));
    assert.ok(Object.values(ok.results).every((r) => r.action === 'ok' && r.ok));
  } finally {
    globalThis.fetch = origFetch;
  }

  const name = 'ocrDict';
  const spec = MODELS[name];
  const dest = modelPath(name);
  const backup = `${dest}.test-bak`;
  const original = fs.readFileSync(dest);
  fs.renameSync(dest, backup);
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, body: Readable.toWeb(fs.createReadStream(backup)) };
  };
  try {
    const out = await repairModels([name]);
    assert.deepEqual(urls, [spec.url]);
    assert.equal(out.results[name].action, 'downloaded');
    assert.equal(out.results[name].ok, true);
    assert.equal(out.models[name].intact, true);
    assert.deepEqual(fs.readFileSync(dest), original);
    // 补齐后再次检查应不再联网
    const again = await repairModels(Object.keys(MODELS));
    assert.equal(urls.length, 1);
    assert.ok(Object.values(again.results).every((r) => r.action === 'ok'));
  } finally {
    globalThis.fetch = origFetch;
    if (fs.existsSync(backup)) {
      try { fs.unlinkSync(dest); } catch {}
      fs.renameSync(backup, dest);
    }
  }
});

console.log(`\n${passed} tests passed`);
