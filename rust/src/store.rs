//! The local database, scanning, and the figures sent to the page. Uses the same database as server.mjs.
use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, params_from_iter, Connection};
use serde_json::{json, Map, Value};

use crate::common::*;
use crate::{antigravity, claude, codex};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, PartialEq)]
pub enum Source {
    Codex,
    Claude,
    Antigravity,
}

impl Source {
    pub const ALL: [Source; 3] = [Source::Codex, Source::Claude, Source::Antigravity];

    fn key(self) -> &'static str {
        match self { Self::Codex => "codex", Self::Claude => "claude", Self::Antigravity => "antigravity" }
    }
    fn label(self) -> &'static str {
        match self { Self::Codex => "Codex", Self::Claude => "Claude Code", Self::Antigravity => "Antigravity" }
    }
    fn list(self) -> Vec<LogFile> {
        match self {
            Self::Codex => codex::list_files(&codex::default_root()),
            Self::Claude => claude::list_files(&claude::default_root()),
            Self::Antigravity => antigravity::list_files(&antigravity::default_root()),
        }
    }
    /// Whether only the new end of a grown file needs reading.
    fn can_resume(self, file: &Path) -> bool {
        match self { Self::Codex => !is_zst(file), Self::Claude => true, Self::Antigravity => false }
    }
    fn parse(self, job: &Job) -> Parsed {
        match self {
            Self::Codex => codex::parse_file(&job.log.file, job.offset, job.state.clone()),
            Self::Claude => claude::parse_file(&job.log.file, job.offset),
            Self::Antigravity => antigravity::parse_file(&job.log.file),
        }
    }
}

struct Known {
    size: u64,
    mtime: f64,
    offset: u64,
    state: Option<String>,
    error: Option<String>,
}

struct Job {
    source: Source,
    log: LogFile,
    offset: u64,
    state: Option<Value>,
}

#[derive(Default, Clone)]
pub struct Status {
    pub scanning: bool,
    pub done: usize,
    pub total: usize,
    pub files: usize,
    pub errors: usize,
    pub updated: Option<i64>,
    pub found: Vec<&'static str>,
    pub problem: Option<String>,
}

impl Status {
    pub fn json(&self) -> Value {
        json!({ "scanning": self.scanning, "done": self.done, "total": self.total, "files": self.files, "errors": self.errors,
            "updated": self.updated, "found": self.found, "problem": self.problem })
    }
}

pub struct Store {
    db: Mutex<Connection>,
    data: PathBuf,
    pub status: Mutex<Status>,
}

impl Store {
    pub fn open(data: PathBuf) -> Res<Self> {
        std::fs::create_dir_all(&data)?;
        let db = Connection::open(data.join("usage.sqlite"))?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, ts INTEGER, root TEXT, thread TEXT, sub INTEGER, model TEXT, effort TEXT,
              tier TEXT, input INTEGER, cached INTEGER, cache_write INTEGER, output INTEGER, reasoning INTEGER) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, size INTEGER, mtime REAL, offset INTEGER, state TEXT, error TEXT);
            CREATE TABLE IF NOT EXISTS titles(id TEXT PRIMARY KEY, title TEXT, aiTitle TEXT, project TEXT);
            CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);",
        )?;
        if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? < 1 {
            // Version 1 added more apps than Codex. Existing history is kept.
            db.execute_batch(
                "BEGIN; ALTER TABLE events ADD COLUMN source TEXT NOT NULL DEFAULT 'codex'; ALTER TABLE events ADD COLUMN write1h INTEGER NOT NULL DEFAULT 0;
                UPDATE events SET tier='fast' WHERE tier='priority'; PRAGMA user_version=1; COMMIT;",
            )?;
        }
        Ok(Self { db: Mutex::new(db), data, status: Mutex::new(Status { scanning: true, ..Default::default() }) })
    }

    fn known(&self) -> Res<HashMap<String, Known>> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare_cached("SELECT path, size, mtime, offset, state, error FROM files")?;
        let rows = q.query_map([], |r| {
            Ok((r.get(0)?, Known { size: r.get::<_, i64>(1)? as u64, mtime: r.get(2)?, offset: r.get::<_, i64>(3)? as u64, state: r.get(4)?, error: r.get(5)? }))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Reads everything new. Returns how many requests were added or completed.
    /// A log that could not be read may only have been busy, so the first scan of each launch tries it again.
    pub fn scan(&self, first: bool) -> Res<usize> {
        let known = self.known()?;
        let (mut jobs, mut found, mut files) = (Vec::new(), Vec::new(), Vec::new());
        for source in Source::ALL {
            let logs = source.list();
            if !logs.is_empty() {
                found.push(source.key());
            }
            for log in logs {
                let path = log.file.to_string_lossy().into_owned();
                let k = known.get(&path);
                files.push(path);
                // The Node version stores times with slightly different rounding.
                if k.is_some_and(|k| k.size == log.size && (k.mtime - log.mtime).abs() < 0.01 && !(first && k.error.is_some())) {
                    continue;
                }
                let resume = k.filter(|k| k.error.is_none() && source.can_resume(&log.file) && log.size >= k.offset);
                jobs.push(Job {
                    source, log,
                    offset: resume.map_or(0, |k| k.offset),
                    state: resume.and_then(|k| serde_json::from_str(k.state.as_deref()?).ok()),
                });
            }
        }
        {
            let mut s = self.status.lock().unwrap();
            (s.files, s.found) = (files.len(), found);
            if !jobs.is_empty() {
                (s.done, s.total) = (0, jobs.len());
            }
        }
        let mut added = 0;
        if !jobs.is_empty() {
            jobs.sort_by_key(|j| std::cmp::Reverse(j.log.size.saturating_sub(j.offset)));
            let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
            let workers = jobs.len().min(8).min((cores / 2).max(1));
            let queue = Mutex::new(VecDeque::from(jobs));
            let work = || -> Res<usize> {
                let mut n = 0;
                loop {
                    let Some(job) = queue.lock().unwrap().pop_front() else { return Ok(n) };
                    // One log that trips up its reader must not stop the others from being read.
                    let parsed = catch_unwind(AssertUnwindSafe(|| job.source.parse(&job)))
                        .unwrap_or_else(|_| Parsed { error: Some("unexpected data".into()), ..Default::default() });
                    n += self.save(&job, parsed)?;
                    self.status.lock().unwrap().done += 1;
                }
            };
            added = std::thread::scope(|s| {
                let running: Vec<_> = (0..workers).map(|_| s.spawn(work)).collect();
                running.into_iter().map(|t| t.join().unwrap_or_else(|_| Err("a log reader stopped unexpectedly".into()))).sum::<Res<usize>>()
            })?;
        }
        let known = self.known()?;
        let mut s = self.status.lock().unwrap();
        s.errors = files.iter().filter(|f| known.get(*f).is_some_and(|k| k.error.is_some())).count();
        s.updated = Some(now_ms());
        Ok(added)
    }

    fn save(&self, job: &Job, r: Parsed) -> Res<usize> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let mut added = 0;
        {
            // A response can be logged more than once; keep the most complete copy.
            let mut put = tx.prepare_cached(
                "INSERT INTO events(id,ts,root,thread,sub,model,effort,tier,input,cached,cache_write,output,reasoning,source,write1h)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET input=excluded.input, cached=excluded.cached, cache_write=excluded.cache_write,
                write1h=excluded.write1h, output=excluded.output, reasoning=excluded.reasoning WHERE excluded.output > events.output",
            )?;
            for e in &r.events {
                // Without a time of its own, a request gets the time its log was last written.
                let ts = e.ts.filter(|&t| t != 0).unwrap_or(job.log.mtime.round() as i64);
                added += put.execute(params![e.id, ts, e.root, e.thread, e.sub, e.model, e.effort, e.tier, e.input, e.cached, e.write, e.output, e.reasoning, job.source.key(), e.write1h])?;
            }
            let mut put = tx.prepare_cached(
                "INSERT INTO titles VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=coalesce(excluded.title,title),
                aiTitle=coalesce(excluded.aiTitle,aiTitle), project=coalesce(nullif(project,''),excluded.project)",
            )?;
            for (id, t) in &r.titles {
                put.execute(params![id, t.title, t.ai_title, t.project])?;
            }
            if let Some(limit) = &r.limit {
                let old = tx.query_row("SELECT value FROM meta WHERE key='limit'", [], |r| r.get::<_, String>(0)).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
                if int(&limit["ts"]) > old.map_or(0, |o| int(&o["ts"])) {
                    tx.execute("INSERT OR REPLACE INTO meta VALUES('limit',?)", [limit.to_string()])?;
                }
            }
            tx.prepare_cached("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)")?.execute(params![
                job.log.file.to_string_lossy(), job.log.size as i64, job.log.mtime, r.offset as i64, r.state.to_string(), r.error])?;
        }
        tx.commit()?;
        Ok(added)
    }

    /// A prices.json beside the program or in the data folder is used instead of the built-in one.
    fn prices(&self) -> Res<Value> {
        let beside = std::env::current_exe().ok().and_then(|e| Some(e.parent()?.join("prices.json")));
        for file in beside.into_iter().chain([self.data.join("prices.json")]) {
            if let Ok(text) = std::fs::read_to_string(&file) {
                return serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("{} has a mistake in it: {e}", file.display()).into());
            }
        }
        Ok(serde_json::from_str(include_str!("../../prices.json"))?)
    }

    fn names(&self) -> Res<HashMap<String, (String, String)>> {
        let mut names = HashMap::new();
        {
            let db = self.db.lock().unwrap();
            let mut q = db.prepare_cached("SELECT id, coalesce(title, aiTitle, ''), coalesce(project, '') FROM titles")?;
            for row in q.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?))))? {
                let (id, name) = row?;
                names.insert(id, name);
            }
        }
        names.extend(codex::read_titles(&codex::default_root()));
        Ok(names)
    }

    /// Everything the page shows, as JSON. `shift` is how many minutes past the hour local hours start at in UTC terms
    /// (30 in India), so days split at local midnight.
    pub fn payload(&self, shift: u32) -> Res<Value> {
        let ms = if shift < 60 { shift * 60_000 } else { 0 };
        let prices = self.prices()?;
        let empty = Map::new();
        let models = prices["models"].as_object().unwrap_or(&empty);
        // A request is priced at the long-context rate when its input is over its model's threshold.
        let steps: Vec<_> = models.iter().filter(|(_, p)| p["long"].is_object()).collect();
        let is_long = if steps.is_empty() { "0".into() } else { format!("CASE model {} ELSE 0 END", "WHEN ? THEN input>? ".repeat(steps.len())) };
        let args: Vec<rusqlite::types::Value> = steps.iter().flat_map(|(m, p)| [m.to_string().into(), int(&p["longThreshold"]).into()]).collect();
        let names = self.names()?;
        let (mut rows, mut sessions) = (Vec::new(), Map::new());

        let db = self.db.lock().unwrap();
        let mut q = db.prepare_cached(&format!(
            "SELECT (ts+{ms})/3600000*3600000-{ms}, source, root, sub, model, tier, {is_long}, count(*), sum(input), sum(cached), sum(cache_write), sum(write1h), sum(output), sum(reasoning)
            FROM events GROUP BY 1,2,3,4,5,6,7"))?;
        let mut found = q.query(params_from_iter(args))?;
        while let Some(r) = found.next()? {
            let n = |i| r.get::<_, Option<i64>>(i).map(Option::unwrap_or_default);
            let (root, model, tier) = (r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?);
            let (long, input, cached, write, write1h, output) = (n(6)?, n(8)?, n(9)?, n(10)?, n(11)?, n(12)?);
            let mut row = json!({ "h": n(0)?, "source": r.get::<_, String>(1)?, "root": root, "sub": n(3)?, "model": model, "tier": tier, "long": long, "n": n(7)?,
                "input": input, "cached": cached, "write": write, "write1h": write1h, "output": output, "reasoning": n(13)?,
                "cFresh": 0, "cWrite": 0, "cCached": 0, "cOut": 0 });
            match models.get(model.as_deref().unwrap_or("")) {
                None => row["unpriced"] = 1.into(),
                Some(p) => {
                    let rate = if long == 1 { &p["long"] } else { &p["standard"] };
                    let price = |k: &str| rate[k].as_f64();
                    let mult = if tier == "fast" { p["fastMultiplier"].as_f64().unwrap_or(1.0) } else { 1.0 } / 1e6;
                    let fresh_rate = price("input").unwrap_or(0.0);
                    let write_rate = price("cacheWrite").unwrap_or(fresh_rate * 1.25);
                    row["cFresh"] = ((input - cached - write).max(0) as f64 * fresh_rate * mult).into();
                    row["cWrite"] = (((write - write1h) as f64 * write_rate + write1h as f64 * price("cacheWrite1h").unwrap_or(write_rate)) * mult).into();
                    row["cCached"] = (cached as f64 * price("cached").unwrap_or(fresh_rate) * mult).into();
                    row["cOut"] = (output as f64 * price("output").unwrap_or(0.0) * mult).into();
                }
            }
            let root = root.unwrap_or_else(|| "null".into());
            if !sessions.contains_key(&root) {
                let (title, project) = names.get(&root).cloned().unwrap_or_default();
                sessions.insert(root, json!({ "title": title, "project": project }));
            }
            rows.push(row);
        }
        let limit = db.query_row("SELECT value FROM meta WHERE key='limit'", [], |r| r.get::<_, String>(0)).ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(Value::Null);
        let free: Vec<_> = models.iter().filter(|(_, p)| p["free"] == true).map(|(m, _)| m).collect();
        let sources: Map<String, Value> = Source::ALL.iter().map(|s| (s.key().into(), s.label().into())).collect();
        Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "rows": rows, "sessions": sessions, "limit": limit, "status": self.status.lock().unwrap().json(), "sources": sources, "free": free, "prices": prices["sources"] }))
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}
