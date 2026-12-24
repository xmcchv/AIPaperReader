/**
 * PDF 导入交互：客户端 SHA-256 预检 + 服务端权威导入、重复命中位置确认、回收站恢复、补传 PDF。
 */
import { api, movePapers, refresh, libraryState } from './store.js';
import { askDuplicatePdf, pickFolder } from './dialogs.js';
import { folderPathLabel } from './model.js';
import { libToast } from './ui.js';

export async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function getImportPlacement() {
  try {
    const v = localStorage.getItem('paperlens.shelf.importPlacement');
    return ['root', 'ask', 'current'].includes(v) ? v : 'root';
  } catch {
    return 'root';
  }
}

export function getShelfOpenTarget() {
  try {
    const v = localStorage.getItem('paperlens.shelf.openTarget');
    return ['paper', 'translate', 'last'].includes(v) ? v : 'paper';
  } catch {
    return 'paper';
  }
}

/** 解析导入目标文件夹：null = 顶层书架；undefined = 用户取消 */
export async function resolveImportFolder({ placement = getImportPlacement(), currentFolderId = null } = {}) {
  if (placement === 'root') return null;
  if (placement === 'current') return currentFolderId || null;
  const picked = await pickFolder({
    title: '导入到哪个位置？',
    message: '默认放在顶层书架；也可以选择一个文件夹或新建子文件夹。',
    defaultFolderId: null,
    confirmLabel: '导入到此位置',
  });
  return picked; // pickFolder 取消时返回 undefined
}

/**
 * 导入单个 PDF（ArrayBuffer）：返回 { paperId, name, reused, folderId, cancelled } 或 null（失败）。
 */
export async function importOnePdf(buffer, {
  name = 'document.pdf',
  targetFolderId = null,
  confirmDuplicate = true,
  reloadStore = true,
} = {}) {
  if (!buffer || !buffer.byteLength) {
    libToast(`「${name}」是空文件，未导入`, 'err');
    return null;
  }
  const sha256 = await sha256Hex(buffer);
  const pre = await api('/api/library/precheck', { method: 'POST', body: { sha256, targetFolderId } });

  if (pre.found && pre.paper) {
    const paper = pre.paper;
    if (pre.inTrash || paper.deletedAt) {
      const action = confirmDuplicate
        ? await askDuplicatePdf({ title: paper.title, inTrash: true })
        : 'restore';
      if (action !== 'restore') return { cancelled: true, name };
      const out = await uploadImport(buffer, { name, targetFolderId, onDuplicate: 'restore' });
      if (reloadStore) await refresh({ force: true });
      libToast(`已从回收站恢复「${paper.title}」`, 'ok');
      return { paperId: out.paperId, name, reused: true, restored: true, folderId: out.folderId };
    }

    let choice = 'keep';
    if (!pre.inTargetFolder && confirmDuplicate) {
      choice = await askDuplicatePdf({
        title: paper.title,
        folderPath: pre.folderPath || folderPathLabel(libraryState.folders, paper.folderId),
        targetPath: targetFolderId ? folderPathLabel(libraryState.folders, targetFolderId) : '顶层书架',
        paper,
        targetFolderId,
      });
    } else if (pre.inTargetFolder && confirmDuplicate) {
      libToast(`「${paper.title}」已在书架中，直接打开`, '');
    }
    if (choice === 'cancel') return { cancelled: true, name };

    if (choice === 'move' && (paper.folderId || null) !== (targetFolderId || null)) {
      await movePapers([paper.id], targetFolderId || null);
    }
    return {
      paperId: paper.id,
      name,
      reused: true,
      folderId: choice === 'move' ? (targetFolderId || null) : (paper.folderId || null),
    };
  }

  const out = await uploadImport(buffer, { name, targetFolderId, onDuplicate: 'keep' });
  if (reloadStore) await refresh({ force: true });
  return { paperId: out.paperId, name, reused: false, folderId: out.folderId };
}

async function uploadImport(buffer, { name, targetFolderId = null, onDuplicate = 'keep' }) {
  const qs = new URLSearchParams({
    name: name || 'document.pdf',
    folderId: targetFolderId || 'root',
    onDuplicate,
  });
  return api(`/api/library/import-pdf?${qs.toString()}`, {
    method: 'POST',
    body: buffer,
    raw: true,
    headers: { 'Content-Type': 'application/pdf' },
  });
}

export async function importManyPdfs(files, { targetFolderId = null, confirmDuplicate = true, onProgress = null } = {}) {
  const list = [...(files || [])];
  const results = [];
  let skippedNonPdf = 0;
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    const isPdf = /\.pdf$/i.test(file.name || '') || file.type === 'application/pdf';
    if (!isPdf) {
      skippedNonPdf += 1;
      continue;
    }
    onProgress?.({ index: i, total: list.length, name: file.name });
    try {
      const buf = await file.arrayBuffer();
      const r = await importOnePdf(buf, { name: file.name, targetFolderId, confirmDuplicate, reloadStore: false });
      if (r && !r.cancelled) results.push(r);
      else if (r?.cancelled) results.push({ skipped: true, name: file.name });
    } catch (err) {
      libToast(`导入「${file.name}」失败：${err.message}`, 'err', null, 5000);
      results.push({ failed: true, name: file.name });
    }
  }
  await refresh({ force: true }).catch(() => {});
  if (skippedNonPdf) libToast(`已跳过 ${skippedNonPdf} 个非 PDF 文件`, '');
  return results;
}

/** 给无 PDF 的已有论文补传 PDF 原件（保留 paperId 与已有正文/精读） */
export async function attachPdfToPaper(paperId, fileOrBuffer, name = '') {
  const buffer = fileOrBuffer instanceof ArrayBuffer ? fileOrBuffer : await fileOrBuffer.arrayBuffer();
  const fileName = name || fileOrBuffer.name || 'document.pdf';
  const qs = new URLSearchParams({ targetPaperId: paperId, name: fileName, onDuplicate: 'keep' });
  const out = await api(`/api/library/import-pdf?${qs.toString()}`, {
    method: 'POST',
    body: buffer,
    raw: true,
    headers: { 'Content-Type': 'application/pdf' },
  });
  await refresh({ force: true }).catch(() => {});
  return out.paperId;
}

export function isPdfFile(file) {
  return Boolean(file && (/\.pdf$/i.test(file.name || '') || file.type === 'application/pdf'));
}
