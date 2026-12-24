/** 书架与论文库共享弹窗：基于原生 <dialog> 自动获得焦点圈闭与 Esc 关闭。 */
import { childrenFolders, folderPathLabel, folderPathSegments } from './model.js';
import { esc, libToast } from './ui.js';
import { listTrash, purgeTrash, restorePapers, trashPapers, libraryState, createFolder, createTag, setPaperTags } from './store.js';

const FOCUSABLE_SEL = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE_SEL)].filter((el) =>
    !el.closest('[hidden]') && el.getClientRects().length > 0);
}

export function makeDialog(title, bodyHtml, { footHtml = '', className = '' } = {}) {
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dlg = document.createElement('dialog');
  dlg.className = `dialog lib-dialog ${className}`.trim();
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-label', title);
  dlg.innerHTML = `
    <div class="dialog-body lib-dialog-body">
      <div class="lib-dialog-head">
        <h3>${esc(title)}</h3>
        <button type="button" class="btn icon ghost lib-dialog-x" data-lib-close aria-label="关闭">✕</button>
      </div>
      <div class="lib-dialog-content">${bodyHtml}</div>
      ${footHtml ? `<div class="lib-dialog-foot">${footHtml}</div>` : ''}
    </div>`;
  document.body.appendChild(dlg);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    dlg.remove();
    // 关闭后焦点归还触发按钮（嵌套弹窗时归还给底层弹窗里的触发控件）
    if (returnFocus && returnFocus.isConnected) {
      try { returnFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  dlg.addEventListener('close', cleanup, { once: true });
  dlg.addEventListener('cancel', (ev) => {
    // 统一走 close 流程，保证业务 Promise 的 close 监听与焦点归还都会执行
    ev.preventDefault();
    if (dlg.open) dlg.close();
  });
  dlg.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    const list = visibleFocusables(dlg);
    if (!list.length) {
      ev.preventDefault();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const cur = document.activeElement;
    if (ev.shiftKey && (cur === first || !dlg.contains(cur))) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && (cur === last || !dlg.contains(cur))) {
      ev.preventDefault();
      first.focus();
    }
  });
  dlg.querySelector('[data-lib-close]')?.addEventListener('click', () => dlg.close());
  return dlg;
}

export function promptText({
  title = '输入名称',
  label = '名称',
  value = '',
  placeholder = '',
  hint = '',
  confirmText = '保存',
} = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
      if (dlg.open) dlg.close();
    };
    const dlg = makeDialog(
      title,
      `<label class="field lib-field"><span>${esc(label)}</span>
        <input id="lib-prompt-input" type="text" maxlength="300" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" />
      </label>${hint ? `<p class="lib-hint">${esc(hint)}</p>` : ''}<p class="lib-inline-error" id="lib-prompt-err" hidden></p>`,
      {
        footHtml: `<span class="spacer"></span><button type="button" class="btn ghost" data-act="cancel">取消</button>
          <button type="button" class="btn primary" data-act="ok">${esc(confirmText)}</button>`,
      },
    );
    const input = dlg.querySelector('#lib-prompt-input');
    const submit = () => finish(input.value);
    dlg.querySelector('[data-act="cancel"]').onclick = () => finish(null);
    dlg.querySelector('[data-act="ok"]').onclick = submit;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    });
    dlg.addEventListener('close', () => finish(null), { once: true });
    dlg.showModal();
    input.focus();
    input.select();
  });
}

export function confirmAction({
  title = '请确认',
  message = '',
  detail = '',
  confirmText = '确定',
  cancelText = '取消',
  extraText = '',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
      if (dlg.open) dlg.close();
    };
    const dlg = makeDialog(
      title,
      `<p class="lib-confirm-msg">${esc(message)}</p>${detail ? `<p class="lib-hint">${esc(detail)}</p>` : ''}`,
      {
        footHtml: `<span class="spacer"></span><button type="button" class="btn ghost" data-act="cancel">${esc(cancelText)}</button>
          ${extraText ? `<button type="button" class="btn danger" data-act="extra">${esc(extraText)}</button>` : ''}
          <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-act="ok">${esc(confirmText)}</button>`,
      },
    );
    dlg.querySelector('[data-act="cancel"]').onclick = () => finish(false);
    dlg.querySelector('[data-act="ok"]').onclick = () => finish(true);
    if (extraText) dlg.querySelector('[data-act="extra"]').onclick = () => finish('extra');
    dlg.addEventListener('close', () => finish(false), { once: true });
    dlg.showModal();
    dlg.querySelector(danger ? '[data-act="cancel"]' : '[data-act="ok"]')?.focus();
  });
}

/** 文件夹选择器：Promise 返回 folderId（string 或 null=顶层书架）或 undefined（取消） */
export function pickFolder({
  title = '选择存放位置',
  message = '',
  defaultFolderId = null,
  confirmLabel = '移动到此处',
  allowCreate = true,
  disabledCheck = null,
  defaultRootWhenNull = false,
} = {}) {
  return new Promise((resolve) => {
    let selected = defaultFolderId === undefined ? null : defaultFolderId;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
      if (dlg.open) dlg.close();
    };

    const renderTree = () => {
      const host = dlg.querySelector('#lib-picker-tree');
      const q = dlg.querySelector('#lib-picker-search').value.trim().toLowerCase();
      const folders = libraryState.folders || [];
      const isDisabled = (fid) => {
        if (!disabledCheck) return false;
        if (fid === null) return Boolean(disabledCheck(null)?.ok === false || disabledCheck(null) === false);
        const res = disabledCheck(fid);
        return res === false || res?.ok === false;
      };

      const rowHtml = (id, name, depth, extraSub = '', forceDisabled = false) => {
        const val = id || '';
        const disabled = forceDisabled || isDisabled(id);
        const checked = (selected || '') === val;
        return `<label class="lib-pick-row${checked ? ' selected' : ''}${disabled ? ' disabled' : ''}" style="padding-left:${10 + depth * 18}px">
          <input type="radio" name="lib-pick-target" value="${esc(val)}" data-pick-value="${esc(val)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
          <span class="lib-pick-icon">${id ? ICON_FOLDER : ICON_ROOT}</span>
          <span class="lib-pick-name" title="${esc(extraSub || name)}">${esc(name)}</span>
          ${extraSub && q ? `<small class="lib-pick-sub">${esc(extraSub)}</small>` : ''}
        </label>`;
      };

      let html = '';
      if (!q) html += rowHtml('', '顶层书架', 0, '', false);
      if (q) {
        const matched = folders.filter((f) => String(f.name).toLowerCase().includes(q) || folderPathLabel(folders, f.id).toLowerCase().includes(q));
        for (const f of matched) html += rowHtml(f.id, f.name, 0, folderPathLabel(folders, f.parentId));
        if (!matched.length) html += '<div class="lib-picker-empty">没有匹配的文件夹，可在下方新建</div>';
      } else {
        const walk = (parentId, depth) => {
          for (const f of childrenFolders(folders, parentId)) {
            html += rowHtml(f.id, f.name, depth);
            walk(f.id, depth + 1);
          }
        };
        walk(null, 1);
      }
      host.innerHTML = html;
      host.querySelectorAll('[data-pick-value]').forEach((radio) => {
        radio.addEventListener('change', () => {
          selected = radio.dataset.pickValue || null;
          host.querySelectorAll('.lib-pick-row').forEach((r) => r.classList.toggle('selected', r.querySelector('input')?.checked));
          updateFoot();
        });
      });
    };

    const updateFoot = () => {
      const label = selected ? folderPathLabel(libraryState.folders, selected) : '顶层书架';
      dlg.querySelector('#lib-pick-path').textContent = label;
      dlg.querySelector('#lib-pick-ok').textContent = `${confirmLabel}`;
    };

    const dlg = makeDialog(
      title,
      `${message ? `<p class="lib-confirm-msg">${esc(message)}</p>` : ''}
        <input type="search" id="lib-picker-search" class="lib-text-input" placeholder="搜索文件夹…" aria-label="搜索文件夹" />
        <div class="lib-picker-tree" id="lib-picker-tree" role="radiogroup" aria-label="可选文件夹"></div>
        ${allowCreate ? `<div class="lib-inline-new" id="lib-picker-new-wrap">
          <button type="button" class="btn tiny ghost" id="lib-picker-new-btn">+ 在所选目录下新建子文件夹</button>
          <form id="lib-picker-new-form" class="lib-new-form" hidden>
            <input type="text" id="lib-picker-new-input" class="lib-text-input" maxlength="80" placeholder="新文件夹名称" />
            <button type="submit" class="btn tiny primary">创建</button>
          </form>
        </div>` : ''}`,
      {
        footHtml: `<div class="lib-pick-target-info">目标：<strong id="lib-pick-path">顶层书架</strong></div>
          <span class="spacer"></span>
          <button type="button" class="btn ghost" data-act="cancel">取消</button>
          <button type="button" class="btn primary" id="lib-pick-ok">${esc(confirmLabel)}</button>`,
        className: 'lib-picker-dialog',
      },
    );

    dlg.querySelector('#lib-picker-search').addEventListener('input', renderTree);
    dlg.querySelector('[data-act="cancel"]').onclick = () => finish(undefined);
    dlg.querySelector('#lib-pick-ok').onclick = () => finish(selected || null);
    dlg.addEventListener('close', () => finish(undefined), { once: true });

    const newBtn = dlg.querySelector('#lib-picker-new-btn');
    const newForm = dlg.querySelector('#lib-picker-new-form');
    if (newBtn && newForm) {
      newBtn.onclick = () => {
        newForm.hidden = false;
        newBtn.hidden = true;
        dlg.querySelector('#lib-picker-new-input').focus();
      };
      newForm.onsubmit = async (e) => {
        e.preventDefault();
        const input = dlg.querySelector('#lib-picker-new-input');
        try {
          const out = await createFolder({ name: input.value.trim(), parentId: selected || null });
          selected = out.folder.id;
          input.value = '';
          newForm.hidden = true;
          newBtn.hidden = false;
          renderTree();
          updateFoot();
          dlg.querySelector(`[data-pick-value="${CSS.escape(out.folder.id)}"]`)?.focus();
          libToast(`已创建文件夹「${out.folder.name}」`, 'ok');
        } catch (err) {
          libToast(err.message || '新建文件夹失败', 'err');
        }
      };
    }

    renderTree();
    updateFoot();
    dlg.showModal();
    dlg.querySelector('#lib-picker-search')?.focus();
    void defaultRootWhenNull;
  });
}

export function askDuplicatePdf({ title, folderPath, targetPath, paper, inTrash = false, targetFolderId = null } = {}) {
  if (inTrash || paper?.deletedAt) {
    return confirmAction({
      title: '这篇论文在回收站中',
      message: `「${title || '这篇论文'}」之前被移入了回收站。`,
      detail: '恢复后会保留原有译文、分段与精读结果，并回到原存放位置。',
      confirmText: '恢复并打开',
      cancelText: '取消',
    }).then((yes) => (yes ? 'restore' : 'cancel'));
  }
  const trCount = Number(paper?.trCount || 0);
  const parts = [];
  if (trCount) parts.push(`已翻译约 ${paper?.blockCount ? Math.min(100, Math.round((trCount * 100) / paper.blockCount)) : ''}%`);
  if (paper?.hasReading) parts.push('已生成精读');
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
      if (dlg.open) dlg.close();
    };
    const dlg = makeDialog(
      '这篇 PDF 已经在书架中',
      `<div class="lib-dup-info">
          <strong>${esc(title || paper?.title || '未命名论文')}</strong>
          <p>当前位置：<b>${esc(folderPath || '顶层书架')}</b></p>
          ${parts.length ? `<p class="lib-hint">已有成果：${esc(parts.join(' · '))}</p>` : ''}
        </div>
        <div class="lib-dup-options" role="radiogroup" aria-label="打开方式">
          <label class="lib-radio-card"><input type="radio" name="lib-dup-choice" value="keep" checked />
            <span><b>在原位置打开</b><small>保持现有归类不变</small></span></label>
          <label class="lib-radio-card"><input type="radio" name="lib-dup-choice" value="move" />
            <span><b>移动到所选位置后再打开</b><small>${esc(targetPath || (targetFolderId ? folderPathLabel(libraryState.folders, targetFolderId) : '顶层书架'))}</small></span></label>
        </div>`,
      {
        footHtml: `<span class="spacer"></span><button type="button" class="btn ghost" data-act="cancel">取消</button>
          <button type="button" class="btn primary" data-act="ok">继续</button>`,
      },
    );
    dlg.querySelector('[data-act="cancel"]').onclick = () => finish('cancel');
    dlg.querySelector('[data-act="ok"]').onclick = () => {
      const val = dlg.querySelector('input[name="lib-dup-choice"]:checked')?.value || 'keep';
      finish(val);
    };
    dlg.addEventListener('close', () => finish('cancel'), { once: true });
    dlg.showModal();
    dlg.querySelector('input[name="lib-dup-choice"]:checked')?.focus();
  });
}

export function openTrashDialog() {
  const dlg = makeDialog(
    '回收站',
    `<p class="lib-hint">移入回收站的论文保留全部 PDF、译文与精读，可随时恢复。只有「彻底删除」才会清除文件。</p>
      <div class="lib-trash-toolbar">
        <button type="button" class="btn tiny" id="lib-trash-restore-all">全部恢复</button>
        <button type="button" class="btn tiny ghost" id="lib-trash-clean-old">清除 30 天前的内容</button>
      </div>
      <div class="lib-trash-list" id="lib-trash-list"><p class="lib-hint">正在加载…</p></div>`,
    {
      footHtml: `<span class="spacer"></span><button type="button" class="btn primary" data-act="close">关闭</button>`,
      className: 'lib-trash-dialog',
    },
  );
  dlg.querySelector('[data-act="close"]').onclick = () => dlg.close();

  const reload = async () => {
    const host = dlg.querySelector('#lib-trash-list');
    try {
      const data = await listTrash();
      const list = data.papers || [];
      dlg.querySelector('#lib-trash-restore-all').disabled = !list.length;
      if (!list.length) {
        host.innerHTML = '<div class="lib-empty-small">回收站是空的</div>';
        return;
      }
      host.innerHTML = list
        .map(
          (p) => `<div class="lib-trash-row">
            <div class="lib-trash-info"><strong>${esc(p.title)}</strong>
              <small>${p.pages ? `${p.pages} 页 · ` : ''}移入时间：${esc(String(p.deletedAt || '').slice(0, 19).replace('T', ' '))}</small></div>
            <button type="button" class="btn tiny" data-restore="${esc(p.id)}">恢复</button>
            <button type="button" class="btn tiny danger ghost" data-purge="${esc(p.id)}">彻底删除</button>
          </div>`,
        )
        .join('');
      host.querySelectorAll('[data-restore]').forEach((btn) => {
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await restorePapers([btn.dataset.restore]);
            libToast('论文已恢复', 'ok');
            await reload();
          } catch (err) {
            libToast(err.message || '恢复失败', 'err');
            btn.disabled = false;
          }
        };
      });
      host.querySelectorAll('[data-purge]').forEach((btn) => {
        btn.onclick = async () => {
          const yes = await confirmAction({
            title: '彻底删除这篇论文？',
            message: 'PDF 原件、分段、译文与精读结果将永久删除，不可恢复。',
            detail: '知识图谱中指向这篇论文的“回精读”链接会失效（图谱已有资料不受影响）。执行前会自动保存数据库快照。',
            confirmText: '彻底删除',
            danger: true,
          });
          if (yes !== true) return;
          try {
            await purgeTrash({ paperIds: [btn.dataset.purge] });
            libToast('已彻底删除', 'ok');
            await reload();
          } catch (err) {
            libToast(err.message || '彻底删除失败', 'err');
          }
        };
      });
    } catch (err) {
      host.innerHTML = `<p class="lib-inline-error">${esc(err.message || '加载失败')}</p>`;
    }
  };

  dlg.querySelector('#lib-trash-restore-all').onclick = async () => {
    try {
      const data = await listTrash();
      const ids = (data.papers || []).map((p) => p.id);
      if (!ids.length) return;
      await restorePapers(ids);
      libToast(`已恢复 ${ids.length} 篇论文`, 'ok');
      await reload();
    } catch (err) {
      libToast(err.message || '批量恢复失败', 'err');
    }
  };
  dlg.querySelector('#lib-trash-clean-old').onclick = async () => {
    const yes = await confirmAction({
      title: '清除 30 天前的回收站内容？',
      message: '超过 30 天前移入回收站的论文将被彻底删除，PDF 与译文无法恢复。',
      confirmText: '确认清除',
      danger: true,
    });
    if (yes !== true) return;
    try {
      const out = await purgeTrash({ olderThanDays: 30 });
      libToast(`已清除 ${out.deleted || 0} 篇过期论文`, 'ok');
      await reload();
    } catch (err) {
      libToast(err.message || '清理失败', 'err');
    }
  };

  dlg.showModal();
  reload();
}

/** 标签/专题选择弹窗：Promise<boolean>（true=已保存） */
export function manageTagsDialog({ paperIds = [], title = '' } = {}) {
  const ids = [...new Set((paperIds || []).filter(Boolean))];
  if (!ids.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const papers = ids.map((id) => libraryState.papers.find((p) => p.id === id)).filter(Boolean);
    const initial = new Set(
      (libraryState.tags || [])
        .filter((t) => papers.length && papers.every((p) => (p.tagIds || []).includes(t.id)))
        .map((t) => t.id),
    );
    const working = new Set(initial);
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
      if (dlg.open) dlg.close();
    };
    const dlg = makeDialog(
      title || `设置标签 / 专题（${ids.length} 篇论文）`,
      `<p class="lib-hint">文件夹管“放在哪”（唯一位置），标签管“属于哪些专题”（可多选跨目录）。保存后所选论文的标签统一为下方勾选的集合。</p>
        <div class="lib-tag-pick-list" id="lib-tag-pick-list"></div>
        <form id="lib-tag-new-form" class="lib-tag-new-form">
          <input type="text" id="lib-tag-new-input" class="lib-text-input" maxlength="40" placeholder="新建标签/专题名称，回车直接加入…" />
          <input type="color" id="lib-tag-new-color" value="#4da3ff" title="标签颜色" aria-label="标签颜色" />
          <button type="submit" class="btn tiny primary">新建并勾选</button>
        </form>
        <p class="lib-inline-error" id="lib-tag-err" hidden></p>`,
      {
        footHtml: `<span class="spacer"></span><button type="button" class="btn ghost" data-act="cancel">取消</button>
          <button type="button" class="btn primary" id="lib-tag-save">保存标签</button>`,
        className: 'lib-tag-dialog',
      },
    );

    const renderList = () => {
      const host = dlg.querySelector('#lib-tag-pick-list');
      const tags = libraryState.tags || [];
      host.innerHTML = tags.length
        ? tags.map((t) => `<label class="lib-tag-pick-row">
            <input type="checkbox" data-tag-check="${esc(t.id)}" ${working.has(t.id) ? 'checked' : ''} />
            <span class="lib-tag-dot" style="background:${esc(t.color || '#4da3ff')}"></span>
            <span class="lib-pick-name">${esc(t.name)}</span>
            <small class="muted">${t.paperCount || 0} 篇</small>
          </label>`).join('')
        : '<div class="lib-picker-empty">还没有标签。在下方输入名称即可创建第一个专题标签。</div>';
      host.querySelectorAll('[data-tag-check]').forEach((box) => {
        box.onchange = () => {
          if (box.checked) working.add(box.dataset.tagCheck);
          else working.delete(box.dataset.tagCheck);
        };
      });
    };

    dlg.querySelector('[data-act="cancel"]').onclick = () => finish(false);
    dlg.querySelector('#lib-tag-save').onclick = async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        await setPaperTags(ids, [...working]);
        finish(true);
      } catch (err) {
        btn.disabled = false;
        const errEl = dlg.querySelector('#lib-tag-err');
        errEl.textContent = err.message || '保存标签失败';
        errEl.hidden = false;
      }
    };
    dlg.querySelector('#lib-tag-new-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const input = dlg.querySelector('#lib-tag-new-input');
      const color = dlg.querySelector('#lib-tag-new-color').value;
      const errEl = dlg.querySelector('#lib-tag-err');
      errEl.hidden = true;
      try {
        const out = await createTag({ name: input.value.trim(), color });
        working.add(out.tag.id);
        input.value = '';
        renderList();
        dlg.querySelector(`[data-tag-check="${CSS.escape(out.tag.id)}"]`)?.focus();
      } catch (err) {
        errEl.textContent = err.message || '新建标签失败';
        errEl.hidden = false;
      }
    };

    dlg.addEventListener('close', () => finish(false), { once: true });
    renderList();
    dlg.showModal();
    dlg.querySelector('#lib-tag-new-input')?.focus();
  });
}

const ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_ROOT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 6h7v5H3zM14 6h7v5h-7zM8 13h8v5H8z"/></svg>';
void trashPapers;
void folderPathSegments;
