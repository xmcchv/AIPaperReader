/**
 * 书架主视图：小说书架式浏览 + 文件夹归类 + 网格/文件列表 + 统一导入与位置选择。
 */
import { libraryState, subscribe, refresh, reorderItems } from '../library/store.js';
import {
  childrenFolders,
  directPapers,
  folderBreadcrumbs,
  folderPathLabel,
  folderPathSegments,
  canMoveFolderTo,
  relativeTime,
  sortPapers,
  translationPercent,
  canInsertReorder,
  computeManualReorder,
  insertPositionForRatio,
} from '../library/model.js';
import { esc, ICONS, libToast, openMenuFromButton, showMenu } from '../library/ui.js';
import { pickFolder } from '../library/dialogs.js';
import { confirmAction } from '../library/dialogs.js';
import { openTrashDialog } from '../library/dialogs.js';
import {
  confirmDeleteFolder,
  folderMenuItems,
  movePapersImmediate,
  paperMenuItems,
  promptCreateFolder,
  promptMoveFolder,
  promptMovePapers,
  promptRenameFolder,
  toggleFavoriteMeta,
  trashPapersWithUndo,
  promptPaperTags,
} from '../library/actions.js';
import { getImportPlacement, getShelfOpenTarget, importManyPdfs } from '../library/import.js';
import { openPaperIn } from '../library/open-coordinator.js';
import { bindCoverElement, setCoverAutoGenerate } from './cover.js';
import { moveFolder, movePapers as storeMovePapers, createFolder, updateMeta } from '../library/store.js';
import { registerTopbarActions } from '../topbar.js';
import { registerSettingsTab, openUnifiedSettings } from '../appearance.js';

const VIEW_MODE_KEY = 'paperlens.shelf.viewMode';
const SORT_KEY = 'paperlens.shelf.sortBy';
const AUTO_COVER_KEY = 'paperlens.shelf.autoCover';

let currentFolderId = null; // null = 顶层书架
let viewMode = 'grid';
let sortBy = 'manual';
let query = '';
let scope = 'folder'; // 'folder' | 'all'
let statusFilter = '';
let activeTagId = null;
let selectedIds = new Set();
let draggingPaperIds = [];
let importRunning = false;
let inited = false;

const $ = (s, r = document) => r.querySelector(s);

function readPrefs() {
  try {
    viewMode = localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid';
    const s = localStorage.getItem(SORT_KEY);
    sortBy = ['manual', 'lastOpenedAt', 'updatedAt', 'title', 'createdAt', 'pages'].includes(s) ? s : 'manual';
    const ac = localStorage.getItem(AUTO_COVER_KEY);
    setCoverAutoGenerate(ac !== '0');
  } catch { /* ignore */ }
}

function writePref(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* ignore */ }
}

export function openFolder(folderId, { switchView = true } = {}) {
  currentFolderId = folderId || null;
  activeTagId = null;
  scope = 'folder';
  query = '';
  selectedIds.clear();
  const searchEl = $('#shelf-search');
  if (searchEl) searchEl.value = '';
  const scopeEl = $('#shelf-scope');
  if (scopeEl) scopeEl.value = 'folder';
  const tagEl = $('#shelf-tag-filter');
  if (tagEl) tagEl.value = '';
  renderShelf();
  if (switchView && document.body.dataset.view !== 'shelf') {
    window.paperlens?.setView?.('shelf');
  }
  requestAnimationFrame(() => {
    const sc = $('#shelf-scroll');
    if (sc) sc.scrollTop = 0;
  });
}

function paperMatches(p, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const tagNames = (p.tagIds || []).map((id) => libraryState.tags.find((t) => t.id === id)?.name || '');
  return [p.title, p.customTitle, p.rawTitle, p.source, p.pdfName, ...tagNames].join('\n').toLowerCase().includes(needle);
}

function tagObjectsFor(p) {
  const map = new Map((libraryState.tags || []).map((t) => [t.id, t]));
  return (p.tagIds || []).map((id) => map.get(id)).filter(Boolean);
}

function tagChipsHtml(p) {
  const tags = tagObjectsFor(p);
  if (!tags.length) return '';
  const shown = tags.slice(0, 3);
  const more = tags.length > shown.length ? `<span class="shelf-tag-more">+${tags.length - shown.length}</span>` : '';
  return `<div class="shelf-card-tags">${shown.map((t) =>
    `<button type="button" class="shelf-tag-chip" data-filter-tag="${esc(t.id)}" title="按专题「${esc(t.name)}」筛选">${t.color ? `<i style="background:${esc(t.color)}"></i>` : ''}${esc(t.name)}</button>`,
  ).join('')}${more}</div>`;
}

export function openTagFilter(tagId, { switchView = true } = {}) {
  activeTagId = tagId || null;
  if (activeTagId) scope = 'all';
  selectedIds.clear();
  renderShelf();
  if (switchView && document.body.dataset.view !== 'shelf') window.paperlens?.setView?.('shelf');
}

function matchesStatus(p) {
  if (statusFilter === 'favorite') return Boolean(p.favorite);
  if (statusFilter === 'noPdf') return !p.hasPdf;
  if (statusFilter === 'reading') return Boolean(p.hasReading);
  if (statusFilter === 'translated') return Number(p.trCount || 0) > 0;
  return true;
}

function coverTone(id) {
  let h = 0;
  for (let i = 0; i < String(id).length; i++) h = (h * 31 + String(id).charCodeAt(i)) | 0;
  return Math.abs(h) % 6;
}

const liveTr = new Map();
let liveTrClearTimer = 0;

function liveTrFor(p) {
  const entry = liveTr.get(p.id);
  if (entry && entry.active > 0) return entry;
  return null;
}

function liveTrSuffix() {
  for (const entry of liveTr.values()) {
    if (entry.active > 0) {
      const pct = entry.total ? Math.round((Math.min(entry.done, entry.total) / entry.total) * 100) : 0;
      return ` · 翻译中 ${pct}%`;
    }
  }
  return '';
}

function applyLiveTrDetail(detail) {
  if (!detail || !detail.docId) return;
  if (detail.active > 0) {
    liveTr.set(detail.docId, { active: detail.active, done: detail.done || 0, total: detail.total || 0 });
  } else {
    liveTr.delete(detail.docId);
    clearTimeout(liveTrClearTimer);
    liveTrClearTimer = setTimeout(() => { refresh({ force: true }).catch(() => {}); }, 1500);
  }
  const selector = `[data-card-paper="${CSS.escape(String(detail.docId))}"] .lib-cover-bottom`;
  document.querySelectorAll(selector).forEach((box) => {
    const p = libraryState.papers.find((it) => it.id === detail.docId);
    if (p) box.innerHTML = progressBadge(p);
  });
  const summary = $('#shelf-top-summary');
  if (summary) summary.textContent = `${libraryState.total} 篇论文 · ${libraryState.folders.length} 个文件夹${liveTrSuffix()}`;
}

function progressBadge(p) {
  const live = liveTrFor(p);
  if (live) {
    const pct = live.total ? Math.round((Math.min(live.done, live.total) / live.total) * 100) : 0;
    return `<span class="lib-status-badge is-live" title="正在翻译 ${live.done}/${live.total}">翻译中 ${pct}%</span>`;
  }
  if (!p.hasPdf) return '<span class="lib-status-badge is-text">仅正文</span>';
  const pct = translationPercent(p);
  if (pct >= 100) return '<span class="lib-status-badge is-done">已翻译</span>';
  if (pct > 0) return `<span class="lib-status-badge">约译 ${pct}%</span>`;
  return p.hasReading ? '<span class="lib-status-badge is-done">已精读</span>' : '<span class="lib-status-badge is-muted">未翻译</span>';
}

function paperCardHtml(p, { showPath = false, compact = false } = {}) {
  const isSel = selectedIds.has(p.id);
  const metaParts = [];
  if (p.pages) metaParts.push(`${p.pages} 页`);
  else if (!p.hasPdf) metaParts.push('纯文本');
  metaParts.push(p.hasReading ? '已精读' : '未精读');
  const timeLabel = relativeTime(p.lastOpenedAt) || relativeTime(p.updatedAt);
  const firstChar = (p.title || 'P').trim().slice(0, 1).toUpperCase();

  return `<article class="shelf-card${isSel ? ' is-selected' : ''}${compact ? ' is-compact' : ''}" data-card-paper="${esc(p.id)}" tabindex="0" draggable="true">
    <div class="lib-cover cover-tone-${coverTone(p.id)}" data-cover data-open-paper="${esc(p.id)}">
      <div class="lib-cover-fallback">
        <span class="lib-cover-kicker">${p.hasPdf ? 'PAPERLENS · PDF' : 'PAPERLENS · TEXT'}</span>
        <strong class="lib-cover-monogram">${esc(firstChar)}</strong>
        <span class="lib-cover-short">${esc(p.title.slice(0, 30))}</span>
      </div>
      <div class="lib-cover-top-left">
        <label class="shelf-check-wrap" title="选择论文（按住 Ctrl/Cmd 可多选）">
          <input type="checkbox" class="shelf-card-check" data-check-paper="${esc(p.id)}" ${isSel ? 'checked' : ''} aria-label="选择 ${esc(p.title)}" />
        </label>
      </div>
      <div class="lib-cover-top-right">
        <button type="button" class="lib-cover-icon-btn${p.favorite ? ' is-fav' : ''}" data-star-paper="${esc(p.id)}" title="${p.favorite ? '取消收藏' : '收藏'}" aria-label="${p.favorite ? '取消收藏' : '收藏'}" aria-pressed="${p.favorite ? 'true' : 'false'}">${p.favorite ? '★' : '☆'}</button>
        <button type="button" class="lib-cover-icon-btn" data-more-paper="${esc(p.id)}" title="更多操作" aria-label="论文更多操作">⋯</button>
      </div>
      <div class="lib-cover-bottom">${progressBadge(p)}</div>
    </div>
    <div class="shelf-card-info">
      <h3 class="shelf-card-title" data-open-paper="${esc(p.id)}" title="${esc(p.title)}">${esc(p.title)}</h3>
      ${showPath ? `<button type="button" class="shelf-card-path" data-goto-folder="${esc(p.folderId || '')}" title="打开所在文件夹">${esc(folderPathLabel(libraryState.folders, p.folderId))}</button>` : ''}
      <p class="shelf-card-meta">${esc(metaParts.join(' · '))}${timeLabel ? ` · ${esc(timeLabel)}` : ''}</p>
      ${tagChipsHtml(p)}
      <div class="shelf-card-actions">
        <button type="button" class="btn tiny ghost" data-paper-action="${p.hasPdf ? 'translate' : 'supplement'}" data-paper-id="${esc(p.id)}">${p.hasPdf ? '翻译' : '补传 PDF'}</button>
        <button type="button" class="btn tiny ghost" data-paper-action="paper" data-paper-id="${esc(p.id)}">精读</button>
      </div>
    </div>
  </article>`;
}

function manualReorderContext() {
  return { sortBy, scope, query, statusFilter, activeTagId };
}

function visibleManualIds() {
  return sortPapers(directPapers(libraryState.papers, currentFolderId), 'manual').map((p) => p.id);
}

function sameIdList(a, b) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function dropPositionOn(el, ev) {
  const rect = el.getBoundingClientRect();
  const ratio = viewMode === 'list'
    ? (ev.clientY - rect.top) / Math.max(1, rect.height)
    : (ev.clientX - rect.left) / Math.max(1, rect.width);
  return insertPositionForRatio(ratio, viewMode);
}

async function applyManualInsert(draggedIds, targetPaperId, position) {
  const prevIds = visibleManualIds();
  const nextIds = computeManualReorder(prevIds, draggedIds, targetPaperId, position);
  const prevFolderOf = new Map(
    draggedIds.map((id) => [id, libraryState.papers.find((p) => p.id === id)?.folderId || null]),
  );
  const moveIds = draggedIds.filter((id) => (prevFolderOf.get(id) || null) !== (currentFolderId || null));
  if (!moveIds.length && sameIdList(prevIds, nextIds)) return false;
  try {
    await reorderItems(currentFolderId, nextIds, moveIds);
    libToast(moveIds.length ? '已移动到该位置并插入排序' : '已调整论文顺序', 'ok', {
      label: '撤销',
      onClick: async () => {
        if (moveIds.length) {
          const groups = new Map();
          for (const id of moveIds) {
            const oldFid = prevFolderOf.get(id) || null;
            if (!groups.has(oldFid)) groups.set(oldFid, []);
            groups.get(oldFid).push(id);
          }
          for (const [fid, ids] of groups) await storeMovePapers(ids, fid);
        }
        await reorderItems(currentFolderId, prevIds);
      },
    }, 5000);
    return true;
  } catch (err) {
    libToast(err.message || '调整顺序失败', 'err');
    return false;
  }
}

export async function stepManualOrder(paperId, delta) {
  if (!canInsertReorder(manualReorderContext())) {
    libToast('仅在「手动顺序」且浏览当前文件夹时可用');
    return false;
  }
  const ids = visibleManualIds();
  const i = ids.indexOf(paperId);
  const j = i + Number(delta || 0);
  if (i < 0 || j < 0 || j >= ids.length) return false;
  const next = ids.slice();
  [next[i], next[j]] = [next[j], next[i]];
  try {
    await reorderItems(currentFolderId, next);
    libToast(delta < 0 ? '已前移一位' : '已后移一位', 'ok', {
      label: '撤销',
      onClick: () => reorderItems(currentFolderId, ids),
    }, 4000);
    return true;
  } catch (err) {
    libToast(err.message || '调整顺序失败', 'err');
    return false;
  }
}

function paperMenuWithReorder(p) {
  const ids = visibleManualIds();
  const idx = ids.indexOf(p?.id);
  const allow = canInsertReorder(manualReorderContext()) && idx >= 0;
  return paperMenuItems(p, {
    manualReorder: allow
      ? { canUp: idx > 0, canDown: idx < ids.length - 1, onStep: (id, d) => stepManualOrder(id, d) }
      : null,
  });
}

function folderCardHtml(f) {
  const previewCount = Math.min(3, Number(f.paperCount || 0));
  const sub = [`${f.paperCount || 0} 篇论文`];
  if (f.childFolderCount) sub.push(`${f.childFolderCount} 个子文件夹`);
  return `<div class="shelf-folder-card" role="button" tabindex="0" data-folder-open="${esc(f.id)}" draggable="true" title="${esc(f.name)}（共 ${f.totalPaperCount || 0} 篇论文含子目录）">
    <div class="shelf-folder-art">
      <div class="shelf-folder-back"></div>
      ${previewCount ? '<div class="shelf-folder-sheet"></div>' : ''}
      <div class="shelf-folder-front">
        <span class="shelf-folder-svg">${ICONS.folderOpen}</span>
      </div>
    </div>
    <div class="shelf-folder-info">
      <strong class="shelf-folder-name">${esc(f.name)}</strong>
      <span class="shelf-folder-meta">${esc(sub.join(' · '))}</span>
    </div>
    <button type="button" class="lib-row-more shelf-folder-more" data-folder-more="${esc(f.id)}" title="文件夹菜单" aria-label="文件夹菜单 ${esc(f.name)}">⋯</button>
  </div>`;
}

function paperListHtml(list, { showPath = false } = {}) {
  const posCol = showPath ? '<div class="shelf-th">位置</div>' : '';
  const head = `<div class="shelf-row shelf-row-head">
      <div class="shelf-th" data-sort-head="title">名称</div>${posCol}
      <div class="shelf-th" data-sort-head="pages">页数</div>
      <div class="shelf-th">翻译进度</div><div class="shelf-th">精读</div>
      <div class="shelf-th" data-sort-head="lastOpenedAt">最近打开</div><div class="shelf-th">操作</div>
    </div>`;
  const rows = list
    .map((p) => {
      const pct = translationPercent(p);
      return `<div class="shelf-row${selectedIds.has(p.id) ? ' is-selected' : ''}" data-row-paper="${esc(p.id)}" data-paper-drag="${esc(p.id)}" draggable="true" tabindex="0">
        <div class="shelf-cell-title">
          <input type="checkbox" data-check-paper="${esc(p.id)}" ${selectedIds.has(p.id) ? 'checked' : ''} aria-label="选择 ${esc(p.title)}" onclick="event.stopPropagation()" />
          <button type="button" class="shelf-row-open" data-open-paper="${esc(p.id)}" title="${esc(p.title)}">
            <strong>${esc(p.title)}</strong><small>${esc(p.hasPdf ? `${p.pages ? `${p.pages} 页 · ` : ''}PDF 原文` : '纯文本论文')}</small>
          </button>
        </div>
        ${showPath ? `<div class="shelf-cell muted"><button type="button" class="shelf-link-inline" data-goto-folder="${esc(p.folderId || '')}">${esc(folderPathLabel(libraryState.folders, p.folderId))}</button></div>` : ''}
        <div class="shelf-cell">${p.pages ? `${p.pages} 页` : '—'}</div>
        <div class="shelf-cell"><div class="shelf-prog-wrap"><div class="shelf-prog"><i style="width:${pct}%"></i></div><span>${p.hasPdf ? `${pct}%` : '无 PDF'}</span></div></div>
        <div class="shelf-cell">${p.hasReading ? '<span class="shelf-tag-ok">已精读</span>' : '<span class="muted">未精读</span>'}</div>
        <div class="shelf-cell muted">${esc(relativeTime(p.lastOpenedAt || p.updatedAt) || '—')}</div>
        <div class="shelf-cell-actions">
          <button type="button" class="btn tiny ghost" data-paper-action="${p.hasPdf ? 'translate' : 'supplement'}" data-paper-id="${esc(p.id)}">${p.hasPdf ? '翻译' : '补传PDF'}</button>
          <button type="button" class="btn tiny ghost" data-paper-action="paper" data-paper-id="${esc(p.id)}">精读</button>
          <button type="button" class="btn icon ghost" data-more-paper="${esc(p.id)}" aria-label="更多操作">⋯</button>
        </div>
      </div>`;
    })
    .join('');
  return `<div class="shelf-table${showPath ? ' has-path' : ''}" role="table">${head}${rows}</div>`;
}

function renderBreadcrumb() {
  const host = $('#shelf-breadcrumb');
  if (!host) return;
  const folders = libraryState.folders;
  let html = '';
  if (activeTagId) {
    const t = libraryState.tags.find((x) => x.id === activeTagId);
    html = `<button type="button" class="shelf-crumb" data-crumb="root">书架</button><span class="shelf-crumb-sep">/</span><span class="shelf-crumb-current">专题：${esc(t?.name || '标签')}</span><button type="button" class="shelf-link-btn" id="shelf-clear-tag">退出专题视图</button>`;
  } else if (query.trim()) {
    html = `<button type="button" class="shelf-crumb" data-crumb="root">书架</button><span class="shelf-crumb-sep">/</span><span class="shelf-crumb-current">搜索「${esc(query.trim())}」</span><button type="button" class="shelf-link-btn" id="shelf-clear-search">清除搜索</button>`;
  } else if (scope === 'all') {
    html = `<button type="button" class="shelf-crumb" data-crumb="root">书架</button><span class="shelf-crumb-sep">/</span><span class="shelf-crumb-current">全部论文</span>`;
  } else {
    const crumbs = folderBreadcrumbs(folders, currentFolderId);
    const parts = crumbs.map((c, idx) => {
      const isLast = idx === crumbs.length - 1;
      const fid = c.id || '';
      const label = idx === 0 ? '书架' : c.name;
      if (isLast) return `<span class="shelf-crumb-current" data-drop-crumb="${esc(fid)}" title="${esc(label)}">${esc(label)}</span>`;
      return `<button type="button" class="shelf-crumb" data-crumb="${esc(fid)}" data-drop-crumb="${esc(fid)}">${esc(label)}</button>`;
    });
    html = parts.join('<span class="shelf-crumb-sep">/</span>');
  }
  host.innerHTML = html;
}

function renderBatchBar() {
  const bar = $('#shelf-batch-bar');
  if (!bar) return;
  const count = selectedIds.size;
  bar.hidden = count === 0;
  if (count) $('#shelf-batch-count').textContent = `已选 ${count} 篇`;
}

export function renderShelf() {
  if (!document.getElementById('view-shelf')) return;
  renderBreadcrumb();

  const searchEl = $('#shelf-search');
  if (searchEl && searchEl.value !== query) searchEl.value = query;
  const scopeEl = $('#shelf-scope');
  if (scopeEl) scopeEl.value = scope;
  const sortEl = $('#shelf-sort');
  if (sortEl) {
    sortEl.value = sortBy;
    sortEl.title = sortBy === 'manual' && canInsertReorder(manualReorderContext())
      ? '手动顺序：可直接拖动卡片到另一张卡片前/后调整顺序（拖到文件夹卡片上仍表示归类）'
      : '手动顺序排序下支持拖拽插位调序';
  }
  const tagFilterEl = $('#shelf-tag-filter');
  if (tagFilterEl) {
    tagFilterEl.innerHTML = `<option value="">全部专题/标签${libraryState.tags.length ? ` (${libraryState.tags.length})` : ''}</option>` +
      (libraryState.tags || []).map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${t.paperCount || 0})</option>`).join('');
    tagFilterEl.value = activeTagId || '';
  }
  document.querySelectorAll('[data-shelf-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.shelfView === viewMode);
  });

  const folders = childrenFolders(libraryState.folders, currentFolderId);
  const isFolderMode = scope === 'folder' && !query.trim() && !statusFilter && !activeTagId;
  const isSearching = Boolean(query.trim());

  // 顶部统计摘要
  const summary = $('#shelf-top-summary');
  if (summary) {
    summary.textContent = `${libraryState.total} 篇论文 · ${libraryState.folders.length} 个文件夹${liveTrSuffix()}`;
  }
  const currentMenu = $('#shelf-import-current');
  if (currentMenu) currentMenu.hidden = !currentFolderId;

  // 最近阅读（仅顶层根目录普通浏览时展示）
  const recentSec = $('#shelf-recent-section');
  const recentList = libraryState.papers
    .filter((p) => !p.deletedAt && p.lastOpenedAt)
    .sort((a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || '')))
    .slice(0, 10);
  const showRecent = currentFolderId === null && isFolderMode && recentList.length > 0;
  if (recentSec) recentSec.hidden = !showRecent;
  if (showRecent) {
    $('#shelf-recent-row').innerHTML = recentList.map((p) => paperCardHtml(p, { compact: true })).join('');
  }

  // 文件夹区
  const folderSec = $('#shelf-folders-section');
  const showFolders = !activeTagId && ((scope === 'folder' && !isSearching) || (isSearching && scope === 'folder'));
  const folderList = showFolders ? folders : [];
  if (folderSec) folderSec.hidden = !folderList.length;
  if (folderList.length) {
    $('#shelf-folders-title').textContent = `文件夹 (${folderList.length})`;
    $('#shelf-folders-grid').innerHTML = folderList.map(folderCardHtml).join('');
  }

  // 论文列表（专题标签视图跨文件夹汇总）
  const pool = activeTagId
    ? libraryState.papers.filter((p) => !p.deletedAt && (p.tagIds || []).includes(activeTagId))
    : scope === 'all' ? libraryState.papers.filter((p) => !p.deletedAt) : directPapers(libraryState.papers, currentFolderId);
  const filtered = sortPapers(pool.filter((p) => paperMatches(p, query) && matchesStatus(p)), sortBy);
  const papersTitle = $('#shelf-papers-title');
  if (papersTitle) {
    const activeTag = activeTagId ? libraryState.tags.find((t) => t.id === activeTagId) : null;
    papersTitle.textContent = activeTag
      ? `专题：${activeTag.name}`
      : scope === 'all'
      ? '全部论文'
      : isSearching ? '当前层搜索结果' : (currentFolderId ? folderPathLabel(libraryState.folders, currentFolderId).split(' / ').pop() + ' · 本层论文' : '本层论文');
  }
  const meta = $('#shelf-papers-meta');
  if (meta) meta.textContent = `共 ${filtered.length} 篇${selectedIds.size ? ` · 已选 ${selectedIds.size} 篇` : ''}`;

  const host = $('#shelf-papers-host');
  const empty = $('#shelf-empty');
  if (filtered.length) {
    empty.hidden = true;
    const showPath = scope === 'all' || isSearching;
    host.innerHTML = viewMode === 'list'
      ? paperListHtml(filtered, { showPath })
      : `<div class="shelf-grid">${filtered.map((p) => paperCardHtml(p, { showPath })).join('')}</div>`;
    host.querySelectorAll('[data-cover]').forEach((el, idx) => {
      const card = el.closest('[data-card-paper]');
      const pid = card?.dataset.cardPaper;
      const p = filtered.find((x) => x.id === pid) || recentList[idx];
      if (p) bindCoverElement(el, p);
    });
  } else {
    host.innerHTML = '';
    empty.hidden = false;
    if (!libraryState.loaded && !libraryState.error) {
      empty.innerHTML = '<p class="shelf-empty-text">正在读取书架…</p>';
    } else if (libraryState.error) {
      empty.innerHTML = `<p class="shelf-empty-title">读取书架失败</p><p class="shelf-empty-text">${esc(libraryState.error)}</p><div class="shelf-empty-actions"><button type="button" class="btn primary" data-empty-act="reload">重新加载</button></div>`;
    } else if (isSearching || statusFilter || activeTagId || scope === 'all') {
      const scopeLabel = activeTagId ? '当前专题标签（跨目录）' : scope === 'all' || !query ? '全部书架' : '当前文件夹';
      empty.innerHTML = `<p class="shelf-empty-title">没有找到匹配的论文</p>
        <p class="shelf-empty-text">当前搜索范围：${esc(scopeLabel)}${query ? ` · 关键词「${esc(query)}」` : ''}${statusFilter ? ' · 已启用状态筛选' : ''}</p>
        <div class="shelf-empty-actions">
          ${scope !== 'all' ? '<button type="button" class="btn primary" data-empty-act="search-all">改为搜索全部书架</button>' : ''}
          <button type="button" class="btn ghost" data-empty-act="reset-filter">清除筛选</button>
        </div>`;
    } else if (currentFolderId === null && libraryState.total === 0 && libraryState.folders.length === 0) {
      empty.innerHTML = `<div class="shelf-hero">
        <div class="shelf-hero-books" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
        <h3>把论文放上书架</h3>
        <p class="shelf-empty-text">像整理藏书一样按主题建文件夹，随时切换封面书架或文件列表。<br/>默认导入到顶层书架，也可以先建好文件夹再归类。</p>
        <div class="shelf-empty-actions">
          <button type="button" class="btn primary" data-empty-act="import">导入第一篇 PDF</button>
          <button type="button" class="btn" data-empty-act="new-folder">新建文件夹</button>
        </div>
      </div>`;
    } else {
      empty.innerHTML = `<p class="shelf-empty-title">${currentFolderId ? '这个文件夹还没有论文' : '顶层书架还没有论文'}</p>
        <p class="shelf-empty-text">可以直接拖入 PDF 文件或已有论文卡片到这里，也可以导入到当前文件夹。</p>
        <div class="shelf-empty-actions">
          <button type="button" class="btn primary" data-empty-act="import-current">导入到此文件夹</button>
          <button type="button" class="btn" data-empty-act="new-folder">新建子文件夹</button>
          ${currentFolderId ? '<button type="button" class="btn ghost" data-empty-act="go-root">回到顶层书架</button>' : ''}
        </div>`;
    }
  }

  if (recentSec && !recentSec.hidden) {
    recentSec.querySelectorAll('[data-cover]').forEach((el) => {
      const card = el.closest('[data-card-paper]');
      const p = recentList.find((x) => x.id === card?.dataset.cardPaper);
      if (p) bindCoverElement(el, p);
    });
  }

  renderBatchBar();
}

/* --------------------------------- 导入 --------------------------------- */

async function pickPdfFiles() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,application/pdf';
    input.multiple = true;
    let settled = false;
    const finish = (files) => {
      if (settled) return;
      settled = true;
      resolve(files);
      input.remove();
    };
    input.onchange = () => finish([...(input.files || [])]);
    window.addEventListener('focus', () => setTimeout(() => finish([]), 600), { once: true });
    input.click();
  });
}

async function runImportFlow(mode = '') {
  if (importRunning) {
    libToast('正在导入 PDF，请稍候…');
    return;
  }
  const files = await pickPdfFiles();
  if (!files.length) return;

  importRunning = true;
  try {
    let target = null;
    if (mode === 'root') target = null;
    else if (mode === 'current') target = currentFolderId || null;
    else if (mode === 'ask') {
      const names = files.slice(0, 2).map((f) => f.name).join('、') + (files.length > 2 ? ` 等 ${files.length} 个 PDF` : '');
      target = await pickFolder({
        title: '选择导入位置',
        message: `已选：${names}`,
        defaultFolderId: null,
        confirmLabel: '导入到此处',
      });
      if (target === undefined) return;
    } else {
      const placement = getImportPlacement();
      if (placement === 'ask') {
        target = await pickFolder({
          title: '选择导入位置',
          message: `已选 ${files.length} 个 PDF`,
          defaultFolderId: null,
          confirmLabel: '导入到此处',
        });
        if (target === undefined) return;
      } else if (placement === 'current') {
        target = currentFolderId || null;
      } else {
        target = null;
      }
    }

    const results = await importManyPdfs(files, { targetFolderId: target });
    const okItems = results.filter((r) => r.paperId);
    const destLabel = target ? folderPathLabel(libraryState.folders, target) : '顶层书架';
    if (!okItems.length) {
      libToast('没有新导入的论文（可能已取消）', '');
      return;
    }
    // 单篇导入完成即按默认方式打开；批量导入留在书架让用户看到成果
    if (okItems.length === 1 && files.length === 1) {
      libToast(`已放入「${destLabel}」`, 'ok');
      await openPaperIn(okItems[0].paperId, 'auto');
    } else {
      libToast(`已导入/复用 ${okItems.length} 篇论文到「${destLabel}」`, 'ok', null, 4500);
      renderShelf();
    }
  } catch (err) {
    libToast(err.message || '导入失败', 'err', null, 5000);
  } finally {
    importRunning = false;
  }
}

/* -------------------------------- 事件绑定 -------------------------------- */

function bindShelfEvents() {
  const root = document.getElementById('view-shelf');
  if (!root) return;

  root.addEventListener('click', async (ev) => {
    if (ev.target.closest('.shelf-check-wrap')) {
      ev.stopPropagation();
      return;
    }
    const crumb = ev.target.closest('[data-crumb]');
    if (crumb) {
      openFolder(crumb.dataset.crumb || null, { switchView: false });
      return;
    }
    if (ev.target.closest('#shelf-clear-search')) {
      query = '';
      $('#shelf-search').value = '';
      renderShelf();
      return;
    }
    if (ev.target.closest('#shelf-clear-tag')) {
      openTagFilter(null, { switchView: false });
      return;
    }
    const tagChip = ev.target.closest('[data-filter-tag]');
    if (tagChip) {
      ev.stopPropagation();
      openTagFilter(tagChip.dataset.filterTag, { switchView: false });
      return;
    }
    if (ev.target.closest('#shelf-recent-more')) {
      scope = 'all';
      sortBy = 'lastOpenedAt';
      renderShelf();
      return;
    }

    const folderMore = ev.target.closest('[data-folder-more]');
    if (folderMore) {
      ev.stopPropagation();
      const f = libraryState.folders.find((x) => x.id === folderMore.dataset.folderMore);
      openMenuFromButton(folderMore, folderMenuItems(f));
      return;
    }
    const folderCard = ev.target.closest('[data-folder-open]');
    if (folderCard) {
      openFolder(folderCard.dataset.folderOpen, { switchView: false });
      return;
    }

    const morePaper = ev.target.closest('[data-more-paper]');
    if (morePaper) {
      ev.stopPropagation();
      const p = libraryState.papers.find((x) => x.id === morePaper.dataset.morePaper);
      openMenuFromButton(morePaper, paperMenuWithReorder(p));
      return;
    }
    const star = ev.target.closest('[data-star-paper]');
    if (star) {
      ev.stopPropagation();
      const p = libraryState.papers.find((x) => x.id === star.dataset.starPaper);
      if (p) toggleFavoriteMeta(p.id, !p.favorite);
      return;
    }
    const act = ev.target.closest('[data-paper-action]');
    if (act) {
      ev.stopPropagation();
      const id = act.dataset.paperId;
      const mode = act.dataset.paperAction;
      openPaperIn(id, mode === 'paper' ? 'paper' : 'translate');
      return;
    }
    const gotoFolder = ev.target.closest('[data-goto-folder]');
    if (gotoFolder) {
      ev.stopPropagation();
      openFolder(gotoFolder.dataset.gotoFolder || null, { switchView: false });
      return;
    }
    const openTrigger = ev.target.closest('[data-open-paper]');
    if (openTrigger) {
      openPaperIn(openTrigger.dataset.openPaper, 'auto');
      return;
    }
    const sortHead = ev.target.closest('[data-sort-head]');
    if (sortHead) {
      sortBy = sortHead.dataset.sortHead;
      writePref(SORT_KEY, sortBy);
      renderShelf();
      return;
    }

    const viewBtn = ev.target.closest('[data-shelf-view]');
    if (viewBtn) {
      viewMode = viewBtn.dataset.shelfView === 'list' ? 'list' : 'grid';
      writePref(VIEW_MODE_KEY, viewMode);
      renderShelf();
      return;
    }

    const emptyBtn = ev.target.closest('[data-empty-act]');
    if (emptyBtn) {
      const kind = emptyBtn.dataset.emptyAct;
      if (kind === 'reload') refresh({ force: true }).catch(() => {});
      else if (kind === 'import') runImportFlow(getImportPlacement());
      else if (kind === 'import-current') runImportFlow('current');
      else if (kind === 'new-folder') promptCreateFolder(currentFolderId);
      else if (kind === 'go-root') openFolder(null, { switchView: false });
      else if (kind === 'search-all') { scope = 'all'; $('#shelf-scope').value = 'all'; renderShelf(); }
      else if (kind === 'reset-filter') { query = ''; statusFilter = ''; scope = 'folder'; renderShelf(); }
      return;
    }

    // Ctrl/Cmd 点击卡片切换多选
    const card = ev.target.closest('[data-card-paper], [data-row-paper]');
    if (card && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      const id = card.dataset.cardPaper || card.dataset.rowPaper;
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      renderShelf();
    }
  });

  root.addEventListener('change', (ev) => {
    const chk = ev.target.closest('[data-check-paper]');
    if (chk) {
      const id = chk.dataset.checkPaper;
      if (chk.checked) selectedIds.add(id);
      else selectedIds.delete(id);
      renderShelf();
      return;
    }
    if (ev.target.id === 'shelf-scope') { scope = ev.target.value === 'all' ? 'all' : 'folder'; renderShelf(); }
    if (ev.target.id === 'shelf-filter') { statusFilter = ev.target.value || ''; renderShelf(); }
    if (ev.target.id === 'shelf-tag-filter') { openTagFilter(ev.target.value || null, { switchView: false }); }
    if (ev.target.id === 'shelf-sort') { sortBy = ev.target.value || 'manual'; writePref(SORT_KEY, sortBy); renderShelf(); }
  });

  let searchTimer = 0;
  $('#shelf-search')?.addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    query = ev.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderShelf(), 120);
  });

  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (selectedIds.size) { selectedIds.clear(); renderShelf(); }
      return;
    }
    if (ev.key === 'Enter' && !ev.target.closest('button, input, select')) {
      const folderCard = ev.target.closest('[data-folder-open]');
      if (folderCard) openFolder(folderCard.dataset.folderOpen, { switchView: false });
      const card = ev.target.closest('[data-card-paper], [data-row-paper]');
      if (card) openPaperIn(card.dataset.cardPaper || card.dataset.rowPaper, 'auto');
    }
    if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10')) {
      const card = ev.target.closest('[data-card-paper], [data-row-paper]');
      if (card) {
        ev.preventDefault();
        const p = libraryState.papers.find((x) => x.id === (card.dataset.cardPaper || card.dataset.rowPaper));
        showMenu(ev.clientX || 100, ev.clientY || 100, paperMenuWithReorder(p));
      }
    }
  });

  root.addEventListener('contextmenu', (ev) => {
    const folderCard = ev.target.closest('[data-folder-open]');
    if (folderCard) {
      ev.preventDefault();
      const f = libraryState.folders.find((x) => x.id === folderCard.dataset.folderOpen);
      if (f) showMenu(ev.clientX, ev.clientY, folderMenuItems(f));
      return;
    }
    const card = ev.target.closest('[data-card-paper], [data-row-paper]');
    if (card) {
      ev.preventDefault();
      const p = libraryState.papers.find((x) => x.id === (card.dataset.cardPaper || card.dataset.rowPaper));
      if (p) showMenu(ev.clientX, ev.clientY, paperMenuWithReorder(p));
    }
  });

  // 拖拽：内部归类（论文/文件夹）与外部 PDF 文件直接导入目标文件夹
  root.addEventListener('dragstart', (ev) => {
    if (ev.target.closest('[data-more-paper], [data-folder-more], button, input')) {
      ev.preventDefault();
      return;
    }
    const card = ev.target.closest('[data-card-paper], [data-paper-drag]');
    const folderCard = ev.target.closest('[data-folder-open]');
    if (card) {
      const id = card.dataset.cardPaper || card.dataset.paperDrag;
      const ids = selectedIds.has(id) && selectedIds.size > 1 ? [...selectedIds] : [id];
      draggingPaperIds = ids;
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('application/x-paperlens-papers', JSON.stringify(ids));
      ev.dataTransfer.setData('text/plain', ids.join(','));
    } else if (folderCard) {
      draggingPaperIds = [];
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('application/x-paperlens-folder', folderCard.dataset.folderOpen);
    }
  });
  root.addEventListener('dragend', () => {
    draggingPaperIds = [];
    clearDropClasses();
  });

  const clearDropClasses = () => {
    root.querySelectorAll('.lib-drop-over, .lib-drop-file, .lib-insert-before, .lib-insert-after').forEach((el) =>
      el.classList.remove('lib-drop-over', 'lib-drop-file', 'lib-insert-before', 'lib-insert-after'));
  };

  root.addEventListener('dragover', (ev) => {
    const types = [...(ev.dataTransfer?.types || [])];
    const hasFiles = types.includes('Files');
    const hasPapers = types.includes('application/x-paperlens-papers');
    const internal = hasPapers || types.includes('application/x-paperlens-folder');
    if (!hasFiles && !internal) return;

    // 手动排序模式下，内部论文拖到另一张论文卡片上：显示插位指示条（优先于归类）
    const paperTarget = hasPapers && !hasFiles ? ev.target.closest('[data-card-paper], [data-paper-drag]') : null;
    if (paperTarget && canInsertReorder(manualReorderContext())) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      root.querySelectorAll('.lib-drop-over, .lib-drop-file, .lib-insert-before, .lib-insert-after').forEach((el) => {
        if (el !== paperTarget) el.classList.remove('lib-drop-over', 'lib-drop-file', 'lib-insert-before', 'lib-insert-after');
      });
      const pos = dropPositionOn(paperTarget, ev);
      paperTarget.classList.toggle('lib-insert-before', pos === 'before');
      paperTarget.classList.toggle('lib-insert-after', pos === 'after');
      return;
    }

    const target = ev.target.closest('[data-folder-open], [data-drop-crumb], #shelf-body');
    if (!target) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = hasFiles ? 'copy' : 'move';
    root.querySelectorAll('.lib-drop-over, .lib-drop-file, .lib-insert-before, .lib-insert-after').forEach((el) => {
      if (el !== target && !el.contains(target) && !target.contains(el)) el.classList.remove('lib-drop-over', 'lib-drop-file', 'lib-insert-before', 'lib-insert-after');
    });
    target.classList.add(hasFiles ? 'lib-drop-file' : 'lib-drop-over');
  });

  root.addEventListener('dragleave', (ev) => {
    if (root.contains(ev.relatedTarget)) return;
    clearDropClasses();
  });

  root.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    clearDropClasses();
    const paperTarget = ev.target.closest('[data-card-paper], [data-row-paper]');
    let ids = draggingPaperIds.slice();
    if (!ids.length) {
      try { ids = JSON.parse(ev.dataTransfer.getData('application/x-paperlens-papers') || '[]'); } catch { ids = []; }
    }

    if (ids.length && paperTarget) {
      const targetPaperId = paperTarget.dataset.cardPaper || paperTarget.dataset.rowPaper;
      if (canInsertReorder(manualReorderContext())) {
        await applyManualInsert(ids, targetPaperId, dropPositionOn(paperTarget, ev));
        draggingPaperIds = [];
        return;
      }
      libToast('当前不是「手动顺序」（或正在搜索/筛选）：请先把排序切到「手动顺序」再拖卡片插位，或拖到文件夹卡片上归类', 'err', null, 5200);
      draggingPaperIds = [];
      return;
    }

    const target = ev.target.closest('[data-folder-open], [data-drop-crumb]');
    let targetFolderId = null;
    if (target) {
      if (target.dataset.folderOpen) targetFolderId = target.dataset.folderOpen;
      else targetFolderId = target.dataset.dropCrumb || null;
    } else {
      targetFolderId = currentFolderId;
    }

    const files = [...(ev.dataTransfer?.files || [])];
    if (files.length) {
      const label = targetFolderId ? folderPathLabel(libraryState.folders, targetFolderId) : '顶层书架';
      const results = await importManyPdfs(files, { targetFolderId });
      const count = results.filter((r) => r.paperId).length;
      if (count) libToast(`已处理 ${count} 个 PDF，目标位置「${label}」（原已在其他目录的论文保持原位）`, 'ok', null, 4800);
      return;
    }

    const fId = ev.dataTransfer.getData('application/x-paperlens-folder');
    if (fId) {
      const check = canMoveFolderTo(libraryState.folders, fId, targetFolderId);
      if (!check.ok) { libToast(check.reason, 'err'); return; }
      const f = libraryState.folders.find((x) => x.id === fId);
      const prev = f?.parentId || null;
      if ((targetFolderId || null) === prev) return;
      try {
        await moveFolder(fId, targetFolderId);
        libToast('已移动文件夹位置', 'ok', {
          label: '撤销',
          onClick: () => moveFolder(fId, prev),
        }, 6000);
      } catch (err) { libToast(err.message || '移动文件夹失败', 'err'); }
      return;
    }

    if (ids.length) await movePapersImmediate(ids, targetFolderId);
    draggingPaperIds = [];
  });

  // 顶部按钮与分体式导入菜单
  $('#shelf-btn-new-folder')?.addEventListener('click', () => promptCreateFolder(currentFolderId));
  $('#shelf-btn-trash')?.addEventListener('click', () => openTrashDialog());
  $('#shelf-btn-import')?.addEventListener('click', () => runImportFlow(''));

  const caret = $('#shelf-btn-import-caret');
  const menu = $('#shelf-import-menu');
  caret?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    menu.hidden = !menu.hidden;
    caret.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  });
  document.addEventListener('mousedown', (ev) => {
    if (menu && !menu.hidden && !ev.target.closest('#shelf-import-split')) {
      menu.hidden = true;
      caret?.setAttribute('aria-expanded', 'false');
    }
  });
  menu?.addEventListener('click', async (ev) => {
    const modeBtn = ev.target.closest('[data-import-mode]');
    const prefBtn = ev.target.closest('[data-import-pref]');
    menu.hidden = true;
    caret?.setAttribute('aria-expanded', 'false');
    if (modeBtn) {
      await runImportFlow(modeBtn.dataset.importMode);
    } else if (prefBtn) {
      const pref = prefBtn.dataset.importPref;
      writePref('paperlens.shelf.importPlacement', pref);
      const label = pref === 'ask' ? '每次询问位置' : pref === 'current' ? '当前文件夹（不在书架时放顶层）' : '顶层书架';
      libToast(`默认导入位置已设为：${label}`, 'ok');
    }
  });

  // 批量工具栏
  $('#shelf-batch-move')?.addEventListener('click', async () => {
    const ok = await promptMovePapers([...selectedIds]);
    if (ok) { selectedIds.clear(); renderShelf(); }
  });
  $('#shelf-batch-fav')?.addEventListener('click', async () => {
    await toggleFavoriteMeta([...selectedIds], true);
    selectedIds.clear();
  });
  $('#shelf-batch-unfav')?.addEventListener('click', async () => {
    await toggleFavoriteMeta([...selectedIds], false);
    selectedIds.clear();
  });
  $('#shelf-batch-trash')?.addEventListener('click', async () => {
    const ok = await trashPapersWithUndo([...selectedIds]);
    if (ok) { selectedIds.clear(); renderShelf(); }
  });
  $('#shelf-batch-tags')?.addEventListener('click', async () => {
    const ok = await promptPaperTags([...selectedIds]);
    if (ok) { selectedIds.clear(); renderShelf(); }
  });
  $('#shelf-batch-cancel')?.addEventListener('click', () => { selectedIds.clear(); renderShelf(); });

  // 整理工具菜单（标签管理、专题图谱、重复合并、目录清单、统一备份）
  const toolsBtn = $('#shelf-btn-tools');
  const toolsMenu = $('#shelf-tools-menu');
  toolsBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toolsMenu.hidden = !toolsMenu.hidden;
    toolsBtn.setAttribute('aria-expanded', toolsMenu.hidden ? 'false' : 'true');
  });
  document.addEventListener('mousedown', (ev) => {
    if (toolsMenu && !toolsMenu.hidden && !ev.target.closest('#shelf-tools-menu') && ev.target !== toolsBtn) {
      toolsMenu.hidden = true;
      toolsBtn?.setAttribute('aria-expanded', 'false');
    }
  });
  toolsMenu?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-shelf-tool]');
    if (!btn) return;
    toolsMenu.hidden = true;
    toolsBtn?.setAttribute('aria-expanded', 'false');
    const kind = btn.dataset.shelfTool;
    try {
      const tools = await import('../library/research-tools.js');
      if (kind === 'tags') await tools.openTagManageDialog();
      else if (kind === 'kg') await tools.openScopeGraphDialog({ folderId: currentFolderId || null });
      else if (kind === 'duplicates') await tools.openDuplicateMergeDialog();
      else if (kind === 'structure-export') await tools.exportStructureFlow();
      else if (kind === 'structure-import') await tools.importStructureFlow();
      else if (kind === 'backup') await tools.openBackupDialog();
    } catch (err) {
      libToast(err.message || '打开整理工具失败', 'err', null, 5000);
    }
  });
}

/* ------------------------------ 设置面板集成 ------------------------------ */

function renderShelfSettingsPanel() {
  const host = document.querySelector('[data-settings-panel="shelf"]');
  if (!host) return;
  const startupView = (() => {
    try { return localStorage.getItem('paperlens.startupView') || 'shelf'; } catch { return 'shelf'; }
  })();
  const openTarget = getShelfOpenTarget();
  const placement = getImportPlacement();
  const autoCover = (() => {
    try { return localStorage.getItem(AUTO_COVER_KEY) !== '0'; } catch { return true; }
  })();

  host.innerHTML = `
    <div class="shelf-settings-wrap">
      <h4 class="shelf-settings-h">书架与启动</h4>
      <label class="field lib-field">
        <span>启动时默认打开</span>
        <select id="pref-startup-view">
          <option value="shelf" ${startupView === 'shelf' ? 'selected' : ''}>书架（推荐）</option>
          <option value="last" ${startupView === 'last' ? 'selected' : ''}>上次浏览的视图</option>
          <option value="paper" ${startupView === 'paper' ? 'selected' : ''}>精读</option>
        </select>
      </label>
      <label class="field lib-field">
        <span>单击书架封面/标题时默认打开到</span>
        <select id="pref-open-target">
          <option value="paper" ${openTarget === 'paper' ? 'selected' : ''}>精读（推荐）</option>
          <option value="translate" ${openTarget === 'translate' ? 'selected' : ''}>翻译</option>
          <option value="last" ${openTarget === 'last' ? 'selected' : ''}>这篇论文上次的阅读方式</option>
        </select>
      </label>
      <label class="field lib-field">
        <span>默认导入位置</span>
        <select id="pref-import-placement">
          <option value="root" ${placement === 'root' ? 'selected' : ''}>顶层书架（推荐，不弹确认框）</option>
          <option value="ask" ${placement === 'ask' ? 'selected' : ''}>每次询问存放位置</option>
          <option value="current" ${placement === 'current' ? 'selected' : ''}>书架当前浏览的文件夹</option>
        </select>
      </label>
      <label class="lib-switch-line">
        <input type="checkbox" id="pref-auto-cover" ${autoCover ? 'checked' : ''} />
        <span>自动生成 PDF 首页封面缩略图（不开启时使用纯文字封面，更省资源）</span>
      </label>
      <p class="lib-hint">分类规则：文件夹是软件内的唯一存放位置（移动、重命名、删除文件夹都不会动磁盘 PDF）；标签/专题支持跨目录多归属，同一篇论文可同时属于多个专题。</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn ghost tiny" id="pref-open-trash">打开回收站</button><button type="button" class="btn ghost tiny" id="pref-manage-tags">管理标签/专题…</button></div>
    </div>`;

  host.querySelector('#pref-startup-view').onchange = (e) => writePref('paperlens.startupView', e.target.value);
  host.querySelector('#pref-open-target').onchange = (e) => writePref('paperlens.shelf.openTarget', e.target.value);
  host.querySelector('#pref-import-placement').onchange = (e) => writePref('paperlens.shelf.importPlacement', e.target.value);
  host.querySelector('#pref-auto-cover').onchange = (e) => {
    writePref(AUTO_COVER_KEY, e.target.checked ? '1' : '0');
    setCoverAutoGenerate(e.target.checked);
  };
  host.querySelector('#pref-open-trash').onclick = () => openTrashDialog();
  host.querySelector('#pref-manage-tags').onclick = async () => {
    const tools = await import('../library/research-tools.js');
    await tools.openTagManageDialog();
  };
}

export function initShelfView() {
  if (inited) return;
  inited = true;
  readPrefs();
  bindShelfEvents();
  subscribe(() => {
    if (document.body.dataset.view === 'shelf') renderShelf();
  });
  registerTopbarActions('shelf', {
    settings: () => openUnifiedSettings('shelf'),
  });
  registerSettingsTab('shelf', {
    prepare: () => renderShelfSettingsPanel(),
  });
  renderShelfSettingsPanel();

  window.paperlens = window.paperlens || {};
  window.paperlens.openShelfFolder = (folderId = null) => {
    openFolder(folderId, { switchView: true });
  };
  window.paperlens.openShelfTag = (tagId = null) => {
    openTagFilter(tagId, { switchView: true });
  };
  window.addEventListener('paperlens:shelfnavigate', (ev) => {
    openFolder(ev.detail?.folderId || null, { switchView: true });
  });
  window.addEventListener('paperlens:translateprogress', (ev) => applyLiveTrDetail(ev.detail));
  if ('BroadcastChannel' in window) {
    const ch = new BroadcastChannel('paperlens-translate-live');
    ch.onmessage = (ev) => applyLiveTrDetail(ev.data);
  }
  window.addEventListener('paperlens:viewchange', () => {
    if (document.body.dataset.view === 'shelf') {
      renderShelf();
      if (!libraryState.loaded) refresh({ force: true }).catch(() => {});
      else if (!libraryState.loading) refresh({ force: true }).catch(() => {});
    }
  });
  renderShelf();
}
