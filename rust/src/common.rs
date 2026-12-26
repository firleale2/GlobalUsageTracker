//! Types and helpers shared by the readers. Mirrors sources/lines.mjs.
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;

/// One model request. `input` includes cached and cache-write tokens; `output` includes reasoning.
#[derive(Clone, Default)]
pub struct Event {
    pub id: String,
    pub ts: Option<i64>,
    pub root: Option<String>,
    pub thread: Option<String>,
    pub sub: bool,
    pub model: Option<String>,
    pub effort: String,
    pub tier: String,
    pub input: i64,
    pub cached: i64,
    pub write: i64,
    pub write1h: i64,
    pub output: i64,
    pub reasoning: i64,
}

#[derive(Default)]
pub struct Title {
    pub title: Option<String>,
    pub ai_title: Option<String>,
    pub project: Option<String>,
}

#[derive(Default)]
pub struct Parsed {
    pub events: Vec<Event>,
    pub titles: HashMap<String, Title>,
    pub limit: Option<Value>,
    pub state: Value,
    pub offset: u64,
    pub error: Option<String>,
}

pub struct LogFile {
    pub file: PathBuf,
    pub size: u64,
    pub mtime: f64,
}

pub fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_nanos() as f64 / 1e6)
}

/// Lists log files under a folder. Missing folders give an empty list.
pub fn list_logs(base: &Path, endings: &[&str], out: &mut Vec<LogFile>) {
    let Ok(dir) = std::fs::read_dir(base) else { return };
    for entry in dir.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            list_logs(&entry.path(), endings, out);
        } else if kind.is_file() && endings.iter().any(|e| entry.file_name().to_string_lossy().ends_with(e)) {
            // Asking the path, not the directory entry: Windows can list a stale size for a file being written.
            if let Ok(m) = std::fs::metadata(entry.path()) {
                out.push(LogFile { file: entry.path(), size: m.len(), mtime: mtime_ms(&m) });
            }
        }
    }
}

/// Calls `on_line` with each complete line from `offset` on. Returns the offset after the last one.
pub fn each_line(file: &Path, offset: u64, mut on_line: impl FnMut(&[u8])) -> std::io::Result<u64> {
    let mut f = File::open(file)?;
    f.seek(SeekFrom::Start(offset))?;
    let source: Box<dyn Read> = if is_zst(file) { Box::new(zstd::Decoder::new(f)?) } else { Box::new(f) };
    let mut reader = BufReader::with_capacity(1 << 20, source);
    let (mut line, mut consumed) = (Vec::new(), offset);
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 || line.last() != Some(&b'\n') {
            return Ok(consumed); // an unfinished last line is read next time
        }
        consumed += line.len() as u64;
        line.pop();
        on_line(&line);
    }
}

pub fn is_zst(file: &Path) -> bool {
    file.extension().is_some_and(|e| e == "zst")
}

pub fn has(buf: &[u8], text: &str) -> bool {
    memchr::memmem::find(buf, text.as_bytes()).is_some()
}

pub fn line_start(buf: &[u8]) -> &[u8] {
    &buf[..buf.len().min(200)]
}

pub fn folder_name(dir: &str) -> String {
    dir.split(['/', '\\']).filter(|s| !s.is_empty()).next_back().unwrap_or("").to_string()
}

pub fn squash(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

pub fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

pub fn string(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

pub fn int(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).unwrap_or(0)
}

/// Reads "2026-12-26T02:05:29.201Z" (or with an offset) as milliseconds since 1970.
pub fn parse_time(v: &Value) -> Option<i64> {
    let s = v.as_str()?;
    let b = s.as_bytes();
    let n = |from: usize, to: usize| s.get(from..to)?.parse::<i64>().ok();
    let (y, m, d, h, min, sec) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let mut i = 19;
    let mut ms = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let mut scale = 100;
        while let Some(c) = b.get(i).filter(|c| c.is_ascii_digit()) {
            ms += (c - b'0') as i64 * scale;
            scale /= 10;
            i += 1;
        }
    }
    let shift = match b.get(i) {
        Some(b'+') => n(i + 1, i + 3)? * 60 + n(i + 4, i + 6)?,
        Some(b'-') => -(n(i + 1, i + 3)? * 60 + n(i + 4, i + 6)?),
        _ => 0,
    };
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * m + 2) / 5 + d - 1 - 719_468;
    Some((((days * 24 + h) * 60 + min - shift) * 60 + sec) * 1000 + ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn times() {
        assert_eq!(parse_time(&json!("1970-01-01T00:00:00Z")), Some(0));
        assert_eq!(parse_time(&json!("2026-12-26T02:05:29.201Z")), Some(1_798_250_729_201));
        assert_eq!(parse_time(&json!("2024-02-29T23:30:00.5-01:30")), Some(1_709_254_800_500));
        assert_eq!(parse_time(&json!("nonsense")), None);
        assert_eq!(parse_time(&json!(null)), None);
    }

    #[test]
    fn folders() {
        assert_eq!(folder_name(r"C:\work\shop\"), "shop");
        assert_eq!(folder_name("/home/me/shop"), "shop");
        assert_eq!(folder_name(""), "");
    }
}
