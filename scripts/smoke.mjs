/**
 * 跨平台冒烟测试：用临时数据目录启动服务，检查关键接口与本地前端资源。
 * 不写用户目录、不读取用户配置，跑完即清理。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.SMOKE_PORT || 5100 + Math.floor(Math.random() * 800));
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-smoke-'));
const env = {
  ...process.env,
  PORT: String(PORT),
  HOST: '127.0.0.1',
  PAPERLENS_HOME: tmp,
  PAPERLENS_CONFIG: path.join(tmp, 'config.json'),
  PAPERLENS_DATA_DIR: path.join(tmp, 'data'),
};

const child = spawn(process.execPath, ['server/index.mjs'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (chunk) => {
  logs += chunk;
});
child.stderr.on('data', (chunk) => {
  logs += chunk;
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHealth() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      /* 服务还没起来 */
    }
    await sleep(150);
  }
  throw new Error(`服务没有在 15 秒内启动：\n${logs}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const health = await waitForHealth();
  assert(health.ok && health.kg === true, 'health 接口没有同时报告图谱');

  const home = await fetch(`${BASE}/`);
  assert(home.status === 200, `首页状态 ${home.status}`);
  const html = await home.text();
  assert(html.includes('id="view-kg"'), '首页缺少图谱视图（单页外壳）');

  const kg = await fetch(`${BASE}/api/kg/state`);
  assert(kg.ok, `图谱状态 ${kg.status}`);
  const kgState = await kg.json();
  assert(Array.isArray(kgState.library?.sources), '图谱 library.sources 缺失');

  const papers = await fetch(`${BASE}/api/paper/library`);
  assert(papers.ok, `论文库 ${papers.status}`);
  const paperState = await papers.json();
  assert(Array.isArray(paperState.papers), '论文库 papers 缺失');

  // 三视图外壳
  assert(html.includes('id="view-translate"'), '首页缺少翻译视图（三视图外壳）');
  assert(html.includes('id="sidebar"'), '首页缺少共享侧栏');

  // 翻译侧：存储适配层 + 服务目录 + 静态资源
  const storeStats = await fetch(`${BASE}/api/store/stats`);
  assert(storeStats.ok, `翻译存储统计 ${storeStats.status}`);
  const storeJson = await storeStats.json();
  assert(storeJson.engine === 'node:sqlite', '翻译存储没有落到论文库 SQLite');
  const storeProjects = await fetch(`${BASE}/api/store/projects`);
  assert(storeProjects.ok, `翻译历史列表 ${storeProjects.status}`);
  const providers = await fetch(`${BASE}/api/translate/providers`);
  assert(providers.ok, `翻译服务目录 ${providers.status}`);
  const catalog = await providers.json();
  assert(Array.isArray(catalog.providers) && catalog.providers.length, '翻译服务目录为空');
  for (const asset of ['/translate/app.js', '/translate/styles.css', '/sidebar.css', '/shell.css']) {
    const res = await fetch(BASE + asset);
    assert(res.status === 200, `翻译页资源不可访问：${asset}`);
  }

  // 空库上建一篇：open（原始字节）→ blocks → translate → 翻译侧读回
  const sample = await fetch(`${BASE}/sample/example.pdf`);
  assert(sample.status === 200, '示例 PDF 不可访问');
  const bytes = Buffer.from(await sample.arrayBuffer());
  const opened = await fetch(`${BASE}/api/paper/open?name=example.pdf&hash=smoke-hash`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf' },
    body: bytes,
  });
  assert(opened.ok, `打开 PDF ${opened.status}`);
  const openedJson = await opened.json();
  assert(openedJson.paper?.id, '打开 PDF 没有返回 paperId');
  const again = await fetch(`${BASE}/api/paper/open?name=example.pdf&hash=smoke-hash`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf' },
    body: bytes,
  }).then((r) => r.json());
  assert(again.reused === true, '同一份 PDF 没有按 hash 复用（会产生重复论文）');

  const paperId = openedJson.paper.id;
  const blocks = await fetch(`${BASE}/api/paper/blocks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: paperId,
      hash: 'smoke-hash',
      blocks: [{ page: 0, order: 0, text: 'Hello world', x: 0, y: 0, w: 10, h: 10 }],
    }),
  }).then((r) => r.json());
  assert(blocks.ok && blocks.count === 1, '写分块失败');
  const tr = await fetch(`${BASE}/api/paper/translate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: paperId, items: [{ text: 'Hello world', zh: '你好世界' }] }),
  }).then((r) => r.json());
  assert(tr.ok && tr.trCount === 1, '写译文失败');
  const readBack = await fetch(`${BASE}/api/store/project/${paperId}`).then((r) => r.json());
  assert(readBack.project?.translations?.[0]?.zh === '你好世界', '翻译侧读不回刚写的译文');
  assert(readBack.project?.overrides, '工程数据缺少 overrides 字段');
  const pdfBack = await fetch(`${BASE}/api/store/project/${paperId}/pdf`);
  assert(pdfBack.status === 200, '翻译侧读不回 PDF 原件');

  // 书架与论文库：文件夹、统一导入、归类不改 updated_at、回收站与恢复
  const postJson = async (p, body, method = 'POST') => {
    const r = await fetch(BASE + p, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const j = await r.json().catch(() => ({}));
    assert(r.ok && j.ok !== false, `${method} ${p} 失败：${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  assert(html.includes('id="view-shelf"'), '首页缺少书架视图（四视图外壳）');
  const folderA = (await postJson('/api/library/folders/create', { name: '强化学习' })).folder;
  const folderB = (await postJson('/api/library/folders/create', { name: '待复现' })).folder;
  assert(folderA?.id && folderB?.id, '新建文件夹没有返回 id');

  // 翻译页此前导入的 PDF 再换名字通过统一 import-pdf 导入：必须复用同一个 paperId
  const reImport = await fetch(`${BASE}/api/library/import-pdf?name=renamed.pdf&folderId=${folderA.id}&onDuplicate=keep`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf' },
    body: bytes,
  }).then((r) => r.json());
  assert(reImport.ok && reImport.reused && reImport.paperId === paperId, '统一 import-pdf 未复用已有 paperId');
  assert(reImport.folderId === null, '重复导入 keep 模式不应改变原顶层归类');

  // 新字节 PDF 导入到指定文件夹
  const variantBytes = Buffer.concat([bytes, Buffer.from('\n% shelf variant\n')]);
  const variantImport = await fetch(`${BASE}/api/library/import-pdf?name=variant.pdf&folderId=${folderA.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf' },
    body: variantBytes,
  }).then((r) => r.json());
  assert(variantImport.ok && !variantImport.reused && variantImport.folderId === folderA.id, '导入到指定文件夹失败');
  const variantId = variantImport.paperId;

  const folderItemsBefore = await fetch(`${BASE}/api/library/items?folderId=${folderA.id}`).then((r) => r.json());
  const beforeItem = folderItemsBefore.papers.find((p) => p.id === variantId);
  assert(beforeItem && folderItemsBefore.breadcrumbs.length === 2, '书架目录查询面包屑或直属论文缺失');
  assert(!('blocks' in beforeItem) && !('reading_md' in beforeItem), '摘要不应返回 blocks/reading_md 大字段');

  await postJson('/api/library/items/meta', { id: variantId, title: '自定义标题A' });
  await postJson(`/api/store/project/${variantId}`, { project: { name: 'variant.pdf', pages: 3, chars: 100, overrides: {}, translations: [] } }, 'PUT');
  await new Promise((r) => setTimeout(r, 20));
  const beforeMoveItem = await fetch(`${BASE}/api/library/items?folderId=${folderA.id}`).then((r) => r.json())
    .then((j) => j.papers.find((p) => p.id === variantId));
  const moved = await postJson('/api/library/items/move', { paperIds: [variantId], targetFolderId: folderB.id });
  assert(moved.moved === 1, '移动到文件夹失败');
  const afterItems = await fetch(`${BASE}/api/library/items?folderId=${folderB.id}`).then((r) => r.json());
  const afterItem = afterItems.papers.find((p) => p.id === variantId);
  assert(afterItem && afterItem.title === '自定义标题A', '旧接口保存覆盖了 custom_title');
  assert(afterItem.updatedAt === beforeMoveItem.updatedAt, '归类移动改变了 updated_at');

  // 软删除 -> 旧列表不可见 -> 恢复
  await postJson('/api/paper/delete', { id: variantId });
  const legacyList = await fetch(`${BASE}/api/store/projects`).then((r) => r.json());
  const paperList = await fetch(`${BASE}/api/paper/library`).then((r) => r.json());
  assert(!legacyList.projects.some((p) => p.id === variantId), '软删除论文仍出现在旧 projects 列表');
  assert(!paperList.papers.some((p) => p.id === variantId), '软删除论文仍出现在 paper/library');
  const trashList = await fetch(`${BASE}/api/library/trash`).then((r) => r.json());
  assert(trashList.papers.some((p) => p.id === variantId), '回收站列表看不到软删除论文');
  await postJson('/api/library/restore', { paperIds: [variantId] });
  assert((await fetch(`${BASE}/api/paper/get?id=${variantId}`).then((r) => r.json())).paper?.id === variantId, '恢复后打不开论文');

  // 删除非空文件夹：论文上移保留
  await postJson('/api/library/items/move', { paperIds: [variantId], targetFolderId: folderA.id });
  await postJson('/api/library/folders/delete', { id: folderA.id, mode: 'promote' });
  const afterPromote = await fetch(`${BASE}/api/library/items?folderId=root`).then((r) => r.json());
  assert(afterPromote.papers.some((p) => p.id === variantId), '删除文件夹后论文没有上移到顶层书架');
  await postJson('/api/library/folders/delete', { id: folderB.id, mode: 'promote' });

  // 阶段 2/3 扩展接口冒烟：标签、插位排序、专题子图、重复检测、目录清单、统一备份包
  const tag = (await postJson('/api/library/tags/create', { name: '冒烟专题', color: '#3b82f6' })).tag;
  assert(tag?.id, '标签创建未返回 id');
  await postJson('/api/library/tags/set', { paperIds: [variantId], tagIds: [tag.id] });
  await postJson('/api/library/tags/assign', { paperIds: [paperId], addTagIds: [tag.id] });
  const tagList = await fetch(`${BASE}/api/library/tags`).then((r) => r.json());
  assert(tagList.tags.find((t) => t.id === tag.id)?.paperCount === 2, '标签 paperCount 统计不正确');
  const treeWithTags = await fetch(`${BASE}/api/library/tree`).then((r) => r.json());
  assert(Array.isArray(treeWithTags.tags) && treeWithTags.papers.find((p) => p.id === variantId)?.tagIds?.includes(tag.id), 'tree 未返回标签或 tagIds');

  const smokeDir = (await postJson('/api/library/folders/create', { name: '冒烟插位目录' })).folder;
  await postJson('/api/library/items/move', { paperIds: [variantId], targetFolderId: smokeDir.id });
  await postJson('/api/library/items/move', { paperIds: [paperId], targetFolderId: smokeDir.id });
  const reordered = await postJson('/api/library/items/reorder', {
    folderId: smokeDir.id,
    orderedIds: [variantId, paperId],
    moveIds: [],
  });
  assert(reordered.ok, '手动插位排序接口失败');

  const scopeGraph = await postJson('/api/library/kg/scope', { tagIds: [tag.id] });
  assert(scopeGraph.ok && scopeGraph.coverage.totalPapers === 2 && Array.isArray(scopeGraph.library.concepts) && scopeGraph.comparison, '专题子图接口返回异常');

  const dupList = await postJson('/api/library/duplicates', {});
  assert(dupList.ok && Array.isArray(dupList.groups), '重复候选列表接口异常');
  const dupPrev = await postJson('/api/library/duplicates/preview', { primaryId: paperId, secondaryIds: [variantId] });
  assert(dupPrev.ok && dupPrev.candidates.length === 2 && dupPrev.plan.stats, '重复合并预览接口异常');

  const manifest = await fetch(`${BASE}/api/library/structure/export`).then((r) => r.json());
  assert(manifest.format === 'paperlens-library-structure' && manifest.folders.length >= 1, '目录清单导出格式异常');
  const dryImport = await postJson('/api/library/structure/import', { manifest, dryRun: true });
  assert(dryImport.ok && dryImport.dryRun === true, '目录清单 dryRun 导入接口异常');

  const backupRes = await fetch(`${BASE}/api/library/backup/export?config=0&kg=0`);
  assert(backupRes.status === 200, `统一备份导出状态 ${backupRes.status}`);
  const backupBuf = Buffer.from(await backupRes.arrayBuffer());
  assert(backupBuf.length > 1024 && backupBuf[0] === 0x50 && backupBuf[1] === 0x4b, '备份导出不是有效 ZIP 包');
  const stagedInspect = await fetch(`${BASE}/api/library/backup/inspect`, { method: 'POST', body: backupBuf }).then(async (r) => ({ status: r.status, json: await r.json() }));
  assert(stagedInspect.status === 200 && stagedInspect.json.ok && stagedInspect.json.summary.dbIntegrity === 'ok', `备份包上传校验失败：${JSON.stringify(stagedInspect.json)}`);
  const localBackups = await fetch(`${BASE}/api/library/backups`).then((r) => r.json());
  assert(localBackups.ok && Array.isArray(localBackups.backups), '本地备份列表接口异常');

  assert(html.includes('id="shelf-btn-tools"') && html.includes('id="kg-btn-scope"'), '首页缺少整理工具或专题子图入口');

  // 侧栏/书架静态资源可访问
  for (const asset of ['/library/model.js', '/library/store.js', '/library/dialogs.js', '/library/actions.js', '/library/tree-view.js', '/library/research-tools.js', '/shelf/view.js', '/shelf/shelf.css']) {
    const res = await fetch(BASE + asset);
    assert(res.status === 200, `书架资源不可访问：${asset}`);
  }

  const pdfjs = await fetch(`${BASE}/vendor/pdfjs/pdf.min.mjs`);
  assert(pdfjs.status === 200, '本地 pdf.js 不可访问');
  const katex = await fetch(`${BASE}/vendor/katex/katex.min.css`);
  assert(katex.status === 200, '本地 KaTeX 不可访问');

  const redirect = await fetch(`${BASE}/kg/`, { redirect: 'manual' });
  assert(redirect.status === 302, `旧图谱地址没有重定向：${redirect.status}`);
  assert(
    String(redirect.headers.get('location') || '').includes('view=kg'),
    '旧图谱地址重定向缺少 view=kg',
  );

  console.log('smoke ok');
} finally {
  child.kill();
  await sleep(250);
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* Windows 上偶尔还有文件句柄没释放，不影响测试结果 */
  }
}
