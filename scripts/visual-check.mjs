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
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--force-device-scale-factor=1', '--window-size=1440,900',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, 'about:blank',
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

  // 1. 布局 token 单向数据流：收缩后三处高度一致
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
  assert('精读页选中态独立更新', independent.paperIdAfter === independent.tid && independent.activeAfter === independent.tid, JSON.stringify(independent));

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
