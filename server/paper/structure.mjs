/**
 * 目录结构清单导出 / 导入：
 * - 用「路径层级」描述文件夹（如 `RAG / 检索`），跨机器不依赖本机 folder id；
 * - 论文归属用 SHA-256 → 记录 id → 规范化标题 的顺序匹配，找不到本机论文只列入 unmatched，绝不建空记录；
 * - 导入是非破坏合并：只新建缺失文件夹、复用同名文件夹、按清单移动论文位置、并集添加标签与收藏，
 *   绝不删除或清空本机已有文件夹/论文；归类变更不改 updated_at；
 * - dryRun=true 时在事务内完整推演后主动回滚，返回与真实执行一致的统计。
 */
import crypto from 'node:crypto';

import { getDb, snapshotDatabase, MAX_FOLDER_DEPTH } from './db.mjs';
import { HttpError } from '../shared/http.mjs';
import { toSummary } from './library.mjs';
import { validateFolderName, withTransaction } from './organizer.mjs';
import { ensureTag, validateTagName } from './tags.mjs';
import { normalizeTitleForDup } from './merge.mjs';

export const STRUCTURE_FORMAT = 'paperlens-library-structure';
export const STRUCTURE_VERSION = 1;

const now = () => new Date().toISOString();

function cleanPathString(raw) {
  return String(raw || '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' / ');
}

function pathKey(raw) {
  return String(raw || '')
    .split(' / ')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .join(' / ');
}

export function buildStructureManifest({ includePapers = true } = {}) {
  const db = getDb();
  const folderRows = db.prepare('SELECT * FROM paper_folders ORDER BY sort_order ASC, name COLLATE NOCASE ASC').all();
  const byId = new Map(folderRows.map((r) => [r.id, r]));
  const pathOf = (fid) => {
    const parts = [];
    let cur = fid ? byId.get(fid) : null;
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      parts.unshift(cur.name);
      cur = cur.parent_id ? byId.get(cur.parent_id) : null;
    }
    return parts.join(' / ');
  };

  const folders = folderRows
    .map((r) => ({
      path: pathOf(r.id),
      name: r.name,
      parentPath: r.parent_id ? pathOf(r.parent_id) : '',
      depth: pathOf(r.id).split(' / ').filter(Boolean).length,
      sortOrder: Number(r.sort_order || 0),
    }))
    .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path, 'zh-CN'))
    .map(({ path, name, parentPath, sortOrder }) => ({ path, name, parentPath, sortOrder }));

  const tagRows = db.prepare('SELECT id, name, color FROM paper_tags ORDER BY name COLLATE NOCASE ASC').all();
  const tags = tagRows.map((t) => ({ name: t.name, color: t.color || '' }));
  const tagNamesById = new Map(tagRows.map((t) => [t.id, t.name]));

  let assignments = [];
  if (includePapers) {
    const paperRows = db.prepare('SELECT * FROM papers WHERE deleted_at IS NULL ORDER BY sort_order ASC, updated_at DESC').all();
    const linkRows = db.prepare('SELECT paper_id, tag_id FROM paper_tag_links').all();
    const tagNamesByPaper = new Map();
    for (const l of linkRows) {
      const name = tagNamesById.get(l.tag_id);
      if (!name) continue;
      if (!tagNamesByPaper.has(l.paper_id)) tagNamesByPaper.set(l.paper_id, []);
      tagNamesByPaper.get(l.paper_id).push(name);
    }
    assignments = paperRows.map((r) => {
      const s = toSummary(r);
      return {
        id: s.id,
        hash: s.pdfHash || '',
        title: s.title,
        rawTitle: s.rawTitle || '',
        folderPath: s.folderId ? pathOf(s.folderId) : '',
        tags: tagNamesByPaper.get(s.id) || [],
        favorite: Boolean(s.favorite),
        sortOrder: s.sortOrder,
      };
    });
  }

  return {
    format: STRUCTURE_FORMAT,
    version: STRUCTURE_VERSION,
    exportedAt: now(),
    stats: { folders: folders.length, tags: tags.length, papers: assignments.length },
    folders,
    tags,
    assignments,
  };
}

function normalizeManifestFolders(manifest) {
  const rawFolders = Array.isArray(manifest.folders) ? manifest.folders : [];
  const byPathKey = new Map();
  for (const item of rawFolders) {
    const path = cleanPathString(item?.path || item?.name || '');
    if (!path) continue;
    const segments = path.split(' / ');
    for (const seg of segments) validateFolderName(seg);
    if (segments.length > MAX_FOLDER_DEPTH) {
      throw new HttpError(400, `目录清单里「${path}」超过 ${MAX_FOLDER_DEPTH} 层嵌套上限`);
    }
    byPathKey.set(pathKey(path), { path, segments });
  }
  return [...byPathKey.values()].sort((a, b) => a.segments.length - b.segments.length);
}

class DryRunRollback extends Error {
  constructor(result) {
    super('dry-run rollback');
    this.result = result;
  }
}

export function importStructureManifest(body = {}) {
  const manifest = body.manifest || body;
  if (!manifest || typeof manifest !== 'object') throw new HttpError(400, '缺少清单 JSON');
  if (manifest.format && manifest.format !== STRUCTURE_FORMAT) {
    throw new HttpError(400, '这不是 PaperLens 目录结构清单（format 不匹配）');
  }
  if (Number(manifest.version || 1) > STRUCTURE_VERSION) {
    throw new HttpError(400, '清单版本高于当前软件支持的版本，请先升级 PaperLens');
  }

  const dryRun = Boolean(body.dryRun);
  const applyAssignments = body.applyAssignments !== false;
  const applyTags = body.applyTags !== false;
  const applyFavorite = body.applyFavorite !== false;
  const createFolders = body.createFolders !== false;

  const manifestFolders = normalizeManifestFolders(manifest);
  const manifestTags = Array.isArray(manifest.tags) ? manifest.tags : [];
  const assignments = Array.isArray(manifest.assignments) ? manifest.assignments : [];

  if (!dryRun) snapshotDatabase('before-structure-import');

  try {
    const out = withTransaction((conn) => {
      const allFolderRows = conn.prepare('SELECT * FROM paper_folders').all();
      // 建立 (parentKey, nameLower) -> 现有目录行 索引（随新建实时更新）
      const existingByParentAndName = new Map();
      const keyOf = (pid, name) => `${pid || ''}::${String(name).toLowerCase()}`;
      for (const r of allFolderRows) existingByParentAndName.set(keyOf(r.parent_id || null, r.name), r);

      const idToPath = new Map();
      const resolveExistingPath = (id) => {
        if (!id) return '';
        if (idToPath.has(id)) return idToPath.get(id);
        const r = allFolderRows.find((x) => x.id === id);
        if (!r) return '';
        const p = resolveExistingPath(r.parent_id || null);
        const full = p ? `${p} / ${r.name}` : r.name;
        idToPath.set(id, full);
        return full;
      };
      for (const r of allFolderRows) resolveExistingPath(r.id);
      const pathIdMap = new Map([['', null]]);
      const preExistingFolderIds = new Set(allFolderRows.map((r) => r.id));

      let createdFolders = 0;
      const insertFolder = conn.prepare(
        'INSERT INTO paper_folders (id, parent_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const sortCursors = new Map();
      const nextSort = (pid) => {
        if (!sortCursors.has(pid)) {
          sortCursors.set(pid, Number(conn.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM papers WHERE folder_id IS ? AND deleted_at IS NULL').get(pid)?.m || 0));
        }
        const v = sortCursors.get(pid) + 1024;
        sortCursors.set(pid, v);
        return v;
      };
      const folderSortCursor = new Map();
      const nextFolderSort = (pid) => {
        if (!folderSortCursor.has(pid)) {
          folderSortCursor.set(pid, Number(conn.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM paper_folders WHERE parent_id IS ?').get(pid)?.m || 0));
        }
        const v = folderSortCursor.get(pid) + 1024;
        folderSortCursor.set(pid, v);
        return v;
      };

      for (const f of manifestFolders) {
        // 逐级走目录路径：已有同名目录复用，缺失才新建
        let parentId = null;
        let curPath = '';
        for (const seg of f.segments) {
          curPath = curPath ? `${curPath} / ${seg}` : seg;
          const pk = keyOf(parentId, seg);
          let row = existingByParentAndName.get(pk);
          if (row) {
            parentId = row.id;
          } else {
            if (!createFolders) throw new HttpError(404, `目录「${curPath}」不存在且未开启自动创建`);
            const id = `f_${crypto.randomBytes(5).toString('hex')}`;
            const stamp = now();
            insertFolder.run(id, parentId, seg, nextFolderSort(parentId), stamp, stamp);
            row = { id, parent_id: parentId, name: seg };
            existingByParentAndName.set(pk, row);
            allFolderRows.push(row);
            createdFolders += 1;
            parentId = id;
          }
        }
        pathIdMap.set(pathKey(f.path), parentId);
      }
      // reused = 清单里映射到本机导入前已存在目录的文件夹数
      const manifestUniqueCount = manifestFolders.length;
      const reusedFolders = manifestFolders.filter((f) => preExistingFolderIds.has(pathIdMap.get(pathKey(f.path)))).length;

      // 匹配本机论文：SHA-256 → 同 id（哈希兼容时）→ 规范化标题
      const localPapers = conn.prepare('SELECT id, title, custom_title, pdf_hash, folder_id, is_favorite FROM papers WHERE deleted_at IS NULL').all();
      const byHash = new Map();
      const byId = new Map();
      const byTitle = new Map();
      for (const p of localPapers) {
        byId.set(p.id, p);
        if (p.pdf_hash) {
          const h = String(p.pdf_hash).toLowerCase();
          if (!byHash.has(h)) byHash.set(h, []);
          byHash.get(h).push(p);
        }
        const keys = new Set([normalizeTitleForDup(p.custom_title || p.title), normalizeTitleForDup(p.title)].filter((k) => k.length >= 4));
        for (const k of keys) {
          if (!byTitle.has(k)) byTitle.set(k, []);
          byTitle.get(k).push(p);
        }
      }

      const claimed = new Set();
      let matchedPapers = 0;
      let movedPapers = 0;
      let taggedPapers = 0;
      let favCount = 0;
      const unmatched = [];

      // 预建标签名映射
      const tagColorMap = new Map();
      for (const t of manifestTags) {
        if (t?.name && String(t.name).trim()) tagColorMap.set(String(t.name).trim().toLowerCase(), t.color || '');
      }
      const importedTagCache = new Map();
      const tagIdForName = (name) => {
        const clean = validateTagName(name);
        if (!importedTagCache.has(clean.toLowerCase())) importedTagCache.set(clean.toLowerCase(), ensureTag(conn, clean, tagColorMap.get(clean.toLowerCase()) || ''));
        return importedTagCache.get(clean.toLowerCase());
      };

      const updateFolderOrder = conn.prepare('UPDATE papers SET folder_id = ?, sort_order = ? WHERE id = ?');
      const favStmt = conn.prepare('UPDATE papers SET is_favorite = 1 WHERE id = ?');

      for (const a of assignments) {
        const aHash = String(a?.hash || '').trim().toLowerCase();
        let hit = aHash ? (byHash.get(aHash) || []).find((p) => !claimed.has(p.id)) : null;
        if (!hit && a?.id && byId.has(String(a.id))) {
          const cand = byId.get(String(a.id));
          if (!claimed.has(cand.id) && (!aHash || String(cand.pdf_hash || '').toLowerCase() === aHash)) hit = cand;
        }
        if (!hit) {
          const k = normalizeTitleForDup(a.rawTitle || a.title);
          if (k.length >= 4) hit = (byTitle.get(k) || []).find((p) => !claimed.has(p.id));
        }
        if (!hit) {
          unmatched.push({ title: String(a?.title || a?.rawTitle || '').slice(0, 120), hash: aHash, folderPath: cleanPathString(a?.folderPath || '') });
          continue;
        }
        claimed.add(hit.id);
        matchedPapers += 1;

        if (applyAssignments) {
          const hasTargetKey = Object.prototype.hasOwnProperty.call(a, 'folderPath');
          const targetPath = pathKey(cleanPathString(a.folderPath));
          if (hasTargetKey && pathIdMap.has(targetPath)) {
            const targetFid = pathIdMap.get(targetPath) || null;
            if ((hit.folder_id || null) !== targetFid) {
              updateFolderOrder.run(targetFid, nextSort(targetFid), hit.id);
              hit.folder_id = targetFid;
              movedPapers += 1;
            }
          }
        }

        if (applyTags && Array.isArray(a.tags) && a.tags.length) {
          let added = 0;
          for (const name of a.tags) {
            if (!name || !String(name).trim()) continue;
            const tid = tagIdForName(name);
            const r = conn.prepare('INSERT OR IGNORE INTO paper_tag_links (tag_id, paper_id, created_at) VALUES (?, ?, ?)').run(tid, hit.id, now());
            added += r.changes || 0;
          }
          if (added) taggedPapers += 1;
        }
        if (applyFavorite && a.favorite) {
          favCount += favStmt.run(hit.id).changes || 0;
        }
      }

      const result = {
        ok: true,
        dryRun,
        createdFolders,
        manifestFolders: manifestUniqueCount,
        matchedPapers,
        movedPapers,
        taggedPapers,
        favoritedPapers: favCount,
        unmatchedCount: unmatched.length,
        unmatched: unmatched.slice(0, 200),
      };
      if (dryRun) throw new DryRunRollback(result);
      return result;
    });
    return out;
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result;
    throw err;
  }
}
