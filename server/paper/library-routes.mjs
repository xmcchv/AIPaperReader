/**
 * 书架 / 论文库组织 API：/api/library/*
 * 注意与知识图谱旧兼容接口 /api/library/clear、/api/library.json 区分：
 * 本模块不识别时一律 return false，交给后续路由继续处理。
 */
import { HttpError, readBody, readBuffer, sendJson } from '../shared/http.mjs';
import {
  createFolder,
  deleteFolder,
  getCover,
  getItems,
  getTree,
  importPdfBytes,
  listTrash,
  markOpened,
  moveFolder,
  movePapers,
  precheckPdf,
  purgeTrash,
  reorderItems,
  restorePapers,
  saveCover,
  trashPapers,
  updateFolder,
  updatePaperMeta,
} from './organizer.mjs';
import {
  assignTags,
  attachTagIds,
  createTag,
  deleteTag,
  listTags,
  setPaperTags,
  updateTag,
} from './tags.mjs';

export async function handleLibraryApi(req, res, url) {
  const { pathname } = url;
  const { method } = req;
  if (!pathname.startsWith('/api/library/')) return false;

  const queryObj = Object.fromEntries(url.searchParams.entries());

  if (method === 'GET' && pathname === '/api/library/tree') {
    const out = getTree(queryObj);
    out.tags = listTags();
    out.papers = attachTagIds(out.papers);
    out.recent = attachTagIds(out.recent);
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/items') {
    const out = getItems(queryObj);
    out.papers = attachTagIds(out.papers);
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/tags') {
    sendJson(res, 200, { ok: true, tags: listTags() });
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/tags/create') {
    sendJson(res, 200, createTag(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/tags/update') {
    sendJson(res, 200, updateTag(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/tags/delete') {
    sendJson(res, 200, deleteTag(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/tags/set') {
    sendJson(res, 200, setPaperTags(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/tags/assign') {
    sendJson(res, 200, assignTags(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/kg/scope') {
    const { buildScopeGraph } = await import('./kg-scope.mjs');
    sendJson(res, 200, buildScopeGraph(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/kg/materialize') {
    const { materializeScopeGraph } = await import('./kg-scope.mjs');
    sendJson(res, 200, materializeScopeGraph(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/duplicates') {
    const { listDuplicateCandidates } = await import('./merge.mjs');
    sendJson(res, 200, listDuplicateCandidates());
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/duplicates/preview') {
    const { previewDuplicateMerge } = await import('./merge.mjs');
    sendJson(res, 200, previewDuplicateMerge(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/merge') {
    const { mergeDuplicatePapers } = await import('./merge.mjs');
    sendJson(res, 200, await mergeDuplicatePapers(await readBody(req)));
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/structure/export') {
    const { buildStructureManifest } = await import('./structure.mjs');
    sendJson(res, 200, buildStructureManifest({ includePapers: queryObj.papers !== '0' }));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/structure/import') {
    const { importStructureManifest } = await import('./structure.mjs');
    sendJson(res, 200, importStructureManifest(await readBody(req)));
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/backup/export') {
    const { createFullBackupZip } = await import('./backup.mjs');
    const bundle = createFullBackupZip({
      includeConfig: queryObj.config !== '0',
      includeKg: queryObj.kg !== '0',
      label: 'export',
    });
    try {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': bundle.sizeBytes,
        'Content-Disposition': `attachment; filename="${bundle.filename}"`,
        'Cache-Control': 'no-store',
      });
      const fsMod = await import('node:fs');
      const reader = fsMod.createReadStream(bundle.zipPath);
      reader.on('error', () => {
        try { res.destroy(); } catch { /* ignore */ }
        bundle.cleanup();
      });
      res.on('close', () => bundle.cleanup());
      res.on('finish', () => bundle.cleanup());
      reader.pipe(res);
      return true;
    } catch (err) {
      bundle.cleanup();
      throw err;
    }
  }

  if (method === 'POST' && pathname === '/api/library/backup/inspect') {
    const { stageUploadedBackup } = await import('./backup.mjs');
    sendJson(res, 200, await stageUploadedBackup(req));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/backup/restore') {
    const { restoreStagedBackup } = await import('./backup.mjs');
    sendJson(res, 200, restoreStagedBackup(await readBody(req)));
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/backups') {
    const { listLocalBackups } = await import('./backup.mjs');
    sendJson(res, 200, { ok: true, backups: listLocalBackups() });
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/precheck') {
    sendJson(res, 200, precheckPdf(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/import-pdf') {
    const buf = await readBuffer(req);
    const out = await importPdfBytes(buf, {
      name: String(url.searchParams.get('name') || 'document.pdf'),
      targetFolderId: url.searchParams.get('folderId'),
      onDuplicate: String(url.searchParams.get('onDuplicate') || 'keep'),
      targetPaperId: String(url.searchParams.get('targetPaperId') || ''),
      restoreTrash: url.searchParams.get('restoreTrash') === '1',
    });
    sendJson(res, 200, out);
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/folders/create') {
    sendJson(res, 200, createFolder(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/folders/update') {
    sendJson(res, 200, updateFolder(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/folders/move') {
    sendJson(res, 200, moveFolder(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/folders/delete') {
    sendJson(res, 200, deleteFolder(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/items/move') {
    sendJson(res, 200, movePapers(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/items/reorder') {
    sendJson(res, 200, reorderItems(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/items/meta') {
    sendJson(res, 200, updatePaperMeta(await readBody(req)));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/opened') {
    sendJson(res, 200, markOpened(String((await readBody(req)).paperId || '')));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/trash') {
    sendJson(res, 200, trashPapers((await readBody(req)).paperIds));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/restore') {
    sendJson(res, 200, restorePapers((await readBody(req)).paperIds));
    return true;
  }

  if (method === 'GET' && pathname === '/api/library/trash') {
    sendJson(res, 200, listTrash(queryObj));
    return true;
  }

  if (method === 'POST' && pathname === '/api/library/trash/purge') {
    sendJson(res, 200, purgeTrash(await readBody(req)));
    return true;
  }

  if (pathname === '/api/library/cover') {
    if (method === 'GET') {
      const row = getCover(String(url.searchParams.get('hash') || ''));
      if (!row) {
        sendJson(res, 404, { ok: false, error: '封面不存在' });
        return true;
      }
      const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
      res.writeHead(200, {
        'Content-Type': row.mime || 'image/webp',
        'Content-Length': buf.length,
        'Cache-Control': 'private, max-age=86400',
      });
      res.end(buf);
      return true;
    }
    if (method === 'PUT') {
      const buf = await readBuffer(req, 8 * 1024 * 1024);
      const mime = String(url.searchParams.get('mime') || req.headers['content-type'] || 'image/webp');
      sendJson(
        res,
        200,
        saveCover(String(url.searchParams.get('hash') || ''), buf, {
          mime,
          width: Number(url.searchParams.get('w') || 0),
          height: Number(url.searchParams.get('h') || 0),
        }),
      );
      return true;
    }
  }

  if (pathname === '/api/library/clear') return false; // 留给知识图谱兼容路由
  if (pathname.startsWith('/api/library/')) {
    throw new HttpError(404, `未知书架接口 ${method} ${pathname}`);
  }
  return false;
}
