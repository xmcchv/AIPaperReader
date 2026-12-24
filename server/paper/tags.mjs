/**
 * 标签 / 专题多归属：与 folder_id 的「唯一存放位置」正交。
 * 一篇论文只有一个 folder_id，但可以有任意多个标签/专题；删标签绝不删论文。
 */
import crypto from 'node:crypto';

import { getDb } from './db.mjs';
import { HttpError } from '../shared/http.mjs';
import { withTransaction } from './organizer.mjs';

const now = () => new Date().toISOString();
const tagUid = () => `t_${crypto.randomBytes(5).toString('hex')}`;

export function validateTagName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) throw new HttpError(400, '标签/专题名称不能为空');
  if (name.length > 40) throw new HttpError(400, '标签/专题名称不能超过 40 个字符');
  if (/[\x00-\x1f\x7f]/.test(name)) throw new HttpError(400, '标签名称不能包含控制字符');
  return name;
}

function cleanColor(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (!/^#[0-9a-f]{6}$/i.test(s)) throw new HttpError(400, '颜色格式应为 #RRGGBB');
  return s.toLowerCase();
}

function tagRowObj(row, count = 0) {
  return {
    id: row.id,
    name: row.name,
    color: row.color || '',
    paperCount: Number(count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listTags() {
  const db = getDb();
  const counts = new Map(
    db
      .prepare(
        `SELECT l.tag_id AS tid, COUNT(*) AS n
         FROM paper_tag_links l JOIN papers p ON p.id = l.paper_id
         WHERE p.deleted_at IS NULL GROUP BY l.tag_id`,
      )
      .all()
      .map((r) => [r.tid, Number(r.n)]),
  );
  return db
    .prepare('SELECT * FROM paper_tags ORDER BY name COLLATE NOCASE ASC, created_at ASC')
    .all()
    .map((r) => tagRowObj(r, counts.get(r.id) || 0));
}

export function getTagByName(name) {
  return getDb()
    .prepare('SELECT * FROM paper_tags WHERE name = ? COLLATE NOCASE')
    .get(String(name || '').trim());
}

export function ensureTag(conn, name, color = '') {
  const clean = validateTagName(name);
  const found = conn.prepare('SELECT * FROM paper_tags WHERE name = ? COLLATE NOCASE').get(clean);
  if (found) return found.id;
  const id = tagUid();
  const stamp = now();
  conn
    .prepare('INSERT INTO paper_tags (id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, clean, cleanColor(color), stamp, stamp);
  return id;
}

export function createTag({ name, color = '' } = {}) {
  const clean = validateTagName(name);
  const c = cleanColor(color);
  return withTransaction((conn) => {
    if (conn.prepare('SELECT 1 FROM paper_tags WHERE name = ? COLLATE NOCASE').get(clean)) {
      throw new HttpError(409, `已存在名为「${clean}」的标签/专题`);
    }
    const id = tagUid();
    const stamp = now();
    conn
      .prepare('INSERT INTO paper_tags (id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, clean, c, stamp, stamp);
    return {
      ok: true,
      tag: tagRowObj(conn.prepare('SELECT * FROM paper_tags WHERE id = ?').get(id)),
    };
  });
}

export function updateTag({ id, name, color } = {}) {
  const tid = String(id || '');
  if (!tid) throw new HttpError(400, '缺少标签 id');
  return withTransaction((conn) => {
    const row = conn.prepare('SELECT * FROM paper_tags WHERE id = ?').get(tid);
    if (!row) throw new HttpError(404, '标签/专题不存在');
    const nextName = name !== undefined ? validateTagName(name) : row.name;
    const nextColor = color !== undefined ? cleanColor(color) : row.color;
    if (conn.prepare('SELECT 1 FROM paper_tags WHERE name = ? COLLATE NOCASE AND id <> ?').get(nextName, tid)) {
      throw new HttpError(409, `已存在名为「${nextName}」的标签/专题`);
    }
    conn
      .prepare('UPDATE paper_tags SET name = ?, color = ?, updated_at = ? WHERE id = ?')
      .run(nextName, nextColor, now(), tid);
    return {
      ok: true,
      tag: tagRowObj(conn.prepare('SELECT * FROM paper_tags WHERE id = ?').get(tid)),
    };
  });
}

/** 只删除标签本身与多对多关联，绝不删除论文 */
export function deleteTag({ id } = {}) {
  const tid = String(id || '');
  if (!tid) throw new HttpError(400, '缺少标签 id');
  return withTransaction((conn) => {
    const row = conn.prepare('SELECT * FROM paper_tags WHERE id = ?').get(tid);
    if (!row) throw new HttpError(404, '标签/专题不存在');
    conn.prepare('DELETE FROM paper_tag_links WHERE tag_id = ?').run(tid);
    conn.prepare('DELETE FROM paper_tags WHERE id = ?').run(tid);
    return { ok: true, id: tid, name: row.name };
  });
}

function assertActivePapers(conn, paperIds) {
  const ids = [...new Set((paperIds || []).map((x) => String(x || '')).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, '缺少论文 id');
  const rows = ids.map((id) => conn.prepare('SELECT id, deleted_at FROM papers WHERE id = ?').get(id));
  ids.forEach((id, i) => {
    if (!rows[i]) throw new HttpError(404, `论文不存在：${id}`);
    if (rows[i].deleted_at) throw new HttpError(409, '回收站中的论文请先恢复再设置标签');
  });
  return ids;
}

function assertTagIds(conn, tagIds) {
  const ids = [...new Set((tagIds || []).map((x) => String(x || '')).filter(Boolean))];
  for (const tid of ids) {
    if (!conn.prepare('SELECT 1 FROM paper_tags WHERE id = ?').get(tid)) {
      throw new HttpError(404, `标签不存在：${tid}`);
    }
  }
  return ids;
}

/** 精确替换一批论文的标签集合（标签编辑弹窗保存用） */
export function setPaperTags({ paperIds, tagIds } = {}) {
  if (!Array.isArray(tagIds)) throw new HttpError(400, 'tagIds 必须是数组');
  return withTransaction((conn) => {
    const ids = assertActivePapers(conn, paperIds);
    const tids = assertTagIds(conn, tagIds);
    const stamp = now();
    for (const pid of ids) {
      conn.prepare('DELETE FROM paper_tag_links WHERE paper_id = ?').run(pid);
      for (const tid of tids) {
        conn
          .prepare('INSERT OR IGNORE INTO paper_tag_links (tag_id, paper_id, created_at) VALUES (?, ?, ?)')
          .run(tid, pid, stamp);
      }
    }
    return { ok: true, updated: ids.length, tagIds: tids };
  });
}

/** 增量打/移除标签（批量工具或目录结构导入用）：addTagIds / removeTagIds */
export function assignTags({ paperIds, addTagIds = [], removeTagIds = [] } = {}) {
  return withTransaction((conn) => {
    const ids = assertActivePapers(conn, paperIds);
    const adds = assertTagIds(conn, addTagIds);
    const removes = assertTagIds(conn, removeTagIds);
    const stamp = now();
    const ins = conn.prepare('INSERT OR IGNORE INTO paper_tag_links (tag_id, paper_id, created_at) VALUES (?, ?, ?)');
    const del = conn.prepare('DELETE FROM paper_tag_links WHERE paper_id = ? AND tag_id = ?');
    for (const pid of ids) {
      for (const tid of removes) del.run(pid, tid);
      for (const tid of adds) ins.run(tid, pid, stamp);
    }
    return { ok: true, updated: ids.length };
  });
}

/** 给一批轻量摘要附上 tagIds（一次 SQL，无 N+1） */
export function attachTagIds(papers = []) {
  const ids = papers.map((p) => p?.id).filter(Boolean);
  if (!ids.length) return papers;
  const map = new Map(ids.map((id) => [id, []]));
  const db = getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT paper_id, tag_id FROM paper_tag_links WHERE paper_id IN (${placeholders})`)
      .all(...chunk);
    for (const r of rows) map.get(r.paper_id)?.push(r.tag_id);
  }
  return papers.map((p) => (p ? { ...p, tagIds: map.get(p.id) || [] } : p));
}

/** 按标签解析论文集合（mode: 'any' | 'all'），供书架、专题图谱等复用 */
export function paperIdsForTags(tagIds = [], { mode = 'any' } = {}) {
  const tids = [...new Set((tagIds || []).map(String).filter(Boolean))];
  if (!tids.length) return [];
  const placeholders = tids.map(() => '?').join(',');
  const having = mode === 'all' ? `HAVING COUNT(DISTINCT l.tag_id) = ${tids.length}` : '';
  return getDb()
    .prepare(
      `SELECT l.paper_id AS pid FROM paper_tag_links l
       JOIN papers p ON p.id = l.paper_id AND p.deleted_at IS NULL
       WHERE l.tag_id IN (${placeholders})
       GROUP BY l.paper_id ${having}`,
    )
    .all(...tids)
    .map((r) => r.pid);
}
