//! Google Antigravity. Mirrors sources/antigravity.mjs, which explains the field numbers.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::common::*;

const SUMMARIES: &str = "conversation_summaries.db";
const UNFINISHED: [i64; 4] = [1, 2, 8, 11]; // pending, running, generating, queued

type Res<T> = Result<T, String>;

fn text_err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub fn default_root() -> PathBuf {
    env_path("ANTIGRAVITY_HOME").unwrap_or_else(|| home().join(".gemini").join("antigravity"))
}

fn wal_of(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push("-wal");
    name.into()
}

/// Size and time of the database plus its write-ahead log, where new rows appear first.
fn measure(file: &Path) -> Option<(u64, f64, u64)> {
    let db = std::fs::metadata(file).ok()?;
    let (wal, wal_time) = std::fs::metadata(wal_of(file)).map_or((0, 0.0), |m| (m.len(), mtime_ms(&m)));
    Some((db.len() + wal, mtime_ms(&db).max(wal_time), wal))
}

/// One entry per conversation, plus the summaries database, which only supplies chat titles.
pub fn list_files(root: &Path) -> Vec<LogFile> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(root.join("conversations")).into_iter().flatten().flatten()
        .map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "db")).collect();
    files.push(root.join(SUMMARIES));
    files.into_iter().filter_map(|file| measure(&file).map(|(size, mtime, _)| LogFile { file, size, mtime })).collect()
}

/* ---------- protobuf ---------- */

enum Field<'a> {
    Number(u64),
    Bytes(&'a [u8]),
}

struct Fields<'a>(HashMap<u64, Vec<Field<'a>>>);

fn varint(buf: &[u8], p: &mut usize) -> Res<u64> {
    let (mut v, mut shift) = (0u64, 0);
    loop {
        let c = *buf.get(*p).ok_or("truncated data")?;
        *p += 1;
        if shift < 64 {
            v |= ((c & 127) as u64) << shift;
        }
        shift += 7;
        if c < 128 {
            return Ok(v);
        }
    }
}

fn decode(buf: &[u8]) -> Res<Fields<'_>> {
    let (mut out, mut p) = (HashMap::<u64, Vec<Field>>::new(), 0);
    while p < buf.len() {
        let key = varint(buf, &mut p)?;
        let value = if key % 8 == 0 {
            Field::Number(varint(buf, &mut p)?)
        } else {
            let len = match key % 8 {
                2 => varint(buf, &mut p)? as usize,
                1 => 8,
                5 => 4,
                _ => return Err("unexpected data".into()),
            };
            let end = p.checked_add(len).filter(|&e| e <= buf.len()).ok_or("unexpected data")?;
            let bytes = &buf[p..end];
            p = end;
            Field::Bytes(bytes)
        };
        out.entry(key / 8).or_default().push(value);
    }
    Ok(Fields(out))
}

impl<'a> Fields<'a> {
    fn bytes(&self, n: u64) -> Option<&'a [u8]> {
        match self.0.get(&n)?.first()? {
            Field::Bytes(b) => Some(b),
            Field::Number(_) => None,
        }
    }
    fn num(&self, n: u64) -> i64 {
        match self.0.get(&n).and_then(|v| v.first()) {
            Some(Field::Number(v)) => *v as i64,
            _ => 0,
        }
    }
    fn text(&self, n: u64) -> String {
        self.bytes(n).map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default()
    }
    fn sub(&self, n: u64) -> Res<Option<Fields<'a>>> {
        self.bytes(n).map(decode).transpose()
    }
    fn time(&self, n: u64) -> Res<i64> {
        Ok(self.sub(n)?.map_or(0, |t| t.num(1) * 1000 + t.num(2) / 1_000_000))
    }
    /// First value of a repeated number, packed or not.
    fn first_index(&self, n: u64) -> Option<i64> {
        match self.0.get(&n)?.first()? {
            Field::Number(v) => Some(*v as i64),
            Field::Bytes(b) => varint(b, &mut 0).ok().map(|v| v as i64),
        }
    }
}

/* ---------- models ---------- */

#[derive(Clone)]
struct Info {
    model: String,
    effort: String,
}

/// "gemini-4-hydrogen-tiered-high" is gemini-4-hydrogen at high effort.
fn model_info(served: &str, display: &str) -> Info {
    for level in ["extra-low", "minimal", "low", "medium", "high", "xhigh", "max"] {
        if let Some(base) = served.strip_suffix(level).and_then(|s| s.strip_suffix('-')) {
            return Info { model: base.strip_suffix("-tiered").unwrap_or(base).into(), effort: level.into() };
        }
    }
    let shown = display.trim_end().strip_suffix(')').and_then(|s| s.rsplit_once('(')).map(|(_, l)| l.to_lowercase());
    Info { model: served.into(), effort: shown.unwrap_or_default() }
}

/* ---------- databases ---------- */

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> std::io::Result<Self> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("antigravity-usage-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn file_url(path: &Path) -> String {
    let mut url = String::from("file:///");
    for b in path.to_string_lossy().replace('\\', "/").trim_start_matches('/').bytes() {
        if b.is_ascii_alphanumeric() || b"/:._-~".contains(&b) {
            url.push(b as char);
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

/// Opening these databases normally can create or change files beside them. With no write-ahead log the file is
/// opened as immutable, which touches nothing; otherwise a temporary copy is read.
fn read_db<T>(file: &Path, read: impl Fn(&Connection) -> Res<T>) -> Res<T> {
    let mut last = String::from("file kept changing while it was read");
    for _ in 0..3 {
        let before = measure(file).ok_or("file is missing")?;
        let same = || measure(file) == Some(before);
        let copied = before.2 > 0;
        let result = (|| -> Res<Option<T>> {
            let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            if !copied {
                let db = Connection::open_with_flags(format!("{}?immutable=1", file_url(file)), flags).map_err(text_err)?;
                return read(&db).map(Some);
            }
            let dir = TempDir::new().map_err(text_err)?;
            let copy = dir.0.join("copy.db");
            std::fs::copy(file, &copy).map_err(text_err)?;
            std::fs::copy(wal_of(file), wal_of(&copy)).map_err(text_err)?;
            if !same() {
                return Ok(None);
            }
            let db = Connection::open_with_flags(&copy, flags).map_err(text_err)?;
            read(&db).map(Some)
        })();
        match result {
            Ok(Some(v)) if copied || same() => return Ok(v),
            Ok(_) => {}
            Err(e) if same() => return Err(e),
            Err(e) => last = e,
        }
    }
    Err(last)
}

fn percent_decode(s: &str) -> Option<String> {
    let (b, mut out, mut i) = (s.as_bytes(), Vec::new(), 0);
    while i < b.len() {
        if b[i] == b'%' {
            out.push(u8::from_str_radix(s.get(i + 1..i + 3)?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn read_titles(db: &Connection) -> Res<HashMap<String, Title>> {
    let mut q = db.prepare("SELECT conversation_id, title, workspace_uris FROM conversation_summaries").map_err(text_err)?;
    let rows = q.query_map([], |r| {
        let text = |i| r.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
        Ok((text(0)?, text(1)?, text(2)?))
    }).map_err(text_err)?;
    let mut out = HashMap::new();
    for row in rows {
        let (id, title, uris) = row.map_err(text_err)?;
        let project = serde_json::from_str::<Value>(&uris).ok()
            .and_then(|u| percent_decode(u[0].as_str()?)).map(|p| folder_name(&p)).unwrap_or_default();
        out.insert(id, Title { title: Some(squash(&title)), ai_title: None, project: Some(project) });
    }
    Ok(out)
}

struct Usage {
    fresh: i64,
    cached: i64,
    write: i64,
    output: i64,
    reasoning: i64,
}

struct Found {
    usage: Usage,
    ts: i64,
    model_no: i64,
    info: Option<Info>,
}

fn response_id(u: &Fields) -> String {
    let id = u.text(11);
    if id.is_empty() { u.text(7) } else { id }
}

#[derive(Default)]
struct Replies {
    order: Vec<String>,
    by_id: HashMap<String, Found>,
}

impl Replies {
    fn add(&mut self, usage: Option<Fields>, ts: i64, model_no: i64, info: Option<&Info>) {
        let Some(u) = usage else { return };
        let id = response_id(&u);
        if id.is_empty() {
            return; // a failed attempt: nothing was counted
        }
        if let Some(old) = self.by_id.get_mut(&id) {
            if old.ts == 0 { old.ts = ts }
            if old.model_no == 0 { old.model_no = model_no }
            if old.info.is_none() { old.info = info.cloned() }
            return;
        }
        let usage = Usage { fresh: u.num(2), cached: u.num(5), write: u.num(4), output: u.num(3), reasoning: u.num(9) };
        self.order.push(id.clone());
        self.by_id.insert(id, Found { usage, ts, model_no, info: info.cloned() });
    }
    /// Each attempt is also logged on its own, without a model number. The successful one repeats the main record.
    fn add_attempts(&mut self, m: &Fields, field: u64, ts: i64, model_no: i64, info: Option<&Info>) -> Res<()> {
        for r in m.0.get(&field).into_iter().flatten() {
            if let Field::Bytes(b) = r {
                self.add(decode(b)?.sub(2)?, ts, model_no, info);
            }
        }
        Ok(())
    }
}

fn read_conversation(db: &Connection, thread: &str) -> Res<(Vec<Event>, usize)> {
    let mut bad = 0;
    let meta_blob: Vec<u8> = db.query_row("SELECT data FROM trajectory_metadata_blob", [], |r| r.get::<_, Option<Vec<u8>>>(0)).ok().flatten().unwrap_or_default();
    let meta = decode(&meta_blob).unwrap_or_else(|_| { bad += 1; Fields(HashMap::new()) });
    let root = [meta.text(6), meta.text(5), thread.to_string()].into_iter().find(|s| !s.is_empty()).unwrap_or_default();
    let born = meta.time(2).unwrap_or(0);

    // Planner replies are in both tables. Context compactions are only in steps, so both are read and joined on response id.
    let mut replies = Replies::default();
    let (mut unfinished, mut step_time, mut models) = (HashSet::new(), HashMap::new(), HashMap::<i64, Info>::new());

    let mut q = db.prepare("SELECT idx, status, metadata FROM steps ORDER BY idx").map_err(text_err)?;
    let steps = q.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0), r.get::<_, Option<Vec<u8>>>(2)?))).map_err(text_err)?;
    for step in steps {
        let (idx, status, Some(blob)) = step.map_err(text_err)? else { continue };
        let mut one = || -> Res<()> {
            let m = decode(&blob)?;
            let (ts, usage) = (m.time(1)?, m.sub(9)?);
            step_time.insert(idx, ts);
            let mut model_no = 0;
            if let Some(u) = &usage {
                model_no = u.num(1);
                if UNFINISHED.contains(&status) {
                    unfinished.insert(response_id(u));
                }
            }
            if model_no == 0 { model_no = m.num(11) }
            replies.add(usage, ts, model_no, None);
            replies.add_attempts(&m, 28, ts, model_no, None)
        };
        if one().is_err() { bad += 1 }
    }
    let mut q = db.prepare("SELECT data FROM gen_metadata ORDER BY idx").map_err(text_err)?;
    let gens = q.query_map([], |r| r.get::<_, Option<Vec<u8>>>(0)).map_err(text_err)?;
    for blob in gens {
        let blob = blob.map_err(text_err)?.unwrap_or_default();
        let mut one = || -> Res<()> {
            let m = decode(&blob)?;
            let Some(chat) = m.sub(1)? else { return Ok(()) };
            let served = chat.text(19);
            let info = (!served.is_empty()).then(|| model_info(&served, &chat.text(21)));
            if let Some(i) = &info {
                models.insert(chat.num(3), i.clone());
            }
            let ts = match m.first_index(2).and_then(|i| step_time.get(&i)).copied().filter(|&t| t != 0) {
                Some(t) => t,
                None => chat.sub(9)?.map_or(Ok(0), |t| t.time(4))?,
            };
            replies.add(chat.sub(4)?, ts, chat.num(3), info.as_ref());
            replies.add_attempts(&chat, 17, ts, chat.num(3), info.as_ref())
        };
        if one().is_err() { bad += 1 }
    }

    let mut events = Vec::new();
    for id in &replies.order {
        let f = &replies.by_id[id];
        let u = &f.usage;
        let input = u.fresh + u.cached + u.write;
        if unfinished.contains(id) || input + u.output == 0 {
            continue;
        }
        // A compaction has only a model number; other replies in the same chat give its name.
        let info = f.info.clone().or_else(|| models.get(&f.model_no).cloned())
            .unwrap_or_else(|| Info { model: format!("antigravity-model-{}", f.model_no), effort: String::new() });
        events.push(Event {
            id: format!("ag:{id}"),
            ts: Some(if f.ts != 0 { f.ts } else { born }),
            root: Some(root.clone()),
            thread: Some(thread.to_string()),
            sub: root != thread,
            model: Some(info.model),
            effort: info.effort,
            tier: "default".into(),
            input, cached: u.cached, write: u.write, write1h: 0, output: u.output, reasoning: u.reasoning,
        });
    }
    Ok((events, bad))
}

pub fn parse_file(file: &Path) -> Parsed {
    let mut out = Parsed::default();
    if file.file_name().is_some_and(|n| n == SUMMARIES) {
        match read_db(file, read_titles) {
            Ok(t) => out.titles = t,
            Err(e) => out.error = Some(e),
        }
        return out;
    }
    let thread = file.file_stem().unwrap_or_default().to_string_lossy();
    match read_db(file, |db| read_conversation(db, &thread)) {
        Ok((events, bad)) => {
            out.events = events;
            out.error = (bad > 0).then(|| format!("{bad} unreadable rows"));
        }
        Err(e) => out.error = Some(e),
    }
    out
}
