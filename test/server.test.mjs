import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Set TRACKER_EXE to run these same tests against the built program.
const TRACKER = process.env.TRACKER_EXE ? [path.resolve(process.env.TRACKER_EXE), ['--no-window']]
  : [process.execPath, ['--no-warnings', path.join(ROOT, 'server.mjs'), '--no-window']];
const prices = JSON.parse(fs.readFileSync(path.join(ROOT, 'prices.json'), 'utf8')).models;
const T = '2026-12-01T10:00:00.000Z';
const line = (type, payload) => JSON.stringify({ timestamp: T, type, payload }) + '\n';
const meta = (id, root = id) => line('session_meta', { id, session_id: root, source: id === root ? 'vscode' : { subagent: {} } });
const turn = (model) => line('turn_context', { model });
const tier = (service_tier) => line('event_msg', { type: 'thread_settings_applied', thread_settings: { service_tier } });
const use = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 });
const rec = (id, thread, root, usage) => line('token_usage_record', { thread_id: thread, session_id: root, response_id: id, usage });
const legacy = (last, total) => line('event_msg', { type: 'token_count', info: { last_token_usage: last, total_token_usage: { total_tokens: total } } });

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close(); await once(s, 'close');
  return port;
}

test('reads, prices and serves usage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tracker-test-'));
  const logs = path.join(dir, 'codex', 'sessions', '2026', '12', '01');
  const archived = path.join(dir, 'codex', 'archived_sessions');
  fs.mkdirSync(logs, { recursive: true }); fs.mkdirSync(archived, { recursive: true });
  const M = 'gpt-6.3-astra';
  const main = path.join(logs, 'rollout-main.jsonl');
  // '{}' is a very short line: these once broke the parser.
  fs.writeFileSync(main, meta('main') + '{}\n' + turn(M) + rec('a', 'main', 'main', use(1000, 400, 100))
    + tier('priority') + rec('b', 'main', 'main', use(1000, 400, 100)) + tier('default') + rec('c', 'main', 'main', use(300000, 200000, 1000)));
  fs.writeFileSync(path.join(logs, 'rollout-copy.jsonl'), meta('main') + turn(M) + rec('a', 'main', 'main', use(1000, 400, 100)));
  fs.writeFileSync(path.join(logs, 'rollout-sub.jsonl'), meta('sub', 'main') + turn('codex-auto-review') + rec('d', 'sub', 'main', use(500, 0, 50)));
  fs.writeFileSync(path.join(logs, 'rollout-new.jsonl'), meta('new') + turn('some-future-model') + rec('e', 'new', 'new', use(10, 0, 5)));
  // A response with no id cannot be counted, and must not stop the rest; one with no time gets the file's.
  const odd = path.join(logs, 'rollout-odd.jsonl'), oddTime = new Date('2026-11-05T08:20:00Z');
  fs.writeFileSync(odd, meta('odd') + turn('timeless-model') + rec(undefined, 'odd', 'odd', use(10, 0, 5)) + rec('g', 'odd', 'odd', use(10, 0, 5)).replace(`"timestamp":"${T}",`, ''));
  fs.utimesSync(odd, oddTime, oddTime);
  fs.writeFileSync(path.join(archived, 'rollout-old.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(
    meta('old') + turn('gpt-5.5') + legacy(use(100, 0, 10), 110) + legacy(use(100, 0, 10), 110) + legacy(use(200, 100, 20), 330))));

  const cc = path.join(dir, 'claude', 'projects', 'shop');
  fs.mkdirSync(path.join(cc, 'chat', 'subagents'), { recursive: true });
  const say = (id, model, usage, extra = {}) => JSON.stringify({ isSidechain: false, message: { id, model, usage }, type: 'assistant', timestamp: T, cwd: '/home/me/shop', sessionId: 'chat', ...extra }) + '\n';
  const cu = (input, read, w5, w1h, output, speed = 'standard') => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: w5 + w1h,
    cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1h }, output_tokens: output, speed });
  fs.writeFileSync(path.join(cc, 'chat.jsonl'), say('m1', 'claude-opus-5-6', cu(10, 1000, 200, 300, 5)) + say('m1', 'claude-opus-5-6', cu(10, 1000, 200, 300, 50))
    + say('m2', 'claude-opus-5-6', cu(10, 1000, 200, 300, 50, 'fast')) + say('m3', '<synthetic>', cu(0, 0, 0, 0, 0))
    + JSON.stringify({ type: 'user', message: { content: '"type":"assistant" "usage":' } }) + '\n'
    + '{"type":"ai-title","aiTitle":"Generated","sessionId":"chat"}\n{"type":"custom-title","customTitle":"My chat","sessionId":"chat"}\n');
  fs.writeFileSync(path.join(cc, 'fork.jsonl'), say('m1', 'claude-opus-5-6', cu(10, 1000, 200, 300, 50), { sessionId: 'fork' }));
  fs.writeFileSync(path.join(cc, 'chat', 'subagents', 'agent-x.jsonl'), say('m4', 'claude-haiku-5-5', cu(10, 0, 120000, 0, 50), { isSidechain: true, agentId: 'x', effort: 'max' }));

  const port = await freePort();
  const child = spawn(...TRACKER, {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), ANTIGRAVITY_HOME: path.join(dir, 'none'), USAGE_TRACKER_DATA: path.join(dir, 'data'), USAGE_TRACKER_SCAN_MS: '200', USAGE_TRACKER_PRICES_URL: 'off' } });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const get = async () => { try { return await (await fetch(`http://localhost:${port}/api/data`)).json(); } catch { return null; } };
  const until = async (ok) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) { const d = await get(); if (d && ok(d)) return d; }
    assert.fail('timed out waiting for the server');
  };
  const d = await until((x) => !x.status.scanning);
  const row = (model, f = () => true) => { const r = d.rows.filter((x) => x.model === model && f(x)); assert.equal(r.length, 1); return r[0]; };
  const cost = (r) => r.cFresh + r.cWrite + r.cCached + r.cOut;
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} should be ${b}`);
  const price = (p, fresh, cached, out) => (fresh * p.input + cached * p.cached + out * p.output) / 1e6;

  await t.test('standard rate, with a repeated response counted once', () => {
    const r = row(M, (x) => !x.long && x.tier === 'default');
    assert.equal(r.n, 1); near(cost(r), price(prices[M].standard, 600, 400, 100));
  });
  await t.test('fast mode', () => near(cost(row(M, (x) => x.tier === 'fast')), prices[M].fastMultiplier * price(prices[M].standard, 600, 400, 100)));
  await t.test('long context', () => near(cost(row(M, (x) => x.long)), price(prices[M].long, 100000, 200000, 1000)));
  await t.test('auto-review is free and belongs to its parent chat', () => {
    const r = row('codex-auto-review'); assert.equal(cost(r), 0); assert.ok(!r.unpriced); assert.equal(r.root, 'main'); assert.equal(r.sub, 1);
  });
  await t.test('unknown models are flagged, not guessed', () => assert.equal(row('some-future-model').unpriced, 1));
  await t.test('older compressed logs, ignoring repeated totals', () => {
    const r = row('gpt-5.5'); assert.equal(r.n, 2); assert.equal(r.input, 300); assert.equal(r.output, 30);
  });
  const opus = prices['claude-opus-5-6'].standard;
  const opusCost = price(opus, 10, 1000, 50) + (200 * opus.cacheWrite + 300 * opus.cacheWrite1h) / 1e6;
  await t.test('Claude Code: repeated and forked responses count once, with 5m and 1h cache writes', () => {
    const r = row('claude-opus-5-6', (x) => x.tier === 'default');
    assert.equal(r.source, 'claude'); assert.equal(r.n, 1); assert.equal(r.output, 50); near(cost(r), opusCost);
  });
  await t.test('Claude Code: fast mode', () => near(cost(row('claude-opus-5-6', (x) => x.tier === 'fast')), 2 * opusCost));
  await t.test('Claude Code: long-prompt rate for Haiku, in a sub-agent', () => {
    const r = row('claude-haiku-5-5'), p = prices['claude-haiku-5-5'].long;
    assert.equal(r.long, 1); assert.equal(r.sub, 1); assert.equal(r.root, 'chat'); near(cost(r), (10 * p.input + 120000 * p.cacheWrite + 50 * p.output) / 1e6);
  });
  await t.test('effort levels', () => { assert.equal(row('claude-haiku-5-5').effort, 'max'); assert.equal(row('gpt-5.5').effort, ''); });
  await t.test('Claude Code: names and folders', () => assert.deepEqual(d.sessions.chat, { title: 'My chat', project: 'shop' }));
  await t.test('Claude Code: placeholder responses are skipped', () => assert.ok(!d.rows.some((r) => r.model === '<synthetic>')));
  await t.test('responses with no id or no time', () => {
    const r = row('timeless-model'); assert.equal(r.n, 1); assert.equal(r.h, Date.parse('2026-11-05T08:00:00Z'));
  });
  await t.test('hours can start at half past, for places like India', async () => {
    const hours = async (q) => new Set((await (await fetch(`http://localhost:${port}/api/data${q}`)).json()).rows.filter((r) => r.model === M).map((r) => new Date(r.h).toISOString().slice(11, 16)));
    assert.deepEqual(await hours('?shift=30'), new Set(['09:30']));
    for (const q of ['', '?shift=0', '?shift=60', '?shift=-5', '?shift=x']) assert.deepEqual(await hours(q), new Set(['10:00']), q);
  });
  await t.test('says which version it is', async () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(d.version, version);
    assert.equal(await (await fetch(`http://localhost:${port}/api/version`)).text(), `Global Usage Tracker ${version}`);
  });
  await t.test('no unreadable logs', () => assert.equal(d.status.errors, 0));
  await t.test('Codex chat names stay while Codex has its database locked', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'codex', 'state_5.sqlite'));
    db.exec("CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT); INSERT INTO threads VALUES('main', 'Named chat', '', '/home/me/shop')");
    const name = async () => (await get()).sessions.main;
    assert.deepEqual(await name(), { title: 'Named chat', project: 'shop' });
    db.exec('BEGIN EXCLUSIVE');
    assert.deepEqual(await name(), { title: 'Named chat', project: 'shop' });
    db.exec('ROLLBACK'); db.close();
  });
  await t.test('picks up lines added to a live log', async () => {
    fs.appendFileSync(main, rec('f', 'main', 'main', use(1000, 400, 100)));
    await until((x) => x.rows.some((r) => r.model === M && !r.long && r.tier === 'default' && r.n === 2));
  });
  await t.test('refuses requests meant for another host', async () => {
    const [res] = await once(http.get({ host: '127.0.0.1', port, path: '/api/data', headers: { host: 'evil.example' } }), 'response');
    res.resume(); assert.equal(res.statusCode, 403);
  });
});

test('upgrades a Codex-only database without losing history, and retries logs that failed before', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tracker-test-'));
  const db = new DatabaseSync(path.join(dir, 'usage.sqlite'));
  db.exec(`CREATE TABLE events(id TEXT PRIMARY KEY, ts INTEGER, root TEXT, thread TEXT, sub INTEGER, model TEXT, effort TEXT, tier TEXT,
    input INTEGER, cached INTEGER, cache_write INTEGER, output INTEGER, reasoning INTEGER) WITHOUT ROWID;
    INSERT INTO events VALUES('old', 1, 'r', 'r', 0, 'gpt-6.3-astra', '', 'priority', 1000, 400, 0, 100, 0);`);
  const home = path.join(dir, 'codex'), log = path.join(home, 'sessions', 'rollout-busy.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, meta('busy') + turn('gpt-5.5') + rec('busy', 'busy', 'busy', use(100, 0, 10)));
  const s = fs.statSync(log);
  db.exec('CREATE TABLE files(path TEXT PRIMARY KEY, size INTEGER, mtime REAL, offset INTEGER, state TEXT, error TEXT)');
  db.prepare('INSERT INTO files VALUES(?,?,?,0,?,?)').run(log, s.size, s.mtimeMs, 'null', 'EBUSY');
  db.close();
  const port = await freePort(), none = path.join(dir, 'none');
  const child = spawn(...TRACKER, { stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), CODEX_HOME: home, CLAUDE_CONFIG_DIR: none, ANTIGRAVITY_HOME: none, USAGE_TRACKER_DATA: dir, USAGE_TRACKER_PRICES_URL: 'off' } });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  let d;
  for (const end = Date.now() + 10_000; (!d || d.status.scanning) && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) d = await fetch(`http://localhost:${port}/api/data`).then((r) => r.json()).catch(() => null);
  const [old, busy] = d.rows.sort((a, b) => a.h - b.h);
  assert.equal(d.rows.length, 2); assert.equal(old.source, 'codex'); assert.equal(old.tier, 'fast'); assert.equal(old.input, 1000);
  assert.equal(busy.input, 100); assert.equal(d.status.errors, 0);
});
