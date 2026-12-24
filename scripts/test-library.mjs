/**
 * 书架与论文库阶段 0 单元测试：迁移快照、哈希统一导入、文件夹 CRUD/防环/上移删除、
 * 归类不改 updated_at、自定义标题不被覆盖、软删除/恢复/彻底删除、纯函数 model。
 * 全程使用临时目录（不碰真实用户库）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-lib-test-'));
process.env.PAPERLENS_HOME = tmp;
process.env.PAPERLENS_DATA_DIR = path.join(tmp, 'data');
process.env.PAPERLENS_CONFIG = path.join(tmp, 'config.json');

const dataDir = process.env.PAPERLENS_DATA_DIR;
fs.mkdirSync(dataDir, { recursive: true });
const dbFile = path.join(dataDir, 'papers.db');

// 预先造一个 v0 老库（无 folder_id 等列），验证迁移前快照与回填
{
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'text', text TEXT NOT NULL DEFAULT '', chars INTEGER NOT NULL DEFAULT 0,
      pdf_path TEXT NOT NULL DEFAULT '', reading_md TEXT NOT NULL DEFAULT '', reading_model TEXT NOT NULL DEFAULT '',
      structure_json TEXT NOT NULL DEFAULT '{}', ask_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  legacy
    .prepare('INSERT INTO papers (id, title, source, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('k_legacy1', '老论文一', 'legacy1.pdf', 'text', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  legacy.close();
}

const dbm = await import('../server/paper/db.mjs');
const lib = await import('../server/paper/library.mjs');
const org = await import('../server/paper/organizer.mjs');
const model = await import('../public/library/model.js');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    throw err;
  }
}
const throwsStatus = (fn, status) => {
  let code = 0;
  try { fn(); } catch (e) { code = e.status || 500; }
  assert.equal(code, status, `期望 HTTP ${status}，实际 ${code}`);
};

// 1. 迁移与快照
let conn = dbm.getDb();
await check('迁移后 user_version 升级且生成迁移前快照', () => {
  assert.equal(Number(conn.prepare('PRAGMA user_version').get().user_version), 2);
  const backups = fs.readdirSync(path.join(dataDir, 'backups'));
  assert(backups.some((f) => f.includes('before-v2')), '缺少迁移前快照文件');
  const old = lib.getPaper('k_legacy1');
  assert(old && old.folderId === null && old.sortOrder >= 1024, '老论文应保留原 id 并落在顶层书架');
});

// 2. 文件夹 CRUD / 命名 / 防环 / 深度
const rootA = org.createFolder({ name: '深度学习' }).folder;
const rootB = org.createFolder({ name: '机器人控制' }).folder;
const childRL = org.createFolder({ name: '强化学习', parentId: rootA.id }).folder;

await check('同级名称不区分大小写判重与非法名称拒绝', () => {
  throwsStatus(() => org.createFolder({ name: '深度学习', parentId: rootA.parentId }), 409);
  throwsStatus(() => org.createFolder({ name: 'deep', parentId: null }) && org.createFolder({ name: 'DEEP', parentId: null }), 409);
  throwsStatus(() => org.createFolder({ name: 'a/b' }), 400);
  throwsStatus(() => org.createFolder({ name: '   ' }), 400);
});

await check('嵌套上限 10 层', () => {
  let parentId = null;
  for (let i = 0; i < 10; i++) parentId = org.createFolder({ name: `L${i}`, parentId }).folder.id;
  throwsStatus(() => org.createFolder({ name: 'L10', parentId }), 400);
});

await check('文件夹移动防自指、防环与防层级超限', () => {
  throwsStatus(() => org.moveFolder({ folderId: rootA.id, targetFolderId: rootA.id }), 400);
  throwsStatus(() => org.moveFolder({ folderId: rootA.id, targetFolderId: childRL.id }), 400);
  const moved = org.moveFolder({ folderId: childRL.id, targetFolderId: rootB.id }).folder;
  assert.equal(moved.parentId, rootB.id);
  throwsStatus(() => org.moveFolder({ folderId: rootB.id, targetFolderId: childRL.id }), 400);
  // 子文件夹重名冲突返回 409
  org.createFolder({ name: '同名夹', parentId: rootA.id });
  org.createFolder({ name: '同名夹', parentId: rootB.id });
  throwsStatus(() => org.moveFolder({ folderId: rootA.id && org.listFolders().find((f) => f.parentId === rootA.id && f.name === '同名夹').id, targetFolderId: rootB.id }), 409);
});

// 3. 归类移动、元数据与正文保存隔离
const p1 = lib.savePaper({ title: 'Attention Is All You Need', text: 'abstract body', folderId: rootA.id });
const p2 = lib.savePaper({ title: 'PPO', text: 'ppo body', folderId: rootA.id });

await check('新建论文可指定初始文件夹，更新时不改变归类', () => {
  assert.equal(p1.folderId, rootA.id);
  const moved = org.movePapers({ paperIds: [p1.id], targetFolderId: rootB.id });
  assert.equal(moved.moved, 1);
  const after = lib.getPaper(p1.id);
  assert.equal(after.folderId, rootB.id);
  assert.equal(after.updatedAt, p1.updatedAt, '移动位置绝不能刷新 updated_at');
});

await check('自定义标题不被自动保存文件名覆盖，元数据修改不刷新 updated_at', async () => {
  const metaBefore = lib.getPaper(p1.id);
  org.updatePaperMeta({ id: p1.id, title: 'Transformer 奠基之作', favorite: true });
  const afterMeta = lib.getPaper(p1.id);
  assert.equal(afterMeta.title, 'Transformer 奠基之作');
  assert.equal(afterMeta.favorite, true);
  assert.equal(afterMeta.updatedAt, metaBefore.updatedAt, '修改标题/收藏不得刷新 updated_at');
  const saved = lib.savePaper({ id: p1.id, title: '1706.03762v7', text: 'attention body updated' });
  assert.equal(saved.title, 'Transformer 奠基之作', '展示标题仍应为 custom_title');
  assert.equal(saved.folderId, rootB.id, 'savePaper 不得覆盖 folder_id');
  org.updatePaperMeta({ id: p1.id, title: '' });
  assert.equal(lib.getPaper(p1.id).title, '1706.03762v7', '清空自定义标题后回到基础标题');
});

await check('批量移动幂等与目标不存在时整批回滚', () => {
  const before = lib.getPaper(p2.id).folderId;
  throwsStatus(() => org.movePapers({ paperIds: [p2.id, 'p_not_exist'], targetFolderId: rootB.id }), 404);
  assert.equal(lib.getPaper(p2.id).folderId, before, '失败批次中前面论文的位置也应回滚');
  throwsStatus(() => org.movePapers({ paperIds: [p2.id], targetFolderId: 'f_missing' }), 404);
});

await check('手动排序仅接受同一直属父级', () => {
  org.movePapers({ paperIds: [p1.id, p2.id], targetFolderId: rootA.id });
  org.reorderItems({ folderId: rootA.id, orderedIds: [p2.id, p1.id] });
  assert(lib.getPaper(p2.id).sortOrder < lib.getPaper(p1.id).sortOrder);
  const outside = lib.savePaper({ title: '外部论文', text: 'out', folderId: rootB.id });
  throwsStatus(() => org.reorderItems({ folderId: rootA.id, orderedIds: [p1.id, outside.id] }), 400);
});

// 4. 删除文件夹：内容保留上移
await check('删除非空文件夹默认把论文和子文件夹上移保留', () => {
  const inner = org.createFolder({ name: '待读', parentId: rootA.id }).folder;
  const subPaper = lib.savePaper({ title: '子目录论文', text: 'x', folderId: rootA.id });
  void inner;
  const totalBefore = org.getTree({ limit: 5000 }).total;
  const res = org.deleteFolder({ id: rootA.id, mode: 'promote' });
  assert(res.promotedPapers >= 3);
  assert.equal(org.getTree({ limit: 5000 }).total, totalBefore, '删除文件夹后论文总数不变');
  assert.equal(lib.getPaper(p2.id).folderId, null, '顶级文件夹删除后论文回到顶层书架');
  assert.equal(lib.getPaper(subPaper.id).folderId, null);
});

// 5. 哈希统一导入与去重
const pdfBytes1 = Buffer.from('%PDF-1.4\n% test content alpha\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
const pdfBytes2 = Buffer.from('%PDF-1.4\n% test content beta!\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
const dirX = org.createFolder({ name: '哈希测试A' }).folder;
const dirY = org.createFolder({ name: '哈希测试B' }).folder;
const imp1 = await org.importPdfBytes(pdfBytes1, { name: '原文件名.pdf', targetFolderId: dirX.id });
const imp2 = await org.importPdfBytes(pdfBytes1, { name: '换了名字.pdf', targetFolderId: dirY.id, onDuplicate: 'keep' });
const imp3 = await org.importPdfBytes(pdfBytes1, { name: '第三个名字.pdf', targetFolderId: dirY.id, onDuplicate: 'move' });
await check('统一导入 SHA-256 去重：keep 保持原归类，move 才改归类', () => {
  assert(imp1.paperId && !imp1.reused);
  assert.equal(imp2.reused, true);
  assert.equal(imp2.paperId, imp1.paperId);
  assert.equal(imp2.folderId, dirX.id, 'keep 模式不得改动原文件夹');
  assert.equal(imp2.paper.folderId, dirX.id);
  assert.equal(imp3.paperId, imp1.paperId);
  assert.equal(imp3.locationChanged, true);
  assert.equal(imp3.folderId, dirY.id);
});

await check('不同字节产生不同 paperId，savePdfBuffer 不会把 hash 清空', async () => {
  const imp4 = await org.importPdfBytes(pdfBytes2, { name: '原文件名.pdf', targetFolderId: dirX.id });
  assert.notEqual(imp4.paperId, imp1.paperId);
  lib.savePdfBuffer(imp1.paperId, pdfBytes1, { hash: '' });
  const reloaded = lib.getPaper(imp1.paperId);
  assert.equal(reloaded.pdfHash, lib.pdfSha256(pdfBytes1));
  assert(reloaded.hasPdf);
  assert(fs.existsSync(path.join(dataDir, 'papers', `${imp1.paperId}.pdf`)));
});

await check('给无 PDF 的已有论文补传 PDF 复用原 id，冲突时返回 409', async () => {
  const pdfBytes3 = Buffer.from('%PDF-1.4\n% test content gamma!\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
  const textOnly = lib.savePaper({ title: '纯文本笔记', text: '纯文本内容', kind: 'text' });
  assert.equal(textOnly.hasPdf, false);
  const attached = await org.importPdfBytes(pdfBytes3, { targetPaperId: textOnly.id, name: '补传.pdf' });
  assert.equal(attached.paperId, textOnly.id);
  assert.equal(lib.getPaper(textOnly.id).hasPdf, true);
  const another = lib.savePaper({ title: '另一篇', text: 'other' });
  await assert.rejects(
    org.importPdfBytes(pdfBytes2, { targetPaperId: another.id, name: '冲突.pdf' }),
    (err) => err.status === 409,
  );
});

await check('非 PDF 魔数拒绝导入', async () => {
  await assert.rejects(
    org.importPdfBytes(Buffer.from('not a pdf at all'), { name: 'fake.pdf' }),
    (err) => err.status === 400,
  );
});

// 6. 回收站、恢复与彻底删除
await check('软删除后各列表不可见，恢复回到原目录；原目录已删则回顶层', () => {
  const origFolder = lib.getPaper(imp1.paperId).folderId;
  org.trashPapers({ paperIds: [imp1.paperId] });
  assert(!lib.listPapers().some((p) => p.id === imp1.paperId), 'listPapers 不应返回回收站论文');
  assert(!org.getTree({ limit: 5000 }).papers.some((p) => p.id === imp1.paperId), 'tree 不应返回回收站论文');
  assert(org.listTrash().papers.some((p) => p.id === imp1.paperId));
  org.restorePapers({ paperIds: [imp1.paperId] });
  assert.equal(lib.getPaper(imp1.paperId).folderId, origFolder);
  assert(lib.listPapers().some((p) => p.id === imp1.paperId));

  // 原目录删除（内容已上移顶层）后再恢复 -> 顶层书架
  org.trashPapers({ paperIds: [imp1.paperId] });
  org.deleteFolder({ id: dirY.id, mode: 'promote' });
  org.restorePapers({ paperIds: [imp1.paperId] });
  assert.equal(lib.getPaper(imp1.paperId).folderId, null);

  // 原目录已不存在（悬空 folder_id）时恢复兜底回顶层并计数
  org.trashPapers({ paperIds: [imp1.paperId] });
  conn.prepare("UPDATE papers SET folder_id = 'f_deleted_outside' WHERE id = ?").run(imp1.paperId);
  const r = org.restorePapers({ paperIds: [imp1.paperId] });
  assert(r.restoredToRoot >= 1);
  assert.equal(lib.getPaper(imp1.paperId).folderId, null);
});

await check('彻底删除才清理 PDF 文件并生成快照', () => {
  org.trashPapers({ paperIds: [imp1.paperId] });
  const pdfFile = path.join(dataDir, 'papers', `${imp1.paperId}.pdf`);
  assert(fs.existsSync(pdfFile), '软删除阶段 PDF 文件必须还在');
  const out = org.purgeTrash({ paperIds: [imp1.paperId] });
  assert.equal(out.deleted, 1);
  assert(!fs.existsSync(pdfFile), 'purge 后 PDF 文件应删除');
  assert.equal(lib.getPaper(imp1.paperId), null);
  assert(out.snapshot, 'purge 前应生成快照');
});

// 7. 轻量查询不读大字段、游标分页不漏不重
await check('轻量摘要 SQL 与游标分页正确', () => {
  for (let i = 0; i < 25; i++) lib.savePaper({ title: `批量测试论文 ${i}`, text: 'batch text' });
  const tree1 = org.getTree({ limit: 10 });
  assert.equal(tree1.papers.length, 10);
  assert(tree1.nextCursor);
  assert(!('reading_md' in tree1.papers[0]) && !('blocks' in tree1.papers[0]));
  const tree2 = org.getTree({ limit: 10, cursor: tree1.nextCursor });
  const ids = new Set([...tree1.papers, ...tree2.papers].map((p) => p.id));
  assert.equal(ids.size, 20, '两页游标不应重复');
  const q = org.getItems({ q: '批量测试论文', limit: 8 });
  assert(q.total >= 25 && q.papers.length === 8);
});

// 8. 纯函数 model 测试
await check('前端纯函数 model：路径、防环、排序与过滤', () => {
  const folders = [
    { id: 'f1', name: 'A', parentId: null, sortOrder: 1 },
    { id: 'f2', name: 'B', parentId: 'f1', sortOrder: 1 },
    { id: 'f3', name: 'C', parentId: 'f2', sortOrder: 1 },
  ];
  assert.equal(model.folderPathLabel(folders, 'f3'), 'A / B / C');
  assert.equal(model.folderBreadcrumbs(folders, 'f3').length, 4);
  assert.equal(model.canMoveFolderTo(folders, 'f1', 'f3').ok, false);
  assert.equal(model.canMoveFolderTo(folders, 'f3', null).ok, true);
  assert.deepEqual(model.pruneExpandedIds(['f1', 'ghost'], folders), ['f1']);
  assert.equal(model.translationPercent({ trCount: 5, blockCount: 10 }), 50);
  const ps = [{ id: '1', title: 'Alpha', folderId: 'f1', sortOrder: 2 }, { id: '2', title: 'Beta', folderId: null, sortOrder: 1 }];
  assert.equal(model.filterPapers(ps, { q: 'B', folders }).length, 1);
});

// 9. 内部存储文件名（<id>.pdf / id / <id>__xx.pdf）绝不暴露为展示名
await check('内部存储文件名不进标题、pdfName 与下载名', () => {
  const legacy1 = lib.savePaper({ title: '', source: 'papertrans', kind: 'pdf' });
  lib.savePdfBuffer(legacy1.id, Buffer.from('%PDF-1.4\n% legacy internal name\n%%EOF'), { name: `${legacy1.id}.pdf` });
  const s1 = lib.getPaper(legacy1.id);
  assert.equal(s1.pdfName, '', '系统存储名不应成为 pdfName');
  assert.equal(s1.pdfStoredName, `${legacy1.id}.pdf`, '内部名仅保留在内部字段');
  assert.notEqual(s1.title, legacy1.id);
  assert(!s1.title.includes(legacy1.id), '标题不应包含内部存储 ID');
  assert.notEqual(lib.getPdfName(legacy1.id), `${legacy1.id}.pdf`, '导出/请求文件名不能退化成 <id>.pdf');

  // 模拟旧版已把 title 和 pdf_filename 污染成内部名
  dbm.getDb()
    .prepare("UPDATE papers SET title = ?, pdf_filename = ? WHERE id = ?")
    .run(`${legacy1.id}__internal.pdf`, `${legacy1.id}.pdf`, legacy1.id);
  const s2 = lib.getPaper(legacy1.id);
  assert(!s2.title.includes(legacy1.id) && s2.pdfName === '', '已污染的内部名在摘要中也被过滤');

  dbm.getDb().prepare('UPDATE papers SET title = ? WHERE id = ?').run('SLAM 真实论文标题', legacy1.id);
  assert.equal(lib.getPdfName(legacy1.id), 'SLAM 真实论文标题.pdf', '无原始文件名时回退为标题.pdf');

  const legacy3 = lib.savePaper({ title: '', source: 'VO_Fiorini_1998.pdf', kind: 'pdf' });
  lib.savePdfBuffer(legacy3.id, Buffer.from('%PDF-1.4\n% legacy source name\n%%EOF'), { name: '' });
  const s3 = lib.getPaper(legacy3.id);
  assert.equal(s3.pdfName, 'VO_Fiorini_1998.pdf', 'source 中的真实原始文件名可用');
  assert.equal(s3.title, 'VO_Fiorini_1998');
});

// 10. 手动插位排序（含跨目录 moveIds、整批回滚、updated_at 不变）与纯函数
await check('手动插位排序分配步长、支持跨目录白名单且不改 updated_at', () => {
  const rf = org.createFolder({ name: '插位排序夹' }).folder;
  const rfOther = org.createFolder({ name: '插位外部夹' }).folder;
  const r1 = lib.savePaper({ title: '排序 R1', text: 'r1', folderId: rf.id });
  const r2 = lib.savePaper({ title: '排序 R2', text: 'r2', folderId: rf.id });
  const r3 = lib.savePaper({ title: '排序 R3', text: 'r3', folderId: rf.id });
  const rOut = lib.savePaper({ title: '外部 ROut', text: 'ro', folderId: rfOther.id });
  const readOrdered = (fid) => conn.prepare('SELECT id, folder_id, sort_order, updated_at FROM papers WHERE folder_id = ? ORDER BY sort_order ASC').all(fid);

  const beforeU = Object.fromEntries([r1, r2, r3].map((p) => [p.id, lib.getPaper(p.id).updatedAt]));
  org.reorderItems({ folderId: rf.id, orderedIds: [r3.id, r1.id, r2.id] });
  assert.deepEqual(readOrdered(rf.id).map((r) => r.id), [r3.id, r1.id, r2.id]);
  for (const r of readOrdered(rf.id)) assert.equal(r.updated_at, beforeU[r.id], '排序不得改 updated_at');
  assert.deepEqual(readOrdered(rf.id).map((r) => r.sort_order), [1024, 2048, 3072]);

  // 跨目录拖入插位：moveIds 白名单允许 rOut 并入 rf
  const out = org.reorderItems({ folderId: rf.id, orderedIds: [rOut.id, r3.id, r1.id, r2.id], moveIds: [rOut.id] });
  assert.equal(out.moved, 1);
  assert.deepEqual(readOrdered(rf.id).map((r) => r.id), [rOut.id, r3.id, r1.id, r2.id]);

  // 不在目标目录且不在 moveIds -> 整批回滚
  const rOut2 = lib.savePaper({ title: '外部 ROut2', text: 'ro2', folderId: rfOther.id });
  throwsStatus(() => org.reorderItems({ folderId: rf.id, orderedIds: [r2.id, r1.id, rOut2.id] }), 400);
  assert.deepEqual(readOrdered(rf.id).map((r) => r.id), [rOut.id, r3.id, r1.id, r2.id], '回滚后顺序不变');
  throwsStatus(() => org.reorderItems({ folderId: rf.id, orderedIds: ['p_missing', r1.id] }), 404);

  // 回收站论文不能参与排序
  org.trashPapers({ paperIds: [r2.id] });
  throwsStatus(() => org.reorderItems({ folderId: rf.id, orderedIds: [r2.id, r1.id] }), 409);
  org.restorePapers({ paperIds: [r2.id] });

  assert.equal(model.canInsertReorder({ sortBy: 'manual', scope: 'folder' }), true);
  assert.equal(model.canInsertReorder({ sortBy: 'updated', scope: 'folder' }), false);
  assert.equal(model.canInsertReorder({ sortBy: 'manual', scope: 'all' }), false);
  assert.equal(model.canInsertReorder({ sortBy: 'manual', scope: 'folder', query: 'x' }), false);
  assert.equal(model.canInsertReorder({ sortBy: 'manual', scope: 'folder', activeTagId: 't1' }), false);
  assert.deepEqual(model.computeManualReorder(['a', 'b', 'c'], ['c'], 'a', 'before'), ['c', 'a', 'b']);
  assert.deepEqual(model.computeManualReorder(['a', 'b', 'c'], ['c'], 'a', 'after'), ['a', 'c', 'b']);
  assert.deepEqual(model.computeManualReorder(['a', 'b', 'c'], ['x'], 'b', 'after'), ['a', 'b', 'x', 'c']);
  assert.deepEqual(model.computeManualReorder(['a', 'b', 'c'], ['a'], 'a', 'before'), ['a', 'b', 'c']);
  assert.equal(model.insertPositionForRatio(0.3), 'before');
  assert.equal(model.insertPositionForRatio(0.7), 'after');
});

// 11. 标签 / 专题多归属
const tagsMod = await import('../server/paper/tags.mjs');
await check('标签 CRUD、多归属 any/all、回收站过滤、恢复保留与删标签保论文', () => {
  const tp1 = lib.savePaper({ title: '标签论文 P1', text: 'p1' });
  const tp2 = lib.savePaper({ title: '标签论文 P2', text: 'p2' });
  const tRag = tagsMod.createTag({ name: 'RAG专题', color: '#3B82F6' }).tag;
  const tSur = tagsMod.createTag({ name: '综述盘点' }).tag;
  throwsStatus(() => tagsMod.createTag({ name: 'rag专题' }), 409, '标签重名（忽略大小写）应 409');
  throwsStatus(() => tagsMod.createTag({ name: 'bad color', color: 'blue' }), 400);
  throwsStatus(() => tagsMod.createTag({ name: '   ' }), 400);

  tagsMod.setPaperTags({ paperIds: [tp1.id], tagIds: [tRag.id, tSur.id] });
  tagsMod.setPaperTags({ paperIds: [tp2.id], tagIds: [tRag.id] });
  assert.equal(tagsMod.paperIdsForTags([tRag.id, tSur.id], { mode: 'any' }).length, 2);
  assert.deepEqual(tagsMod.paperIdsForTags([tRag.id, tSur.id], { mode: 'all' }), [tp1.id]);
  assert.equal(tagsMod.listTags().find((t) => t.id === tRag.id).paperCount, 2);

  tagsMod.assignTags({ paperIds: [tp2.id], addTagIds: [tSur.id] });
  assert.equal(tagsMod.paperIdsForTags([tRag.id, tSur.id], { mode: 'all' }).length, 2);

  org.trashPapers({ paperIds: [tp1.id] });
  assert.equal(tagsMod.listTags().find((t) => t.id === tRag.id).paperCount, 1, '回收站论文不计入标签论文数');
  assert.equal(tagsMod.paperIdsForTags([tRag.id], { mode: 'any' }).length, 1);
  throwsStatus(() => tagsMod.setPaperTags({ paperIds: [tp1.id], tagIds: [tRag.id] }), 409);
  org.restorePapers({ paperIds: [tp1.id] });
  assert(tagsMod.attachTagIds([lib.getPaper(tp1.id)])[0].tagIds.includes(tRag.id), '回收站恢复后标签保留');

  tagsMod.updateTag({ id: tSur.id, name: '综述与盘点' });
  assert(tagsMod.listTags().some((t) => t.name === '综述与盘点'));
  tagsMod.deleteTag({ id: tRag.id });
  assert(lib.getPaper(tp1.id) && lib.getPaper(tp2.id), '删除标签绝不能删论文');
  assert(!tagsMod.listTags().some((t) => t.id === tRag.id));
  assert(!tagsMod.attachTagIds([lib.getPaper(tp1.id)])[0].tagIds.includes(tRag.id));
  assert(tagsMod.attachTagIds([lib.getPaper(tp1.id)])[0].tagIds.includes(tSur.id), '删一个标签不影响另一标签');
});

// 12. 文件夹 / 标签专题知识子图
const kgScope = await import('../server/paper/kg-scope.mjs');
await check('专题知识子图纯函数筛选、stub 保留与跨论文对比', () => {
  const fakeLib = {
    version: 1,
    sources: [
      { id: 's1', title: 'Paper A', meta: { paperId: 'pa' } },
      { id: 's2', title: 'Paper B', meta: { paperId: 'pb' } },
      { id: 's3', title: 'Paper C', meta: { paperId: 'pc' } },
    ],
    concepts: [
      { id: 'c1', name: 'Transformer', sourceIds: ['s1', 's2'], stub: 0 },
      { id: 'c2', name: 'Attention', sourceIds: ['s1'], stub: 0 },
      { id: 'c3', name: 'Diffusion', sourceIds: ['s3'], stub: 0 },
      { id: 'c4', name: 'PrereqBasic', sourceIds: [], stub: 1 },
    ],
    edges: [
      { from: 'c4', to: 'c1', type: 'prereq' },
      { from: 'c1', to: 'c3', type: 'extends' },
    ],
    layout: { dag: { c1: { x: 1, y: 2 }, c3: { x: 9, y: 9 } }, mind: {} },
  };
  const sub = kgScope.computeScopeSubset(fakeLib, ['pa', 'pb'], { titleOf: { pa: '甲文', pb: '乙文' } });
  assert.deepEqual(new Set(sub.library.concepts.map((c) => c.id)), new Set(['c1', 'c2', 'c4']), '保留直接概念与 1 跳 stub 前置，排除范围外 c3');
  assert.equal(sub.library.edges.length, 1, '范围外端点的边应被剔除');
  assert.equal(sub.library.sources.length, 2);
  assert.equal(sub.comparison.sharedTotal, 1);
  assert.equal(sub.comparison.sharedConcepts[0].name, 'Transformer');
  assert.equal(sub.comparison.pairSimilarity.length, 1);
  assert.equal(sub.comparison.pairSimilarity[0].jaccard, 0.5, '{c1,c2} 与 {c1} 的 Jaccard 应为 0.5');
  assert.equal(sub.comparison.perPaper.find((p) => p.paperId === 'pa').title, '甲文');
  assert(sub.library.layout.dag.c1 && !sub.library.layout.dag.c3, '布局坐标只保留范围内概念');
});

await check('专题范围解析（文件夹含子目录 + 标签交集）与另存独立图谱', () => {
  const fTop = org.createFolder({ name: 'KG范围顶层' }).folder;
  const fSub = org.createFolder({ name: 'KG范围子层', parentId: fTop.id }).folder;
  const kp1 = lib.savePaper({ title: '子图谱论文一', text: 'k1', folderId: fSub.id });
  const kp2 = lib.savePaper({ title: '子图谱论文二', text: 'k2', folderId: fTop.id });
  const kt = tagsMod.createTag({ name: 'KG子图标签' }).tag;
  tagsMod.setPaperTags({ paperIds: [kp1.id, kp2.id], tagIds: [kt.id] });

  const byFolder = kgScope.resolveScopePaperIds({ folderId: fTop.id, includeSubfolders: true });
  assert(byFolder.includes(kp1.id) && byFolder.includes(kp2.id), '含子文件夹时应包含子层论文');
  const noSub = kgScope.resolveScopePaperIds({ folderId: fTop.id, includeSubfolders: false });
  assert(!noSub.includes(kp1.id) && noSub.includes(kp2.id));
  const both = kgScope.resolveScopePaperIds({ folderId: fTop.id, tagIds: [kt.id] });
  assert(both.includes(kp1.id) && both.length >= 2);

  // 往当前图谱导入两篇资料，测试 buildScopeGraph 与 materializeScopeGraph
  return import('../server/kg/store.mjs').then(async (kgStore) => {
    const prevActive = kgStore.getActiveGraphId();
    const tmpG = kgStore.createGraph({ name: '单测临时图谱' });
    let mat = null;
    try {
      kgStore.importLibrary({
        sources: [
          { id: 'ks1', kind: 'paper', title: kp1.title, text: '正文一', meta: { paperId: kp1.id } },
          { id: 'ks2', kind: 'paper', title: kp2.title, text: '正文二', meta: { paperId: kp2.id } },
        ],
        concepts: [
          { id: 'kc1', name: 'ScopeConceptA', sourceIds: ['ks1', 'ks2'] },
          { id: 'kc2', name: 'ScopeConceptB', sourceIds: ['ks2'] },
        ],
        edges: [{ from: 'kc1', to: 'kc2', type: 'related' }],
      });
      const scoped = kgScope.buildScopeGraph({ tagIds: [kt.id] });
      assert.equal(scoped.coverage.totalPapers, 2);
      assert.equal(scoped.counts.sources, 2);
      assert.equal(scoped.comparison.sharedTotal, 1);

      mat = kgScope.materializeScopeGraph({ tagIds: [kt.id], name: '自动测试专题图谱' });
      assert.equal(mat.ok, true);
      assert(mat.graphId && mat.graphId !== tmpG.id, '另存应新建独立图谱');
      assert.equal(mat.library.sources.length, 2, '另存的专题图谱含资料');
    } finally {
      // 切回原激活图谱，避免影响后续备份测试的 active 指针
      const cur = kgStore.listGraphs().find((g) => g.name === '单测临时图谱');
      if (cur) kgStore.deleteGraph?.(cur.id);
      if (prevActive && kgStore.graphExists(prevActive)) kgStore.activateGraph(prevActive);
      if (mat.graphId && kgStore.graphExists(mat.graphId)) kgStore.deleteGraph?.(mat.graphId);
      if (prevActive && kgStore.graphExists(prevActive)) kgStore.activateGraph(prevActive);
    }
  });
});

// 13. 重复论文检测与合并
const mergeMod = await import('../server/paper/merge.mjs');
const kgStore = await import('../server/kg/store.mjs');
let mergePair = null;
await check('重复组合并：字段来源预览生效、并集补缺、PDF 继承、快照、副记录可恢复、KG 重指向', async () => {
  const fm = org.createFolder({ name: '重复合并测试夹' }).folder;
  const tagA = tagsMod.createTag({ name: '合并标签甲' }).tag;
  const tagB = tagsMod.createTag({ name: '合并标签乙' }).tag;
  const d1 = lib.savePaper({ title: 'Deep Residual Learning Survey Original', text: '短正文', folderId: fm.id });
  const d2 = lib.savePaper({ title: 'Deep Residual Learning Survey Original (v2)', text: '这是一段更长更完整的正文内容用于合并测试', folderId: fm.id });
  const donorPdf = Buffer.from('%PDF-1.4\n% donor duplicate PDF content unique 12345\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
  await org.importPdfBytes(donorPdf, { targetPaperId: d2.id, name: 'resnet-v2.pdf' });
  const sameHash = 'c'.repeat(64);
  conn.prepare('UPDATE papers SET pdf_hash = ?, tr_json = ?, ask_json = ? WHERE id = ?')
    .run(sameHash, JSON.stringify([{ text: 'hello', zh: '你好' }]), JSON.stringify([{ q: 'Q1', a: 'A1' }]), d1.id);
  conn.prepare('UPDATE papers SET pdf_hash = ?, tr_json = ?, ask_json = ?, is_favorite = 1 WHERE id = ?')
    .run(sameHash, JSON.stringify([{ text: 'hello', zh: '哈喽（副记录译文不应覆盖主记录）' }, { text: 'world', zh: '世界' }]), JSON.stringify([{ q: 'Q1', a: 'A1b' }, { q: 'Q2', a: 'A2' }]), d2.id);
  tagsMod.setPaperTags({ paperIds: [d1.id], tagIds: [tagA.id] });
  tagsMod.setPaperTags({ paperIds: [d2.id], tagIds: [tagB.id] });

  // 图谱资料挂到副记录 d2，合并后应重指向主记录 d1
  kgStore.importLibrary({ sources: [{ id: 'src-merge-d2', kind: 'paper', title: d2.title, text: '正文', meta: { paperId: d2.id } }] });

  const dups = mergeMod.listDuplicateCandidates();
  const grp = dups.groups.find((g) => g.papers.some((p) => p.id === d1.id) && g.papers.some((p) => p.id === d2.id));
  assert(grp && grp.reason === 'sameHash', '同 SHA-256 的两条记录应归为 sameHash 组');

  const prevDefault = mergeMod.previewDuplicateMerge({ primaryId: d1.id, secondaryIds: [d2.id] });
  assert.equal(prevDefault.plan.stats.trCount, 2, '默认译文取并集（主记录优先）');
  assert.equal(prevDefault.plan.stats.askCount, 2, '默认追问去重并集');

  const prevCustom = mergeMod.previewDuplicateMerge({ primaryId: d1.id, secondaryIds: [d2.id], fieldSources: { text: d1.id, translations: d2.id } });
  assert.equal(prevCustom.plan.stats.chars, '短正文'.length, '指定正文来源为主记录时按主记录长度');
  assert.equal(prevCustom.plan.stats.trCount, 2, '指定译文来源副记录时取副记录全部译文');
  assert(prevCustom.plan.fieldSources.translations === d2.id);

  const d1BeforePdfPath = conn.prepare('SELECT pdf_path FROM papers WHERE id = ?').get(d2.id).pdf_path;
  const res = await mergeMod.mergeDuplicatePapers({
    primaryId: d1.id,
    secondaryIds: [d2.id],
    fieldSources: { text: d2.id, translations: 'merge' },
  });
  assert(res.ok && res.mergedCount === 1 && res.snapshot, '合并成功且生成快照');
  assert(fs.existsSync(path.join(dataDir, 'backups', res.snapshot)), '合并前快照文件存在');

  const after = lib.getPaper(d1.id);
  assert(after.hasPdf && after.kind === 'pdf', '主记录继承 PDF 后 kind 必须为 pdf');
  assert.equal(after.text, '这是一段更长更完整的正文内容用于合并测试', 'fieldSources.text 必须生效');
  assert(after.folderId === fm.id, '合并后归类保持主记录原目录');
  assert.equal(tagsMod.attachTagIds([after])[0].tagIds.length, 2, '标签取并集');
  assert.equal(after.favorite, true, '收藏状态取并集');
  const trObj = JSON.parse(conn.prepare('SELECT tr_json FROM papers WHERE id = ?').get(d1.id).tr_json);
  assert.equal(trObj.find((x) => x.text === 'hello').zh, '你好', '并集时主记录已有译文优先');
  assert(trObj.some((x) => x.text === 'world'), '副记录新译文并入');

  // 副记录只进回收站，不物理删除；文件也未删
  assert(lib.getPaper(d2.id)?.deletedAt, '副记录应有 deleted_at 标记');
  assert(!lib.listPapers().some((p) => p.id === d2.id), '副记录不出现在正常论文列表');
  assert(org.listTrash().papers.some((p) => p.id === d2.id));
  assert(fs.existsSync(d1BeforePdfPath), '合并绝不物理删除副记录 PDF 文件');

  // KG 资料重指向主记录
  const relinked = kgStore.loadLibrary().sources.find((s) => s.id === 'src-merge-d2');
  assert.equal(relinked?.meta?.paperId, d1.id, 'KG 资料 meta.paperId 应重指向主记录');
  assert.equal(res.kgSourcesRelinked, 1);
  mergePair = { primaryId: d1.id, trashedSecondaryId: d2.id, folderId: fm.id };
});

// 14. 目录结构清单导出 / 导入
const structureMod = await import('../server/paper/structure.mjs');
await check('目录结构清单：哈希/标题匹配、dryRun 回滚无残留、非破坏合并且不建空记录', () => {
  const srcFolder = org.createFolder({ name: '清单源目录' }).folder;
  const sp = lib.savePaper({ title: 'Structure Move Target Paper', text: 's-body', folderId: srcFolder.id });
  const m0 = structureMod.buildStructureManifest();
  assert(m0.format === 'paperlens-library-structure' && m0.version === 1);
  assert(m0.folders.some((f) => f.path === '清单源目录'));

  const mod = structuredClone(m0);
  mod.folders.push(
    { path: '跨机总目录', name: '跨机总目录', parentPath: '', sortOrder: 1 },
    { path: '跨机总目录 / 子层', name: '子层', parentPath: '跨机总目录', sortOrder: 1 },
  );
  mod.tags.push({ name: '清单新增标签', color: '#112233' });
  const beforePapersCount = lib.listPapers().length;
  mod.assignments.push({
    id: 'nonexistent-id-999',
    hash: 'f'.repeat(64),
    title: '绝不存在的标题 ZZNeverMatch',
    rawTitle: '绝不存在的标题 ZZNeverMatch',
    folderPath: '跨机总目录 / 子层',
    tags: ['清单新增标签'],
    favorite: true,
    sortOrder: 1,
  });
  const targetAssign = mod.assignments.find((a) => a.id === sp.id);
  targetAssign.folderPath = '跨机总目录 / 子层';
  targetAssign.tags = ['清单新增标签'];
  targetAssign.favorite = true;

  const foldersBefore = org.listFolders().length;
  const spUpdatedBefore = lib.getPaper(sp.id).updatedAt;
  const dry = structureMod.importStructureManifest({ manifest: mod, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.matchedPapers, m0.assignments.length, 'dryRun 应匹配全部原有活跃论文');
  assert.equal(dry.movedPapers, realMoveCount(mod, m0), 'dryRun 移动篇数与真实变化一致');
  assert(dry.unmatched.some((u) => u.title.includes('ZZNeverMatch')), '未匹配项进入 unmatched');
  assert.equal(org.listFolders().length, foldersBefore, 'dryRun 不得新建文件夹');
  assert(!tagsMod.listTags().some((t) => t.name === '清单新增标签'), 'dryRun 不得创建标签');
  assert.equal(lib.getPaper(sp.id).folderId, srcFolder.id, 'dryRun 不得移动论文');

  const real = structureMod.importStructureManifest({ manifest: mod, dryRun: false });
  assert.equal(real.dryRun, false);
  assert.equal(real.matchedPapers, m0.assignments.length, '哈希/id 应匹配原有全部活跃论文');
  assert.equal(real.movedPapers, dry.movedPapers, '正式导入与预演的移动统计一致');
  assert.equal(lib.listPapers().length, beforePapersCount, '未匹配论文绝不建空记录');
  const childFolder = org.listFolders().find((f) => f.name === '子层');
  assert(childFolder && childFolder.parentId === org.listFolders().find((f) => f.name === '跨机总目录').id);
  const spAfter = lib.getPaper(sp.id);
  assert.equal(spAfter.folderId, childFolder.id, '正式导入后论文移到目标路径');
  assert.equal(spAfter.favorite, true);
  assert.equal(spAfter.updatedAt, spUpdatedBefore, '结构导入归类不刷新 updated_at');
  assert(tagsMod.listTags().some((t) => t.name === '清单新增标签'));
  throwsStatus(() => structureMod.importStructureManifest({ manifest: { format: 'wrong-format' } }), 400);
});

// 15. ZIP 读写、CRC 校验与 Zip Slip 防护
const zipMod = await import('../server/paper/zip.mjs');
await check('ZIP 读写往返、CRC 篡改拦截与 Zip Slip 拒绝', () => {
  const zipPath = path.join(tmp, 'unit-test.zip');
  const zw = new zipMod.ZipWriter(zipPath);
  zw.addBuffer('dir/hello.txt', 'hello paperlens zip', { compress: true });
  zw.addBuffer('plain.bin', Buffer.from([1, 2, 3, 4, 255, 0, 128]), { compress: false });
  assert.throws(() => zw.addBuffer('../evil.txt', 'x'), /不安全/);
  zw.close();

  const entries = zipMod.readZipDirectory(zipPath);
  assert.equal(entries.length, 2);
  const hello = entries.find((e) => e.name === 'dir/hello.txt');
  assert.equal(zipMod.readZipEntryBuffer(zipPath, hello).toString('utf8'), 'hello paperlens zip');
  const outBin = path.join(tmp, 'extracted-plain.bin');
  zipMod.extractZipEntryToFile(zipPath, entries.find((e) => e.name === 'plain.bin'), outBin);
  assert.deepEqual([...fs.readFileSync(outBin)], [1, 2, 3, 4, 255, 0, 128]);

  // 内存中篡改 crc32 字段 -> read 与 extract 都必须拒绝并清理半成品
  const badEntry = { ...hello, crc32: (hello.crc32 ^ 1) >>> 0 };
  assert.throws(() => zipMod.readZipEntryBuffer(zipPath, badEntry), /CRC/);
  const badDest = path.join(tmp, 'should-not-exist.txt');
  assert.throws(() => zipMod.extractZipEntryToFile(zipPath, badEntry, badDest), /CRC|校验/);
  assert(!fs.existsSync(badDest), 'CRC 校验失败时不得留下半成品文件');

  // 把中央目录里的 'plain.bin'（9字节）原地改成 '../evil.'（9字节）测试 Zip Slip
  const raw = fs.readFileSync(zipPath);
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  let pos = raw.indexOf(cdSig);
  let replaced = false;
  while (pos >= 0) {
    const nLen = raw.readUInt16LE(pos + 28);
    if (nLen === 9 && raw.toString('utf8', pos + 46, pos + 55) === 'plain.bin') {
      raw.write('../evil.', pos + 46, 'utf8');
      replaced = true;
      break;
    }
    pos = raw.indexOf(cdSig, pos + 4);
  }
  assert(replaced, '测试应成功定位中央目录条目');
  const slipZip = path.join(tmp, 'zipslip.zip');
  fs.writeFileSync(slipZip, raw);
  assert.throws(() => zipMod.readZipDirectory(slipZip), /不安全路径/);
  assert.equal(zipMod.isSafeZipName('C:/evil'), false);
  assert.equal(zipMod.isSafeZipName('/abs'), false);
  assert.equal(zipMod.isSafeZipName('a/b/c.json'), true);
});
function realMoveCount(modManifest, origManifest) {
  const origMap = new Map(origManifest.assignments.map((a) => [a.id, a.folderPath]));
  return modManifest.assignments.filter((a) => origMap.has(a.id) && origMap.get(a.id) !== a.folderPath).length;
}

// 16. 1000 篇轻量分页与查询性能实测
await check('1000+ 篇游标分页不漏不重且轻量查询性能达标', () => {
  const box = org.createFolder({ name: '千篇压测夹' }).folder;
  const stamp = new Date().toISOString();
  const ins = conn.prepare(
    "INSERT INTO papers (id, title, source, kind, text, chars, folder_id, sort_order, created_at, updated_at) VALUES (?, ?, 'bench.pdf', 'pdf', 'abstract text for benchmark', 22, ?, ?, ?, ?)",
  );
  conn.exec('BEGIN');
  try {
    for (let i = 0; i < 1050; i++) {
      ins.run(`p_bench_${String(i).padStart(5, '0')}`, `Benchmark Paper ${i} Transformers`, box.id, (i + 1) * 1024, stamp, stamp);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }

  const seen = new Set();
  let cursor = '';
  let pages = 0;
  do {
    const page = org.getItems({ folderId: box.id, limit: 200, cursor });
    assert(page.papers.length <= 200);
    for (const p of page.papers) {
      assert(!seen.has(p.id), `分页出现重复 id：${p.id}`);
      seen.add(p.id);
      assert(!('text' in p) && !('reading_md' in p), '摘要接口绝不返回正文大字段');
    }
    cursor = page.nextCursor || '';
    pages += 1;
  } while (cursor && pages < 20);
  assert.equal(seen.size, 1050, '1050 篇论文游标遍历不重不漏');

  const t0 = performance.now();
  for (let i = 0; i < 10; i++) {
    org.getTree({ limit: 500 });
    org.getItems({ folderId: box.id, limit: 60, q: 'Transformers' });
  }
  const avgMs = (performance.now() - t0) / 10;
  console.log(`   千篇压测：单次 tree(500)+items(60) 平均耗时 ${avgMs.toFixed(1)}ms`);
  assert(avgMs < 500, `轻量查询性能过慢：${avgMs.toFixed(1)}ms`);
});

// 17. 统一备份与恢复两阶段闭环（放最后，因为会热替换当前库与 PDF 目录）
const backupMod = await import('../server/paper/backup.mjs');
await check('统一备份导出 → 暂存校验 → 热恢复（目录/标签/回收站/封面/PDF/配置/路径重映射/安全包）', async () => {
  const { Readable } = await import('node:stream');
  const { loadConfig } = await import('../server/shared/config.mjs');
  const bf = org.createFolder({ name: '备份专属文件夹' }).folder;
  const bpPdfBytes = Buffer.from('%PDF-1.4\n% backup restore PDF payload 987654321\n%%EOF\n');
  const imp = await org.importPdfBytes(bpPdfBytes, { targetFolderId: bf.id, name: 'backup-paper.pdf' });
  const bp = lib.getPaper(imp.paperId);
  const bTag = tagsMod.createTag({ name: '备份验证标签' }).tag;
  tagsMod.setPaperTags({ paperIds: [bp.id], tagIds: [bTag.id] });
  org.saveCover(bp.pdfHash, Buffer.from('fake-cover-blob-xyz'), { mime: 'image/webp', width: 10, height: 20 });

  const cfgPath = loadConfig().config_path;
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ base_url: 'https://backup-before.example', model: 'model-before-restore' }), 'utf8');

  const bundle = backupMod.createFullBackupZip({ includeConfig: true, includeKg: true, label: 'unit-backup' });
  const zipBuf = fs.readFileSync(bundle.zipPath);
  assert(zipBuf[0] === 0x50 && zipBuf[1] === 0x4b, '备份包应为 ZIP (PK 头)');
  const entries = zipMod.readZipDirectory(bundle.zipPath).map((e) => e.name);
  assert(entries.includes('data/papers.db') && entries.includes('manifest.json') && entries.includes('structure.json'));
  const inspected = backupMod.inspectBackupZip(bundle.zipPath);
  assert.equal(inspected.summary.dbIntegrity, 'ok');
  assert(inspected.summary.pdfs >= 1 && inspected.summary.trashedPapers >= 1 && inspected.summary.tags >= 1);

  // 阶段 1：流式暂存并校验
  const staged = await backupMod.stageUploadedBackup(Readable.from([zipBuf]));
  assert(staged.ok && /^[a-f0-9]{24}$/.test(staged.token));
  assert.equal(staged.summary.papers, inspected.summary.papers);

  // 垃圾文件上传校验拒绝
  await assert.rejects(
    backupMod.stageUploadedBackup(Readable.from([Buffer.from('not a zip at all, garbage bytes')])),
    (err) => err.status === 400,
  );

  // 破坏当前现场：移动归类、删标签、建额外文件夹、破坏 PDF 文件、改配置
  org.movePapers({ paperIds: [bp.id], targetFolderId: null });
  tagsMod.deleteTag({ id: bTag.id });
  const extraFolder = org.createFolder({ name: '恢复后应消失的新目录' }).folder;
  const livePdfPath = path.join(dataDir, 'papers', `${bp.id}.pdf`);
  fs.writeFileSync(livePdfPath, Buffer.from('CORRUPTED AFTER BACKUP'), 'utf8');
  fs.writeFileSync(cfgPath, JSON.stringify({ base_url: 'https://after.example', model: 'model-after' }), 'utf8');
  assert(!tagsMod.listTags().some((t) => t.id === bTag.id));

  // 阶段 2：执行恢复
  const restored = backupMod.restoreStagedBackup({ token: staged.token, restoreConfig: true, restoreKg: true });
  assert(restored.ok && restored.safetyBackup, '恢复成功且生成 before-restore 安全备份');
  assert(fs.existsSync(path.join(dataDir, 'backups', restored.safetyBackup)));

  const bpAfter = lib.getPaper(bp.id);
  assert(bpAfter && bpAfter.folderId === bf.id, '恢复后归类回到备份时的文件夹');
  assert.equal(tagsMod.listTags().filter((t) => t.name === '备份验证标签').length, 1, '备份标签恢复');
  assert(tagsMod.attachTagIds([bpAfter])[0].tagIds.includes(bTag.id), '论文与标签关联恢复');
  assert(!org.listFolders().some((f) => f.id === extraFolder.id), '备份后新建的文件夹在恢复后消失');
  assert(org.listTrash().papers.some((p) => p.id === mergePair.trashedSecondaryId), '回收站状态随库完整恢复');
  assert(org.getCover(bp.pdfHash), '封面 BLOB 随库恢复');
  conn = dbm.getDb();
  assert.equal(conn.prepare('SELECT pdf_path FROM papers WHERE id = ?').get(bp.id).pdf_path, livePdfPath, 'pdf_path 重映射到当前 PDF 目录');
  assert.deepEqual(fs.readFileSync(livePdfPath), bpPdfBytes, '被覆盖的 PDF 原件应从备份包完整还原');
  const cfgAfter = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfgAfter.model, 'model-before-restore', '勾选恢复配置后 config.json 被还原');
  assert(backupMod.listLocalBackups().some((b) => b.name === restored.safetyBackup));

  bundle.cleanup();
});

console.log(`\nlibrary tests ok (${passed} groups)`);
try { dbm.closeDbForTest(); } catch { /* ignore */ }
try { kgStore.resetForRestore?.(); } catch { /* ignore */ }
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
