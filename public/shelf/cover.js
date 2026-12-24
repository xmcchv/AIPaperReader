/**
 * 书架封面：文字封面立即渲染，不阻塞首屏；可见卡片再按需拉取/生成 PDF 首页 WebP 封面。
 * 服务端按 pdf_hash 缓存在 paper_covers 表，同一 PDF 换目录或多记录复用同一张封面。
 */

const coverUrlByHash = new Map();
const pendingHashes = new Set();
const failedHashes = new Set();
const queue = [];
let activeWorkers = 0;
let observer = null;
let autoGenerate = true;

export function setCoverAutoGenerate(on) {
  autoGenerate = Boolean(on);
}

function getObserver() {
  if (observer) return observer;
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      observer.unobserve(el);
      const hash = el.dataset.coverHash || '';
      const id = el.dataset.coverPaper || '';
      if (!hash || !id) continue;
      enqueueCover(hash, id);
    }
  }, { rootMargin: '160px' });
  return observer;
}

export function bindCoverElement(el, paper) {
  const hash = paper?.pdfHash || '';
  if (!el || !hash || !paper.hasPdf) return;
  el.dataset.coverHash = hash;
  el.dataset.coverPaper = paper.id;
  if (coverUrlByHash.has(hash)) {
    setCoverImage(el, coverUrlByHash.get(hash));
    return;
  }
  if (failedHashes.has(hash)) return;
  getObserver().observe(el);
}

function setCoverImage(host, url) {
  if (!host || !host.isConnected) return;
  if (host.querySelector('.lib-cover-img')) {
    host.querySelector('.lib-cover-img').src = url;
    return;
  }
  const img = document.createElement('img');
  img.className = 'lib-cover-img';
  img.alt = '';
  img.loading = 'lazy';
  img.src = url;
  img.addEventListener('load', () => {
    host.classList.add('has-image-cover');
  });
  host.prepend(img);
}

function applyToAll(hash, url) {
  document.querySelectorAll(`[data-cover-hash="${CSS.escape(hash)}"]`).forEach((el) => setCoverImage(el, url));
}

function enqueueCover(hash, id) {
  if (coverUrlByHash.has(hash)) {
    applyToAll(hash, coverUrlByHash.get(hash));
    return;
  }
  if (pendingHashes.has(hash) || failedHashes.has(hash)) return;
  pendingHashes.add(hash);
  queue.push({ hash, id });
  pumpQueue();
}

function pumpQueue() {
  while (activeWorkers < 2 && queue.length) {
    const item = queue.shift();
    activeWorkers += 1;
    processCover(item)
      .catch(() => {})
      .finally(() => {
        activeWorkers -= 1;
        pendingHashes.delete(item.hash);
        pumpQueue();
      });
  }
}

async function processCover({ hash, id }) {
  // 1) 先读服务端缓存
  try {
    const res = await fetch(`/api/library/cover?hash=${encodeURIComponent(hash)}`, { cache: 'force-cache' });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 0) {
        const url = URL.createObjectURL(blob);
        coverUrlByHash.set(hash, url);
        applyToAll(hash, url);
        return;
      }
    }
  } catch { /* 缓存未命中继续生成 */ }

  if (!autoGenerate || failedHashes.has(hash)) return;

  // 2) 浏览器端用现有 pdf.js 渲染第 1 页，并发上限 2
  let doc = null;
  try {
    const pdfRes = await fetch(`/api/paper/pdf?id=${encodeURIComponent(id)}`);
    if (!pdfRes.ok) throw new Error('PDF 读取失败');
    const bytes = await pdfRes.arrayBuffer();
    const pdfjsLib = await import('/vendor/pdfjs/pdf.min.mjs');
    doc = await pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: '/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/standard_fonts/',
      isEvalSupported: false,
    }).promise;
    const page = await doc.getPage(1);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = 320 / Math.max(1, baseVp.width);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/webp', 0.78));
    if (!blob) throw new Error('封面编码失败');

    coverUrlByHash.set(hash, URL.createObjectURL(blob));
    applyToAll(hash, coverUrlByHash.get(hash));

    // 回写服务端缓存（失败不影响本次显示）
    fetch(`/api/library/cover?hash=${encodeURIComponent(hash)}`, {
      method: 'PUT',
      headers: { 'Content-Type': blob.type || 'image/webp' },
      body: blob,
    }).catch(() => {});
  } catch {
    failedHashes.add(hash); // 本次会话不再反复重试加密/损坏 PDF
  } finally {
    try { await doc?.destroy(); } catch { /* ignore */ }
  }
}
