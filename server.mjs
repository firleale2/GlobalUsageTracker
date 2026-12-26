// Global Usage Tracker: reads the local logs of coding agents and never writes to them.
// It only goes online to ask GitHub for the newest prices (prices.mjs) and, in the page, the newest version number.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import * as prices from './prices.mjs';
import * as codex from './sources/codex.mjs';
import * as claude from './sources/claude.mjs';
import * as antigravity from './sources/antigravity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCES = { codex, claude, antigravity };
const DATA = process.env.USAGE_TRACKER_DATA || path.join(HERE, 'data');
const SCAN_MS = Number(process.env.USAGE_TRACKER_SCAN_MS) || 10_000;
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).version;

if (!isMainThread) {
  parentPort.on('message', async (job) => parentPort.postMessage({ job, ...(await SOURCES[job.source].parseFile(job)) }));
} else {
  await main();
}

/* ---------- app ---------- */

async function main() {
  const { DatabaseSync } = await import('node:sqlite');
  const PORT = Number(process.env.PORT) || 4788;
  const URL_ = `http://localhost:${PORT}/`;
  const noWindow = process.argv.includes('--no-window');

  const clients = new Set();
  const status = { scanning: true, done: 0, total: 0, files: 0, errors: 0, updated: null, found: [], problem: null };

  /* If it is already running, just show another window. */
  const server = http.createServer(handle);
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`Port ${PORT} is in use, so the tracker is probably already running. Opening it.`);
      if (!noWindow) openWindow();
      setTimeout(() => process.exit(0), 500);
    } else throw e;
  });
  await new Promise((ok) => server.listen(PORT, '127.0.0.1', ok));

  fs.mkdirSync(DATA, { recursive: true });
  const db = new DatabaseSync(path.join(DATA, 'usage.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, ts INTEGER, root TEXT, thread TEXT, sub INTEGER, model TEXT, effort TEXT,
      tier TEXT, input INTEGER, cached INTEGER, cache_write INTEGER, output INTEGER, reasoning INTEGER) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, size INTEGER, mtime REAL, offset INTEGER, state TEXT, error TEXT);
    CREATE TABLE IF NOT EXISTS titles(id TEXT PRIMARY KEY, title TEXT, aiTitle TEXT, project TEXT);
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);`);
  if (db.prepare('PRAGMA user_version').get().user_version < 1) {
    // Version 1 added more apps than Codex. Existing history is kept.
    db.exec(`BEGIN; ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'codex'; ALTER TABLE events ADD COLUMN write1h INTEGER NOT NULL DEFAULT 0;
      UPDATE events SET tier='fast' WHERE tier='priority'; PRAGMA user_version=1; COMMIT;`);
  }
  // A response can be logged more than once; keep the most complete copy.
  const putEvent = db.prepare(`INSERT INTO events(id,ts,root,thread,sub,model,effort,tier,input,cached,cache_write,output,reasoning,source,write1h)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET input=excluded.input, cached=excluded.cached, cache_write=excluded.cache_write,
    write1h=excluded.write1h, output=excluded.output, reasoning=excluded.reasoning WHERE excluded.output > events.output`);
  const putTitle = db.prepare(`INSERT INTO titles VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=coalesce(excluded.title,title),
    aiTitle=coalesce(excluded.aiTitle,aiTitle), project=coalesce(nullif(project,''),excluded.project)`);
  const putFile = db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)');
  const putMeta = db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)');
  const known = new Map(db.prepare('SELECT * FROM files').all().map((r) => [r.path, r]));
  let limit = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='limit'").get()?.value ?? 'null');

  console.log(`Global Usage Tracker running at ${URL_}`);
  if (!noWindow) openWindow();

  /* Close with the window: exit once nobody has been connected for a while. */
  let idleSince = Date.now();
  if (!noWindow) setInterval(() => {
    if (clients.size) idleSince = Date.now();
    else if (!status.scanning && Date.now() - idleSince > 30_000) process.exit(0);
  }, 5000);

  /* ---------- scanning ---------- */

  async function scan(first) {
    const logs = [];
    status.found = [];
    for (const [source, src] of Object.entries(SOURCES)) {
      const files = src.listFiles(src.defaultRoot());
      if (files.length) status.found.push(source);
      for (const l of files) logs.push({ source, ...l });
    }
    const jobs = [];
    for (const { source, file, size, mtime } of logs) {
      const k = known.get(file);
      // A log that could not be read may only have been busy, so each launch tries it again.
      if (k && k.size === size && k.mtime === mtime && !(first && k.error)) continue;
      const resume = k && !k.error && SOURCES[source].canResume?.(file) && size >= k.offset;
      jobs.push({ source, file, size, mtime, offset: resume ? k.offset : 0, state: resume ? JSON.parse(k.state) : null });
    }
    status.files = logs.length;
    let added = 0;
    if (jobs.length) {
      jobs.sort((a, b) => (b.size - b.offset) - (a.size - a.offset));
      status.done = 0; status.total = jobs.length;
      const save = (r) => {
        db.exec('BEGIN');
        try {
          // Without a time of its own, a request gets the time its log was last written.
          for (const e of r.events) added += Number(putEvent.run(e.id, e.ts || Math.round(r.job.mtime), e.root, e.thread, e.sub, e.model, e.effort, e.tier,
            e.input, e.cached, e.write, e.output, e.reasoning, r.job.source, e.write1h ?? 0).changes);
          for (const [id, t] of Object.entries(r.titles ?? {})) putTitle.run(id, t.title ?? null, t.aiTitle ?? null, t.project ?? null);
          if (r.limit && r.limit.ts > (limit?.ts ?? 0)) { limit = r.limit; putMeta.run('limit', JSON.stringify(limit)); }
          const row = { path: r.job.file, size: r.job.size, mtime: r.job.mtime, offset: r.offset ?? 0, state: JSON.stringify(r.state ?? null), error: r.error ?? null };
          putFile.run(row.path, row.size, row.mtime, row.offset, row.state, row.error);
          db.exec('COMMIT');
          known.set(row.path, row);
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        status.done++;
      };
      if (jobs.length <= 6 && jobs.every((j) => j.size - j.offset < 50e6 && SOURCES[j.source].canResume?.(j.file))) {
        for (const job of jobs) save({ job, ...(await SOURCES[job.source].parseFile(job)) });
      } else {
        const n = Math.min(jobs.length, 8, Math.max(1, Math.floor(os.availableParallelism() / 2)));
        await Promise.all(Array.from({ length: n }, () => new Promise((ok, fail) => {
          const w = new Worker(fileURLToPath(import.meta.url));
          const next = () => { const j = jobs.shift(); if (j) w.postMessage(j); else { w.terminate(); ok(); } };
          const stop = (e) => { jobs.length = 0; w.terminate(); fail(e); };
          w.on('error', stop);
          w.on('message', (r) => { try { save(r); next(); } catch (e) { stop(e); } });
          next();
        })));
      }
    }
    status.errors = logs.filter((l) => known.get(l.file)?.error).length;
    status.updated = Date.now();
    return added;
  }

  const say = (type) => { const m = `data: ${JSON.stringify({ type, status })}\n\n`; for (const c of clients) c.write(m); };
  (async function loop() {
    const tick = setInterval(() => status.scanning && say('progress'), 500);
    for (;;) {
      try {
        const news = status.scanning || status.problem, added = await scan(status.scanning);
        status.scanning = false; status.problem = null;
        if (news || added) say('data');
      } catch (e) { console.error(e); status.scanning = false; status.problem = e.message; say('progress'); }
      clearInterval(tick);
      await new Promise((r) => setTimeout(r, SCAN_MS));
    }
  })();

  prices.refresh(DATA).then((changed) => { if (changed && !status.scanning) say('data'); });

  /* ---------- data for the page ---------- */

  async function sessionNames() {
    const names = {};
    for (const t of db.prepare('SELECT * FROM titles').all()) names[t.id] = { title: t.title ?? t.aiTitle ?? '', project: t.project ?? '' };
    for (const src of Object.values(SOURCES)) if (src.readTitles) Object.assign(names, await src.readTitles(src.defaultRoot()));
    return names;
  }

  // shift is how many minutes past the hour local hours start at in UTC terms (30 in India), so days split at local midnight.
  async function payload(shift) {
    const list = prices.load(DATA);
    const ms = Number.isInteger(shift) && shift > 0 && shift < 60 ? shift * 60_000 : 0;
    // A request is priced at the long-context rate when its input is over its model's threshold.
    const steps = Object.entries(list.models).filter(([, p]) => p.long);
    const isLong = steps.length ? `CASE model ${steps.map(() => 'WHEN ? THEN input>?').join(' ')} ELSE 0 END` : '0';
    const rows = db.prepare(`SELECT (ts+${ms})/3600000*3600000-${ms} h, source, root, sub, model, tier, coalesce(effort,'') effort, ${isLong} long, count(*) n, sum(input) input, sum(cached) cached,
      sum(cache_write) write, sum(write1h) write1h, sum(output) output, sum(reasoning) reasoning FROM events GROUP BY 1,2,3,4,5,6,7,8`)
      .all(...steps.flatMap(([m, p]) => [m, p.longThreshold]));
    const names = await sessionNames(), sessions = {};
    for (const r of rows) {
      const p = list.models[r.model];
      sessions[r.root] ??= names[r.root] ?? { title: '', project: '' };
      r.cFresh = r.cWrite = r.cCached = r.cOut = 0;
      if (!p) { r.unpriced = 1; continue; }
      const rate = r.long ? p.long : p.standard;
      const mult = (r.tier === 'fast' ? p.fastMultiplier ?? 1 : 1) / 1e6;
      const write = rate.cacheWrite ?? rate.input * 1.25;
      r.cFresh = Math.max(0, r.input - r.cached - r.write) * rate.input * mult;
      r.cWrite = ((r.write - r.write1h) * write + r.write1h * (rate.cacheWrite1h ?? write)) * mult;
      r.cCached = r.cached * rate.cached * mult;
      r.cOut = r.output * rate.output * mult;
    }
    return { version: VERSION, rows, sessions, limit, status, sources: Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, s.label])),
      free: Object.keys(list.models).filter((m) => list.models[m].free), prices: list.sources };
  }

  async function handle(req, res) {
    // Only answer this machine's own page (blocks other sites from reading your data).
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host ?? '')) { res.writeHead(403).end(); return; }
    const url = req.url.split('?')[0];
    if (url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(`data: ${JSON.stringify({ type: 'progress', status })}\n\n`);
      clients.add(res); req.on('close', () => clients.delete(res));
    } else if (url === '/api/data') {
      try {
        const body = JSON.stringify(await payload(Number(new URLSearchParams(req.url.split('?')[1]).get('shift'))));
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
      } catch (e) { res.writeHead(500, { 'content-type': 'text/plain' }).end(e.message); }
    } else if (url === '/api/version') {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(`Global Usage Tracker ${VERSION}`);
    } else if (url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(HERE, 'public', 'index.html')));
    } else res.writeHead(404).end();
  }

  function openWindow() {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const exe = pf.flatMap((d) => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')]).find((f) => fs.existsSync(f));
    if (exe) spawn(exe, [`--app=${URL_}`, '--window-size=1180,900'], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', URL_], { stdio: 'ignore' });
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [URL_], { stdio: 'ignore' })
      .on('error', () => console.log(`Open ${URL_} in your browser.`));
  }
}
