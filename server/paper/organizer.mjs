/**
 * 书架与论文库组织层：逻辑文件夹、归类移动、回收站、统一 PDF 导入与封面缓存。
 *
 * 核心边界：
 * - 文件夹是逻辑目录，移动/重命名/删除只改 SQLite 字段，绝不碰磁盘 PDF 路径；
 * - 归类字段（folder_id / sort_order / custom_title / is_favorite / deleted_at）
 *   与正文保存接口分离，归类不刷新 updated_at，自动保存也不覆盖归类；
 * - 所有多行写入走 BEGIN IMMEDIATE 事务，文件夹移动/删除前后防环并限制最大深度。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getDb, snapshotDatabase, MAX_FOLDER_DEPTH } from './db.mjs';
import { HttpError } from '../shared/http.mjs';
import {
  SUMMARY_COLUMNS,
  getPaper,
  toSummary,
  toPaper,
  pdfSha256,
  purgePaperById,
  rowSummaryById,
  savePdfBuffer,
} from './library.mjs';

const now = () => new Date().toISOString();
const folderUid = () => `f_${crypto.randomBytes(5).toString('hex')}`;
const paperUid = () => `p_${crypto.randomBytes(5).toString('hex')}`;

let rev = 1;
export const libraryRev = () => rev;
export const bumpRev = () => ++rev;

export function withTransaction(fn) {
  const conn = getDb();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(conn);
    conn.exec('COMMIT');
    bumpRev();
    return out;
  } catch (err) {
    try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

/* ------------------------------- 文件夹工具 ------------------------------- */

export function normalizeFolderId(value) {
  if (value === null || value === undefined || value === '' || value === 'root') return null;
  return String(value);
}

export function validateFolderName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) throw new HttpError(400, '文件夹名称不能为空');
  if (name.length > 80) throw new HttpError(400, '文件夹名称不能超过 80 个字符');
  if (/[\x00-\x1f\x7f/\\]/.test(name)) {
    throw new HttpError(400, '文件夹名称不能包含 /、\\ 或控制字符');
  }
  return name;
}

export function assertFolderExists(id, label = '目标文件夹') {
  const fid = normalizeFolderId(id);
  if (fid === null) return null;
  const row = getDb().prepare('SELECT * FROM paper_folders WHERE id = ?').get(fid);
  if (!row) throw new HttpError(404, `${label}不存在或已被删除`);
  return row;
}

function assertSiblingUnique(conn, parentId, name, excludeId = '') {
  const dup = conn
    .prepare(
      `SELECT id FROM paper_folders
       WHERE COALESCE(parent_id, '') = COALESCE(?, '') AND name = ? COLLATE NOCASE AND id <> ?`,
    )
    .get(parentId, name, excludeId || '');
  if (dup) throw new HttpError(409, `同一目录下已存在名为「${name}」的文件夹`);
}

/** 沿 parent_id 向上走：返回 { depth, cycle }，depth 为自身所在层（顶层为 1） */
function chainInfo(conn, id, stopAt = null) {
  let depth = 0;
  let cur = id;
  const seen = new Set();
  while (cur) {
    if (seen.has(cur)) return { depth, cycle: true, hitStop: false };
    seen.add(cur);
    if (stopAt !== null && cur === stopAt) return { depth, cycle: false, hitStop: true };
    depth += 1;
    const row = conn.prepare('SELECT parent_id FROM paper_folders WHERE id = ?').get(cur);
    if (!row) break;
    cur = row.parent_id || null;
  }
  return { depth, cycle: false, hitStop: false };
}

/** 计算以 id 为根的子树最大高度（不含 id 自身时返回子树最大额外层数） */
function subtreeExtraDepth(conn, id) {
  const kids = conn.prepare('SELECT id FROM paper_folders WHERE parent_id = ?').all(id);
  let maxExtra = 0;
  for (const k of kids) maxExtra = Math.max(maxExtra, 1 + subtreeExtraDepth(conn, k.id));
  return maxExtra;
}

function folderRowToObj(row, stats = null) {
  if (!row) return null;
  const s = stats?.get(row.id) || { directPapers: 0, childFolders: 0, totalPapers: 0 };
  return {
    id: row.id,
    name: row.name,
    parentId: row.parent_id || null,
    sortOrder: Number(row.sort_order || 0),
    paperCount: s.directPapers,
    childFolderCount: s.childFolders,
    totalPaperCount: s.totalPapers,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listFolders() {
  const rows = getDb()
    .prepare('SELECT * FROM paper_folders ORDER BY sort_order ASC, name COLLATE NOCASE ASC')
    .all();
  const paperCounts = new Map(
    getDb()
      .prepare(
        'SELECT folder_id AS fid, COUNT(*) AS n FROM papers WHERE deleted_at IS NULL AND folder_id IS NOT NULL GROUP BY folder_id',
      )
      .all()
      .map((r) => [r.fid, Number(r.n)]),
  );
  const childCounts = new Map();
  for (const r of rows) {
    const p = r.parent_id || null;
    if (p) childCounts.set(p, (childCounts.get(p) || 0) + 1);
  }
  const totalCache = new Map();
  const totalOf = (fid, guard = new Set()) => {
    if (totalCache.has(fid)) return totalCache.get(fid);
    if (guard.has(fid)) return 0;
    guard.add(fid);
    let sum = paperCounts.get(fid) || 0;
    for (const r of rows) if ((r.parent_id || null) === fid) sum += totalOf(r.id, guard);
    guard.delete(fid);
    totalCache.set(fid, sum);
    return sum;
  };
  const stats = new Map();
  for (const r of rows) {
    stats.set(r.id, {
      directPapers: paperCounts.get(r.id) || 0,
      childFolders: childCounts.get(r.id) || 0,
      totalPapers: totalOf(r.id),
    });
  }
  return rows.map((r) => folderRowToObj(r, stats));
}

export function createFolder({ name, parentId = null } = {}) {
  const clean = validateFolderName(name);
  const pid = normalizeFolderId(parentId);
  assertFolderExists(pid, '父文件夹');
  return withTransaction((conn) => {
    const depth = pid ? chainInfo(conn, pid).depth + 1 : 1;
    if (depth > MAX_FOLDER_DEPTH) throw new HttpError(400, `文件夹最多支持 ${MAX_FOLDER_DEPTH} 层嵌套`);
    assertSiblingUnique(conn, pid, clean);
    const maxOrder = Number(
      conn
        .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM paper_folders WHERE parent_id IS ?')
        .get(pid)?.m || 0,
    );
    const id = folderUid();
    const stamp = now();
    conn
      .prepare(
        'INSERT INTO paper_folders (id, parent_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, pid, clean, maxOrder + 1024, stamp, stamp);
    return { ok: true, folder: folderRowToObj(conn.prepare('SELECT * FROM paper_folders WHERE id = ?').get(id)), rev };
  });
}

export function updateFolder({ id, name, parentId } = {}) {
  const fid = String(id || '');
  if (!fid) throw new HttpError(400, '缺少文件夹 id');
  const targetName = name !== undefined ? validateFolderName(name) : undefined;
  const hasParent = parentId !== undefined;
  const targetParent = hasParent ? normalizeFolderId(parentId) : undefined;
  if (hasParent && targetParent === fid) throw new HttpError(400, '不能把文件夹移动到它自己里面');
  if (hasParent) assertFolderExists(targetParent, '目标文件夹');

  return withTransaction((conn) => {
    const row = conn.prepare('SELECT * FROM paper_folders WHERE id = ?').get(fid);
    if (!row) throw new HttpError(404, '文件夹不存在或已被删除');
    const nextParent = hasParent ? targetParent : (row.parent_id || null);
    const nextName = targetName !== undefined ? targetName : row.name;

    if (nextParent !== (row.parent_id || null)) {
      if (nextParent) {
        assertFolderExists(nextParent, '目标文件夹');
        const check = chainInfo(conn, nextParent, fid);
        if (check.hitStop || check.cycle) {
          throw new HttpError(400, '不能把文件夹移动到它自己或它的子文件夹里');
        }
        const newDepth = chainInfo(conn, nextParent).depth + 1;
        const totalHeight = newDepth + subtreeExtraDepth(conn, fid);
        if (totalHeight > MAX_FOLDER_DEPTH) {
          throw new HttpError(400, `移动后文件夹层级将超过 ${MAX_FOLDER_DEPTH} 层`);
        }
      }
    }
    if (nextName !== row.name || nextParent !== (row.parent_id || null)) {
      assertSiblingUnique(conn, nextParent, nextName, fid);
    }
    const nextOrder =
      nextParent !== (row.parent_id || null)
        ? Number(
            conn
              .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM paper_folders WHERE parent_id IS ?')
              .get(nextParent)?.m || 0,
          ) + 1024
        : row.sort_order;
    conn
      .prepare('UPDATE paper_folders SET name = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?')
      .run(nextName, nextParent, nextOrder, now(), fid);
    return {
      ok: true,
      folder: folderRowToObj(conn.prepare('SELECT * FROM paper_folders WHERE id = ?').get(fid)),
      rev,
    };
  });
}

export const moveFolder = ({ folderId, targetFolderId } = {}) =>
  updateFolder({ id: folderId, parentId: normalizeFolderId(targetFolderId) });

/** 删除文件夹（默认 promote）：直属论文与子文件夹上移到被删文件夹的上一级，绝不删除论文 */
export function deleteFolder({ id, mode = 'promote' } = {}) {
  if (mode !== 'promote') throw new HttpError(400, '仅支持保留内容上移（promote）的删除方式');
  const fid = String(id || '');
  return withTransaction((conn) => {
    const row = conn.prepare('SELECT * FROM paper_folders WHERE id = ?').get(fid);
    if (!row) throw new HttpError(404, '文件夹不存在或已被删除');
    const destParent = row.parent_id || null;
    const stamp = now();
    const papers = conn.prepare('SELECT id FROM papers WHERE folder_id = ?').all(fid).map((r) => r.id);
    const childFolders = conn.prepare('SELECT * FROM paper_folders WHERE parent_id = ? ORDER BY sort_order ASC').all(fid);

    let sortCursor = Number(
      conn.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM papers WHERE folder_id IS ? AND deleted_at IS NULL').get(destParent)?.m || 0,
    );
    const upPaper = conn.prepare('UPDATE papers SET folder_id = ?, sort_order = ? WHERE id = ?');
    for (const pid of papers) {
      sortCursor += 1024;
      upPaper.run(destParent, sortCursor, pid);
    }

    let folderSort = Number(
      conn.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM paper_folders WHERE parent_id IS ?').get(destParent)?.m || 0,
    );
    const upFolder = conn.prepare('UPDATE paper_folders SET parent_id = ?, name = ?, sort_order = ?, updated_at = ? WHERE id = ?');
    const renamed = [];
    for (const child of childFolders) {
      folderSort += 1024;
      // 同级不允许重名时自动加后缀并告知前端
      let name = child.name;
      let candidate = name;
      let n = 1;
      while (
        conn
          .prepare(
            "SELECT 1 FROM paper_folders WHERE COALESCE(parent_id, '') = COALESCE(?, '') AND name = ? COLLATE NOCASE AND id <> ?",
          )
          .get(destParent, candidate, child.id)
      ) {
        n += 1;
        candidate = `${child.name} (${n})`;
        if (n > 99) break;
      }
      if (candidate !== name) {
        renamed.push({ id: child.id, from: name, to: candidate });
        name = candidate;
      }
      upFolder.run(destParent, name, folderSort, stamp, child.id);
    }

    conn.prepare('DELETE FROM paper_folders WHERE id = ?').run(fid);
    return {
      ok: true,
      id: fid,
      promotedPapers: papers.length,
      promotedFolders: childFolders.length,
      targetFolderId: destParent,
      renamed,
      rev,
    };
  });
}

/* ------------------------------ 论文归类与元数据 ----------------------------- */

function nextPaperSortBase(conn, targetFolderId) {
  return Number(
    conn
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM papers WHERE folder_id IS ? AND deleted_at IS NULL')
      .get(targetFolderId)?.m || 0,
  );
}

export function movePapers({ paperIds, targetFolderId } = {}) {
  if (!Array.isArray(paperIds) || !paperIds.length) throw new HttpError(400, '缺少要移动的论文 id');
  const ids = [...new Set(paperIds.map((x) => String(x || '')).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, '缺少要移动的论文 id');
  const fid = normalizeFolderId(targetFolderId);
  assertFolderExists(fid);

  return withTransaction((conn) => {
    const rows = ids.map(
      (id) => conn.prepare('SELECT id, folder_id, deleted_at FROM papers WHERE id = ?').get(id) || null,
    );
    const missingIdx = rows.findIndex((r) => !r);
    if (missingIdx >= 0) {
      throw new HttpError(404, `论文不存在：${ids[missingIdx]}（整批未移动）`);
    }
    const trashed = ids.filter((_, i) => rows[i].deleted_at);
    if (trashed.length) throw new HttpError(409, '回收站中的论文请先恢复再移动归类');

    let sortCursor = nextPaperSortBase(conn, fid);
    const update = conn.prepare(
      'UPDATE papers SET folder_id = ?, sort_order = ? WHERE id = ? AND folder_id IS NOT ?',
    );
    let moved = 0;
    ids.forEach((id, i) => {
      if (rows[i].folder_id !== fid) {
        sortCursor += 1024;
        const res = update.run(fid, sortCursor, id, fid);
        moved += res.changes || 0;
      }
    });
    return { ok: true, moved, targetFolderId: fid, rev };
  });
}

/**
 * 手动插位排序：
 * - orderedIds 给出目标层级完整顺序，重新分配 1024 步长，绝不修改 updated_at；
 * - moveIds 指定本次允许跨目录拖入的论文 id（其余 id 必须已经在该目录，否则整批回滚）。
 */
export function reorderItems({ folderId = null, orderedIds = [], moveIds = [] } = {}) {
  const fid = normalizeFolderId(folderId);
  assertFolderExists(fid);
  if (!Array.isArray(orderedIds) || !orderedIds.length) throw new HttpError(400, '缺少排序 id 列表');
  const ids = [...new Set(orderedIds.map((x) => String(x || '')).filter(Boolean))];
  const moveSet = new Set((Array.isArray(moveIds) ? moveIds : []).map(String));
  return withTransaction((conn) => {
    const select = conn.prepare('SELECT id, folder_id, deleted_at FROM papers WHERE id = ?');
    const rows = ids.map((id) => select.get(id));
    ids.forEach((id, i) => {
      const r = rows[i];
      if (!r) throw new HttpError(404, `论文不存在：${id}（排序已回滚）`);
      if (r.deleted_at) throw new HttpError(409, `论文 ${id} 在回收站中，不能参与排序`);
      if ((r.folder_id || null) !== fid && !moveSet.has(id)) {
        throw new HttpError(400, `论文 ${id} 不在指定层级，排序已回滚`);
      }
    });
    const stmt = conn.prepare('UPDATE papers SET folder_id = ?, sort_order = ? WHERE id = ?');
    ids.forEach((id, idx) => stmt.run(fid, (idx + 1) * 1024, id));
    return { ok: true, moved: ids.filter((id, i) => (rows[i].folder_id || null) !== fid).length, targetFolderId: fid, rev };
  });
}

export function updatePaperMeta({ id, paperIds, title, favorite } = {}) {
  const ids = Array.isArray(paperIds) && paperIds.length ? paperIds : id ? [id] : [];
  const cleanIds = [...new Set(ids.map((x) => String(x || '')).filter(Boolean))];
  if (!cleanIds.length) throw new HttpError(400, '缺少论文 id');
  const cleanTitle = title !== undefined ? String(title || '').trim().slice(0, 300) : undefined;
  const fav = favorite !== undefined ? (favorite ? 1 : 0) : undefined;
  if (cleanTitle === undefined && fav === undefined) throw new HttpError(400, '没有要修改的元数据');

  return withTransaction((conn) => {
    for (const pid of cleanIds) {
      if (!conn.prepare('SELECT 1 FROM papers WHERE id = ?').get(pid)) {
        throw new HttpError(404, `论文不存在：${pid}`);
      }
      if (cleanTitle !== undefined) {
        conn.prepare('UPDATE papers SET custom_title = ? WHERE id = ?').run(cleanTitle, pid);
      }
      if (fav !== undefined) {
        conn.prepare('UPDATE papers SET is_favorite = ? WHERE id = ?').run(fav, pid);
      }
    }
    return { ok: true, papers: cleanIds.map((pid) => rowSummaryById(pid)), rev };
  });
}

export function markOpened(paperId) {
  if (!paperId) throw new HttpError(400, '缺少 paperId');
  const stamp = now();
  getDb()
    .prepare('UPDATE papers SET last_opened_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(stamp, String(paperId));
  return { ok: true, paperId: String(paperId), lastOpenedAt: stamp, rev };
}

/* --------------------------------- 回收站 -------------------------------- */

export function trashPapers(input) {
  const list = Array.isArray(input) ? input : input?.paperIds;
  const ids = Array.isArray(list) ? [...new Set(list.map(String).filter(Boolean))] : [];
  if (!ids.length) throw new HttpError(400, '缺少要移入回收站的论文 id');
  return withTransaction((conn) => {
    const stmt = conn.prepare('UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL');
    let count = 0;
    for (const id of ids) count += stmt.run(now(), id).changes || 0;
    return { ok: true, trashed: count, paperIds: ids, rev };
  });
}

export function restorePapers(input) {
  const list = Array.isArray(input) ? input : input?.paperIds;
  const ids = Array.isArray(list) ? [...new Set(list.map(String).filter(Boolean))] : [];
  if (!ids.length) throw new HttpError(400, '缺少要恢复的论文 id');
  return withTransaction((conn) => {
    let restored = 0;
    let restoredToRoot = 0;
    const sortMap = new Map();
    for (const id of ids) {
      const row = conn.prepare('SELECT folder_id, deleted_at FROM papers WHERE id = ?').get(id);
      if (!row || !row.deleted_at) continue;
      let fid = row.folder_id || null;
      if (fid) {
        const folder = conn.prepare('SELECT id FROM paper_folders WHERE id = ?').get(fid);
        if (!folder) {
          fid = null;
          restoredToRoot += 1;
        }
      }
      if (!sortMap.has(fid)) {
        sortMap.set(fid, nextPaperSortBase(conn, fid));
      }
      const nextSort = sortMap.get(fid) + 1024;
      sortMap.set(fid, nextSort);
      conn.prepare('UPDATE papers SET deleted_at = NULL, folder_id = ?, sort_order = ? WHERE id = ?').run(fid, nextSort, id);
      restored += 1;
    }
    return { ok: true, restored, restoredToRoot, paperIds: ids, rev };
  });
}

export function listTrash({ limit = 200, cursor = 0 } = {}) {
  const off = Math.max(0, Number(cursor) || 0);
  const lim = Math.min(1000, Math.max(1, Number(limit) || 200));
  const total = Number(
    getDb().prepare('SELECT COUNT(*) AS n FROM papers WHERE deleted_at IS NOT NULL').get()?.n || 0,
  );
  const rows = getDb()
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM papers WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ? OFFSET ?`)
    .all(lim, off);
  return {
    ok: true,
    papers: rows.map(toSummary),
    total,
    nextCursor: off + rows.length < total ? String(off + rows.length) : '',
    rev: libraryRev(),
  };
}

export function purgeTrash({ paperIds, olderThanDays } = {}) {
  let where = 'deleted_at IS NOT NULL';
  const params = [];
  if (Array.isArray(paperIds) && paperIds.length) {
    where += ` AND id IN (${paperIds.map(() => '?').join(',')})`;
    params.push(...paperIds.map(String));
  } else if (olderThanDays !== undefined) {
    const days = Number(olderThanDays);
    if (!Number.isFinite(days) || days < 0) throw new HttpError(400, 'olderThanDays 不合法');
    const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
    where += ' AND deleted_at < ?';
    params.push(cutoff);
  } else {
    throw new HttpError(400, '请指定要彻底删除的 paperIds 或 olderThanDays');
  }

  // 彻底删除不可撤销：先做一次数据库快照（失败不阻断，但响应中明确告知）
  let snapshot = '';
  try {
    snapshot = snapshotDatabase('before-purge');
  } catch (err) {
    console.warn('[library] purge 快照失败，继续执行：', err?.message || err);
  }

  const targets = getDb().prepare(`SELECT id FROM papers WHERE ${where}`).all(...params).map((r) => r.id);
  let deleted = 0;
  withTransaction((conn) => {
    for (const id of targets) {
      const row = conn.prepare('SELECT pdf_hash FROM papers WHERE id = ? AND deleted_at IS NOT NULL').get(id);
      if (!row) continue;
      purgePaperById(id);
      deleted += 1;
    }
    // 顺带清理不再被任何论文引用的封面缓存
    conn
      .prepare('DELETE FROM paper_covers WHERE pdf_hash NOT IN (SELECT DISTINCT pdf_hash FROM papers WHERE pdf_hash <> ?)')
      .run('');
  });
  return { ok: true, deleted, snapshot: snapshot ? path.basename(snapshot) : '', rev };
}

/* ------------------------------ 查询：树与目录 ------------------------------ */

const SORT_SQL = {
  manual: 'sort_order ASC, updated_at DESC, id ASC',
  updatedAt: 'updated_at DESC, id ASC',
  lastOpenedAt: "CASE WHEN last_opened_at = '' THEN 1 ELSE 0 END, last_opened_at DESC, updated_at DESC",
  title: "CASE WHEN custom_title <> '' THEN custom_title ELSE title END COLLATE NOCASE ASC",
  createdAt: 'created_at DESC, id ASC',
  pages: 'pages DESC, updated_at DESC',
};

export function folderPathSegments(folderId) {
  const fid = normalizeFolderId(folderId);
  if (!fid) return [];
  const all = listFolders();
  const byId = new Map(all.map((f) => [f.id, f]));
  const out = [];
  let cur = byId.get(fid) || null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift({ id: cur.id, name: cur.name });
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return out;
}

export function folderPathString(folderId) {
  const segs = folderPathSegments(folderId);
  return segs.length ? segs.map((s) => s.name).join(' / ') : '顶层书架';
}

export function getTree({ limit = 2000, cursor = '' } = {}) {
  const off = Math.max(0, Number(cursor) || 0);
  const lim = Math.min(5000, Math.max(1, Number(limit) || 2000));
  const conn = getDb();
  const total = Number(conn.prepare('SELECT COUNT(*) AS n FROM papers WHERE deleted_at IS NULL').get()?.n || 0);
  const rows = conn
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM papers WHERE deleted_at IS NULL ORDER BY sort_order ASC, updated_at DESC, id ASC LIMIT ? OFFSET ?`)
    .all(lim, off);
  const recentRows = conn
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM papers
       WHERE deleted_at IS NULL AND last_opened_at <> '' ORDER BY last_opened_at DESC LIMIT 20`,
    )
    .all();
  const trashTotal = Number(
    conn.prepare('SELECT COUNT(*) AS n FROM papers WHERE deleted_at IS NOT NULL').get()?.n || 0,
  );
  return {
    ok: true,
    folders: listFolders(),
    papers: rows.map(toSummary),
    total,
    nextCursor: off + rows.length < total ? String(off + rows.length) : '',
    recent: recentRows.map(toSummary),
    trashTotal,
    rev: libraryRev(),
  };
}

export function getItems({
  folderId = 'root',
  q = '',
  scope = 'folder',
  sort = 'manual',
  status = '',
  limit = 200,
  cursor = '',
} = {}) {
  const fid = folderId === 'all' ? 'all' : normalizeFolderId(folderId);
  const query = String(q || '').trim();
  const globalScope = scope === 'all' || fid === 'all' || Boolean(query);
  const conn = getDb();
  const clauses = ['deleted_at IS NULL'];
  const params = [];
  if (!globalScope) {
    clauses.push('folder_id IS ?');
    params.push(fid);
  }
  if (query) {
    clauses.push(
      "(title LIKE ? OR custom_title LIKE ? OR source LIKE ? OR pdf_path LIKE ? OR folder_id IN (SELECT id FROM paper_folders WHERE name LIKE ?))",
    );
    const like = `%${query}%`;
    params.push(like, like, like, like, like);
  }
  if (status === 'favorite') clauses.push('is_favorite = 1');
  else if (status === 'noPdf') clauses.push('has_pdf = 0');
  else if (status === 'reading') clauses.push('length(trim(reading_md)) > 0');
  else if (status === 'translated') clauses.push('tr_count > 0');

  const order = SORT_SQL[sort] || SORT_SQL.manual;
  const where = clauses.join(' AND ');
  const total = Number(conn.prepare(`SELECT COUNT(*) AS n FROM papers WHERE ${where}`).get(...params)?.n || 0);
  const off = Math.max(0, Number(cursor) || 0);
  const lim = Math.min(500, Math.max(1, Number(limit) || 200));
  const rows = conn
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM papers WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...params, lim, off);

  let folders = [];
  if (!globalScope && fid !== 'all') {
    folders = listFolders().filter((f) => f.parentId === fid);
  }
  const breadcrumbs = fid !== 'all' ? [{ id: null, name: '书架' }, ...folderPathSegments(fid)] : [{ id: null, name: '书架' }];
  return {
    ok: true,
    folderId: fid === 'all' ? null : fid,
    all: fid === 'all',
    breadcrumbs,
    folders,
    papers: rows.map(toSummary),
    total,
    nextCursor: off + rows.length < total ? String(off + rows.length) : '',
    rev: libraryRev(),
  };
}

/* ------------------------------ 统一导入 PDF ------------------------------ */

function isPdfBytes(buf) {
  if (!buf || buf.length < 5) return false;
  return buf.subarray(0, 1024).includes(Buffer.from('%PDF-'));
}

export function precheckPdf({ sha256, targetFolderId = null } = {}) {
  const hash = String(sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new HttpError(400, 'sha256 格式不正确');
  const fid = normalizeFolderId(targetFolderId);
  assertFolderExists(fid);
  const active = getDb().prepare('SELECT * FROM papers WHERE pdf_hash = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1').get(hash);
  const trashed = active
    ? null
    : getDb().prepare('SELECT * FROM papers WHERE pdf_hash = ? AND deleted_at IS NOT NULL ORDER BY updated_at DESC LIMIT 1').get(hash);
  const hit = active || trashed;
  if (!hit) return { ok: true, found: false, inTrash: false, targetFolderId: fid, rev: libraryRev() };
  const paper = toPaper(hit);
  return {
    ok: true,
    found: true,
    inTrash: !active,
    paper: rowSummaryById(hit.id),
    fullPaper: paper,
    folderId: paper.folderId || null,
    folderPath: folderPathString(paper.folderId),
    targetFolderId: fid,
    inTargetFolder: (paper.folderId || null) === fid,
    rev: libraryRev(),
  };
}

/**
 * 统一 PDF 导入：
 * - 服务端计算真实 SHA-256，按哈希复用已有论文（保留原 id 与译文/精读/分段成果）；
 * - onDuplicate: 'keep'（默认不动位置）/ 'move'（移到目标位置）/ 'restore'（恢复到原目录或顶层书架）；
 * - 命中回收站记录且 onDuplicate='keep' 时返回 inTrash=true 由前端确认恢复，不静默新建副本；
 * - targetPaperId 用于“给无 PDF 的已有记录补传 PDF”，不新建记录；若哈希属于另一篇则返回 409。
 */
export async function importPdfBytes(buffer, {
  name = 'document.pdf',
  targetFolderId = null,
  onDuplicate = 'keep',
  targetPaperId = '',
  restoreTrash = false,
} = {}) {
  if (!buffer || !buffer.length) throw new HttpError(400, '没有收到 PDF 数据');
  if (!isPdfBytes(buffer)) throw new HttpError(400, '文件内容不是有效的 PDF');
  const safeName = String(name || 'document.pdf').slice(0, 255);
  const fid = normalizeFolderId(targetFolderId);
  assertFolderExists(fid);
  const sha256 = pdfSha256(buffer);

  // 补传到指定论文：先校验冲突（哈希不能属于另一篇已存在的论文）
  if (targetPaperId) {
    const target = getPaper(String(targetPaperId));
    if (!target) throw new HttpError(404, '要补传 PDF 的目标论文不存在');
    const owner = getDb().prepare('SELECT id, deleted_at FROM papers WHERE pdf_hash = ? LIMIT 1').get(sha256);
    if (owner && owner.id !== target.id && !owner.deleted_at) {
      throw new HttpError(409, `这份 PDF 已在书架中（另一篇记录 ${owner.id}），请直接打开已有记录`);
    }
    if (target.deletedAt) restorePapers([target.id]);
    savePdfBuffer(target.id, buffer, { name: safeName, hash: sha256 });
    if (fid !== (target.folderId || null) && onDuplicate === 'move') {
      movePapers({ paperIds: [target.id], targetFolderId: fid });
    }
    return {
      ok: true,
      reused: true,
      attached: true,
      paperId: target.id,
      paper: getPaper(target.id),
      sha256,
      folderId: rowSummaryById(target.id)?.folderId || null,
      locationChanged: false,
      rev: libraryRev(),
    };
  }

  const activeHit = getDb().prepare('SELECT id, folder_id, has_pdf FROM papers WHERE pdf_hash = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1').get(sha256);
  if (activeHit) {
    let locationChanged = false;
    if (onDuplicate === 'move' && (activeHit.folder_id || null) !== fid) {
      movePapers({ paperIds: [activeHit.id], targetFolderId: fid });
      locationChanged = true;
    }
    const row = getDb().prepare('SELECT pdf_path, has_pdf FROM papers WHERE id = ?').get(activeHit.id);
    if (!row.has_pdf || !row.pdf_path || !fs.existsSync(row.pdf_path)) {
      savePdfBuffer(activeHit.id, buffer, { name: safeName, hash: sha256 });
    }
    return {
      ok: true,
      reused: true,
      paperId: activeHit.id,
      paper: getPaper(activeHit.id),
      sha256,
      folderId: rowSummaryById(activeHit.id)?.folderId || null,
      targetFolderId: fid,
      locationChanged,
      rev: libraryRev(),
    };
  }

  const trashedHit = getDb().prepare('SELECT id FROM papers WHERE pdf_hash = ? AND deleted_at IS NOT NULL ORDER BY updated_at DESC LIMIT 1').get(sha256);
  if (trashedHit) {
    const orig = rowSummaryById(trashedHit.id);
    if (restoreTrash || onDuplicate === 'restore' || onDuplicate === 'move') {
      restorePapers([trashedHit.id]);
      const afterRestore = rowSummaryById(trashedHit.id);
      if (onDuplicate === 'move' && (afterRestore?.folderId || null) !== fid) {
        movePapers({ paperIds: [trashedHit.id], targetFolderId: fid });
      }
      return {
        ok: true,
        reused: true,
        restored: true,
        paperId: trashedHit.id,
        paper: getPaper(trashedHit.id),
        sha256,
        folderId: rowSummaryById(trashedHit.id)?.folderId || null,
        locationChanged: false,
        rev: libraryRev(),
      };
    }
    void orig;
    return {
      ok: true,
      reused: true,
      inTrash: true,
      paperId: trashedHit.id,
      paper: getPaper(trashedHit.id),
      sha256,
      folderId: orig?.folderId || null,
      folderPath: folderPathString(orig?.folderId),
      targetFolderId: fid,
      rev: libraryRev(),
    };
  }

  // 全新论文：在同一事务内建记录 + 分配文件夹内初始序号，随后写 PDF 文件
  const created = withTransaction((conn) => {
    const id = paperUid();
    const stamp = now();
    const sortOrder = nextPaperSortBase(conn, fid) + 1024;
    const baseTitle = safeName.replace(/\.pdf$/i, '').slice(0, 300) || '未命名论文';
    conn
      .prepare(
        `INSERT INTO papers (id, title, source, kind, text, chars, folder_id, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 'pdf', '', 0, ?, ?, ?, ?)`,
      )
      .run(id, baseTitle, safeName, fid, sortOrder, stamp, stamp);
    return id;
  });
  try {
    savePdfBuffer(created, buffer, { name: safeName, hash: sha256 });
  } catch (err) {
    getDb().prepare('DELETE FROM papers WHERE id = ?').run(created);
    throw err;
  }
  return {
    ok: true,
    reused: false,
    paperId: created,
    paper: getPaper(created),
    sha256,
    folderId: fid,
    targetFolderId: fid,
    locationChanged: false,
    rev: libraryRev(),
  };
}

/* ------------------------------ 封面缓存与回填 ----------------------------- */

export function getCover(hash) {
  const key = String(hash || '').trim();
  if (!key) return null;
  return getDb().prepare('SELECT pdf_hash, mime, data, width, height FROM paper_covers WHERE pdf_hash = ?').get(key) || null;
}

export function saveCover(hash, buffer, { mime = 'image/webp', width = 0, height = 0 } = {}) {
  const key = String(hash || '').trim();
  if (!key) throw new HttpError(400, '缺少 pdf_hash');
  if (!buffer || !buffer.length || buffer.length > 8 * 1024 * 1024) throw new HttpError(400, '封面图片为空或过大');
  const safeMime = String(mime || 'image/webp').startsWith('image/') ? String(mime) : 'image/webp';
  getDb()
    .prepare(
      `INSERT INTO paper_covers (pdf_hash, mime, data, width, height, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(pdf_hash) DO UPDATE SET mime = excluded.mime, data = excluded.data,
         width = excluded.width, height = excluded.height, updated_at = excluded.updated_at`,
    )
    .run(key, safeMime, buffer, Number(width) || 0, Number(height) || 0, Date.now());
  return { ok: true };
}

/** 后台分批回填存量 PDF 的 SHA-256 与 block_count；绝不自动合并重复论文 */
export function backfillPdfHashes(batchSize = 30) {
  const rows = getDb()
    .prepare("SELECT id, pdf_path, block_count, blocks_json FROM papers WHERE pdf_hash = '' OR block_count IS NULL LIMIT ?")
    .all(Math.max(1, batchSize));
  let done = 0;
  for (const row of rows) {
    if (!row.pdf_path || !fs.existsSync(row.pdf_path)) {
      getDb().prepare('UPDATE papers SET has_pdf = 0 WHERE id = ?').run(row.id);
      continue;
    }
    try {
      const buf = fs.readFileSync(row.pdf_path);
      const hash = pdfSha256(buf);
      getDb().prepare('UPDATE papers SET pdf_hash = ?, has_pdf = 1 WHERE id = ? AND pdf_hash = ?').run(hash, row.id, '');
      done += 1;
    } catch {
      /* 文件被占用或损坏：跳过留待下轮 */
    }
  }
  const remaining = Number(getDb().prepare("SELECT COUNT(*) AS n FROM papers WHERE pdf_hash = '' AND pdf_path <> ''").get()?.n || 0);
  return { done, remaining };
}

/** 启动时核对一次 has_pdf 与磁盘文件实际存在性（不修改 updated_at） */
export function reconcilePdfFlags() {
  const rows = getDb().prepare("SELECT id, pdf_path, has_pdf FROM papers WHERE pdf_path <> '' OR has_pdf = 1").all();
  const fix = getDb().prepare('UPDATE papers SET has_pdf = ? WHERE id = ?');
  let fixed = 0;
  for (const row of rows) {
    const exists = Boolean(row.pdf_path) && fs.existsSync(row.pdf_path);
    if ((exists ? 1 : 0) !== Number(row.has_pdf || 0)) {
      fix.run(exists ? 1 : 0, row.id);
      fixed += 1;
    }
  }
  return { fixed, checked: rows.length };
}
