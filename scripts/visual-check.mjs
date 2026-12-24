/**
 * 视觉回归断言：用本地服务 + headless Chrome 检查布局、遮罩、主题联动与按钮样式。
 *   npm run check:visual
 * 需要本机 Chrome；可用 CHROME_PATH 覆盖路径。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.VISUAL_PORT || 5199);
const CDP_PORT = Number(process.env.VISUAL_CDP_PORT || 9345);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = `http://127.0.0.1:${PORT}/`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-visual-'));
const homeDir = path.join(profile, 'home');
const dataDir = path.join(profile, 'data');
const chromeDir = path.join(profile, 'chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const failures = [];
const exceptions = [];
function assert(name, ok, detail = '') {
  if (ok) console.log(`✓ ${name}`);
  else {
    failures.push(name);
    console.error(`✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    PAPERLENS_CONFIG: path.join(profile, 'config.json'),
    PAPERLENS_HOME: homeDir,
    PAPERLENS_DATA_DIR: dataDir,
  },
  stdio: 'ignore',
});
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--force-device-scale-factor=1', '--window-size=1440,900',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${chromeDir}`, 'about:blank',
], { stdio: 'ignore' });

let ws;
try {
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      const [health, version] = await Promise.all([
        fetch(`http://127.0.0.1:${PORT}/api/health`),
        fetch(`http://127.0.0.1:${CDP_PORT}/json/version`),
      ]);
      if (health.ok && version.ok) { ready = true; break; }
    } catch { /* 等待 */ }
    await sleep(150);
  }
  if (!ready) throw new Error('本地服务或 Chrome 调试端口未就绪');

  // 预置 2 篇不同哈希的 PDF 论文到顶层书架，让切换/精读联动用例真正执行而不是跳过
  const samplePdf = fs.readFileSync(path.join(ROOT, 'public', 'sample', 'example.pdf'));
  const seedBytes = [
    samplePdf,
    Buffer.concat([samplePdf, Buffer.from('\n% visual-check-second-paper\n')]),
  ];
  const seedIds = [];
  for (let i = 0; i < seedBytes.length; i += 1) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/paper/open?name=visual-seed-${i + 1}.pdf`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: seedBytes[i],
    }).then((x) => x.json());
    if (!r.ok && !r.paperId && !r.paper?.id) throw new Error(`预置 PDF 失败：${JSON.stringify(r)}`);
    seedIds.push(r.paperId || r.paper?.id);
  }

  const target = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params?.exceptionDetails?.text || 'exception');
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error(`${d.text || 'exception'}: ${d.exception?.description || d.exception?.value || ''}`);
    }
    return r.result?.result?.value;
  };
  const waitFor = async (expression, timeout = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { if (await evaluate(expression)) return true; } catch { /* 上下文切换中 */ }
      await sleep(150);
    }
    return false;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: BASE });

  // 等主题面板与外壳就绪后再操作，避免 reload 时序导致状态未生效
  const pageReady = await waitFor(`!!document.querySelector('[data-theme-panel]') && !!document.querySelector('.app-topbar') && !!document.getElementById('empty')`);
  assert('页面就绪', pageReady);
  if (!pageReady) throw new Error('页面未就绪');

  // 通过 UI 固定为 Liquid Glass / 深色 / 经典，保证断言环境一致
  await evaluate(`(() => {
    const d = document.getElementById('unified-settings');
    d.showModal();
    document.querySelector('[data-settings-tab="theme"]').click();
    document.querySelector('button[data-skin="liquid"]').click();
    document.querySelector('button[data-palette="classic"]').click();
    d.close();
    // 产品默认已改为浅色；此项回归需要显式切到深色验证模式联动。
    document.querySelector('#view-paper [data-topbar-theme]').click();
    return document.documentElement.dataset.skin;
  })()`);
  await sleep(300);

  const state = await evaluate(`JSON.stringify({skin:document.documentElement.dataset.skin, theme:document.documentElement.dataset.theme, palette:document.documentElement.dataset.palette})`);
  const parsed = JSON.parse(state);
  assert('主题状态生效', parsed.skin === 'liquid' && parsed.theme === 'dark' && parsed.palette === 'classic', state);

  // 0. 新用户默认进入书架视图：书架可见、侧栏隐藏、顶层书架渲染出预置论文卡片
  const shelfReady = await waitFor(`document.querySelectorAll('#shelf-papers-host .shelf-card').length >= 2`);
  const shelfDefault = JSON.parse(await evaluate(`JSON.stringify({
    view: document.body.dataset.view,
    shelfHidden: document.getElementById('view-shelf')?.hidden,
    sidebarDisplay: getComputedStyle(document.getElementById('sidebar')).display,
    shelfNavActive: document.querySelector('#view-shelf .app-switch button.active')?.dataset.view || '',
    cards: document.querySelectorAll('#shelf-papers-host .shelf-card').length,
    treeItems: document.querySelectorAll('#historyList .hitem').length,
  })`));
  assert('新用户默认进入书架视图', shelfReady && shelfDefault.view === 'shelf' && !shelfDefault.shelfHidden && shelfDefault.sidebarDisplay === 'none', JSON.stringify(shelfDefault));
  assert('书架与侧栏树共享同一批论文', shelfDefault.cards >= 2 && shelfDefault.treeItems >= 2 && shelfDefault.shelfNavActive === 'shelf', JSON.stringify(shelfDefault));

  // 1. 布局 token 单向数据流：收缩后三处高度一致（切到翻译视图让侧栏可见可滚动）
  await evaluate(`(() => {
    window.paperlens.setView('translate');
    window.paperlens.applySidebar?.(true);
    window.paperlens.setSideTab?.('library');
    return true;
  })()`);
  await sleep(350);
  const layout = JSON.parse(await evaluate(`(async () => {
    const t = document.querySelector('.history') || document.querySelector('.cards');
    let spacer = null;
    if (t) {
      // 小样本数据可能不足以滚动。临时补足滚动高度，确保覆盖真实的滚动收缩逻辑，
      // 而不是跳过断言或改写用户数据。
      if (t.scrollHeight <= t.clientHeight) {
        spacer = document.createElement('div');
        spacer.setAttribute('aria-hidden', 'true');
        spacer.style.cssText = 'height:1200px;pointer-events:none';
        t.appendChild(spacer);
      }
      t.scrollTop = 120;
      t.dispatchEvent(new Event('scroll'));
    }
    await new Promise(r => setTimeout(r, 350));
    const b = getComputedStyle(document.body);
    const result = {
      bar: document.documentElement.getAttribute('data-bar'),
      topbar: getComputedStyle(document.querySelector('.app-topbar')).height,
      shell: b.getPropertyValue('--shell-top').trim(),
      sidebar: getComputedStyle(document.querySelector('#sidebar')).top,
    };
    // 先读取收缩结果，再移除临时滚动占位。
    spacer?.remove();
    return JSON.stringify(result);
  })()`));
  assert('收缩布局一致', layout.bar === 'compact' && layout.topbar === '44px' && layout.shell === '44px' && layout.sidebar === '44px', JSON.stringify(layout));

  // 2. 覆盖层：空状态遮罩不透明且层级高于内容
  const overlay = JSON.parse(await evaluate(`(() => {
    const e = document.getElementById('empty');
    const cs = getComputedStyle(e);
    return JSON.stringify({ bg: cs.backgroundColor, z: cs.zIndex, inner: getComputedStyle(e.querySelector('.empty-inner')).backgroundColor });
  })()`));
  assert('空状态遮罩不透明', overlay.bg !== 'rgba(0, 0, 0, 0)' && overlay.bg !== 'transparent' && Number(overlay.z) >= 6 && overlay.inner !== 'rgba(0, 0, 0, 0)', JSON.stringify(overlay));

  // 3. 工具栏小按钮无意外边框/发光
  const btn = JSON.parse(await evaluate(`(() => {
    const b = [...document.querySelectorAll('.pane-head button')].find(x => x.textContent.trim() === '清空');
    if (!b) return JSON.stringify({ skip: true });
    const cs = getComputedStyle(b);
    return JSON.stringify({ border: cs.borderColor, shadow: cs.boxShadow });
  })()`));
  assert('工具栏按钮无边框', btn.skip || (btn.border === 'rgba(0, 0, 0, 0)' && btn.shadow === 'none'), JSON.stringify(btn));

  // 4. 配色联动：6 套配色 accent / bg 均生效且互不相同
  const palettes = JSON.parse(await evaluate(`(async () => {
    const d = document.getElementById('unified-settings');
    d.showModal();
    document.querySelector('[data-settings-tab="theme"]').click();
    const out = [];
    for (const b of document.querySelectorAll('button[data-palette]')) {
      b.click();
      await new Promise(r => requestAnimationFrame(r));
      const cs = getComputedStyle(document.documentElement);
      out.push({ id: b.dataset.palette, accent: cs.getPropertyValue('--app-accent').trim(), bg: cs.getPropertyValue('--app-bg').trim() });
    }
    d.close();
    return JSON.stringify(out);
  })()`));
  assert('六套配色联动', palettes.length === 6 && palettes.every((p) => p.accent && p.bg) && new Set(palettes.map((p) => p.accent)).size === 6, JSON.stringify(palettes));

  // 5. 关键令牌无空值
  const tokens = JSON.parse(await evaluate(`(() => {
    const cs = getComputedStyle(document.documentElement);
    const names = ['--topbar-h', '--side-w', '--app-bg', '--app-panel', '--app-accent', '--overlay-scrim', '--overlay-surface', '--overlay-block'];
    return JSON.stringify(Object.fromEntries(names.map(n => [n, cs.getPropertyValue(n).trim()])));
  })()`));
  assert('令牌完整', Object.values(tokens).every(Boolean), JSON.stringify(tokens));

  // 6. 加载遮罩：两个视图共用统一组件，背景不透明且文案不竖排
  const loadingUi = JSON.parse(await evaluate(`(() => {
    const ids = ['translate-loading', 'paper-loading'];
    return JSON.stringify(ids.map(id => {
      const e = document.getElementById(id);
      const cs = getComputedStyle(e);
      return { id, cls: e.className, bg: cs.backgroundColor, z: cs.zIndex, white: getComputedStyle(e.querySelector('.ui-loading-inner')).whiteSpace };
    }));
  })()`));
  assert('加载遮罩复用统一组件', loadingUi.every((x) => x.cls.includes('ui-loading') && x.bg !== 'rgba(0, 0, 0, 0)' && Number(x.z) >= 20 && x.white === 'nowrap'), JSON.stringify(loadingUi));

  // 7. 翻译页切换论文：选中态立即切换 + 遮罩显示 + 加载完成后自动收起
  const history = JSON.parse(await evaluate(`(async () => {
    window.paperlens.setView('translate');
    await new Promise(r => setTimeout(r, 300));
    const at = document.getElementById('autoTranslate');
    if (at) at.checked = false; // 视觉回归不发起外部自动翻译请求
    const loading = document.getElementById('translate-loading');
    const items = [...document.querySelectorAll('#historyList .hitem')];
    if (items.length < 2) return JSON.stringify({ skip: true });
    const before = document.querySelector('#historyList .hitem.active')?.dataset.id;
    const target = items.find(x => x.dataset.id !== before);
    const tid = target?.dataset.id;
    target?.click();
    const active = document.querySelector('#historyList .hitem.active')?.dataset.id;
    const maskShown = !loading.hidden;
    // 等 PDF 解析完成，遮罩必须收起（之前被跨视图联动卡住）
    for (let i = 0; i < 100 && !loading.hidden; i += 1) await new Promise(r => setTimeout(r, 100));
    const fileName = document.querySelector('#fileName')?.textContent || '';
    // 服务端 title 不应被写空（会被 fallback 成 id.pdf）
    const projRes = await fetch('/api/store/project/' + encodeURIComponent(tid));
    const proj = await projRes.json();
    return JSON.stringify({ before, tid, active, maskShown, maskHidden: loading.hidden, fileName, serverName: proj?.project?.name || '' });
  })()`));
  assert('历史选中态立即切换', history.skip || history.tid === history.active, JSON.stringify(history));
  assert('翻译页切换显示遮罩', history.skip || history.maskShown, JSON.stringify(history));
  assert('翻译页遮罩加载后收起', history.skip || history.maskHidden, JSON.stringify(history));
  assert('服务端标题未被清空', history.skip || Boolean(history.serverName), JSON.stringify(history.serverName));
  assert('文件名不被改成 id', history.skip || (history.fileName && history.fileName !== history.tid + '.pdf'), JSON.stringify(history.fileName));

  // 8. 切换论文不产生重复记录（尤其无 PDF 的 p_xxx 记录）
  const dup = JSON.parse(await evaluate(`(async () => {
    const res = await fetch('/api/store/projects');
    const list = (await res.json()).projects || [];
    return JSON.stringify({
      noPdf: list.filter(p => !p.hasPdf).map(p => p.id),
      idNamed: list.filter(p => p.name === p.id).map(p => p.id),
    });
  })()`));
  assert('无无PDF重复记录', dup.noPdf.length === 0, JSON.stringify(dup.noPdf));
  assert('无标题为id的记录', dup.idNamed.length === 0, JSON.stringify(dup.idNamed));

  // 9. 精读页点击共享历史列表：留在精读页，不改翻译页选中态，高亮各自独立
  const independent = JSON.parse(await evaluate(`(async () => {
    const translateId = document.querySelector('#historyList .hitem.active')?.dataset.id || '';
    window.paperlens.setView('paper');
    await new Promise(r => setTimeout(r, 200));
    const paperActiveBefore = document.querySelector('#historyList .hitem.active')?.dataset.id || '';
    const items = [...document.querySelectorAll('#historyList .hitem')];
    if (items.length < 2) return JSON.stringify({ skip: true, viewAfter: document.body.dataset.view });
    const target = items.find(x => x.dataset.id !== paperActiveBefore);
    const tid = target?.dataset.id;
    target?.click();
    await new Promise(r => setTimeout(r, 2500));
    return JSON.stringify({
      translateId,
      tid,
      viewAfter: document.body.dataset.view,
      paperIdAfter: window.paperlens.getPaperId?.() || '',
      activeAfter: document.querySelector('#historyList .hitem.active')?.dataset.id || '',
    });
  })()`));
  assert('精读页点击不跳翻译页', independent.viewAfter === 'paper', JSON.stringify(independent));
  assert('精读页选中态独立更新', independent.skip || (independent.paperIdAfter === independent.tid && independent.activeAfter === independent.tid), JSON.stringify(independent));

  // 9b. 书架文件夹 CRUD、归类移动不改 updated_at、列表视图切换与软删除/恢复闭环
  const shelfFlow = JSON.parse(await evaluate(`(async () => {
    const post = (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const { refresh, libraryState } = await import('/library/store.js');
    const { movePapers, updateMeta } = await import('/library/store.js');
    const f = (await post('/api/library/folders/create', { name: '视觉回归专题' })).folder;
    await refresh({ force: true });
    window.paperlens.openShelfFolder(f.id);
    await new Promise(r => setTimeout(r, 200));
    const crumbInFolder = document.getElementById('shelf-breadcrumb')?.textContent || '';

    const papers = libraryState.papers.filter(p => !p.deletedAt);
    const targetId = papers[0].id;
    const beforeTs = libraryState.papers.find(p => p.id === targetId).updatedAt;
    await movePapers([targetId], f.id);
    await refresh({ force: true });
    const afterMove = libraryState.papers.find(p => p.id === targetId);
    await updateMeta({ id: targetId, favorite: true });
    const favState = libraryState.papers.find(p => p.id === targetId)?.favorite;

    window.paperlens.setView('shelf');
    window.paperlens.openShelfFolder(null);
    await new Promise(r => setTimeout(r, 250));
    const folderCardShown = Boolean(document.querySelector('[data-folder-open="' + f.id + '"]'));
    document.querySelector('[data-shelf-view="list"]')?.click();
    await new Promise(r => setTimeout(r, 150));
    const listRows = document.querySelectorAll('#shelf-papers-host .shelf-table .shelf-row:not(.shelf-row-head)').length;
    document.querySelector('[data-shelf-view="grid"]')?.click();

    // 回收站：移入后树不可见，恢复后回来
    const trashedOther = papers.find(p => p.id !== targetId).id;
    await post('/api/library/trash', { paperIds: [trashedOther] });
    await refresh({ force: true });
    const goneFromActive = !libraryState.papers.some(p => p.id === trashedOther);
    const trashView = await fetch('/api/library/trash').then(r => r.json());
    const inTrash = trashView.papers.some(p => p.id === trashedOther);
    await post('/api/library/restore', { paperIds: [trashedOther] });
    await refresh({ force: true });
    const backAfterRestore = libraryState.papers.some(p => p.id === trashedOther);

    // 清理：论文移回顶层、删除文件夹
    await movePapers([targetId], null);
    await post('/api/library/folders/delete', { id: f.id, mode: 'promote' });
    await refresh({ force: true });
    window.paperlens.setView('paper');

    return JSON.stringify({
      crumbInFolder, afterFolder: afterMove.folderId === f.id, tsUnchanged: afterMove.updatedAt === beforeTs,
      favState, folderCardShown, listRows, goneFromActive, inTrash, backAfterRestore,
    });
  })()`));
  assert('书架文件夹导航与归类移动不改时间', shelfFlow.crumbInFolder.includes('视觉回归专题') && shelfFlow.afterFolder && shelfFlow.tsUnchanged, JSON.stringify(shelfFlow));
  assert('收藏与文件列表切换生效', shelfFlow.favState && shelfFlow.folderCardShown && shelfFlow.listRows >= 1, JSON.stringify(shelfFlow));
  assert('回收站软删除与恢复闭环', shelfFlow.goneFromActive && shelfFlow.inTrash && shelfFlow.backAfterRestore, JSON.stringify(shelfFlow));

  // 9c. 设置弹窗包含「书架与启动」页签且可正常打开
  const shelfSettings = JSON.parse(await evaluate(`(async () => {
    const { openUnifiedSettings, closeUnifiedSettings } = await import('/appearance.js');
    openUnifiedSettings('shelf');
    await new Promise(r => setTimeout(r, 80));
    const tabBtn = document.querySelector('[data-settings-tab="shelf"]');
    const panel = document.querySelector('[data-settings-panel="shelf"]');
    const out = {
      tabText: tabBtn?.textContent || '',
      panelVisible: Boolean(panel && !panel.hidden && panel.querySelector('#pref-startup-view')),
      startupVal: panel?.querySelector('#pref-startup-view')?.value || '',
    };
    closeUnifiedSettings();
    return JSON.stringify(out);
  })()`));
  assert('书架与启动设置页签可用', shelfSettings.tabText.includes('书架') && shelfSettings.panelVisible, JSON.stringify(shelfSettings));

  // 10. 三视图切换选中态 + 右侧译文栏开关
  const navUi = JSON.parse(await evaluate(`(async () => {
    window.paperlens.setView('translate');
    await new Promise(r => setTimeout(r, 250));
    const active = document.querySelector('.app-switch button.active');
    const activeView = active?.dataset.view || '';
    const bg = active ? getComputedStyle(active).backgroundColor : '';
    const toggle = document.getElementById('btn-cards-toggle');
    const cards = document.getElementById('cards');
    // 先确保处于展开态，避免历史测试偏好干扰
    if (getComputedStyle(cards).display === 'none') toggle?.click();
    await new Promise(r => setTimeout(r, 250));
    const beforeHidden = getComputedStyle(cards).display === 'none';
    toggle?.click();
    await new Promise(r => setTimeout(r, 300));
    const afterHidden = getComputedStyle(cards).display === 'none';
    toggle?.click();
    await new Promise(r => setTimeout(r, 300));
    const restored = getComputedStyle(cards).display !== 'none';
    return JSON.stringify({ activeView, bg, hasToggle: !!toggle, beforeHidden, afterHidden, restored });
  })()`));
  assert('三视图选中态有高亮', navUi.activeView === 'translate' && navUi.bg !== 'rgba(0, 0, 0, 0)', JSON.stringify(navUi));
  assert('右侧译文栏可收起与展开', navUi.hasToggle && !navUi.beforeHidden && navUi.afterHidden && navUi.restored, JSON.stringify(navUi));

  // 11. 两页顶栏开关样式统一：同一视图内两个按钮的边框/背景一致，
  //     且两页视图切换容器边框一致
  const toggles = JSON.parse(await evaluate(`(async () => {
    const read = (id) => { const e = document.getElementById(id); if (!e) return null; const cs = getComputedStyle(e); return { id, bg: cs.backgroundColor, border: cs.borderColor, radius: cs.borderRadius }; };
    window.paperlens.setView('translate');
    await new Promise(r => setTimeout(r, 250));
    const t = [read('btnSidebar'), read('btn-cards-toggle')].filter(Boolean);
    const tSwitch = read2(document.querySelector('#view-translate .app-switch'));
    window.paperlens.setView('paper');
    await new Promise(r => setTimeout(r, 250));
    const p = [read('btn-sidebar-toggle'), read('btn-diagram-toggle')].filter(Boolean);
    const pSwitch = read2(document.querySelector('#view-paper .app-switch'));
    function read2(e) { const cs = getComputedStyle(e); return { border: cs.borderColor, bg: cs.backgroundColor, bw: cs.borderWidth }; }
    return JSON.stringify({ t, p, tSwitch, pSwitch });
  })()`));
  const pairEqual = (pair) => pair.length === 2 && pair[0].border === pair[1].border && pair[0].bg === pair[1].bg && pair[0].radius === pair[1].radius;
  assert('翻译页两个按钮样式一致', pairEqual(toggles.t), JSON.stringify(toggles.t));
  assert('精读页两个按钮样式一致', pairEqual(toggles.p), JSON.stringify(toggles.p));
  assert('两页视图切换边框一致', JSON.stringify(toggles.tSwitch) === JSON.stringify(toggles.pSwitch), JSON.stringify({ t: toggles.tSwitch, p: toggles.pSwitch }));

  // 11. Toast 统一契约、层级令牌与圆角单源
  const contract = JSON.parse(await evaluate(`(() => {
    const root = document.documentElement;
    const cs = (el) => getComputedStyle(el);
    const visual = (el) => {
      const s = cs(el);
      return { radius: s.borderRadius, bg: s.backgroundColor, color: s.color, border: s.borderColor,
        shadow: s.boxShadow, font: s.fontSize, minWidth: s.minWidth };
    };
    const anchor = (el) => {
      const s = cs(el);
      return { position: s.position, bottom: s.bottom, z: s.zIndex, pointerEvents: s.pointerEvents };
    };
    const paperToast = document.getElementById('toast');
    const kgToast = document.getElementById('kg-toast');
    const toastsBox = document.getElementById('toasts');
    const translateToast = document.createElement('div');
    translateToast.className = 'toast';
    toastsBox.appendChild(translateToast);
    const paperSpec = visual(paperToast);
    const translateSpec = visual(translateToast);
    const kgSpec = visual(kgToast);
    const anchorSpecs = [anchor(paperToast), anchor(kgToast), anchor(toastsBox)];

    translateToast.className = 'toast error';
    const errBefore = getComputedStyle(translateToast, '::before').content;
    const errColor = cs(translateToast).color;
    const errBg = cs(translateToast).backgroundColor;
    translateToast.className = 'toast err';
    const errAliasBefore = getComputedStyle(translateToast, '::before').content;
    translateToast.className = 'toast ok';
    const okBefore = getComputedStyle(translateToast, '::before').content;
    const okColor = cs(translateToast).color;
    translateToast.remove();

    const beforeRadius = cs(root).getPropertyValue('--radius').trim();
    root.style.setProperty('--app-radius', '20px');
    const afterRadius = cs(root).getPropertyValue('--radius').trim();
    root.style.removeProperty('--app-radius');

    const zTokens = ['--z-sticky', '--z-modal', '--z-toast'].map((n) => cs(root).getPropertyValue(n).trim());
    const topbarZ = cs(document.querySelector('.app-topbar')).zIndex;
    return JSON.stringify({ paperSpec, translateSpec, kgSpec, anchorSpecs,
      errBefore, errAliasBefore, okBefore, errColor, errBg, okColor,
      beforeRadius, afterRadius, zTokens, topbarZ });
  })()`));
  const sameVisual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  assert('三视图 Toast 视觉规格统一', sameVisual(contract.paperSpec, contract.translateSpec) && sameVisual(contract.paperSpec, contract.kgSpec), JSON.stringify(contract));
  assert('三处 Toast 定位与层级一致', contract.anchorSpecs.every((x) => x.position === 'fixed' && x.bottom === '24px' && x.z === contract.zTokens[2] && x.pointerEvents === 'none'), JSON.stringify(contract.anchorSpecs));
  assert('Toast 状态含图标与语义色', [contract.errBefore, contract.errAliasBefore, contract.okBefore].every((x) => x && x !== 'none') && contract.errColor !== contract.okColor && contract.errColor !== contract.paperSpec.color, JSON.stringify(contract));
  assert('层级令牌生效且递增', contract.zTokens.every(Boolean) && Number(contract.zTokens[0]) < Number(contract.zTokens[1]) && Number(contract.zTokens[1]) < Number(contract.zTokens[2]) && contract.topbarZ === contract.zTokens[0], JSON.stringify({ zTokens: contract.zTokens, topbarZ: contract.topbarZ }));
  assert('圆角单源令牌生效', contract.beforeRadius === '12px' && contract.afterRadius === '20px', JSON.stringify({ before: contract.beforeRadius, after: contract.afterRadius }));

  // 12. 顶栏品牌与三视图切换器一致性
  const topbar = JSON.parse(await evaluate(`(async () => {
    const cs = (el) => getComputedStyle(el);
    const accent = cs(document.documentElement).getPropertyValue('--accent').trim();
    const out = { accent, views: {} };
    for (const view of ['shelf', 'translate', 'paper', 'kg']) {
      window.paperlens.setView(view);
      await new Promise(r => requestAnimationFrame(r));
      const root = document.getElementById('view-' + view);
      const sw = root.querySelector('.app-switch');
      const r = sw.getBoundingClientRect();
      const btns = [...sw.querySelectorAll('button')].map((b) => {
        const br = b.getBoundingClientRect();
        return { active: b.classList.contains('active'), color: cs(b).color,
          w: Math.round(br.width), h: Math.round(br.height) };
      });
      const svg = root.querySelector('.app-topbar-brand > svg');
      const strong = root.querySelector('.app-topbar-title strong');
      const small = root.querySelector('.app-topbar-title small');
      out.views[view] = {
        sw: { w: Math.round(r.width), h: Math.round(r.height) },
        btns,
        strongColor: strong ? cs(strong).color : null,
        smallColor: small ? cs(small).color : null,
        svg: svg ? { w: svg.getAttribute('width'), h: svg.getAttribute('height'),
          viewBox: svg.getAttribute('viewBox'), box: [Math.round(svg.getBoundingClientRect().width), Math.round(svg.getBoundingClientRect().height)] } : null,
      };
    }
    return JSON.stringify(out);
  })()`));
  const v = topbar.views;
  assert('翻译与精读品牌文字颜色一致', v.translate.strongColor && v.translate.strongColor === v.paper.strongColor && v.translate.smallColor === v.paper.smallColor, JSON.stringify({ t: v.translate, p: v.paper }));
  assert('翻译与精读品牌图标为同规格 SVG', v.translate.svg && v.paper.svg && v.translate.svg.viewBox === v.paper.svg.viewBox && v.translate.svg.w === v.paper.svg.w && v.translate.svg.h === v.paper.svg.h && v.translate.svg.box[0] === v.translate.svg.box[1] && v.paper.svg.box[0] === v.paper.svg.box[1], JSON.stringify({ t: v.translate.svg, p: v.paper.svg }));
  const swSizes = ['shelf', 'translate', 'paper', 'kg'].map((k) => `${v[k].sw.w}x${v[k].sw.h}`);
  const btnSizes = ['shelf', 'translate', 'paper', 'kg'].map((k) => v[k].btns.map((b) => `${b.w}x${b.h}`).join(','));
  assert('四视图 app-switch 尺寸一致', new Set(swSizes).size === 1 && new Set(btnSizes).size === 1, JSON.stringify({ swSizes, btnSizes }));
  const activeColors = ['shelf', 'translate', 'paper', 'kg'].map((k) => v[k].btns.find((b) => b.active)?.color);
  const inactiveColors = ['shelf', 'translate', 'paper', 'kg'].map((k) => v[k].btns.find((b) => !b.active)?.color);
  assert('四视图选中按钮文字变色', activeColors.every(Boolean) && new Set(activeColors).size === 1 && activeColors[0] !== inactiveColors[0], JSON.stringify({ activeColors, inactiveColors }));

  // 13. 精读 / 追问公式容错与联网引用角标
  const math = JSON.parse(await evaluate(`(async () => {
    const { renderMathIn } = await import('/math.js');
    const { renderBlocks, markAskCitations } = await import('/text.js');
    const reading = [
      '## 可通行性初评',
      '- 测试集由均匀网格点 G 生成；对每个测试位置用 KNN/逆距离加权插值局部曲率和梯度，组成 $X_=',
      '(x_y,\\\\kappa_g, g_s)$ 再送入 SGP 预测高程均值和方差；预测涉及 $K_{MM}$、K_{MM}$ 和 $z_M$ 等核矩阵/诱导点目标值。',
      '- 对每个测试点，用 SGP 输出的曲率 $\\\\kappa_s$、局部高度梯度 $g_s$ 和坡度 $\\\\nabla f_s$ 加权组合成初步可通行性分数，权重满足',
      '$$w_\\\\kappa + w_g + w_{grad} = 1$$',
    ];
    const ask = [
      '预测分布给出「均值 $\\\\mu$ 和方差 $\\\\sigma_a^2$」；若 $x < y$ 且 $A \\\\& B$，可直接比较 [网络][5+L32-L38]。',
      '3. 预测：$E[y_J=K(X,X_\\\\text{ind})]\\\\alpha, \\\\operatorname{Var}[y_J=$',
      'α, Ω 可离线保存 [网络][4+L2-L8]。',
      '1. 选诱导点：从训练数据中选 M 个代表点，或作为变分参数优化 [网络][3+L16-L19]。',
    ];
    const div = document.createElement('div');
    div.innerHTML = markAskCitations(renderBlocks([...reading, ...ask]));
    document.body.appendChild(div);
    await renderMathIn(div);
    const out = {
      katex: div.querySelectorAll('.katex').length,
      errors: div.querySelectorAll('.katex-error').length,
      rawDollars: div.textContent.split('$').length - 1,
      badges: [...div.querySelectorAll('.ask-cite.web')].map((b) => b.title),
      residualRefs: (div.textContent.match(/\\[\\d\\+L/g) || []).length,
      hasDoubleEscapedLt: div.innerHTML.includes('&amp;lt;'),
    };
    div.remove();
    return JSON.stringify(out);
  })()`));
  assert('精读与追问断行/漏写公式均渲染', math.katex >= 12 && math.rawDollars === 0 && math.errors === 0, JSON.stringify(math));
  assert('公式内比较符不被转义破坏', !math.hasDoubleEscapedLt, JSON.stringify(math));
  assert('联网检索行号角标已归并且保留出处', math.badges.length === 3 && math.residualRefs === 0 && math.badges.some((t) => t.includes('#3') && t.includes('16–19')), JSON.stringify(math));

  // 13b. `$ ... $` 首尾带空格的行内公式（模型常见写法），且货币不误判
  const spaced = JSON.parse(await evaluate(`(async () => {
    const { renderMathIn } = await import('/math.js');
    const { renderBlocks } = await import('/text.js');
    const lines = [
      '1. 构造不确定性感知 VO。设估计相对位置、速度分别为 $ \\\\hat{\\\\mathbf p}_{\\\\mathrm{rel}},\\\\hat{\\\\mathbf v}_{\\\\mathrm{rel}} $，真实值满足',
      '$$ \\\\mathbf p_{\\\\mathrm{rel}} \\\\in \\\\hat{\\\\mathbf p}_{\\\\mathrm{rel}} \\\\oplus K_p, \\\\quad \\\\mathbf v_{\\\\mathrm{rel}} \\\\in \\\\hat{\\\\mathbf v}_{\\\\mathrm{rel}} \\\\oplus K_v, $$',
      '1. 按 TCPA 符号划分未来时域的最小距离。对 t ≥ 0：若 $ \\\\mathrm{TCPA}>0 $，最小值在 t = TCPA 取得，值为 DCPA；若 $ \\\\mathrm{TCPA}\\\\le0 $，全局最小点在过去，d$ 在 t ≥ 0 上单调递增，最小值在 t = 0 取得，值为 $ \\\\|\\\\mathbf p_{\\\\mathrm{rel}}\\\\| $。',
      '对初始分离的代理 $ \\\\|\\\\mathbf p_{\\\\mathrm{rel}}\\\\|>R $，第二项不可能成立，于是',
      '这直接说明：DCPA 条件必须与 $ \\\\mathrm{TCPA}>0 $ 联合使用。费用为 $ 5 and $ 10。',
    ];
    const div = document.createElement('div');
    div.innerHTML = renderBlocks(lines.join('\\n'));
    document.body.appendChild(div);
    await renderMathIn(div);
    const out = {
      katex: div.querySelectorAll('.katex').length,
      errors: div.querySelectorAll('.katex-error').length,
      rawDollars: div.textContent.split('$').length - 1,
      money: div.textContent.includes('$ 5 and $ 10'),
    };
    div.remove();
    return JSON.stringify(out);
  })()`));
  assert('带空格行内公式渲染且货币不误判', spaced.katex === 8 && spaced.errors === 0 && spaced.rawDollars === 2 && spaced.money, JSON.stringify(spaced));

  // 14. 追问区发送按钮居中与头部内边距
  const askDock = JSON.parse(await evaluate(`(() => {
    const form = document.querySelector('.ask-form');
    const ta = form.querySelector('textarea');
    const btn = form.querySelector('button');
    const tr = ta.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    return JSON.stringify({
      align: getComputedStyle(form).alignItems,
      centerDelta: Math.abs((tr.top + tr.bottom) / 2 - (br.top + br.bottom) / 2),
      headPaddingTop: getComputedStyle(document.querySelector('.ask-head')).paddingTop,
    });
  })()`));
  assert('追问发送按钮与输入框垂直居中', askDock.align === 'center' && askDock.centerDelta < 1, JSON.stringify(askDock));
  assert('追问头部 padding-top 为 0', askDock.headPaddingTop === '0px', JSON.stringify(askDock));

  // 15. 液态玻璃滚动收缩栏不得来回翻转（避免整页上下抖动）
  const liquidBar = JSON.parse(await evaluate(`(async () => {
    const root = document.documentElement;
    const beforeSkin = root.dataset.skin || 'default';
    const beforeBar = root.dataset.bar || null;
    root.dataset.skin = 'liquid';
    const box = document.createElement('div');
    box.style.cssText = 'height:40px;overflow:auto;position:fixed;left:-9999px;top:0;width:100px';
    box.innerHTML = '<div style="height:400px"></div>';
    document.body.appendChild(box);
    const changes = [];
    const mo = new MutationObserver(() => changes.push(root.dataset.bar || null));
    mo.observe(root, { attributes: true, attributeFilter: ['data-bar'] });
    box.scrollTop = 60;
    await new Promise(r => setTimeout(r, 320));
    const after = root.dataset.bar || null;
    mo.disconnect();
    box.remove();
    root.dataset.skin = beforeSkin;
    if (beforeBar) root.dataset.bar = beforeBar; else root.removeAttribute('data-bar');
    return JSON.stringify({ after, changes });
  })()`));
  assert('液态玻璃收缩栏无来回翻转', liquidBar.after === 'compact' && liquidBar.changes.length <= 1, JSON.stringify(liquidBar));

  // 16. 提示词自定义与恢复默认（配置已隔离在临时目录）
  const prompts = JSON.parse(await evaluate(`(async () => {
    const { openUnifiedSettings } = await import('/appearance.js');
    openUnifiedSettings('ai');
    const dialog = document.getElementById('unified-settings');
    const fields = [...document.querySelectorAll('#prompt-fields [data-prompt-key]')];
    const before = Object.fromEntries(fields.map(el => [el.dataset.promptKey, el.value]));
    const scopeEl = fields.find(el => el.dataset.promptKey === 'paper_scope');
    const modeEl = fields.find(el => el.dataset.promptKey === 'overflow_mode');
    const beforeScope = scopeEl.value;
    const beforeMode = modeEl.value;
    fields.find(el => el.dataset.promptKey === 'reading_system').value = '自定义测试提示词';
    scopeEl.value = 'all';
    modeEl.value = 'sample';
    document.getElementById('btn-save-config').click();
    await new Promise(r => setTimeout(r, 400));
    const cfg1 = await fetch('/api/config').then(r => r.json());
    document.getElementById('btn-reset-prompts').click();
    await new Promise(r => setTimeout(r, 400));
    const cfg2 = await fetch('/api/config').then(r => r.json());
    const after = Object.fromEntries([...document.querySelectorAll('#prompt-fields [data-prompt-key]')]
      .map(el => [el.dataset.promptKey, el.value]));
    dialog.close();
    return JSON.stringify({
      fieldCount: fields.length,
      saved: cfg1.config.prompts.reading_system,
      customCount: Object.keys(cfg1.config.prompts_custom || {}).length,
      savedScope: cfg1.config.prompts.paper_scope,
      savedMode: cfg1.config.prompts.overflow_mode,
      savedLimit: cfg1.config.prompts.trim_limit,
      reset: cfg2.config.prompts.reading_system,
      resetCustomCount: Object.keys(cfg2.config.prompts_custom || {}).length,
      resetScope: cfg2.config.prompts.paper_scope,
      resetMode: cfg2.config.prompts.overflow_mode,
      synced: after.reading_system === before.reading_system,
      selectSynced: after.paper_scope === beforeScope && after.overflow_mode === beforeMode,
    });
  })()`));
  assert('提示词自定义与恢复默认可用', prompts.fieldCount === 16 && prompts.saved === '自定义测试提示词'
    && prompts.customCount === 3 && prompts.savedScope === 'all' && prompts.savedMode === 'sample'
    && prompts.savedLimit === 160000 && prompts.reset.startsWith('你是一位顶级论文精读导师')
    && prompts.resetCustomCount === 0 && prompts.resetScope === 'through_conclusion'
    && prompts.resetMode === 'continuous' && prompts.synced && prompts.selectSynced, JSON.stringify(prompts));

  // 17. 阶段 2/3 收尾与扩展：对话框焦点圈闭/归还、pickFolder 内联新建与祖先禁用、手动插位、树键盘、整理工具入口、窄屏与双主题
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Page.bringToFront');
  const dlgA11y = JSON.parse(await evaluate(`(async () => {
    const { confirmAction, pickFolder } = await import('/library/dialogs.js');
    const post = (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    window.paperlens.setView('shelf');
    window.paperlens.openShelfFolder(null);
    await new Promise(r => setTimeout(r, 250));

    const trigger = document.getElementById('shelf-btn-tools');
    trigger.focus();
    window.__vcConfirmPromise = confirmAction({ title: '焦点归还测试', message: '正文', confirmText: '继续', cancelText: '取消', danger: true });
    await new Promise(r => setTimeout(r, 60));
    const dlg = document.querySelector('dialog.lib-dialog[open]');
    if (!dlg) return JSON.stringify({ err: 'confirmAction 未打开' });
    const focusables = [...dlg.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(el => el.getClientRects().length > 0);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const activeInDialog = dlg.contains(document.activeElement);
    // Tab 在最后一个元素上循环到第一个
    last.focus();
    last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const tabWrapsFirst = document.activeElement === first;
    // Shift+Tab 在第一个元素上循环到最后一个
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    const shiftTabWrapsLast = document.activeElement === last;
    const ariaModal = dlg.getAttribute('aria-modal');
    dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
    await new Promise(r => setTimeout(r, 50));
    const closedAndRemoved = !document.querySelector('dialog.lib-dialog[open]');
    const focusReturned = document.activeElement === trigger;

    // pickFolder：祖先禁用 + 内联新建
    const storeMod = await import('/library/store.js');
    const pDir = (await post('/api/library/folders/create', { name: 'vc父目录' })).folder;
    const pKid = (await post('/api/library/folders/create', { name: 'vc子目录', parentId: pDir.id })).folder;
    await storeMod.refresh({ force: true });
    const pickP = pickFolder({ title: '移动文件夹', disabledCheck: (fid) => fid !== pDir.id });
    await new Promise(r => setTimeout(r, 80));
    const pdlg = document.querySelector('.lib-picker-dialog[open]');
    const searchFocused = document.activeElement?.id === 'lib-picker-search';
    const parentRadio = pdlg?.querySelector('input[data-pick-value="' + pDir.id + '"]');
    const parentDisabled = Boolean(parentRadio?.disabled);
    pdlg?.querySelector('#lib-picker-new-btn')?.click();
    await new Promise(r => setTimeout(r, 20));
    const input = pdlg?.querySelector('#lib-picker-new-input');
    const formShown = Boolean(input && !pdlg.querySelector('#lib-picker-new-form').hidden);
    input.value = 'vc内联新建目录';
    pdlg?.querySelector('#lib-picker-new-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 200));
    const radiosAfter = [...(pdlg?.querySelectorAll('input[name="lib-pick-target"]') || [])];
    const newChecked = radiosAfter.find(r => r.checked && pdlg.querySelector('label') && r.closest('label')?.textContent.includes('vc内联新建目录'));
    pdlg?.close();
    await pickP;

    window.__vcDirs = { pDir, pKid };
    return JSON.stringify({ activeInDialog, tabWrapsFirst, shiftTabWrapsLast, ariaModal, closedAndRemoved, focusReturned, searchFocused, parentDisabled, formShown, inlineCreatedAndSelected: Boolean(newChecked) });
  })()`));
  assert('对话框焦点圈闭与关闭焦点归还',
    dlgA11y.activeInDialog && dlgA11y.tabWrapsFirst && dlgA11y.shiftTabWrapsLast && dlgA11y.ariaModal === 'true' && dlgA11y.closedAndRemoved && dlgA11y.focusReturned,
    JSON.stringify(dlgA11y));
  assert('位置选择器祖先禁用、搜索自动聚焦与内联新建选中',
    dlgA11y.searchFocused && dlgA11y.parentDisabled && dlgA11y.formShown && dlgA11y.inlineCreatedAndSelected,
    JSON.stringify(dlgA11y));

  // 18. 手动拖拽插位排序：真实 DragEvent dragstart/dragover/drop 改顺序并持久化
  const manualInsert = JSON.parse(await evaluate(`(async () => {
    const post = (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
    const store = await import('/library/store.js');
    const folder = (await post('/api/library/folders/create', { name: 'vc插位排序箱' })).folder;
    const basePdf = await fetch('/sample/example.pdf').then(r => r.arrayBuffer());
    const itemIds = [];
    for (let i = 0; i < 3; i += 1) {
      const bytes = new Uint8Array(basePdf.byteLength + 24);
      bytes.set(new Uint8Array(basePdf), 0);
      const suffix = new TextEncoder().encode('\\n% vc-drag-seed-' + i + '-' + Date.now() + '\\n');
      bytes.set(suffix.subarray(0, Math.min(suffix.length, 24)), basePdf.byteLength);
      const imp = await fetch('/api/library/import-pdf?name=vc-drag-' + i + '.pdf&folderId=' + encodeURIComponent(folder.id), {
        method: 'POST', headers: { 'content-type': 'application/pdf' }, body: bytes,
      }).then(r => r.json());
      itemIds.push(imp.paperId);
      window.__vcImpDebug = (window.__vcImpDebug || []).concat([imp]);
    }
    await store.refresh({ force: true });
    const items = itemIds.map(id => store.libraryState.papers.find(p => p.id === id)).filter(Boolean);

    const sortSel = document.getElementById('shelf-sort');
    sortSel.value = 'manual';
    sortSel.dispatchEvent(new Event('change', { bubbles: true }));
    const scopeSel = document.getElementById('shelf-scope');
    scopeSel.value = 'folder';
    scopeSel.dispatchEvent(new Event('change', { bubbles: true }));
    const searchEl = document.getElementById('shelf-search');
    searchEl.value = '';
    searchEl.dispatchEvent(new Event('input', { bubbles: true }));
    const filterSel = document.getElementById('shelf-filter');
    filterSel.value = '';
    filterSel.dispatchEvent(new Event('change', { bubbles: true }));
    window.paperlens.openShelfFolder(folder.id);
    document.querySelector('[data-shelf-view="grid"]')?.click();
    await new Promise(r => setTimeout(r, 250));

    const cards = [...document.querySelectorAll('#shelf-papers-host [data-card-paper]')];
    if (cards.length < 3) {
      const inBox = store.libraryState.papers.filter(p => p.folderId === folder.id).map(p => p.id);
      return JSON.stringify({ err: '卡片数不足', n: cards.length, inBox, items: itemIds, imps: (window.__vcImpDebug || []).map(x => ({ ok: x.ok, pid: x.paperId, err: x.error, status: x.status })), currentCrumb: document.getElementById('shelf-breadcrumb')?.textContent });
    }
    const orderedIds = () => store.libraryState.papers.filter(p => p.folderId === folder.id).sort((a, b) => a.sortOrder - b.sortOrder).map(p => p.id);
    const beforeOrder = orderedIds();
    const draggedId = beforeOrder[2];
    const targetId = beforeOrder[0];
    const src = document.querySelector('#shelf-papers-host [data-card-paper="' + draggedId + '"]');
    const dst = document.querySelector('#shelf-papers-host [data-card-paper="' + targetId + '"]');
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const r = dst.getBoundingClientRect();
    const x = r.left + r.width * 0.2;
    const y = r.top + r.height * 0.3;
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
    const indicatorShown = dst.classList.contains('lib-insert-before') || dst.classList.contains('lib-insert-after');
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise(r2 => setTimeout(r2, 350));
    await store.refresh({ force: true });
    const afterOrder = orderedIds();
    const serverItems = await fetch('/api/library/items?folderId=' + encodeURIComponent(folder.id) + '&sort=manual&limit=50').then(r2 => r2.json());
    return JSON.stringify({
      indicatorShown,
      beforeOrder,
      afterOrder,
      movedToFront: afterOrder[0] === draggedId,
      serverFirstMatches: serverItems.papers?.find(p => p.sortOrder === Math.min(...afterOrder.map(() => 0))) ? true : (serverItems.papers?.slice().sort((a,b)=>a.sortOrder-b.sortOrder)[0]?.id === draggedId),
    });
  })()`));
  assert('手动拖拽插位显示指示条并持久化新顺序',
    manualInsert.indicatorShown && manualInsert.movedToFront && manualInsert.serverFirstMatches && manualInsert.afterOrder[0] === manualInsert.beforeOrder[2],
    JSON.stringify(manualInsert));

  // 19. 树键盘：ArrowUp/Down、ArrowRight/Left 展开收起、roving tabindex、标签分组
  const treeKb = JSON.parse(await evaluate(`(async () => {
    const { pDir } = window.__vcDirs || {};
    await fetch('/api/library/tags/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'vc标签分组验证' }) });
    const store = await import('/library/store.js');
    await store.refresh({ force: true });
    window.paperlens.setView('translate');
    window.paperlens.applySidebar?.(true);
    window.paperlens.setSideTab?.('library');
    await new Promise(r => setTimeout(r, 250));

    const openDlgsBefore = [...document.querySelectorAll('dialog[open]')];
    for (const d of openDlgsBefore) d.close();
    window.paperlens.setView('translate');
    window.paperlens.applySidebar?.(true);
    window.paperlens.setSideTab?.('library');
    await new Promise(r => setTimeout(r, 200));

    const box = document.getElementById('historyList');
    const folderRow = box.querySelector('[data-tree-key="folder:' + pDir.id + '"]');
    if (!folderRow) return JSON.stringify({ err: '找不到测试文件夹树节点' });
    const recentNode = box.querySelector('[data-tree-key="recent"]');
    recentNode?.focus({ preventScroll: true });
    folderRow.focus({ preventScroll: true });
    const sameNodeImmediate = document.activeElement === folderRow;
    const keyMatches = box.querySelectorAll('[data-tree-key="folder:' + pDir.id + '"]').length;
    const focusedRow = box.querySelector('[data-tree-key="folder:' + pDir.id + '"]');
    const activeKeyImmediate = document.activeElement?.dataset?.treeKey || '';
    const rowTabImmediate = focusedRow?.tabIndex;
    const rectsImmediate = folderRow.getClientRects().length;
    const tabIndexSync = focusedRow?.tabIndex === 0 && document.activeElement === focusedRow && [...box.querySelectorAll('[data-tree-key]')].every(el => (el === focusedRow ? el.tabIndex === 0 : el.tabIndex === -1));

    folderRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 80));
    const expandedAfterRight = folderRow.getAttribute('aria-expanded') === 'true' || box.querySelector('[data-tree-key="folder:' + pDir.id + '"]')?.getAttribute('aria-expanded') === 'true';
    // ArrowDown 移到下一个可见节点
    const cur = box.querySelector('[data-tree-key="folder:' + pDir.id + '"]');
    cur.focus();
    cur.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 40));
    const movedFocusKey = document.activeElement?.dataset?.treeKey || '';
    const nextKey = box.querySelector('[data-tree-key="' + CSS.escape(movedFocusKey || '__none__') + '"]')?.dataset.treeKey;
    // ArrowLeft 收起（若焦点在子级则回父级）
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 60));

    return JSON.stringify({
      tabIndexSync,
      expandedAfterRight,
      movedToOtherNode: Boolean(movedFocusKey && movedFocusKey !== 'folder:' + pDir.id),
      tagSectionShown: Boolean(box.querySelector('[data-node-tags] [data-tag-node]')),
      tagHeaderText: box.querySelector('.lib-tree-tags-head')?.textContent || '',
    });
  })()`));
  assert('论文库树 roving tabindex、方向键导航与标签分组',
    treeKb.tabIndexSync && treeKb.expandedAfterRight && treeKb.movedToOtherNode && treeKb.tagSectionShown && treeKb.tagHeaderText.includes('vc标签') === false && treeKb.tagHeaderText.includes('专题 / 标签'),
    JSON.stringify(treeKb));

  // 20. 整理工具四个弹窗 + 专题知识子图弹窗可打开并关闭
  const toolsDialogs = JSON.parse(await evaluate(`(async () => {
    window.paperlens.setView('shelf');
    await new Promise(r => setTimeout(r, 150));
    const results = {};
    for (const tool of ['tags', 'duplicates', 'backup']) {
      document.getElementById('shelf-tools-menu').hidden = false;
      document.querySelector('[data-shelf-tool="' + tool + '"]').click();
      for (let i = 0; i < 30 && !document.querySelector('dialog[open]'); i++) await new Promise(r => setTimeout(r, 100));
      await new Promise(r => setTimeout(r, 150));
      const openDlg = [...document.querySelectorAll('dialog[open]')].pop();
      results[tool] = Boolean(openDlg && openDlg.classList.contains('lib-dialog'));
      openDlg?.close();
      await new Promise(r => setTimeout(r, 60));
    }
    // 结构导出（拦截下载为直接读取 blob 或跳过点击下载，验证入口存在与导出函数可执行）
    const { exportStructureFlow } = await import('/library/research-tools.js');
    results.structureModuleLoaded = typeof exportStructureFlow === 'function';

    // KG 专题子图弹窗
    window.paperlens.setView('kg');
    await new Promise(r => setTimeout(r, 200));
    document.getElementById('kg-btn-scope')?.click();
    await new Promise(r => setTimeout(r, 100));
    const scopeDlg = document.getElementById('kg-scope-dialog');
    results.kgScopeDialogOpen = Boolean(scopeDlg?.open);
    scopeDlg?.close();
    return JSON.stringify(results);
  })()`));
  assert('整理工具（标签/查重合并/备份恢复）与专题子图弹窗可打开',
    toolsDialogs.tags && toolsDialogs.duplicates && toolsDialogs.backup && toolsDialogs.structureModuleLoaded && toolsDialogs.kgScopeDialogOpen,
    JSON.stringify(toolsDialogs));

  // 21. 窄屏（960px / 760px）书架网格与文件列表双模式均无页面横向溢出 + 浅/深主题切换样式正常
  const narrowChecks = [];
  const narrowDetail = [];
  for (const mode of ['grid', 'list']) {
    for (const width of [960, 760]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
      await evaluate(`(async () => {
        window.paperlens.setView('shelf');
        window.paperlens.openShelfFolder(null);
        document.querySelector('[data-shelf-view="${mode}"]')?.click();
      })()`);
      await sleep(220);
      const info = JSON.parse(await evaluate(`JSON.stringify({
        width: innerWidth,
        mode: '${mode}',
        scrollWidth: document.documentElement.scrollWidth,
        toolbarVisible: Boolean(document.querySelector('.shelf-toolbar')?.getClientRects().length),
      })`));
      narrowChecks.push(info.scrollWidth <= info.width + 1 && info.toolbarVisible);
      if (!narrowChecks[narrowChecks.length - 1]) {
        narrowDetail.push(JSON.stringify(await evaluate(`(() => {
          const bad = [...document.querySelectorAll('body *')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > innerWidth + 1)
            .slice(0, 6).map(el => ({ tag: el.tagName, cls: String(el.className).slice(0,40), id: el.id, right: Math.round(el.getBoundingClientRect().right), w: Math.round(el.getBoundingClientRect().width) }));
          return { info: ${JSON.stringify(info)}, bad };
        })()`)));
      }
    }
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  assert('窄屏 960px / 760px 网格与列表均无横向溢出', narrowChecks.every(Boolean), narrowDetail.join(' | ') || JSON.stringify(narrowChecks));

  const themeSwitch = JSON.parse(await evaluate(`(async () => {
    const root = document.documentElement;
    const before = root.dataset.theme || '';
    const target = before === 'dark' ? 'light' : 'dark';
    const btn = document.querySelector('#view-shelf [data-topbar-theme], #view-kg [data-topbar-theme], [data-topbar-theme]');
    if (btn) btn.click();
    else root.dataset.theme = target;
    await new Promise(r => setTimeout(r, 80));
    const mid = root.dataset.theme;
    const bgMid = getComputedStyle(document.querySelector('.shelf-main, #view-shelf, body')).backgroundColor;
    // 再切一次确保可往返
    if (btn) btn.click();
    else root.dataset.theme = before;
    await new Promise(r => setTimeout(r, 80));
    return JSON.stringify({ before, mid, changed: mid !== before && mid === target, bgMid, restored: root.dataset.theme === before });
  })()`));
  assert('书架浅/深主题切换生效且可恢复', themeSwitch.changed && Boolean(themeSwitch.bgMid) && themeSwitch.restored, JSON.stringify(themeSwitch));

  // 22. 编辑分段工具条：全部清除（持久化空组）/ 撤销恢复 / 重新规则分段（清掉手动覆盖并关 AI 分段）
  const segEditTools = JSON.parse(await evaluate(`(async () => {
    window.paperlens.setView('translate');
    await new Promise(r => setTimeout(r, 350));
    const at = document.getElementById('autoTranslate');
    if (at) at.checked = false;
    const bar = document.getElementById('editSegBar');
    const cardN = () => document.querySelectorAll('#cards .card').length;
    const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));
    const confirmDlg = async () => {
      for (let i = 0; i < 40 && !document.querySelector('dialog[open] [data-act="ok"]'); i += 1) await sleepMs(60);
      const okBtn = document.querySelector('dialog[open] [data-act="ok"]');
      if (okBtn) okBtn.click();
      await sleepMs(350);
    };
    const hiddenBeforeEnter = Boolean(bar?.hidden);
    document.getElementById('btnDemo')?.click();
    for (let i = 0; i < 150; i += 1) {
      const busy = document.getElementById('busy');
      if (cardN() > 0 && (!busy || busy.hidden)) break;
      await sleepMs(100);
    }
    await sleepMs(400);
    const initialCards = cardN();
    document.getElementById('btnEdit')?.click();
    await sleepMs(200);
    const shownInEdit = bar && !bar.hidden && Boolean(document.getElementById('btnRuleSegAll')?.getClientRects().length)
      && Boolean(document.getElementById('btnClearAllSeg')?.getClientRects().length);

    // 全部清除 -> 卡片为 0 且 overrides 已写服务端
    document.getElementById('btnClearAllSeg')?.click();
    await confirmDlg();
    const afterClear = cardN();
    const pid = window.paperlens.getPaperId?.() || '';
    const fetchOvr = async () => {
      if (!pid) return null;
      const j = await fetch('/api/store/project/' + encodeURIComponent(pid)).then(r => r.json());
      return j?.project?.overrides || {};
    };
    const ovrAfterClear = await fetchOvr();

    // 重新规则分段 -> 恢复规则段落且 overrides 清空、AI 开关关闭
    document.getElementById('btnRuleSegAll')?.click();
    await confirmDlg();
    for (let i = 0; i < 60 && document.getElementById('btnRuleSegAll')?.disabled; i += 1) await sleepMs(100);
    await sleepMs(300);
    const afterRule = cardN();
    const aiCheckedAfterRule = document.getElementById('aiSegment')?.checked;
    const ovrAfterRule = await fetchOvr();

    // 再清除一次并用「撤销」恢复
    document.getElementById('btnClearAllSeg')?.click();
    await confirmDlg();
    const clearedAgain = cardN();
    document.getElementById('btnUndo')?.click();
    await sleepMs(300);
    const afterUndo = cardN();

    document.getElementById('btnEdit')?.click();
    await sleepMs(150);
    const hiddenAfterExit = Boolean(bar?.hidden);
    window.paperlens.setView('shelf');
    return JSON.stringify({
      initialCards, hiddenBeforeEnter, shownInEdit, afterClear, ovrClearCount: ovrAfterClear ? Object.keys(ovrAfterClear).length : -1,
      afterRule, aiCheckedAfterRule, ovrRuleCount: ovrAfterRule ? Object.keys(ovrAfterRule).length : -1,
      clearedAgain, afterUndo, hiddenAfterExit,
    });
  })()`));
  assert('编辑分段含全部清除/重新规则分段工具条且随模式显隐',
    segEditTools.hiddenBeforeEnter && segEditTools.shownInEdit && segEditTools.hiddenAfterExit,
    JSON.stringify(segEditTools));
  assert('全部清除清空所有分段并保存空分组覆盖',
    segEditTools.initialCards > 0 && segEditTools.afterClear === 0 && segEditTools.ovrClearCount > 0,
    JSON.stringify(segEditTools));
  assert('重新规则分段恢复规则段落并清空手动覆盖、关闭 AI 分段',
    segEditTools.afterRule === segEditTools.initialCards && segEditTools.afterRule > 0 && segEditTools.aiCheckedAfterRule === false && segEditTools.ovrRuleCount === 0,
    JSON.stringify(segEditTools));
  assert('全部清除后可通过撤销恢复分段', segEditTools.clearedAgain === 0 && segEditTools.afterUndo === segEditTools.initialCards, JSON.stringify(segEditTools));

  assert('无脚本异常', exceptions.length === 0, exceptions.join('; '));
} catch (err) {
  failures.push('运行异常');
  console.error(`✗ 运行异常 — ${err.message}`);
} finally {
  if (ws) ws.close();
  chrome.kill();
  server.kill();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch { /* Chrome 占用时忽略 */ }
}

if (failures.length) {
  console.error(`视觉回归失败：${failures.length} 项`);
  process.exit(1);
}
console.log('视觉回归全部通过');
