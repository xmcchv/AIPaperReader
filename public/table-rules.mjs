/**
 * 纯规则表格还原：从 pdf.js 字形坐标里识别三线表 / 无框表，输出 GFM Markdown 与精确 bbox。
 * 零模型、零依赖，作为轻量 ONNX 表格模型之前的快速路径，也用于把表格从正文段落里剥离。
 *
 * 输入 items 与 public/blocks.js 的 collectItems() 输出同构：
 *   { str, x0, x1, top, bottom, base, size, rot }
 */

/** 把一行字形按大空白切成候选单元格 */
function splitCells(items, size) {
  const sorted = [...items].sort((a, b) => a.x0 - b.x0);
  const cells = [];
  let cur = [];
  const gapLimit = Math.max(2.2 * size, 8);
  for (const it of sorted) {
    if (cur.length && it.x0 - cur[cur.length - 1].x1 > gapLimit) {
      cells.push(cur);
      cur = [];
    }
    cur.push(it);
  }
  if (cur.length) cells.push(cur);
  return cells.map((group) => ({
    x0: Math.min(...group.map((g) => g.x0)),
    x1: Math.max(...group.map((g) => g.x1)),
    text: group
      .sort((a, b) => a.x0 - b.x0)
      .map((g) => g.str)
      .join('')
      .trim(),
  }));
}

/** 按基线聚行 */
function clusterRows(items) {
  const sorted = [...items].sort((a, b) => b.base - a.base || a.x0 - b.x0);
  const rows = [];
  for (const it of sorted) {
    const last = rows[rows.length - 1];
    const tol = Math.max(1.5, 0.35 * (it.size || 10));
    const lastBase = last && last.reduce((s, r) => s + r.base, 0) / last.length;
    if (lastBase != null && Math.abs(it.base - lastBase) <= tol) last.push(it);
    else rows.push([it]);
  }
  return rows
    .map((row) => {
      const size = row.reduce((s, r) => s + (r.size || 10), 0) / row.length;
      return {
        base: row.reduce((s, r) => s + r.base, 0) / row.length,
        size,
        top: Math.max(...row.map((r) => r.top)),
        bottom: Math.min(...row.map((r) => r.bottom)),
        cells: splitCells(row, size),
      };
    })
    .sort((a, b) => b.top - a.top);
}

/** 中位数，用于稳定列边界 */
function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 列锚点：用各单元格左边界聚类，比相邻单元格中点更稳定（单元格宽度变化不影响列位） */
function columnAnchors(rows, size) {
  const tol = Math.max(4, size * 0.9);
  const xs = rows.flatMap((r) => r.cells.map((c) => c.x0)).sort((a, b) => a - b);
  const clusters = [];
  for (const x of xs) {
    const hit = clusters.find((c) => Math.abs(median(c) - x) <= tol);
    if (hit) hit.push(x);
    else clusters.push([x]);
  }
  return clusters
    .map((c) => median(c))
    .sort((a, b) => a - b)
    .filter((x, i, arr) => i === 0 || x - arr[i - 1] > tol);
}

function escapeCell(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function toMarkdown(rows) {
  if (!rows.length || !rows[0].length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => Array.from({ length: width }, (_, i) => escapeCell(r[i] || '')).join(' | ');
  const head = `| ${pad(rows[0])} |`;
  const sep = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  const body = rows.slice(1).map((r) => `| ${pad(r)} |`);
  return [head, sep, ...body].join('\n');
}

/**
 * 从页面字形里提取表格块。
 * @param {Array} rawItems pdf.js textContent.items 或 collectItems() 输出
 * @param {object} opts { pageWidth, pageHeight, gutter, minRows = 2, minCols = 2 }
 * @returns {Array<{x0,x1,yTop,yBottom,rows,markdown,cellCount}>}
 */
export function reconstructTables(rawItems, opts = {}) {
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .map((it) => ({
      str: String(it.str ?? it.text ?? ''),
      x0: Number(it.x0 ?? it.transform?.[4] ?? 0),
      x1: Number(it.x1 ?? (it.transform?.[4] || 0) + (it.width || 0)),
      top: Number(it.top ?? (it.transform?.[5] || 0) + (it.height || 0)),
      bottom: Number(it.bottom ?? it.transform?.[5] ?? 0),
      base: Number(it.base ?? it.transform?.[5] ?? 0),
      size: Number(it.size ?? Math.abs(it.transform?.[3] || 10)),
      rot: Boolean(it.rot),
    }))
    .filter((it) => it.str.trim() && !it.rot && it.size > 0);
  if (items.length < 6) return [];

  const { gutter = 0, minRows = 2, minCols = 2, loose = false } = opts;
  const groups = gutter
    ? [
        items.filter((it) => it.x1 <= gutter),
        items.filter((it) => it.x0 >= gutter),
        items.filter((it) => it.x1 > gutter && it.x0 < gutter),
      ].filter((g) => g.length >= 6)
    : [items];

  const tables = [];
  groups.forEach((group, groupIndex) => {
    // 页眉页脚极端边缘不参与表格检测
    const ph = Number(opts.pageHeight) || Math.max(...group.map((g) => g.top)) + 20;
    const usable = group.filter((it) => it.top > ph * 0.04 && it.bottom < ph * 0.96);
    const rows = clusterRows(usable);
    let run = [];
    const flush = () => {
      if (run.length < minRows) {
        run = [];
        return;
      }
      const size = median(run.map((r) => r.size));
      const anchors = columnAnchors(run, size);
      if (anchors.length < minCols) {
        run = [];
        return;
      }
      // 每个单元格按左边界归入最近的列锚点
      const grid = run.map((r) => {
        const cols = Array.from({ length: anchors.length }, () => []);
        for (const cell of r.cells) {
          let idx = 0;
          let best = Infinity;
          for (let k = 0; k < anchors.length; k += 1) {
            const d = Math.abs(cell.x0 - anchors[k]);
            if (d < best) { best = d; idx = k; }
          }
          cols[idx].push(cell.text);
        }
        return cols.map((parts) => parts.join(' ').trim());
      });
      // 有效列数：至少有一行非空
      const activeCols = [];
      for (let c = 0; c < grid[0].length; c += 1) {
        if (grid.some((r) => r[c])) activeCols.push(c);
      }
      if (activeCols.length >= minCols) {
        const trimmed = grid.map((r) => activeCols.map((c) => r[c] || ''));
        const nonEmpty = trimmed.reduce((s, r) => s + r.filter(Boolean).length, 0);
        // 表格首行（表头）与多数数据行都应有至少 minCols 个非空单元格
        const denseRows = trimmed.filter((r) => r.filter(Boolean).length >= minCols).length;
        const headerOk = trimmed[0].filter(Boolean).length >= minCols;
        // 公式块常夹带 (6) 编号；数学斜体字形占比过高说明是公式而非表格
        const allText = trimmed.flat().join(' ');
        const mathChars = (allText.match(/[\u{1D400}-\u{1D7FF}]/gu) || []).length;
        const letters = (allText.match(/[\p{L}]/gu) || []).length;
        const eqLabelCol = activeCols.some((_, c) => {
          const cells = trimmed.map((r) => r[c]).filter(Boolean);
          return cells.length >= 2 && cells.every((s) => /^\([\d.]+[a-z]?\)$/.test(s));
        });
        const looksLikeFormula = eqLabelCol || (letters > 0 && mathChars / letters > 0.25);
        // 版面模型已框定位置时放宽密度：勾选表/对比表常含大量空格或图形勾选
        const minDense = loose ? Math.max(minRows, Math.ceil(trimmed.length * 0.5)) : Math.max(minRows, Math.ceil(trimmed.length * 0.75));
        const minFill = loose ? 0.35 : 0.7;
        if (
          (loose || headerOk) &&
          denseRows >= minDense &&
          !looksLikeFormula &&
          nonEmpty >= trimmed.length * activeCols.length * minFill
        ) {
          const xValues = run.flatMap((r) => r.cells.flatMap((c) => [c.x0, c.x1]));
          tables.push({
            x0: Math.min(...xValues),
            x1: Math.max(...xValues),
            yTop: Math.max(...run.map((r) => r.top)),
            yBottom: Math.min(...run.map((r) => r.bottom)),
            rows: trimmed,
            markdown: toMarkdown(trimmed),
            cellCount: nonEmpty,
            groupIndex,
          });
        }
      }
      run = [];
    };
    for (const r of rows) {
      const qualifies =
        r.cells.length >= minCols &&
        r.cells.reduce((s, c) => s + c.text.length, 0) >= 3 &&
        r.cells.some((c) => c.text);
      if (qualifies) run.push(r);
      else flush();
    }
    flush();
  });
  // 同一区域可能被分栏组与跨栏组各识别一次，保留单元格更完整的一块
  const unique = [];
  for (const t of tables.sort((a, b) => b.cellCount - a.cellCount || b.yTop - a.yTop)) {
    const dup = unique.some((u) => {
      const ox = Math.max(0, Math.min(u.x1, t.x1) - Math.max(u.x0, t.x0));
      const oy = Math.max(0, Math.min(u.yTop, t.yTop) - Math.max(u.yBottom, t.yBottom));
      const area = Math.max(1, (t.x1 - t.x0) * (t.yTop - t.yBottom));
      return ox * oy / area > 0.45;
    });
    if (!dup) unique.push(t);
  }
  // 双栏论文中一张跨栏表常被 gutter 切成左右两半，按行拼接还原完整表格
  for (let i = 0; i < unique.length; i += 1) {
    const a = unique[i];
    if (!a || a.groupIndex === 2) continue;
    for (let j = i + 1; j < unique.length; j += 1) {
      const b = unique[j];
      if (!b || a.groupIndex === b.groupIndex) continue;
      if (a.rows.length !== b.rows.length || Math.abs(a.yTop - b.yTop) > 6 || Math.abs(a.yBottom - b.yBottom) > 6) continue;
      const left = a.x0 <= b.x0 ? a : b;
      const right = a.x0 <= b.x0 ? b : a;
      if (left.x1 > right.x0 + 12) continue;
      left.rows = left.rows.map((r, k) => r.concat(right.rows[k]));
      left.x0 = Math.min(left.x0, right.x0);
      left.x1 = Math.max(left.x1, right.x1);
      left.yTop = Math.max(left.yTop, right.yTop);
      left.yBottom = Math.min(left.yBottom, right.yBottom);
      left.markdown = toMarkdown(left.rows);
      left.cellCount += right.cellCount;
      left.groupIndex = 2;
      unique.splice(j, 1);
      j -= 1;
    }
  }
  return unique.filter(Boolean).sort((a, b) => b.yTop - a.yTop);
}

/** 把 pdf.js textContent.items 转成与 collectItems() 同构的字形坐标 */
export function textContentToItems(textContent) {
  const out = [];
  for (const raw of (textContent?.items || [])) {
    if (!raw || typeof raw.str !== 'string' || !raw.str.trim()) continue;
    const tr = raw.transform;
    if (!tr || !isFinite(tr[4]) || !isFinite(tr[5])) continue;
    const size = Math.hypot(tr[2], tr[3]) || raw.height || 10;
    if (size < 1.5) continue;
    const w = raw.width > 0 ? raw.width : raw.str.length * size * 0.5;
    const h = raw.height > 0 ? raw.height : size;
    const sin = tr[1] / (Math.hypot(tr[0], tr[1]) || 1);
    out.push({
      str: raw.str,
      x0: tr[4],
      x1: tr[4] + w,
      top: tr[5] + 0.78 * h,
      bottom: tr[5] - 0.24 * h,
      base: tr[5],
      size,
      rot: Math.abs(sin) > 0.09,
    });
  }
  return out;
}

/** 零模型检测「疑似漏表」：连续 ≥3 行且每行 ≥3 个短单元格 */
export function findTableCandidates(rawItems, { minRows = 3, minCols = 3 } = {}) {
  const items = (Array.isArray(rawItems) ? rawItems : []).filter((it) => it.str.trim() && !it.rot);
  const rows = clusterRows(items);
  const runs = [];
  let run = [];
  const flush = () => {
    if (run.length >= minRows) runs.push(run);
    run = [];
  };
  for (const row of rows) {
    const good = row.cells.length >= minCols && row.cells.filter((c) => c.text.length <= 32).length >= minCols;
    if (good) run.push(row);
    else flush();
  }
  flush();
  return runs;
}

/** 判断某个字形是否落在已识别的表格区域内 */
export function insideTable(item, table, pad = 1) {
  return (
    item.x0 >= table.x0 - pad &&
    item.x1 <= table.x1 + pad &&
    item.top <= table.yTop + pad &&
    item.bottom >= table.yBottom - pad
  );
}

export { toMarkdown as tableRowsToMarkdown, clusterRows as tableClusterRows };
