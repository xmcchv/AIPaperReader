/**
 * 纯 JS 图像处理：RGB/RGBA 缩放、裁剪、归一化、NCHW 张量。
 * 前端用 pdf.js 把页面渲染成低分辨率位图后上传，后端无需任何原生图像库。
 */

/** 双线性缩放 RGB(A) → RGB Float32Array (HWC, 0..255) */
export function resizeRgb(src, srcW, srcH, dstW, dstH, channels = 3) {
  const out = new Float32Array(dstW * dstH * 3);
  if (!src || srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) return out;
  const sx = srcW / dstW;
  const sy = srcH / dstH;
  for (let y = 0; y < dstH; y += 1) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < dstW; x += 1) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, fx - x0));
      const idx = (y * dstW + x) * 3;
      for (let c = 0; c < 3; c += 1) {
        const a = src[(y0 * srcW + x0) * channels + c];
        const b = src[(y0 * srcW + x1) * channels + c];
        const d = src[(y1 * srcW + x0) * channels + c];
        const e = src[(y1 * srcW + x1) * channels + c];
        out[idx + c] = (a * (1 - wx) + b * wx) * (1 - wy) + (d * (1 - wx) + e * wx) * wy;
      }
    }
  }
  return out;
}

/** 裁剪 RGB(A) 矩形区域 → RGB Uint8Array/Float32Array */
export function cropRgb(src, srcW, srcH, box, channels = 3) {
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(srcW, Math.ceil(box.x1));
  const y1 = Math.min(srcH, Math.ceil(box.y1));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const out = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const si = ((y0 + y) * srcW + (x0 + x)) * channels;
      const di = (y * w + x) * 3;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
    }
  }
  return { data: out, width: w, height: h };
}

/** HWC float (0..255) → NCHW float32，按 mean/std 归一化（BGR 顺序可选） */
export function toNchw(hwc, width, height, { mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225], bgr = false } = {}) {
  const out = new Float32Array(3 * width * height);
  const plane = width * height;
  const order = bgr ? [2, 1, 0] : [0, 1, 2];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const s = (y * width + x) * 3;
      const d = y * width + x;
      for (let c = 0; c < 3; c += 1) {
        const v = hwc[s + order[c]] / 255;
        out[c * plane + d] = (v - mean[c]) / std[c];
      }
    }
  }
  return out;
}

/** 等比缩放并填充到固定尺寸（SLANet_plus / PP-OCR rec 的输入约定） */
export function resizePadRgb(src, srcW, srcH, dstW, dstH, { padValue = 255, maxSide = dstW } = {}) {
  const scale = Math.min(maxSide / srcW, maxSide / srcH, dstW / srcW, dstH / srcH);
  const rw = Math.max(1, Math.round(srcW * scale));
  const rh = Math.max(1, Math.round(srcH * scale));
  const resized = resizeRgb(src, srcW, srcH, rw, rh, 3);
  const out = new Float32Array(dstW * dstH * 3);
  out.fill(padValue);
  for (let y = 0; y < rh; y += 1) {
    for (let x = 0; x < rw; x += 1) {
      const si = (y * rw + x) * 3;
      const di = (y * dstW + x) * 3;
      out[di] = resized[si];
      out[di + 1] = resized[si + 1];
      out[di + 2] = resized[si + 2];
    }
  }
  return out;
}

/** 把 base64 的 RGB/RGBA 解码成 Uint8Array；非法输入返回 null */
export function decodeBase64Bytes(str, maxBytes = 8 * 1024 * 1024) {
  if (typeof str !== 'string' || !str.length || str.length > maxBytes * 1.4) return null;
  try {
    return new Uint8Array(Buffer.from(str, 'base64'));
  } catch {
    return null;
  }
}
