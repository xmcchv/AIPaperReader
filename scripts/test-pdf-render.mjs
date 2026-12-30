/**
 * PDF 原文栏大文件渲染保护与 HTTP Range 流式响应单元测试（纯 Node，不触碰真实论文库）。
 *   node scripts/test-pdf-render.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { PDF_RENDER_LIMITS, computeRenderRatio } from '../public/pdfview.js';
import { parseByteRange, serveFile } from '../server/shared/http.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed}. ${name}`);
}

await test('常规 A4 页在 142% + DPR 2 下保持原清晰度', () => {
  const ratio = computeRenderRatio(596 * 1.42, 842 * 1.42, 2);
  assert.equal(ratio, 2);
});

await test('高倍缩放受单页像素与纹理边长上限约束', () => {
  const w = 596 * 3;
  const h = 842 * 3;
  const ratio = computeRenderRatio(w, h, 3);
  assert(ratio <= 2);
  assert(w * h * ratio * ratio <= PDF_RENDER_LIMITS.MAX_PAGE_PIXELS + 1);
  assert(Math.max(w, h) * ratio <= PDF_RENDER_LIMITS.MAX_CANVAS_EDGE);
});

await test('超大页不会突破纹理单边上限且倍率始终有效', () => {
  const ratio = computeRenderRatio(40000, 30000, 2);
  assert(Number.isFinite(ratio) && ratio > 0);
  assert(40000 * ratio <= PDF_RENDER_LIMITS.MAX_CANVAS_EDGE);
  assert(30000 * ratio <= PDF_RENDER_LIMITS.MAX_CANVAS_EDGE);
  const nanRatio = computeRenderRatio(NaN, -10, NaN);
  assert(Number.isFinite(nanRatio) && nanRatio > 0);
});

await test('缓存预算本身足够保守', () => {
  assert(PDF_RENDER_LIMITS.MAX_LIVE_PAGES <= 8);
  assert(PDF_RENDER_LIMITS.MAX_LIVE_BYTES <= 128 * 1024 * 1024);
});

await test('parseByteRange 支持开区间、后缀与截断', () => {
  assert.equal(parseByteRange(undefined, 1000), null);
  assert.equal(parseByteRange('items=0-10', 1000), null);
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseByteRange('bytes=800-2000', 1000), { start: 800, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-200', 1000), { start: 800, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-5000', 1000), { start: 0, end: 999 });
});

await test('parseByteRange 对越界与非法区间返回 invalid，多段回退全量', () => {
  assert.deepEqual(parseByteRange('bytes=1000-1001', 1000), { invalid: true });
  assert.deepEqual(parseByteRange('bytes=900-800', 1000), { invalid: true });
  assert.deepEqual(parseByteRange('bytes=-0', 1000), { invalid: true });
  assert.deepEqual(parseByteRange('bytes=-', 1000), { invalid: true });
  assert.equal(parseByteRange('bytes=0-10,20-30', 1000), null);
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-http-range-'));
const pdfFile = path.join(tmpDir, 'sample.pdf');
const payload = Buffer.alloc(200000);
for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
fs.writeFileSync(pdfFile, payload);

const server = http.createServer((req, res) => {
  if (req.url === '/pdf') serveFile(res, pdfFile, { req });
  else serveFile(res, path.join(tmpDir, 'missing.pdf'), { req });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  await test('serveFile 全量 GET / HEAD / ETag 304', async () => {
    const full = await fetch(`${base}/pdf`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(full.headers.get('content-length')), payload.length);
    const etag = full.headers.get('etag');
    assert(etag);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);

    const head = await fetch(`${base}/pdf`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), payload.length);
    assert.equal((await head.text()).length, 0);

    const cached = await fetch(`${base}/pdf`, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
  });

  await test('serveFile Range 206 精确返回切片，非法区间 416，缺失文件 404', async () => {
    const part = await fetch(`${base}/pdf`, { headers: { Range: 'bytes=1024-4095' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 1024-4095/${payload.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), payload.subarray(1024, 4096));

    const suffix = await fetch(`${base}/pdf`, { headers: { Range: 'bytes=-100' } });
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(payload.length - 100));

    const bad = await fetch(`${base}/pdf`, { headers: { Range: `bytes=${payload.length}-` } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${payload.length}`);

    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed} 项 PDF 渲染保护与 Range 测试通过`);
