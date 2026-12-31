/**
 * 阅读顺序恢复（纯几何 XY-Cut 简化版，零模型开销）。
 * 数字原生 PDF 的 pdf.js 内容流顺序已经有序，不需要重排；
 * 这里主要服务扫描页 OCR 行与版面区域排序。
 * 若后续放置 order.onnx 模型，可在 orderLines 中接入行级重排，接口保持不变。
 */

/** 检测双栏分界：找覆盖整页高度、几乎没有文字穿越的竖直空白带 */
export function detectColumnSplit(items, pageWidth, pageHeight) {
  if (!items?.length || pageWidth <= 0) return null;
  const bins = 60;
  const bw = pageWidth / bins;
  const occupied = new Uint8Array(bins);
  for (const it of items) {
    const x0 = it.x0 ?? 0;
    const x1 = it.x1 ?? 0;
    // 通栏标题 / 跨栏图注横跨栏缝，不参与栏缝检测
    if (x0 < pageWidth * 0.3 && x1 > pageWidth * 0.7) continue;
    const a = Math.max(0, Math.floor(x0 / bw));
    const b = Math.min(bins - 1, Math.floor(x1 / bw));
    for (let i = a; i <= b; i += 1) occupied[i] = 1;
  }
  let best = null;
  for (let i = 0; i < bins; i += 1) {
    if (occupied[i]) continue;
    let j = i;
    while (j < bins && !occupied[j]) j += 1;
    const width = (j - i) * bw;
    const center = (i + j) / 2 * bw;
    if (center < pageWidth * 0.3 || center > pageWidth * 0.7) continue;
    if (width < pageWidth * 0.012 || width > pageWidth * 0.2) continue;
    const left = occupied.slice(0, i).some(Boolean);
    const right = occupied.slice(j).some(Boolean);
    if (left && right && (!best || width > best.width)) best = { x: center, width };
    i = j - 1;
  }
  return best;
}

/** 判定元素是否跨栏（通栏标题、宽图注、表格） */
function isWideSpan(item, pageWidth, gutter) {
  const w = (item.x1 ?? 0) - (item.x0 ?? 0);
  return w > pageWidth * 0.58 || (gutter && item.x0 < gutter.x - 2 && item.x1 > gutter.x + 2);
}

/**
 * 行级阅读顺序：通栏元素按 y 归位，栏内元素先左栏后右栏。
 * @param {Array} lines [{x0,y0,x1,y1,text?}]
 */
export function orderLines(lines, { pageWidth, pageHeight, gutter = null } = {}) {
  const list = (Array.isArray(lines) ? lines : []).slice();
  if (list.length < 2) return list;
  const split = gutter || detectColumnSplit(list, pageWidth, pageHeight);
  if (!split) return list.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const wide = [];
  const left = [];
  const right = [];
  for (const l of list) {
    if (isWideSpan(l, pageWidth, split)) wide.push(l);
    else if (((l.x0 ?? 0) + (l.x1 ?? 0)) / 2 < split.x) left.push(l);
    else right.push(l);
  }
  // 按通栏元素把页面切成横带，每个横带内先读左栏再读右栏
  wide.sort((a, b) => a.y0 - b.y0);
  const bands = [];
  let cursor = -Infinity;
  for (const w of wide) {
    const band = { top: cursor, bottom: w.y1, wide: [w] };
    bands.push(band);
    cursor = w.y1;
  }
  bands.push({ top: cursor, bottom: Infinity, wide: [] });
  const take = (arr, top, bottom) => {
    const hit = arr.filter((l) => l.y0 >= top && l.y0 < bottom).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    return hit;
  };
  const out = [];
  for (const band of bands) {
    // 通栏元素自身先于同带内左右栏内容（通常是标题/表题）
    out.push(...band.wide);
    out.push(...take(left, band.top, band.bottom));
    out.push(...take(right, band.top, band.bottom));
  }
  return out;
}

/** 版面区域阅读顺序：标题/图注与正文一起按栏 + y 排序 */
export function orderRegions(regions, { pageWidth, pageHeight } = {}) {
  return orderLines(regions || [], { pageWidth, pageHeight });
}
