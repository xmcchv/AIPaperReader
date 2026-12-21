/**
 * 全局外观 + 统一设置页。
 *
 * 三个视图的右上角齿轮都打开同一个 #unified-settings 弹窗：
 *   1. 翻译设置（原翻译页设置表单）
 *   2. 精读 AI 配置（原精读模型配置 + 折叠的知识图谱模型配置）
 *   3. 主题（默认、Windows 毛玻璃、iOS 液态玻璃及外观微调）
 *
 * 主题的「默认配置」不写入任何 --accent/--bg 覆盖，完全沿用 theme.css；
 * 毛玻璃 / 液态玻璃通过 html[data-skin] 叠加，不改变 data-theme。
 */

const THEME_KEY = 'paperlens.theme';
const LEGACY_KG_THEME_KEY = 'kg-theme';
const PREFS_KEY = 'paperlens.appearance.v1';
const UNIFIED_ID = 'unified-settings';
const TABS = ['translate', 'ai', 'theme'];

const SKINS = ['default', 'glass', 'liquid'];
const SKIN_LABELS = {
  default: '默认（当前配置）',
  glass: 'Windows 毛玻璃',
  liquid: 'iOS 液态玻璃',
};

const DEFAULT_COLORS = {
  dark: { accent: '#8b85ff', bg: '#141518' },
  light: { accent: '#4f46e5', bg: '#f4f2ed' },
};

const DEFAULTS = {
  mode: 'dark',
  skin: 'default',
  font: 14,
  radius: 12,
  blur: 18,
  colors: {
    dark: { accent: '', bg: '' },
    light: { accent: '', bg: '' },
  },
};

const prepareHandlers = new Map();
const closeHandlers = new Map();

function addHandler(map, tab, fn) {
  if (!map.has(tab)) map.set(tab, new Set());
  map.get(tab).add(fn);
}
const listeners = new Set();
let initialized = false;
let unifiedDialog = null;

function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式下忽略 */
  }
}

function legacyMode() {
  const saved = safeGet(THEME_KEY) || safeGet(LEGACY_KG_THEME_KEY);
  return saved === 'light' ? 'light' : 'dark';
}

function isHex(value) {
  return /^#[0-9a-f]{6}$/i.test(String(value || ''));
}

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const colors = {};
  for (const mode of ['dark', 'light']) {
    const saved = source.colors?.[mode] || {};
    colors[mode] = {
      accent: isHex(saved.accent) ? saved.accent : '',
      bg: isHex(saved.bg) ? saved.bg : '',
    };
  }
  return {
    mode: source.mode === 'light' || source.mode === 'dark' ? source.mode : legacyMode(),
    skin: SKINS.includes(source.skin) ? source.skin : DEFAULTS.skin,
    font: clamp(source.font ?? DEFAULTS.font, 12, 20),
    radius: clamp(source.radius ?? DEFAULTS.radius, 4, 20),
    blur: clamp(source.blur ?? DEFAULTS.blur, 8, 36),
    colors,
  };
}

function loadPrefs() {
  try {
    const raw = safeGet(PREFS_KEY);
    return normalize(raw ? JSON.parse(raw) : null);
  } catch {
    return normalize(null);
  }
}

let prefs = loadPrefs();

function persist() {
  safeSet(PREFS_KEY, JSON.stringify(prefs));
  safeSet(THEME_KEY, prefs.mode);
}

function emitChange() {
  const detail = getAppearance();
  window.dispatchEvent(new CustomEvent('paperlens:appearancechange', { detail }));
  listeners.forEach((fn) => {
    try {
      fn(detail);
    } catch {
      /* 单个订阅者出错不影响主题本身 */
    }
  });
}

export function getAppearance() {
  return {
    mode: prefs.mode,
    skin: prefs.skin,
    font: prefs.font,
    radius: prefs.radius,
    blur: prefs.blur,
    accent: prefs.colors[prefs.mode].accent || DEFAULT_COLORS[prefs.mode].accent,
    bg: prefs.colors[prefs.mode].bg || DEFAULT_COLORS[prefs.mode].bg,
    isDefault: prefs.skin === 'default' && !prefs.colors.dark.accent && !prefs.colors.dark.bg && !prefs.colors.light.accent && !prefs.colors.light.bg,
  };
}

export function onAppearanceChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function applyAppearance({ persistChanges = true, emit = true } = {}) {
  const root = document.documentElement;
  root.dataset.theme = prefs.mode;
  root.dataset.skin = prefs.skin;
  root.style.setProperty('--app-font', `${prefs.font}px`);
  root.style.setProperty('--app-radius', `${prefs.radius}px`);
  root.style.setProperty('--glass-blur', `${prefs.blur}px`);

  for (const name of ['--accent', '--accent-soft', '--accent-2', '--bg', '--bg-soft']) {
    root.style.removeProperty(name);
  }
  const color = prefs.colors[prefs.mode];
  if (color.accent) {
    root.style.setProperty('--accent', color.accent);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${color.accent} 14%, transparent)`);
    root.style.setProperty('--accent-2', `color-mix(in srgb, ${color.accent} 78%, white)`);
  }
  if (color.bg) {
    root.style.setProperty('--bg', color.bg);
    root.style.setProperty('--bg-soft', `color-mix(in srgb, ${color.bg} 92%, var(--text))`);
  }

  if (persistChanges) persist();
  syncThemePanels();
  if (emit) emitChange();
}

export function setAppearance(patch = {}, options = {}) {
  if (!patch || typeof patch !== 'object') return getAppearance();
  if (patch.mode === 'light' || patch.mode === 'dark') prefs.mode = patch.mode;
  if (SKINS.includes(patch.skin)) prefs.skin = patch.skin;
  if (patch.font !== undefined) prefs.font = clamp(patch.font, 12, 20);
  if (patch.radius !== undefined) prefs.radius = clamp(patch.radius, 4, 20);
  if (patch.blur !== undefined) prefs.blur = clamp(patch.blur, 8, 36);

  const patchColor = patch.colors?.[prefs.mode];
  if (patchColor) {
    if (patchColor.accent !== undefined) prefs.colors[prefs.mode].accent = isHex(patchColor.accent) ? patchColor.accent : '';
    if (patchColor.bg !== undefined) prefs.colors[prefs.mode].bg = isHex(patchColor.bg) ? patchColor.bg : '';
  }

  applyAppearance(options);
  return getAppearance();
}

/** 顶栏月亮按钮：只切换明暗模式，保留当前皮肤与自定义配置 */
export function toggleColorMode() {
  return setAppearance({ mode: prefs.mode === 'dark' ? 'light' : 'dark' }).mode;
}

/** 兼容旧调用：设置明暗模式 */
export function applyTheme(mode) {
  return setAppearance({ mode: mode === 'light' ? 'light' : 'dark' });
}

export function resetAppearance() {
  prefs = normalize({ ...DEFAULTS, mode: prefs.mode, colors: DEFAULTS.colors });
  applyAppearance();
  return getAppearance();
}

/* ---------------------------- 统一设置页注册 ---------------------------- */

/**
 * 各视图把「填充表单」与「关闭前清理」注册到统一设置页。
 * prepare 在每次打开设置页时调用；close 在弹窗关闭（含 Esc / 点遮罩）时调用。
 */
export function registerSettingsTab(tab, handlers = {}) {
  if (!TABS.includes(tab)) return;
  if (typeof handlers.prepare === 'function') addHandler(prepareHandlers, tab, handlers.prepare);
  if (typeof handlers.close === 'function') addHandler(closeHandlers, tab, handlers.close);
}

/* ------------------------------ 主题控件 UI ----------------------------- */

function themePanelHtml() {
  return `
    <div class="theme-panel-note">
      <strong>默认配置</strong>就是当前正在使用的配色与字号；毛玻璃模拟 Windows 11 Acrylic 亚克力半透明质感，液态玻璃模拟 iOS 26 Liquid Glass 的高光折射观感。
    </div>

    <div class="theme-skin-grid" role="group" aria-label="主题样式">
      <button type="button" class="theme-skin active" data-skin="default" aria-pressed="true">
        <span class="theme-skin-preview skin-default"><i></i><i></i><i></i></span>
        <strong>默认</strong><small>当前配置</small>
      </button>
      <button type="button" class="theme-skin" data-skin="glass" aria-pressed="false">
        <span class="theme-skin-preview skin-glass"><i></i><i></i><i></i></span>
        <strong>Windows 毛玻璃</strong><small>Acrylic 亚克力 · 实验</small>
      </button>
      <button type="button" class="theme-skin" data-skin="liquid" aria-pressed="false">
        <span class="theme-skin-preview skin-liquid"><i></i><i></i><i></i></span>
        <strong>iOS 液态玻璃</strong><small>Liquid Glass 高光 · 实验</small>
      </button>
    </div>

    <div class="theme-field-grid">
      <label class="field">
        <span>强调色（跟随当前明暗模式）</span>
        <input type="color" data-appearance-color="accent" aria-label="强调色" />
      </label>
      <label class="field">
        <span>背景色（跟随当前明暗模式）</span>
        <input type="color" data-appearance-color="bg" aria-label="背景色" />
      </label>
    </div>

    <label class="theme-range">
      <span>界面字号 <b data-appearance-value="font">14px</b></span>
      <input type="range" min="12" max="20" step="1" data-appearance-range="font" aria-label="界面字号" />
      <small>同时作用于三视图与翻译卡片</small>
    </label>
    <label class="theme-range">
      <span>控件圆角 <b data-appearance-value="radius">12px</b></span>
      <input type="range" min="4" max="20" step="1" data-appearance-range="radius" aria-label="控件圆角" />
      <small>数字越大越接近卡片式圆角</small>
    </label>
    <label class="theme-range" data-appearance-blur-row>
      <span>玻璃模糊强度 <b data-appearance-value="blur">18px</b></span>
      <input type="range" min="8" max="36" step="1" data-appearance-range="blur" aria-label="玻璃模糊强度" />
      <small>仅在毛玻璃 / 液态玻璃主题下生效</small>
    </label>

    <div class="theme-panel-foot">
      <span class="theme-summary" data-appearance-summary></span>
      <button type="button" class="btn tiny ghost" data-appearance-reset>恢复默认配置</button>
    </div>`;
}

function createThemePanel() {
  const panel = document.createElement('div');
  panel.className = 'theme-panel';
  panel.dataset.themePanel = '';
  panel.innerHTML = themePanelHtml();

  panel.addEventListener('click', (ev) => {
    const skinBtn = ev.target.closest('[data-skin]');
    if (skinBtn) {
      setAppearance({ skin: skinBtn.dataset.skin });
      return;
    }
    if (ev.target.closest('[data-appearance-reset]')) resetAppearance();
  });

  panel.addEventListener('input', (ev) => {
    const range = ev.target.closest('[data-appearance-range]');
    if (range) {
      setAppearance({ [range.dataset.appearanceRange]: Number(range.value) });
      return;
    }
    const color = ev.target.closest('[data-appearance-color]');
    if (color) {
      setAppearance({ colors: { [prefs.mode]: { [color.dataset.appearanceColor]: color.value } } });
    }
  });

  return panel;
}

function syncThemePanels() {
  const modeColors = DEFAULT_COLORS[prefs.mode];
  const current = prefs.colors[prefs.mode];
  document.querySelectorAll('[data-theme-panel]').forEach((panel) => {
    panel.querySelectorAll('[data-skin]').forEach((btn) => {
      const active = btn.dataset.skin === prefs.skin;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const accent = panel.querySelector('[data-appearance-color="accent"]');
    if (accent) accent.value = current.accent || modeColors.accent;
    const bg = panel.querySelector('[data-appearance-color="bg"]');
    if (bg) bg.value = current.bg || modeColors.bg;
    panel.querySelectorAll('[data-appearance-range]').forEach((input) => {
      input.value = String(prefs[input.dataset.appearanceRange]);
    });
    panel.querySelectorAll('[data-appearance-value]').forEach((out) => {
      const key = out.dataset.appearanceValue;
      out.textContent = `${prefs[key]}px`;
    });
    const blurRow = panel.querySelector('[data-appearance-blur-row]');
    if (blurRow) {
      const glassOnly = prefs.skin !== 'default';
      blurRow.classList.toggle('disabled', !glassOnly);
      const blurInput = blurRow.querySelector('input');
      if (blurInput) blurInput.disabled = !glassOnly;
    }
    const summary = panel.querySelector('[data-appearance-summary]');
    if (summary) {
      const modeText = prefs.mode === 'dark' ? '深色' : '浅色';
      summary.textContent = `${SKIN_LABELS[prefs.skin]} · ${modeText} · ${prefs.font}px`;
    }
  });
}

/* ---------------------------- 统一设置页装配 ---------------------------- */

function moveLegacySettings(dialog) {
  const translateHost = dialog.querySelector('[data-settings-panel="translate"]');
  const translateCard = document.querySelector('#settingsModal .modal-card');
  if (translateHost && translateCard) {
    const wrap = document.createElement('div');
    wrap.className = 'translate-settings-surface unified-source';
    const body = translateCard.querySelector('.modal-body');
    const foot = translateCard.querySelector('.modal-foot');
    if (body) wrap.append(body);
    if (foot) wrap.append(foot);
    translateHost.append(wrap);
  }

  const aiHost = dialog.querySelector('[data-settings-panel="ai"]');
  const paperBody = document.querySelector('#dlg-settings .dialog-body');
  if (aiHost && paperBody) {
    const heading = paperBody.querySelector('h3');
    if (heading) heading.remove();
    paperBody.classList.add('unified-source', 'unified-paper-source');
    aiHost.append(paperBody);
  }

  const kgDialog = document.getElementById('kg-settings-dialog');
  if (aiHost && kgDialog) {
    const kgBody = kgDialog.querySelector('.dialog-body');
    const kgFoot = kgDialog.querySelector('.dialog-foot');
    if (kgBody) {
      const details = document.createElement('details');
      details.className = 'unified-kg-settings';
      details.dataset.unifiedKg = '';
      const summary = document.createElement('summary');
      summary.innerHTML = '<span>知识图谱模型配置</span><small>可选 · 可与精读共用或单独配置</small>';
      const wrap = document.createElement('div');
      wrap.className = 'kg-view unified-kg-surface unified-source';
      wrap.append(kgBody);
      if (kgFoot) wrap.append(kgFoot);
      details.append(summary, wrap);
      aiHost.append(details);
    }
  }

  const themeHost = dialog.querySelector('[data-settings-panel="theme"]');
  if (themeHost) {
    const themePanel = createThemePanel();
    themePanel.hidden = false;
    themeHost.append(themePanel);
  }
}

function setupUnifiedSettings() {
  if (unifiedDialog) return unifiedDialog;
  const dialog = document.getElementById(UNIFIED_ID);
  if (!dialog) return null;
  unifiedDialog = dialog;

  dialog.addEventListener('click', (ev) => {
    const tabBtn = ev.target.closest('[data-settings-tab]');
    if (tabBtn && dialog.contains(tabBtn)) {
      activateUnifiedTab(tabBtn.dataset.settingsTab);
      return;
    }
    if (ev.target.closest('[data-unified-close]')) {
      if (dialog.open) dialog.close();
      return;
    }
    if (ev.target === dialog) dialog.close();
  });

  dialog.addEventListener('close', () => {
    for (const group of closeHandlers.values()) {
      for (const fn of group) {
        try {
          fn();
        } catch (err) {
          console.error('[settings] close handler failed', err);
        }
      }
    }
  });

  moveLegacySettings(dialog);
  syncThemePanels();
  return dialog;
}

function activateUnifiedTab(tab) {
  const next = TABS.includes(tab) ? tab : 'translate';
  const dialog = unifiedDialog || setupUnifiedSettings();
  if (!dialog) return;
  dialog.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    const active = btn.dataset.settingsTab === next;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  dialog.querySelectorAll('[data-settings-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== next;
  });
}

/**
 * 打开统一设置页。默认展示第一个 Tab「翻译设置」。
 * @param {'translate'|'ai'|'theme'} tab
 * @param {{ openKg?: boolean }} options
 */
export function openUnifiedSettings(tab = 'translate', options = {}) {
  const dialog = setupUnifiedSettings();
  if (!dialog) return;
  for (const group of prepareHandlers.values()) {
    for (const fn of group) {
      try {
        fn(options);
      } catch (err) {
        console.error('[settings] prepare handler failed', err);
      }
    }
  }
  activateUnifiedTab(tab);
  const kgDetails = dialog.querySelector('[data-unified-kg]');
  if (kgDetails) kgDetails.open = Boolean(options.openKg);
  syncThemePanels();
  if (!dialog.open) dialog.showModal();
  setTimeout(() => {
    if (!dialog.open) return;
    const active = dialog.querySelector('.unified-settings-panel:not([hidden])');
    const field = active?.querySelector('select, input:not([type="hidden"]):not([type="color"]):not([type="range"]), textarea');
    if (field) field.focus({ preventScroll: true });
  }, 60);
}

export function closeUnifiedSettings() {
  const dialog = unifiedDialog || document.getElementById(UNIFIED_ID);
  if (dialog?.open) dialog.close();
}

export function isUnifiedSettingsOpen() {
  const dialog = unifiedDialog || document.getElementById(UNIFIED_ID);
  return Boolean(dialog?.open);
}

/** 兼容旧入口：按来源弹窗映射到统一设置页的对应 Tab */
export function openSettingsWithTabs(dialog) {
  if (dialog?.id === 'settingsModal') return openUnifiedSettings('translate');
  if (dialog?.id === 'kg-settings-dialog') return openUnifiedSettings('ai', { openKg: true });
  return openUnifiedSettings('ai');
}

export function initAppearance() {
  if (initialized) return getAppearance();
  initialized = true;
  applyAppearance({ persistChanges: false, emit: false });
  setupUnifiedSettings();
  syncThemePanels();
  emitChange();
  return getAppearance();
}
