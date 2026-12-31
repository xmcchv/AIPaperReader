/**
 * 内置轻量 ONNX 模型注册表（随应用打包、默认离线可用）。
 * 文件位于项目根 models/；当设置中「检查内置模型」发现缺失或损坏时，
 * 仅联网下载对应的异常文件补齐，已完好的文件不会重新下载。
 * 运行时始终只读内置文件，异常时降级到纯规则路径，不影响论文导入主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const MODEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'models');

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
  ocrDict: {
    label: 'PP-OCR 字符字典',
    file: 'ppocr_keys_v1.txt',
    bytes: 26249,
    url: `${JD}/PaddlePaddle/PaddleOCR@release/2.7/ppocr/utils/ppocr_keys_v1.txt`,
  },
});

export function modelDir() {
  return MODEL_DIR;
}

export function modelPath(name) {
  const spec = MODELS[name];
  if (!spec) return null;
  return path.join(MODEL_DIR, spec.file);
}

export function modelInfo(name) {
  const spec = MODELS[name];
  if (!spec) return null;
  const file = path.join(MODEL_DIR, spec.file);
  let size = 0;
  let isFile = false;
  try {
    const st = fs.statSync(file);
    isFile = st.isFile();
    size = isFile ? st.size : 0;
  } catch {
    /* 文件缺失 */
  }
  return {
    label: spec.label,
    file: spec.file,
    bytes: spec.bytes,
    size,
    ready: isFile && size > 1024,
    sizeOk: size === spec.bytes,
    intact: isFile && size === spec.bytes,
  };
}

export function hasModel(name) {
  return Boolean(modelInfo(name)?.intact);
}

/** 取内置模型文件绝对路径；缺失或损坏时抛出明确错误，由调用方降级到纯规则 */
export function requireModel(name) {
  const info = modelInfo(name);
  if (!info) throw new Error(`未知内置模型：${name}`);
  if (!info.ready) throw new Error(`内置模型文件缺失：${info.file}（${MODEL_DIR}）`);
  if (!info.sizeOk) throw new Error(`内置模型大小异常：${info.file}（${info.size} / ${info.bytes} 字节）`);
  return path.join(MODEL_DIR, info.file);
}

export function checkModels() {
  const models = {};
  for (const name of Object.keys(MODELS)) models[name] = modelInfo(name);
  return models;
}

export function visionStatus() {
  const models = checkModels();
  return { models, modelDir: MODEL_DIR, bundled: true };
}

const pending = new Map();

/** 仅下载指定的单个异常文件到内置目录；并发调用共享同一个 Promise */
async function downloadModel(name, { timeout = 90000 } = {}) {
  const spec = MODELS[name];
  if (!spec) throw new Error(`未知内置模型：${name}`);
  if (pending.has(name)) return pending.get(name);

  const task = (async () => {
    fs.mkdirSync(MODEL_DIR, { recursive: true });
    const dest = path.join(MODEL_DIR, spec.file);
    const part = `${dest}.part`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const resp = await fetch(spec.url, { signal: controller.signal, redirect: 'follow' });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(part));
      const size = fs.statSync(part).size;
      if (size !== spec.bytes) throw new Error(`文件大小不符：${size} / ${spec.bytes} 字节`);
      fs.renameSync(part, dest);
      return dest;
    } catch (err) {
      try { fs.unlinkSync(part); } catch {}
      throw new Error(`补齐 ${spec.file} 失败：${err.message}`);
    } finally {
      clearTimeout(timer);
      pending.delete(name);
    }
  })();
  pending.set(name, task);
  return task;
}

/**
 * 检查指定内置模型（默认全部），完整则跳过，仅对缺失或损坏的文件联网补齐。
 * @returns {Promise<{results:Record<string,{ok:boolean,action:string,error?:string}>, models:object, modelDir:string, bundled:boolean}>}
 */
export async function repairModels(names = Object.keys(MODELS), { timeout = 90000 } = {}) {
  const targets = names.filter((n) => MODELS[n]);
  const before = checkModels();
  const results = {};
  const broken = [];
  for (const name of targets) {
    if (before[name].intact) results[name] = { ok: true, action: 'ok' };
    else broken.push(name);
  }
  await Promise.all(broken.map(async (name) => {
    try {
      await downloadModel(name, { timeout });
      results[name] = { ok: true, action: 'downloaded' };
    } catch (err) {
      results[name] = { ok: false, action: 'failed', error: err.message };
    }
  }));
  return { results, ...visionStatus() };
}
