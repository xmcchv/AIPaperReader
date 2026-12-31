/**
 * 后端轻量 ONNX 版面解析客户端（按需触发、失败静默降级）。
 *
 * 分级策略：
 * - 扫描页（文本层缺失）：版面检测 + 表格结构 + OCR，整页以 OCR 重建
 * - 数字原生页：只用版面模型定位表格区域，再由 pdf.js 文本层坐标重建 Markdown 表格；
 *   不跑 OCR（数字页 OCR 既慢又比文本层差），也不把 OCR 乱码追加进正文
 */

import { annotateSections } from './outline-tree.mjs';
import { reconstructTables, textContentToItems, findTableCandidates, insideTable } from './table-rules.mjs';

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

/** 把 RGBA 转成 RGB base64，可只编码指定裁剪框 */
function rgbaToRgbBase64(rgba, width = 0, height = 0, box = null) {
  const stride = width || rgba.length / 4;
  const x0 = box ? Math.max(0, Math.floor(box.x0)) : 0;
  const y0 = box ? Math.max(0, Math.floor(box.y0)) : 0;
  const x1 = box ? Math.min(stride, Math.ceil(box.x1)) : stride;
  const y1 = box ? Math.min(height || rgba.length / 4, Math.ceil(box.y1)) : (height || rgba.length / 4);
  const cw = Math.max(0, x1 - x0);
  const ch = Math.max(0, y1 - y0);
  const chunks = [];
  const step = 0x8000;
  for (let y = y0; y < y0 + ch; y += 1) {
    const rowStart = y * stride;
    for (let x = x0; x < x0 + cw; x += step) {
      const end = Math.min(x0 + cw, x + step);
      const buf = new Uint8Array((end - x) * 3);
      for (let i = x; i < end; i += 1) {
        const s = (rowStart + i) * 4;
        const d = (i - x) * 3;
        buf[d] = rgba[s];
        buf[d + 1] = rgba[s + 1];
        buf[d + 2] = rgba[s + 2];
      }
      chunks.push(String.fromCharCode.apply(null, buf));
    }
  }
  return { rgb: btoa(chunks.join('')), width: cw, height: ch };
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
  return {
    width, height, rgba,
    rgb: rgbaToRgbBase64(rgba, width, height).rgb,
    pdfWidth: full.width, pdfHeight: full.height,
  };
}

/**
 * 是否需要后端版面/ocr 增强。
 * 数字原生页只请求 layout（表格由文本层重建）；OCR 严格限于扫描页。
 */
export function shouldUseVision({ textChars = 0, hasTables = false, complexLayout = false, mode = 'auto' } = {}) {
  if (mode === 'off') return null;
  if (textChars < 60) return ['layout', 'table', 'ocr']; // 扫描页
  if (mode === 'on') return ['layout'];
  if (hasTables || complexLayout) return ['layout']; // auto：仅疑似漏表 / 复杂版式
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
      // 只上传表格裁剪区域，避免第二次请求重传整页 ~3.6MB base64
      const crop = {
        x0: Math.min(...tableBoxes.map((b) => b.x0)),
        y0: Math.min(...tableBoxes.map((b) => b.y0)),
        x1: Math.max(...tableBoxes.map((b) => b.x1)),
        y1: Math.max(...tableBoxes.map((b) => b.y1)),
      };
      const cropped = rgbaToRgbBase64(image.rgba, image.width, image.height, crop);
      const localBoxes = tableBoxes.map((b) => ({
        x0: b.x0 - crop.x0, y0: b.y0 - crop.y0,
        x1: b.x1 - crop.x0, y1: b.y1 - crop.y0,
      }));
      const localTexts = (first.ocrLines || [])
        .filter((t) => t.x0 >= crop.x0 - 4 && t.x1 <= crop.x1 + 4 && t.y0 >= crop.y0 - 4 && t.y1 <= crop.y1 + 4)
        .map((t) => ({ ...t, x0: t.x0 - crop.x0, y0: t.y0 - crop.y0, x1: t.x1 - crop.x0, y1: t.y1 - crop.y0 }));
      const second = await post({
        width: cropped.width,
        height: cropped.height,
        rgb: cropped.rgb,
        need: ['table'],
        regions: localBoxes,
        texts: localTexts,
      });
      if (second?.tables?.length) {
        out.tables = second.tables.map((t) => ({
          ...t,
          x0: t.x0 + crop.x0, y0: t.y0 + crop.y0,
          x1: t.x1 + crop.x0, y1: t.y1 + crop.y0,
        }));
      }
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

function overlapRatio(block, rect) {
  const ox = Math.max(0, Math.min(block.x + block.w, rect.x1) - Math.max(block.x, rect.x0));
  const oy = Math.max(0, Math.min(block.y, rect.yTop) - Math.max(block.y - block.h, rect.yBottom));
  return ox * oy / Math.max(1, block.w * block.h);
}

/** 零模型判断：剔除已有规则表格覆盖的字形后，是否仍有疑似漏表 */
export function hasSuspectedTable(items, existingTables = []) {
  const remain = items.filter((it) => !existingTables.some((t) => insideTable(it, t, 3)));
  return findTableCandidates(remain).length > 0;
}

/** 重建表格质量门禁：拒绝列数失控、表头残缺、空格过多的伪表格 */
function tableQualityOk(rows) {
  if (!rows || rows.length < 2) return false;
  const cols = Math.max(...rows.map((r) => r.length));
  if (cols < 2 || cols > 8) return false;
  const headFill = rows[0].filter(Boolean).length / cols;
  const fill = rows.flat().filter(Boolean).length / (rows.length * cols);
  const activeCols = Array.from({ length: cols }, (_, c) => rows.some((r) => r[c])).filter(Boolean).length;
  return headFill >= 0.5 && fill >= 0.45 && activeCols >= 2;
}

/** 按版面表格框裁剪 pdf.js 文本层字形，重建 Markdown 表格（数字页专用） */
export function rebuildDigitalTables(items, result, existingTables = []) {
  const out = [];
  for (const r of (result.regions || []).filter((x) => x.kind === 'table')) {
    const rect = imageBoxToPdf(r, result);
    if (existingTables.some((b) => overlapRatio(b, rect) > 0.3)) continue;
    const inBox = items.filter((it) =>
      it.x0 >= rect.x0 - 4 && it.x1 <= rect.x1 + 4 && it.top <= rect.yTop + 4 && it.bottom >= rect.yBottom - 4);
    const rebuilt = reconstructTables(inBox, {
      pageWidth: result.pdfWidth, pageHeight: result.pdfHeight, loose: true,
    });
    if (!rebuilt.length || !tableQualityOk(rebuilt[0].rows)) continue;
    const t = rebuilt[0];
    out.push({
      rect,
      block: {
        page: 0,
        order: 0,
        text: t.markdown,
        x: t.x0,
        y: t.yTop,
        w: Math.max(1, t.x1 - t.x0),
        h: Math.max(1, t.yTop - t.yBottom),
        size: 10,
        kind: 'table',
        engine: 'vision-text',
      },
    });
  }
  return out;
}

/**
 * 对 extractDocumentBlocks 的结果做可选增强：
 * - 扫描页（文字层缺失）：用 OCR + 版面区域补齐整页 blocks
 * - 数字原生页：用版面模型定位表格区域，再用 pdf.js 文本层坐标重建 Markdown，
 *   替换该区域内原本散成正文的文字块；OCR 不参与，避免乱码污染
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
  const replaced = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const chars = byPage.get(i - 1) || 0;
    const tc = await page.getTextContent().catch(() => null);
    const items = tc ? textContentToItems(tc) : [];
    const existingTables = blocks.filter((b) => b.page === i - 1 && b.kind === 'table');
    const hasTables = chars >= 60 && hasSuspectedTable(items, existingTables);
    const need = shouldUseVision({ textChars: chars, hasTables, mode });
    if (!need) { if (page.cleanup) page.cleanup(); continue; }
    if (!quiet && onProgress) onProgress(i, doc.numPages, 'vision');
    const res = await analyzePage(page, { hash, pageIndex: i - 1, need });
    if (res && chars < 60 && res.ocrLines?.length) {
      added.push(...ocrLinesToBlocks(res, i - 1));
    } else if (res && chars >= 60) {
      // 数字页：版面模型只用来定位表格框，内容一律取 pdf.js 文本层
      for (const hit of rebuildDigitalTables(items, res, existingTables)) {
        replaced.push({ page: i - 1, rect: hit.rect });
        added.push({ ...hit.block, page: i - 1 });
      }
    }
    if (page.cleanup) page.cleanup();
  }
  if (!added.length) return blocks;
  const merged = blocks
    .filter((b) => !replaced.some((r) =>
      r.page === b.page && (b.kind === 'body' || b.kind === 'caption' || !b.kind) && overlapRatio(b, r.rect) > 0.55))
    .concat(added)
    .sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const ordered = merged.map((b, i) => ({ ...b, order: i }));
  const { sections, byBlock } = annotateSections(ordered);
  ordered.forEach((b, i) => { b.section = b.section || byBlock[i] || ''; });
  ordered.sections = sections;
  return ordered;
}
