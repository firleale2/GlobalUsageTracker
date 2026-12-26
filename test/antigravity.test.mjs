import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultRoot, listFiles, parseFile } from '../sources/antigravity.mjs';

/* A tiny protobuf writer: { field: number | string | Buffer | nested object | array of those }. */
const varint = (n) => { const b = []; do { b.push(n % 128 + (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.from(b); };
const pb = (o) => Buffer.concat(Object.entries(o).flatMap(([f, v]) => (Array.isArray(v) ? v : [v]).map((x) => {
  if (typeof x === 'number') return Buffer.concat([varint(f * 8), varint(x)]);
  const b = Buffer.isBuffer(x) ? x : typeof x === 'string' ? Buffer.from(x) : pb(x);
  return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]);
})));

const T = 1_796_000_000; // seconds
const use = (id, model, fresh, cached, thinking, reply) => ({ 1: model, 2: fresh, 3: thinking + reply, 5: cached, 7: id, 9: thinking, 10: reply, 11: id });
const step = (usage, at, extra = {}) => pb({ 1: { 1: T + at, 2: 500_000_000 }, ...(usage && { 9: usage }), ...extra });
const gen = (usage, stepIdx, model, name, display) => pb({ 2: varint(stepIdx), 1: { 3: model, 4: usage, 17: { 2: usage }, ...(name && { 19: name }), 21: display } });

function conversation(dir, id, { root = id, steps = [], gens = [] }) {
  const file = path.join(dir, 'conversations', `${id}.db`), db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB);`);
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES('main',?)").run(pb({ 2: { 1: T }, ...(root !== id && { 5: root }), 6: root }));
  steps.forEach(([type, status, metadata], i) => db.prepare('INSERT INTO steps VALUES(?,?,?,?)').run(i, type, status, metadata));
  gens.forEach((data, i) => db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(i, data));
  return { file, db };
}

test('reads Antigravity usage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-test-'));
  fs.mkdirSync(path.join(dir, 'conversations'));
  const open = [];
  t.after(() => { open.forEach((d) => d.close()); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

  const a = use('a', 1532, 100, 900, 30, 20), b = use('b', 1530, 50, 0, 0, 5), compact = use('c', 1532, 10, 5000, 1, 99);
  const main = conversation(dir, 'main', {
    steps: [[14, 3, step(null, 0)], [15, 3, step(a, 1)], [23, 3, step(compact, 2, { 28: { 2: { ...compact, 1: 0 } } })], [15, 5, step(b, 3)], [15, 8, step(use('partial', 1532, 7, 0, 0, 1), 4)]],
    gens: [gen(a, 1, 1532, 'gemini-4-neon', 'Gemini 4 Neon (High)'), gen(b, 3, 1530, 'gemini-4-hydrogen-tiered-medium', 'Gemini 4 Hydrogen (Medium)'),
      gen({ 1: 1532 }, 4, 1532, '', 'Gemini 4 Neon (High)')], // a failed request has no id or counts
  });
  main.db.close(); // merges the write-ahead log and removes it
  const child = conversation(dir, 'child', { root: 'main', steps: [[23, 3, step(use('d', 1999, 1, 2, 0, 3), 9)]] });
  open.push(child.db); // still in use: its rows are only in the write-ahead log

  const sum = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  sum.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT)');
  sum.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run('main', 'A  chat', '["file:///c:/work/My%20App"]');
  sum.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run('child', '', '');
  sum.close();

  const everything = async () => {
    const all = { events: [], titles: {}, errors: [] };
    for (const f of listFiles(dir)) {
      const r = await parseFile(f);
      all.events.push(...r.events); Object.assign(all.titles, r.titles); if (r.error) all.errors.push(r.error);
    }
    return all;
  };
  const before = fs.readdirSync(path.join(dir, 'conversations')).sort();
  const r = await everything(), ev = Object.fromEntries(r.events.map((e) => [e.id, e]));

  await t.test('counts each finished request once and skips failed or partial ones', () => {
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.events.map((e) => e.id).sort(), ['ag:a', 'ag:b', 'ag:c', 'ag:d']);
  });
  await t.test('input includes cached tokens and output includes thinking', () => assert.deepEqual(ev['ag:a'], {
    id: 'ag:a', ts: (T + 1) * 1000 + 500, root: 'main', thread: 'main', sub: 0, model: 'gemini-4-neon', effort: 'high', tier: 'default',
    input: 1000, cached: 900, write: 0, output: 50, reasoning: 30 }));
  await t.test('effort is split from the served model name', () => {
    assert.equal(ev['ag:b'].model, 'gemini-4-hydrogen'); assert.equal(ev['ag:b'].effort, 'medium');
  });
  await t.test('compactions count and take their model name from the chat', () => {
    assert.equal(ev['ag:c'].model, 'gemini-4-neon'); assert.equal(ev['ag:c'].input, 5010);
  });
  await t.test('subagents belong to their parent, and unnamed models are not guessed', () => {
    assert.equal(ev['ag:d'].root, 'main'); assert.equal(ev['ag:d'].thread, 'child'); assert.equal(ev['ag:d'].sub, 1);
    assert.equal(ev['ag:d'].model, 'antigravity-model-1999');
  });
  await t.test('titles and projects', () => assert.deepEqual(r.titles, { main: { title: 'A chat', project: 'My App' }, child: { title: '', project: '' } }));
  await t.test('leaves the data folder as it was', () => assert.deepEqual(fs.readdirSync(path.join(dir, 'conversations')).sort(), before));
  await t.test('sees rows added to a chat in use', async () => {
    const size = () => listFiles(dir).find((f) => f.file === child.file).size, old = size();
    child.db.prepare('INSERT INTO steps VALUES(1,15,3,?)').run(step(use('e', 1999, 1, 0, 0, 1), 10));
    assert.ok(size() > old);
    assert.equal((await parseFile({ file: child.file })).events.length, 2);
  });
  await t.test('reports unreadable files instead of throwing', async () => {
    const file = path.join(dir, 'conversations', 'broken.db');
    fs.writeFileSync(file, 'not a database');
    const x = await parseFile({ file });
    assert.deepEqual(x.events, []); assert.ok(x.error);
  });
  await t.test('missing folder', () => { assert.deepEqual(listFiles(path.join(dir, 'nope')), []); assert.ok(defaultRoot()); });
});
