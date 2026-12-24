/**
 * 零第三方依赖的 ZIP 读写器（用于统一备份包）：
 * - 写入：默认 store（method=0）流式分块写文件，边写边算 CRC32，内存占用恒定；支持 Buffer 写入与可选 deflate 压缩。
 * - 读取：解析 EOCD + 中央目录，拒绝 Zip64 溢出、越界偏移与 Zip Slip（../、绝对路径）；
 *   提取时校验 CRC32 与解压后字节数，损坏立即报错并清理半成品文件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32Update(state, buf) {
  let c = state >>> 0;
  for (let i = 0; i < buf.length; i += 1) c = (CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return c >>> 0;
}

export function crc32(buf) {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const d = date.getDate();
  const m = date.getMonth() + 1;
  const h = date.getHours();
  const min = date.getMinutes();
  const s = Math.floor(date.getSeconds() / 2);
  return {
    time: ((h & 0x1f) << 11) | ((min & 0x3f) << 5) | (s & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | ((m & 0x0f) << 5) | (d & 0x1f),
  };
}

export function isSafeZipName(name) {
  const s = String(name || '').replace(/\\/g, '/');
  if (!s || s.length > 1024 || s.includes('\0') || s.startsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  const parts = s.split('/');
  if (parts.some((p) => p === '..')) return false;
  return true;
}

export class ZipWriter {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(requireDirname(filePath), { recursive: true });
    this.fd = fs.openSync(filePath, 'w');
    this.offset = 0;
    this.entries = [];
    this.closed = false;
  }

  _write(buf) {
    fs.writeSync(this.fd, buf, 0, buf.length, this.offset);
    this.offset += buf.length;
  }

  addBuffer(name, data, { compress = false } = {}) {
    if (this.closed) throw new Error('ZIP 已关闭');
    const clean = String(name).replace(/\\/g, '/');
    if (!isSafeZipName(clean) || clean.endsWith('/')) throw new Error(`不安全的 ZIP 条目名：${clean}`);
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (raw.length >= 0xffffffff) throw new Error(`文件过大，超出非 ZIP64 上限：${clean}`);
    const out = compress ? zlib.deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);
    const nameBuf = Buffer.from(clean, 'utf8');
    const { time, date } = dosDateTime();
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 flag
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(out.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    const localOffset = this.offset;
    this._write(header);
    this._write(nameBuf);
    this._write(out);
    this.entries.push({ name: clean, nameBuf, method, crc32: crc, compSize: out.length, size: raw.length, localOffset, time, date });
  }

  /** 流式写入大文件（PDF / 数据库快照），内存只占 2MB 缓冲 */
  addFile(name, absPath) {
    if (this.closed) throw new Error('ZIP 已关闭');
    const clean = String(name).replace(/\\/g, '/');
    if (!isSafeZipName(clean) || clean.endsWith('/')) throw new Error(`不安全的 ZIP 条目名：${clean}`);
    const size = fs.statSync(absPath).size;
    if (size >= 0xffffffff) throw new Error(`文件过大，超出非 ZIP64 上限：${clean}`);

    // 第一遍：算 CRC32
    let crcState = 0xffffffff;
    const inFd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
      let pos = 0;
      while (pos < size) {
        const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break;
        crcState = crc32Update(crcState, buf.subarray(0, n));
        pos += n;
      }
    } finally {
      fs.closeSync(inFd);
    }
    const crc = (crcState ^ 0xffffffff) >>> 0;
    const nameBuf = Buffer.from(clean, 'utf8');
    const { time, date } = dosDateTime();
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(size, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);

    const localOffset = this.offset;
    this._write(header);
    this._write(nameBuf);

    // 第二遍：分块拷贝字节
    const readFd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
      let pos = 0;
      while (pos < size) {
        const n = fs.readSync(readFd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) break;
        fs.writeSync(this.fd, buf, 0, n, this.offset);
        this.offset += n;
        pos += n;
      }
    } finally {
      fs.closeSync(readFd);
    }

    this.entries.push({ name: clean, nameBuf, method: 0, crc32: crc, compSize: size, size, localOffset, time, date });
  }

  close() {
    if (this.closed) return { filePath: this.filePath, size: this.offset, count: this.entries.length };
    this.closed = true;
    const cdOffset = this.offset;
    const centralParts = [];
    let cdSize = 0;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(e.time, 12);
      h.writeUInt16LE(e.date, 14);
      h.writeUInt32LE(e.crc32, 16);
      h.writeUInt32LE(e.compSize, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.nameBuf.length, 28);
      h.writeUInt16LE(0, 30); // extra len
      h.writeUInt16LE(0, 32); // comment len
      h.writeUInt16LE(0, 34); // disk start
      h.writeUInt16LE(0, 36); // internal attrs
      h.writeUInt32LE(0, 38); // external attrs
      h.writeUInt32LE(e.localOffset, 42);
      const rec = Buffer.concat([h, e.nameBuf]);
      centralParts.push(rec);
      cdSize += rec.length;
    }
    if (this.entries.length >= 0xffff || cdSize >= 0xffffffff || cdOffset >= 0xffffffff) {
      throw new Error('备份包过大或文件数过多，超出非 ZIP64 格式上限');
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    for (const part of centralParts) this._write(part);
    this._write(eocd);
    fs.closeSync(this.fd);
    this.fd = null;
    return { filePath: this.filePath, size: this.offset, count: this.entries.length };
  }

  abort() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* ignore */ }
      this.fd = null;
    }
    this.closed = true;
    try { fs.rmSync(this.filePath, { force: true }); } catch { /* ignore */ }
  }
}

function requireDirname(p) { return path.dirname(p); }

/** 解析中央目录并做安全校验，返回条目数组 */
export function readZipDirectory(zipPath) {
  const stat = fs.statSync(zipPath);
  const size = stat.size;
  if (size < 22) throw new Error('ZIP 文件太小，不是有效的备份包');
  const tailLen = Math.min(size, 22 + 65535);
  const tail = Buffer.alloc(tailLen);
  const fd = fs.openSync(zipPath, 'r');
  try {
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
  } finally {
    fs.closeSync(fd);
  }
  let eocdPosInTail = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailLen) { eocdPosInTail = i; break; }
    }
  }
  if (eocdPosInTail < 0) throw new Error('找不到 ZIP 结束目录，备份包不完整');
  const diskNo = tail.readUInt16LE(eocdPosInTail + 4);
  const cdDisk = tail.readUInt16LE(eocdPosInTail + 6);
  const count = tail.readUInt16LE(eocdPosInTail + 10);
  const cdSize = tail.readUInt32LE(eocdPosInTail + 12);
  const cdOffset = tail.readUInt32LE(eocdPosInTail + 16);
  if (diskNo !== 0 || cdDisk !== 0 || count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持多卷或 ZIP64 备份包');
  }
  const eocdAbs = size - tailLen + eocdPosInTail;
  if (cdOffset + cdSize > eocdAbs) throw new Error('ZIP 中央目录偏移越界，文件可能已损坏');

  const cdBuf = Buffer.alloc(cdSize);
  const cfd = fs.openSync(zipPath, 'r');
  try {
    fs.readSync(cfd, cdBuf, 0, cdSize, cdOffset);
  } finally {
    fs.closeSync(cfd);
  }
  const entries = [];
  let pos = 0;
  for (let n = 0; n < count; n += 1) {
    if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 中央目录条目损坏');
    }
    const method = cdBuf.readUInt16LE(pos + 10);
    const crc = cdBuf.readUInt32LE(pos + 16);
    const compSize = cdBuf.readUInt32LE(pos + 20);
    const uncompSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const localOffset = cdBuf.readUInt32LE(pos + 42);
    const end = pos + 46 + nameLen + extraLen + commentLen;
    if (end > cdSize) throw new Error('ZIP 条目长度越界');
    const name = cdBuf.toString('utf8', pos + 46, pos + 46 + nameLen);
    if (!isSafeZipName(name)) throw new Error(`ZIP 包含不安全路径：${name}`);
    if (localOffset >= cdOffset) throw new Error(`ZIP 条目偏移异常：${name}`);
    if (!name.endsWith('/')) {
      entries.push({ name, method, crc32: crc, compSize, size: uncompSize, localOffset });
    }
    pos = end;
  }
  return entries;
}

function dataOffsetForEntry(fd, entry) {
  const lh = Buffer.alloc(30);
  fs.readSync(fd, lh, 0, 30, entry.localOffset);
  if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`ZIP 本地头损坏：${entry.name}`);
  const nameLen = lh.readUInt16LE(26);
  const extraLen = lh.readUInt16LE(28);
  return entry.localOffset + 30 + nameLen + extraLen;
}

export function readZipEntryBuffer(zipPath, entry, maxBytes = 32 * 1024 * 1024) {
  if (!entry || entry.size > maxBytes) throw new Error(`ZIP 条目过大（上限 ${maxBytes} 字节）：${entry?.name || ''}`);
  const fd = fs.openSync(zipPath, 'r');
  try {
    const dataStart = dataOffsetForEntry(fd, entry);
    const fileSize = fs.fstatSync(fd).size;
    if (dataStart + entry.compSize > fileSize) throw new Error(`ZIP 条目数据越界：${entry.name}`);
    const raw = Buffer.alloc(entry.compSize);
    let off = 0;
    while (off < entry.compSize) {
      const n = fs.readSync(fd, raw, off, entry.compSize - off, dataStart + off);
      if (!n) throw new Error(`读取 ZIP 条目提前结束：${entry.name}`);
      off += n;
    }
    const out = entry.method === 8
      ? zlib.inflateRawSync(raw, { maxOutputLength: maxBytes })
      : entry.method === 0 ? raw : (() => { throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}`); })();
    if (out.length !== entry.size) throw new Error(`ZIP 解压后长度不符：${entry.name}`);
    if (crc32(out) !== entry.crc32) throw new Error(`ZIP CRC 校验失败：${entry.name}`);
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** 流式提取 method=0 大文件并校验 CRC32；method=8 走有大小上限的缓冲路径 */
export function extractZipEntryToFile(zipPath, entry, destPath, { maxBytes = 4 * 1024 * 1024 * 1024 } = {}) {
  if (!entry || entry.size > maxBytes) throw new Error(`条目解压后超出允许大小：${entry?.name}`);
  fs.mkdirSync(requireDirname(destPath), { recursive: true });
  if (entry.method === 8) {
    try {
      const buf = readZipEntryBuffer(zipPath, entry, Math.min(maxBytes, 512 * 1024 * 1024));
      fs.writeFileSync(destPath, buf);
      return { bytes: buf.length };
    } catch (err) {
      try { fs.rmSync(destPath, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }
  if (entry.method !== 0) throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}：${entry.name}`);

  const inFd = fs.openSync(zipPath, 'r');
  const outFd = fs.openSync(destPath, 'w');
  let crcState = 0xffffffff;
  let written = 0;
  try {
    const dataStart = dataOffsetForEntry(inFd, entry);
    const fileSize = fs.fstatSync(inFd).size;
    if (dataStart + entry.compSize > fileSize) throw new Error(`ZIP 数据越界：${entry.name}`);
    const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
    let off = 0;
    while (off < entry.compSize) {
      const want = Math.min(buf.length, entry.compSize - off);
      const n = fs.readSync(inFd, buf, 0, want, dataStart + off);
      if (!n) throw new Error(`提取 ZIP 条目提前结束：${entry.name}`);
      crcState = crc32Update(crcState, buf.subarray(0, n));
      fs.writeSync(outFd, buf, 0, n, written);
      written += n;
      off += n;
    }
  } catch (err) {
    try { fs.closeSync(inFd); } catch { /* ignore */ }
    try { fs.closeSync(outFd); } catch { /* ignore */ }
    try { fs.rmSync(destPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(inFd);
  fs.closeSync(outFd);
  if (written !== entry.size || (crcState ^ 0xffffffff) >>> 0 !== entry.crc32) {
    try { fs.rmSync(destPath, { force: true }); } catch { /* ignore */ }
    throw new Error(`备份文件完整性校验失败（CRC 不符）：${entry.name}`);
  }
  return { bytes: written };
}

export function sha256File(absPath) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) break;
      h.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}
