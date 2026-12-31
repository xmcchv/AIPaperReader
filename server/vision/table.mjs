/**
 * SLANet_plus 表格结构还原（7.78 MB）。
 * 输入表格区域 RGB → 结构 token 序列 + 单元格四点框 → 用 OCR/原生文本填充 → GFM Markdown。
 * 仅作为扫描页表格兜底；数字原生 PDF 优先使用 public/table-rules.mjs 的坐标规则还原。
 */
import fs from 'node:fs';
import { cropRgb, resizeRgb, toNchw } from './image.mjs';
import { ensureModel, modelPath } from './models.mjs';
import { runInference } from './runtime.mjs';

const SIZE = 488;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const BLANK_IDX = 48;
const EOS_IDX = 49;

let cachedDict = null;
export function loadTableDict() {
  if (cachedDict) return cachedDict;
  const file = modelPath('tableConfig');
  if (!file || !fs.existsSync(file)) return [];
  const yml = fs.readFileSync(file, 'utf8');
  const section = yml.slice(yml.indexOf('character_dict:'));
  const dict = [];
  for (const line of section.split('\n').slice(1)) {
    if (!/^\s*-\s/.test(line)) break;
    dict.push(line.replace(/^\s*-\s*/, '').replace(/^'(.*)'$/, '$1'));
  }
  cachedDict = dict;
  return dict;
}

/** 等比缩放 + 归一化 + 右下补零至 488×488（PaddleX ResizeTableImage → NormalizeImage → PaddingTableImage） */
function preprocess(image) {
  const { data, width, height, channels = 3 } = image;
  const scale = Math.min(SIZE / width, SIZE / height);
  const rw = Math.max(1, Math.round(width * scale));
  const rh = Math.max(1, Math.round(height * scale));
  const rgb = resizeRgb(data, width, height, rw, rh, channels);
  const nchw = toNchw(rgb, rw, rh, { mean: MEAN, std: STD });
  const padded = new Float32Array(3 * SIZE * SIZE);
  for (let c = 0; c < 3; c += 1) {
    for (let y = 0; y < rh; y += 1) {
      padded.set(nchw.subarray(c * rw * rh + y * rw, c * rw * rh + (y + 1) * rw), c * SIZE * SIZE + y * SIZE);
    }
  }
  return padded;
}

/** CTC 折叠结构 token → HTML 字符串 */
export function decodeStructure(probs, dims, dict = loadTableDict()) {
  const T = dims[1];
  const C = dims[2];
  const ids = [];
  for (let t = 0; t < T; t += 1) {
    let best = 0;
    let score = -1;
    for (let c = 0; c < C; c += 1) {
      const v = probs[t * C + c];
      if (v > score) { score = v; best = c; }
    }
    if (best === EOS_IDX && t > 0) break;
    if (best === BLANK_IDX || best >= C) continue;
    if (ids.length && ids[ids.length - 1] === best) continue;
    ids.push(best);
  }
  let confidence = 0;
  const html = ids.map((i) => {
    confidence += probs[i * C + i] || 0;
    return dict[i] || '';
  }).join('');
  return { html, tokenCount: ids.length, confidence: ids.length ? confidence / ids.length : 0 };
}

/** 把 <td ...>...</td> 结构骨架解析成二维单元格矩阵 */
export function parseTableHtml(html) {
  const rows = [];
  let row = null;
  let cell = null;
  const re = /<\/?(?:thead|tbody|tr|td)\b[^>]*>/g;
  let m;
  let lastEnd = 0;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const between = html.slice(lastEnd, m.index).trim();
    lastEnd = m.index + tag.length;
    if (tag === '<tr>') row = [];
    else if (tag === '</tr>') {
      if (row && row.length) rows.push(row);
      row = [];
    } else if (tag.startsWith('<td')) {
      const colspan = Number((tag.match(/colspan="(\d+)"/) || [])[1] || 1);
      const rowspan = Number((tag.match(/rowspan="(\d+)"/) || [])[1] || 1);
      cell = { text: '', colspan: Math.min(20, colspan), rowspan: Math.min(20, rowspan) };
      if (!row) row = [];
      row.push(cell);
    } else if (tag === '</td>') {
      if (cell && between) cell.text = between;
      cell = null;
    }
  }
  return rows;
}

/** 把结构矩阵 + 单元格文本转成 GFM Markdown（合并单元格按左上角文本填充） */
export function tableMatrixToMarkdown(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.reduce((s, c) => s + (c.colspan || 1), 0)));
  const grid = Array.from({ length: rows.length }, () => Array(width).fill(''));
  const occupied = Array.from({ length: rows.length }, () => Array(width).fill(false));
  rows.forEach((row, ri) => {
    let ci = 0;
    for (const cell of row) {
      while (ci < width && occupied[ri][ci]) ci += 1;
      for (let dr = 0; dr < (cell.rowspan || 1); dr += 1) {
        for (let dc = 0; dc < (cell.colspan || 1); dc += 1) {
          const r = ri + dr;
          const c = ci + dc;
          if (r < grid.length && c < width) {
            grid[r][c] = dr === 0 && dc === 0 ? cell.text : '';
            occupied[r][c] = true;
          }
        }
      }
      ci += cell.colspan || 1;
    }
  });
  const esc = (s) => String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  const line = (r) => `| ${r.map(esc).join(' | ')} |`;
  const head = line(grid[0]);
  const sep = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  const body = grid.slice(1).map(line);
  return [head, sep, ...body].join('\n');
}

/**
 * 识别表格结构并填充文本。
 * @param {{data,width,height,channels?}} image 表格区域图像
 * @param {Array<{text,x0,y0,x1,y1}>} texts 相对该区域的文本行/单元格（像素坐标）
 */
export async function recognizeTable(image, texts = []) {
  await ensureModel('tableConfig');
  const input = preprocess(image);
  const out = await runInference('table', (ort) => ({
    x: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]),
  }));
  const { html, tokenCount, confidence } = decodeStructure(out.fetch_name_1.data, out.fetch_name_1.dims);
  const matrix = parseTableHtml(html);
  const bboxData = out.fetch_name_0?.data || [];
  const bboxDims = out.fetch_name_0?.dims || [1, 0, 8];
  const cells = [];
  for (let i = 0; i < bboxDims[1]; i += 1) {
    const pts = [];
    for (let k = 0; k < 4; k += 1) {
      pts.push([bboxData[i * 8 + k * 2] * image.width, bboxData[i * 8 + k * 2 + 1] * image.height]);
    }
    cells.push({
      x0: Math.min(...pts.map((p) => p[0])),
      y0: Math.min(...pts.map((p) => p[1])),
      x1: Math.max(...pts.map((p) => p[0])),
      y1: Math.max(...pts.map((p) => p[1])),
    });
  }
  // 用 OCR 文本按中心点落入单元格填充
  const flat = matrix.flat();
  flat.forEach((cell, i) => {
    const box = cells[i];
    if (!box) return;
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    const hits = texts.filter((t) => {
      const tx = (t.x0 + t.x1) / 2;
      const ty = (t.y0 + t.y1) / 2;
      return tx >= box.x0 - 4 && tx <= box.x1 + 4 && ty >= box.y0 - 4 && ty <= box.y1 + 4;
    });
    if (hits.length) cell.text = hits.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0).map((h) => h.text).join(' ');
    else {
      const near = texts.find((t) => Math.abs((t.x0 + t.x1) / 2 - cx) < 60 && Math.abs((t.y0 + t.y1) / 2 - cy) < 30);
      if (near) cell.text = near.text;
    }
  });
  const cols = Math.max(0, ...matrix.map((r) => r.length));
  const filled = matrix.flat().filter((c) => c.text).length;
  const valid = matrix.length >= 2 && cols >= 2 && cols <= 10 && filled >= 2;
  return {
    html,
    rows: valid ? matrix : [],
    markdown: valid ? tableMatrixToMarkdown(matrix) : '',
    cellBoxes: cells,
    tokenCount,
    confidence,
  };
}

/** OCR 行框 → GFM 表格（SLANet_plus 结构置信度不足时的规则兜底） */
export function linesToTable(lines) {
  const sorted = (lines || []).filter((l) => String(l.text || '').trim()).slice().sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  if (sorted.length < 2) return '';
  const rows = [];
  for (const l of sorted) {
    const cy = (l.y0 + l.y1) / 2;
    const last = rows[rows.length - 1];
    if (last && Math.abs(cy - last.cy) <= Math.max(5, (l.y1 - l.y0) * 0.6)) last.items.push(l);
    else rows.push({ cy, items: [l] });
  }
  const xs = rows.flatMap((r) => r.items.map((i) => i.x0)).sort((a, b) => a - b);
  const anchors = [];
  for (const x of xs) {
    if (!anchors.length || x - anchors[anchors.length - 1] > 28) anchors.push(x);
  }
  if (anchors.length < 2) return '';
  const grid = rows.map((r) => {
    const cols = Array.from({ length: anchors.length }, () => []);
    for (const it of r.items.sort((a, b) => a.x0 - b.x0)) {
      let idx = 0;
      for (let k = 1; k < anchors.length; k += 1) if (Math.abs(it.x0 - anchors[k]) < Math.abs(it.x0 - anchors[idx])) idx = k;
      cols[idx].push(it.text.trim());
    }
    return cols.map((c) => c.join(' ').trim());
  });
  return tableMatrixToMarkdown(grid.map((r) => r.map((text) => ({ text, colspan: 1, rowspan: 1 }))));
}

export { cropRgb };
