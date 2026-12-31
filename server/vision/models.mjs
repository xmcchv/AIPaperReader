/**
 * 内置轻量 ONNX 模型注册表（随应用打包、离线可用、无需下载）。
 * 模型文件位于项目根 models/，仅用于扫描页与复杂版式识别；
 * 文件缺失或损坏时后端自动降级到纯规则路径，不影响论文导入主流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'models');

export const MODELS = Object.freeze({
  layout: {
    label: 'PP-DocLayout-S 版面区域检测',
    file: 'PP-DocLayout-S.onnx',
    bytes: 4905085,
  },
  table: {
    label: 'SLANet_plus 表格结构还原',
    file: 'SLANet_plus.onnx',
    bytes: 7782138,
  },
  tableConfig: {
    label: 'SLANet_plus 字典配置',
    file: 'SLANet_plus.yml',
    bytes: 2035,
  },
  ocrDet: {
    label: 'PP-OCRv4 文本检测',
    file: 'ocr_det.onnx',
    bytes: 4745517,
  },
  ocrRec: {
    label: 'PP-OCRv4 文本识别',
    file: 'ocr_rec.onnx',
    bytes: 10857958,
  },
  ocrDict: {
    label: 'PP-OCR 字符字典',
    file: 'ppocr_keys_v1.txt',
    bytes: 26249,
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
  };
}

export function hasModel(name) {
  return Boolean(modelInfo(name)?.ready);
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
