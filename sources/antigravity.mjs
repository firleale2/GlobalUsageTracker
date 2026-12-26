// Google Antigravity usage: reads the token counts in its local conversation databases, never writes to them.
// Rows hold protobuf blobs. Field numbers below come from the definitions inside Antigravity's own language server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const label = 'Antigravity';

const SUMMARIES = 'conversation_summaries.db';
const UNFINISHED = new Set([1, 2, 8, 11]); // pending, running, generating, queued

export function defaultRoot() {
  return process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');
}

const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };

// The database plus its write-ahead log, where new rows appear first.
function measure(file) {
  const db = stat(file), wal = stat(file + '-wal');
  return db && { size: db.size + (wal?.size ?? 0), mtime: Math.max(db.mtimeMs, wal?.mtimeMs ?? 0), wal: wal?.size ?? 0 };
}

/** One entry per conversation, plus the summaries database, which only supplies chat titles. */
export function listFiles(root) {
  const dir = path.join(root, 'conversations');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.db')); } catch { /* not installed */ }
  return [...names.map((n) => path.join(dir, n)), path.join(root, SUMMARIES)].flatMap((file) => {
    const m = measure(file);
    return m ? [{ file, size: m.size, mtime: m.mtime }] : [];
  });
}

/* ---------- protobuf ---------- */

function decode(buf) {
  const out = {};
  let p = 0;
  const varint = () => {
    let v = 0, scale = 1, c;
    do {
      if (p >= buf.length) throw new Error('truncated data');
      c = buf[p++]; v += (c & 127) * scale; scale *= 128;
    } while (c > 127);
    return v;
  };
  while (p < buf.length) {
    const key = varint(), wire = key % 8, field = Math.floor(key / 8);
    let v;
    if (wire === 0) v = varint();
    else {
      const len = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (len < 0 || p + len > buf.length) throw new Error('unexpected data');
      v = buf.subarray(p, p += len);
    }
    (out[field] ??= []).push(v);
  }
  return out;
}

const text = (v) => (v?.[0] instanceof Uint8Array ? Buffer.from(v[0]).toString('utf8') : '');
const num = (v) => (typeof v?.[0] === 'number' ? v[0] : 0);
const sub = (v) => (v?.[0] instanceof Uint8Array ? decode(v[0]) : null);
const time = (v) => { const t = sub(v); return t ? num(t[1]) * 1000 + Math.floor(num(t[2]) / 1e6) : 0; };

function firstIndex(v) { // repeated uint32, packed or not
  if (!(v?.[0] instanceof Uint8Array)) return v?.[0];
  let n = 0, scale = 1;
  for (const c of v[0]) { n += (c & 127) * scale; scale *= 128; if (c < 128) return n; }
}

/* ---------- models ---------- */

// "gemini-4-hydrogen-tiered-high" is gemini-4-hydrogen at high effort.
const LEVEL = /(?:-tiered)?-(extra-low|minimal|low|medium|high|xhigh|max)$/;
function modelInfo(served, display) {
  const level = served.match(LEVEL)?.[1] ?? display.match(/\(([^)]+)\)\s*$/)?.[1].toLowerCase() ?? '';
  return { model: served.replace(LEVEL, ''), effort: level };
}

/* ---------- databases ---------- */

// Opening these databases normally can create or change files beside them. With no write-ahead log the file is
// opened as immutable, which touches nothing; otherwise a temporary copy is read.
async function readDb(file, read) {
  const { DatabaseSync } = await import('node:sqlite');
  for (let tries = 0; ; tries++) {
    const before = measure(file);
    if (!before) throw new Error('file is missing');
    const same = () => { const m = measure(file); return m && m.size === before.size && m.mtime === before.mtime && m.wal === before.wal; };
    let dir, db, result, failure;
    try {
      let from = file;
      if (before.wal) {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-usage-'));
        from = path.join(dir, 'copy.db');
        fs.copyFileSync(file, from);
        fs.copyFileSync(file + '-wal', from + '-wal');
      }
      if (!dir || same()) {
        const url = pathToFileURL(from);
        if (!dir) url.search = '?immutable=1';
        db = new DatabaseSync(url, { readOnly: true });
        result = read(db);
      }
    } catch (e) { failure = e; }
    finally {
      try { db?.close(); } catch { /* never opened */ }
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    if (result !== undefined && (dir || same())) return result;
    if (failure && same()) throw failure;
    if (tries === 2) throw failure ?? new Error('file kept changing while it was read');
  }
}

function readTitles(db) {
  const titles = {};
  for (const r of db.prepare('SELECT conversation_id id, title, workspace_uris uris FROM conversation_summaries').all()) {
    let project = '';
    try { project = decodeURIComponent(JSON.parse(r.uris)[0]).split(/[\\/]/).filter(Boolean).pop() ?? ''; } catch { /* no workspace */ }
    titles[r.id] = { title: (r.title ?? '').replace(/\s+/g, ' ').trim(), project };
  }
  return titles;
}

function readConversation(db, thread) {
  let bad = 0;
  const attempt = (f) => { try { return f(); } catch { bad++; return null; } };
  const meta = attempt(() => sub([db.prepare('SELECT data FROM trajectory_metadata_blob').get()?.data])) ?? {};
  const root = text(meta[6]) || text(meta[5]) || thread;
  const born = attempt(() => time(meta[2])) || 0;

  // Planner replies are in both tables. Context compactions are only in steps, so both are read and joined on response id.
  const found = new Map(), unfinished = new Set(), stepTime = new Map(), models = new Map();
  const add = (usage, ts, modelNo, info) => {
    const id = usage && (text(usage[11]) || text(usage[7]));
    if (!id) return; // a failed attempt: nothing was counted
    const old = found.get(id);
    found.set(id, { usage: old?.usage ?? usage, ts: old?.ts || ts, modelNo: old?.modelNo || modelNo, info: old?.info ?? info });
  };
  // Each attempt is also logged on its own, without a model number. The successful one repeats the main record.
  const addAttempts = (list, ...rest) => { for (const r of list ?? []) add(sub(decode(r)[2]), ...rest); };

  for (const s of db.prepare('SELECT idx, status, metadata FROM steps ORDER BY idx').all()) attempt(() => {
    if (!s.metadata) return;
    const m = decode(s.metadata), ts = time(m[1]), usage = sub(m[9]);
    stepTime.set(s.idx, ts);
    if (usage && UNFINISHED.has(s.status)) unfinished.add(text(usage[11]) || text(usage[7]));
    const modelNo = num(usage?.[1]) || num(m[11]);
    add(usage, ts, modelNo);
    addAttempts(m[28], ts, modelNo);
  });
  for (const g of db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all()) attempt(() => {
    const m = decode(g.data), chat = sub(m[1]);
    if (!chat) return;
    const served = text(chat[19]);
    const info = served ? modelInfo(served, text(chat[21])) : undefined;
    if (info) models.set(num(chat[3]), info);
    const ts = stepTime.get(firstIndex(m[2])) || time(sub(chat[9])?.[4]);
    add(sub(chat[4]), ts, num(chat[3]), info);
    addAttempts(chat[17], ts, num(chat[3]), info);
  });

  const events = [];
  for (const [id, { usage: u, ts, modelNo, info }] of found) {
    const cached = num(u[5]), write = num(u[4]), input = num(u[2]) + cached + write, output = num(u[3]);
    if (unfinished.has(id) || !(input + output)) continue;
    // A compaction has only a model number; other replies in the same chat give its name.
    const { model, effort } = info ?? models.get(modelNo) ?? { model: `antigravity-model-${modelNo}`, effort: '' };
    events.push({ id: `ag:${id}`, ts: ts || born, root, thread, sub: root === thread ? 0 : 1, model, effort, tier: 'default',
      input, cached, write, output, reasoning: num(u[9]) });
  }
  return { events, bad };
}

export async function parseFile({ file }) {
  try {
    if (path.basename(file) === SUMMARIES) return { events: [], titles: await readDb(file, readTitles), error: null };
    const { events, bad } = await readDb(file, (db) => readConversation(db, path.basename(file, '.db')));
    return { events, titles: {}, error: bad ? `${bad} unreadable rows` : null };
  } catch (e) { return { events: [], titles: {}, error: e.message }; }
}
