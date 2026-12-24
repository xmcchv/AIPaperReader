/** 书架 / 论文库共享轻量 UI 工具：SVG 图标、转义、全局 Toast（含撤销）与右键/更多菜单。 */

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

export const svg = (inner, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

export const ICONS = {
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', 18),
  folderOpen: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2H3z"/><path d="M3 11h18l-2 7a2 2 0 0 1-2 1.5H5A2 2 0 0 1 3 18z"/>', 18),
  chevron: svg('<path d="M9 6l6 6-6 6"/>', 14),
  doc: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/>', 15),
  star: svg('<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>', 15),
  starOn: svg('<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z" fill="currentColor"/>', 15),
  dots: svg('<circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/>', 16),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 15),
  trash: svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>', 15),
  refresh: svg('<path d="M20 11a8 8 0 0 0-14-4L4 9m0-5v5h5M4 13a8 8 0 0 0 14 4l2-2m0 5v-5h-5"/>', 14),
  shelf: svg('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7M9 11h5"/>', 18),
  locate: svg('<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>', 14),
};

function toastHost() {
  let host = document.getElementById('lib-toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'lib-toast-host';
    host.className = 'lib-toast-host';
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  return host;
}

export function libToast(message, kind = '', action = null, duration = 3600) {
  const host = toastHost();
  const el = document.createElement('div');
  el.className = `lib-toast ${kind ? `is-${kind}` : ''}`;
  const text = document.createElement('span');
  text.className = 'lib-toast-text';
  text.textContent = String(message || '');
  el.appendChild(text);
  const close = () => {
    if (el.parentNode) el.remove();
  };
  if (action && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lib-toast-action';
    btn.textContent = action.label || '撤销';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await action.onClick(); } catch (err) { libToast(err.message || '撤销失败', 'err'); }
      close();
    });
    el.appendChild(btn);
  }
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'lib-toast-close';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', '关闭提示');
  dismiss.addEventListener('click', close);
  el.appendChild(dismiss);
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild?.remove();
  setTimeout(close, duration);
  return close;
}

let activeMenu = null;

export function closeMenu() {
  if (!activeMenu) return;
  const { el, onDocClick, onKey, prevFocus } = activeMenu;
  document.removeEventListener('mousedown', onDocClick, true);
  document.removeEventListener('keydown', onKey, true);
  el.remove();
  activeMenu = null;
  if (prevFocus && typeof prevFocus.focus === 'function') {
    try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

export function showMenu(x, y, items, { anchorRect = null } = {}) {
  closeMenu();
  const el = document.createElement('div');
  el.className = 'lib-context-menu';
  el.setAttribute('role', 'menu');
  const actionable = items.filter((it) => !it.separator);
  items.forEach((it) => {
    if (it.separator) {
      const sep = document.createElement('div');
      sep.className = 'lib-menu-sep';
      sep.setAttribute('role', 'separator');
      el.appendChild(sep);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `lib-menu-item${it.danger ? ' danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.disabled = Boolean(it.disabled);
    btn.innerHTML = `${it.icon ? `<span class="lib-menu-icon">${it.icon}</span>` : '<span class="lib-menu-icon"></span>'}<span>${esc(it.label)}</span>`;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (btn.disabled) return;
      closeMenu();
      Promise.resolve(it.onClick?.()).catch((err) => libToast(err.message || '操作失败', 'err'));
    });
    el.appendChild(btn);
  });

  document.body.appendChild(el);
  const rect = el.getBoundingClientRect();
  let left = x;
  let top = y;
  if (anchorRect) {
    left = Math.max(anchorRect.left, anchorRect.right - rect.width);
    top = anchorRect.bottom + 4;
  }
  if (left + rect.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - rect.width - 8);
  if (top + rect.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - rect.height - 8);
  el.style.left = `${Math.max(8, left)}px`;
  el.style.top = `${Math.max(8, top)}px`;

  const onDocClick = (ev) => {
    if (!el.contains(ev.target)) closeMenu();
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const buttons = [...el.querySelectorAll('.lib-menu-item:not(:disabled)')];
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement);
      const next = ev.key === 'ArrowDown'
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length;
      buttons[next].focus();
    }
  };
  activeMenu = { el, onDocClick, onKey, prevFocus: document.activeElement };
  document.addEventListener('mousedown', onDocClick, true);
  document.addEventListener('keydown', onKey, true);
  el.querySelector('.lib-menu-item:not(:disabled)')?.focus();
}

export function openMenuFromButton(btn, items) {
  const r = btn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, items, { anchorRect: r });
}
