/**
 * 统一备份与恢复（.zip）：
 * - 覆盖 papers.db 一致性快照（含文件夹、folder_id、标签、回收站、封面 BLOB 等全部表）、PDF 原件目录、
 *   可选 config.json（模型配置与加密凭据）、可选知识图谱各分库与图片素材，以及人类可读的 structure.json。
 * - 包格式：纯 Node ZIP（ZipWriter / readZipDirectory），manifest.json 记录每个文件的 SHA-256 与统计。
 * - 恢复是两阶段安全流程：
 *   1) 上传并暂存到 data/backups/staged/<token>/ → 立即检查 ZIP CRC、DB integrity_check、PDF SHA-256 映射等，返回预览摘要；
 *   2) 用户确认恢复后：先给当前整库（含 PDF、配置、图谱）生成一份 pre-restore 完整备份留档在 data/backups/，
 *      再关闭连接原子换入新库与 PDF 目录、重映射跨机器 pdf_path 绝对路径、重置 KG 连接指针。前端随后刷新页面。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DATA_DIR, loadConfig } from '../shared/config.mjs';
import { HttpError } from '../shared/http.mjs';
import { getDb, closeDb, dbPath, PDF_DIR } from './db.mjs';
import {
  GRAPHS_DIR,
  ASSET_DIR,
  getActiveGraphId,
  resetForRestore as resetKgForRestore,
} from '../kg/store.mjs';
import { buildStructureManifest } from './structure.mjs';
import { ZipWriter, readZipDirectory, readZipEntryBuffer, extractZipEntryToFile, sha256File } from './zip.mjs';

export const BACKUP_FORMAT = 'paperlens-full-backup';
export const BACKUP_VERSION = 1;
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024;

const now = () => new Date().toISOString();
const stamp = () => now().replace(/[:.]/g, '-');

let cachedAppVersion = '';
function appVersion() {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    cachedAppVersion = String(pkg.version || '0');
  } catch {
    cachedAppVersion = '0';
  }
  return cachedAppVersion;
}

const tmpRoot = () => {
  const p = path.join(DATA_DIR, 'backups', 'tmp');
  fs.mkdirSync(p, { recursive: true });
  return p;
};
const stagedRoot = () => {
  const p = path.join(DATA_DIR, 'backups', 'staged');
  fs.mkdirSync(p, { recursive: true });
  return p;
};

function snapshotMainDb(destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const escaped = destPath.replace(/'/g, "''");
  getDb().exec(`VACUUM INTO '${escaped}'`);
  return destPath;
}

function snapshotSqliteFile(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const ro = new DatabaseSync(srcPath, { readOnly: true });
  try {
    ro.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally {
    ro.close();
  }
  return destPath;
}

function listDirFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.endsWith('.tmp') && !d.name.endsWith('-wal') && !d.name.endsWith('-shm'))
    .map((d) => ({ name: d.name, abs: path.join(dir, d.name) }));
}

function walkAllFiles(dir, relPrefix = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, d.name);
    const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walkAllFiles(abs, rel));
    else if (d.isFile()) out.push({ rel, abs });
  }
  return out;
}

/** 生成完整备份 zip；返回 { zipPath, filename, manifest, sizeBytes, cleanup } */
export function createFullBackupZip({ includeConfig = true, includeKg = true, label = 'export', keepZipIn = '' } = {}) {
  const jobTmp = fs.mkdtempSync(path.join(tmpRoot(), 'job-'));
  const workDir = path.join(jobTmp, 'work');
  const tempZip = path.join(jobTmp, 'backup.zip');
  const cleanup = () => {
    try { fs.rmSync(jobTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const zip = new ZipWriter(tempZip);

  try {
    // 1) 主库一致性快照（包含 paper_folders / folder_id / 回收站 / paper_covers / paper_tags / prefs）
    const tmpDb = snapshotMainDb(path.join(workDir, 'papers.db'));
    const papersDbSha256 = sha256File(tmpDb);
    zip.addFile('data/papers.db', tmpDb);
    const dbCounts = getDb()
      .prepare(`SELECT SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active, COUNT(*) AS total FROM papers`)
      .get();
    const folderCount = Number(getDb().prepare('SELECT COUNT(*) AS n FROM paper_folders').get()?.n || 0);
    let tagCount = 0;
    try { tagCount = Number(getDb().prepare('SELECT COUNT(*) AS n FROM paper_tags').get()?.n || 0); } catch { tagCount = 0; }

    // 2) PDF 原件目录（记录 SHA-256 供恢复时校验）
    const pdfFiles = listDirFiles(PDF_DIR);
    const pdfManifest = [];
    for (const f of pdfFiles) {
      const zipPath = `data/papers/${f.name}`;
      const sha256 = sha256File(f.abs);
      pdfManifest.push({ path: zipPath, sha256, size: fs.statSync(f.abs).size });
      zip.addFile(zipPath, f.abs);
    }

    // 3) 配置文件（可选）
    let configIncluded = false;
    const cfgPath = loadConfig().config_path;
    if (includeConfig && cfgPath && fs.existsSync(cfgPath)) {
      zip.addFile('config/config.json', cfgPath);
      configIncluded = true;
    }

    // 4) 知识图谱各独立库快照 + active.txt + 图片素材（可选）
    const kgManifest = [];
    let assetCount = 0;
    if (includeKg && fs.existsSync(GRAPHS_DIR)) {
      const graphDbs = listDirFiles(GRAPHS_DIR).filter((f) => f.name.endsWith('.db'));
      for (const g of graphDbs) {
        const snapPath = snapshotSqliteFile(g.abs, path.join(workDir, `kg-${g.name}`));
        const rel = `data/graphs/${g.name}`;
        kgManifest.push({ id: g.name.replace(/\.db$/i, ''), path: rel, sha256: sha256File(snapPath) });
        zip.addFile(rel, snapPath);
      }
      const activeFile = path.join(GRAPHS_DIR, 'active.txt');
      if (fs.existsSync(activeFile)) zip.addFile('data/graphs/active.txt', activeFile);
      const assets = walkAllFiles(ASSET_DIR);
      for (const a of assets) {
        zip.addFile(`data/assets/${a.rel}`, a.abs);
        assetCount += 1;
      }
    }

    // 5) 人类可读的目录结构清单（也可单独恢复目录归类）
    zip.addBuffer('structure.json', Buffer.from(JSON.stringify(buildStructureManifest({ includePapers: true }), null, 2), 'utf8'));

    const manifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      appVersion: appVersion(),
      label,
      createdAt: now(),
      includeConfig: configIncluded,
      includeKg: Boolean(includeKg),
      counts: {
        papers: Number(dbCounts?.active || 0),
        totalRows: Number(dbCounts?.total || 0),
        trashedPapers: Math.max(0, Number(dbCounts?.total || 0) - Number(dbCounts?.active || 0)),
        folders: folderCount,
        tags: tagCount,
        pdfs: pdfFiles.length,
        kgGraphs: kgManifest.length,
        assets: assetCount,
      },
      papersDbSha256,
      activeGraphId: includeKg ? safeActiveGraphId() : '',
      files: {
        papersDb: 'data/papers.db',
        config: configIncluded ? 'config/config.json' : '',
        pdfs: pdfManifest,
        graphs: kgManifest,
      },
    };
    zip.addBuffer('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), { compress: true });

    zip.close();
    fs.rmSync(workDir, { recursive: true, force: true });

    if (keepZipIn) {
      fs.mkdirSync(keepZipIn, { recursive: true });
      const finalName = `paperlens-backup-${label}-${stamp()}.zip`;
      const finalPath = path.join(keepZipIn, finalName);
      fs.renameSync(tempZip, finalPath);
      return {
        zipPath: finalPath,
        filename: finalName,
        manifest,
        sizeBytes: fs.statSync(finalPath).size,
        cleanup,
      };
    }
    return {
      zipPath: tempZip,
      filename: `paperlens-backup-${stamp()}.zip`,
      manifest,
      sizeBytes: fs.statSync(tempZip).size,
      cleanup,
    };
  } catch (err) {
    try { zip.abort(); } catch { /* ignore */ }
    cleanup();
    throw err;
  }
}

function safeActiveGraphId() {
  try { return getActiveGraphId() || ''; } catch { return ''; }
}

/** 读取并全面校验备份包，返回 manifest 与适合界面展示的 summary（不修改任何线上数据） */
export function inspectBackupZip(zipPath) {
  const entries = readZipDirectory(zipPath);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get('manifest.json');
  if (!manifestEntry) throw new Error('备份包缺少 manifest.json，不是 PaperLens 统一备份包');
  const manifest = JSON.parse(readZipEntryBuffer(zipPath, manifestEntry, 64 * 1024 * 1024).toString('utf8'));
  if (manifest?.format !== BACKUP_FORMAT) throw new Error('manifest format 不是 paperlens-full-backup');
  if (Number(manifest.version || 1) > BACKUP_VERSION) throw new Error('备份包版本高于当前软件支持的版本');

  const dbEntry = byName.get('data/papers.db');
  if (!dbEntry) throw new Error('备份包缺少 data/papers.db 论文数据库');

  const checkTmp = fs.mkdtempSync(path.join(tmpRoot(), 'inspect-'));
  let dbIntegrity = '';
  const liveCounts = { papers: 0, totalRows: 0, trashedPapers: 0, folders: 0, tags: 0, covers: 0 };
  try {
    const dbCopy = path.join(checkTmp, 'papers.db');
    extractZipEntryToFile(zipPath, dbEntry, dbCopy);
    if (manifest.papersDbSha256 && sha256File(dbCopy) !== manifest.papersDbSha256) {
      throw new Error('数据库快照 SHA-256 与清单不符，备份包已损坏');
    }
    const ro = new DatabaseSync(dbCopy, { readOnly: true });
    try {
      dbIntegrity = String(ro.prepare('PRAGMA integrity_check').get()?.integrity_check || '');
      if (dbIntegrity !== 'ok') throw new Error(`SQLite integrity_check 未通过：${dbIntegrity}`);
      const tables = new Set(ro.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
      if (!tables.has('papers') || !tables.has('paper_folders')) throw new Error('备份数据库缺少 papers 或 paper_folders 表');
      liveCounts.papers = Number(ro.prepare('SELECT COUNT(*) AS n FROM papers WHERE deleted_at IS NULL').get()?.n || 0);
      liveCounts.totalRows = Number(ro.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n || 0);
      liveCounts.trashedPapers = liveCounts.totalRows - liveCounts.papers;
      liveCounts.folders = Number(ro.prepare('SELECT COUNT(*) AS n FROM paper_folders').get()?.n || 0);
      if (tables.has('paper_tags')) liveCounts.tags = Number(ro.prepare('SELECT COUNT(*) AS n FROM paper_tags').get()?.n || 0);
      if (tables.has('paper_covers')) liveCounts.covers = Number(ro.prepare('SELECT COUNT(*) AS n FROM paper_covers').get()?.n || 0);
    } finally {
      ro.close();
    }
  } finally {
    try { fs.rmSync(checkTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const pdfEntries = entries.filter((e) => e.name.startsWith('data/papers/') && !e.name.endsWith('/'));
  const kgEntries = entries.filter((e) => /^data\/graphs\/[^/]+\.db$/.test(e.name));
  const assetEntries = entries.filter((e) => e.name.startsWith('data/assets/'));
  const configEntry = byName.get('config/config.json');
  let hasConfig = false;
  if (configEntry) {
    const cfg = JSON.parse(readZipEntryBuffer(zipPath, configEntry, 16 * 1024 * 1024).toString('utf8'));
    hasConfig = Boolean(cfg && typeof cfg === 'object' && !Array.isArray(cfg));
  }

  return {
    manifest,
    summary: {
      createdAt: manifest.createdAt || '',
      appVersion: manifest.appVersion || '',
      label: manifest.label || '',
      dbIntegrity,
      papers: liveCounts.papers,
      trashedPapers: liveCounts.trashedPapers,
      folders: liveCounts.folders,
      tags: liveCounts.tags,
      covers: liveCounts.covers,
      pdfs: pdfEntries.length,
      pdfBytes: pdfEntries.reduce((s, e) => s + Number(e.size || 0), 0),
      hasConfig,
      kgGraphs: kgEntries.length,
      assets: assetEntries.length,
    },
  };
}

function cleanupOldStaged(maxAgeMs = 24 * 3600 * 1000) {
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const name of fs.readdirSync(stagedRoot())) {
      const p = path.join(stagedRoot(), name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** 第一阶段：把上传流写入暂存文件并立即做完整校验，返回 token 与摘要 */
export async function stageUploadedBackup(req) {
  cleanupOldStaged();
  const token = crypto.randomBytes(12).toString('hex');
  const jobDir = path.join(stagedRoot(), token);
  fs.mkdirSync(jobDir, { recursive: true });
  const zipPath = path.join(jobDir, 'backup.zip');

  const fd = fs.openSync(zipPath, 'w');
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) throw new HttpError(413, '备份文件超过 16GB 上限');
      fs.writeSync(fd, chunk, 0, chunk.length);
    }
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err instanceof HttpError ? err : new HttpError(400, `读取上传的备份包失败：${err?.message || err}`);
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }
  if (total > MAX_UPLOAD_BYTES) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    throw new HttpError(413, '备份文件超过 16GB 上限');
  }

  try {
    if (!total) throw new Error('没有收到备份文件数据');
    const inspected = inspectBackupZip(zipPath);
    return { ok: true, token, sizeBytes: total, summary: inspected.summary };
  } catch (err) {
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new HttpError(400, `备份包校验未通过：${err?.message || err}`);
  }
}

function assertIntegrityOk(dbFilePath, label) {
  const ro = new DatabaseSync(dbFilePath, { readOnly: true });
  try {
    const r = String(ro.prepare('PRAGMA integrity_check').get()?.integrity_check || '');
    if (r !== 'ok') throw new Error(`${label} integrity_check 失败：${r}`);
  } finally {
    ro.close();
  }
}

/**
 * 第二阶段：按 token 恢复已经校验过的暂存包。
 * 恢复前自动为当前数据生成一份完整 pre-restore 备份 zip 存于 data/backups/。
 */
export function restoreStagedBackup({ token, restoreConfig = true, restoreKg = true } = {}) {
  const cleanToken = String(token || '');
  if (!/^[a-f0-9]{24}$/.test(cleanToken)) throw new HttpError(400, '恢复令牌格式不正确');
  const jobDir = path.join(stagedRoot(), cleanToken);
  const zipPath = path.join(jobDir, 'backup.zip');
  if (!fs.existsSync(zipPath)) throw new HttpError(404, '备份暂存包不存在或已过期，请重新上传');

  // 恢复前再次完整校验一遍，确保文件未被中途改动
  const { manifest, summary } = inspectBackupZip(zipPath);
  const entries = readZipDirectory(zipPath);
  const byName = new Map(entries.map((e) => [e.name, e]));

  const workDir = path.join(jobDir, 'work');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 先完整解出并校验到工作目录，不碰线上库
    const stagedDb = path.join(workDir, 'papers.db');
    extractZipEntryToFile(zipPath, byName.get('data/papers.db'), stagedDb);
    if (manifest.papersDbSha256 && sha256File(stagedDb) !== manifest.papersDbSha256) {
      throw new Error('待恢复数据库 SHA-256 校验失败');
    }
    assertIntegrityOk(stagedDb, '待恢复数据库');

    const workPdfDir = path.join(workDir, 'pdfs');
    fs.mkdirSync(workPdfDir, { recursive: true });
    const expectedPdfHash = new Map((manifest.files?.pdfs || []).map((p) => [p.path, p.sha256]));
    for (const e of entries) {
      if (!e.name.startsWith('data/papers/') || e.name.endsWith('/')) continue;
      const base = path.basename(e.name);
      if (base !== e.name.slice('data/papers/'.length)) throw new Error(`PDF 条目路径异常：${e.name}`);
      const dest = path.join(workPdfDir, base);
      extractZipEntryToFile(zipPath, e, dest);
      const exp = expectedPdfHash.get(e.name);
      if (exp && sha256File(dest) !== exp) throw new Error(`PDF 文件 SHA-256 校验失败：${base}`);
    }

    const willKg = Boolean(restoreKg && summary.kgGraphs > 0);
    const willConfig = Boolean(restoreConfig && summary.hasConfig);
    const workGraphDir = path.join(workDir, 'graphs');
    const workAssetDir = path.join(workDir, 'assets');
    if (willKg) {
      fs.mkdirSync(workGraphDir, { recursive: true });
      const expectedGraphHash = new Map((manifest.files?.graphs || []).map((g) => [g.path, g.sha256]));
      for (const e of entries) {
        if (/^data\/graphs\/[^/]+\.db$/.test(e.name)) {
          const base = path.basename(e.name);
          const dest = path.join(workGraphDir, base);
          extractZipEntryToFile(zipPath, e, dest);
          const exp = expectedGraphHash.get(e.name);
          if (exp && sha256File(dest) !== exp) throw new Error(`图谱数据库 SHA-256 校验失败：${base}`);
          assertIntegrityOk(dest, `图谱 ${base}`);
        } else if (e.name === 'data/graphs/active.txt') {
          extractZipEntryToFile(zipPath, e, path.join(workGraphDir, 'active.txt'));
        }
      }
      for (const e of entries) {
        if (e.name.startsWith('data/assets/') && !e.name.endsWith('/')) {
          extractZipEntryToFile(zipPath, e, path.join(workAssetDir, e.name.slice('data/assets/'.length)));
        }
      }
    }

    let stagedConfigPath = '';
    if (willConfig) {
      const buf = readZipEntryBuffer(zipPath, byName.get('config/config.json'), 16 * 1024 * 1024);
      JSON.parse(buf.toString('utf8'));
      stagedConfigPath = path.join(workDir, 'config.json');
      fs.writeFileSync(stagedConfigPath, buf);
    }

    // 恢复前给当前完整现场留档（含 PDF、配置与图谱），永久保存在 data/backups/
    const pre = createFullBackupZip({
      includeConfig: true,
      includeKg: true,
      label: 'before-restore',
      keepZipIn: path.join(DATA_DIR, 'backups'),
    });
    const safetyBackupName = pre.filename;
    pre.cleanup(); // 只清理临时目录，保留已移入 backups 根目录的 zip

    // 1) 热关闭并替换主库（先清掉旧 -wal/-shm，防止旧预写日志重放到新库；留一份旧库文件用于失败回滚）
    closeDb();
    const liveDbPath = dbPath();
    const oldLiveDbCopy = path.join(workDir, 'old-live-papers.db');
    if (fs.existsSync(liveDbPath)) fs.copyFileSync(liveDbPath, oldLiveDbCopy);
    for (const suffix of ['-wal', '-shm']) fs.rmSync(liveDbPath + suffix, { force: true });
    const liveDbTmp = `${liveDbPath}.restore-tmp`;
    fs.copyFileSync(stagedDb, liveDbTmp);
    fs.rmSync(liveDbPath, { force: true });
    fs.renameSync(liveDbTmp, liveDbPath);

    // 2) 替换 PDF 目录；重映射跨机器绝对路径
    let oldPdfDir = '';
    if (fs.existsSync(PDF_DIR)) {
      oldPdfDir = path.join(DATA_DIR, 'backups', `pre-restore-pdfs-${stamp()}`);
      fs.renameSync(PDF_DIR, oldPdfDir);
    }
    try {
      fs.renameSync(workPdfDir, PDF_DIR);
    } catch (err) {
      if (oldPdfDir && fs.existsSync(oldPdfDir)) fs.renameSync(oldPdfDir, PDF_DIR);
      throw err;
    }

    try {
      const conn = getDb();
      const rows = conn.prepare("SELECT id, pdf_path FROM papers WHERE pdf_path <> ''").all();
      const remap = conn.prepare('UPDATE papers SET pdf_path = ?, has_pdf = ? WHERE id = ?');
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const r of rows) {
          const np = path.join(PDF_DIR, path.basename(r.pdf_path));
          remap.run(np, fs.existsSync(np) ? 1 : 0, r.id);
        }
        conn.exec("UPDATE papers SET has_pdf = 0 WHERE pdf_path = '' AND has_pdf <> 0");
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
      assertIntegrityOk(liveDbPath, '恢复后的数据库');
      if (oldPdfDir && fs.existsSync(oldPdfDir)) {
        try { fs.rmSync(oldPdfDir, { recursive: true, force: true }); } catch { /* 保留旧目录不影响运行 */ }
      }
    } catch (err) {
      // 新库打开或重映射失败时，用换库前保存的旧库文件与旧 PDF 目录完整回滚
      closeDb();
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(liveDbPath + suffix, { force: true });
      if (fs.existsSync(oldLiveDbCopy)) fs.renameSync(oldLiveDbCopy, liveDbPath);
      if (fs.existsSync(PDF_DIR)) fs.rmSync(PDF_DIR, { recursive: true, force: true });
      if (oldPdfDir && fs.existsSync(oldPdfDir)) fs.renameSync(oldPdfDir, PDF_DIR);
      try { getDb(); } catch { /* 回滚重开失败时保留现场文件供人工排查 */ }
      throw err;
    }

    // 3) 恢复知识图谱（先重置连接再换文件）
    let kgRestoredCount = 0;
    if (willKg) {
      resetKgForRestore();
      fs.mkdirSync(GRAPHS_DIR, { recursive: true });
      const oldKgDir = path.join(DATA_DIR, 'backups', `pre-restore-graphs-${stamp()}`);
      fs.mkdirSync(oldKgDir, { recursive: true });
      for (const name of fs.readdirSync(GRAPHS_DIR)) {
        if (name.endsWith('.db') || name === 'active.txt') {
          try { fs.renameSync(path.join(GRAPHS_DIR, name), path.join(oldKgDir, name)); } catch { /* ignore */ }
        } else if (name.endsWith('-wal') || name.endsWith('-shm')) {
          fs.rmSync(path.join(GRAPHS_DIR, name), { force: true });
        }
      }
      for (const name of fs.readdirSync(workGraphDir)) {
        fs.renameSync(path.join(workGraphDir, name), path.join(GRAPHS_DIR, name));
        if (name.endsWith('.db')) kgRestoredCount += 1;
      }
      // 若清单里的 active.txt 指向的库不存在，清掉让它自动选第一个可用图谱
      const pointerFile = path.join(GRAPHS_DIR, 'active.txt');
      try {
        const ptr = fs.readFileSync(pointerFile, 'utf8').trim();
        if (ptr && !fs.existsSync(path.join(GRAPHS_DIR, `${ptr}.db`))) fs.rmSync(pointerFile, { force: true });
      } catch { /* ignore */ }
      if (fs.existsSync(workAssetDir)) {
        fs.mkdirSync(ASSET_DIR, { recursive: true });
        fs.cpSync(workAssetDir, ASSET_DIR, { recursive: true, force: true });
      }
      resetKgForRestore();
    }

    // 4) 恢复 config.json（原子覆盖）
    let configRestored = false;
    if (stagedConfigPath) {
      const targetCfg = loadConfig().config_path;
      fs.mkdirSync(path.dirname(targetCfg), { recursive: true });
      const tmpCfg = `${targetCfg}.restore-tmp`;
      fs.copyFileSync(stagedConfigPath, tmpCfg);
      fs.rmSync(targetCfg, { force: true });
      fs.renameSync(tmpCfg, targetCfg);
      configRestored = true;
    }

    // 清理暂存目录
    fs.rmSync(jobDir, { recursive: true, force: true });

    return {
      ok: true,
      restored: {
        papers: summary.papers,
        trashedPapers: summary.trashedPapers,
        folders: summary.folders,
        tags: summary.tags,
        pdfs: summary.pdfs,
        kgGraphs: kgRestoredCount,
        configRestored,
      },
      safetyBackup: safetyBackupName,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 列出本地 data/backups 下保留的备份/快照文件供界面展示 */
export function listLocalBackups() {
  const dir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && (d.name.endsWith('.zip') || d.name.endsWith('.db')))
    .map((d) => {
      const st = fs.statSync(path.join(dir, d.name));
      return { name: d.name, sizeBytes: st.size, mtime: st.mtime.toISOString(), kind: d.name.endsWith('.zip') ? 'full' : 'db-snapshot' };
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime))
    .slice(0, 50);
}
