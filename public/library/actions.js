/** 书架 / 侧栏树共用的操作与菜单定义：移动撤销、重命名、删除文件夹上移、回收站恢复与防复活。 */
import { libraryState, movePapers, moveFolder, createFolder, renameFolder, deleteFolder, trashPapers, restorePapers, updateMeta, createTag, updateTag, deleteTag } from './store.js';
import { canMoveFolderTo, folderPathLabel } from './model.js';
import { confirmAction, pickFolder, promptText, manageTagsDialog } from './dialogs.js';
import { libToast, ICONS } from './ui.js';
import { attachPdfToPaper } from './import.js';
import { openPaperIn } from './open-coordinator.js';

const activeTrashCleaners = new Set();
export function setActiveTrashCleaner(fn) {
  if (typeof fn === 'function') activeTrashCleaners.add(fn);
}

/** 合并重复记录等内部批量归档场景复用同一套防复活清理 */
export async function runActiveTrashCleaners(paperIds) {
  for (const cleaner of [...activeTrashCleaners]) await cleaner(paperIds);
}

export function openFolderInShelf(folderId = null) {
  if (typeof window.paperlens?.openShelfFolder === 'function') {
    window.paperlens.openShelfFolder(folderId);
  } else {
    window.paperlens?.setView?.('shelf');
    window.dispatchEvent(new CustomEvent('paperlens:shelfnavigate', { detail: { folderId: folderId || null } }));
  }
}

export async function promptCreateFolder(parentId = null) {
  const cleanParent = parentId || null;
  const where = cleanParent ? folderPathLabel(libraryState.folders, cleanParent) : '顶层书架';
  const name = await promptText({
    title: '新建文件夹',
    label: `名称（位置：${where}）`,
    placeholder: '例如：强化学习、多模态、待复现…',
    hint: '1～80 个字符，不能包含 / 或 \\；同一目录下名称不能重复。',
    confirmText: '创建',
  });
  if (name === null || name === undefined) return null;
  try {
    const out = await createFolder({ name, parentId: cleanParent });
    libToast(`已新建文件夹「${out.folder.name}」`, 'ok');
    return out.folder;
  } catch (err) {
    libToast(err.message || '新建文件夹失败', 'err', null, 5000);
    return null;
  }
}

export async function promptRenameFolder(folder) {
  if (!folder) return false;
  const name = await promptText({
    title: '重命名文件夹',
    label: `当前名称（位置：${folderPathLabel(libraryState.folders, folder.parentId)}）`,
    value: folder.name,
    confirmText: '重命名',
  });
  if (name === null || name === undefined || name.trim() === folder.name) return false;
  try {
    await renameFolder(folder.id, name);
    libToast('文件夹已重命名', 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '重命名失败', 'err', null, 5000);
    return false;
  }
}

export async function promptMoveFolder(folder) {
  if (!folder) return false;
  const target = await pickFolder({
    title: `移动文件夹「${folder.name}」`,
    message: '选择新的父文件夹。不能移动到它自己或它自己的子文件夹里。',
    defaultFolderId: folder.parentId || null,
    confirmLabel: '移动到此位置',
    disabledCheck: (targetId) => canMoveFolderTo(libraryState.folders, folder.id, targetId),
  });
  if (target === undefined) return false;
  if ((target || null) === (folder.parentId || null)) return false;
  try {
    await moveFolder(folder.id, target || null);
    libToast(`已将「${folder.name}」移动到「${target ? folderPathLabel(libraryState.folders, target) : '顶层书架'}」`, 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '移动文件夹失败', 'err', null, 5000);
    return false;
  }
}

export async function confirmDeleteFolder(folder) {
  if (!folder) return false;
  const papers = Number(folder.paperCount || 0);
  const kids = Number(folder.childFolderCount || 0);
  const destLabel = folder.parentId ? folderPathLabel(libraryState.folders, folder.parentId) : '顶层书架';
  const yes = await confirmAction({
    title: `删除文件夹「${folder.name}」？`,
    message: `其中的 ${papers} 篇论文和 ${kids} 个子文件夹将上移到「${destLabel}」，不会被删除。`,
    detail: '想调整归类位置可在删除后直接拖动整理；移回顶层书架也不会删除任何论文。',
    confirmText: '删除文件夹，保留论文',
    cancelText: '取消',
  });
  if (yes !== true) return false;
  try {
    await deleteFolder(folder.id);
    libToast(`已删除文件夹「${folder.name}」，论文已全部保留上移`, 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '删除文件夹失败', 'err', null, 5000);
    return false;
  }
}

export async function promptMovePapers(paperIds) {
  const ids = [...new Set((paperIds || []).filter(Boolean))];
  if (!ids.length) return false;
  const list = ids.map((id) => libraryState.papers.find((p) => p.id === id)).filter(Boolean);
  const prevMap = new Map(ids.map((id) => [id, libraryState.papers.find((p) => p.id === id)?.folderId || null]));
  const distinctPrev = new Set(list.map((p) => p.folderId || null));
  const defTarget = distinctPrev.size === 1 ? (list[0]?.folderId || null) : null;
  const target = await pickFolder({
    title: ids.length > 1 ? `移动 ${ids.length} 篇论文` : `移动「${list[0]?.title || '论文'}」`,
    message: '选择目标位置；选「顶层书架」即可移回顶层。',
    defaultFolderId: defTarget,
    confirmLabel: '移动到所选位置',
  });
  if (target === undefined) return false;
  const tid = target || null;
  const toMove = ids.filter((id) => (prevMap.get(id) || null) !== tid);
  if (!toMove.length) {
    libToast('论文已在所选位置，无需移动');
    return true;
  }
  try {
    await movePapers(toMove, tid);
    const destLabel = tid ? folderPathLabel(libraryState.folders, tid) : '顶层书架';
    libToast(
      `已将 ${toMove.length} 篇论文移动到「${destLabel}」`,
      'ok',
      {
        label: '撤销',
        onClick: async () => {
          // 按原目录分组逆向移动，混合选择也能各回各位
          const groups = new Map();
          for (const id of toMove) {
            const oldFid = prevMap.get(id) || null;
            if (!groups.has(oldFid)) groups.set(oldFid, []);
            groups.get(oldFid).push(id);
          }
          for (const [oldFid, groupIds] of groups) await movePapers(groupIds, oldFid);
          libToast('已撤销移动', 'ok');
        },
      },
      6000,
    );
    return true;
  } catch (err) {
    libToast(err.message || '移动失败，请刷新后重试', 'err', null, 5000);
    return false;
  }
}

export async function movePapersImmediate(paperIds, targetFolderId) {
  const ids = [...new Set((paperIds || []).filter(Boolean))];
  const prevMap = new Map(ids.map((id) => [id, libraryState.papers.find((p) => p.id === id)?.folderId || null]));
  const tid = targetFolderId || null;
  const toMove = ids.filter((id) => (prevMap.get(id) || null) !== tid);
  if (!toMove.length) return true;
  try {
    await movePapers(toMove, tid);
    const destLabel = tid ? folderPathLabel(libraryState.folders, tid) : '顶层书架';
    libToast(
      `已将 ${toMove.length} 篇论文移动到「${destLabel}」`,
      'ok',
      {
        label: '撤销',
        onClick: async () => {
          const groups = new Map();
          for (const id of toMove) {
            const oldFid = prevMap.get(id) || null;
            if (!groups.has(oldFid)) groups.set(oldFid, []);
            groups.get(oldFid).push(id);
          }
          for (const [oldFid, groupIds] of groups) await movePapers(groupIds, oldFid);
        },
      },
      6000,
    );
    return true;
  } catch (err) {
    libToast(err.message || '移动失败', 'err', null, 5000);
    return false;
  }
}

export async function trashPapersWithUndo(paperIds) {
  const ids = [...new Set((paperIds || []).filter(Boolean))];
  if (!ids.length) return false;
  try {
    // 先清理正在打开这篇论文的编辑器状态与防抖计时器，避免后台自动保存把记录写复活
    for (const cleaner of activeTrashCleaners) await cleaner(ids);
    await trashPapers(ids);
    libToast(`已将 ${ids.length} 篇论文移入回收站（可在回收站恢复）`, 'ok', {
      label: '撤销',
      onClick: async () => {
        await restorePapers(ids);
        libToast('已恢复刚才移入回收站的论文', 'ok');
      },
    }, 6000);
    return true;
  } catch (err) {
    libToast(err.message || '移入回收站失败', 'err');
    return false;
  }
}

export async function promptRenamePaper(paper) {
  if (!paper) return false;
  const title = await promptText({
    title: '重命名论文标题',
    label: '书架显示标题（留空恢复为原始标题）',
    value: paper.title || '',
    hint: `原始标题：${paper.rawTitle || paper.title || '—'}${paper.pdfName ? ` · 原文件：${paper.pdfName}` : ''}。重命名不影响正文、分段与译文。`,
    confirmText: '保存名称',
  });
  if (title === null || title === undefined) return false;
  try {
    await updateMeta({ id: paper.id, title });
    libToast('标题已更新', 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '重命名失败', 'err');
    return false;
  }
}

export async function toggleFavoriteMeta(paperIds, targetValue) {
  const ids = Array.isArray(paperIds) ? paperIds : [paperIds];
  try {
    await updateMeta({ paperIds: ids, favorite: targetValue });
  } catch (err) {
    libToast(err.message || '操作失败', 'err');
  }
}

export async function promptPaperTags(paperIds) {
  const ok = await manageTagsDialog({ paperIds });
  if (ok) libToast('标签/专题已更新', 'ok');
  return ok;
}

export async function promptCreateTag() {
  const name = await promptText({
    title: '新建标签 / 专题',
    label: '标签名称',
    placeholder: '例如：RAG、需复现、强化学习…',
    hint: '标签与文件夹不同：一篇论文可以有多个标签，用于跨目录专题汇总。',
    confirmText: '创建',
  });
  if (name === null || name === undefined || !name.trim()) return null;
  try {
    const out = await createTag({ name: name.trim() });
    libToast(`已创建标签「${out.tag.name}」`, 'ok');
    return out.tag;
  } catch (err) {
    libToast(err.message || '创建标签失败', 'err');
    return null;
  }
}

export async function promptRenameTag(tag) {
  if (!tag) return false;
  const name = await promptText({ title: '重命名标签 / 专题', label: '标签名称', value: tag.name, confirmText: '保存' });
  if (name === null || name === undefined || !name.trim() || name.trim() === tag.name) return false;
  try {
    await updateTag(tag.id, { name: name.trim() });
    libToast('标签名称已更新', 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '重命名标签失败', 'err');
    return false;
  }
}

export async function confirmDeleteTag(tag) {
  if (!tag) return false;
  const yes = await confirmAction({
    title: `删除标签「${tag.name}」？`,
    message: `只会移除这个标签本身以及它与 ${tag.paperCount || 0} 篇论文的关联。`,
    detail: '不会删除任何论文、PDF 或文件夹位置。',
    confirmText: '删除标签',
    danger: true,
  });
  if (yes !== true) return false;
  try {
    await deleteTag(tag.id);
    libToast(`已删除标签「${tag.name}」，论文未受影响`, 'ok');
    return true;
  } catch (err) {
    libToast(err.message || '删除标签失败', 'err');
    return false;
  }
}

export function pickPdfFileToAttach(paperId, { afterOpen = null } = {}) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf,application/pdf';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const pid = await attachPdfToPaper(paperId, file, file.name);
      libToast('已补传 PDF 原件', 'ok');
      if (afterOpen) await afterOpen(pid);
    } catch (err) {
      libToast(`补传 PDF 失败：${err.message}`, 'err', null, 5000);
    }
  };
  input.click();
}

export function paperMenuItems(paper, { openShelf = true, manualReorder = null } = {}) {
  if (!paper) return [];
  const reorderItemsList = manualReorder
    ? [
        { label: '前移一位（手动排序）', disabled: !manualReorder.canUp, onClick: () => manualReorder.onStep(paper.id, -1) },
        { label: '后移一位（手动排序）', disabled: !manualReorder.canDown, onClick: () => manualReorder.onStep(paper.id, 1) },
        { separator: true },
      ]
    : [];
  return [
    ...reorderItemsList,
    { label: '用精读打开', onClick: () => openPaperIn(paper.id, 'paper') },
    { label: paper.hasPdf ? '用翻译打开' : '补传 PDF 并用翻译打开', onClick: () => openPaperIn(paper.id, 'translate') },
    ...(paper.hasPdf ? [] : [{
      label: '补传 PDF 原件到本记录',
      onClick: () => pickPdfFileToAttach(paper.id),
    }]),
    { separator: true },
    { label: paper.favorite ? '取消收藏' : '收藏星标', icon: paper.favorite ? ICONS.starOn : ICONS.star, onClick: () => toggleFavoriteMeta(paper.id, !paper.favorite) },
    { label: '重命名标题…', onClick: () => promptRenamePaper(paper) },
    { label: '设置标签 / 专题…', onClick: () => promptPaperTags([paper.id]) },
    { label: '移动到文件夹…', onClick: () => promptMovePapers([paper.id]) },
    ...((paper.folderId || null) ? [{
      label: '移回顶层书架',
      onClick: () => movePapersImmediate([paper.id], null),
    }] : []),
    { separator: true },
    ...((openShelf) ? [{ label: '在书架中查看', onClick: () => openFolderInShelf(paper.folderId || null) }] : []),
    { label: '移入回收站', icon: ICONS.trash, danger: true, onClick: () => trashPapersWithUndo([paper.id]) },
  ];
}

export function folderMenuItems(folder) {
  if (!folder) return [];
  return [
    { label: '打开文件夹', icon: ICONS.folderOpen, onClick: () => openFolderInShelf(folder.id) },
    { label: '新建子文件夹…', onClick: () => promptCreateFolder(folder.id) },
    { separator: true },
    { label: '重命名…', onClick: () => promptRenameFolder(folder) },
    { label: '移动到文件夹…', onClick: () => promptMoveFolder(folder) },
    { label: '为文件夹内论文打标签…', onClick: () => {
      const ids = libraryState.papers.filter((p) => !p.deletedAt && (p.folderId || null) === folder.id).map((p) => p.id);
      if (!ids.length) { libToast('这个文件夹里还没有直属论文'); return; }
      return promptPaperTags(ids);
    } },
    { label: '生成文件夹知识子图', onClick: () => {
      window.paperlens?.setView?.('kg');
      if (window.paperlens?.openKgScopeDialog) window.paperlens.openKgScopeDialog({ folderId: folder.id });
      else window.dispatchEvent(new CustomEvent('paperlens:openkgscope', { detail: { folderId: folder.id } }));
    } },
    ...((folder.parentId || null) ? [{ label: '移回顶层书架', onClick: async () => {
      try { await moveFolder(folder.id, null); libToast('已移回顶层书架', 'ok'); } catch (e) { libToast(e.message || '移动失败', 'err'); }
    } }] : []),
    { separator: true },
    { label: '删除文件夹（保留论文）', icon: ICONS.trash, danger: true, onClick: () => confirmDeleteFolder(folder) },
  ];
}
