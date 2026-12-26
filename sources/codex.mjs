// Codex (ChatGPT desktop app and CLI): ~/.codex/sessions and archived_sessions
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eachLine, folderName, lineStart, listLogs } from './lines.mjs';

export const label = 'Codex';
export const defaultRoot = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const listFiles = (root) => ['sessions', 'archived_sessions'].flatMap((d) => listLogs(path.join(root, d), /\.jsonl(\.zst)?$/));
export const canResume = (file) => !file.endsWith('.zst');

export async function parseFile({ file, offset = 0, state }) {
  const st = state ?? { model: null, effort: null, tier: 'default', thread: null, root: null, sub: 0, records: false, lastTotal: null };
  const events = [];
  let limit = null, error = null;

  const onLine = (buf) => {
    const head = lineStart(buf);
    const isRecord = head.includes('"type":"token_usage_record"');
    const isCount = !isRecord && head.includes('"type":"token_count"');
    if (!isRecord && !isCount && !head.includes('"type":"turn_context"') &&
        !head.includes('"type":"thread_settings_applied"') && !head.includes('"type":"session_meta"')) return;
    let d;
    try { d = JSON.parse(buf.toString('utf8')); } catch { return; }
    const p = d.payload ?? {}, ts = Date.parse(d.timestamp);
    const push = (id, u, thread, root, model) => events.push({
      id, ts, root: root ?? null, thread: thread ?? null, sub: st.sub, model, effort: st.effort ?? '', tier: st.tier === 'priority' ? 'fast' : st.tier,
      input: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, write: u.cache_write_input_tokens ?? 0,
      output: u.output_tokens ?? 0, reasoning: u.reasoning_output_tokens ?? 0 });

    if (d.type === 'session_meta') {
      if (st.thread) return; // a forked log can repeat its parent's header
      st.thread = p.id;
      st.root = p.session_id ?? p.id;
      st.sub = p.source && typeof p.source === 'object' ? 1 : 0;
    } else if (d.type === 'turn_context') {
      st.model = p.model; st.effort = p.effort ?? null;
    } else if (p.type === 'thread_settings_applied') {
      st.tier = p.thread_settings?.service_tier ?? 'default';
    } else if (isRecord) {
      st.records = true;
      if (!p.response_id) return;
      push(p.response_id, p.usage ?? {}, p.thread_id, p.session_id ?? p.thread_id, p.model ?? st.model);
    } else if (isCount) {
      const rl = p.rate_limits;
      if (rl?.limit_id === 'codex' && rl.primary) limit = { ts, plan: rl.plan_type, primary: rl.primary, secondary: rl.secondary };
      // Logs from before per-response records existed only have running totals, which can repeat.
      if (!st.records && p.info?.last_token_usage) {
        const total = JSON.stringify(p.info.total_token_usage);
        if (total !== st.lastTotal) {
          st.lastTotal = total;
          push(`tc:${st.thread}:${d.timestamp}:${p.info.total_token_usage?.total_tokens}`, p.info.last_token_usage, st.thread, st.root, st.model);
        }
      }
    }
  };

  try { offset = await eachLine(file, offset, onLine); } catch (e) { error = e.message; }
  for (const ev of events) ev.model ??= st.model ?? 'unknown'; // responses logged before the first turn header
  return { events, limit, state: st, offset, error };
}

let lastTitles = {}; // still used while Codex has its database locked

/** Chat names live in Codex's own database, not in the logs. */
export async function readTitles(root) {
  const titles = {};
  // Codex numbers this file by schema version (state_5.sqlite today), so use the newest.
  const version = (n) => Number(n.match(/^state_(\d+)\.sqlite$/)?.[1] ?? -1);
  const newest = (fs.existsSync(root) ? fs.readdirSync(root) : []).filter((n) => version(n) >= 0).sort((a, b) => version(b) - version(a))[0];
  if (!newest) return titles;
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(path.join(root, newest), { readOnly: true, timeout: 1000 });
    for (const r of db.prepare('SELECT id, name, substr(title,1,120) title, cwd FROM threads').all()) {
      titles[r.id] = { title: (r.name || r.title || '').replace(/\s+/g, ' ').trim(), project: folderName(r.cwd) };
    }
    lastTitles = titles;
  } catch (e) { console.warn('Could not read Codex chat names:', e.message); }
  finally { db?.close(); }
  return lastTitles;
}
