// Writes made-up logs for all three apps into a temporary folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-tracker-demo-'));
const logs = path.join(dir, 'codex', 'sessions');
fs.mkdirSync(logs, { recursive: true });

let seed = 7;
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const claudeLogs = path.join(dir, 'claude', 'projects', 'demo');
fs.mkdirSync(claudeLogs, { recursive: true });
// Just enough protobuf to write a pretend Antigravity chat.
const varint = (v) => { const b = []; do { b.push((v % 128) | (v > 127 ? 128 : 0)); v = Math.floor(v / 128); } while (v > 0); return Buffer.from(b); };
const pb = (fields) => Buffer.concat(Object.entries(fields).map(([n, v]) => typeof v === 'number' ? Buffer.concat([varint(n * 8), varint(v)])
  : Buffer.concat([varint(n * 8 + 2), varint(Buffer.byteLength(v)), Buffer.from(v)])));
const gravity = path.join(dir, 'antigravity');
fs.mkdirSync(path.join(gravity, 'conversations'), { recursive: true });
const summaries = new DatabaseSync(path.join(gravity, 'conversation_summaries.db'));
summaries.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT)');
const chats = [
  ['Build a recipe finder', 'recipe-finder', 'gpt-6.3-astra', 1], ['Fix flaky checkout tests', 'web-shop', 'gpt-6.2-sol', 3],
  ['Port the game loop to Rust', 'space-game', 'gpt-6.3-astra', 6], ['Write API docs', 'web-shop', 'claude-haiku-5-5', 9], ['Animate the landing page', 'photo-app', 'gemini-4-neon', 8], ['Try a map view', 'recipe-finder', 'gemini-4-hydrogen', 22],
  ['Speed up image uploads', 'photo-app', 'claude-opus-5-6', 5], ['Add dark mode', 'recipe-finder', 'claude-sonnet-5-6', 11],
  ['Rewrite the search page', 'web-shop', 'claude-opus-5-6', 15], ['Review the payment flow', 'web-shop', 'gpt-6.2-astra', 19],
  ['Migrate the database', 'web-shop', 'gpt-6.2-astra', 24], ['Prototype level editor', 'space-game', 'gpt-6.2-astra', 27],
];
const state = new DatabaseSync(path.join(dir, 'codex', 'state_5.sqlite'));
state.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT)');
let n = 0;
chats.forEach(([name, project, model, age], c) => {
  const id = `demo-${c}`;
  if (model.startsWith('gemini-')) {
    summaries.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run(id, name, JSON.stringify([`file:///home/demo/${project}`]));
    const db = new DatabaseSync(path.join(gravity, 'conversations', `${id}.db`));
    db.exec('CREATE TABLE steps(idx INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB); CREATE TABLE trajectory_metadata_blob(data BLOB)');
    for (let i = 0, t = Date.now() - (age + 3) * 864e5; i < 180; i++) {
      t += rand() * 3 * 864e5 / 90;
      if (t > Date.now()) break;
      const output = Math.round(300 + rand() * 2000), usage = pb({ 2: Math.round(3000 + rand() * 12000), 3: output, 5: Math.round(40000 + rand() * 160000), 9: Math.round(output * 0.4), 11: `g${n++}` });
      db.prepare('INSERT INTO steps VALUES(?,?,?)').run(i, 3, pb({ 1: pb({ 1: Math.floor(t / 1000) }), 9: usage }));
      db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(i, pb({ 1: pb({ 4: usage, 19: `${model}-high` }), 2: i }));
    }
    db.close();
    return;
  }
  if (model.startsWith('claude-')) {
    const lines = [JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: id })];
    for (let i = 0, t = Date.now() - (age + 3) * 864e5; i < 260; i++) {
      t += rand() * 3 * 864e5 / 130;
      if (t > Date.now()) break;
      const write = Math.round(1000 + rand() * 9000), sub = rand() < 0.45;
      lines.push(JSON.stringify({ isSidechain: sub, agentId: sub ? 'demo-agent' : undefined, message: { id: `m${n++}`, model, usage: { input_tokens: 4, cache_creation_input_tokens: write,
        cache_read_input_tokens: Math.round(40000 + rand() * 260000), cache_creation: { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: 0 },
        output_tokens: Math.round(300 + rand() * 3000), speed: 'standard' } }, type: 'assistant', timestamp: new Date(t).toISOString(), sessionId: id, effort: sub ? 'medium' : 'max', cwd: `/home/demo/${project}` }));
    }
    fs.writeFileSync(path.join(claudeLogs, `${id}.jsonl`), lines.join('\n') + '\n');
    return;
  }
  state.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(id, name, name, `/home/demo/${project}`);
  for (const sub of [false, true]) {
    const thread = sub ? `${id}-sub` : id, lines = [];
    const at = (t, type, payload) => lines.push(JSON.stringify({ timestamp: new Date(t).toISOString(), type, payload }));
    const begin = Date.now() - (age + 3) * 864e5;
    at(begin, 'session_meta', { id: thread, session_id: id, source: sub ? { subagent: {} } : 'vscode' });
    at(begin, 'turn_context', { model, effort: 'high' });
    for (let i = 0, t = begin; i < 160; i++) {
      t += rand() * 3 * 864e5 / 80;
      if (t > Date.now()) break;
      const input = Math.round(20000 + rand() * 180000), usage = { input_tokens: input, cached_input_tokens: Math.round(input * (0.82 + rand() * 0.15)),
        cache_write_input_tokens: 0, output_tokens: Math.round(300 + rand() * 2500), reasoning_output_tokens: Math.round(rand() * 250) };
      at(t, 'token_usage_record', { thread_id: thread, session_id: id, response_id: `r${n++}`, usage, model });
    }
    at(Date.now() - 6e4, 'event_msg', { type: 'token_count', info: null, rate_limits: { limit_id: 'codex', plan_type: 'demo', primary: { used_percent: 38, window_minutes: 10080, resets_at: Math.round(Date.now() / 1000) + 3 * 86400 } } });
    fs.writeFileSync(path.join(logs, `rollout-${thread}.jsonl`), lines.join('\n') + '\n');
  }
});
state.close();
summaries.close();

export const demo = { dir, env: { CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), ANTIGRAVITY_HOME: path.join(dir, 'antigravity'), USAGE_TRACKER_DATA: path.join(dir, 'data'), USAGE_TRACKER_PRICES_URL: 'off' } };
