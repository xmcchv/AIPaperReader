/**
 * 书架「整理工具」前端面板：
 * - 标签/专题管理
 * - 重复历史论文合并（字段级预览 + 选主记录 + 副记录进回收站可恢复）
 * - 目录结构清单导出 / 导入（dryRun 预演确认后非破坏合并）
 * - 统一备份与恢复（导出完整 zip、上传校验预览、确认后安全恢复并自动刷新）
 */
import { api, createTag, libraryState, refresh as refreshStore, updateTag } from './store.js';
import { esc, libToast } from './ui.js';
import { confirmAction, makeDialog } from './dialogs.js';
import { folderPathLabel } from './model.js';
import { confirmDeleteTag, promptRenameTag, runActiveTrashCleaners } from './actions.js';

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
}

const fmtMb = (bytes) => `${(Number(bytes || 0) / 1024 / 1024).toFixed(bytes > 10 * 1024 * 1024 ? 1 : 2)} MB`;

/* ------------------------------ 标签管理 ------------------------------ */

export function openTagManageDialog() {
  const dlg = makeDialog(
    '标签 / 专题管理',
    `<p class="lib-hint">标签用于跨文件夹的多归属整理（例如「RAG」「待复现」），删除标签不会删除论文。点标签行右侧按钮可编辑、打标签或删除。</p>
      <form id="lib-tag-mgr-form" class="lib-tag-new-form" style="margin-top:10px">
        <input type="text" id="lib-tag-mgr-input" class="lib-text-input" maxlength="40" placeholder="新建标签/专题名称…" />
        <input type="color" id="lib-tag-mgr-color" value="#4da3ff" aria-label="标签颜色" />
        <button type="submit" class="btn tiny primary">新建</button>
      </form>
      <div class="lib-tag-mgr-list" id="lib-tag-mgr-list" style="margin-top:12px;max-height:320px;overflow:auto"></div>`,
    { footHtml: `<span class="spacer"></span><button type="button" class="btn primary" data-act="close">完成</button>`, className: 'lib-tag-mgr-dialog' },
  );
  dlg.querySelector('[data-act="close"]').onclick = () => dlg.close();

  const renderList = () => {
    const host = dlg.querySelector('#lib-tag-mgr-list');
    const tags = libraryState.tags || [];
    host.innerHTML = tags.length
      ? tags.map((t) => `<div class="lib-tag-mgr-row">
          <span class="lib-tag-dot" style="background:${esc(t.color || '#4da3ff')}"></span>
          <strong style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">${esc(t.name)}</strong>
          <small class="muted">${t.paperCount || 0} 篇</small>
          <input type="color" value="${esc(t.color || '#4da3ff')}" data-tag-color="${esc(t.id)}" title="修改颜色" aria-label="修改标签颜色" style="width:26px;height:26px;padding:0;border:0;background:transparent" />
          <button type="button" class="btn tiny ghost" data-tag-rename="${esc(t.id)}">重命名</button>
          <button type="button" class="btn tiny danger ghost" data-tag-del="${esc(t.id)}">删除</button>
        </div>`).join('')
      : '<p class="lib-hint">还没有标签。可在上方新建，或右键论文卡片选择「设置标签 / 专题…」。</p>';

    host.querySelectorAll('[data-tag-rename]').forEach((btn) => {
      btn.onclick = async () => {
        const t = tags.find((x) => x.id === btn.dataset.tagRename);
        await promptRenameTag(t);
        renderList();
      };
    });
    host.querySelectorAll('[data-tag-del]').forEach((btn) => {
      btn.onclick = async () => {
        const t = tags.find((x) => x.id === btn.dataset.tagDel);
        await confirmDeleteTag(t);
        renderList();
      };
    });
    host.querySelectorAll('[data-tag-color]').forEach((inp) => {
      inp.onchange = async () => {
        try { await updateTag(inp.dataset.tagColor, { color: inp.value }); renderList(); }
        catch (e) { libToast(e.message || '修改颜色失败', 'err'); }
      };
    });
  };

  dlg.querySelector('#lib-tag-mgr-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const input = dlg.querySelector('#lib-tag-mgr-input');
    try {
      await createTag({ name: input.value.trim(), color: dlg.querySelector('#lib-tag-mgr-color').value });
      input.value = '';
      renderList();
    } catch (e) { libToast(e.message || '新建标签失败', 'err'); }
  };
  dlg.showModal();
  renderList();
  dlg.querySelector('#lib-tag-mgr-input')?.focus();
}

/* --------------------------- 文件夹 / 专题知识图谱 --------------------------- */

export async function openScopeGraphDialog(opts = {}) {
  window.paperlens?.setView?.('kg');
  if (typeof window.paperlens?.openKgScopeDialog === 'function') {
    window.paperlens.openKgScopeDialog(opts);
  } else {
    window.dispatchEvent(new CustomEvent('paperlens:openkgscope', { detail: opts }));
  }
}

/* --------------------------- 重复论文合并工具 --------------------------- */

function candidateSummaryBadges(c) {
  const parts = [];
  parts.push(c.hasPdf ? `PDF ${c.pages ? `${c.pages}页` : ''}` : '无 PDF');
  parts.push(`分块 ${c.blockCount || 0}`);
  parts.push(`译文 ${c.trCount || 0}`);
  if (c.readingChars) parts.push(`精读 ${c.readingChars} 字`);
  if (c.askCount) parts.push(`追问 ${c.askCount}`);
  if (c.favorite) parts.push('★ 收藏');
  if (c.tagIds?.length) parts.push(`标签 ${c.tagIds.length}`);
  return parts.join(' · ');
}

export async function openDuplicateMergeDialog() {
  const dlg = makeDialog(
    '合并重复历史论文',
    `<div class="lib-dup-ml-bar">
        <p class="lib-hint" style="margin:0;flex:1;min-width:200px">按服务端 SHA-256 精确识别同一文件，并辅以标题相似度（≥88%）提示。合并前逐字段选来源，译文与追问默认取并集；<strong>副记录只进回收站（可恢复），合并前自动生成数据库快照</strong>。</p>
        <button type="button" class="btn tiny" id="lib-dup-refresh">重新检测</button>
      </div>
      <div class="lib-dup-merge-grid">
        <div class="lib-dup-group-list" id="lib-dup-group-list"><p class="lib-hint">正在扫描…</p></div>
        <div class="lib-dup-detail" id="lib-dup-detail"><p class="lib-hint">从左侧选择一个重复分组进行字段预览。</p></div>
      </div>`,
    {
      footHtml: `<span class="muted" id="lib-dup-status"></span><span class="spacer"></span><button type="button" class="btn primary" data-act="close">关闭</button>`,
      className: 'lib-dup-merge-dialog',
    },
  );
  dlg.querySelector('[data-act="close"]').onclick = () => dlg.close();

  let groups = [];
  let activeKey = '';
  let activePrimaryId = '';
  let activeFieldSources = {};

  const loadGroups = async () => {
    const listHost = dlg.querySelector('#lib-dup-group-list');
    listHost.innerHTML = '<p class="lib-hint">正在扫描…</p>';
    try {
      const out = await api('/api/library/duplicates', { method: 'POST', body: {} });
      groups = out.groups || [];
      dlg.querySelector('#lib-dup-status').textContent = `共发现 ${groups.length} 组疑似重复`;
      renderGroupList();
      if (groups[0] && !groups.some((g) => g.key === activeKey)) selectGroup(groups[0]);
      else if (!groups.length) dlg.querySelector('#lib-dup-detail').innerHTML = '<p class="lib-hint">当前没有检测到重复论文。新导入的 PDF 已按 SHA-256 自动去重。</p>';
    } catch (err) {
      listHost.innerHTML = `<p class="lib-inline-error">${esc(err.message || '扫描失败')}</p>`;
    }
  };

  const renderGroupList = () => {
    const listHost = dlg.querySelector('#lib-dup-group-list');
    listHost.innerHTML = groups.map((g) => {
      const reason = g.reason === 'sameHash' ? '同一 PDF（哈希相同）' : '标题相似（不同哈希/无 PDF）';
      return `<button type="button" class="lib-dup-group-item${g.key === activeKey ? ' active' : ''}" data-dup-group="${esc(g.key)}">
        <div class="lib-dup-group-head"><b>${g.papers.length} 篇</b><span class="lib-status-badge ${g.reason === 'sameHash' ? 'is-done' : ''}">${reason}</span></div>
        <div class="lib-dup-group-titles">${g.papers.map((p) => `<span>· ${esc(p.title)}</span>`).join('')}</div>
      </button>`;
    }).join('');
    listHost.querySelectorAll('[data-dup-group]').forEach((btn) => {
      btn.onclick = () => {
        const g = groups.find((x) => x.key === btn.dataset.dupGroup);
        if (g) selectGroup(g);
      };
    });
  };

  function selectGroup(g) {
    activeKey = g.key;
    activePrimaryId = g.recommendedPrimaryId;
    activeFieldSources = {};
    renderGroupList();
    renderDetail();
  }

  async function renderDetail() {
    const g = groups.find((x) => x.key === activeKey);
    if (!g) return;
    const detail = dlg.querySelector('#lib-dup-detail');
    const secondaries = g.papers.map((p) => p.id).filter((id) => id !== activePrimaryId);
    let prev;
    try {
      prev = await api('/api/library/duplicates/preview', {
        method: 'POST',
        body: { primaryId: activePrimaryId, secondaryIds: secondaries, fieldSources: activeFieldSources },
      });
    } catch (err) {
      detail.innerHTML = `<p class="lib-inline-error">${esc(err.message || '加载预览失败')}</p>`;
      return;
    }
    activeFieldSources = { ...prev.plan.fieldSources };
    const cands = prev.candidates;

    const fieldRow = (label, key, mergeLabel, curVal) => `
      <label class="lib-dup-field-row"><span>${esc(label)}</span>
        <select data-mf="${esc(key)}">
          ${mergeLabel ? `<option value="merge" ${curVal === 'merge' ? 'selected' : ''}>${esc(mergeLabel)}</option>` : ''}
          ${cands.map((c) => `<option value="${esc(c.id)}" ${curVal === c.id ? 'selected' : ''}>${esc(c.id === activePrimaryId ? `主记录：${c.title.slice(0, 32)}` : c.title.slice(0, 36))}（译${c.trCount}/分${c.blockCount}）</option>`).join('')}
        </select>
      </label>`;

    detail.innerHTML = `
      <div class="lib-dup-detail-scroll">
        <label class="lib-dup-primary-line">主记录（保留的 paperId）
          <select id="lib-dup-primary-sel">
            ${g.papers.map((p) => `<option value="${esc(p.id)}" ${p.id === activePrimaryId ? 'selected' : ''}>${esc(p.title)}（${p.trCount || 0} 译文 · ${p.hasReading ? '有精读' : '无精读'}）</option>`).join('')}
          </select>
        </label>
        <div class="lib-dup-cand-cards">
          ${cands.map((c) => `<div class="lib-dup-cand-card${c.id === activePrimaryId ? ' is-primary' : ''}">
            <strong>${esc(c.title)}</strong>
            <small class="muted">${c.id === activePrimaryId ? '主记录' : '副记录（合并后进回收站）'} · ${esc(folderPathLabel(libraryState.folders, c.folderId))}</small>
            <small>${esc(candidateSummaryBadges(c))}</small>
          </div>`).join('')}
        </div>
        <h4 style="margin:8px 0 4px">字段来源选择</h4>
        ${fieldRow('标题来源', 'title', '', activeFieldSources.title)}
        ${fieldRow('正文 / 分块来源', 'blocks', '', activeFieldSources.blocks)}
        ${fieldRow('译文策略', 'translations', '并集合并（推荐：主记录优先补缺漏）', activeFieldSources.translations)}
        ${fieldRow('精读报告来源', 'reading', '', activeFieldSources.reading)}
        ${fieldRow('结构化结果来源', 'structure', '', activeFieldSources.structure)}
        ${fieldRow('追问记录策略', 'ask', '并集合并（按问题去重）', activeFieldSources.ask)}
        ${fieldRow('大纲来源', 'outline', '', activeFieldSources.outline)}
        <div class="lib-dup-preview-stats" id="lib-dup-preview-stats">
          预计合并结果：正文 <b>${prev.plan.stats.chars}</b> 字 · 分块 <b>${prev.plan.stats.blockCount}</b> · 译文 <b>${prev.plan.stats.trCount}</b> 段 · 精读 <b>${prev.plan.stats.readingChars}</b> 字 · 追问 <b>${prev.plan.stats.askCount}</b> 条
        </div>
      </div>
      <div class="lib-dup-detail-actions">
        <span class="muted">副记录 ${secondaries.length} 篇将移入回收站（可恢复）</span>
        <span class="spacer"></span>
        <button type="button" class="btn primary" id="lib-dup-exec">确认合并这 ${g.papers.length} 篇</button>
      </div>`;

    const rebuildFieldSourcesFromUi = () => {
      const map = {};
      detail.querySelectorAll('[data-mf]').forEach((sel) => { map[sel.dataset.mf] = sel.value; });
      map.text = map.blocks;
      activeFieldSources = map;
      return map;
    };

    detail.querySelector('#lib-dup-primary-sel').onchange = (ev) => {
      activePrimaryId = ev.target.value;
      activeFieldSources = {};
      renderDetail();
    };
    detail.querySelectorAll('[data-mf]').forEach((sel) => {
      sel.onchange = async () => {
        const fsMap = rebuildFieldSourcesFromUi();
        try {
          const fresh = await api('/api/library/duplicates/preview', {
            method: 'POST',
            body: { primaryId: activePrimaryId, secondaryIds: secondaries, fieldSources: fsMap },
          });
          const st = fresh.plan.stats;
          detail.querySelector('#lib-dup-preview-stats').innerHTML =
            `预计合并结果：正文 <b>${st.chars}</b> 字 · 分块 <b>${st.blockCount}</b> · 译文 <b>${st.trCount}</b> 段 · 精读 <b>${st.readingChars}</b> 字 · 追问 <b>${st.askCount}</b> 条`;
        } catch (e) { libToast(e.message || '预览更新失败', 'err'); }
      };
    });

    detail.querySelector('#lib-dup-exec').onclick = async (ev) => {
      const btn = ev.currentTarget;
      const ok = await confirmAction({
        title: `确认合并这 ${g.papers.length} 篇论文？`,
        message: `主记录保留为当前选择的 ID；其余 ${secondaries.length} 篇副记录会移入回收站（不会物理删除，可在回收站恢复）。`,
        detail: `合并会更新主记录的标题/正文/精读/译文等并刷新其内容更新时间；归类移动不碰 updated_at，但本次属于内容合并。执行前自动生成数据库快照（当前文件夹位置：${g.papers.find((p) => p.id === activePrimaryId) ? folderPathLabel(libraryState.folders, g.papers.find((p) => p.id === activePrimaryId).folderId) : '顶层书架'}）。`,
        confirmText: '执行合并',
      });
      if (ok !== true) return;
      btn.disabled = true;
      try {
        // 先停掉可能正在打开副记录的翻译/精读自动保存防抖计时器
        await runActiveTrashCleaners(secondaries);
        const out = await api('/api/library/merge', {
          method: 'POST',
          body: { primaryId: activePrimaryId, secondaryIds: secondaries, fieldSources: rebuildFieldSourcesFromUi() },
        });
        await refreshStore({ force: true }).catch(() => {});
        libToast(`已合并到主记录（译文 ${out.stats.trCount} 段、追问 ${out.stats.askCount} 条），${out.mergedCount} 篇副记录已进回收站；快照：${out.snapshot || '已生成'}`, 'ok', null, 6500);
        activeKey = '';
        await loadGroups();
        dlg.querySelector('#lib-dup-detail').innerHTML = '<p class="lib-hint">合并完成。可继续选择其他分组，或点「关闭」。</p>';
      } catch (err) {
        libToast(err.message || '合并失败（已自动回滚，快照仍保留）', 'err', null, 6000);
      } finally {
        btn.disabled = false;
      }
    };
  }

  dlg.querySelector('#lib-dup-refresh').onclick = loadGroups;
  dlg.showModal();
  loadGroups();
}

/* --------------------------- 目录结构清单导入/导出 --------------------------- */

export async function exportStructureFlow() {
  try {
    const manifest = await api('/api/library/structure/export');
    const d = new Date();
    const fname = `paperlens-structure-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
    downloadJson(manifest, fname);
    libToast(`已导出目录清单：${manifest.folders.length} 个文件夹、${manifest.assignments.length} 篇论文映射（不含 PDF 二进制；如需连 PDF 搬迁请用「统一备份与恢复」）`, 'ok', null, 6000);
    return manifest;
  } catch (err) {
    libToast(err.message || '导出目录清单失败', 'err');
    throw err;
  }
}

export function importStructureFlow() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) { resolve(false); return; }
      try {
        const text = await file.text();
        const manifest = JSON.parse(text);
        // 预演（服务端事务内推演后回滚，统计与实际执行一致）
        const preview = await api('/api/library/structure/import', {
          method: 'POST',
          body: { manifest, dryRun: true, applyAssignments: true, applyTags: true },
        });
        const ok = await confirmAction({
          title: '导入目录结构清单（预演结果）',
          message: `清单来自 ${String(manifest.exportedAt || '').slice(0, 16).replace('T', ' ') || '未知时间'}，包含 ${manifest.folders?.length || 0} 个目录映射。`,
          detail: `预演结果：新建文件夹 ${preview.createdFolders} 个；匹配到本机论文 ${preview.matchedPapers} 篇（其中 ${preview.movedPapers} 篇将调整归类）；新增标签关联 ${preview.taggedPapers} 篇；${preview.unmatchedCount} 条在本机找不到对应 PDF/标题，将跳过（不会建空记录）。已有文件夹与标签绝不删除，归类移动不改更新时间。`,
          confirmText: '按清单合并导入',
          cancelText: '取消导入',
        });
        if (ok !== true) { resolve(false); return; }
        const real = await api('/api/library/structure/import', {
          method: 'POST',
          body: { manifest, dryRun: false, applyAssignments: true, applyTags: true },
        });
        await refreshStore({ force: true }).catch(() => {});
        libToast(`目录结构已导入：新建 ${real.createdFolders} 个目录、归类移动 ${real.movedPapers} 篇${real.unmatchedCount ? `、跳过未匹配 ${real.unmatchedCount} 条` : ''}`, 'ok', null, 6000);
        if (real.unmatchedCount > 0) {
          await confirmAction({
            title: `${real.unmatchedCount} 条清单项未在本机匹配到论文`,
            message: '这些论文可能还没在本机导入 PDF（或标题差异较大）。本机没有自动创建空记录。',
            detail: `未匹配示例：\n${(real.unmatched || []).slice(0, 6).map((u) => `· ${u.title}（目标：${u.folderPath || '顶层书架'}）`).join('\n')}\n\n可先把对应 PDF 导入书架后再次导入本清单（同名目录会自动复用）。`,
            confirmText: '知道了',
            cancelText: '关闭',
          });
        }
        resolve(true);
      } catch (err) {
        libToast(`导入目录清单失败：${err.message}`, 'err', null, 6000);
        resolve(false);
      }
    };
    input.click();
  });
}

/* --------------------------- 统一备份与恢复 --------------------------- */

export function openBackupDialog() {
  const dlg = makeDialog(
    '统一备份与恢复',
    `<div class="lib-backup-wrap">
      <section class="lib-backup-sec">
        <h4>导出完整备份包（.zip）</h4>
        <p class="lib-hint">一份压缩包包含：论文数据库一致性快照（文件夹、归类、回收站、标签、封面缓存、译文与精读）、全部 PDF 原件、目录结构清单，以及可勾选的知识图谱和模型配置。下载走浏览器原生流式下载，不占内存。</p>
        <div class="lib-backup-opts">
          <label class="lib-switch-line"><input type="checkbox" id="bk-exp-config" checked /><span>包含模型配置 config.json（含已加密的 API 凭据）</span></label>
          <label class="lib-switch-line"><input type="checkbox" id="bk-exp-kg" checked /><span>包含知识图谱数据库与图片素材</span></label>
        </div>
        <div><button type="button" class="btn primary" id="bk-exp-btn">导出完整备份包 (.zip)</button></div>
      </section>

      <section class="lib-backup-sec">
        <h4>从备份包恢复</h4>
        <p class="lib-hint">两阶段安全恢复：先上传校验（ZIP CRC、SQLite integrity_check、PDF 哈希）并给你预览摘要；确认恢复时<strong>先把当前现场完整备份一份到 data/backups/</strong>，再换入备份内容。恢复后页面自动刷新。</p>
        <input type="file" id="bk-imp-file" accept=".zip,application/zip" hidden />
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button type="button" class="btn" id="bk-imp-pick">选择备份包 (.zip) 并校验…</button>
          <span class="muted" id="bk-imp-status">支持 PaperLens 统一备份包（.zip）</span>
        </div>
        <div id="bk-imp-preview" class="lib-backup-preview" hidden></div>
      </section>

      <section class="lib-backup-sec">
        <div class="lib-dup-ml-bar"><h4 style="margin:0;flex:1">本地自动快照与备份（data/backups/）</h4><button type="button" class="btn tiny ghost" id="bk-local-refresh">刷新</button></div>
        <p class="lib-hint">迁移、彻底删除、合并与恢复前都会自动在本地生成快照/完整包。这里列出最近的文件供核对；需要回滚本地快照时，在「从备份包恢复」里选 data/backups 下的 .zip 即可。</p>
        <div id="bk-local-list" class="lib-backup-local-list"><p class="lib-hint">加载中…</p></div>
      </section>
    </div>`,
    {
      footHtml: `<span class="spacer"></span><button type="button" class="btn primary" data-act="close">关闭</button>`,
      className: 'lib-backup-dialog',
    },
  );
  dlg.querySelector('[data-act="close"]').onclick = () => dlg.close();

  const loadLocal = async () => {
    const host = dlg.querySelector('#bk-local-list');
    try {
      const out = await api('/api/library/backups');
      const list = out.backups || [];
      host.innerHTML = list.length
        ? list.slice(0, 15).map((b) => `<div class="lib-backup-local-row">
            <span class="lib-status-badge ${b.kind === 'full' ? 'is-done' : 'is-muted'}">${b.kind === 'full' ? '完整包' : 'DB快照'}</span>
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis" title="${esc(b.name)}">${esc(b.name)}</span>
            <small class="muted">${fmtMb(b.sizeBytes)}</small>
            <small class="muted">${esc(b.mtime.slice(0, 16).replace('T', ' '))}</small>
          </div>`).join('')
        : '<p class="lib-hint">暂无本地快照。</p>';
    } catch (e) {
      host.innerHTML = `<p class="lib-inline-error">${esc(e.message || '读取失败')}</p>`;
    }
  };

  dlg.querySelector('#bk-local-refresh').onclick = loadLocal;
  dlg.querySelector('#bk-exp-btn').onclick = () => {
    const cfg = dlg.querySelector('#bk-exp-config').checked ? '1' : '0';
    const kg = dlg.querySelector('#bk-exp-kg').checked ? '1' : '0';
    const a = document.createElement('a');
    a.href = `/api/library/backup/export?config=${cfg}&kg=${kg}`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1000);
    libToast('已开始生成并下载备份包，大库可能需要几秒，请查看浏览器下载记录', 'ok', null, 5000);
  };

  const fileInput = dlg.querySelector('#bk-imp-file');
  dlg.querySelector('#bk-imp-pick').onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const status = dlg.querySelector('#bk-imp-status');
    const previewBox = dlg.querySelector('#bk-imp-preview');
    status.textContent = '正在上传并做完整性校验…';
    previewBox.hidden = true;
    fileInput.value = '';
    try {
      const res = await fetch('/api/library/backup/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out?.ok === false) throw new Error(out?.error || `上传失败（HTTP ${res.status}）`);
      const s = out.summary;
      status.textContent = '校验通过 ✓';
      previewBox.hidden = false;
      previewBox.innerHTML = `
        <div class="lib-backup-summary-grid">
          <div><small class="muted">备份时间</small><strong>${esc(String(s.createdAt || '').slice(0, 19).replace('T', ' '))}</strong></div>
          <div><small class="muted">数据库完整性</small><strong style="color:var(--accent)">${esc(s.dbIntegrity || 'ok')}</strong></div>
          <div><small class="muted">论文（在库 / 回收站）</small><strong>${s.papers} / ${s.trashedPapers}</strong></div>
          <div><small class="muted">文件夹 / 标签</small><strong>${s.folders} / ${s.tags}</strong></div>
          <div><small class="muted">PDF 原件</small><strong>${s.pdfs} 个 · ${fmtMb(s.pdfBytes)}</strong></div>
          <div><small class="muted">封面缓存 / 知识图谱</small><strong>${s.covers} 张 / ${s.kgGraphs} 个库</strong></div>
        </div>
        <div class="lib-backup-opts" style="margin-top:8px">
          <label class="lib-switch-line"><input type="checkbox" id="bk-imp-opt-cfg" ${s.hasConfig ? 'checked' : 'disabled'} /><span>恢复模型配置 config.json（备份含配置：${s.hasConfig ? '是' : '否'}）</span></label>
          <label class="lib-switch-line"><input type="checkbox" id="bk-imp-opt-kg" ${s.kgGraphs ? 'checked' : 'disabled'} /><span>恢复知识图谱与图片素材（备份含 ${s.kgGraphs} 个图谱库）</span></label>
        </div>
        <p class="lib-hint">注意：恢复会替换当前论文库与 PDF 目录；若恢复模型配置，完成后建议重启一次应用以刷新提示词缓存。</p>
        <button type="button" class="btn danger" id="bk-imp-run">确认恢复此备份…</button>`;

      previewBox.querySelector('#bk-imp-run').onclick = async (ev) => {
        const runBtn = ev.currentTarget;
        const restoreConfig = previewBox.querySelector('#bk-imp-opt-cfg').checked;
        const restoreKg = previewBox.querySelector('#bk-imp-opt-kg').checked;
        const yes = await confirmAction({
          title: '用这份备份覆盖当前论文库？',
          message: `将把当前数据替换为「${String(s.createdAt || '').slice(0, 16).replace('T', ' ')}」的备份（${s.papers} 篇论文、${s.pdfs} 个 PDF）。`,
          detail: '恢复前会自动把当前完整现场（数据库、PDF、配置、知识图谱）打包备份到 data/backups/paperlens-backup-before-restore-*.zip，若恢复结果不满意可再用那份包恢复回来。彻底删除保护仍然有效。',
          confirmText: '先备份当前现场，然后恢复',
          danger: true,
        });
        if (yes !== true) return;
        runBtn.disabled = true;
        runBtn.textContent = '正在备份当前现场并恢复…';
        status.textContent = '恢复进行中，请勿关闭窗口…';
        try {
          const out2 = await api('/api/library/backup/restore', {
            method: 'POST',
            body: { token: out.token, restoreConfig, restoreKg },
          });
          await confirmAction({
            title: '恢复完成！',
            message: `已恢复 ${out2.restored.papers} 篇在库论文、${out2.restored.pdfs} 个 PDF、${out2.restored.folders} 个文件夹。`,
            detail: `恢复前的现场已完整备份为：data/backups/${out2.safetyBackup}\n点击「刷新进入」重新加载应用。`,
            confirmText: '刷新进入',
            cancelText: '关闭',
          });
          location.reload();
        } catch (err) {
          status.textContent = '恢复失败';
          libToast(`恢复失败：${err.message}`, 'err', null, 8000);
          runBtn.disabled = false;
          runBtn.textContent = '确认恢复此备份…';
        }
      };
    } catch (err) {
      status.textContent = '校验未通过';
      libToast(err.message || '备份包校验失败', 'err', null, 7000);
    }
  };

  dlg.showModal();
  loadLocal();
}
