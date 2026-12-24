/**
 * 跨视图统一打开协调器：window.paperlens.openPaperIn(paperId, target, options)
 * target: 'translate' | 'paper' | 'auto'
 */
import { getCachedPaper, markOpened, restorePapers } from './store.js';
import { confirmAction, promptText } from './dialogs.js';
import { libToast } from './ui.js';
import { attachPdfToPaper, getShelfOpenTarget } from './import.js';

const LAST_MODE_KEY = 'paperlens.lastOpenModes';

function readLastModes() {
  try { return JSON.parse(localStorage.getItem(LAST_MODE_KEY) || '{}') || {}; } catch { return {}; }
}

function rememberMode(paperId, mode) {
  try {
    const map = readLastModes();
    map[paperId] = mode;
    const keys = Object.keys(map);
    if (keys.length > 300) delete map[keys[0]];
    localStorage.setItem(LAST_MODE_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

function pickFileForSupplement(paperTitle) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,application/pdf';
    let settled = false;
    const finish = (file) => {
      if (settled) return;
      settled = true;
      resolve(file || null);
      input.remove();
    };
    input.onchange = () => finish(input.files?.[0]);
    // 某些浏览器取消文件框不触发 change；监听窗口焦点后延迟检查
    window.addEventListener('focus', () => setTimeout(() => finish(null), 600), { once: true });
    input.click();
    void paperTitle;
  });
}

async function ensurePaperUsable(paperId, mode) {
  let summary = getCachedPaper(paperId);
  let full = null;
  if (!summary) {
    try {
      const res = await fetch(`/api/paper/get?id=${encodeURIComponent(paperId)}`).then((r) => r.json());
      full = res.paper || null;
    } catch { /* ignore */ }
  }
  const deletedAt = summary?.deletedAt || full?.deletedAt || null;
  if (deletedAt) {
    const yes = await confirmAction({
      title: '这篇论文在回收站中',
      message: `「${summary?.title || full?.title || '这篇论文'}」当前位于回收站。`,
      detail: '恢复后可以正常打开，原有译文与精读结果都会保留。',
      confirmText: '恢复并打开',
      cancelText: '取消',
    });
    if (yes !== true) return null;
    await restorePapers([paperId]);
  } else if (!summary && !full) {
    libToast('这篇论文不存在或已被彻底删除', 'err');
    return null;
  }

  if (mode === 'translate') {
    const hasPdf = summary ? summary.hasPdf : full?.hasPdf;
    if (!hasPdf) {
      const file = await pickFileForSupplement();
      if (!file) return null;
      try {
        await attachPdfToPaper(paperId, file, file.name);
        libToast('已补传 PDF 原件并挂到这篇论文上', 'ok');
      } catch (err) {
        libToast(`补传 PDF 失败：${err.message}`, 'err');
        return null;
      }
    }
  }
  return paperId;
}

async function flushBeforeLeave(currentView, paperId, nextView) {
  if (currentView === 'translate') {
    const curId = window.paperlens?.getTranslateDocId?.() || '';
    const isTranslating = window.paperlens?.isTranslating?.();
    if (curId && curId !== paperId) {
      if (isTranslating) {
        const yes = await confirmAction({
          title: '当前正在翻译，切换论文？',
          message: '切换后将暂停当前论文的翻译任务（已译部分已自动保存）。',
          confirmText: '继续切换',
          cancelText: '留下继续翻译',
        });
        if (yes !== true) return false;
      }
      const flushed = await window.paperlens.flushProjectSave?.();
      if (flushed === false) {
        const choice = await confirmAction({
          title: '当前论文有未保存改动',
          message: '保存服务端数据时遇到问题。建议重试保存后再切换。',
          confirmText: '重试保存并切换',
          extraText: '仍要离开',
          cancelText: '取消',
        });
        if (choice === false) return false;
        if (choice !== 'extra') {
          const retry = await window.paperlens.flushProjectSave?.();
          if (retry === false) {
            libToast('保存仍然失败，已取消切换', 'err');
            return false;
          }
        }
      }
    }
  } else if (currentView === 'paper') {
    const curId = window.paperlens?.getPaperId?.() || '';
    if (curId && (curId !== paperId || nextView !== 'paper')) {
      await window.paperlens.flushPaperSave?.();
    }
  }
  return true;
}

export async function openPaperIn(paperId, target = 'auto', options = {}) {
  if (!paperId) return false;
  let mode = target;
  if (mode === 'auto') {
    const pref = getShelfOpenTarget();
    mode = pref === 'last' ? (readLastModes()[paperId] || 'paper') : pref;
  }
  if (!['paper', 'translate'].includes(mode)) mode = 'paper';

  const readyId = await ensurePaperUsable(paperId, mode);
  if (!readyId) return false;

  const currentView = window.paperlens?.currentView?.() || document.body.dataset.view || 'shelf';
  // 当前就在目标视图且已打开这篇：不重复解析，只按需定位引用
  if (currentView === mode) {
    if (mode === 'paper' && window.paperlens?.getPaperId?.() === paperId) {
      markOpened(paperId);
      return true;
    }
  }

  const okBefore = await flushBeforeLeave(currentView, readyId, mode);
  if (!okBefore) return false;

  if (currentView !== mode) window.paperlens?.setView?.(mode);

  let ok = false;
  try {
    if (mode === 'paper') {
      ok = await window.paperlens.loadPaperById?.(readyId, options);
    } else {
      ok = await window.paperlens.openTranslateById?.(readyId, options);
    }
  } catch (err) {
    console.error('[open-coordinator]', err);
    ok = false;
  }
  if (ok) {
    rememberMode(readyId, mode);
    markOpened(readyId);
    window.dispatchEvent(new CustomEvent('paperlens:paperchange'));
  } else {
    libToast('打开论文失败，请确认服务端 PDF 完整', 'err');
  }
  return Boolean(ok);
}

void promptText;
