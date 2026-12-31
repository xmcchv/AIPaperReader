/**
 * PP-DocLayout-S 版面区域检测（4.83 MB，23 类）。
 * 输入：页面 RGB 位图；输出：各类版面区域（已还原到源图像素坐标）。
 * 文字内容仍由 pdf.js 原生文本层提供，模型只负责「哪里是什么区域」。
 */
import { resizeRgb, toNchw } from './image.mjs';
import { runInference } from './runtime.mjs';

export const LAYOUT_LABELS = Object.freeze([
  'paragraph_title', 'image', 'text', 'number', 'abstract', 'content', 'figure_title',
  'formula', 'table', 'table_title', 'reference', 'doc_title', 'footnote', 'header',
  'algorithm', 'footer', 'seal', 'chart_title', 'chart', 'formula_number',
  'header_image', 'footer_image', 'aside_text',
]);

/** 版面类别 → 项目内部 kind */
export const LAYOUT_KIND = Object.freeze({
  paragraph_title: 'heading',
  doc_title: 'heading',
  text: 'body',
  content: 'body',
  abstract: 'body',
  reference: 'reference',
  footnote: 'footnote',
  header: 'header',
  footer: 'footer',
  number: 'header',
  table: 'table',
  table_title: 'caption',
  figure_title: 'caption',
  chart_title: 'caption',
  formula: 'formula',
  formula_number: 'formula',
  algorithm: 'code',
  image: 'figure',
  chart: 'figure',
  seal: 'figure',
  header_image: 'figure',
  footer_image: 'figure',
  aside_text: 'aside',
});

const SIZE = 480;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/**
 * @param {{data:Uint8Array|Float32Array, width:number, height:number, channels?:number}} image
 * @param {{scoreThreshold?:number}} opts
 */
export async function detectLayout(image, { scoreThreshold = 0.3 } = {}) {
  const { data, width, height, channels = 3 } = image;
  const rgb = resizeRgb(data, width, height, SIZE, SIZE, channels);
  const input = toNchw(rgb, SIZE, SIZE, { mean: MEAN, std: STD });
  // 该 ONNX 导出已内置坐标反变换：输出框直接落在源图像素空间；scale_factor 仍作为模型输入
  const scaleFactor = new Float32Array([SIZE / height, SIZE / width]);

  const out = await runInference('layout', (ort) => ({
    image: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]),
    scale_factor: new ort.Tensor('float32', scaleFactor, [1, 2]),
  }));

  const boxes = out.fetch_name_0?.data;
  const dims = out.fetch_name_0?.dims || [0, 6];
  const count = Number(out.fetch_name_1?.data?.[0] ?? dims[0]);
  const regions = [];
  const stride = dims.length >= 2 ? dims[1] : 6;
  for (let i = 0; i < Math.min(count, dims[0]); i += 1) {
    const base = i * stride;
    const clsId = Math.round(Number(boxes[base]));
    const score = Number(boxes[base + 1]);
    if (score < scoreThreshold || clsId < 0 || clsId >= LAYOUT_LABELS.length) continue;
    const x0 = Math.max(0, Math.min(width, Number(boxes[base + 2])));
    const y0 = Math.max(0, Math.min(height, Number(boxes[base + 3])));
    const x1 = Math.max(0, Math.min(width, Number(boxes[base + 4])));
    const y1 = Math.max(0, Math.min(height, Number(boxes[base + 5])));
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    regions.push({
      label: LAYOUT_LABELS[clsId],
      kind: LAYOUT_KIND[LAYOUT_LABELS[clsId]] || 'body',
      score: Number(score.toFixed(3)),
      x0: Math.round(x0 * 10) / 10,
      y0: Math.round(y0 * 10) / 10,
      x1: Math.round(x1 * 10) / 10,
      y1: Math.round(y1 * 10) / 10,
    });
  }
  return regions.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}
