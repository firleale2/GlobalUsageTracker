//! Codex (ChatGPT desktop app and CLI). Mirrors sources/codex.mjs.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::common::*;

pub fn default_root() -> PathBuf {
    env_path("CODEX_HOME").unwrap_or_else(|| home().join(".codex"))
}

pub fn list_files(root: &Path) -> Vec<LogFile> {
    let mut out = Vec::new();
    for dir in ["sessions", "archived_sessions"] {
        list_logs(&root.join(dir), &[".jsonl", ".jsonl.zst"], &mut out);
    }
    out
}

/// What must be remembered to carry on reading a log later. Field names match the Node version's.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    model: Option<String>,
    effort: Option<String>,
    tier: String,
    thread: Option<String>,
    root: Option<String>,
    sub: u8,
    records: bool,
    last_total: Option<String>,
}

impl State {
    fn event(&self, id: String, ts: Option<i64>, u: &Value, thread: Option<String>, root: Option<String>, model: Option<String>) -> Event {
        Event {
            id, ts, root, thread, model,
            sub: self.sub == 1,
            effort: self.effort.clone().unwrap_or_default(),
            tier: if self.tier == "priority" { "fast".into() } else { self.tier.clone() },
            input: int(&u["input_tokens"]),
            cached: int(&u["cached_input_tokens"]),
            write: int(&u["cache_write_input_tokens"]),
            write1h: 0,
            output: int(&u["output_tokens"]),
            reasoning: int(&u["reasoning_output_tokens"]),
        }
    }
}

pub fn parse_file(file: &Path, offset: u64, state: Option<Value>) -> Parsed {
    let mut st: State = state.and_then(|s| serde_json::from_value(s).ok()).unwrap_or(State {
        model: None, effort: None, tier: "default".into(), thread: None, root: None, sub: 0, records: false, last_total: None,
    });
    let mut out = Parsed { offset, ..Default::default() };
    let (events, limit) = (&mut out.events, &mut out.limit);

    let read = each_line(file, offset, |buf| {
        let head = line_start(buf);
        let is_record = has(head, r#""type":"token_usage_record""#);
        let is_count = !is_record && has(head, r#""type":"token_count""#);
        if !is_record && !is_count && !has(head, r#""type":"turn_context""#)
            && !has(head, r#""type":"thread_settings_applied""#) && !has(head, r#""type":"session_meta""#) {
            return;
        }
        let Ok(d) = serde_json::from_slice::<Value>(buf) else { return };
        let (p, ts) = (&d["payload"], parse_time(&d["timestamp"]));

        if d["type"] == "session_meta" {
            if st.thread.is_some() {
                return; // a forked log can repeat its parent's header
            }
            st.thread = string(&p["id"]);
            st.root = string(&p["session_id"]).or_else(|| string(&p["id"]));
            st.sub = p["source"].is_object() as u8;
        } else if d["type"] == "turn_context" {
            st.model = string(&p["model"]);
            st.effort = string(&p["effort"]);
        } else if p["type"] == "thread_settings_applied" {
            st.tier = string(&p["thread_settings"]["service_tier"]).unwrap_or_else(|| "default".into());
        } else if is_record {
            st.records = true;
            let Some(id) = string(&p["response_id"]) else { return };
            let thread = string(&p["thread_id"]);
            let root = string(&p["session_id"]).or_else(|| thread.clone());
            let model = string(&p["model"]).or_else(|| st.model.clone());
            events.push(st.event(id, ts, &p["usage"], thread, root, model));
        } else if is_count {
            let rl = &p["rate_limits"];
            if rl["limit_id"] == "codex" && rl["primary"].is_object() {
                let mut l = json!({ "ts": ts, "plan": rl["plan_type"], "primary": rl["primary"] });
                if let Some(second) = rl.get("secondary") {
                    l["secondary"] = second.clone();
                }
                *limit = Some(l);
            }
            // Logs from before per-response records existed only have running totals, which can repeat.
            let info = &p["info"];
            if !st.records && info["last_token_usage"].is_object() {
                let total = info["total_token_usage"].to_string();
                if st.last_total.as_ref() != Some(&total) {
                    st.last_total = Some(total);
                    let id = format!("tc:{}:{}:{}", st.thread.as_deref().unwrap_or("null"), d["timestamp"].as_str().unwrap_or(""), info["total_token_usage"]["total_tokens"]);
                    events.push(st.event(id, ts, &info["last_token_usage"], st.thread.clone(), st.root.clone(), st.model.clone()));
                }
            }
        }
    });
    match read {
        Ok(end) => out.offset = end,
        Err(e) => out.error = Some(e.to_string()),
    }
    for ev in &mut out.events {
        // responses logged before the first turn header
        ev.model.get_or_insert_with(|| st.model.clone().unwrap_or_else(|| "unknown".into()));
    }
    out.state = serde_json::to_value(&st).unwrap_or(Value::Null);
    out
}

/// Still used while Codex has its database locked.
static LAST_TITLES: Mutex<Option<HashMap<String, (String, String)>>> = Mutex::new(None);

/// Chat names live in Codex's own database, not in the logs.
pub fn read_titles(root: &Path) -> HashMap<String, (String, String)> {
    // Codex numbers this file by schema version (state_5.sqlite today), so use the newest.
    let newest = std::fs::read_dir(root).into_iter().flatten().flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let version: u32 = name.strip_prefix("state_")?.strip_suffix(".sqlite")?.parse().ok()?;
            Some((version, e.path()))
        })
        .max();
    let read = |path: PathBuf| -> rusqlite::Result<HashMap<String, (String, String)>> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(std::time::Duration::from_secs(1))?;
        let mut q = db.prepare("SELECT id, name, substr(title,1,120), cwd FROM threads")?;
        let rows = q.query_map([], |r| {
            let text = |i| r.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
            let (name, title) = (text(1)?, text(2)?);
            Ok((text(0)?, (squash(if name.is_empty() { &title } else { &name }), folder_name(&text(3)?))))
        })?;
        rows.collect()
    };
    let mut last = LAST_TITLES.lock().unwrap();
    if let Some(titles) = newest.and_then(|(_, path)| read(path).ok()) {
        *last = Some(titles);
    }
    last.clone().unwrap_or_default()
}
