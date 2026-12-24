/**
 * 论文库单连接层：整个「论文侧」只有这一个 SQLite 文件。
 *
 *   <DATA_DIR>/papers.db      论文 / 分块 / 译文 / 精读 / 翻译缓存 / 偏好
 *   <DATA_DIR>/papers/*.pdf   PDF 原件
 *
 * 知识图谱仍然一图一库（graphs/<id>.db），那是刻意的边界：
 * 单图导出、单图损坏不扩散都依赖它，不并进这个文件。
 */
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from '../shared/config.mjs';

const DB_PATH = path.join(DATA_DIR, 'papers.db');
export const PDF_DIR = path.join(DATA_DIR, 'papers');

let sqlite;
try {
  sqlite = await import('node:sqlite');
} catch {
  throw new Error(
    `需要 Node >= 22.5 才能使用内置 SQLite（node:sqlite），当前是 ${process.version}。升级 Node 后再启动。`,
  );
}
const { DatabaseSync } = sqlite;

let db = null;

const PAPERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS papers (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT '',
    chars INTEGER NOT NULL DEFAULT 0,
    pdf_path TEXT NOT NULL DEFAULT '',
    reading_md TEXT NOT NULL DEFAULT '',
    reading_model TEXT NOT NULL DEFAULT '',
    structure_json TEXT NOT NULL DEFAULT '{}',
    ask_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_papers_updated ON papers(updated_at);
`;

/** 老库升级：缺哪列补哪列，不重建表 */
const PAPER_COLUMNS = [
  ['pdf_hash', "TEXT NOT NULL DEFAULT ''"],
  ['pages', 'INTEGER NOT NULL DEFAULT 0'],
  ['blocks_json', "TEXT NOT NULL DEFAULT ''"],
  ['blocks_hash', "TEXT NOT NULL DEFAULT ''"],
  ['blocks_at', "TEXT NOT NULL DEFAULT ''"],
  ['seg_overrides_json', "TEXT NOT NULL DEFAULT ''"],
  ['tr_json', "TEXT NOT NULL DEFAULT ''"],
  ['tr_engine', "TEXT NOT NULL DEFAULT ''"],
  ['tr_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['usage_json', "TEXT NOT NULL DEFAULT '{}'"],
  // 本篇累计用量：跨多次精读/追问累加，重跑精读不清零；与 usage_json（本次）分开
  ['paper_usage_json', "TEXT NOT NULL DEFAULT ''"],
  ['outline_json', "TEXT NOT NULL DEFAULT ''"],
  // 书架与论文库组织字段（schema v2）：归类操作与正文保存完全分离
  ['folder_id', 'TEXT DEFAULT NULL'],
  ['sort_order', 'INTEGER NOT NULL DEFAULT 0'],
  ['custom_title', "TEXT NOT NULL DEFAULT ''"],
  ['is_favorite', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_opened_at', "TEXT NOT NULL DEFAULT ''"],
  ['deleted_at', 'TEXT DEFAULT NULL'],
  ['has_pdf', 'INTEGER NOT NULL DEFAULT 0'],
  ['block_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['pdf_filename', "TEXT NOT NULL DEFAULT ''"],
];

export const SCHEMA_VERSION = 2;
const MAX_FOLDER_DEPTH = 10;
export { MAX_FOLDER_DEPTH };

const EXTRA_TABLES = `
  CREATE TABLE IF NOT EXISTS tr_cache (
    k TEXT PRIMARY KEY, zh TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS seg_cache (
    k TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS prefs (
    k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS paper_folders (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES paper_folders(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_folders_sibling_name
    ON paper_folders(COALESCE(parent_id, ''), name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_paper_folders_parent
    ON paper_folders(parent_id, sort_order);
  CREATE TABLE IF NOT EXISTS paper_covers (
    pdf_hash TEXT PRIMARY KEY,
    mime TEXT NOT NULL DEFAULT 'image/webp',
    data BLOB NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_papers_folder_active
    ON papers(folder_id, deleted_at, sort_order);
  CREATE INDEX IF NOT EXISTS idx_papers_last_opened
    ON papers(last_opened_at DESC);
  CREATE INDEX IF NOT EXISTS idx_papers_deleted_at
    ON papers(deleted_at);
  -- 阶段 3：标签 / 专题多对多集合（与 folder_id 单归属位置相互独立）
  CREATE TABLE IF NOT EXISTS paper_tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_tags_name
    ON paper_tags(name COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS paper_tag_links (
    tag_id TEXT NOT NULL REFERENCES paper_tags(id) ON DELETE CASCADE,
    paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tag_id, paper_id)
  );
  CREATE INDEX IF NOT EXISTS idx_paper_tag_links_paper
    ON paper_tag_links(paper_id);
  CREATE INDEX IF NOT EXISTS idx_paper_tag_links_tag
    ON paper_tag_links(tag_id);
`;

/** 迁移前用 VACUUM INTO 做一致性快照；失败则抛错中止迁移，绝不在未备份的老库上冒险 */
export function snapshotDatabase(label = 'backup') {
  const conn = getDb();
  const dir = path.join(DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `papers-${label}-${stamp}.db`);
  conn.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

function tableExists(conn, name) {
  return Boolean(
    conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function migrate(conn) {
  const version = Number(conn.prepare('PRAGMA user_version').get()?.user_version || 0);
  conn.exec(PAPERS_SCHEMA);
  const cols = conn
    .prepare('PRAGMA table_info(papers)')
    .all()
    .map((row) => row.name);
  for (const [name, decl] of PAPER_COLUMNS) {
    if (!cols.includes(name)) conn.exec(`ALTER TABLE papers ADD COLUMN ${name} ${decl}`);
  }
  conn.exec('CREATE INDEX IF NOT EXISTS idx_papers_hash ON papers(pdf_hash)');
  conn.exec(EXTRA_TABLES);

  if (version < SCHEMA_VERSION) {
    conn.exec('BEGIN IMMEDIATE');
    try {
      // 存量论文保持原 id、全部留在顶层书架（folder_id = NULL），初始顺序按最近更新排
      const legacy = conn
        .prepare('SELECT id, blocks_json, pdf_path FROM papers ORDER BY updated_at DESC')
        .all();
      conn.exec("UPDATE papers SET folder_id = NULL WHERE folder_id = ''");
      const updateOrder = conn.prepare('UPDATE papers SET sort_order = ?, has_pdf = ?, block_count = ? WHERE id = ?');
      legacy.forEach((row, idx) => {
        const hasPdf = row.pdf_path ? 1 : 0;
        let blockCount = 0;
        if (row.blocks_json) {
          try {
            const parsed = JSON.parse(row.blocks_json);
            if (Array.isArray(parsed?.blocks)) blockCount = parsed.blocks.length;
          } catch {
            /* 旧数据 JSON 损坏时按 0 处理，列表仍可正常显示 */
          }
        }
        updateOrder.run((idx + 1) * 1024, hasPdf, blockCount, row.id);
      });
      conn.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      conn.exec('COMMIT');
    } catch (err) {
      try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }
}

export function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const hadExistingDb = fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0;
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
  const needsSnapshot = hadExistingDb && version < SCHEMA_VERSION && tableExists(db, 'papers');
  if (needsSnapshot) {
    // 在 getDb() 返回前完成快照：db 已赋值，snapshotDatabase 内部复用同一连接
    snapshotDatabase(`before-v${SCHEMA_VERSION}`);
  }
  migrate(db);
  return db;
}

/** 仅供测试或特殊关闭场景使用 */
export function closeDbForTest() {
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
  }
}

/** 恢复备份前关闭当前主库连接；下次 getDb() 会自动重新打开（供热恢复使用） */
export function closeDb() {
  closeDbForTest();
}

export const dbPath = () => DB_PATH;

export const safeJson = (text, fallback) => {
  try {
    return JSON.parse(text) ?? fallback;
  } catch {
    return fallback;
  }
};

/** 偏好 / 小对象：整体存一个 JSON */
export function getPref(key) {
  const row = getDb().prepare('SELECT v FROM prefs WHERE k = ?').get(String(key));
  return row ? safeJson(row.v, null) : null;
}

export function setPref(key, value) {
  const stamp = Date.now();
  getDb()
    .prepare(
      `INSERT INTO prefs (k, v, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
    )
    .run(String(key), JSON.stringify(value ?? null), stamp);
}

export function allPrefs() {
  const out = {};
  for (const row of getDb().prepare('SELECT k, v FROM prefs').all()) {
    out[row.k] = safeJson(row.v, null);
  }
  return out;
}
