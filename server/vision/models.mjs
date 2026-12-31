/**
 * 轻量 ONNX 模型按需下载与本地缓存。
 * 模型不进安装包、不进 git：首次触发复杂版式/扫描页时下载到 DATA_DIR/models/，
 * 下载失败自动降级到纯规则路径，不影响论文导入主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DATA_DIR } from '../shared/config.mjs';

const MS = 'https://modelscope.cn/models';
const JD = 'https://cdn.jsdelivr.net/gh';

export const MODELS = Object.freeze({
  layout: {
    label: 'PP-DocLayout-S 版面区域检测',
    file: 'PP-DocLayout-S.onnx',
    bytes: 4905085,
    url: `${MS}/wyyHolding/PP-DocLayout-S.onnx/resolve/master/PP-DocLayout-S.onnx`,
  },
  table: {
    label: 'SLANet_plus 表格结构还原',
    file: 'SLANet_plus.onnx',
    bytes: 7782138,
    url: `${MS}/PaddlePaddle/SLANet_plus_onnx/resolve/master/inference.onnx`,
  },
  tableConfig: {
    label: 'SLANet_plus 字典配置',
    file: 'SLANet_plus.yml',
    bytes: 2035,
    url: `${MS}/PaddlePaddle/SLANet_plus_onnx/resolve/master/inference.yml`,
  },
  ocrDet: {
    label: 'PP-OCRv4 文本检测',
    file: 'ocr_det.onnx',
    bytes: 4745517,
    url: `${MS}/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_mobile.onnx`,
  },
  ocrRec: {
    label: 'PP-OCRv4 文本识别',
    file: 'ocr_rec.onnx',
    bytes: 10857958,
    url: `${MS}/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_mobile.onnx`,
  },
  ocrCls: {
    label: 'PP-OCRv4 方向分类',
    file: 'ocr_cls.onnx',
    bytes: 585532,
    url: `${MS}/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv4/cls/ch_ppocr_mobile_v2.0_cls_mobile.onnx`,
  },
  ocrDict: {
    label: 'PP-OCR 字符字典',
    file: 'ppocr_keys_v1.txt',
    bytes: 120000,
    url: `${JD}/PaddlePaddle/PaddleOCR@release/2.7/ppocr/utils/ppocr_keys_v1.txt`,
  },
});

export function modelDir() {
  return path.join(DATA_DIR, 'models');
}

export function modelPath(name) {
  const spec = MODELS[name];
  if (!spec) return null;
  return path.join(modelDir(), spec.file);
}

export function hasModel(name) {
  const p = modelPath(name);
  return Boolean(p && fs.existsSync(p) && fs.statSync(p).size > 1024);
}

const pending = new Map();

/** 下载单个模型；并发调用共享同一个 Promise */
export async function ensureModel(name, { timeout = 90000 } = {}) {
  const spec = MODELS[name];
  if (!spec) throw new Error(`未知模型：${name}`);
  if (hasModel(name)) return modelPath(name);
  if (pending.has(name)) return pending.get(name);

  const task = (async () => {
    const dir = modelDir();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, spec.file);
    const part = `${dest}.part`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const resp = await fetch(spec.url, { signal: controller.signal, redirect: 'follow' });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(part));
      const size = fs.statSync(part).size;
      if (size < 1024) throw new Error('下载内容过小');
      fs.renameSync(part, dest);
      return dest;
    } catch (err) {
      try { fs.unlinkSync(part); } catch {}
      throw new Error(`模型 ${spec.file} 下载失败：${err.message}`);
    } finally {
      clearTimeout(timer);
      pending.delete(name);
    }
  })();
  pending.set(name, task);
  return task;
}

/** 批量确保多个模型可用 */
export async function ensureModels(names) {
  const out = {};
  for (const name of names) {
    out[name] = await ensureModel(name);
  }
  return out;
}

export function visionStatus() {
  const models = {};
  for (const [name, spec] of Object.entries(MODELS)) {
    const p = modelPath(name);
    models[name] = { label: spec.label, file: spec.file, bytes: spec.bytes, ready: hasModel(name) };
  }
  return { models, modelDir: modelDir() };
}
