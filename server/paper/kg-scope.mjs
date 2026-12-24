/**
 * 文件夹 / 标签专题级知识图谱：
 * - 圈定一组论文（文件夹含子目录、标签多归属集合、收藏或显式论文列表）；
 * - 从现有知识图谱筛出这些论文已抽出的资料与概念（不改当前激活图谱），支持直接预览与跨论文对比；
 * - 可选「另存为独立专题图谱」：createGraph + importLibrary 复制子图，原图谱保持不变。
 */
import { getDb } from './db.mjs';
import { HttpError } from '../shared/http.mjs';
import { listFolders, folderPathString } from './organizer.mjs';
import { listTags, paperIdsForTags } from './tags.mjs';
import {
  activateGraph,
  createGraph,
  exportLibraryJson,
  getActiveGraphId,
  getCurrentGraph,
  graphExists,
  importLibrary,
  listGraphs,
  loadLibrary,
  publicLibrary,
} from '../kg/store.mjs';

function descendantFolderIds(rootId) {
  const root = String(rootId || '');
  if (!root) return null;
  const all = listFolders();
  if (!all.some((f) => f.id === root)) throw new HttpError(404, '指定的文件夹不存在');
  const byParent = new Map();
  for (const f of all) {
    const k = f.parentId || '';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(f.id);
  }
  const out = new Set([root]);
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    for (const kid of byParent.get(cur) || []) {
      if (!out.has(kid)) { out.add(kid); stack.push(kid); }
    }
  }
  return out;
}

export function resolveScopePaperIds({
  folderId = null,
  includeSubfolders = true,
  tagIds = [],
  tagMatch = 'any',
  paperIds = [],
  favoriteOnly = false,
} = {}) {
  let fidSet = null;
  if (folderId && folderId !== 'all') {
    if (includeSubfolders) fidSet = descendantFolderIds(folderId);
    else {
      descendantFolderIds(folderId); // 校验存在
      fidSet = new Set([String(folderId)]);
    }
  }

  let explicitSet = null;
  if (Array.isArray(paperIds) && paperIds.length) {
    explicitSet = new Set(paperIds.map(String));
  }
  const tagSet = Array.isArray(tagIds) && tagIds.length
    ? new Set(paperIdsForTags(tagIds, { mode: tagMatch === 'all' ? 'all' : 'any' }))
    : null;

  const rows = getDb().prepare('SELECT id, folder_id, is_favorite FROM papers WHERE deleted_at IS NULL ORDER BY updated_at DESC').all();
  return rows
    .filter((r) =>
      (!fidSet || fidSet.has(r.folder_id || '')) &&
      (!tagSet || tagSet.has(r.id)) &&
      (!explicitSet || explicitSet.has(r.id)) &&
      (!favoriteOnly || Boolean(r.is_favorite)))
    .map((r) => r.id);
}

export function describeScope(scope = {}) {
  const parts = [];
  if (scope.folderId && scope.folderId !== 'all') parts.push(folderPathString(scope.folderId));
  if (scope.folderId === 'all') parts.push('全部文件夹');
  const tags = listTags().filter((t) => (scope.tagIds || []).includes(t.id));
  if (tags.length) parts.push(`标签：${tags.map((t) => t.name).join('、')}`);
  if (scope.favoriteOnly) parts.push('收藏论文');
  if (scope.paperIds?.length) parts.push(`${scope.paperIds.length} 篇指定论文`);
  return parts.join(' + ') || '当前选中范围';
}

/**
 * 纯函数：从图谱全量库筛出目标论文对应的子图，并计算跨论文概念对比。
 * 规则：直接关联到范围内资料的概念 + 与它们相邻的 1 跳 stub 前置概念；边取两端都在保留集内的边。
 */
export function computeScopeSubset(lib, scopedPaperIds, { titleOf = {} } = {}) {
  const paperSet = new Set(scopedPaperIds || []);
  const sources = (lib.sources || []).filter((s) => s.meta?.paperId && paperSet.has(String(s.meta.paperId)));
  const sourceIds = new Set(sources.map((s) => s.id));
  const conceptById = new Map((lib.concepts || []).map((c) => [c.id, c]));

  const directSet = new Set();
  for (const c of lib.concepts || []) {
    if ((c.sourceIds || []).some((sid) => sourceIds.has(sid))) directSet.add(c.id);
  }
  const keepIds = new Set(directSet);
  for (const e of lib.edges || []) {
    if (directSet.has(e.from) && !keepIds.has(e.to) && conceptById.get(e.to)?.stub) keepIds.add(e.to);
    if (directSet.has(e.to) && !keepIds.has(e.from) && conceptById.get(e.from)?.stub) keepIds.add(e.from);
  }

  const concepts = (lib.concepts || []).filter((c) => keepIds.has(c.id));
  const edges = (lib.edges || []).filter((e) => keepIds.has(e.from) && keepIds.has(e.to));
  const nonStubByPaper = new Map();
  for (const pid of paperSet) nonStubByPaper.set(pid, new Set());
  const paperIdsBySource = new Map();
  for (const s of sources) {
    const pid = String(s.meta.paperId);
    if (!paperIdsBySource.has(s.id)) paperIdsBySource.set(s.id, new Set());
    paperIdsBySource.get(s.id).add(pid);
  }
  for (const c of concepts) {
    if (c.stub) continue;
    for (const sid of c.sourceIds || []) {
      for (const pid of paperIdsBySource.get(sid) || []) nonStubByPaper.get(pid)?.add(c.id);
    }
  }

  const sharedConcepts = [];
  for (const c of concepts) {
    if (c.stub) continue;
    const pids = [...paperSet].filter((pid) => nonStubByPaper.get(pid)?.has(c.id));
    if (pids.length >= 2) {
      sharedConcepts.push({
        id: c.id,
        name: c.name,
        kind: c.kind || 'concept',
        paperCount: pids.length,
        paperIds: pids,
        summary: String(c.summary || '').slice(0, 160),
      });
    }
  }
  sharedConcepts.sort((a, b) => b.paperCount - a.paperCount || a.name.localeCompare(b.name, 'zh-CN'));

  const perPaper = [...paperSet].map((pid) => {
    const own = nonStubByPaper.get(pid) || new Set();
    const allNamed = concepts.filter((c) => !c.stub && own.has(c.id)).map((c) => c.name);
    const uniqueNames = concepts.filter((c) => !c.stub && own.has(c.id) && sharedConcepts.every((s) => s.id !== c.id)).map((c) => c.name);
    return {
      paperId: pid,
      title: titleOf[pid] || `论文 ${pid}`,
      hasKgSource: sources.some((s) => String(s.meta.paperId) === pid),
      conceptCount: own.size,
      topConcepts: allNamed.slice(0, 12),
      uniqueCount: uniqueNames.length,
      uniqueTop: uniqueNames.slice(0, 10),
    };
  });

  // 论文对相似度：只在至少有 1 个共享概念的论文对中算 Top，避免 O(n^2) 全量堆满结果
  const pairCandidates = [];
  const pids = [...paperSet];
  for (let i = 0; i < pids.length; i += 1) {
    for (let j = i + 1; j < pids.length; j += 1) {
      const a = nonStubByPaper.get(pids[i]) || new Set();
      const b = nonStubByPaper.get(pids[j]) || new Set();
      if (!a.size && !b.size) continue;
      let inter = 0;
      for (const id of a) if (b.has(id)) inter += 1;
      const union = a.size + b.size - inter;
      if (!inter) continue;
      const names = concepts.filter((c) => a.has(c.id) && b.has(c.id)).map((c) => c.name).slice(0, 8);
      pairCandidates.push({
        aId: pids[i],
        bId: pids[j],
        aTitle: titleOf[pids[i]] || pids[i],
        bTitle: titleOf[pids[j]] || pids[j],
        shared: inter,
        onlyA: a.size - inter,
        onlyB: b.size - inter,
        union,
        jaccard: union ? Math.round((inter / union) * 100) / 100 : 0,
        sharedTop: names,
      });
    }
  }
  pairCandidates.sort((a, b) => b.shared - a.shared || b.jaccard - a.jaccard);

  const dagLayout = {};
  for (const [cid, pos] of Object.entries(lib.layout?.dag || {})) {
    if (keepIds.has(cid)) dagLayout[cid] = pos;
  }
  const mindLayout = {};
  for (const [cid, pos] of Object.entries(lib.layout?.mind || {})) {
    if (keepIds.has(cid)) mindLayout[cid] = pos;
  }

  return {
    library: {
      version: lib.version || 1,
      updatedAt: lib.updatedAt,
      sources,
      concepts,
      edges,
      layout: { dag: dagLayout, mind: mindLayout },
      view: { mode: 'dag', selectedId: '', rootId: '' },
    },
    comparison: {
      sharedConcepts: sharedConcepts.slice(0, 100),
      sharedTotal: sharedConcepts.length,
      pairSimilarity: pairCandidates.slice(0, 30),
      perPaper: perPaper.sort((a, b) => b.conceptCount - a.conceptCount),
    },
  };
}

function normalizeScopeInput(body = {}) {
  return {
    folderId: body.folderId !== undefined && body.folderId !== '' ? body.folderId : null,
    includeSubfolders: body.includeSubfolders !== false,
    tagIds: Array.isArray(body.tagIds) ? body.tagIds : [],
    tagMatch: body.tagMatch === 'all' ? 'all' : 'any',
    paperIds: Array.isArray(body.paperIds) ? body.paperIds : [],
    favoriteOnly: Boolean(body.favoriteOnly),
    graphId: String(body.graphId || ''),
  };
}

export function buildScopeGraph(body = {}) {
  const scope = normalizeScopeInput(body);
  if (scope.graphId) {
    if (!graphExists(scope.graphId)) throw new HttpError(404, '指定的知识图谱不存在');
    activateGraph(scope.graphId);
  }
  const ids = resolveScopePaperIds(scope);
  const titleOf = {};
  if (ids.length) {
    const db = getDb();
    const rows = db
      .prepare(`SELECT id, title, custom_title FROM papers WHERE id IN (${ids.slice(0, 1000).map(() => '?').join(',')})`)
      .all(...ids.slice(0, 1000));
    for (const r of rows) titleOf[r.id] = String(r.custom_title || r.title || r.id);
  }
  const label = describeScope(scope);
  const lib = loadLibrary();
  const { library, comparison } = computeScopeSubset(lib, ids, { titleOf });
  const missingPaperIds = comparison.perPaper.filter((p) => !p.hasKgSource).map((p) => p.paperId);
  const activeGraphId = getActiveGraphId();
  return {
    ok: true,
    scope: { ...scope, label, activeGraphId },
    label,
    coverage: {
      totalPapers: ids.length,
      withKgSources: ids.length - missingPaperIds.length,
      withoutKgSources: missingPaperIds.length,
      missingPaperIds: missingPaperIds.slice(0, 500),
    },
    counts: {
      sources: library.sources.length,
      concepts: library.concepts.length,
      edges: library.edges.length,
      shared: comparison.sharedTotal,
    },
    library: publicLibrary(library),
    comparison,
    graphs: listGraphs(),
  };
}

/** 把当前预览的范围子图另存为一个独立专题图谱（复制概念/关系/布局与资料全文，原图谱不变） */
export function materializeScopeGraph(body = {}) {
  const scope = normalizeScopeInput(body);
  const scopeInfo = buildScopeGraph({ ...scope, graphId: body.graphId || getActiveGraphId() });
  const keepPaperIds = resolveScopePaperIds(scopeInfo.scope);
  if (!keepPaperIds.length) throw new HttpError(400, '所选范围内还没有论文，无法生成专题图谱');

  // 用带资料全文的 exportLibraryJson 计算同一子集，保证另存后的专题图谱能查看/重抽原文
  const fullLib = exportLibraryJson();
  const titleOf = {};
  for (const p of scopeInfo.comparison.perPaper) titleOf[p.paperId] = p.title;
  const subset = computeScopeSubset(fullLib, keepPaperIds, { titleOf }).library;

  const baseLabel = scopeInfo.label.replace(/[\\/]/g, '-').slice(0, 32) || '论文专题';
  const name = String(body.name || `${baseLabel} · 专题图谱`).trim().slice(0, 60);
  const created = createGraph({
    name: name || '专题子图',
    description: `从「${scopeInfo.label}」范围复制生成的专题子图（原图谱未改动）`,
  });
  // createGraph 已切换到新图谱
  const imported = importLibrary(subset);
  return {
    ok: true,
    graphId: created.id,
    graph: getCurrentGraph(),
    library: publicLibrary(),
    imported,
    scopeLabel: scopeInfo.label,
    comparison: scopeInfo.comparison,
    coverage: scopeInfo.coverage,
    graphs: listGraphs(),
  };
}
