/**
 * 把 pdf.js 的 textContent 切成「可点击的阅读块」。
 * 所有坐标都在 PDF 用户空间（单位 pts，原点左下），渲染时再用 viewport 转换。
 *
 * 流水线：
 *   1. 收集字形 → 2. 检测分栏 → 3. 聚成行 → 4. 按页主字号分类（正文 / 小字标注）
 *   5. 小字聚成「图表文字」区域，不参与段落合并 → 6. 正文按稳健边距合并成段
 *   7. 碎片后处理（续行、断词、公式夹断）→ 8. 排阅读顺序
 */

import { reconstructTables, insideTable } from './table-rules.mjs';
import { annotateSections } from './outline-tree.mjs';

const LIGATURES = {
  'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'ft', 'ﬆ': 'st',
};
const LIG_RE = new RegExp(Object.keys(LIGATURES).join('|'), 'g');

/** 字母化符号（letterlike）中的数学常用写法 → 普通 ASCII */
const LETTER_LIKE_MATH = {
  0x210e: 'h',
  0x212c: 'B', 0x2130: 'E', 0x2131: 'F', 0x210b: 'H', 0x2110: 'I', 0x2112: 'L', 0x2133: 'M', 0x211b: 'R',
  0x212f: 'e', 0x210a: 'g', 0x2134: 'o', 0x210c: 'H', 0x211c: 'R', 0x212d: 'C', 0x2115: 'N', 0x2119: 'P',
  0x211a: 'Q', 0x211d: 'R', 0x2124: 'Z', 0x2102: 'C', 0x210d: 'H',
};

/**
 * 把数学斜体/粗体/花体拉丁字母区（U+1D400–U+1D6A3，如 𝐿、𝑥）归一化成普通 ASCII 字母。
 * 该编码每 52 槽位一组（大写 A-Z 26 + 小写 a-z 26），槽位序号严格对应字母序号（空洞槽位不占位偏移）。
 */
function normalizeMathAlphanumerics(text) {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x1d400 && cp < 0x1d6a4) {
      const idx = (cp - 0x1d400) % 52;
      out += String.fromCharCode(idx < 26 ? 65 + idx : 97 + (idx - 26));
    } else if (LETTER_LIKE_MATH[cp]) {
      out += LETTER_LIKE_MATH[cp];
    } else {
      out += ch;
    }
  }
  return out;
}

function cleanText(s) {
  return normalizeMathAlphanumerics(String(s || ''))
    .replace(LIG_RE, (c) => LIGATURES[c])
    // Word Symbol/Wingdings 的项目符号常映射到 U+F0B7 等私有码位
    .replace(/\uF0B7/g, '•')
    .replace(/[\uF0D8\uF0A7]/g, '▪')
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/\uFFFD/g, '')
    .replace(/\u00ad/g, '')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/[ \t]{2,}/g, ' ');
}

const median = (arr) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

/** 按字符数加权的众数，用来估计"正文左边界 / 右边界"这类稳定值 */
function weightedMode(values, weights, bucket = 1.5) {
  const map = new Map();
  for (let i = 0; i < values.length; i++) {
    if (!isFinite(values[i])) continue;
    const k = Math.round(values[i] / bucket) * bucket;
    map.set(k, (map.get(k) || 0) + (weights[i] || 1));
  }
  let best = null;
  let bestW = -1;
  for (const [k, w] of map) {
    if (w > bestW) {
      bestW = w;
      best = k;
    }
  }
  return best;
}

/**
 * 估计一栏正文的左边界：取“有足够权重的最小 x0 簇”。
 * 悬挂缩进的参考文献/条目续行可能占更多字符，若按字符加权众数会把缩进后的续行起点误当正文左边界。
 */
function robustMarginX0(lines, weights) {
  if (!lines.length) return 0;
  const total = weights.reduce((sum, w) => sum + (w || 1), 0);
  const buckets = new Map();
  for (let i = 0; i < lines.length; i++) {
    const k = Math.round(lines[i].x0 / 1.5) * 1.5;
    const e = buckets.get(k) || { w: 0, n: 0, sumX: 0 };
    const w = weights[i] || 1;
    e.w += w;
    e.n += 1;
    e.sumX = e.sumX || 0;
    buckets.set(k, e);
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  const minW = Math.max(total * 0.1, 2);
  let chosen = keys.find((k) => buckets.get(k).w >= minW);
  if (chosen == null) return weightedMode(lines.map((l) => l.x0), weights, 1.5);
  let sw = 0;
  let sx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (Math.abs(lines[i].x0 - chosen) <= 2.4) {
      const w = weights[i] || 1;
      sw += w;
      sx += lines[i].x0 * w;
    }
  }
  return sw > 0 ? sx / sw : chosen;
}

/**
 * 收集文本 item，统一成带包围盒的结构。
 *
 * 包围盒用变换矩阵算：文字的书写方向是 (cosθ, sinθ)，字形从基线往上是 0.78h、
 * 往下是 0.24h，四个角投影到页面坐标就得到真正的矩形。
 * 水平文字化简后与「x0 = e，x1 = e + width」完全一致，所以对正文没有任何影响。
 *
 * 顺带标出旋转文字（arXiv 左侧竖排编号、竖排表头、旋转的坐标轴标签）：
 * 这些文字的 pdf.js width 是沿书写方向的长度，直接当水平宽度用会横跨大半个页面，
 * 一被框进去就会把段落文字搅乱、把框撑变形。
 */
function collectItems(textContent) {
  const items = [];
  for (const raw of textContent.items) {
    if (!raw || typeof raw.str !== 'string') continue;
    const str = cleanText(raw.str);
    if (!str.trim()) continue;
    const tr = raw.transform;
    if (!tr || !isFinite(tr[4]) || !isFinite(tr[5])) continue;

    const size = Math.hypot(tr[2], tr[3]) || raw.height || 10;
    if (size < 1.5) continue;

    const w = raw.width > 0 ? raw.width : str.length * size * 0.5;
    const h = raw.height > 0 ? raw.height : size;

    const ax = Math.hypot(tr[0], tr[1]) || 1;
    const cos = tr[0] / ax;
    const sin = tr[1] / ax;
    const up = 0.78 * h;
    const down = 0.24 * h;

    let x0 = Infinity, x1 = -Infinity, top = -Infinity, bottom = Infinity;
    for (const t of [0, w]) {
      for (const u of [-down, up]) {
        const px = tr[4] + t * cos - u * sin;
        const py = tr[5] + t * sin + u * cos;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py > top) top = py;
        if (py < bottom) bottom = py;
      }
    }

    const st = textContent.styles && raw.fontName ? textContent.styles[raw.fontName] : null;
    items.push({
      str,
      x0,
      x1,
      base: tr[5],
      top,
      bottom,
      size,
      font: raw.fontName || '',
      fontFamily: st?.fontFamily || '',
      rot: Math.abs(sin) > 0.09, // 基线偏离水平 > 5°
    });
  }

  // 整页都是旋转文字（横放的整页图表）时不能过滤，否则整页空白
  const turned = items.reduce((n, it) => n + (it.rot ? 1 : 0), 0);
  if (turned > items.length * 0.5) for (const it of items) it.rot = false;
  return items;
}

/**
 * 检测分栏：返回栏间空白带的中线 x（无分栏返回 null）。
 *
 * 以「视觉行」为单位找缝，而不是以单个文本项为单位：
 * - 单栏页面即使每个词都是独立 item，每行也都是从同一个左边界开始，栏缝右侧不会出现成批的行起点，
 *   所以不会把词间空隙误判为栏缝；
 * - 双栏页面（无论每行是一个整行 item 还是拆成多个词块）在栏缝两侧都有成批的行，且几乎没有行穿过栏缝。
 * 同时兼容窄栏间距（约 0.8~1.2 倍字号）和顶部居中的通栏标题/作者信息。
 */
function detectGutter(items, pageWidth, pageHeight) {
  const centerX = pageWidth / 2;
  const headerTop = pageHeight ? pageHeight * 0.72 : Infinity;
  /** 页面顶部居中的标题 / 作者 / 单位等信息：跨栏是版式需要，不算分栏噪声 */
  const isHeaderFurniture = (it) =>
    it.base > headerTop &&
    Math.abs((it.x0 + it.x1) / 2 - centerX) < pageWidth * 0.07 &&
    it.str.trim().length < 90;

  // 通栏元素（整行标题、跨栏图注等）不参与分栏判定
  const narrow = items.filter((it) => it.x1 - it.x0 < pageWidth * 0.62);
  if (narrow.length < 12) return null;

  // 把窄文本按视觉行聚成带。行内词距通常只有 0.2~0.4 倍字号，这里收紧到 0.85 倍字号，
  // 避免紧贴的窄栏缝（约 1.2 倍字号）把左右栏同一基线附近的两行并成一条带。
  // 注意必须保持从左到右追加（it.x0 >= last.x0）：左右栏基线略有错位时，
  // 右栏行可能先被收进带里，此时左栏行整行都在它左侧，绝不能再并进同一条带。
  const bodySize = median(narrow.map((it) => it.size || 10)) || 10;
  const sorted = [...narrow].sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const bands = [];
  for (const it of sorted) {
    const last = bands[bands.length - 1];
    const refSize = last ? Math.max(last.size, it.size) : it.size;
    const gapTol = Math.max(2.5, 0.85 * Math.min(it.size || bodySize, bodySize));
    if (
      last &&
      it.x0 >= last.x0 - 0.5 &&
      Math.abs(it.base - last.base) <= Math.max(1.5, 0.45 * refSize) &&
      it.x0 < last.x1 + gapTol
    ) {
      last.x0 = Math.min(last.x0, it.x0);
      last.x1 = Math.max(last.x1, it.x1);
      last.size = refSize;
      last.items.push(it);
    } else {
      bands.push({ x0: it.x0, x1: it.x1, base: it.base, size: it.size, items: [it] });
    }
  }

  // 整条带都是页眉装饰（标题/作者/单位）时忽略，它们天生居中跨栏
  const lines = bands.filter((b) => !b.items.every(isHeaderFurniture));
  // 只有零星几行（图内标签、图注等）的页面不猜分栏
  if (lines.length < 8) return null;

  // 用字符量与纵向覆盖衡量两侧规模，而非只数 band：
  // 公式密集的栏会被拆成大量短碎片，另一栏整行只算一个 band，单靠行数比例会漏判双栏。
  for (const b of lines) {
    b.chars = b.items.reduce((s, it) => s + String(it.str || '').trim().length, 0);
  }
  const totalChars = Math.max(1, lines.reduce((s, b) => s + b.chars, 0));

  let best = null;
  const step = Math.max(1, pageWidth / 320);
  const minBand = Math.max(6, pageWidth * 0.01);
  for (let x = pageWidth * 0.1; x <= pageWidth * 0.9; x += step) {
    let left = 0;
    let right = 0;
    let cross = 0;
    let crossChars = 0;
    let leftChars = 0;
    let rightChars = 0;
    let leftMax = -Infinity;
    let rightMin = Infinity;
    for (const b of lines) {
      if (b.x1 <= x) {
        left++;
        leftChars += b.chars;
        if (b.x1 > leftMax) leftMax = b.x1;
      } else if (b.x0 >= x) {
        right++;
        rightChars += b.chars;
        if (b.x0 < rightMin) rightMin = b.x0;
      } else {
        cross++;
        crossChars += b.chars;
      }
    }
    const total = lines.length;
    // 两侧都要有足够行数与字符量，避免把栏内局部空隙误判为栏缝
    if (left < Math.max(3, total * 0.08) || right < Math.max(3, total * 0.08)) continue;
    if (leftChars < totalChars * 0.1 || rightChars < totalChars * 0.1) continue;
    // 真正栏缝处几乎没有行穿过；允许极少数跨栏通栏元素，但穿越越多越不像栏缝
    if (cross > Math.max(2, Math.round(total * 0.1))) continue;
    // OCR 词块会把单栏整行切成多个碎片，碎片数虚高时按行数算穿越比例会放行假栏缝；
    // 用穿越字符占比兜底：真实栏缝穿越的文本极少，假栏缝会切穿大量正文。
    if (crossChars > Math.max(12, totalChars * 0.15)) continue;
    const band = rightMin - leftMax;
    if (band < minBand) continue;
    // 重罚穿越行：否则栏内公式/短行之间的空隙偶尔也会凑出更宽的带，把栏缝选偏
    const score = band - cross * 3 - crossChars / totalChars * 20 + Math.min(left, right) * 0.15 + Math.min(leftChars, rightChars) / totalChars * 4;
    if (!best || score > best.score) best = { score, x: (leftMax + rightMin) / 2 };
  }
  return best ? best.x : null;
}

/** 把紧邻主字形右上方/右下方的上标、下标吸附到对应主行，避免公式上下标被拆成独立碎行 */
function attachScripts(items) {
  const dom = dominantSize(items);
  for (const it of items) {
    it.script = null;
    it.sortBase = it.base;
    it.hostRef = null;
  }
  const hosts = items.filter((it) => it.size >= dom * 0.86 || it.str.trim().length >= 5);
  for (const it of items) {
    if (it.size >= dom * 0.86 || it.str.trim().length > 5) continue;
    let best = null;
    for (const h of hosts) {
      if (h === it || h.size < it.size) continue;
      const dy = it.base - h.base; // 正值 = 基线偏高（上标），负值 = 下标
      const absDy = Math.abs(dy);
      if (absDy < h.size * 0.12 || absDy > h.size * 0.72) continue;
      if (it.size > h.size * 0.88) continue;
      const gapR = it.x0 - h.x1;
      const overlapX = Math.min(it.x1, h.x1) - Math.max(it.x0, h.x0);
      const nearRight = gapR > -0.2 * h.size && gapR < 0.95 * h.size;
      const stacked = overlapX > 0.25 * Math.max(1, Math.min(it.x1 - it.x0, h.x1 - h.x0));
      if (!nearRight && !stacked) continue;
      const score = absDy + (nearRight ? Math.abs(gapR) * 0.4 : h.size * 0.55);
      if (!best || score < best.score) best = { host: h, score };
    }
    if (best) {
      it.script = it.base > best.host.base ? 'sup' : 'sub';
      it.sortBase = best.host.base;
      it.hostRef = best.host;
    }
  }
}

/** 行内字符项拼成文本：上下标用 ^ / _ 紧贴标记，普通字符按间距决定是否补空格 */
function assembleLineText(items) {
  let text = '';
  let prev = null;
  for (const it of items) {
    if (!it.str) continue;
    if (it.script === 'sup' || it.script === 'sub') {
      const mark = it.script === 'sup' ? '^' : '_';
      if (text && !/[\s^_=([]$/.test(text)) text += mark;
      text += it.str.trim();
      prev = it;
      continue;
    }
    if (prev) {
      const gap = it.x0 - prev.x1;
      const needSpace =
        !it.script &&
        gap > 0.22 * Math.max(prev.size, it.size) &&
        !(prev.script && gap < 0.45 * Math.max(prev.size, it.size)) &&
        !/\s$/.test(text) &&
        !/^\s/.test(it.str);
      if (needSpace) text += ' ';
    }
    text += it.str;
    prev = it;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** 把同一栏的 item 聚成行（以主字符基线 anchorBase 为准，防止上下标抬高整行基准导致拆行） */
function buildLines(items) {
  attachScripts(items);
  const sortBaseOf = (it) => it.sortBase ?? it.base;
  const sorted = [...items].sort((a, b) => {
    const d = sortBaseOf(b) - sortBaseOf(a);
    return Math.abs(d) > 0.1 ? d : a.x0 - b.x0;
  });
  const lines = [];
  let cur = null;

  for (const it of sorted) {
    if (cur) {
      const refSize = Math.max(cur.size, it.size);
      const tol = Math.max(0.48 * refSize, 1.2);
      const lineBase = cur.anchorBase ?? cur.base;
      const sb = sortBaseOf(it);
      const nearBase = Math.abs(sb - lineBase) <= tol || Math.abs(it.base - lineBase) <= tol;
      const notFarX = it.x0 < cur.x1 + 2.4 * refSize;
      if (nearBase && notFarX) {
        cur.items.push(it);
        if (!it.script) {
          const w = it.str.replace(/\s/g, '').length;
          cur.size = Math.max(cur.size, it.size);
          if (w >= (cur.anchorLen || 0)) {
            cur.anchorLen = w;
            cur.anchorBase = it.base;
          }
        }
        cur.x0 = Math.min(cur.x0, it.x0);
        cur.x1 = Math.max(cur.x1, it.x1);
        cur.top = Math.max(cur.top, it.top);
        cur.bottom = Math.min(cur.bottom, it.bottom);
        continue;
      }
    }
    cur = {
      items: [it],
      base: it.base,
      anchorBase: it.base,
      anchorLen: it.script ? 0 : it.str.replace(/\s/g, '').length,
      size: it.size,
      x0: it.x0,
      x1: it.x1,
      top: it.top,
      bottom: it.bottom,
    };
    lines.push(cur);
  }

  for (const ln of lines) {
    ln.items.sort((a, b) => a.x0 - b.x0);
    const mainItems = ln.items.filter((i) => !i.script);
    const sizePool = (mainItems.length ? mainItems : ln.items).map((i) => i.size);
    ln.text = assembleLineText(ln.items);
    ln.size = median(sizePool) || ln.size;
    const fontPool = mainItems.length ? mainItems : ln.items;
    ln.font = dominantFont(fontPool);
    const monoChars = fontPool.reduce((n, i) => n + (isMonoFont(i.font, i.fontFamily) ? i.str.replace(/\s/g, '').length : 0), 0);
    const allChars = fontPool.reduce((n, i) => n + i.str.replace(/\s/g, '').length, 0) || 1;
    ln.mono = monoChars / allChars > 0.6;
    const anchor = (mainItems.length ? mainItems : ln.items).reduce(
      (a, b) => (b.str.trim().length > a.str.trim().length ? b : a),
      (mainItems.length ? mainItems : ln.items)[0]
    );
    ln.base = anchor.base;
    ln.rowGaps = countBigGaps(ln.items); // 切分前整行的大间隙数：多列表格行切小后仍能识别
    ln.gaps = ln.rowGaps;
  }

  const out = [];
  for (const ln of lines) {
    if (!ln.text) continue;
    const segs = splitByBigGaps(ln);
    if (segs.length === 1) out.push(ln);
    else out.push(...segs);
  }
  return out;
}

/** 按行内大间隙切段：只有两侧字号明显不同（图注 vs 图内标签）或隔得极远时才切 */
/** 按行内大间隙切段：两侧字号不同或隔得极远才切；上下标不与其依附主字符拆开 */
function splitByBigGaps(line) {
  const segs = [];
  let cur = [];
  for (const it of line.items) {
    if (!cur.length || it.script) {
      cur.push(it);
      continue;
    }
    const prev = cur[cur.length - 1];
    const gap = it.x0 - prev.x1;
    const refSize = Math.max(prev.size, it.size);
    const sizeDiff = Math.abs(prev.size - it.size) / refSize;
    const tooFar = gap > 6 * refSize;
    if (gap > 1.8 * refSize && (sizeDiff > 0.08 || tooFar)) {
      segs.push(cur);
      cur = [it];
    } else {
      cur.push(it);
    }
  }
  if (cur.length) segs.push(cur);
  if (segs.length <= 1) return [line];

  return segs.map((items) => {
    const mainItems = items.filter((i) => !i.script);
    const seg = {
      items,
      text: assembleLineText(items),
      base: line.base,
      size: median((mainItems.length ? mainItems : items).map((i) => i.size)) || line.size,
      font: dominantFont(mainItems.length ? mainItems : items),
      x0: items[0].x0,
      x1: items[items.length - 1].x1,
      top: Math.max(...items.map((i) => i.top)),
      bottom: Math.min(...items.map((i) => i.bottom)),
    };
    seg.rowGaps = line.rowGaps || 0;
    seg.gaps = seg.rowGaps || countBigGaps(mainItems.length ? mainItems : items);
    return seg;
  }).filter((s) => s.text);
}

/** 行内的大空白（表格列分隔会形成多个） */
/** 行内的大空白（表格列分隔会形成多个） */
function countBigGaps(items) {
  let n = 0;
  for (let i = 1; i < items.length; i++) {
    const gap = items[i].x0 - items[i - 1].x1;
    if (gap > 2.5 * Math.max(items[i].size, items[i - 1].size)) n++;
  }
  return n;
}

/** 行内出现次数最多的字体，用于识别标题/图表说明 */
function dominantFont(items) {
  const counts = new Map();
  for (const it of items) {
    if (!it.font) continue;
    const w = it.str.trim().length;
    counts.set(it.font, (counts.get(it.font) || 0) + w);
  }
  let best = '';
  let bestN = -1;
  for (const [f, n] of counts) {
    if (n > bestN) {
      bestN = n;
      best = f;
    }
  }
  return best;
}

/** 本页主字号（按字符数加权的中位数） */
function dominantSize(items) {
  const pairs = items
    .map((it) => ({ v: Math.round(it.size * 10) / 10, w: Math.max(1, it.str.trim().length) }))
    .sort((a, b) => a.v - b.v);
  const total = pairs.reduce((s, p) => s + p.w, 0);
  let acc = 0;
  for (const p of pairs) {
    acc += p.w;
    if (acc >= total / 2) return p.v;
  }
  return 10;
}

/** 全部为正文行时估计「行距 / 字号」比，兼容 1.0 / 1.5 / 2.0 倍行距 */
function estimateLeadRatio(groups) {
  const ratios = [];
  for (const g of groups) {
    const lines = g.lines;
    for (let i = 1; i < lines.length; i++) {
      const d = lines[i - 1].base - lines[i].base;
      const s = Math.max(lines[i - 1].size, lines[i].size, 1);
      if (d > 0 && d < s * 4) ratios.push(d / s);
    }
  }
  const m = median(ratios);
  return m > 0.85 && m < 3 ? m : 1.28;
}

/** 把小字（图表标注 / 表格小字）聚成区域，避免图里每个标签都变成一个段落 */
/** 把小字（图表标注 / 表格小字）与多列大间隙行聚成区域，避免图里/表里碎片污染正文合并 */
function clusterSmallLines(lines, dominant, extraSmall = null) {
  const SMALL_RATIO = 0.78;
  const small = [];
  const rest = [];
  for (const ln of lines) {
    if (ln.size / dominant < SMALL_RATIO || (extraSmall && extraSmall.has(ln))) small.push(ln);
    else rest.push(ln);
  }
  if (small.length < 3) {
    // 行数少但明确是表格多列行的，仍单独作为 annotation 返回，不混回正文
    const tabOnly = extraSmall ? small.filter((ln) => extraSmall.has(ln)) : [];
    const back = extraSmall ? small.filter((ln) => !extraSmall.has(ln)) : [];
    if (!tabOnly.length) return { regions: [], rest: lines };
    return {
      regions: tabOnly.map((m) => [m]),
      rest: rest.concat(back).sort((a, b) => b.base - a.base),
    };
  }

  small.sort((a, b) => b.base - a.base);
  const used = new Array(small.length).fill(false);
  const clusters = [];

  for (let i = 0; i < small.length; i++) {
    if (used[i]) continue;
    const queue = [i];
    used[i] = true;
    const members = [];
    while (queue.length) {
      const idx = queue.pop();
      const a = small[idx];
      members.push(a);
      for (let j = 0; j < small.length; j++) {
        if (used[j]) continue;
        const b = small[j];
        const vGap = Math.min(Math.abs(a.base - b.base), Math.abs(a.top - b.bottom), Math.abs(b.top - a.bottom));
        const hTol = 5 * Math.max(a.size, b.size);
        const hNear = b.x0 < a.x1 + hTol && b.x1 > a.x0 - hTol;
        if (vGap < 3.2 * Math.max(a.size, b.size) && hNear) {
          used[j] = true;
          queue.push(j);
        }
      }
    }
    clusters.push(members);
  }

  const isolated = [];
  const regions = [];
  for (const c of clusters) {
    if (c.length >= 3) regions.push(c);
    else if (c.length && (c[0].size / dominant < 0.7 || (extraSmall && c.some((m) => extraSmall.has(m))))) regions.push(c);
    else isolated.push(...c);
  }
  return { regions, rest: rest.concat(isolated).sort((a, b) => b.base - a.base) };
}

/** 小字区域 → 一个块 */
function regionToBlock(members) {
  const sorted = [...members].sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const text = sorted.map((m) => m.text).join(' ').replace(/\s+/g, ' ').trim();
  return {
    text,
    x0: Math.min(...members.map((m) => m.x0)),
    x1: Math.max(...members.map((m) => m.x1)),
    yTop: Math.max(...members.map((m) => m.top)),
    yBottom: Math.min(...members.map((m) => m.bottom)),
    size: median(members.map((m) => m.size)) || 8,
    font: '',
    kind: 'annotation',
  };
}

const TERMINAL = /[.!?。！？:：;；,，)\]）】"'"'”’]$/;

/** 行 → 段落块。marginX0 / marginX1 是该栏正文的稳健左右边界 */
/** 行 → 段落块。marginX0 / marginX1 是该栏正文的稳健左右边界 */
const LIST_ITEM_RE = /^(?:[•·▪◦‣*]|[-–—]\s+|\d{1,2}[.)]\s+|\(\d{1,2}\)\s+|[a-zA-Z][.)]\s+)/;

/**
 * 行首 [n] ... 是否为参考文献条目：只有后接作者（大写字母或常见姓氏前缀）才算新条目；
 * 正文恰好换行到 [1] by defining... 这类引用标记不能当成编号列表项，否则段落会被从中间切开。
 */
function isBracketRefEntry(t) {
  return /^\[\d{1,3}\]\s+(?:[A-Z]|van\b|de\b|von\b|del\b|der\b|la\b|le\b)/.test(String(t || '').trim());
}
const BULLET_ITEM_RE = /^(?:[•·▪◦‣*]|[-–—]\s+)/;
const SECTION_HEADING_RE = /^(?:(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.?)\s+)?(?:abstract|introduction|related\s+works?|background|preliminaries|method(?:s|ology)?|approach|experiments?|evaluations?|results?|discussions?|conclusions?|acknowledg(?:e)?ments?|references|bibliography|appendix|keywords|index\s+terms)\s*[.:]?$/i;

/** 独立成行的章节标签（Abstract / 2. Method / References…） */
function isSectionHeadingLine(t) {
  return SECTION_HEADING_RE.test(String(t || '').trim());
}

/** 仅凭文本形态判断的章节标题（用于同字号加粗标题的段落切分） */
function headingLikeLine(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  if (isSectionHeadingLine(s)) return true;
  if (s.length > 120) return false;
  if (/^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(s)) return true;
  if (/^[A-Z][A-Z0-9\s&:,.\-–—]{4,}$/.test(s) && s.split(/\s+/).length <= 12) return true;
  const words = s.split(/\s+/);
  return /^[A-Z]/.test(s) && words.length <= 7 && !/[.!?。！？]$/.test(s);
}

const MATHY_FONT_RE = /sym|math|mmi|msy|msam|mtmi|cmex|mathematical|cambria math|wingdings|symbol/i;

/** 行内数学符号较多、普通英文单词很少（用于避免公式字体变化被误判成标题换字体） */
function isMathyLine(l) {
  const t = String(l && l.text || '');
  const symbols = (t.match(/[=+−×÷<>≤≥∈∉∑∏∫√±≈≠⋅←→↔^_]/g) || []).length;
  return symbols >= 2 && proseWords(t).length < 3;
}

function hasBoldFontName(font) {
  return /bold|heavy|black|semibold|semi-?bold|demi|extrabold|ultrabold|(?:^|[-_])bx(?:[-_]|$)|(?:^|[-_])bd(?:[-_]|$)/i.test(String(font || ''));
}

/**
 * 估计一栏内正常的基线步长（pt）。
 * 学术 PDF 常见「段内行距统一、段间额外留白/不额外留白」，取有足够权重的“最小常见间隔”簇作为正常行距，
 * 而不是把包含段间距、标题间距在内的中位数当行距（后者会随段落长短漂移，导致整栏并段或每行都拆）。
 */
function estimateLeadStep(lines, leadRatio) {
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1];
    const b = lines[i];
    const ref = Math.max(a.size || 10, b.size || 10, 1);
    if (Math.abs((a.size || 10) - (b.size || 10)) > Math.max(0.7, 0.1 * ref)) continue;
    const gap = a.base - b.base;
    if (gap <= 0.45 * ref || gap > 3.4 * ref) continue;
    const weight = Math.min(Math.max(Math.max(1, String(b.text || '').length), String(a.text || '').length), 80);
    gaps.push({ gap, weight, size: ((a.size || 10) + (b.size || 10)) / 2 });
  }
  const avgSize = median(lines.map((l) => l.size || 10)) || 10;
  if (!gaps.length) return { step: (leadRatio || 1.25) * avgSize, size: avgSize };

  const buckets = new Map();
  for (const g of gaps) {
    const k = Math.round(g.gap / 0.5) * 0.5;
    if (!buckets.has(k)) buckets.set(k, { w: 0, gapWeighted: 0, sizeWeighted: 0 });
    const bk = buckets.get(k);
    bk.w += g.weight;
    bk.gapWeighted += g.gap * g.weight;
    bk.sizeWeighted += g.size * g.weight;
  }
  const totalW = gaps.reduce((sum, g) => sum + g.weight, 0);
  const minW = Math.max(totalW * 0.14, 2);
  const keys = [...buckets.keys()].sort((x, y) => x - y);
  let chosen = keys.find((k) => buckets.get(k).w >= minW);
  if (chosen == null) chosen = keys.reduce((acc, k) => (buckets.get(k).w > buckets.get(acc).w ? k : acc), keys[0]);

  let sumW = 0;
  let sumG = 0;
  let sumS = 0;
  for (const [k, bk] of buckets) {
    if (Math.abs(k - chosen) <= 0.75) {
      sumW += bk.w;
      sumG += bk.gapWeighted;
      sumS += bk.sizeWeighted;
    }
  }
  const est = sumW > 0 ? sumG / sumW : chosen;
  const estSize = sumW > 0 ? sumS / sumW : avgSize;
  if (!(est >= 0.72 * avgSize && est <= 2.8 * avgSize)) return { step: (leadRatio || 1.25) * avgSize, size: avgSize };
  return { step: est, size: estSize };
}

/** 行 → 段落块。marginX0 / marginX1 是该栏正文的稳健左右边界 */
function mergeIntoBlocks(lines, bounds, leadRatio, opts = {}) {
  const blocks = [];
  if (!lines.length) return blocks;

  const marginX0 = opts.marginX0 ?? Math.min(...lines.map((l) => l.x0));
  const marginX1 = opts.marginX1 ?? Math.max(...lines.map((l) => l.x1));
  const colWidth = Math.max(marginX1 - marginX0, 1);
  const lead = estimateLeadStep(lines, leadRatio);
  const leadStep = lead.step;
  const leadSize = lead.size || 10;

  // 判断这一栏是否两端对齐：两端对齐时右边界稳定，"上一行明显偏短"才是可靠的段尾信号；
  // 右缘参差（ragged-right）的版式不能凭右边界判断
  const longLines = lines.filter((l) => String(l.text).trim().length >= 24 && l.x1 - l.x0 >= colWidth * 0.55);
  const fullFrac = longLines.length
    ? longLines.filter((l) => l.x1 >= marginX1 - Math.max(1.5, 0.75 * (l.size || 10))).length / longLines.length
    : 0;
  const justified = fullFrac >= 0.5;

  let cur = null;
  let prev = null;

  const flush = () => {
    if (!cur) return;
    const text = cur.text.replace(/\s+/g, ' ').trim();
    if (text.length >= 2) {
      blocks.push({
        text,
        x0: cur.x0,
        x1: cur.x1,
        yTop: cur.yTop,
        yBottom: cur.yBottom,
        size: cur.size,
        kind: 'body',
        gaps: cur.gaps,
        from: cur.gis.length ? Math.min(...cur.gis) : undefined,
        to: cur.gis.length ? Math.max(...cur.gis) : undefined,
      });
    }
    cur = null;
  };

  const startCur = (ln) => {
    cur = {
      text: ln.text,
      x0: ln.x0,
      x1: ln.x1,
      yTop: ln.top,
      yBottom: ln.bottom,
      size: ln.size,
      font: ln.font,
      gaps: ln.gaps,
      lines: 1,
      gis: [ln.gi],
    };
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const ln = lines[idx];
    if (!cur) {
      startCur(ln);
      prev = ln;
      continue;
    }
    const next = lines[idx + 1] || null;
    const baseGap = prev.base - ln.base;
    const refSize = Math.max(prev.size, ln.size, 1);
    const sizeDiff = Math.abs(ln.size - prev.size);
    const sizeJump = sizeDiff > Math.max(0.75, 0.075 * refSize);
    // 按当前行字号等比缩放正常行距，避免大字号标题内部按小字行距被误拆
    const expectedStep = leadStep * Math.min(3, Math.max(0.6, refSize / leadSize));
    const extraGap = baseGap - expectedStep;
    const leadingBreak = baseGap > 0 && extraGap > Math.max(0.75, 0.09 * refSize);

    const boldPrev = hasBoldFontName(prev.font);
    const boldCur = hasBoldFontName(ln.font);
    const fontChanged = Boolean(ln.font && prev.font && ln.font !== prev.font);
    const mathy = isMathyLine(ln) || isMathyLine(prev);
    const headingish = headingLikeLine(ln.text) || headingLikeLine(prev.text);
    const fontBreak = !mathy && ((boldPrev !== boldCur) || (fontChanged && (sizeJump || leadingBreak || headingish)));

    const text = String(ln.text).trim();
    const bulletStart = BULLET_ITEM_RE.test(text);
    const numStart =
      (/^(?:\(?\d{1,2}[.)]|\(?[ivxIVX]{1,4}[.)])\s+/.test(text) &&
        !/^\(?\d{1,2}[.)]\s*(?:and|or|,|to|-|\d)/i.test(text)) ||
      isBracketRefEntry(text);
    const labelStart = isSectionHeadingLine(text);
    const prevLabel = isSectionHeadingLine(prev.text);

    const indent = ln.x0 - marginX0;
    const prevAtMargin = Math.abs(prev.x0 - marginX0) <= Math.max(1.2, 0.65 * refSize);
    const curAtMargin = Math.abs(ln.x0 - marginX0) <= Math.max(1.2, 0.65 * refSize);
    const prevIsListStart = LIST_ITEM_RE.test(String(prev.text).trim()) || isBracketRefEntry(prev.text);
    // 当前行与下一行缩进相同：典型的悬挂缩进（参考文献/条目续行），不能当新段落首行
    const nextHanging = Boolean(
      next &&
      Math.abs((next.x0 || 0) - ln.x0) <= Math.max(1.2, 0.35 * refSize) &&
      Math.abs((next.size || 0) - (ln.size || 0)) <= Math.max(0.8, 0.1 * refSize) &&
      !isSectionHeadingLine(next.text)
    );
    const indented =
      indent > Math.max(0.5 * (ln.size || 10), 2) &&
      indent < Math.max(4.5 * (ln.size || 10), 20) &&
      prevAtMargin &&
      !/-$/.test(String(prev.text).trim()) &&
      !prevIsListStart &&
      !nextHanging;

    const prevShort = justified && prev.x1 < marginX1 - Math.max(1.0 * refSize, 4);
    const prevWidth = prev.x1 - prev.x0;
    const shortPrevBreak =
      justified &&
      prevShort &&
      prevWidth < colWidth * 0.86 &&
      curAtMargin &&
      !/-$/.test(String(prev.text).trim()) &&
      (TERMINAL.test(String(prev.text).trim()) || prevWidth < colWidth * 0.55);
    // 悬挂缩进条目（参考文献/附录条目）的续行都缩进在同一列；上一行是缩进续行、当前回到正文左边界、
    // 而下一行又缩进回同一列时，当前行是新条目首行（与普通「首行缩进段落」下一行回左边界后仍保持左边界区分）
    const prevIndented = prev.x0 - marginX0 > Math.max(0.5 * (prev.size || 10), 2);
    const hangingEntryBreak = Boolean(
      prevIndented &&
      curAtMargin &&
      next &&
      (next.x0 - marginX0) > Math.max(0.5 * (next.size || 10), 2) &&
      Math.abs(next.x0 - prev.x0) <= Math.max(1.5, 0.4 * refSize)
    );

    let newBlock = false;
    if (sizeJump || fontBreak) newBlock = true;
    else if (bulletStart || numStart || labelStart) newBlock = true;
    else if (prevLabel) newBlock = true;
    else if (leadingBreak) newBlock = true;
    else if (indented) newBlock = true;
    else if (shortPrevBreak) newBlock = true;
    else if (hangingEntryBreak) newBlock = true;

    if (newBlock) {
      flush();
      startCur(ln);
    } else {
      cur.text = joinFragmentText(cur.text, ln.text);
      cur.x0 = Math.min(cur.x0, ln.x0);
      cur.x1 = Math.max(cur.x1, ln.x1);
      cur.yTop = Math.max(cur.yTop, ln.top);
      cur.yBottom = Math.min(cur.yBottom, ln.bottom);
      cur.size = Math.max(cur.size, ln.size);
      cur.gaps = Math.max(cur.gaps || 0, ln.gaps || 0);
      if (ln.gi) cur.gis.push(ln.gi);
      cur.lines++;
    }
    prev = ln;
  }
  flush();

  return blocks.filter((b) => {
    const t = b.text.trim();
    if (t.length < 3) return false;
    if (/^[\d\s.\-–—|/]+$/.test(t)) return false;
    if (!/[A-Za-z\u4e00-\u9fa5]/.test(t)) return false;
    return true;
  });
}

/** 后处理：把被公式 / 分栏 / 字号抖动切开的段落接回去 */
/** 拼接相邻文本片段：英文连字符断词去掉连字符，其余补空格 */
function joinFragmentText(aText, bText) {
  const p = String(aText || '').trimEnd();
  const q = String(bText || '').trim();
  if (!p) return q;
  if (!q) return p;
  if (/-$/.test(p) && /^[a-z]/.test(q)) {
    const compound = /[A-Za-z]-[A-Za-z]+-$/.test(p);
    return (compound ? p : p.slice(0, -1)) + q;
  }
  return p + ' ' + q;
}

/** 后处理：把因分栏边距或字号抖动切开的相邻正文碎片接回去，并同步行号区间 from/to */
function mergeFragments(blocks, leadRatio) {
  const out = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (!prev) {
      out.push(b);
      continue;
    }
    const sizeOk = Math.abs(prev.size - b.size) / Math.max(prev.size, b.size, 1) < 0.12;
    const gap = prev.yBottom - b.yTop;
    const near = gap > -1.2 * b.size && gap < leadRatio * b.size * 1.7;
    const prevOpen = !TERMINAL.test(prev.text.trim());
    const continues = /^[a-z(]/.test(b.text) || /^\d{1,2}(?:st|nd|rd|th)\b/i.test(b.text);
    const orphanPunct = /^[.,;:!?)\]]/.test(b.text);
    const listLike = /^([•·▪◦‣\-–—*]|\(?\d{1,2}[.)])\s/.test(b.text);
    const nextCont = (prevOpen && continues && !listLike && sizeOk && near) || (orphanPunct && sizeOk && near);
    const hyphenJoin = /-$/.test(prev.text) && /^[a-z]/.test(b.text) && near;
    // 行号区间必须前后紧邻才允许合并，防止跨被跳过的行硬接
    const adjacentLines = prev.to == null || b.from == null || b.from - prev.to <= 1;

    if ((nextCont || hyphenJoin) && adjacentLines && prev.text.length + b.text.length < 5000) {
      prev.text = joinFragmentText(prev.text, b.text);
      prev.x0 = Math.min(prev.x0, b.x0);
      prev.x1 = Math.max(prev.x1, b.x1);
      prev.yTop = Math.max(prev.yTop, b.yTop);
      prev.yBottom = Math.min(prev.yBottom, b.yBottom);
      if (prev.from != null && b.from != null) prev.from = Math.min(prev.from, b.from);
      if (prev.to != null && b.to != null) prev.to = Math.max(prev.to, b.to);
      continue;
    }
    out.push(b);
  }
  return out;
}

/** 页面分析：字形 → 分栏 → 行 → 小字区域。两种切分模式（规则 / AI）共用 */
/**
 * 表格/多列行检测：在同一栏、同一基线组内，若出现 ≥3 个独立行片段且相邻片段间至少有 2 处大空白（>2.2 倍字号），
 * 标为表格行。栏间已先行拆分，因此正常双栏正文不会同组；表格单元格不会因横向间距超聚行上限而被当成正文段落。
 */
function tagTableRows(lines, dominant) {
  const rows = [];
  const sorted = [...lines].sort((a, b) => b.base - a.base || a.x0 - b.x0);
  for (const ln of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(ln.base - last[0].base) <= Math.max(1.5, 0.35 * dominant)) last.push(ln);
    else rows.push([ln]);
  }
  for (const row of rows) {
    if (row.length < 3) continue;
    row.sort((a, b) => a.x0 - b.x0);
    let bigSeparations = 0;
    for (let i = 1; i < row.length; i++) {
      if (row[i].x0 - row[i - 1].x1 > 2.2 * Math.max(dominant, row[i].size)) bigSeparations++;
    }
    if (bigSeparations >= 2) for (const ln of row) ln.tableRow = true;
  }
}

/** 页面分析：字形 → 分栏 → 行 → 行级公式/表格标记 → 小字与表格区域。两种切分模式（规则 / AI）共用 */
function analyzePage(textContent, pageWidth, pageHeight) {
  const all = collectItems(textContent);
  if (!all.length) return null;

  const items = [];
  const turnedItems = [];
  for (const it of all) (it.rot ? turnedItems : items).push(it);
  if (!items.length) return null;

  const dominant = dominantSize(items);
  const gutter = detectGutter(items, pageWidth, pageHeight);
  const edgeTop = pageHeight * 0.945;
  const edgeBottom = pageHeight * 0.055;

  const inEdgeNoise = (it) => {
    // 页面极限边缘的短文本（页眉/页码）才当噪声；靠近顶边的大字号标题/作者行绝不能删
    const small = it.size <= dominant * 1.15;
    if (!small) return false;
    if (it.top < edgeBottom && it.str.trim().length < 60) return true;
    if (it.bottom > edgeTop && it.str.trim().length < 60) return true;
    return false;
  };

  const usable = items.filter((it) => !inEdgeNoise(it));
  if (!usable.length) return null;

  const groups = [];
  if (!gutter) {
    groups.push({ lines: buildLines(usable), col: 0, wide: false });
  } else {
    const left = usable.filter((it) => it.x1 <= gutter);
    const right = usable.filter((it) => it.x0 >= gutter);
    const wide = usable.filter((it) => it.x1 > gutter && it.x0 < gutter);
    for (const [idx, group] of [left, right].entries()) {
      if (!group.length) continue;
      groups.push({ lines: buildLines(group), col: idx, wide: false });
    }
    if (wide.length) groups.push({ lines: buildLines(wide), col: -1, wide: true });
  }

  const annotationBlocks = [];
  for (const g of groups) {
    for (const ln of g.lines) ln.lineFormula = lineIsFormula(ln.text, dominant);
    tagTableRows(g.lines, dominant);
    const tableLike = new Set(g.lines.filter((ln) => !ln.lineFormula && ln.tableRow));
    const { regions, rest } = clusterSmallLines(g.lines, dominant, tableLike);
    g.lines = rest;
    if (regions) {
      for (const members of regions) {
        annotationBlocks.push({ ...regionToBlock(members), col: g.col });
      }
    }
  }

  return { dominant, gutter, groups, leadRatio: estimateLeadRatio(groups), annotationBlocks, items: usable, turnedItems, pageHeight, pageWidth };
}

function isMonoFont(font, fontFamily) {
  return /monospace/i.test(String(fontFamily || '')) || /mono|courier|typewriter|consolas|menlo|monaco|inconsolata|cmtt|code/i.test(String(font || ''));
}

const CAPTION_START_RE = /^(?:figure|fig\.|table|tab\.)\s*\d+/i;
const BULLET_RE = /^(?:[•▪◦▸*]|[-–]\s+|\(?\d{1,2}\)\s+|\d{1,2}[.)]\s+)/;
const PSEUDO_RE = /^\s*(?:\d+\s*[:.)]\s*)?(?:if\b.+\bthen\b|for\b.+\bdo\b|while\b.+\bdo\b|return\b|input\s*:|output\s*:|require\s*:|ensure\s*:|procedure\s+\w|function\s+\w|end\s+(?:if|for|while|procedure|function)|else\b|repeat\b|until\b)/i;

/**
 * 高精度「非正文」行预标记（本地版式信号，不依赖模型先验）：
 * 给每行打上 skip = '' | 'noise' | 'table' | 'code' | 'figure'。
 * 只标把握大的模式，普通正文句即使靠近页边也不动，避免误杀正文。
 */
function tagNonBodyLines(lines, dominant, pageHeight) {
  const colMargin = new Map();
  const colWidth = new Map();
  const cols = new Set(lines.map((l) => l.col));
  for (const c of cols) {
    const pool = lines.filter((l) => l.col === c);
    const w = pool.map((l) => Math.max(4, l.text.length));
    const mx0 = weightedMode(pool.map((l) => l.x0), w, 4);
    const mx1 = weightedMode(pool.map((l) => l.x1), w, 4);
    colMargin.set(c, mx0);
    colWidth.set(c, Math.max(100, mx1 - mx0));
  }

  for (const l of lines) {
    l.skip = '';
    l.bold = /bold|heavy|black|semibold|demi/i.test(String(l.font || ''));
    l.yTopRatio = l.yTop / Math.max(1, pageHeight);
    l.wRatio = (l.x1 - l.x0) / (colWidth.get(l.col) || 200);
  }

  // ---- 1. 页眉页脚页码 / arXiv 戳记 / DOI 版权 / 底部脚注 ----
  for (const l of lines) {
    const t = l.text.trim();
    if (!t) continue;
    if (/^(?:[-–—]\s*)?(?:\d{1,3}|[ivxlcdm]{1,5})(?:\s*[-–—])?$/i.test(t) && (l.yTopRatio > 0.9 || l.yTopRatio < 0.08)) {
      l.skip = 'noise';
      continue;
    }
    if (/^arXiv:\d{4}\.\d{4,}/i.test(t) && (/\[(?:cs|stat|math|eess|physics)\./i.test(t) || l.yTopRatio > 0.85)) {
      l.skip = 'noise';
      continue;
    }
    if ((l.yTopRatio < 0.2 || l.yTopRatio > 0.88) && t.length < 150 && /\b(?:copyright|all rights reserved|issn|licensed under|creative commons)\b|[©]|https?:\/\/doi\.org\/\d+\.\d+\/|^doi\s*:/i.test(t)) {
      l.skip = 'noise';
      continue;
    }
    if (
      l.yTopRatio < 0.24 &&
      l.size < dominant * 0.89 &&
      (/^[*†‡§¶]\s*\S/.test(t) || /^\d{1,2}\s+(?:[A-Z][a-z]+\s+)?(?:University|Department of|School of|Institute of)/.test(t) || (/@/.test(t) && /university|institute|gmail|outlook|hotmail|\.edu\b|\.cn\b/i.test(t)))
    ) {
      l.skip = 'noise';
      // 吸收紧邻下方的作者单位/邮箱小字续行（严格限小字号与机构特征，不碰正文段）
      let prev = l;
      for (const next of lines.slice(lines.indexOf(l) + 1)) {
        if (next.col !== l.col) continue;
        const step = prev.yBottom - next.yBottom;
        if (step <= 0 || step > 2.4 * dominant) break;
        const t2 = next.text.trim();
        const affil = /@/.test(t2) || /university|institute|department of|school of|laboratory|lab\b/i.test(t2);
        if (next.size < dominant * 0.89 && next.text.length < 125 && affil && !CAPTION_START_RE.test(t2)) {
          next.skip = 'noise';
          prev = next;
        } else break;
      }
    }
  }

  // ---- 2. 伪代码 / 算法步骤 / 代码块（含等宽字体与 Algorithm 浮动体）----
  const isStrongCodeLine = (l) => {
    const t = l.text.trim();
    if (l.wRatio > 0.92) return false;
    if (l.mono) return true;
    if (PSEUDO_RE.test(t) || t.includes('←')) return true;
    return /^\d{1,3}\s*:\s+\S/.test(t) && t.length < 100;
  };
  const isWeakCodeContinuation = (l) => {
    const t = l.text.trim();
    if (l.skip || CAPTION_START_RE.test(t) || BULLET_RE.test(t)) return false;
    if (isStrongCodeLine(l)) return true;
    if (l.wRatio >= 0.8) return false;
    const indent = l.x0 - (colMargin.get(l.col) || 0);
    return indent > 2.2 * dominant && t.length < 75 && proseWords(t).length < 6 && !/[.!?]$/.test(t);
  };
  const baselineStep = (a, b) => Math.max(0, b.yBottom - a.yTop, a.yBottom - b.yTop);
  // 纵向紧邻的同栏代码行聚成段
  for (let i = 0; i < lines.length; i++) {
    const seed = lines[i];
    if (seed.skip) continue;
    if (/^Algorithm\s+\d+/i.test(seed.text.trim())) {
      seed.skip = 'code';
      let prev = seed;
      for (let j = i + 1; j < lines.length; j++) {
        const cur = lines[j];
        if (cur.col !== seed.col) continue;
        if (baselineStep(prev, cur) > 2.8 * dominant) break;
        const fullProse = !cur.mono && cur.wRatio > 0.72 && proseWords(cur.text).length >= 6 && !PSEUDO_RE.test(cur.text);
        if (fullProse || !isWeakCodeContinuation(cur)) break;
        cur.skip = 'code';
        prev = cur;
      }
      continue;
    }
    if (!isStrongCodeLine(seed)) continue;
    const run = [seed];
    let prev = seed;
    for (let j = i + 1; j < lines.length; j++) {
      const cur = lines[j];
      if (cur.col !== seed.col) continue;
      if (baselineStep(prev, cur) > 2.4 * dominant) break;
      if (isWeakCodeContinuation(cur)) { run.push(cur); prev = cur; } else break;
    }
    const longProse = run.some((l) => !l.mono && l.text.length > 90 && /[.!?]$/.test(l.text) && !PSEUDO_RE.test(l.text));
    if (!longProse) {
      for (const l of run) l.skip = 'code';
    }
  }

  // ---- 3. 表格行带与表头（保留 Table N 表题本身给 AI 判 caption）----
  const rowGroups = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let rg = rowGroups.length && rowGroups[rowGroups.length - 1].col === l.col ? rowGroups[rowGroups.length - 1] : null;
    if (!rg || Math.abs(rg.base - l.yBottom) > Math.max(1.5, 0.32 * dominant)) {
      rg = { col: l.col, base: l.yBottom, items: [] };
      rowGroups.push(rg);
    }
    rg.items.push(l);
  }
  for (const rg of rowGroups) {
    rg.items.sort((a, b) => a.x0 - b.x0);
    let bigSeps = 0;
    for (let k = 1; k < rg.items.length; k++) {
      if (rg.items[k].x0 - rg.items[k - 1].x1 > 2.2 * Math.max(dominant, rg.items[k].size)) bigSeps++;
    }
    const maxGaps = Math.max(...rg.items.map((l) => l.gaps || 0));
    rg.isCaption = rg.items.length === 1 && CAPTION_START_RE.test(rg.items[0].text.trim());
    rg.cand = !rg.isCaption && ((rg.items.length >= 2 && bigSeps >= 1) || (rg.items.length === 1 && maxGaps >= 2));
  }
  for (let i = 0; i < rowGroups.length; i++) {
    if (!rowGroups[i].cand) continue;
    const band = [rowGroups[i]];
    let j = i + 1;
    for (; j < rowGroups.length; j++) {
      const rg = rowGroups[j];
      const prev = band[band.length - 1];
      if (rg.col !== prev.col || prev.base - rg.base > 2.8 * dominant) break;
      if (rg.cand) band.push(rg);
      else if (prev.base - rg.base < 1.8 * dominant) continue; // 表内偶有单列小计/说明行
      else break;
    }
    const numericRow = band.some((rg) => rg.items.some((l) => /\d/.test(l.text) && l.text.trim().length < 35));
    const threeCols = band.some((rg) => rg.items.length >= 3);
    if (band.length >= 2 && (numericRow || threeCols)) {
      for (const rg of band) {
        for (const l of rg.items) if (!CAPTION_START_RE.test(l.text.trim())) l.skip = 'table';
      }
      // 紧贴上方且列起点对齐的表头行一并归入表格
      const firstRow = band[0];
      const prevRg = rowGroups.slice(0, i).reverse().find((r) => r.col === firstRow.col);
      if (prevRg && !prevRg.isCaption && prevRg.base > firstRow.base && prevRg.base - firstRow.base < 2.6 * dominant) {
        const alignCount = prevRg.items.filter((a) => firstRow.items.some((b) => Math.abs(a.x0 - b.x0) < 2 * dominant)).length;
        if ((alignCount >= 1 && prevRg.items.length >= 2) || (prevRg.items.length === 1 && prevRg.items[0].text.length < 55 && prevRg.items[0].wRatio < 0.55)) {
          for (const l of prevRg.items) l.skip = 'table';
        }
      }
    }
    i = j - 1;
  }

  // ---- 4. 图中文字与流程图节点：空间短碎片聚类（保护正文满行与图注）----
  const seeds = [];
  for (const l of lines) {
    if (l.skip) continue;
    const t = l.text.trim();
    if (!t || t.length > 62 || CAPTION_START_RE.test(t)) continue;
    if (/^\d+(?:\.\d+)*\s+[A-Z]/.test(t) && l.size > dominant * 1.05) continue; // 章节编号标题
    if (BULLET_RE.test(t) && proseWords(t).length >= 4) continue; // 正文项目符号列表项
    if (l.wRatio >= 0.72) continue; // 接近满栏宽的行不是图内短标签
    if (proseWords(t).length > 5) continue;
    seeds.push(l);
  }
  const parent = seeds.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => { parent[find(a)] = find(b); };
  for (let a = 0; a < seeds.length; a++) {
    for (let b = a + 1; b < seeds.length; b++) {
      const A = seeds[a], B = seeds[b];
      if (A.col !== B.col) continue;
      const sz = Math.max(A.size, B.size, 6);
      const vGap = Math.max(0, B.yBottom - A.yTop, A.yBottom - B.yTop);
      if (vGap > 3.0 * sz) continue;
      const hDist = Math.max(0, B.x0 - A.x1, A.x0 - B.x1);
      const overlap = Math.max(0, Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0));
      if (hDist < 4.5 * sz || overlap > 0.2 * Math.min(A.x1 - A.x0, B.x1 - B.x0)) union(a, b);
    }
  }
  const clusters = new Map();
  seeds.forEach((l, idx) => {
    const r = find(idx);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(l);
  });
  for (const cluster of clusters.values()) {
    if (cluster.length < 4) continue;
    const sentEndFrac = cluster.filter((l) => /[.!?]$/.test(l.text.trim())).length / cluster.length;
    const avgProse = cluster.reduce((n, l) => n + proseWords(l.text).length, 0) / cluster.length;
    const meanX0 = cluster.reduce((n, l) => n + l.x0, 0) / cluster.length;
    const x0Std = Math.sqrt(cluster.reduce((n, l) => n + (l.x0 - meanX0) ** 2, 0) / cluster.length);
    const medianW = median(cluster.map((l) => l.wRatio));
    const ticks = cluster.filter((l) => /^[-+]?\d+(?:\.\d+)?%?$/.test(l.text.trim())).length;
    // 排除普通左对齐段落的碎尾行
    if (x0Std < 5 && medianW > 0.62 && sentEndFrac > 0.35) continue;
    if (avgProse > 4.5 || sentEndFrac > 0.45) continue;
    if (!(avgProse < 3.8 || ticks >= 2 || x0Std > 10)) continue;
    for (const l of cluster) l.skip = 'figure';
  }
  // 吸收图/流程图团块内部夹在中间的短分支标签（yes / no / true / 短词）
  const figClusters = [];
  for (const cluster of clusters.values()) {
    if (cluster.length >= 4 && cluster.filter((l) => l.skip === 'figure').length === cluster.length) figClusters.push(cluster);
  }
  for (const fc of figClusters) {
    const fx0 = Math.min(...fc.map((l) => l.x0)) - 8;
    const fx1 = Math.max(...fc.map((l) => l.x1)) + 8;
    const fTop = Math.max(...fc.map((l) => l.yTop)) + 4;
    const fBot = Math.min(...fc.map((l) => l.yBottom)) - 4;
    for (const l of lines) {
      if (l.skip || l.col !== fc[0].col) continue;
      const t = l.text.trim();
      const cx = (l.x0 + l.x1) / 2;
      const cy = (l.yTop + l.yBottom) / 2;
      if (cy < fTop && cy > fBot && cx > fx0 && cx < fx1 && t.length < 48 && proseWords(t).length <= 4 && !CAPTION_START_RE.test(t)) {
        l.skip = 'figure';
      }
    }
  }
  return lines;
}

/** 统一生成带非正文 skip 标签的公开行列表（行号 i = 1..N 与原 seq 严格一致） */
function preparePublicLines(A) {
  const seq = flattenLines(A);
  seq.forEach((s, i) => { s.ln.gi = i + 1; });
  const lines = toPublicLines(seq);
  tagNonBodyLines(lines, A.dominant, A.pageHeight);
  return { seq, lines };
}

/** AI 块的文本二次安检：即便模型误标 body，纯数字表格行/明显伪代码也不进翻译队列 */
function leaksNonBody(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  const digits = (t.match(/\d+(?:\.\d+)?/g) || []).length;
  const words = proseWords(t).length;
  if (digits >= 4 && words < 5) return true;
  if (/^(?:\d+\s*[:.)]\s*)?(?:require|ensure|input|output)\s*:/i.test(t) && t.length < 120) return true;
  return false;
}

/**
 * 由 AI 返回的分组（基于 candidateLines 的 1 起下标 from/to）构造待翻译块。
 * 保证：
 *  - skip 组与预标 skip 行一律不产出正文块；
 *  - 不跨栏、不跨过被跳过的原始行硬拼（行号严格连续才在同一块内合并），避免 rebuildPage 把噪声拼回来；
 *  - 模型未提及的 auto 区间兜底合并为正文，防止漏句；
 *  - 输出块 from/to 互不重叠，跨公式半句仍按规则接回。
 */
function buildBlocksFromAiGroups(candidateLines, groups, dominant = 10, opts = {}) {
  if (!Array.isArray(candidateLines) || !candidateLines.length || !Array.isArray(groups)) return [];
  const used = new Set();
  const out = [];
  const sortedGroups = groups.slice().sort((a, b) => (a.from || 0) - (b.from || 0));

  for (const g of sortedGroups) {
    const from = Math.max(1, Math.min(candidateLines.length, Math.round(Number(g.from) || 0)));
    const to = Math.max(1, Math.min(candidateLines.length, Math.round(Number(g.to) || 0)));
    if (to < from) continue;
    const type = ['body', 'caption', 'heading', 'formula', 'auto'].includes(g.type) ? g.type : 'skip';
    const seg = candidateLines.slice(from - 1, to).filter((l) => !l.skip && !used.has(l.i));
    if (!seg.length) continue;
    if (type === 'skip') {
      for (const l of seg) used.add(l.i);
      continue;
    }

    // 子段切分：只在原始行号连续且同栏处合并
    const runs = [];
    let run = [seg[0]];
    for (let k = 1; k < seg.length; k++) {
      const prev = seg[k - 1];
      const cur = seg[k];
      const colJump = prev.col !== cur.col;
      const lineGap = cur.i !== prev.i + 1;
      const sizeJump = Math.abs(cur.size - prev.size) / Math.max(cur.size, prev.size, 1) > 0.16;
      const prevHead = type === 'body' && prev.size > dominant * 1.15 && prev.text.trim().length < 95;
      const curHead = type === 'body' && cur.size > dominant * 1.15 && cur.text.trim().length < 95;
      if (colJump || lineGap || (type !== 'caption' && type !== 'formula' && sizeJump) || prevHead || curHead) {
        runs.push(run);
        run = [cur];
      } else {
        run.push(cur);
      }
    }
    runs.push(run);

    for (const r of runs) {
      for (const l of r) used.add(l.i);
      if (type === 'formula') {
        const fb = blockFromLines(r, 'formula', dominant, { reclassify: false });
        if (fb) out.push(fb);
        continue;
      }
      const effType = type === 'auto' ? 'body' : type;
      const b = blockFromLines(r, effType, dominant);
      if (!b) continue;
      if (b.kind === 'body' && leaksNonBody(b.text)) continue;
      out.push(b);
    }
  }

  out.sort((a, b) => (a.from ?? 1e9) - (b.from ?? 1e9));
  return opts.joinFormulas === false ? out : joinAcrossFormulas(out, 1.3);
}
/** 对外暴露的行结构（AI 分段与手动分段都用它） */
function toPublicLines(seq) {
  return seq.map((s, i) => ({
    i: i + 1,
    text: s.ln.text,
    size: Math.round(s.ln.size * 10) / 10,
    col: s.col === -1 ? 'W' : s.col === 0 ? 'L' : 'R',
    x0: s.ln.x0,
    x1: s.ln.x1,
    yTop: s.ln.top,
    yBottom: s.ln.bottom,
    font: s.ln.font,
    mono: Boolean(s.ln.mono),
    gaps: s.ln.rowGaps || s.ln.gaps || 0,
  }));
}

/** 把每栏的行按阅读顺序拉平（左栏 → 右栏，通栏行按 y 插回） */
/**
 * 把每栏的行按阅读顺序拉平。
 * 关键不变量：同一栏的行在 seq 中占据一段连续下标（通栏行只在顶部或两栏之间成组出现，绝不插进某栏中间）。
 * 否则左栏第 10 行后会插入一条跨栏图注，使左栏后续段落的 from/to 把图注行也包进去。
 */
function flattenLines(A) {
  const colBuckets = new Map();
  const wideLines = [];
  for (const g of A.groups) {
    const sorted = [...g.lines].sort((a, b) => b.base - a.base);
    if (g.col === -1) {
      wideLines.push(...sorted);
      continue;
    }
    if (!colBuckets.has(g.col)) colBuckets.set(g.col, []);
    colBuckets.get(g.col).push(...sorted);
  }
  const cols = [...colBuckets.keys()].sort((a, b) => a - b);

  // 用各栏接近满栏宽的正文行确定文字区域的上下边界：通栏标题/摘要（位于所有栏正文之上）排在最前，
  // 通栏脚注/致谢（位于所有栏正文之下）排在最后，其余通栏元素仍插在两栏之间。
  // 旧实现按页面高度 0.76 硬切，靠近顶部分界线（如摘要最后几行）会被错误插到左栏之后。
  let colTop = -Infinity;
  let colBottom = Infinity;
  for (const c of cols) {
    const arr = colBuckets.get(c);
    if (!arr.length) continue;
    const x0 = Math.min(...arr.map((l) => l.x0));
    const x1 = Math.max(...arr.map((l) => l.x1));
    const w = Math.max(x1 - x0, 1);
    const bodyish = arr.filter((l) => String(l.text).trim().length >= 12 && l.x1 - l.x0 >= w * 0.45);
    const pool = bodyish.length ? bodyish : arr;
    colTop = Math.max(colTop, ...pool.map((l) => l.top));
    colBottom = Math.min(colBottom, ...pool.map((l) => l.bottom));
  }
  if (!isFinite(colTop)) colTop = A.pageHeight * 0.76;
  if (!isFinite(colBottom)) colBottom = 0;

  const dom = A.dominant || 10;
  const topW = [];
  const midW = [];
  const bottomW = [];
  const byBase = (a, b) => b.base - a.base;
  if (!cols.length) {
    wideLines.sort(byBase);
    midW.push(...wideLines);
  } else {
    for (const ln of wideLines) {
      if (ln.top >= colTop - 1.5 * dom) topW.push(ln);
      else if (ln.top <= colBottom + 1.5 * dom) bottomW.push(ln);
      else midW.push(ln);
    }
    topW.sort(byBase);
    midW.sort(byBase);
    bottomW.sort(byBase);
  }

  const seq = [];
  const pushLines = (arr, col) => {
    for (const ln of arr) seq.push({ ln, col });
  };
  pushLines(topW, -1);
  for (let ci = 0; ci < cols.length; ci++) {
    if (ci === 1) pushLines(midW, -1);
    pushLines(colBuckets.get(cols[ci]), cols[ci]);
  }
  if (cols.length <= 1) pushLines(midW, -1);
  pushLines(bottomW, -1);
  return seq;
}

/**
 * 主入口：规则切分
 * @returns {{blocks: Array, columns: number, stats: object}}
 */
/**
 * 主入口：规则切分
 * @param {object} textContent pdf.js getTextContent() 结果
 * @param {number} pageWidth 页面宽（pt）
 * @param {number} pageHeight 页面高（pt）
 * @param {{joinFormulas?: boolean, pageNum?: number}} [opts]
 * @returns {{blocks: Array, columns: number, stats: object}}
 */
function extractPageBlocks(textContent, pageWidth, pageHeight, opts = {}) {
  const A = analyzePage(textContent, pageWidth, pageHeight);
  if (!A) return { blocks: [], columns: 1, stats: { annotations: 0, dominant: 10 } };

  const { groups, dominant, gutter, leadRatio, annotationBlocks } = A;

  const { lines } = preparePublicLines(A);

  const colBlocks = [];
  for (const g of groups) {
    if (!g.lines.length) continue;
    const bodyLines = g.lines.filter((ln) => !ln.lineFormula && !(lines[ln.gi - 1] && lines[ln.gi - 1].skip));
    const weights = bodyLines.length
      ? bodyLines.map((l) => Math.max(1, l.text.length))
      : g.lines.map((l) => Math.max(1, l.text.length));
    const pool = bodyLines.length ? bodyLines : g.lines;
    const optsM = {
      marginX0: robustMarginX0(pool, weights),
      marginX1: weightedMode(pool.map((l) => l.x1), weights, 2),
    };

    const flushRun = (run) => {
      if (!run.length) return;
      let bs = mergeIntoBlocks(run, null, leadRatio, optsM);
      bs = mergeFragments(bs, leadRatio);
      for (const b of bs) {
        b.col = g.col;
        b.kind = classifyBlock(b, dominant);
        colBlocks.push(b);
      }
    };

    let run = [];
    for (const ln of g.lines) {
      const pLine = lines[ln.gi - 1];
      const skipTag = pLine ? pLine.skip : '';
      if (skipTag) {
        flushRun(run);
        run = [];
        colBlocks.push({
          text: ln.text,
          x0: ln.x0,
          x1: ln.x1,
          yTop: ln.top,
          yBottom: ln.bottom,
          size: ln.size,
          font: ln.font,
          kind: 'annotation',
          from: ln.gi,
          to: ln.gi,
          col: g.col,
        });
      } else if (ln.lineFormula) {
        flushRun(run);
        run = [];
        colBlocks.push({
          text: ln.text,
          x0: ln.x0,
          x1: ln.x1,
          yTop: ln.top,
          yBottom: ln.bottom,
          size: ln.size,
          font: ln.font,
          kind: 'formula',
          gaps: ln.gaps,
          from: ln.gi,
          to: ln.gi,
          col: g.col,
        });
      } else {
        run.push(ln);
      }
    }
    flushRun(run);
  }

  markFloatingLabels(colBlocks, leadRatio, dominant);

  // 按每块起始行在 seq 中的行号排序：与 lines 顺序严格一致，各块的 from/to 互不交叠穿插
  colBlocks.sort((a, b) => (a.from ?? 1e9) - (b.from ?? 1e9) || b.yTop - a.yTop);

  const ordered = opts.joinFormulas === false ? colBlocks : joinAcrossFormulas(colBlocks, leadRatio);

  return {
    blocks: toPublicBlocks(ordered, annotationBlocks),
    columns: gutter ? 2 : 1,
    stats: { annotations: annotationBlocks.length, dominant },
    lines,
    preBlocks: annotationBlocks,
    items: A.items || [],
    turnedItems: A.turnedItems || [],
    gutter,
  };
}

/**
 * 取矩形区域内的文字，重排成一段。
 * 不依赖"行"和"栏"的判定：区域里有什么文字就是什么文字。
 * - 区域跨栏时：先读完整左栏，再读完整右栏（论文的正常阅读顺序）
 * - 同一栏内：按视觉行自上而下，行内从左到右
 * @param {Array} items  页面字符项（含 x0/x1/top/bottom/base/size）
 * @param {{x0:number,x1:number,yTop:number,yBottom:number}} rect  PDF 坐标，y 向上
 * @param {{gutter?:number, allowTurned?:boolean}} opts  页面栏间空白位置；allowTurned 时才取旋转文字
 */
function textInRect(items, rect, opts = {}) {
  const gutter = opts.gutter;
  const allowTurned = Boolean(opts.allowTurned);
  const picked = [];
  for (const it of items || []) {
    if (!it.str || !it.str.trim()) continue;
    if (it.rot && !allowTurned) continue;
    const cx = (it.x0 + it.x1) / 2;
    const cy = (it.top + it.bottom) / 2;
    if (cx >= rect.x0 && cx <= rect.x1 && cy >= rect.yBottom && cy <= rect.yTop) picked.push(it);
  }
  if (!picked.length) return null;

  /** 把一组字符项按 视觉行 → 片段 的顺序拼成文本 */
  const assemble = (list) => {
    const sorted = list.slice().sort((a, b) => b.base - a.base || a.x0 - b.x0);
    const bands = [];
    for (const it of sorted) {
      const last = bands[bands.length - 1];
      if (last && Math.abs(last.base - it.base) < 0.55 * Math.max(last.size, it.size)) last.items.push(it);
      else bands.push({ base: it.base, size: it.size, items: [it] });
    }

    const parts = [];
    for (const band of bands) {
      const arr = band.items.slice().sort((a, b) => a.x0 - b.x0);
      let cur = [];
      for (const it of arr) {
        const prev = cur[cur.length - 1];
        if (prev && it.x0 - prev.x1 > 2.2 * Math.max(prev.size, it.size)) {
          parts.push(cur);
          cur = [];
        }
        cur.push(it);
      }
      if (cur.length) parts.push(cur);
    }

    let out = '';
    for (const part of parts) {
      let seg = '';
      let prev = null;
      for (const it of part) {
        if (prev) {
          const gap = it.x0 - prev.x1;
          if (gap > 0.22 * Math.max(prev.size, it.size) && !/\s$/.test(seg) && !/^\s/.test(it.str)) seg += ' ';
        }
        seg += it.str;
        prev = it;
      }
      seg = seg.replace(/\s+/g, ' ').trim();
      if (!seg) continue;
      if (!out) out = seg;
      else if (/-$/.test(out) && /^[a-z]/.test(seg)) {
        // 复合词断行（existence-and- + label）保留连字符，普通断词（informa- + tion）去掉
        const compound = /[A-Za-z]-[A-Za-z]+-$/.test(out);
        out = (compound ? out : out.slice(0, -1)) + seg;
      } else out += ' ' + seg;
    }
    return out;
  };

  // 区域横跨两栏：按栏切开，左栏读完再读右栏
  let text;
  if (gutter && rect.x0 < gutter && rect.x1 > gutter) {
    const left = picked.filter((it) => (it.x0 + it.x1) / 2 < gutter);
    const right = picked.filter((it) => (it.x0 + it.x1) / 2 >= gutter);
    text = [assemble(left), assemble(right)].filter(Boolean).join(' ');
  } else {
    text = assemble(picked);
  }
  if (!text) return null;

  const box = {
    x0: Math.min(...picked.map((i) => i.x0)),
    x1: Math.max(...picked.map((i) => i.x1)),
    yTop: Math.max(...picked.map((i) => i.top)),
    yBottom: Math.min(...picked.map((i) => i.bottom)),
    size: median(picked.map((i) => i.size)) || 10,
  };
  return { text, ...box, count: picked.length };
}

/** 公共块结构 + 把图表文字按纵向位置并回顺序 */
function toPublicBlocks(ordered, annotationBlocks = []) {
  const list = ordered.slice();
  for (const ab of [...annotationBlocks].sort((a, b) => b.yTop - a.yTop)) {
    let idx = list.findIndex((b) => b.yTop < ab.yTop);
    if (idx === -1) idx = list.length;
    list.splice(idx, 0, ab);
  }
  return list.map((b, i) => ({
    order: i,
    text: b.text,
    x: b.x0,
    y: b.yTop,
    w: Math.max(b.x1 - b.x0, 1),
    h: Math.max(b.yTop - b.yBottom, 1),
    col: b.col,
    size: b.size,
    kind: b.kind || 'body',
    from: b.from,
    to: b.to,
    groupIndex: b.groupIndex,
    areaIndex: b.areaIndex,
    gIndex: b.gIndex,
    // 合并过的段落会留下多个行区间；翻译页用它判断要不要显示「顺序」入口
    spans: Array.isArray(b.spans) ? b.spans.map((sp) => [...sp]) : null,
    isArea: Boolean(b.isArea),
    canFit: Boolean(b.canFit),
    pages: b.pages,
    extraBoxes: b.extraBoxes,
  }));
}

/**
 * 供 AI 分段使用：只吐「行」，由模型决定怎么合并
 * @returns {{lines: Array, columns: number, preBlocks: Array, dominant: number}}
 */
function extractPageLines(textContent, pageWidth, pageHeight) {
  const A = analyzePage(textContent, pageWidth, pageHeight);
  if (!A) return { lines: [], columns: 1, preBlocks: [], dominant: 10 };

  const { lines } = preparePublicLines(A);
  return {
    lines,
    columns: A.gutter ? 2 : 1,
    preBlocks: A.annotationBlocks,
    dominant: A.dominant,
    items: A.items || [],
    turnedItems: A.turnedItems || [],
    gutter: A.gutter,
  };
}

const KINDS = new Set(['body', 'heading', 'caption', 'formula', 'annotation']);

/**
 * 按模型返回的分组构造块（模型只给行号区间，原文由这里拼，保证不被改写）
 * @param {Array} lines extractPageLines 的结果
 * @param {Array<{from:number,to:number,type:string}>} groups
 */
function buildBlocksFromGroups(lines, groups, dominant = 10, opts = {}) {
  const out = [];
  for (const g of groups) {
    const from = Math.max(1, Math.min(Number(g.from) || 0, lines.length));
    const to = Math.max(1, Math.min(Number(g.to) || 0, lines.length));
    if (!from || !to || to < from) continue;
    const part = lines.slice(from - 1, to);
    if (!part.length) continue;

    // 模型偶尔会把标题和正文并成一段：按字号/栏位不连续处再切开，避免"过度合并"。
    // 手动编辑时 trust=true，改成严格按用户给的区间走。
    const runs = [];
    let run = [part[0]];
    for (let k = 1; k < part.length; k++) {
      const a = part[k - 1];
      const b = part[k];
      const sizeJump = Math.abs(a.size - b.size) / Math.max(a.size, b.size, 1) > 0.08;
      const colJump = a.col !== b.col;
      if (!opts.trust && (sizeJump || colJump)) {
        runs.push(run);
        run = [b];
      } else {
        run.push(b);
      }
    }
    runs.push(run);

    for (const seg of runs) {
      const block = blockFromLines(seg, g.type, dominant);
      if (block) out.push(block);
    }
  }
  return out;
}

function blockFromLines(part, type, dominant, opts = {}) {
  let text = '';
  for (let k = 0; k < part.length; k++) {
    const ln = part[k];
    if (k === 0) {
      text = ln.text;
      continue;
    }
    if (/-$/.test(text) && /^[a-z]/.test(ln.text)) text = text.slice(0, -1) + ln.text;
    else if (/[A-Za-z,;:]$/.test(text) || /^[A-Za-z0-9(]/.test(ln.text)) text = text + ' ' + ln.text;
    else text = text + ln.text;
  }

  const kind = KINDS.has(type) ? type : 'body';
  const size = median(part.map((l) => l.size));
  const b = {
    text: text.replace(/\s+/g, ' ').trim(),
    x0: Math.min(...part.map((l) => l.x0)),
    x1: Math.max(...part.map((l) => l.x1)),
    yTop: Math.max(...part.map((l) => l.yTop)),
    yBottom: Math.min(...part.map((l) => l.yBottom)),
    size,
    // opts.reclassify === false：沿用分组时记下的类型。
    // 手动编辑重建必须这样做，否则同一个段落每次重建都可能被重新判成公式/标题，块数忽多忽少。
    kind: kind === 'body' && opts.reclassify !== false ? classifyBlock({ text, size }, dominant) : kind,
    col: part[0].col === 'W' ? -1 : part[0].col === 'L' ? 0 : 1,
    from: part[0].i,
    to: part[part.length - 1].i,
  };
  return b.text.length >= 2 ? b : null;
}

/**
 * 按"多段行区间"构造块：手动合并时，一个段落可以由不连续的几段行组成
 * （比如被公式隔开的两半），这样合并不必把公式吞进来。
 * @param {Array} lines 页内行
 * @param {Array<{spans: Array<[number,number]>, type: string}>} groups
 */
function buildBlocksFromSpans(lines, groups, dominant = 10) {
  const out = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];

    // 区域块：文本是框内字符的直接重排，不由行拼装
    if (g.area) {
      const a = g.area;
      const text = String(a.text || '').trim();
      if (text.length < 2) continue;
      out.push({
        text,
        x0: a.x0,
        x1: a.x1,
        yTop: a.yTop,
        yBottom: a.yBottom,
        size: a.size || 10,
        kind: g.type || 'body',
        col: -2,
        gIndex: gi,
        isArea: true,
        pages: g.pages,
        canFit: true,
        // 合并来的段落会在多个位置各留一个框
        extraBoxes: Array.isArray(a.extraBoxes) ? a.extraBoxes : null,
      });
      continue;
    }

    const parts = [];
    for (const [a, b] of g.spans || []) {
      for (let i = a; i <= b; i++) {
        const ln = lines[i - 1];
        if (ln) parts.push(ln);
      }
    }
    if (!parts.length) continue;
    const b = blockFromLines(parts, g.type || 'body', dominant, { reclassify: false });
    if (b) {
      b.from = Math.min(...g.spans.map((s) => s[0]));
      b.to = Math.max(...g.spans.map((s) => s[1]));
      b.spans = (g.spans || []).map((s) => [...s]);
      b.gIndex = gi;
      // 用户手动拖过的框：坐标以它为准，不再自动贴合文字
      if (g.box) {
        b.x0 = g.box.x0;
        b.x1 = g.box.x1;
        b.yTop = g.box.yTop;
        b.yBottom = g.box.yBottom;
        b.canFit = true;
      }
      out.push(b);
    }
  }
  return out;
}

/** 块级分类：只影响展示样式与"是否值得翻译"，不影响切分 */
/** 块级分类：只影响展示样式与"是否值得翻译"，不影响切分 */
function classifyBlock(b, dominant) {
  if (b.kind === 'formula') return 'formula';
  const t = b.text.trim();
  if (/^(figure|fig\.|table|tab\.|algorithm)\s*\d/i.test(t)) return 'caption';
  if (isSectionHeadingLine(t)) return 'heading';
  if (b.size > dominant * 1.12 && t.length < 220) return 'heading';
  if (b.size > dominant * 1.04 && ((/^\d+(\.\d+)*\.?\s+\S/.test(t) && t.length < 120) || (/^[A-Z][A-Z\s&:,-]{4,}$/.test(t) && t.length < 100))) return 'heading';
  if (isFormulaLike(t)) return 'formula';
  return 'body';
}

/**
 * 独立成行的公式：几乎没有完整英文单词，却由单字母变量和数学符号堆起来。
 * 这类块送进翻译只会得到 `[z]`、`{z}` 这种垃圾，直接跳过。
 */
const MATH_FUNC_WORDS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'log', 'ln', 'exp', 'arg', 'max', 'min', 'sup', 'inf',
  'lim', 'det', 'dim', 'ker', 'mod', 'gcd', 'deg', 'var', 'cov', 'diag', 'softmax', 'relu', 'sigmoid',
  'tanh', 'sign', 'argmax', 'argmin', 'tr', 'trace',
]);

/** 3 个字母以上的普通英文词（排除数学函数名与 Fig/Eq 等缩写，避免误判正文） */
function proseWords(t) {
  return (String(t).match(/[A-Za-z]{3,}/g) || []).filter(
    (w) => !MATH_FUNC_WORDS.has(w.toLowerCase()) && !/^(fig|eq|tab|al|cf|vs|no)$/i.test(w),
  );
}

/** 真正的强数学运算符（不再把圆括号/方括号算作数学符号，防止 et al. (2023) 被误判为公式） */
function countStrongMath(t) {
  return (String(t).match(/[=+−×÷<>≤≥∈∉∑∏∫√±≈≠⋅]/g) || []).length;
}

/**
 * 独立成行的公式判定（给 merge 前的行级分流用，比块级更严格：出现普通英文单词就不算公式）。
 */
function lineIsFormula(text, dominant) {
  const t = String(text || '').trim();
  if (t.length < 3 || t.length > 150) return false;
  if (/^(figure|fig\.|table|tab\.|algorithm)\s*\d/i.test(t)) return false;
  if (proseWords(t).length >= 1) return false;
  const strong = countStrongMath(t);
  if (strong < 1) return false;
  return true;
}

/**
 * 独立成行的公式：几乎没有完整英文单词，且含真正的数学运算符。
 * 括号、编号、et al. (2023) 不再被当成公式丢弃。
 */
function isFormulaLike(t) {
  if (t.length > 150) return false;
  if (/^(figure|fig\.|table|tab\.|algorithm)\s*\d/i.test(t)) return false;
  const words = proseWords(t);
  if (words.length >= 2) return false;
  const strong = countStrongMath(t);
  const singleLetters = (t.match(/\b[A-Za-z]\b/g) || []).length;
  if (words.length === 0) return strong >= 2 || (strong >= 1 && singleLetters >= 1);
  return strong >= 3 && singleLetters >= 2;
}

/** 行首的大间隙多列行/表格行识别用的导出辅助（测试用） */
function joinAcrossFormulas(blocks, leadRatio = 1.3) {
  const SENT_END = /[.!?。！？]\s*["'”’)\]]?$/;
  const boxOf = (b) => ({ x0: b.x0, x1: b.x1, yTop: b.yTop, yBottom: b.yBottom });
  const spansOf = (b) =>
    Array.isArray(b.spans) && b.spans.length
      ? b.spans.map((sp) => [sp[0], sp[1]])
      : b.from != null && b.to != null
        ? [[b.from, b.to]]
        : [];

  const canBridge = (acc, fms, next) => {
    if (next.kind !== 'body' || acc.kind !== 'body') return false;
    if (acc.col !== next.col) return false;
    if (acc.to == null || next.from == null || acc.to < 1 || next.from < 1) return false;
    const lineGap = next.from - acc.to - 1;
    const covered = fms.reduce((s, f) => s + ((f.to ?? f.from) - f.from + 1), 0);
    if (lineGap <= 0 || lineGap !== covered) return false;
    const lastBox = acc.boxes[acc.boxes.length - 1];
    const vGap = lastBox.yBottom - next.yTop;
    if (vGap < -1.5 * next.size || vGap > 24 * next.size) return false;
    if (Math.abs(acc.size - next.size) / Math.max(acc.size, next.size, 1) >= 0.16) return false;
    if (SENT_END.test(acc.text.trim())) return false;
    return /^[a-z(,.;:]/.test(next.text.trim());
  };

  const out = [];
  let i = 0;
  while (i < blocks.length) {
    const cur = blocks[i];
    if (cur.kind !== 'body') {
      out.push(cur);
      i++;
      continue;
    }
    let acc = {
      ...cur,
      spans: spansOf(cur),
      boxes: cur._accBoxes ? cur._accBoxes.slice() : [boxOf(cur)],
      lastSize: cur.size,
    };
    let j = i + 1;
    let changed = false;
    while (j < blocks.length) {
      const fms = [];
      let k = j;
      while (k < blocks.length && blocks[k].kind === 'formula' && fms.length < 4) {
        fms.push(blocks[k]);
        k++;
      }
      if (!fms.length || k >= blocks.length) break;
      const cand = blocks[k];
      if (!canBridge(acc, fms, cand)) break;
      acc.text = joinFragmentText(acc.text, cand.text);
      acc.spans = [...acc.spans, ...spansOf(cand)];
      acc.boxes = [...acc.boxes, boxOf(cand)];
      acc.to = Math.max(acc.to, cand.to);
      acc.lastSize = cand.size;
      changed = true;
      j = k + 1;
    }

    if (changed) {
      const boxes = acc.boxes;
      delete acc.boxes;
      delete acc.lastSize;
      acc.x0 = boxes[0].x0;
      acc.x1 = boxes[0].x1;
      acc.yTop = boxes[0].yTop;
      acc.yBottom = boxes[0].yBottom;
      acc.extraBoxes = boxes.slice(1).map((bx) => ({ ...bx }));
      acc.size = Math.max(cur.size, acc.size);
      out.push(acc);
      // 把中间跳过的公式块紧跟在合并段后输出：保持所有行号区间互不重叠、完整覆盖
      for (let t = i + 1; t < j; t++) {
        if (blocks[t].kind === 'formula') out.push(blocks[t]);
      }
      i = j;
    } else {
      out.push(cur);
      i++;
    }
  }
  return out;
}

/**
 * 图 / 表内部的短标注：上下都是大片空白，且不像一句完整的话。
 * 这类文本逐条翻译毫无意义，标成 annotation 后不进右栏。
 */
function markFloatingLabels(blocks, leadRatio, dominant) {
  const byCol = new Map();
  for (const b of blocks) {
    if (!byCol.has(b.col)) byCol.set(b.col, []);
    byCol.get(b.col).push(b);
  }

  for (const list of byCol.values()) {
    list.sort((a, b) => b.yTop - a.yTop);
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (b.kind !== 'body') continue;
      const t = b.text.trim();
      if (t.length >= 70) continue;
      if (TERMINAL.test(t)) continue;
      if (b.size > dominant * 1.02) continue; // 可能是标题
      // 章节标签（Abstract / References…）本来就孤零零一行，不能当图内标注
      if (/^(abstract|introduction|related work|method|methods|approach|experiment|experiments|result|results|discussion|conclusion|conclusions|references|acknowledg|appendix|keywords|index terms)\b/i.test(t)) continue;

      const above = i > 0 ? list[i - 1].yBottom - b.yTop : Infinity;
      const below = i < list.length - 1 ? b.yBottom - list[i + 1].yTop : Infinity;
      const isolated = above > leadRatio * b.size * 1.9 && below > leadRatio * b.size * 1.9;
      if (isolated) b.kind = 'annotation';
    }
  }
  return blocks;
}

/** 去掉跨页重复的页眉页脚 */
/** 去掉跨页重复的页眉页脚（检查每页首尾各 3 个候选块，并要求位于页面上下边缘区域） */
function dropRunningHeaders(pages) {
  const pageCount = new Map();
  const norm = (t) => t.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 90);

  for (const p of pages) {
    const ph = p.base?.h || p.h || p.pageHeight || 792;
    const visible = (p.blocks || []).filter((b) => b.kind !== 'annotation' && b.text.length <= 100);
    const seenOnPage = new Set();
    const candidates = [...visible.slice(0, 3), ...visible.slice(-3)];
    for (const b of candidates) {
      const yTop = b.y ?? b.yTop;
      const h = b.h || 0;
      const inEdge =
        yTop == null || (yTop > ph * 0.85 || yTop - h < ph * 0.13);
      if (!inEdge) continue;
      const key = norm(b.text);
      if (!key || seenOnPage.has(key)) continue;
      seenOnPage.add(key);
      pageCount.set(key, (pageCount.get(key) || 0) + 1);
    }
  }
  const threshold = Math.max(2, Math.min(3, Math.ceil(pages.length * 0.5)));
  const repeated = new Set();
  for (const [k, v] of pageCount) if (v >= threshold) repeated.add(k);

  for (const p of pages) {
    const ph = p.base?.h || p.h || p.pageHeight || 792;
    const nonAnno = p.blocks.filter((b) => b.kind !== 'annotation');
    const edgeSet = new Set([...nonAnno.slice(0, 3), ...nonAnno.slice(-3)]);
    p.blocks = p.blocks.filter((b) => {
      if (b.kind === 'annotation') return true;
      if (!edgeSet.has(b) || b.text.length > 100) return true;
      const yTop = b.y ?? b.yTop;
      if (yTop != null && !(yTop > ph * 0.85 || yTop - (b.h || 0) < ph * 0.13)) return true;
      return !repeated.has(norm(b.text));
    });
    p.blocks.forEach((b, i) => (b.order = i));
  }
}

export { extractPageBlocks, extractPageLines, buildBlocksFromGroups, buildBlocksFromAiGroups, buildBlocksFromSpans, toPublicBlocks, dropRunningHeaders, textInRect, joinAcrossFormulas, lineIsFormula, isFormulaLike };

/**
 * 整篇 PDF → 论文库里的分块格式（精读页上传 PDF 时用）。
 *
 * 和翻译页写进 papers.blocks_json 的结构完全一致：
 * { page: 0 基, order: 全局阅读顺序, text, x, y, w, h, kind }
 * 坐标是 PDF 用户空间（原点左下），所以 y 是"从页面底部往上量"的 top。
 *
 * @param {object} doc pdf.js 的 PDFDocumentProxy
 * @param {{onProgress?: (done:number,total:number)=>void}} opts
 */
export async function extractDocumentBlocks(doc, { onProgress } = {}) {
  const total = doc.numPages;
  const pages = [];
  for (let i = 1; i <= total; i += 1) {
    if (onProgress) onProgress(i, total);
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    let res = { blocks: [] };
    try {
      res = extractPageBlocks(content, viewport.width, viewport.height);
    } catch {
      res = { blocks: [] };
    }
    const pageBlocks = res.blocks || [];
    // 规则表格还原：把三线表/无框表从正文行中剥离，单独输出 GFM Markdown 块
    try {
      const tables = reconstructTables(res.items || content.items, {
        pageWidth: viewport.width,
        pageHeight: viewport.height,
        gutter: res.gutter,
      });
      if (tables.length) {
        const kept = (content.items || []).filter(
          (it) => !tables.some((t) => insideTable({ x0: it.transform?.[4] ?? it.x0, x1: (it.transform?.[4] ?? 0) + (it.width ?? 0), top: (it.transform?.[5] ?? 0) + (it.height ?? 0), bottom: it.transform?.[5] ?? 0 }, t, 2)),
        );
        let bodyBlocks = pageBlocks;
        if (kept.length !== (content.items || []).length) {
          try {
            bodyBlocks = extractPageBlocks({ ...content, items: kept }, viewport.width, viewport.height).blocks || [];
          } catch {
            bodyBlocks = pageBlocks;
          }
        }
        const merged = bodyBlocks.slice();
        for (const t of tables) {
          merged.push({
            order: 0,
            text: t.markdown,
            x: t.x0,
            y: t.yTop,
            w: t.x1 - t.x0,
            h: t.yTop - t.yBottom,
            size: 10,
            kind: 'table',
          });
        }
        merged.sort((a, b) => b.y - a.y);
        pageBlocks.length = 0;
        pageBlocks.push(...merged);
      }
    } catch {
      /* 表格识别失败不影响正文抽取 */
    }
    pages.push({ num: i, w: viewport.width, h: viewport.height, blocks: pageBlocks });
    if (page.cleanup) page.cleanup();
  }

  dropRunningHeaders(pages);

  const out = [];
  for (const p of pages) {
    for (const b of p.blocks) {
      // 表格保留 Markdown 换行；其余文本压成单行
      const text = b.kind === 'table' ? String(b.text || '').trim() : String(b.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      // 图内标注不进论文库；独立公式按 kind=formula 保留（不再丢弃），供精读/译文按需展示
      if (b.kind === 'annotation') continue;
      out.push({
        page: p.num - 1,
        order: out.length,
        text,
        x: b.x,
        y: b.y,
        w: Math.max(1, b.w || 1),
        h: Math.max(1, b.h || 1),
        size: b.size || 10,
        kind: b.kind || 'body',
        extraBoxes: Array.isArray(b.extraBoxes) && b.extraBoxes.length
          ? b.extraBoxes.map((eb) => ({
              page: Math.max(0, Number(eb.page || p.num) - 1),
              x0: eb.x0,
              x1: eb.x1,
              yTop: eb.yTop,
              yBottom: eb.yBottom,
            }))
          : null,
      });
    }
  }

  // 跨页断句续接：上一页末尾句子未结束、下一页开头为小写起句，则并为一段并把下一页的框放进 extraBoxes
  const joined = [];
  const pageMeta = (pageIdx) => pages[Math.min(Math.max(0, pageIdx), pages.length - 1)];
  for (const b of out) {
    const prev = joined[joined.length - 1];
    if (!prev || prev.kind !== 'body' || b.kind !== 'body') {
      joined.push(b);
      continue;
    }
    const prevLastBoxes = Array.isArray(prev.extraBoxes) && prev.extraBoxes.length
      ? prev.extraBoxes[prev.extraBoxes.length - 1]
      : { page: prev.page, x0: prev.x, x1: prev.x + prev.w, yTop: prev.y, yBottom: prev.y - prev.h };
    const prevPh = pageMeta(prevLastBoxes.page)?.h || 792;
    const curPh = pageMeta(b.page)?.h || 792;
    const prevOpen = !/[.!?。！？]\s*["'”’)\]]?$/.test(prev.text.trim());
    const curCont = /^[a-z(]/.test(b.text.trim());
    const nearPageBreak =
      prevLastBoxes.yBottom < prevPh * 0.28 &&
      b.y > curPh * 0.68 &&
      b.page >= prevLastBoxes.page &&
      b.page - prevLastBoxes.page <= 1;
    const sizeOk = Math.abs((prev.size || 10) - (b.size || 10)) < 1.6;

    if (prevOpen && curCont && nearPageBreak && sizeOk && prev.text.length + b.text.length < 6000) {
      prev.text = joinFragmentText(prev.text, b.text);
      if (!prev.extraBoxes) prev.extraBoxes = [];
      prev.extraBoxes.push({ page: b.page, x0: b.x, x1: b.x + b.w, yTop: b.y, yBottom: b.y - b.h });
      continue;
    }
    joined.push(b);
  }

  const { sections, byBlock } = annotateSections(joined);
  const result = joined.map((b, i) => ({
    page: b.page,
    order: i,
    text: b.text,
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    kind: b.kind,
    section: byBlock[i] || '',
    extraBoxes: b.extraBoxes && b.extraBoxes.length ? b.extraBoxes : null,
  }));
  result.sections = sections;
  return result;
}
