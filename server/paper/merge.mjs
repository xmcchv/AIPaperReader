/**
 * 重复历史论文合并工具：
 * - 检测按 PDF SHA-256 完全相同的重复组，以及标题高度相似（无同哈希）的疑似重复组；
 * - 合并前提供逐字段候选来源预览（正文/分块/译文/精读/结构化/追问/大纲），译文与追问默认取并集；
 * - 执行时先强制 VACUUM INTO 快照；合并结果写主记录，副记录仅软删除进回收站（可恢复），绝不自动 purge；
 * - 主记录合集合同标签并集、收藏状态并集，并把知识图谱资料 meta.paperId 重新指向主记录。
 */
import fs from 'node:fs';

import { getDb, safeJson, snapshotDatabase } from './db.mjs';
import { HttpError } from '../shared/http.mjs';
import { getPaper, toSummary } from './library.mjs';
import { withTransaction } from './organizer.mjs';
import { attachTagIds } from './tags.mjs';
import { loadLibrary as loadKgLibrary, patchSourceMeta } from '../kg/store.mjs';

export function normalizeTitleForDup(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export function titleSimilarity(a, b) {
  const na = normalizeTitleForDup(a);
  const nb = normalizeTitleForDup(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 3 || nb.length < 3) return 0;
  const gramsA = new Map();
  for (let i = 0; i < na.length - 1; i += 1) {
    const g = na.slice(i, i + 2);
    gramsA.set(g, (gramsA.get(g) || 0) + 1);
  }
  let hit = 0;
  const seen = new Map();
  for (let i = 0; i < nb.length - 1; i += 1) {
    const g = nb.slice(i, i + 2);
    const used = seen.get(g) || 0;
    if (used < (gramsA.get(g) || 0)) {
      hit += 1;
      seen.set(g, used + 1);
    }
  }
  return (2 * hit) / (na.length - 1 + nb.length - 1);
}

export function scorePrimaryCandidate(p) {
  return (
    (p.hasPdf ? 30 : 0) +
    (Number(p.trCount || 0) > 0 ? 20 + Math.min(20, Number(p.trCount || 0)) : 0) +
    (p.hasReading ? 25 : 0) +
    (p.folderId ? 15 : 0) +
    (p.favorite ? 10 : 0) +
    (p.customTitle ? 8 : 0) +
    Math.min(10, Math.floor(Number(p.chars || 0) / 5000))
  );
}

/** 纯函数：在论文摘要列表中找重复候选组（同哈希优先，标题相似次之，互不重叠分组） */
export function findDuplicateGroups(papers = [], { threshold = 0.88 } = {}) {
  const active = (papers || []).filter((p) => p && !p.deletedAt);
  const groups = [];
  const used = new Set();

  // 1) 同 SHA-256（服务端真实哈希非空才分组）
  const byHash = new Map();
  for (const p of active) {
    const h = String(p.pdfHash || '').trim().toLowerCase();
    if (!h) continue;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(p);
  }
  for (const [hash, list] of byHash) {
    if (list.length < 2) continue;
    list.forEach((p) => used.add(p.id));
    const sorted = list.slice().sort((a, b) => scorePrimaryCandidate(b) - scorePrimaryCandidate(a));
    groups.push({
      key: `hash:${hash.slice(0, 16)}`,
      reason: 'sameHash',
      confidence: 1,
      recommendedPrimaryId: sorted[0].id,
      papers: sorted,
    });
  }

  // 2) 剩余未分组论文按规范化标题相似度分桶并做并查集合并
  const rest = active.filter((p) => !used.has(p.id));
  const buckets = new Map();
  for (const p of rest) {
    const norm = normalizeTitleForDup(p.customTitle || p.rawTitle || p.title || '');
    if (norm.length < 5) continue;
    const key = norm.slice(0, Math.min(5, norm.length));
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(p);
  }
  const parent = new Map(rest.map((p) => [p.id, p.id]));
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      parent.set(cur, parent.get(parent.get(cur)));
      cur = parent.get(cur);
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const bucket of buckets.values()) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const sim = titleSimilarity(bucket[i].customTitle || bucket[i].title, bucket[j].customTitle || bucket[j].title);
        if (sim >= threshold) union(bucket[i].id, bucket[j].id);
      }
    }
  }
  const comps = new Map();
  for (const p of rest) {
    const norm = normalizeTitleForDup(p.customTitle || p.rawTitle || p.title || '');
    if (norm.length < 5) continue;
    const root = find(p.id);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(p);
  }
  for (const list of comps.values()) {
    if (list.length < 2) continue;
    const sorted = list.slice().sort((a, b) => scorePrimaryCandidate(b) - scorePrimaryCandidate(a));
    groups.push({
      key: `title:${sorted[0].id}`,
      reason: 'similarTitle',
      confidence: threshold,
      recommendedPrimaryId: sorted[0].id,
      papers: sorted,
    });
  }
  groups.sort((a, b) => (a.reason === b.reason ? b.papers.length - a.papers.length : a.reason === 'sameHash' ? -1 : 1));
  return groups;
}

const FIELD_KEYS = ['title', 'text', 'blocks', 'translations', 'reading', 'structure', 'ask', 'outline'];

function countAsk(thread) {
  return Array.isArray(thread) ? thread.length : 0;
}

function askKey(item) {
  if (!item || typeof item !== 'object') return String(item || '');
  return String(item.q || item.question || item.title || JSON.stringify(item));
}

function mergeAskThreads(rows, primaryId, sourceChoice) {
  if (sourceChoice && sourceChoice !== 'merge') {
    const r = rows.find((x) => x.id === sourceChoice);
    return safeJson(r?.ask_json, []);
  }
  const ordered = [...rows].sort((a, b) => (a.id === primaryId ? -1 : b.id === primaryId ? 1 : 0));
  const seen = new Set();
  const out = [];
  for (const r of ordered) {
    for (const item of safeJson(r.ask_json, [])) {
      const k = askKey(item);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

function mergeTranslationsFromRows(rows, primaryId, sourceChoice) {
  if (sourceChoice && sourceChoice !== 'merge') {
    const r = rows.find((x) => x.id === sourceChoice);
    return safeJson(r?.tr_json, []);
  }
  // 主记录的译文优先；其余记录只补缺漏（或填补空译文）
  const ordered = [...rows].sort((a, b) => (a.id === primaryId ? -1 : b.id === primaryId ? 1 : 0));
  const map = new Map();
  for (const r of ordered) {
    for (const it of safeJson(r.tr_json, [])) {
      const text = String(it?.text || '');
      const zh = String(it?.zh || '');
      if (!text || !zh) continue;
      if (!map.has(text)) map.set(text, zh);
    }
  }
  return [...map].map(([text, zh]) => ({ text, zh }));
}

function pickRow(rows, requestedId, fallbackFn) {
  if (requestedId && requestedId !== 'merge') {
    const hit = rows.find((r) => r.id === requestedId);
    if (!hit) throw new HttpError(400, `字段来源 ${requestedId} 不在本次合并的论文里`);
    return hit;
  }
  return fallbackFn(rows) || rows[0];
}

function nonEmptyObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
}

/**
 * 纯函数：基于原始数据库行计算合并后的字段值与统计（不写库）。
 * rows[0] 建议传主记录（primaryId 参数显式指定）。
 */
export function computeMergePlan(rows, { primaryId, fieldSources = {} } = {}) {
  if (!Array.isArray(rows) || rows.length < 2) throw new HttpError(400, '合并至少需要主记录和 1 条副记录');
  const primary = rows.find((r) => r.id === primaryId) || rows[0];
  const validIds = new Set(rows.map((r) => r.id));

  const titleRow = pickRow(rows, fieldSources.title, (rs) =>
    rs.find((r) => String(r.custom_title || '').trim()) || rs.find((r) => String(r.title || '').trim()) || rs[0]);
  const textRow = pickRow(rows, fieldSources.text, (rs) =>
    rs.slice().sort((a, b) => String(b.text || '').length - String(a.text || '').length)[0]);
  const blockRow = pickRow(rows, fieldSources.blocks, (rs) =>
    rs.slice().sort((a, b) => String(b.blocks_json || '').length - String(a.blocks_json || '').length)[0]);

  const text = String(textRow.text || '');
  const blocksObj = blockRow.blocks_json ? safeJson(blockRow.blocks_json, null) : null;
  const blockCount = Array.isArray(blocksObj?.blocks) ? blocksObj.blocks.length : 0;
  const translations = mergeTranslationsFromRows(rows, primary.id, fieldSources.translations);
  const readingRow = pickRow(rows, fieldSources.reading, (rs) =>
    rs.slice().sort((a, b) => String(b.reading_md || '').length - String(a.reading_md || '').length)[0]);
  const structureRow = pickRow(rows, fieldSources.structure, (rs) =>
    rs.find((r) => nonEmptyObj(safeJson(r.structure_json, null))) || rs[0]);
  const outlineRow = pickRow(rows, fieldSources.outline, (rs) =>
    rs.find((r) => nonEmptyObj(safeJson(r.outline_json, null)) || (Array.isArray(safeJson(r.outline_json, null)) && safeJson(r.outline_json, []).length)) || rs[0]);
  const askMerged = mergeAskThreads(rows, primary.id, fieldSources.ask);

  const customTitleRow = rows.find((r) => String(r.custom_title || '').trim());
  const finalCustomTitle = String(titleRow.custom_title || customTitleRow?.custom_title || '');
  const lastOpenedAt = rows.map((r) => String(r.last_opened_at || '')).filter(Boolean).sort().pop() || '';
  const createdAt = rows.map((r) => String(r.created_at || '')).filter(Boolean).sort()[0] || primary.created_at;
  const isFavorite = rows.some((r) => Number(r.is_favorite)) ? 1 : 0;
  const pages = Math.max(...rows.map((r) => Number(r.pages || 0)), 0);
  const trEngine = String(primary.tr_engine || rows.find((r) => r.tr_engine)?.tr_engine || '');

  return {
    primaryId: primary.id,
    update: {
      title: String(titleRow.title || titleRow.custom_title || '').slice(0, 300),
      custom_title: finalCustomTitle,
      source: String(primary.source || titleRow.source || ''),
      kind: blockRow.kind || primary.kind || 'pdf',
      text,
      chars: text.length,
      reading_md: String(readingRow.reading_md || ''),
      reading_model: String(readingRow.reading_model || ''),
      structure_json: JSON.stringify(safeJson(structureRow.structure_json, null)),
      ask_json: JSON.stringify(askMerged),
      outline_json: outlineRow.outline_json || '{}',
      blocks_json: blocksObj ? JSON.stringify(blocksObj) : '',
      block_count: blockCount,
      blocks_hash: String(blockRow.blocks_hash || blocksObj?.hash || ''),
      blocks_at: blockRow.blocks_at || '',
      seg_overrides_json: blockRow.seg_overrides_json || '',
      tr_json: JSON.stringify(translations),
      tr_count: translations.length,
      tr_engine: trEngine,
      is_favorite: isFavorite,
      pages,
      last_opened_at: lastOpenedAt,
      created_at: createdAt,
      updated_at: new Date().toISOString(),
    },
    stats: {
      chars: text.length,
      blockCount,
      trCount: translations.length,
      readingChars: String(readingRow.reading_md || '').length,
      askCount: countAsk(askMerged),
      hasStructure: nonEmptyObj(safeJson(structureRow.structure_json, null)),
      hasOutline: nonEmptyObj(safeJson(outlineRow.outline_json, null)),
    },
    sources: {
      title: titleRow.id,
      text: textRow.id,
      blocks: blockRow.id,
      reading: readingRow.id,
      structure: structureRow.id,
      outline: outlineRow.id,
      translations: fieldSources.translations === 'merge' || !fieldSources.translations ? 'merge' : fieldSources.translations,
      ask: fieldSources.ask === 'merge' || !fieldSources.ask ? 'merge' : fieldSources.ask,
    },
  };
}

function candidateMeta(row, tagIds = []) {
  const tr = safeJson(row.tr_json, []);
  const blocks = row.blocks_json ? safeJson(row.blocks_json, null)?.blocks : [];
  return {
    ...toSummary(row),
    tagIds,
    trCount: Array.isArray(tr) ? tr.length : Number(row.tr_count || 0),
    blockCount: Array.isArray(blocks) ? blocks.length : Number(row.block_count || 0),
    readingChars: String(row.reading_md || '').length,
    askCount: countAsk(safeJson(row.ask_json, [])),
    hasStructure: nonEmptyObj(safeJson(row.structure_json, null)),
    hasOutline: Boolean(row.outline_json && row.outline_json !== '{}' && row.outline_json !== '[]'),
  };
}

function readCandidateRows(primaryId, secondaryIds) {
  const ids = [String(primaryId || ''), ...(Array.isArray(secondaryIds) ? secondaryIds : []).map(String)]
    .filter(Boolean).filter((x, i, arr) => arr.indexOf(x) === i);
  if (ids.length < 2) throw new HttpError(400, '请至少选择主记录与一条副记录进行合并');
  const db = getDb();
  const rows = ids.map((id) => {
    const row = db.prepare('SELECT * FROM papers WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, `论文不存在：${id}`);
    if (row.deleted_at) throw new HttpError(409, `论文 ${id} 在回收站中，请先恢复再合并`);
    return row;
  });
  const tagMap = new Map();
  for (const row of rows) {
    tagMap.set(row.id, db.prepare('SELECT tag_id FROM paper_tag_links WHERE paper_id = ?').all(row.id).map((r) => r.tag_id));
  }
  return { rows: rows[0].id === primaryId ? rows : rows, primaryId: rows[0].id, tagMap };
}

export function previewDuplicateMerge({ primaryId, secondaryIds = [], fieldSources } = {}) {
  const { rows, tagMap } = readCandidateRows(primaryId, secondaryIds);
  const pId = rows[0].id;
  const defaults = computeMergePlan(rows, { primaryId: pId });
  const plan = fieldSources ? computeMergePlan(rows, { primaryId: pId, fieldSources }) : defaults;
  return {
    ok: true,
    primaryId: pId,
    candidates: rows.map((r) => candidateMeta(r, tagMap.get(r.id) || [])),
    defaultPlan: { fieldSources: defaults.sources, stats: defaults.stats },
    plan: { fieldSources: plan.sources, stats: plan.stats },
  };
}

export function listDuplicateCandidates() {
  const all = attachTagIds(getDb().prepare('SELECT * FROM papers WHERE deleted_at IS NULL ORDER BY updated_at DESC').all().map(toSummary));
  const groups = findDuplicateGroups(all);
  // 为每组附上完整指标供预览
  const detailed = groups.map((g) => {
    const primaryId = g.recommendedPrimaryId;
    const secondaryIds = g.papers.map((p) => p.id).filter((id) => id !== primaryId);
    const { rows, tagMap } = readCandidateRows(primaryId, secondaryIds);
    return {
      key: g.key,
      reason: g.reason,
      confidence: g.confidence,
      recommendedPrimaryId: primaryId,
      papers: rows.map((r) => candidateMeta(r, tagMap.get(r.id) || [])),
    };
  });
  return { ok: true, total: detailed.length, groups: detailed };
}

/** 执行合并：快照 → 可选补 PDF → 事务更新主记录 + 副记录进回收站 + 标签并集 → 重指向图谱资料 */
export async function mergeDuplicatePapers({ primaryId, secondaryIds = [], fieldSources = {}, targetFolderId } = {}) {
  const pId = String(primaryId || '');
  const { rows, tagMap } = readCandidateRows(pId, secondaryIds);
  const secondaryRows = rows.filter((r) => r.id !== pId);
  if (!secondaryRows.length) throw new HttpError(400, '副记录列表不能为空');
  const allIds = rows.map((r) => r.id);
  for (const key of Object.keys(fieldSources || {})) {
    const val = fieldSources[key];
    if (!FIELD_KEYS.includes(key)) throw new HttpError(400, `不支持的合并字段 ${key}`);
    if (val && val !== 'merge' && !allIds.includes(val)) throw new HttpError(400, `字段来源 ${val} 不在本次合并范围内`);
  }

  const snapshot = snapshotDatabase('before-merge');
  const primary = rows[0];
  let pdfPlan = null;

  // 主记录没有可用 PDF 文件而某副记录有 PDF：把副记录 PDF 复制一份给主记录（副记录原文件不动）
  const primaryPdfOk = primary.pdf_path && fs.existsSync(primary.pdf_path);
  if (!primaryPdfOk) {
    const donor = rows.find((r) => r.pdf_path && fs.existsSync(r.pdf_path));
    if (donor) pdfPlan = { buffer: fs.readFileSync(donor.pdf_path), name: donor.pdf_filename || '', hash: donor.pdf_hash || '' };
  }

  const plan = computeMergePlan(rows, { primaryId: pId, fieldSources });
  if (pdfPlan) {
    const { savePdfBuffer } = await import('./library.mjs');
    savePdfBuffer(pId, pdfPlan.buffer, { name: pdfPlan.name, hash: pdfPlan.hash });
    plan.update.kind = 'pdf';
  }
  const folderId = targetFolderId !== undefined ? (targetFolderId || null) : (primary.folder_id || null);
  const mergedTagIds = [...new Set(allIds.flatMap((id) => tagMap.get(id) || []))];
  const trashStamp = new Date().toISOString();
  const secondaryIdsOnly = secondaryRows.map((r) => r.id);

  withTransaction((conn) => {
    const u = plan.update;
    conn
      .prepare(
        `UPDATE papers SET title=?, custom_title=?, source=?, kind=?, text=?, chars=?, reading_md=?, reading_model=?,
         structure_json=?, ask_json=?, outline_json=?, blocks_json=?, block_count=?, blocks_hash=?, blocks_at=?,
         seg_overrides_json=?, tr_json=?, tr_count=?, tr_engine=?, is_favorite=?, pages=?, last_opened_at=?, created_at=?,
         folder_id=?, updated_at=? WHERE id=?`,
      )
      .run(
        u.title, u.custom_title, u.source, u.kind, u.text, u.chars, u.reading_md, u.reading_model,
        u.structure_json, u.ask_json, u.outline_json, u.blocks_json, u.block_count, u.blocks_hash, u.blocks_at,
        u.seg_overrides_json, u.tr_json, u.tr_count, u.tr_engine, u.is_favorite, u.pages, u.last_opened_at, u.created_at,
        folderId, u.updated_at, pId,
      );

    // 若主记录原来没有 PDF 而刚复制了 PDF，确保 folder/sort 不变，hash 已写入
    const insLink = conn.prepare('INSERT OR IGNORE INTO paper_tag_links (tag_id, paper_id, created_at) VALUES (?, ?, ?)');
    for (const tid of mergedTagIds) insLink.run(tid, pId, trashStamp);
    const trashStmt = conn.prepare('UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL');
    for (const sid of secondaryIdsOnly) trashStmt.run(trashStamp, sid);
  });

  // 知识图谱资料归属重指向（跨库非原子操作，失败不影响论文合并结果，只记录告警）
  let kgSourcesRelinked = 0;
  try {
    const kgLib = loadKgLibrary();
    for (const s of kgLib.sources || []) {
      if (s.meta?.paperId && secondaryIdsOnly.includes(String(s.meta.paperId))) {
        const nextMeta = { paperId: pId, mergedFrom: [...(Array.isArray(s.meta.mergedFrom) ? s.meta.mergedFrom : []), String(s.meta.paperId)] };
        patchSourceMeta(s.id, nextMeta);
        kgSourcesRelinked += 1;
      }
    }
  } catch (err) {
    console.warn('[merge] KG source paperId 重指向失败：', err?.message || err);
  }

  return {
    ok: true,
    primaryId: pId,
    primary: getPaper(pId),
    trashedSecondaryIds: secondaryIdsOnly,
    mergedCount: secondaryIdsOnly.length,
    mergedTags: mergedTagIds.length,
    kgSourcesRelinked,
    snapshot: snapshot ? snapshot.split(/[\\/]/).pop() : '',
    stats: plan.stats,
  };
}
