/**
 * 共享 HTTP 工具：JSON 响应、请求体读取、SSE、静态文件。
 * 精读与图谱两个路由模块共用，避免同一套代码维护两份。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 读取 JSON 请求体；默认上限 26MB（图片素材） */
export function readBody(req, limit = 26 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 读取原始字节请求体（PDF 上传用）；默认上限 256MB */
export function readBuffer(req, limit = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function openSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  return {
    event(type, data) {
      if (res.writableEnded) return false;
      res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
      return true;
    },
    end() {
      if (res.writableEnded) return;
      res.write('event: end\ndata: [DONE]\n\n');
      res.end();
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 解析单段 HTTP Range（bytes=start-end / start- / -suffix）。
 * 返回 null 表示不带 Range（回 200 全量）；返回 { invalid:true } 表示无法满足（回 416）；多段 Range 回退全量。
 */
export function parseByteRange(header, size) {
  if (typeof header !== 'string' || !header.startsWith('bytes=') || header.includes(',') || size <= 0) return null;
  const m = /^\s*(\d*)-(\d*)\s*$/.exec(header.slice(6));
  if (!m || (!m[1] && !m[2])) return { invalid: true };

  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(m[1]);
  const rawEnd = m[2] ? Number(m[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start >= size || start > rawEnd) {
    return { invalid: true };
  }
  return { start, end: Math.min(rawEnd, size - 1) };
}

/**
 * 流式发送单个文件（不再 fs.readFile 把大 PDF 整块读进内存）；支持 Range 206 / ETag 304 / HEAD。
 * 调用方传 req 时启用 Range 与条件请求；不传 req 保持原有行为。
 */
export function serveFile(res, filePath, { download = '', req = null, cacheControl = 'no-cache' } = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found');
      return;
    }
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    const headers = {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'Last-Modified': lastModified,
      'Cache-Control': cacheControl,
    };
    if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;

    const method = req?.method || 'GET';
    const ifNoneMatch = req?.headers?.['if-none-match'];
    if (ifNoneMatch && ifNoneMatch.split(',').map((s) => s.trim()).includes(etag)) {
      res.writeHead(304, { 'ETag': etag, 'Last-Modified': lastModified, 'Cache-Control': cacheControl });
      res.end();
      return;
    }

    const ifRange = req?.headers?.['if-range'];
    const canUseRange = !ifRange || ifRange === etag || ifRange === lastModified;
    const range = canUseRange ? parseByteRange(req?.headers?.range, stat.size) : null;
    if (range?.invalid) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }

    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
      headers['Content-Length'] = range.end - range.start + 1;
      res.writeHead(206, headers);
    } else {
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
    }
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = range
      ? fs.createReadStream(filePath, { start: range.start, end: range.end })
      : fs.createReadStream(filePath);
    pipeline(stream, res, () => {});
  });
}

/** 在 rootDir 下安全地解析并发送 pathname；越界返回 403 */
export function serveStatic(res, rootDir, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const root = path.resolve(rootDir);
  const filePath = path.resolve(root, rel);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
    return;
  }
  serveFile(res, filePath);
}
