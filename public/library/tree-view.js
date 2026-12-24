/**
 * 侧栏「论文库」文件树：替换原“历史”平铺列表，成为共享侧栏组件（不放在 translate/app.js 里）。
 */
import { libraryState, subscribe, refresh } from './store.js';
import {
  canMoveFolderTo,
  childrenFolders,
  directPapers,
  filterPapers,
  folderPathLabel,
  folderPathSegments,
  pruneExpandedIds,
  relativeTime,
  searchFolders,
  sortPapers,
  translationPercent,
} from './model.js';
import { esc, ICONS, libToast, openMenuFromButton, showMenu } from './ui.js';
import {
  folderMenuItems,
  paperMenuItems,
  promptCreateFolder,
  movePapersImmediate,
  openFolderInShelf,
  promptCreateTag,
  promptRenameTag,
  confirmDeleteTag,
} from './actions.js';
import { moveFolder as storeMoveFolder } from './store.js';
import { canMoveFolderTo as canMove } from './model.js';
import { getImportPlacement, importManyPdfs, resolveImportFolder } from './import.js';
import { openPaperIn } from './open-coordinator.js';
import { openTrashDialog } from './dialogs.js';

const EXPAND_KEY = 'paperlens.libraryTree.expanded';
const ROOT_KEY = 'paperlens.libraryTree.rootExpanded';

let expanded = new Set();
let rootExpanded = true;
let selectedFolderId = null;
let mode = 'tree'; // 'tree' | 'recent'
let query = '';
let optimisticActiveId = '';
let lastRevealId = '';
let searchSeq = 0;
let hoverTimer = 0;
let rootFlashFolderId = '';
let focusedTreeKey = '';
let bound = false;

function paperTreeKey(id) { return `paper:${id}`; }
function folderTreeKey(id) { return `folder:${id || ''}`; }

function loadPrefs() {
  try { expanded = new Set(JSON.parse(localStorage.getItem(EXPAND_KEY) || '[]')); } catch { expanded = new Set(); }
  try { rootExpanded = localStorage.getItem(ROOT_KEY) !== '0'; } catch { rootExpanded = true; }
}

function saveExpanded() {
  expanded = new Set(pruneExpandedIds(expanded, libraryState.folders));
  try {
    localStorage.setItem(EXPAND_KEY, JSON.stringify([...expanded]));
    localStorage.setItem(ROOT_KEY, rootExpanded ? '1' : '0');
  } catch { /* ignore */ }
}

function currentView() {
  return window.paperlens?.currentView?.() || document.body.dataset.view || 'paper';
}

function activePaperId() {
  if (optimisticActiveId) return optimisticActiveId;
  const view = currentView();
  if (view === 'translate') return window.paperlens?.getTranslateDocId?.() || '';
  if (view === 'paper') return window.paperlens?.getPaperId?.() || '';
  return '';
}

function folderMenu(id) {
  if (!id) {
    return [
      { label: '在书架中打开顶层书架', onClick: () => openFolderInShelf(null) },
      { label: '在顶层书架新建文件夹…', onClick: () => promptCreateFolder(null) },
      { separator: true },
      { label: '全部展开', onClick: () => { libraryState.folders.forEach((f) => expanded.add(f.id)); rootExpanded = true; saveExpanded(); render(); } },
      { label: '全部收起', onClick: () => { expanded.clear(); saveExpanded(); render(); } },
    ];
  }
  const folder = libraryState.folders.find((f) => f.id === id);
  return folderMenuItems(folder);
}

function paperRowHtml(p, { showPath = false, depth = 0 } = {}) {
  const activeId = activePaperId();
  const active = p.id === activeId;
  const loading = p.id === (window.paperlens?.getSwitchingTranslateId?.() || '');
  const badges = [];
  if (!p.hasPdf) badges.push('<span class="hbadge muted">仅正文</span>');
  else {
    const pct = translationPercent(p);
    if (pct > 0) badges.push(`<span class="lib-mini-progress">${pct}%</span>`);
  }
  if (p.favorite) badges.push('<span class="lib-tree-star" aria-label="已收藏">★</span>');
  const sub = showPath
    ? `<span class="lib-tree-path">${esc(folderPathLabel(libraryState.folders, p.folderId))}</span>`
    : badges.join('');
  const meta = !showPath && !badges.length && p.pages
    ? `<span class="lib-tree-pages">${p.pages} 页</span>`
    : sub;

  return `<div class="hitem lib-tree-paper${active ? ' active' : ''}${loading ? ' loading' : ''}" role="treeitem" aria-selected="${active ? 'true' : 'false'}" tabindex="0" data-id="${esc(p.id)}" data-tree-key="${esc(paperTreeKey(p.id))}" draggable="true" style="--tree-depth:${depth}">
    <div class="lib-tree-paper-line">
      <span class="lib-tree-doc-icon">${p.hasPdf ? ICONS.doc : ICONS.doc}</span>
      <span class="hitem-title lib-tree-title" title="${esc(p.title)}">${esc(p.title)}</span>
      <button type="button" class="hitem-del lib-tree-more" data-more-paper="${esc(p.id)}" title="更多操作" aria-label="更多操作 ${esc(p.title)}">⋯</button>
    </div>
    ${meta ? `<div class="hitem-meta lib-tree-meta">${meta}</div>` : ''}
  </div>`;
}

function folderRowHtml(f, depth) {
  const isOpen = expanded.has(f.id);
  const hasKids = childrenFolders(libraryState.folders, f.id).length > 0 || directPapers(libraryState.papers, f.id).length > 0;
  const isSel = selectedFolderId === f.id;
  return `<div class="lib-tree-node" data-node-folder="${esc(f.id)}">
    <div class="lib-tree-folder${isSel ? ' is-selected' : ''}${rootFlashFolderId === f.id ? ' flash' : ''}" role="treeitem" aria-expanded="${isOpen}" tabindex="0" data-folder-id="${esc(f.id)}" data-tree-key="${esc(folderTreeKey(f.id))}" draggable="true" style="--tree-depth:${depth}" title="${esc(folderPathLabel(libraryState.folders, f.id))}（${f.totalPaperCount || 0} 篇）">
      <button type="button" class="lib-twistie${isOpen ? ' open' : ''}" data-twist="${esc(f.id)}" aria-label="${isOpen ? '收起' : '展开'} ${esc(f.name)}" tabindex="-1">${ICONS.chevron}</button>
      <span class="lib-folder-icon">${isOpen ? ICONS.folderOpen : ICONS.folder}</span>
      <span class="lib-folder-name">${esc(f.name)}</span>
      <span class="lib-folder-count">${Number(f.paperCount || 0)}</span>
      <button type="button" class="lib-row-more" data-more-folder="${esc(f.id)}" aria-label="文件夹菜单 ${esc(f.name)}" title="文件夹菜单">⋯</button>
    </div>
    ${isOpen ? `<div class="lib-tree-children" role="group" data-children-of="${esc(f.id)}">${branchHtml(f.id, depth + 1)}</div>` : ''}
    ${hasKids ? '' : ''}
  </div>`;
}

function tagNodeHtml(t) {
  return `<div class="lib-tree-tag-row" role="treeitem" data-tree-key="tag:${esc(t.id)}" data-tag-node="${esc(t.id)}" tabindex="-1" title="专题标签：${esc(t.name)}（${t.paperCount || 0} 篇，跨文件夹汇总）">
    <span class="lib-tag-dot" style="background:${esc(t.color || '#4da3ff')}"></span>
    <span class="lib-folder-name"># ${esc(t.name)}</span>
    <span class="lib-folder-count">${Number(t.paperCount || 0)}</span>
    <button type="button" class="lib-row-more" data-more-tag="${esc(t.id)}" aria-label="标签菜单 ${esc(t.name)}" title="标签菜单">⋯</button>
  </div>`;
}

function tagMenuItems(t) {
  if (!t) return [];
  return [
    { label: '在书架中查看该专题', onClick: () => openShelfTagFilter(t.id) },
    { label: '为该专题生成知识图谱', onClick: async () => {
      const tools = await import('./research-tools.js');
      await tools.openScopeGraphDialog({ tagId: t.id });
    } },
    { separator: true },
    { label: '重命名标签…', onClick: () => promptRenameTag(t) },
    { label: '删除标签（保留论文）', danger: true, onClick: () => confirmDeleteTag(t) },
  ];
}

function openShelfTagFilter(tagId) {
  if (typeof window.paperlens?.openShelfTag === 'function') {
    window.paperlens.openShelfTag(tagId);
  } else {
    window.paperlens?.setView?.('shelf');
  }
}

function branchHtml(parentId, depth) {
  const kids = childrenFolders(libraryState.folders, parentId);
  const papers = sortPapers(directPapers(libraryState.papers, parentId), 'manual');
  const parts = kids.map((f) => folderRowHtml(f, depth));
  for (const p of papers) parts.push(paperRowHtml(p, { depth }));
  if (!parts.length) {
    return `<div class="lib-tree-empty-branch" style="padding-left:${depth * 14 + 26}px">空文件夹</div>`;
  }
  return parts.join('');
}

export function renderTree() {
  const box = document.getElementById('historyList');
  const activeBefore = document.activeElement;
  const insideBefore = Boolean(box && box.contains(activeBefore));
  const keyBefore = activeBefore?.closest?.('[data-tree-key]')?.dataset?.treeKey || focusedTreeKey;
  renderTreeContent();
  if (box) {
    const items = [...box.querySelectorAll('[data-tree-key]')];
    const target = (insideBefore && items.find((el) => el.dataset.treeKey === keyBefore)) || items[0] || null;
    items.forEach((el) => { el.tabIndex = target && el === target ? 0 : -1; });
    if (insideBefore && target) {
      try { target.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
}

function renderTreeContent() {
  const box = document.getElementById('historyList');
  if (!box) return;
  saveExpanded();

  const totalEl = document.getElementById('historyCount');
  if (totalEl) totalEl.textContent = String(libraryState.total);
  const trashBtn = document.getElementById('btnLibTrash');
  if (trashBtn) trashBtn.textContent = libraryState.trashTotal > 0 ? `回收站 ${libraryState.trashTotal}` : '回收站';

  const modebar = document.getElementById('libTreeModebar');
  const recentChip = document.getElementById('libRecentChip');

  if (mode === 'recent' && !query) {
    if (modebar) {
      modebar.hidden = false;
      modebar.innerHTML = '<button type="button" class="lib-back-link" data-lib-back>← 返回完整论文库</button><span>最近阅读</span>';
    }
    recentChip?.classList.add('active');
    const list = [...libraryState.papers]
      .filter((p) => !p.deletedAt && p.lastOpenedAt)
      .sort((a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || '')))
      .slice(0, 20);
    box.innerHTML = list.length
      ? list.map((p) => paperRowHtml(p, { showPath: true })).join('')
      : '<div class="history-empty"><strong>还没有最近阅读记录</strong>从书架或论文库打开一篇论文后会出现在这里</div>';
    return;
  }

  recentChip?.classList.remove('active');

  if (query.trim()) {
    if (modebar) {
      modebar.hidden = false;
      const matched = filterPapers(libraryState.papers, { q: query, scope: 'all', folders: libraryState.folders });
      modebar.innerHTML = `<span class="lib-search-summary">匹配 ${matched.length} 篇（全部目录）</span><button type="button" class="lib-back-link" data-lib-clear-search>清除</button>`;
    }
    const matchedFolders = searchFolders(libraryState.folders, query).slice(0, 20);
    const matchedPapers = sortPapers(filterPapers(libraryState.papers, { q: query, scope: 'all', folders: libraryState.folders }), 'updatedAt').slice(0, 300);
    const fHtml = matchedFolders.length
      ? `<div class="lib-tree-group-label">文件夹</div>${matchedFolders.map((f) => `<button type="button" class="lib-search-folder" data-find-folder="${esc(f.id)}"><span>${ICONS.folder}</span><span><b>${esc(f.name)}</b><small>${esc(folderPathLabel(libraryState.folders, f.parentId))}</small></span></button>`).join('')}`
      : '';
    const pHtml = matchedPapers.length
      ? `<div class="lib-tree-group-label">论文（${matchedPapers.length}）</div>${matchedPapers.map((p) => paperRowHtml(p, { showPath: true })).join('')}`
      : '';
    box.innerHTML = fHtml || pHtml
      ? `${fHtml}${pHtml}`
      : `<div class="history-empty"><strong>没有匹配的论文</strong>换个关键词试试，支持标题、文件夹名与原文件名</div>`;
    return;
  }

  if (modebar) modebar.hidden = true;

  const recentCount = libraryState.papers.filter((p) => !p.deletedAt && p.lastOpenedAt).length;
  const rootSel = selectedFolderId === null ? ' is-selected' : '';
  let html = `<div class="lib-tree-special${mode === 'recent' ? ' active' : ''}" data-recent-entry="1" role="treeitem" tabindex="0" data-tree-key="recent" aria-selected="${mode === 'recent' ? 'true' : 'false'}">
      <span class="lib-special-icon">${ICONS.clock}</span><span class="lib-special-name">最近阅读</span>
      <span class="lib-folder-count">${Math.min(20, recentCount)}</span>
    </div>`;

  html += `<div class="lib-tree-node" data-node-folder="">
    <div class="lib-tree-folder lib-tree-root${rootSel}" role="treeitem" aria-expanded="${rootExpanded}" tabindex="0" data-folder-id="" data-tree-key="${folderTreeKey('')}" data-root="1" style="--tree-depth:0" title="顶层书架（未放入子文件夹的论文）">
      <button type="button" class="lib-twistie${rootExpanded ? ' open' : ''}" data-twist-root="1" aria-label="${rootExpanded ? '收起' : '展开'}顶层书架" tabindex="-1">${ICONS.chevron}</button>
      <span class="lib-folder-icon">${rootExpanded ? ICONS.folderOpen : ICONS.folder}</span>
      <span class="lib-folder-name">顶层书架</span>
      <span class="lib-folder-count">${libraryState.total}</span>
      <button type="button" class="lib-row-more" data-more-root="1" aria-label="顶层书架菜单" title="顶层书架菜单">⋯</button>
    </div>
    ${rootExpanded ? `<div class="lib-tree-children lib-tree-root-children" role="group">${branchHtml(null, 1)}</div>` : ''}
  </div>`;

  const tags = libraryState.tags || [];
  html += `<div class="lib-tree-tags-block" data-node-tags="">
    <div class="lib-tree-tags-head">
      <span class="lib-tree-group-label">专题 / 标签 (${tags.length})</span>
      <button type="button" class="lib-row-more" data-new-tag="1" title="新建标签/专题" aria-label="新建标签">＋</button>
    </div>
    ${tags.map(tagNodeHtml).join('')}
  </div>`;
  box.innerHTML = html;
}

export function revealPaperInTree(paperId, { scroll = true } = {}) {
  const paper = libraryState.papers.find((p) => p.id === paperId);
  if (!paper) return false;
  mode = 'tree';
  query = '';
  const input = document.getElementById('historyFilter');
  if (input) input.value = '';
  rootExpanded = true;
  let cur = paper.folderId || null;
  const guard = new Set();
  while (cur && !guard.has(cur)) {
    guard.add(cur);
    expanded.add(cur);
    cur = libraryState.folders.find((f) => f.id === cur)?.parentId || null;
  }
  saveExpanded();
  renderTree();
  if (scroll) {
    requestAnimationFrame(() => {
      const el = document.querySelector(`#historyList .hitem[data-id="${CSS.escape(paperId)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }
  return true;
}

function handlePaperActivate(id) {
  if (!id) return;
  optimisticActiveId = id;
  const view = currentView();
  const targetView = view === 'translate' ? 'translate' : view === 'paper' ? 'paper' : 'auto';
  // 翻译视图点击树节点时，同步先给出选中态与加载蒙版反馈（避免异步 flush 间隙无反馈）
  if (targetView === 'translate') {
    window.paperlens?.beginTranslateSwitch?.(id);
  }
  renderTree();
  Promise.resolve(openPaperIn(id, targetView)).finally(() => {
    if (optimisticActiveId === id) {
      const realId = view === 'translate'
        ? (window.paperlens?.getTranslateDocId?.() || '')
        : (window.paperlens?.getPaperId?.() || '');
      if (realId !== id) optimisticActiveId = '';
      else optimisticActiveId = '';
      renderTree();
    }
  });
}

function bindTreeDom() {
  if (bound) return;
  const box = document.getElementById('historyList');
  if (!box) return;
  bound = true;

  box.addEventListener('click', (ev) => {
    const newTag = ev.target.closest('[data-new-tag]');
    if (newTag) {
      ev.stopPropagation();
      promptCreateTag();
      return;
    }
    const moreTag = ev.target.closest('[data-more-tag]');
    if (moreTag) {
      ev.stopPropagation();
      const t = (libraryState.tags || []).find((x) => x.id === moreTag.dataset.moreTag);
      if (t) openMenuFromButton(moreTag, tagMenuItems(t));
      return;
    }
    const tagNode = ev.target.closest('[data-tag-node]');
    if (tagNode) {
      openShelfTagFilter(tagNode.dataset.tagNode);
      return;
    }
    const morePaper = ev.target.closest('[data-more-paper]');
    if (morePaper) {
      ev.stopPropagation();
      const paper = libraryState.papers.find((p) => p.id === morePaper.dataset.morePaper);
      openMenuFromButton(morePaper, paperMenuItems(paper));
      return;
    }
    const moreFolder = ev.target.closest('[data-more-folder]');
    if (moreFolder) {
      ev.stopPropagation();
      openMenuFromButton(moreFolder, folderMenu(moreFolder.dataset.moreFolder));
      return;
    }
    const moreRoot = ev.target.closest('[data-more-root]');
    if (moreRoot) {
      ev.stopPropagation();
      openMenuFromButton(moreRoot, folderMenu(''));
      return;
    }
    const twist = ev.target.closest('[data-twist]');
    if (twist) {
      ev.stopPropagation();
      toggleFolder(twist.dataset.twist);
      return;
    }
    if (ev.target.closest('[data-twist-root]')) {
      ev.stopPropagation();
      rootExpanded = !rootExpanded;
      saveExpanded();
      renderTree();
      return;
    }
    const paperRow = ev.target.closest('[data-id].lib-tree-paper');
    if (paperRow) {
      handlePaperActivate(paperRow.dataset.id);
      return;
    }
    const findFolder = ev.target.closest('[data-find-folder]');
    if (findFolder) {
      jumpToFolder(findFolder.dataset.findFolder);
      return;
    }
    if (ev.target.closest('[data-recent-entry]')) {
      mode = 'recent';
      renderTree();
      return;
    }
    const folderRow = ev.target.closest('.lib-tree-folder[data-folder-id]');
    if (folderRow) {
      const fid = folderRow.dataset.folderId || '';
      selectedFolderId = fid || null;
      if (fid) {
        if (expanded.has(fid)) expanded.delete(fid);
        else expanded.add(fid);
      } else {
        rootExpanded = !rootExpanded;
      }
      saveExpanded();
      renderTree();
    }
  });

  box.addEventListener('focusin', (ev) => {
    const node = ev.target.closest('[data-tree-key]');
    if (!node || !box.contains(node)) return;
    focusedTreeKey = node.dataset.treeKey;
    box.querySelectorAll('[data-tree-key]').forEach((el) => { el.tabIndex = el === node ? 0 : -1; });
  });

  const focusNodeKey = (key) => {
    focusedTreeKey = key || '';
    const el = key ? box.querySelector(`[data-tree-key="${CSS.escape(key)}"]`) : null;
    if (el) {
      try { el.focus({ preventScroll: true }); } catch { el.focus(); }
      el.scrollIntoView?.({ block: 'nearest' });
      return true;
    }
    return false;
  };

  const parentFolderRowOf = (row) => {
    const group = row?.closest('.lib-tree-children');
    if (group) return group.previousElementSibling?.matches?.('.lib-tree-folder') ? group.previousElementSibling : group.parentElement?.querySelector(':scope > .lib-tree-folder');
    return box.querySelector('.lib-tree-root');
  };

  box.addEventListener('keydown', (ev) => {
    const item = ev.target.closest('[data-tree-key]');
    const paperRow = ev.target.closest('.lib-tree-paper');
    const folderRow = ev.target.closest('.lib-tree-folder');
    const special = ev.target.closest('[data-recent-entry]');
    const visibleItems = [...box.querySelectorAll('[data-tree-key]')];

    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!visibleItems.length) return;
      const idx = item ? visibleItems.indexOf(item) : -1;
      const nextIdx = ev.key === 'ArrowDown'
        ? Math.min(visibleItems.length - 1, idx + 1)
        : Math.max(0, idx < 0 ? 0 : idx - 1);
      focusNodeKey(visibleItems[nextIdx]?.dataset.treeKey || '');
      return;
    }
    if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      const target = ev.key === 'Home' ? visibleItems[0] : visibleItems[visibleItems.length - 1];
      if (target) focusNodeKey(target.dataset.treeKey);
      return;
    }
    if (ev.key === 'Escape') {
      const filterInput = document.getElementById('historyFilter');
      if (query || filterInput?.value) {
        ev.preventDefault();
        query = '';
        if (filterInput) filterInput.value = '';
        renderTree();
        if (!focusNodeKey(focusedTreeKey)) focusNodeKey(folderTreeKey(''));
        return;
      }
      if (folderRow && !ev.target.closest('button')) {
        const fid = folderRow.dataset.folderId || '';
        const isOpen = fid ? expanded.has(fid) : rootExpanded;
        if (isOpen) {
          ev.preventDefault();
          if (fid) { expanded.delete(fid); saveExpanded(); } else { rootExpanded = false; saveExpanded(); }
          renderTree();
          focusNodeKey(folderTreeKey(fid));
          return;
        }
      }
      if (mode === 'recent') {
        ev.preventDefault();
        mode = 'tree';
        renderTree();
        focusNodeKey(focusedTreeKey || folderTreeKey(''));
      }
      return;
    }

    if (ev.key === 'Enter' || ev.key === ' ') {
      if (ev.target.closest('button')) return;
      ev.preventDefault();
      if (paperRow) handlePaperActivate(paperRow.dataset.id);
      else if (folderRow) {
        const fid = folderRow.dataset.folderId || '';
        selectedFolderId = fid || null;
        if (fid) { if (expanded.has(fid)) expanded.delete(fid); else expanded.add(fid); }
        else rootExpanded = !rootExpanded;
        saveExpanded();
        renderTree();
        focusNodeKey(folderTreeKey(fid));
      } else if (special) { mode = 'recent'; renderTree(); focusNodeKey('recent'); }
      else {
        const tagRow = ev.target.closest('[data-tag-node]');
        if (tagRow) { ev.preventDefault(); openShelfTagFilter(tagRow.dataset.tagNode); }
      }
    } else if (folderRow && ev.key === 'ArrowRight') {
      ev.preventDefault();
      const fid = folderRow.dataset.folderId || '';
      const isOpen = fid ? expanded.has(fid) : rootExpanded;
      const key = folderTreeKey(fid);
      if (!isOpen) {
        if (fid) { expanded.add(fid); saveExpanded(); } else { rootExpanded = true; saveExpanded(); }
        renderTree();
        focusNodeKey(key);
      } else {
        const child = box.querySelector(`[data-node-folder="${CSS.escape(fid)}"] > [role="group"] [data-tree-key]`);
        if (child) focusNodeKey(child.dataset.treeKey);
      }
    } else if (paperRow && ev.key === 'ArrowRight') {
      // 论文是叶子节点：ArrowRight 回到所属文件夹行
      const parent = parentFolderRowOf(paperRow);
      if (parent) {
        ev.preventDefault();
        focusNodeKey(parent.dataset.treeKey || folderTreeKey(parent.dataset.folderId || ''));
      }
    } else if (ev.key === 'ArrowLeft' && !ev.target.closest('button')) {
      ev.preventDefault();
      if (folderRow) {
        const fid = folderRow.dataset.folderId || '';
        const isOpen = fid ? expanded.has(fid) : rootExpanded;
        if (isOpen) {
          if (fid) { expanded.delete(fid); saveExpanded(); } else { rootExpanded = false; saveExpanded(); }
          renderTree();
          focusNodeKey(folderTreeKey(fid));
        } else {
          const parent = parentFolderRowOf(folderRow);
          const parentKey = parent ? (parent.dataset.treeKey || folderTreeKey(parent.dataset.folderId || '')) : '';
          if (parentKey && parentKey !== folderTreeKey(fid)) focusNodeKey(parentKey);
        }
      } else if (paperRow) {
        const parent = parentFolderRowOf(paperRow);
        if (parent) focusNodeKey(parent.dataset.treeKey || folderTreeKey(parent.dataset.folderId || ''));
      }
    } else if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10')) {
      const tagRow = ev.target.closest('[data-tag-node]');
      if (tagRow) {
        ev.preventDefault();
        const t = (libraryState.tags || []).find((x) => x.id === tagRow.dataset.tagNode);
        if (t) showMenu(ev.clientX || 20, ev.clientY || 60, tagMenuItems(t));
      } else if (paperRow || folderRow) {
        ev.preventDefault();
        paperRow ? showMenu(ev.clientX || 20, ev.clientY || 60, paperMenuItems(libraryState.papers.find((p) => p.id === paperRow.dataset.id)))
          : showMenu(ev.clientX || 20, ev.clientY || 60, folderMenu(folderRow.dataset.folderId || ''));
      }
    }
  });

  box.addEventListener('contextmenu', (ev) => {
    const tagRow = ev.target.closest('[data-tag-node]');
    if (tagRow) {
      ev.preventDefault();
      const t = (libraryState.tags || []).find((x) => x.id === tagRow.dataset.tagNode);
      if (t) showMenu(ev.clientX, ev.clientY, tagMenuItems(t));
      return;
    }
    const paperRow = ev.target.closest('.lib-tree-paper');
    if (paperRow) {
      ev.preventDefault();
      const p = libraryState.papers.find((x) => x.id === paperRow.dataset.id);
      if (p) showMenu(ev.clientX, ev.clientY, paperMenuItems(p));
      return;
    }
    const folderRow = ev.target.closest('.lib-tree-folder');
    if (folderRow) {
      ev.preventDefault();
      showMenu(ev.clientX, ev.clientY, folderMenu(folderRow.dataset.folderId || ''));
    }
  });

  // 拖放：内部归类移动 + 外部 PDF 文件直接导入到目标文件夹
  box.addEventListener('dragstart', (ev) => {
    const paperRow = ev.target.closest('.lib-tree-paper');
    const folderRow = ev.target.closest('.lib-tree-folder');
    if (paperRow) {
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('application/x-paperlens-papers', JSON.stringify([paperRow.dataset.id]));
      ev.dataTransfer.setData('text/plain', paperRow.dataset.id);
    } else if (folderRow) {
      const fid = folderRow.dataset.folderId || '';
      if (!fid) { ev.preventDefault(); return; }
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('application/x-paperlens-folder', fid);
      ev.dataTransfer.setData('text/plain', '');
    } else {
      ev.preventDefault();
    }
  });

  box.addEventListener('dragover', (ev) => {
    const folderRow = ev.target.closest('.lib-tree-folder') || ev.target.closest('#historyList');
    if (!folderRow) return;
    const types = [...(ev.dataTransfer?.types || [])];
    const hasFiles = types.includes('Files');
    const hasPapers = types.includes('application/x-paperlens-papers');
    const hasFolder = types.includes('application/x-paperlens-folder');
    if (!hasFiles && !hasPapers && !hasFolder) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = hasFiles ? 'copy' : 'move';
    box.querySelectorAll('.lib-drop-over, .lib-drop-file').forEach((el) => {
      if (el !== folderRow) el.classList.remove('lib-drop-over', 'lib-drop-file');
    });
    if (hasFiles) folderRow.classList.add('lib-drop-file');
    else folderRow.classList.add('lib-drop-over');
    const fid = folderRow.dataset?.folderId || '';
    if (fid && !expanded.has(fid)) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { expanded.add(fid); saveExpanded(); renderTree(); }, 600);
    }
  });

  box.addEventListener('dragleave', (ev) => {
    if (box.contains(ev.relatedTarget)) return;
    box.querySelectorAll('.lib-drop-over, .lib-drop-file').forEach((el) => el.classList.remove('lib-drop-over', 'lib-drop-file'));
    clearTimeout(hoverTimer);
  });

  box.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    clearTimeout(hoverTimer);
    box.querySelectorAll('.lib-drop-over, .lib-drop-file').forEach((el) => el.classList.remove('lib-drop-over', 'lib-drop-file'));
    const folderRow = ev.target.closest('.lib-tree-folder');
    const targetFolderId = folderRow ? (folderRow.dataset.folderId || null) : null;

    const files = [...(ev.dataTransfer?.files || [])];
    if (files.length) {
      const label = targetFolderId ? folderPathLabel(libraryState.folders, targetFolderId) : '顶层书架';
      const results = await importManyPdfs(files, { targetFolderId });
      const added = results.filter((r) => r.paperId && !r.skipped).length;
      if (added) libToast(`已处理 ${added} 个 PDF，目标位置：${label}（若原本已在其他目录会保持原位置）`, 'ok');
      return;
    }
    const folderId = ev.dataTransfer.getData('application/x-paperlens-folder');
    if (folderId) {
      const check = canMove(libraryState.folders, folderId, targetFolderId);
      if (!check.ok) { libToast(check.reason, 'err'); return; }
      const prevParent = libraryState.folders.find((f) => f.id === folderId)?.parentId || null;
      try {
        await storeMoveFolder(folderId, targetFolderId);
        libToast(`已移动文件夹到「${targetFolderId ? folderPathLabel(libraryState.folders, targetFolderId) : '顶层书架'}」`, 'ok');
      } catch (err) { libToast(err.message || '移动文件夹失败', 'err'); }
      return;
    }
    let ids = [];
    try { ids = JSON.parse(ev.dataTransfer.getData('application/x-paperlens-papers') || '[]'); } catch { ids = []; }
    if (ids.length) await movePapersImmediate(ids, targetFolderId);
  });

  // 工具栏与搜索
  let debounceTimer = 0;
  document.getElementById('historyFilter')?.addEventListener('input', (ev) => {
    clearTimeout(debounceTimer);
    const val = ev.target.value;
    const seq = ++searchSeq;
    debounceTimer = setTimeout(() => {
      if (seq !== searchSeq) return;
      query = val;
      renderTree();
    }, 160);
  });

  document.getElementById('libRecentChip')?.addEventListener('click', () => {
    mode = mode === 'recent' ? 'tree' : 'recent';
    renderTree();
  });
  document.getElementById('btnLibLocate')?.addEventListener('click', () => {
    const id = activePaperId();
    if (!id) { libToast('当前视图还没有打开的论文'); return; }
    if (!revealPaperInTree(id, { scroll: true })) libToast('当前论文不在普通列表中（可能在回收站）');
  });
  document.getElementById('btnLibNewFolder')?.addEventListener('click', async () => {
    const created = await promptCreateFolder(selectedFolderId || null);
    if (created) {
      if (selectedFolderId) expanded.add(selectedFolderId);
      saveExpanded();
      renderTree();
    }
  });
  document.getElementById('btnLibShelfOpen')?.addEventListener('click', () => {
    openFolderInShelf(selectedFolderId || null);
  });

  document.getElementById('libTreeModebar')?.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-lib-back]')) { mode = 'tree'; renderTree(); }
    if (ev.target.closest('[data-lib-clear-search]')) {
      query = '';
      const input = document.getElementById('historyFilter');
      if (input) input.value = '';
      renderTree();
    }
  });

  // 底部按钮
  document.getElementById('btnSideOpen')?.addEventListener('click', async () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,application/pdf';
    input.multiple = true;
    input.onchange = async () => {
      const files = [...(input.files || [])];
      if (!files.length) return;
      const targetFolder = await resolveImportFolder({ placement: getImportPlacement(), currentFolderId: null });
      if (targetFolder === undefined) return; // 用户取消位置选择
      const results = await importManyPdfs(files, { targetFolderId: targetFolder });
      const opened = results.filter((r) => r.paperId);
      libToast(`已导入 ${opened.length} 篇 PDF${targetFolder ? ` 到「${folderPathLabel(libraryState.folders, targetFolder)}」` : ' 到顶层书架'}`, 'ok');
      if (opened[0]?.paperId) {
        const view = currentView();
        await openPaperIn(opened[0].paperId, view === 'paper' ? 'paper' : 'translate');
      }
    };
    input.click();
  });
  document.getElementById('btnSideRefresh')?.addEventListener('click', async () => {
    try {
      await refresh({ force: true });
      libToast('论文库已刷新', 'ok');
    } catch (err) {
      libToast(err.message || '刷新失败', 'err');
    }
  });
  document.getElementById('btnLibTrash')?.addEventListener('click', () => openTrashDialog());
  document.getElementById('btnSideCollapse')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    window.paperlens?.applySidebar?.(false);
  });
}

function toggleFolder(fid) {
  if (expanded.has(fid)) expanded.delete(fid);
  else expanded.add(fid);
  selectedFolderId = fid;
  saveExpanded();
  renderTree();
}

function jumpToFolder(fid) {
  query = '';
  const input = document.getElementById('historyFilter');
  if (input) input.value = '';
  mode = 'tree';
  rootExpanded = true;
  for (const seg of folderPathSegments(libraryState.folders, fid)) expanded.add(seg.id);
  selectedFolderId = fid;
  rootFlashFolderId = fid;
  saveExpanded();
  renderTree();
  requestAnimationFrame(() => {
    const el = document.querySelector(`#historyList .lib-tree-folder[data-folder-id="${CSS.escape(fid)}"]`);
    el?.scrollIntoView({ block: 'center' });
  });
  setTimeout(() => { rootFlashFolderId = ''; renderTree(); }, 1400);
}

export function initTreeView() {
  loadPrefs();
  bindTreeDom();
  subscribe(() => {
    // 清理已被删除的文件夹展开项；树模式未输入搜索时刷新渲染
    expanded = new Set(pruneExpandedIds(expanded, libraryState.folders));
    renderTree();
  });
  window.addEventListener('paperlens:viewchange', () => {
    renderTree();
    maybeRevealActive();
  });
  window.addEventListener('paperlens:paperchange', () => {
    renderTree();
    maybeRevealActive();
  });
  renderTree();
  maybeRevealActive();
}

function maybeRevealActive() {
  if (query.trim() || mode === 'recent') return;
  const id = activePaperId();
  if (!id || id === lastRevealId) return;
  const exists = libraryState.papers.some((p) => p.id === id);
  if (!exists) return;
  lastRevealId = id;
  revealPaperInTree(id, { scroll: false });
}
