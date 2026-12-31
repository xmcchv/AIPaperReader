/**
 * RapidOCR（PP-OCRv4 mobile，det 4.75 MB + rec 10.84 MB + cls 0.59 MB）纯 WASM 推理。
 * 仅用于扫描页或文字层极稀疏的页面；数字原生 PDF 一律使用 pdf.js 原生文本层。
 */
import fs from 'node:fs';
import { cropRgb, resizeRgb, toNchw } from './image.mjs';
import { ensureModel, modelPath } from './models.mjs';
import { runInference } from './runtime.mjs';

const DET_MEAN = [0.485, 0.456, 0.406];
const DET_STD = [0.229, 0.224, 0.225];
const REC_MEAN = [0.5, 0.5, 0.5];
const REC_STD = [0.5, 0.5, 0.5];

let cachedChars = null;
export function loadOcrChars() {
  if (cachedChars) return cachedChars;
  const file = modelPath('ocrDict');
  try {
    const text = fs.readFileSync(file, 'utf8');
    cachedChars = text.replace(/\r/g, '').split('\n').filter((s) => s.length > 0);
  } catch {
    cachedChars = [];
  }
  return cachedChars;
}

/** 把动态尺寸补成 32 的倍数（det 的 4 次下采样 +  backbone 整除要求） */
function detSize(width, height, maxSide = 960) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.max(32, Math.round((width * scale) / 32) * 32);
  const h = Math.max(32, Math.round((height * scale) / 32) * 32);
  return { w, h, scaleX: w / width, scaleY: h / height };
}

/** DBNet 概率图 → 文本行四边形（简化膨胀 + 连通域） */
export function decodeDetMap(prob, pw, ph, { threshold = 0.3, minArea = 12 } = {}) {
  const mask = new Uint8Array(pw * ph);
  for (let i = 0; i < mask.length; i += 1) mask[i] = prob[i] > threshold ? 1 : 0;
  // 3×3 膨胀，把断裂笔画连成行
  const dil = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y += 1) {
    for (let x = 0; x < pw; x += 1) {
      if (!mask[y * pw + x]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= ph) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= pw) continue;
          dil[ny * pw + nx] = 1;
        }
      }
    }
  }
  const visited = new Uint8Array(pw * ph);
  const boxes = [];
  const stack = [];
  for (let y = 0; y < ph; y += 1) {
    for (let x = 0; x < pw; x += 1) {
      const start = y * pw + x;
      if (!dil[start] || visited[start]) continue;
      stack.length = 0;
      stack.push(start);
      visited[start] = 1;
      let x0 = x, x1 = x, y0 = y, y1 = y, area = 0;
      while (stack.length) {
        const p = stack.pop();
        const py = Math.floor(p / pw);
        const px = p - py * pw;
        area += 1;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = px + dx, ny = py + dy;
          if (nx < 0 || nx >= pw || ny < 0 || ny >= ph) continue;
          const np = ny * pw + nx;
          if (dil[np] && !visited[np]) { visited[np] = 1; stack.push(np); }
        }
      }
      if (area < minArea) continue;
      // 导出的 ONNX 已包含上采样：概率图与 det 输入同分辨率，无需再乘下采样倍数
      boxes.push({
        x0: Math.max(0, x0 - 1),
        y0: Math.max(0, y0 - 2),
        x1: Math.min(pw, x1 + 2),
        y1: Math.min(ph, y1 + 3),
        area,
      });
    }
  }
  return boxes;
}

/** CTC 贪心解码：去掉 blank(0) 与连续重复，映射字符表 */
export function decodeRec(probs, dims, chars = loadOcrChars()) {
  const T = dims[1];
  const C = dims[2];
  let out = '';
  let prev = -1;
  for (let t = 0; t < T; t += 1) {
    let best = 0;
    let score = -1;
    for (let c = 0; c < C; c += 1) {
      const v = probs[t * C + c];
      if (v > score) { score = v; best = c; }
    }
    if (best === 0 || best === prev) { prev = best; continue; }
    prev = best;
    const idx = best - 1;
    if (idx >= 0 && idx < chars.length) out += chars[idx];
  }
  return out.trim();
}

/** 识别一行文本；输入为该行的 RGB 位图 */
async function recognizeLine(lineRgb) {
  const chars = loadOcrChars();
  const ratio = lineRgb.width / Math.max(1, lineRgb.height);
  const w = Math.max(32, Math.min(1024, Math.round(48 * ratio / 8) * 8));
  const h = 48;
  const resized = resizeRgb(lineRgb.data, lineRgb.width, lineRgb.height, w, h, 3);
  const input = toNchw(resized, w, h, { mean: REC_MEAN, std: REC_STD });
  const out = await runInference('ocrRec', (ort) => ({
    x: new ort.Tensor('float32', input, [1, 3, h, w]),
  }));
  const rec = out['softmax_11.tmp_0'] || Object.values(out)[0];
  return decodeRec(rec.data, rec.dims, chars);
}

/**
 * 扫描页整页 OCR。
 * @param {{data,width,height,channels?}} image
 * @returns {Promise<Array<{text:string,x0,y0,x1,y1,score:number}>>}
 */
export async function ocrPage(image, { maxSide = 1280, threshold = 0.3 } = {}) {
  await ensureModel('ocrDict');
  const { data, width, height, channels = 3 } = image;
  const { w, h, scaleX, scaleY } = detSize(width, height, maxSide);
  const rgb = resizeRgb(data, width, height, w, h, channels);
  const input = toNchw(rgb, w, h, { mean: DET_MEAN, std: DET_STD });
  const detOut = await runInference('ocrDet', (ort) => ({
    x: new ort.Tensor('float32', input, [1, 3, h, w]),
  }));
  const detKey = Object.keys(detOut)[0];
  const prob = detOut[detKey].data;
  const dims = detOut[detKey].dims;
  const pw = dims[3];
  const ph = dims[2];
  const boxes = decodeDetMap(prob, pw, ph, { threshold }).map((b) => ({
    x0: Math.max(0, Math.min(width, b.x0 / scaleX)),
    y0: Math.max(0, Math.min(height, b.y0 / scaleY)),
    x1: Math.max(0, Math.min(width, b.x1 / scaleX)),
    y1: Math.max(0, Math.min(height, b.y1 / scaleY)),
  }));
  const lines = [];
  for (const box of boxes) {
    const bw = box.x1 - box.x0;
    const bh = box.y1 - box.y0;
    if (bw < 8 || bh < 6) continue;
    const crop = cropRgb(data, width, height, box, channels);
    const text = await recognizeLine(crop);
    if (text) lines.push({ ...box, text, score: 1 });
  }
  return lines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}
