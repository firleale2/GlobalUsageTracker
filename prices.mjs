// Which prices to use. Once per launch the newest list is fetched from GitHub and kept in the data folder.
import fs from 'node:fs';
import path from 'node:path';

const ONLINE = 'https://raw.githubusercontent.com/firleale2/GlobalUsageTracker/main/prices.json';
const URL_ = process.env.USAGE_TRACKER_PRICES_URL || ONLINE; // "off" stays offline
const MAX_BYTES = 1 << 20;
const BUILT_IN = new URL('./prices.json', import.meta.url);

const read = (file) => { try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };

/** Returns the list if every part of it can be used, otherwise throws. */
export function check(text) {
  const list = JSON.parse(text);
  const ok = (test, what) => { if (!test) throw new Error(`unusable price list: ${what}`); };
  const amount = (v) => typeof v === 'number' && v >= 0 && v <= 10_000;
  const rates = (r) => ['input', 'cached', 'output'].every((k) => amount(r?.[k])) && ['cacheWrite', 'cacheWrite1h'].every((k) => r[k] === undefined || amount(r[k]));
  ok(list?.format === 1, 'format');
  // A time can be added to tell two lists from one day apart: 2026-12-26T18:00
  ok(/^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(list.updated), 'updated');
  ok(Array.isArray(list.sources) && list.sources.every((s) => typeof s?.name === 'string' && typeof s.checked === 'string' && String(s.url).startsWith('https://')), 'sources');
  const models = list.models && typeof list.models === 'object' ? Object.entries(list.models) : [];
  ok(models.length, 'models');
  for (const [name, p] of models) {
    ok(rates(p?.standard), name);
    ok(p.long === undefined || (rates(p.long) && Number.isInteger(p.longThreshold) && p.longThreshold > 0), name);
    ok(p.fastMultiplier === undefined || (amount(p.fastMultiplier) && p.fastMultiplier > 0), name);
  }
  return list;
}

/** Your own prices.json in the data folder comes first, then whichever is newer: the fetched list or the built-in one. */
export function load(dataDir) {
  const own = read(path.join(dataDir, 'prices.json'));
  if (own !== null) {
    try { return JSON.parse(own); } catch (e) { throw new Error(`prices.json in the data folder has a mistake in it: ${e.message}`); }
  }
  const builtIn = JSON.parse(read(BUILT_IN));
  try {
    const online = check(read(path.join(dataDir, 'prices-online.json')) ?? '');
    if (online.updated > builtIn.updated) return online;
  } catch { /* none yet, or not usable */ }
  return builtIn;
}

/** Fetches the newest list. Returns whether it changed. Being offline, or getting something unusable, changes nothing. */
export async function refresh(dataDir) {
  if (URL_ === 'off') return false;
  try {
    const res = await fetch(URL_, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return false;
    const parts = [];
    let size = 0;
    for await (const part of res.body) { parts.push(part); if ((size += part.length) > MAX_BYTES) return false; }
    const text = Buffer.concat(parts).toString('utf8'), file = path.join(dataDir, 'prices-online.json');
    check(text);
    if (text === read(file)) return false;
    fs.writeFileSync(file + '.new', text);
    fs.renameSync(file + '.new', file);
    return true;
  } catch { return false; }
}
