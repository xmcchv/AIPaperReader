/**
 * 后端轻量 ONNX 版面解析客户端（按需触发、失败静默降级）。
 * 数字原生 PDF 优先走 pdf.js 文本层 + 规则分块；只有扫描页或复杂版式才渲染低分辨率页面图请求后端。
 */

import { annotateSections } from './outline-tree.mjs';

const cache = new Map(); // `${hash}:${page}:${need}` → 分析结果，避免同一页重复推理
let visionMode = null;

async function getVisionMode() {
  if (visionMode !== null) return visionMode;
  try {
    const res = await fetch('/api/vision/status', { cache: 'no-store' });
    if (!res.ok) return (visionMode = 'off');
    const data = await res.json();
    visionMode = data.mode || 'auto';
  } catch {
    visionMode = 'off';
  }
  return visionMode;
}

/** 把 Uint8ClampedArray RGBA 转成 RGB base64 */
function rgbaToRgbBase64(rgba) {
  const n = rgba.length / 4;
  const chunks = [];
  const step = 0x8000;
  for (let start = 0; start < n; start += step) {
    const end = Math.min(n, start + step);
    const buf = new Uint8Array((end - start) * 3);
    for (let i = start; i < end; i += 1) {
      const s = i * 4;
      const d = (i - start) * 3;
      buf[d] = rgba[s];
      buf[d + 1] = rgba[s + 1];
      buf[d + 2] = rgba[s + 2];
    }
    chunks.push(String.fromCharCode.apply(null, buf));
  }
  return btoa(chunks.join(''));
}

/** 用 pdf.js 把一页渲染成低分辨率 RGB 位图（长边 ≤ maxSide） */
export async function renderPageRgb(page, maxSide = 800) {
  const full = page.getViewport({ scale: 1 });
  const scale = Math.min(maxSide / Math.max(full.width, full.height), 1);
  const viewport = page.getViewport({ scale });
  const width = Math.max(16, Math.floor(viewport.width));
  const height = Math.max(16, Math.floor(viewport.height));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  try {
    await page.render({ canvasContext: ctx, viewport }).promise;
  } catch {
    return null;
  }
  const rgba = ctx.getImageData(0, 0, width, height).data;
  canvas.width = 0;
  canvas.height = 0;
  return { width, height, rgb: rgbaToRgbBase64(rgba), pdfWidth: full.width, pdfHeight: full.height };
}

/** 是否需要后端版面/ocr 增强 */
export function shouldUseVision({ textChars = 0, hasTables = false, complexLayout = false, mode = 'auto' } = {}) {
  if (mode === 'off') return null;
  if (mode === 'on') return ['layout', 'table', 'ocr'];
  if (textChars < 60) return ['layout', 'table', 'ocr']; // 扫描页
  if (hasTables) return ['layout', 'table'];
  if (complexLayout) return ['layout'];
  return null;
}

/** 调用后端分析；任何失败都返回 null，调用方直接走纯规则路径 */
export async function analyzePage(page, { hash = '', pageIndex = 0, need = ['layout'], maxSide = 800, timeout = 60000 } = {}) {
  const key = `${hash}:${pageIndex}:${need.join(',')}`;
  if (cache.has(key)) return cache.get(key);
  const mode = await getVisionMode();
  if (mode === 'off') return null;
  const image = await renderPageRgb(page, maxSide);
  if (!image) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const post = async (payload) => {
    const res = await fetch('/api/vision/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        width: image.width,
        height: image.height,
        channels: 3,
        rgb: image.rgb,
        ...payload,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.ok ? data : null;
  };
  try {
    const baseNeed = [...new Set([...need.filter((n) => n !== 'table'), 'layout'])];
    const first = await post({ need: baseNeed });
    if (!first) return null;
    const out = {
      ...first,
      tables: [],
      pdfWidth: image.pdfWidth,
      pdfHeight: image.pdfHeight,
      imageWidth: image.width,
      imageHeight: image.height,
    };
    // 两阶段：先由版面检测定位表格区域，再只对这些区域做结构识别
    const tableBoxes = (first.regions || []).filter((r) => r.kind === 'table').map((r) => ({
      x0: Math.max(0, Math.floor(r.x0)),
      y0: Math.max(0, Math.floor(r.y0)),
      x1: Math.min(image.width, Math.ceil(r.x1)),
      y1: Math.min(image.height, Math.ceil(r.y1)),
    }));
    if (need.includes('table') && tableBoxes.length) {
      const second = await post({ need: ['table'], regions: tableBoxes, texts: first.ocrLines || [] });
      if (second?.tables?.length) out.tables = second.tables;
    }
    cache.set(key, out);
    return out;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 图像像素坐标 → PDF 用户空间（原点左下，y 向上） */
export function imageBoxToPdf(box, result) {
  const sx = (result.pdfWidth || 1) / (result.imageWidth || 1);
  const sy = (result.pdfHeight || 1) / (result.imageHeight || 1);
  return {
    x0: box.x0 * sx,
    x1: box.x1 * sx,
    yTop: result.pdfHeight - box.y0 * sy,
    yBottom: result.pdfHeight - box.y1 * sy,
  };
}

/** OCR 行 + 版面区域 → 统一 block 列表（扫描页专用，坐标换算回 PDF 空间） */
export function ocrLinesToBlocks(result, pageIndex = 0) {
  const lines = result?.ocrLines || [];
  if (!lines.length) return [];
  const regions = result?.regions || [];
  const tables = result?.tables || [];
  const kindOf = (line) => {
    const cx = (line.x0 + line.x1) / 2;
    const cy = (line.y0 + line.y1) / 2;
    const hit = regions.find((r) => cx >= r.x0 - 4 && cx <= r.x1 + 4 && cy >= r.y0 - 4 && cy <= r.y1 + 4);
    if (hit) {
      if (hit.kind === 'body' || hit.kind === 'text' || hit.kind === 'table') return 'body';
      return hit.kind;
    }
    return 'body';
  };
  const inTable = (line) => tables.some((t) =>
    line.x0 >= t.x0 - 4 && line.x1 <= t.x1 + 4 && line.y0 >= t.y0 - 4 && line.y1 <= t.y1 + 4);
  // 后端 orderLines 已恢复双栏阅读顺序，这里保持行序，不按 y 重排
  const body = [];
  for (const line of lines) {
    if (inTable(line)) continue;
    const text = String(line.text || '').trim();
    if (!text) continue;
    const rect = imageBoxToPdf(line, result);
    body.push({
      page: pageIndex,
      order: 0,
      text,
      x: rect.x0,
      y: rect.yTop,
      w: Math.max(1, rect.x1 - rect.x0),
      h: Math.max(1, rect.yTop - rect.yBottom),
      size: Math.max(6, rect.yTop - rect.yBottom),
      kind: kindOf(line),
      engine: 'vision',
    });
  }
  // 表格区域用完整 Markdown 替换零散 OCR 行，并按版面位置插入阅读序列
  const out = body.slice();
  for (const t of tables) {
    const rect = imageBoxToPdf(t, result);
    const block = {
      page: pageIndex,
      order: 0,
      text: t.markdown,
      x: rect.x0,
      y: rect.yTop,
      w: Math.max(1, rect.x1 - rect.x0),
      h: Math.max(1, rect.yTop - rect.yBottom),
      size: 10,
      kind: 'table',
      engine: 'vision',
    };
    let insertAt = out.findIndex((b) => b.y <= rect.yTop);
    if (insertAt < 0) insertAt = out.length;
    out.splice(insertAt, 0, block);
  }
  return out.map((b, i) => ({ ...b, order: i }));
}

/** 清空缓存（切换论文或模型配置后调用） */
export function clearVisionCache() {
  cache.clear();
  visionMode = null;
}

/**
 * 对 extractDocumentBlocks 的结果做可选增强：
 * - 扫描页（文字层缺失）：用 OCR + 版面区域补齐整页 blocks
 * - 数字页：仅补充后端识别出的表格，不改写已有正文分块
 */
export async function enhanceBlocksWithVision(doc, blocks, { hash = '', quiet = false, onProgress } = {}) {
  const mode = await getVisionMode();
  if (mode === 'off' || !Array.isArray(blocks)) return blocks;
  const byPage = new Map();
  for (const b of blocks) {
    const p = Number(b.page) || 0;
    byPage.set(p, (byPage.get(p) || 0) + String(b.text || '').length);
  }
  const added = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const chars = byPage.get(i - 1) || 0;
    const need = shouldUseVision({ textChars: chars, mode });
    if (!need) { if (page.cleanup) page.cleanup(); continue; }
    if (!quiet && onProgress) onProgress(i, doc.numPages, 'vision');
    const res = await analyzePage(page, { hash, pageIndex: i - 1, need });
    if (res && chars < 60 && res.ocrLines?.length) {
      added.push(...ocrLinesToBlocks(res, i - 1));
    } else if (res?.tables?.length) {
      const hasTable = blocks.some((b) => b.page === i - 1 && b.kind === 'table');
      if (!hasTable) {
        for (const t of res.tables) {
          const rect = imageBoxToPdf(t, res);
          added.push({
            page: i - 1,
            order: blocks.length + added.length,
            text: t.markdown,
            x: rect.x0,
            y: rect.yTop,
            w: Math.max(1, rect.x1 - rect.x0),
            h: Math.max(1, rect.yTop - rect.yBottom),
            size: 10,
            kind: 'table',
            engine: 'vision',
          });
        }
      }
    }
    if (page.cleanup) page.cleanup();
  }
  if (!added.length) return blocks;
  const merged = blocks.concat(added).sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const ordered = merged.map((b, i) => ({ ...b, order: i }));
  const { sections, byBlock } = annotateSections(ordered);
  ordered.forEach((b, i) => { b.section = b.section || byBlock[i] || ''; });
  ordered.sections = sections;
  return ordered;
}
