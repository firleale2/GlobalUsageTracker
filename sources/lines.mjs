import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** Lists log files under a folder. Missing folders give an empty list. */
export function listLogs(base, pattern) {
  if (!fs.existsSync(base)) return [];
  const out = [];
  for (const e of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !pattern.test(e.name)) continue;
    const file = path.join(e.parentPath, e.name);
    try { const s = fs.statSync(file); out.push({ file, size: s.size, mtime: s.mtimeMs }); } catch { /* moved while listing */ }
  }
  return out;
}

/** Calls onLine with each complete line (as a Buffer) from offset on. Returns the offset after the last one. */
export async function eachLine(file, offset, onLine) {
  let consumed = offset, parts = [];
  let stream = fs.createReadStream(file, { start: offset, highWaterMark: 1 << 20 });
  if (file.endsWith('.zst')) {
    const src = stream;
    stream = src.pipe(zlib.createZstdDecompress());
    src.on('error', (e) => stream.destroy(e));
  }
  for await (const chunk of stream) {
    let from = 0, nl;
    while ((nl = chunk.indexOf(10, from)) !== -1) {
      const piece = chunk.subarray(from, nl);
      const line = parts.length ? Buffer.concat([...parts, piece]) : piece;
      parts = [];
      consumed += line.length + 1;
      onLine(line);
      from = nl + 1;
    }
    if (from < chunk.length) parts.push(Buffer.from(chunk.subarray(from)));
  }
  return consumed;
}

export const lineStart = (buf) => buf.toString('latin1', 0, Math.min(200, buf.length));
export const folderName = (dir) => (dir ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';
