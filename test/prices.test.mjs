import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { check } from '../prices.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// The program uses a prices.json next to it before any other, so it is tested away from the one in this folder.
const away = process.env.TRACKER_EXE && fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tracker-test-'));
if (away) { fs.copyFileSync(process.env.TRACKER_EXE, path.join(away, 'tracker.exe')); after(() => fs.rmSync(away, { recursive: true, force: true, maxRetries: 5 })); }
const TRACKER = away ? [path.join(away, 'tracker.exe'), ['--no-window']]
  : [process.execPath, ['--no-warnings', path.join(ROOT, 'server.mjs'), '--no-window']];
const builtIn = fs.readFileSync(path.join(ROOT, 'prices.json'), 'utf8');
const MODEL = 'gpt-5.5', usual = JSON.parse(builtIn).models[MODEL].standard.input;
// A copy of the real list, with changes.
const list = (change) => { const l = JSON.parse(builtIn); change(l); return JSON.stringify(l); };
const priced = (updated, input) => list((l) => { l.updated = updated; l.models[MODEL].standard.input = input; });

test('prices.json can be used by every copy of the app', () => {
  // Pushing this file changes the prices for everyone, so it has to be right.
  const l = check(builtIn);
  for (const s of l.sources) assert.ok(l.updated.slice(0, 10) >= s.checked, `"updated" must not be older than when ${s.name} was checked, or apps will not pick up the change`);
});

test('unusable price lists are refused', () => {
  const bad = { 'not JSON': '<html>', 'a newer format': list((l) => { l.format = 2; }), 'no date': list((l) => { delete l.updated; }), 'no models': list((l) => { l.models = {}; }),
    'a missing price': list((l) => { delete l.models[MODEL].standard.output; }), 'a price as text': list((l) => { l.models[MODEL].standard.input = '5'; }), 'a negative price': list((l) => { l.models[MODEL].long.input = -1; }),
    'no threshold': list((l) => { delete l.models[MODEL].longThreshold; }), 'a link that is not a web page': list((l) => { l.sources[0].url = 'javascript:alert(1)'; }) };
  for (const [name, text] of Object.entries(bad)) assert.throws(() => check(text), undefined, name);
});

// Starts the tracker with one request of a million new input tokens (so its cost is the price), and returns that cost.
async function costWith(t, { online, status = 200, saved, own }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tracker-test-')), data = path.join(dir, 'data'), logs = path.join(dir, 'codex', 'sessions');
  fs.mkdirSync(data); fs.mkdirSync(logs, { recursive: true });
  const usage = { input_tokens: 100_000, output_tokens: 0 };
  const line = (type, payload) => JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type, payload }) + '\n';
  fs.writeFileSync(path.join(logs, 'a.jsonl'), Array.from({ length: 10 }, (_, i) => line('token_usage_record', { thread_id: 'a', session_id: 'a', response_id: `r${i}`, model: MODEL, usage })).join(''));
  if (saved) fs.writeFileSync(path.join(data, 'prices-online.json'), saved);
  if (own) fs.writeFileSync(path.join(data, 'prices.json'), own);
  let asked = 0;
  const web = http.createServer((req, res) => { asked++; res.writeHead(status).end(online); }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close(); await once(probe, 'close');
  const none = path.join(dir, 'none'), url = online === undefined ? 'http://127.0.0.1:9/' : `http://127.0.0.1:${web.address().port}/prices.json`;
  const child = spawn(...TRACKER, { stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, PORT: String(port), CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: none, ANTIGRAVITY_HOME: none, USAGE_TRACKER_DATA: data, USAGE_TRACKER_PRICES_URL: url } });
  t.after(async () => { web.close(); if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  let cost, calm = 0;
  for (const end = Date.now() + 15_000; Date.now() < end && calm < 5; await new Promise((r) => setTimeout(r, 100))) {
    const d = await fetch(`http://localhost:${port}/api/data`).then((r) => r.json()).catch(() => null);
    if (!d || d.status.scanning || (online !== undefined && !asked)) continue;
    const now = d.rows.reduce((s, r) => s + r.cFresh, 0); // settled once it has stayed the same for a while
    calm = now === cost ? calm + 1 : 0; cost = now;
  }
  assert.ok(calm >= 5, 'the tracker did not start');
  return { cost: +cost.toFixed(6), kept: fs.existsSync(path.join(data, 'prices-online.json')) };
}

test('fetched prices', { concurrency: 4 }, async (t) => {
  const cases = {
    'newer prices are used and kept': [{ online: priced('2099-01-01', 77) }, { cost: 77, kept: true }],
    'a time tells two lists from one day apart': [{ online: priced(JSON.parse(builtIn).updated.slice(0, 10) + 'T23:59', 78) }, { cost: 78, kept: true }],
    'older prices are not used': [{ online: priced('2020-01-01', 77) }, { cost: usual, kept: true }],
    'a broken list is ignored': [{ online: '{"format":1' }, { cost: usual, kept: false }],
    'an error page is ignored': [{ online: priced('2099-01-01', 77), status: 500 }, { cost: usual, kept: false }],
    'a huge file is ignored': [{ online: priced('2099-01-01', 77) + ' '.repeat(2 << 20) }, { cost: usual, kept: false }],
    'offline, the last fetched prices still count': [{ saved: priced('2099-01-01', 79) }, { cost: 79, kept: true }],
    'a damaged saved list is ignored': [{ saved: priced('2099-01-01', 'x') }, { cost: usual, kept: true }],
    'your own prices.json comes first': [{ online: priced('2099-01-01', 77), own: list((l) => { delete l.format; l.models[MODEL].standard.input = 3; }) }, { cost: 3, kept: true }],
  };
  await Promise.all(Object.entries(cases).map(([name, [setup, want]]) => t.test(name, async (t) => assert.deepEqual(await costWith(t, setup), want))));
});
