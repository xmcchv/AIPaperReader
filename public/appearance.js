/**
 * 全局外观 + 统一设置页。
 *
 * 三个视图的右上角齿轮都打开同一个 #unified-settings 弹窗：
 *   1. 翻译设置（原翻译页设置表单）
 *   2. 精读 AI 配置（原精读模型配置 + 折叠的知识图谱模型配置）
 *   3. PDF 解析（0 模型纯规则 / 按需本地模型 / 全页模型）
 *   4. 主题（默认、Windows Fluent Mica/Acrylic、iOS 液态玻璃及外观微调）
 *
 * 主题的「默认配置」不写入任何 --accent/--bg 覆盖，完全沿用 theme.css；
 * 毛玻璃 / 液态玻璃通过 html[data-skin] 叠加，不改变 data-theme。
 * glass 皮肤遵循 Fluent Design：主窗口用轻量 Mica，Acrylic 仅用于临时浮层。
 */

const THEME_KEY = 'paperlens.theme';
const LEGACY_KG_THEME_KEY = 'kg-theme';
const PREFS_KEY = 'paperlens.appearance.v1';
const UNIFIED_ID = 'unified-settings';
const TABS = ['shelf', 'translate', 'ai', 'pdf', 'theme'];

const SKINS = ['default', 'glass', 'liquid'];
const SKIN_LABELS = {
  default: '默认',
  glass: 'Windows 毛玻璃',
  liquid: 'iOS 液态玻璃',
};

/** 预制配色主题：只给色卡预览用，实际色板由 theme.css 的 html[data-palette] 驱动 */
const PALETTES = [
  { id: 'classic', name: '经典', light: { bg: '#f6f4ef', panel: '#fffdfa', line: '#dcd8cf', text: '#202328', accent: '#3d4db2' }, dark: { bg: '#15171b', panel: '#1c1f25', line: '#363c46', text: '#e8e9e5', accent: '#a6aeff' } },
  { id: 'ocean', name: '深海蓝', light: { bg: '#f2f6f8', panel: '#fcfdfe', line: '#d4dee5', text: '#14212c', accent: '#155e91' }, dark: { bg: '#111920', panel: '#18232c', line: '#30414e', text: '#e4edf1', accent: '#78c5f0' } },
  { id: 'forest', name: '苔原绿', light: { bg: '#f3f5f1', panel: '#fcfdfb', line: '#d8dfd6', text: '#1b2520', accent: '#266b4e' }, dark: { bg: '#131915', panel: '#1b241e', line: '#334238', text: '#e6ede6', accent: '#8ccdaa' } },
  { id: 'amber', name: '琥珀暖阳', light: { bg: '#f7f4ed', panel: '#fffdf8', line: '#e0d8ca', text: '#28221a', accent: '#8d561b' }, dark: { bg: '#191612', panel: '#221d17', line: '#41382d', text: '#eee8dd', accent: '#dfb284' } },
  { id: 'rose', name: '玫瑰石英', light: { bg: '#f8f3f3', panel: '#fffbfb', line: '#e0d5d7', text: '#292023', accent: '#9a395d' }, dark: { bg: '#1a1417', panel: '#231b1f', line: '#43363c', text: '#f0e7e9', accent: '#eba1b7' } },
  { id: 'slate', name: '石墨灰', light: { bg: '#f3f5f7', panel: '#fdfefe', line: '#d6dde3', text: '#1c232b', accent: '#3e5b76' }, dark: { bg: '#12161b', panel: '#1a2027', line: '#343e4a', text: '#e5eaf0', accent: '#a3b6ca' } },
];
const PALETTE_IDS = PALETTES.map((item) => item.id);
const PALETTE_LABELS = Object.fromEntries(PALETTES.map((item) => [item.id, item.name]));

const DEFAULT_COLORS = {
  dark: { accent: '#a6aeff', bg: '#15171b' },
  light: { accent: '#3d4db2', bg: '#f6f4ef' },
};

const DEFAULTS = {
  mode: 'light',
  skin: 'default',
  palette: 'classic',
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
let colorWarning = '';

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
  // 首次启动以浅色、暖中性纸面为默认；已有用户显式保存过的模式保持不变。
  return saved === 'dark' ? 'dark' : 'light';
}

function isHex(value) {
  return /^#[0-9a-f]{6}$/i.test(String(value || ''));
}

/** 把计算后的 rgb(...) 颜色转成取色器需要的 #rrggbb */
function cssColorToHex(value) {
  const text = String(value || '').trim();
  if (isHex(text)) return text;
  const match = text.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (!match) return '#000000';
  return `#${match.slice(1, 4).map((part) => Math.round(Number(part)).toString(16).padStart(2, '0')).join('')}`;
}

/** WCAG 2.x 相对亮度与对比度，供自定义颜色保护使用。 */
function parseHexColor(value) {
  const text = String(value || '').trim();
  const hex = text.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((offset) => parseInt(hex[1].slice(offset, offset + 2), 16));
  const rgb = text.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  return rgb ? rgb.slice(1, 4).map((part) => clamp(Number(part), 0, 255)) : null;
}

function relativeLuminance(value) {
  const rgb = parseHexColor(value);
  if (!rgb) return null;
  const channels = rgb.map((part) => {
    const channel = part / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function currentTokens() {
  const cs = document.documentElement ? getComputedStyle(document.documentElement) : null;
  if (!cs) return null;
  return {
    accent: cssColorToHex(cs.getPropertyValue('--app-accent')),
    bg: cssColorToHex(cs.getPropertyValue('--app-bg')),
    panel: cssColorToHex(cs.getPropertyValue('--app-panel')),
    text: cssColorToHex(cs.getPropertyValue('--app-text')),
    onAccent: cssColorToHex(cs.getPropertyValue('--app-on-accent')),
  };
}

/** 校验单个自定义颜色；不通过时给出原因，调用方不会写入该颜色。 */
function riskOfCustomColor(kind, value) {
  const tokens = currentTokens();
  if (!tokens) return '';
  if (kind === 'accent') {
    const a = contrastRatio(value, tokens.bg) ?? 0;
    const b = contrastRatio(value, tokens.panel) ?? 0;
    const c = contrastRatio(tokens.onAccent, value) ?? 0;
    const min = Math.min(a, b, c);
    if (min >= 4.5) return '';
    return `强调色与当前界面的对比度为 ${min.toFixed(1)}:1，低于 4.5:1，未应用。请选择更深（浅色模式）或更亮（深色模式）的强调色。`;
  }
  if (kind === 'bg') {
    const a = contrastRatio(tokens.text, value) ?? 0;
    const b = contrastRatio(tokens.accent, value) ?? 0;
    const min = Math.min(a, b);
    if (min >= 4.5) return '';
    return `背景色与当前文字/强调色的对比度为 ${min.toFixed(1)}:1，低于 4.5:1，未应用。请切换明暗模式，或选择与当前模式明度相符的背景色。`;
  }
  return '';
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
    palette: PALETTE_IDS.includes(source.palette) ? source.palette : DEFAULTS.palette,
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
  const cs = document.documentElement ? getComputedStyle(document.documentElement) : null;
  return {
    mode: prefs.mode,
    skin: prefs.skin,
    palette: prefs.palette,
    font: prefs.font,
    radius: prefs.radius,
    blur: prefs.blur,
    accent: prefs.colors[prefs.mode].accent || (cs && cssColorToHex(cs.getPropertyValue('--app-accent'))) || DEFAULT_COLORS[prefs.mode].accent,
    bg: prefs.colors[prefs.mode].bg || (cs && cssColorToHex(cs.getPropertyValue('--app-bg'))) || DEFAULT_COLORS[prefs.mode].bg,
    isDefault: prefs.skin === 'default' && prefs.palette === DEFAULTS.palette
      && !prefs.colors.dark.accent && !prefs.colors.dark.bg && !prefs.colors.light.accent && !prefs.colors.light.bg,
  };
}

export function onAppearanceChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 计算当前背景的相对亮度，供 Liquid Glass 调节玻璃色调与小字形深浅 */
function syncLiquidLuminance(root) {
  const raw = getComputedStyle(root).getPropertyValue('--bg').trim();
  const match = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  let luma = 0.12;
  if (match) {
    const channels = match.slice(1, 4).map((value) => {
      const channel = Number(value) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    luma = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  } else if (/^#[0-9a-f]{6}$/i.test(raw)) {
    const channels = [1, 3, 5].map((offset) => {
      const channel = parseInt(raw.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    luma = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  root.style.setProperty('--lg-luma', luma.toFixed(3));
}

/** 统一写入根级 UI 状态：组件只读 data-*，不在组件内重定义布局 token */
function setRootState(name, value) {
  const root = document.documentElement;
  if (value === null || value === undefined || value === '') root.removeAttribute(name);
  else root.setAttribute(name, String(value));
}

/** 向下滚动收缩标签栏让位内容，向上滚动流畅展开（仅 Liquid Glass 生效） */
function initLiquidScroll() {
  const root = document.documentElement;
  let lastTop = 0;
  let lastTarget = null;
  let queued = false;
  let suppressUntil = 0;
  const setCompact = (compact) => {
    const next = compact ? 'compact' : null;
    if (root.dataset.bar === next) return;
    setRootState('data-bar', next);
    // 收缩/展开会改变 --topbar-h，进而被动改变滚动容器的 scrollTop；
    // 短暂忽略这段派生滚动，避免 data-bar 来回翻转造成整页上下抖动。
    suppressUntil = performance.now() + 160;
  };
  document.addEventListener(
    'scroll',
    (ev) => {
      if (root.dataset.skin !== 'liquid') return;
      if (performance.now() < suppressUntil) return;
      const target = ev.target;
      const top = target instanceof Element ? target.scrollTop : window.scrollY;
      if (!Number.isFinite(top)) return;
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        if (performance.now() < suppressUntil) return;
        if (target !== lastTarget) {
          lastTarget = target;
          lastTop = Math.max(0, top);
          if (top > 32) setCompact(true);
          return;
        }
        const delta = top - lastTop;
        lastTop = Math.max(0, top);
        if (Math.abs(delta) < 3) return;
        // 带回差的阈值，避免顶栏高度变化引起的 scrollTop 回弹反复触发状态翻转
        if (top > 32) setCompact(true);
        else if (top < 8) setCompact(false);
      });
    },
    { passive: true, capture: true },
  );
}

function applyAppearance({ persistChanges = true, emit = true } = {}) {
  const root = document.documentElement;
  root.dataset.theme = prefs.mode;
  root.dataset.skin = prefs.skin;
  root.dataset.palette = prefs.palette;
  // 非液态皮肤不保留收缩状态，避免布局 token 残留在其它皮肤下生效
  if (prefs.skin !== 'liquid') setRootState('data-bar', null);
  root.style.setProperty('--app-font', `${prefs.font}px`);
  root.style.setProperty('--app-radius', `${prefs.radius}px`);
  root.style.setProperty('--glass-blur', `${prefs.blur}px`);

  // 只覆盖核心色；其他 UI 颜色由 theme.css 的派生变量自动联动
  for (const name of ['--app-accent', '--app-accent-2', '--app-accent-soft', '--app-bg',
    '--accent', '--accent-soft', '--accent-2', '--bg', '--bg-soft']) {
    root.style.removeProperty(name);
  }
  const color = prefs.colors[prefs.mode];
  let warning = '';
  if (color.accent) {
    const risk = riskOfCustomColor('accent', color.accent);
    if (risk) {
      color.accent = '';
      warning = risk;
    } else {
      root.style.setProperty('--app-accent', color.accent);
      // 悬停时向正文墨色靠拢：浅色更深、深色更亮，避开降低按钮文字对比度。
      root.style.setProperty('--app-accent-2', `color-mix(in srgb, ${color.accent} 88%, var(--app-text))`);
    }
  }
  if (color.bg) {
    const risk = riskOfCustomColor('bg', color.bg);
    if (risk) {
      color.bg = '';
      warning = warning || risk;
    } else {
      root.style.setProperty('--app-bg', color.bg);
    }
  }
  // 两个自定义颜色可能分别安全、组合后失真，应用后再校验最终组合。
  if (color.bg) {
    const risk = riskOfCustomColor('bg', color.bg);
    if (risk) {
      color.bg = '';
      root.style.removeProperty('--app-bg');
      warning = warning || risk;
    }
  }
  if (color.accent) {
    const risk = riskOfCustomColor('accent', color.accent);
    if (risk) {
      color.accent = '';
      root.style.removeProperty('--app-accent');
      root.style.removeProperty('--app-accent-2');
      warning = warning || risk;
    }
  }
  colorWarning = warning;

  syncLiquidLuminance(root);
  if (persistChanges) persist();
  syncThemePanels();
  if (emit) emitChange();
}

export function setAppearance(patch = {}, options = {}) {
  if (!patch || typeof patch !== 'object') return getAppearance();
  if (patch.mode === 'light' || patch.mode === 'dark') prefs.mode = patch.mode;
  if (SKINS.includes(patch.skin)) prefs.skin = patch.skin;
  if (PALETTE_IDS.includes(patch.palette)) prefs.palette = patch.palette;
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
      <strong>配色只改变语义色，材质只改变表面。</strong>默认以中性纸面承载内容；毛玻璃的亚克力仅用于临时浮层，液态玻璃仅作用于顶栏与少量关键控件，阅读区始终不透明。
    </div>

    <div class="palette-section">
      <div class="palette-heading">配色主题 <small>预览会随当前明暗模式实时更新</small></div>
      <div class="palette-grid" role="group" aria-label="配色主题">
        ${PALETTES.map((item) => `
        <button type="button" class="palette-chip" data-palette="${item.id}" aria-pressed="false">
          <span class="palette-swatch" style="--sw-bg:${item.light.bg};--sw-panel:${item.light.panel};--sw-line:${item.light.line};--sw-text:${item.light.text};--sw-accent:${item.light.accent}"><i></i></span>
          <span>${item.name}</span>
        </button>`).join('')}
      </div>
    </div>

    <div class="theme-skin-grid-heading">材质样式</div>
    <div class="theme-skin-grid" role="group" aria-label="主题样式">
      <button type="button" class="theme-skin active" data-skin="default" aria-pressed="true">
        <span class="theme-skin-preview skin-default"><i></i><i></i><i></i></span>
        <strong>默认</strong><small>清晰素面 · 内容优先</small>
      </button>
      <button type="button" class="theme-skin" data-skin="glass" aria-pressed="false">
        <span class="theme-skin-preview skin-glass"><i></i><i></i><i></i></span>
        <strong>Windows 毛玻璃</strong><small>Mica 主背景 + Acrylic 浮层</small>
      </button>
      <button type="button" class="theme-skin" data-skin="liquid" aria-pressed="false">
        <span class="theme-skin-preview skin-liquid"><i></i><i></i><i></i></span>
        <strong>iOS 液态玻璃</strong><small>通透顶栏 · 内容不透明</small>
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
    <p class="theme-warning" data-appearance-warning role="status" aria-live="polite" hidden></p>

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
    // 限定 button，避免向上匹配到 <html data-palette / data-skin>
    const paletteBtn = ev.target.closest('button[data-palette]');
    if (paletteBtn && panel.contains(paletteBtn)) {
      // 选择预制配色时清掉当前模式的自定义覆盖，让整套色板生效
      prefs.colors[prefs.mode] = { accent: '', bg: '' };
      setAppearance({ palette: paletteBtn.dataset.palette });
      return;
    }
    const skinBtn = ev.target.closest('button[data-skin]');
    if (skinBtn && panel.contains(skinBtn)) {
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
      const kind = color.dataset.appearanceColor;
      const risk = riskOfCustomColor(kind, color.value);
      if (risk) {
        colorWarning = risk;
        syncThemePanels();
        return;
      }
      colorWarning = '';
      setAppearance({ colors: { [prefs.mode]: { [color.dataset.appearanceColor]: color.value } } });
    }
  });

  return panel;
}

function syncThemePanels() {
  const cs = document.documentElement ? getComputedStyle(document.documentElement) : null;
  const effectiveAccent = cssColorToHex(cs?.getPropertyValue('--app-accent')) || DEFAULT_COLORS[prefs.mode].accent;
  const effectiveBg = cssColorToHex(cs?.getPropertyValue('--app-bg')) || DEFAULT_COLORS[prefs.mode].bg;
  const effectivePanel = cssColorToHex(cs?.getPropertyValue('--app-panel')) || DEFAULT_COLORS[prefs.mode].bg;
  const effectiveText = cssColorToHex(cs?.getPropertyValue('--app-text')) || (prefs.mode === 'dark' ? '#e8e9e5' : '#202328');
  const current = prefs.colors[prefs.mode];
  document.querySelectorAll('[data-theme-panel]').forEach((panel) => {
    // 皮肤小样也跟随真实画布、面板、文字和强调色，而不是固定深色插画。
    panel.style.setProperty('--pv-bg', effectiveBg);
    panel.style.setProperty('--pv-panel', effectivePanel);
    panel.style.setProperty('--pv-text', effectiveText);
    panel.style.setProperty('--pv-accent', effectiveAccent);
    panel.querySelectorAll('[data-palette]').forEach((btn) => {
      const active = btn.dataset.palette === prefs.palette;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      const swatch = btn.querySelector('.palette-swatch');
      const tokens = PALETTES.find((item) => item.id === btn.dataset.palette)?.[prefs.mode];
      if (swatch && tokens) {
        swatch.style.setProperty('--sw-bg', tokens.bg);
        swatch.style.setProperty('--sw-panel', tokens.panel);
        swatch.style.setProperty('--sw-line', tokens.line);
        swatch.style.setProperty('--sw-text', tokens.text);
        swatch.style.setProperty('--sw-accent', tokens.accent);
      }
    });
    panel.querySelectorAll('[data-skin]').forEach((btn) => {
      const active = btn.dataset.skin === prefs.skin;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const accent = panel.querySelector('[data-appearance-color="accent"]');
    if (accent) accent.value = current.accent || effectiveAccent;
    const bg = panel.querySelector('[data-appearance-color="bg"]');
    if (bg) bg.value = current.bg || effectiveBg;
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
      summary.textContent = `${PALETTE_LABELS[prefs.palette]} · ${SKIN_LABELS[prefs.skin]} · ${modeText} · ${prefs.font}px`;
    }
    const warningEl = panel.querySelector('[data-appearance-warning]');
    if (warningEl) {
      warningEl.hidden = !colorWarning;
      warningEl.textContent = colorWarning;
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
  initLiquidScroll();
  setupUnifiedSettings();
  syncThemePanels();
  emitChange();
  return getAppearance();
}
