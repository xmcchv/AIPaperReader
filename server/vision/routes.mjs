/**
 * 本地轻量版面解析 API（使用内置模型，离线可用，缺失时自动降级到纯规则）。
 *   GET  /api/vision/status     内置模型就绪状态
 *   POST /api/vision/check      检查内置模型文件是否齐全（兼容 /api/vision/download）
 *   POST /api/vision/analyze    版面 / 表格 / OCR / 阅读顺序
 */
import { sendJson, readBody, HttpError } from '../shared/http.mjs';
import { loadConfig } from '../shared/config.mjs';
import { MODELS, checkModels, visionStatus } from './models.mjs';
import { decodeBase64Bytes, cropRgb } from './image.mjs';
import { detectLayout } from './layout.mjs';
import { recognizeTable, linesToTable } from './table.mjs';
import { ocrPage } from './ocr.mjs';
import { orderLines, orderRegions } from './order.mjs';

const NEED = new Set(['layout', 'table', 'ocr']);

export async function handleVisionApi(req, res, url) {
  const pathname = url.pathname;
  const cfg = loadConfig();
  const mode = cfg.pdf_layout || 'auto';

  if (req.method === 'GET' && pathname === '/api/vision/status') {
    sendJson(res, 200, { ok: true, mode, ...visionStatus() });
    return true;
  }

  if (req.method === 'POST' && (pathname === '/api/vision/check' || pathname === '/api/vision/download')) {
    const body = await readBody(req).catch(() => ({}));
    const all = checkModels();
    const names = body?.all
      ? Object.keys(MODELS)
      : (Array.isArray(body?.models) ? body.models : [body?.model]).filter((n) => MODELS[n]);
    const targets = names.length ? names : Object.keys(MODELS);
    const results = {};
    for (const name of targets) {
      const info = all[name];
      results[name] = info.ready && info.sizeOk
        ? { ok: true }
        : { ok: false, error: !info.ready ? `内置文件缺失：${info.file}` : `文件大小异常：${info.file}（${info.size} / ${info.bytes} 字节）` };
    }
    sendJson(res, 200, { ok: true, results, ...visionStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/vision/analyze') {
    if (mode === 'off') {
      sendJson(res, 200, { ok: false, fallback: true, reason: '本地版面解析已关闭' });
      return true;
    }
    const body = await readBody(req);
    const width = Number(body.width);
    const height = Number(body.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 16 || height < 16 || width > 2400 || height > 2400) {
      throw new HttpError(400, '页面尺寸无效');
    }
    const channels = Number(body.channels) === 4 ? 4 : 3;
    const bytes = decodeBase64Bytes(body.rgb, 8 * 1024 * 1024);
    if (!bytes || bytes.length < width * height * channels) throw new HttpError(400, '页面图像数据无效');
    const image = { data: bytes, width, height, channels };
    const need = (Array.isArray(body.need) ? body.need : ['layout']).filter((n) => NEED.has(n));

    const started = Date.now();
    const result = { ok: true, engine: 'onnx-wasm', elapsed: 0, regions: [], order: [], ocrLines: [], tables: [] };
    try {
      if (need.includes('ocr')) {
        const lines = await ocrPage(image);
        result.ocrLines = orderLines(lines, { pageWidth: width, pageHeight: height });
      }
      if (need.includes('layout')) {
        const regions = await detectLayout(image);
        result.regions = orderRegions(regions, { pageWidth: width, pageHeight: height });
        result.order = result.regions.map((r) => r.kind);
      }
      if (need.includes('table') && Array.isArray(body.regions)) {
        const texts = Array.isArray(body.texts) ? body.texts : [];
        for (const box of body.regions.slice(0, 6)) {
          const crop = cropRgb(image.data, width, height, box, channels);
          if (crop.width < 24 || crop.height < 16) continue;
          const localTexts = texts
            .filter((t) => t.x0 >= box.x0 - 4 && t.x1 <= box.x1 + 4 && t.y0 >= box.y0 - 4 && t.y1 <= box.y1 + 4)
            .map((t) => ({ ...t, x0: t.x0 - box.x0, y0: t.y0 - box.y0, x1: t.x1 - box.x0, y1: t.y1 - box.y0 }));
          const inBox = (result.ocrLines || []).filter(
            (t) => t.x0 >= box.x0 - 4 && t.x1 <= box.x1 + 4 && t.y0 >= box.y0 - 4 && t.y1 <= box.y1 + 4,
          ).map((t) => ({ ...t, x0: t.x0 - box.x0, y0: t.y0 - box.y0, x1: t.x1 - box.x0, y1: t.y1 - box.y0 }));
          const table = await recognizeTable(crop, localTexts.length ? localTexts : inBox);
          const sourceTexts = localTexts.length ? localTexts : inBox;
          const markdown = table.markdown || linesToTable(sourceTexts);
          if (markdown) {
            result.tables.push({
              ...box,
              markdown,
              rows: table.rows,
              confidence: table.confidence,
              method: table.markdown ? 'slanet' : 'ocr-rules',
            });
          }
        }
      }
      result.elapsed = Date.now() - started;
      sendJson(res, 200, result);
    } catch (err) {
      // 内置模型缺失 / 推理异常：让调用方无感退回规则路径
      sendJson(res, 200, { ok: false, fallback: true, reason: err.message, elapsed: Date.now() - started });
    }
    return true;
  }
  return false;
}
