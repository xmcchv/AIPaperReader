/**
 * 统一前端 Library Store：书架主视图、侧栏论文库树、精读“从书架选择”共用一个缓存与 action。
 * 变更后更新本地缓存并广播 paperlens:librarychange；多标签页用 BroadcastChannel 失效同步。
 */

export const libraryState = {
  folders: [],
  tags: [],
  papers: [],
  recent: [],
  total: 0,
  trashTotal: 0,
  loaded: false,
  loading: false,
  rev: 0,
  error: '',
};

const listeners = new Set();
let loadingPromise = null;
let bc = null;

try {
  bc = new BroadcastChannel('paperlens-library');
  bc.addEventListener('message', (ev) => {
    if (ev.data?.type === 'invalidate') refresh({ force: true }).catch(() => {});
  });
} catch {
  bc = null;
}

export async function api(path, { method = 'GET', body, raw = false, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (raw) {
      init.headers['Content-Type'] = headers['Content-Type'] || 'application/pdf';
      init.body = body;
    } else {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const res = await fetch(path, init);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => ({})) : null;
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function notify(reason = '') {
  libraryState.loading = Boolean(loadingPromise);
  for (const fn of [...listeners]) {
    try { fn(libraryState, reason); } catch (err) { console.error('[library] listener error', err); }
  }
  window.dispatchEvent(new CustomEvent('paperlens:librarychange', { detail: { reason } }));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getCachedPaper(id) {
  return libraryState.papers.find((p) => p.id === id) || null;
}

export function refresh({ force = false } = {}) {
  if (loadingPromise && !force) return loadingPromise;
  const run = (async () => {
    libraryState.loading = true;
    libraryState.error = '';
    notify('loading');
    try {
      const papers = [];
      let cursor = '';
      let meta = null;
      let guard = 0;
      do {
        const qs = new URLSearchParams({ limit: '2000' });
        if (cursor) qs.set('cursor', cursor);
        meta = await api(`/api/library/tree?${qs.toString()}`);
        papers.push(...(meta.papers || []));
        cursor = meta.nextCursor || '';
        guard += 1;
      } while (cursor && guard < 30);

      libraryState.papers = papers;
      libraryState.folders = meta?.folders || [];
      libraryState.tags = meta?.tags || [];
      libraryState.recent = meta?.recent || [];
      libraryState.total = Number(meta?.total ?? papers.length);
      libraryState.trashTotal = Number(meta?.trashTotal || 0);
      libraryState.rev = Number(meta?.rev || libraryState.rev + 1);
      libraryState.loaded = true;
      return libraryState;
    } catch (err) {
      libraryState.error = err.message || '论文库加载失败';
      throw err;
    } finally {
      libraryState.loading = false;
      loadingPromise = null;
      notify('loaded');
    }
  })();
  loadingPromise = run;
  return run;
}

function broadcast() {
  try { bc?.postMessage({ type: 'invalidate' }); } catch { /* ignore */ }
}

/** 写操作包装：调用服务端 → 本地重拉轻量摘要 → 跨标签通知 */
async function mutate(path, body, { reload = true, reason = 'mutate' } = {}) {
  const out = await api(path, { method: 'POST', body });
  if (reload) {
    await refresh({ force: true });
  }
  broadcast();
  notify(reason);
  return out;
}

export const createFolder = ({ name, parentId = null }) =>
  mutate('/api/library/folders/create', { name, parentId });

export const renameFolder = (id, name) =>
  mutate('/api/library/folders/update', { id, name });

export const moveFolder = (folderId, targetFolderId) =>
  mutate('/api/library/folders/move', { folderId, targetFolderId });

export const deleteFolder = (id) =>
  mutate('/api/library/folders/delete', { id, mode: 'promote' });

export const movePapers = (paperIds, targetFolderId = null) =>
  mutate('/api/library/items/move', { paperIds, targetFolderId });

export const reorderItems = (folderId, orderedIds, moveIds = []) =>
  mutate('/api/library/items/reorder', { folderId, orderedIds, moveIds });

export const updateMeta = ({ id, paperIds, title, favorite }) =>
  mutate('/api/library/items/meta', { id, paperIds, title, favorite });

export function markOpened(paperId) {
  if (!paperId) return;
  const stamp = new Date().toISOString();
  const local = getCachedPaper(paperId);
  if (local) {
    local.lastOpenedAt = stamp;
    libraryState.recent = [
      local,
      ...libraryState.recent.filter((p) => p.id !== paperId),
    ].sort((a, b) => String(b.lastOpenedAt || '').localeCompare(String(a.lastOpenedAt || ''))).slice(0, 20);
    notify('opened');
  }
  api('/api/library/opened', { method: 'POST', body: { paperId } }).catch(() => {});
}

export const trashPapers = (paperIds) =>
  mutate('/api/library/trash', { paperIds }, { reason: 'trash' });

export const restorePapers = (paperIds) =>
  mutate('/api/library/restore', { paperIds }, { reason: 'restore' });

export const purgeTrash = (body) =>
  mutate('/api/library/trash/purge', body, { reason: 'purge' });

export async function listTrash() {
  return api('/api/library/trash?limit=500');
}

/* ------------------------- 标签 / 专题多归属 ------------------------- */

export const createTag = ({ name, color = '' } = {}) =>
  mutate('/api/library/tags/create', { name, color }, { reason: 'tags' });

export const updateTag = (id, { name, color } = {}) =>
  mutate('/api/library/tags/update', { id, name, color }, { reason: 'tags' });

export const deleteTag = (id) =>
  mutate('/api/library/tags/delete', { id }, { reason: 'tags' });

export const setPaperTags = (paperIds, tagIds) =>
  mutate('/api/library/tags/set', { paperIds, tagIds }, { reason: 'tags' });

export const assignTags = ({ paperIds, addTagIds = [], removeTagIds = [] }) =>
  mutate('/api/library/tags/assign', { paperIds, addTagIds, removeTagIds }, { reason: 'tags' });

// 首次激活时自动拉取；失败时保留空态并在书架展示重试入口
refresh().catch((err) => console.warn('[library] initial load failed:', err?.message || err));
