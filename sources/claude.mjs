// Claude Code (desktop app, CLI and IDE extensions): ~/.claude/projects/**/*.jsonl
import os from 'node:os';
import path from 'node:path';
import { eachLine, folderName, lineStart, listLogs } from './lines.mjs';

export const label = 'Claude Code';
export const defaultRoot = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
export const listFiles = (root) => listLogs(path.join(root, 'projects'), /\.jsonl$/);
export const canResume = () => true;

export async function parseFile({ file, offset = 0 }) {
  const events = new Map(), titles = {};
  let error = null;

  const onLine = (buf) => {
    const isTitle = /^\{"type":"(custom|ai)-title"/.test(lineStart(buf));
    if (!isTitle && !(buf.includes('"type":"assistant"') && buf.includes('"usage":'))) return;
    let d;
    try { d = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (isTitle) {
      if (!d.sessionId) return;
      const t = titles[d.sessionId] ??= {};
      if (d.customTitle) t.title = d.customTitle; else if (d.aiTitle) t.aiTitle = d.aiTitle;
      return;
    }
    const u = d.message?.usage, id = d.message?.id;
    if (d.type !== 'assistant' || !u || !id || d.message.model === '<synthetic>') return;
    const w = u.cache_creation_input_tokens ?? 0, cached = u.cache_read_input_tokens ?? 0;
    const ev = {
      id, ts: Date.parse(d.timestamp), root: d.sessionId ?? null, thread: d.agentId ?? d.sessionId ?? null, sub: d.isSidechain ? 1 : 0,
      model: d.message.model ?? 'unknown', effort: typeof d.effort === 'string' ? d.effort : '', tier: u.speed === 'fast' ? 'fast' : 'default',
      input: (u.input_tokens ?? 0) + cached + w, cached, write: w, write1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      output: u.output_tokens ?? 0, reasoning: u.output_tokens_details?.thinking_tokens ?? 0 };
    // One response is logged once per content block, and early lines can hold a partial output count.
    const seen = events.get(id);
    if (!seen || ev.output > seen.output) events.set(id, ev);
    if (d.cwd && d.sessionId && !ev.sub) (titles[d.sessionId] ??= {}).project ??= folderName(d.cwd);
  };

  try { offset = await eachLine(file, offset, onLine); } catch (e) { error = e.message; }
  return { events: [...events.values()], titles, state: null, offset, error };
}
