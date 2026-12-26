// Checks that the built program gives exactly the same figures as server.mjs. Runs only when TRACKER_EXE is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const EXE = process.env.TRACKER_EXE && path.resolve(process.env.TRACKER_EXE);

test('the program and server.mjs agree', { skip: !EXE && 'TRACKER_EXE is not set' }, async (t) => {
  const { demo } = await import('../scripts/demo-data.mjs');
  // Leave one chat open in write-ahead mode, as Antigravity does while it is in use.
  const chats = path.join(demo.dir, 'antigravity', 'conversations');
  const live = new DatabaseSync(path.join(chats, fs.readdirSync(chats)[0]));
  live.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE steps SET status=8 WHERE idx=0;');
  const children = [];
  t.after(async () => {
    live.close();
    for (const c of children) if (c.exitCode === null) { c.kill(); await once(c, 'exit'); }
    fs.rmSync(demo.dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const run = async (cmd, args, name) => {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    probe.close(); await once(probe, 'close');
    children.push(spawn(cmd, [...args, '--no-window'], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...demo.env, PORT: String(port), USAGE_TRACKER_DATA: path.join(demo.dir, name) } }));
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const d = await fetch(`http://localhost:${port}/api/data`).then((r) => r.json()).catch(() => null);
      if (d && !d.status.scanning) return d;
    }
    assert.fail(`${name} did not start`);
  };
  const [ours, theirs] = await Promise.all([run(EXE, [], 'program'), run(process.execPath, ['--no-warnings', fileURLToPath(new URL('../server.mjs', import.meta.url))], 'node')]);
  assert.ok(ours.rows.length > 100);
  assert.deepEqual(new Set(ours.rows.map((r) => r.source)), new Set(['codex', 'claude', 'antigravity']));
  for (const d of [ours, theirs]) { assert.equal(d.status.errors, 0); delete d.status; for (const r of d.rows) for (const k of ['cFresh', 'cWrite', 'cCached', 'cOut']) r[k] = +r[k].toFixed(9); }
  assert.deepEqual(ours, theirs);
});
