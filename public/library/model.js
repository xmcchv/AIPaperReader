/**
 * 论文库 / 书架纯函数模型：不依赖 DOM，浏览器与 Node 单元测试共用。
 * 约定：folderId 为 null 表示顶层书架；文件夹摘要含 parentId / sortOrder / name。
 */

export function normalizeFolderId(id) {
  if (id === null || id === undefined || id === '' || id === 'root') return null;
  return String(id);
}

export function folderIndex(folders = []) {
  const byId = new Map();
  const children = new Map();
  for (const f of folders) {
    if (!f?.id) continue;
    byId.set(f.id, f);
    const key = normalizeFolderId(f.parentId) || '';
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(f);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
  }
  return { byId, children };
}

export function childrenFolders(folders, parentId = null) {
  const pid = normalizeFolderId(parentId);
  return (folders || [])
    .filter((f) => normalizeFolderId(f.parentId) === pid)
    .sort((a, b) => (Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
}

export function folderPathSegments(folders, folderId) {
  const { byId } = folderIndex(folders);
  const segs = [];
  let cur = normalizeFolderId(folderId) ? byId.get(normalizeFolderId(folderId)) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    segs.unshift({ id: cur.id, name: cur.name });
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return segs;
}

export function folderBreadcrumbs(folders, folderId) {
  return [{ id: null, name: '书架' }, ...folderPathSegments(folders, folderId)];
}

export function folderPathLabel(folders, folderId) {
  const segs = folderPathSegments(folders, folderId);
  return segs.length ? segs.map((s) => s.name).join(' / ') : '顶层书架';
}

export function directPapers(papers, folderId = null) {
  const fid = normalizeFolderId(folderId);
  return (papers || []).filter((p) => !p.deletedAt && normalizeFolderId(p.folderId) === fid);
}

export function sortPapers(list, sortBy = 'manual') {
  const arr = [...(list || [])];
  const sorters = {
    manual: (a, b) => (Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    updatedAt: (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    lastOpenedAt: (a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || '')),
    title: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN', { numeric: true }),
    createdAt: (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
    pages: (a, b) => (Number(b.pages || 0) - Number(a.pages || 0)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
  };
  const cmp = sorters[sortBy] || sorters.manual;
  arr.sort((a, b) => cmp(a, b) || String(a.id).localeCompare(String(b.id)));
  return arr;
}

export function filterPapers(papers, { q = '', scope = 'folder', folderId = null, status = '', folders = [] } = {}) {
  const query = String(q || '').trim().toLowerCase();
  const globalScope = scope === 'all' || Boolean(query);
  let list = globalScope ? (papers || []).filter((p) => !p.deletedAt) : directPapers(papers, folderId);
  if (status === 'favorite') list = list.filter((p) => p.favorite);
  else if (status === 'noPdf') list = list.filter((p) => !p.hasPdf);
  else if (status === 'reading') list = list.filter((p) => p.hasReading);
  else if (status === 'translated') list = list.filter((p) => Number(p.trCount || 0) > 0);
  if (query) {
    list = list.filter((p) => {
      const hay = [p.title, p.customTitle, p.rawTitle, p.source, p.pdfName].join('\n').toLowerCase();
      if (hay.includes(query)) return true;
      return folderPathLabel(folders, p.folderId).toLowerCase().includes(query);
    });
  }
  return list;
}

export function searchFolders(folders, q) {
  const query = String(q || '').trim().toLowerCase();
  if (!query) return [];
  return (folders || []).filter((f) => String(f.name || '').toLowerCase().includes(query));
}

export function translationPercent(p) {
  const blocks = Number(p?.blockCount ?? p?.blocksCount ?? 0);
  const tr = Number(p?.trCount || 0);
  if (!tr) return 0;
  if (blocks <= 0) return 100;
  return Math.min(100, Math.max(1, Math.round((tr * 100) / blocks)));
}

export function relativeTime(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, nowMs - t);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return '昨天';
  if (day < 7) return `${day} 天前`;
  const d = new Date(t);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

export function isFolderDescendant(folders, ancestorId, nodeId) {
  const anc = normalizeFolderId(ancestorId);
  let cur = normalizeFolderId(nodeId);
  const { byId } = folderIndex(folders);
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (cur === anc) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parentId || null;
  }
  return false;
}

export function subtreeMaxExtraDepth(folders, folderId) {
  const kids = childrenFolders(folders, folderId);
  let maxExtra = 0;
  for (const k of kids) maxExtra = Math.max(maxExtra, 1 + subtreeMaxExtraDepth(folders, k.id));
  return maxExtra;
}

export function canMoveFolderTo(folders, folderId, targetParentId, maxDepth = 10) {
  const fid = String(folderId || '');
  const target = normalizeFolderId(targetParentId);
  if (!fid) return { ok: false, reason: '缺少文件夹' };
  if (target === fid) return { ok: false, reason: '不能移动到文件夹自身' };
  if (target && isFolderDescendant(folders, fid, target)) {
    return { ok: false, reason: '不能移动到它自己的子文件夹里' };
  }
  const parentDepth = target ? folderPathSegments(folders, target).length : 0;
  const needed = parentDepth + 1 + subtreeMaxExtraDepth(folders, fid);
  if (needed > maxDepth) return { ok: false, reason: `移动后将超过 ${maxDepth} 层嵌套上限` };
  return { ok: true, reason: '' };
}

export function pruneExpandedIds(expandedIds, folders) {
  const valid = new Set((folders || []).map((f) => f.id));
  return [...(expandedIds instanceof Set ? expandedIds : new Set(expandedIds || []))].filter((id) => valid.has(id));
}

/** 只有当前目录手动浏览（非搜索/筛选/跨目录）时，拖卡片才表示插位调序 */
export function canInsertReorder({ sortBy = 'manual', scope = 'folder', query = '', statusFilter = '', activeTagId = null } = {}) {
  return sortBy === 'manual' && scope === 'folder' && !String(query || '').trim() && !statusFilter && !activeTagId;
}

/**
 * 纯函数：把 draggedIds 插到 targetId 的 before/after 位置。
 * 允许 draggedIds 中包含原本不在 base 里的 id（跨目录拖入插位）；目标本身在被拖集合内时返回原顺序。
 */
export function computeManualReorder(currentIds, draggedIds, targetId, position = 'before') {
  const base0 = [...new Set((currentIds || []).map(String).filter(Boolean))];
  const dragged = [...new Set((draggedIds || []).map(String).filter(Boolean))];
  const target = String(targetId || '');
  if (!dragged.length || !target || dragged.includes(target) || !base0.includes(target)) return base0;
  const base = base0.filter((id) => !dragged.includes(id));
  const idx = base.indexOf(target);
  if (idx < 0) return base0;
  const at = position === 'after' ? idx + 1 : idx;
  return [...base.slice(0, at), ...dragged, ...base.slice(at)];
}

/** 根据鼠标在目标上的相对位置（0~1）与视图模式判断插到前还是后 */
export function insertPositionForRatio(ratio, viewMode = 'grid') {
  const r = Number(ratio);
  if (!Number.isFinite(r)) return 'before';
  return r < 0.5 ? 'before' : 'after';
}
