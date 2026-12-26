//! Claude Code (desktop app, CLI and IDE extensions). Mirrors sources/claude.mjs.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

use crate::common::*;

pub fn default_root() -> PathBuf {
    env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home().join(".claude"))
}

pub fn list_files(root: &Path) -> Vec<LogFile> {
    let mut out = Vec::new();
    list_logs(&root.join("projects"), &[".jsonl"], &mut out);
    out
}

// Only the fields that are needed: message text is skipped without being stored.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Line {
    r#type: Value,
    timestamp: Value,
    session_id: Value,
    agent_id: Value,
    is_sidechain: Value,
    effort: Value,
    cwd: Value,
    custom_title: Value,
    ai_title: Value,
    message: Option<Message>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Message {
    id: Value,
    model: Value,
    usage: Value,
}

pub fn parse_file(file: &Path, offset: u64) -> Parsed {
    let mut out = Parsed { offset, ..Default::default() };
    let mut index: HashMap<String, usize> = HashMap::new();
    let (events, titles) = (&mut out.events, &mut out.titles);

    let read = each_line(file, offset, |buf| {
        let is_title = buf.starts_with(br#"{"type":"custom-title""#) || buf.starts_with(br#"{"type":"ai-title""#);
        if !is_title && !(has(buf, r#""type":"assistant""#) && has(buf, r#""usage":"#)) {
            return;
        }
        let Ok(d) = serde_json::from_slice::<Line>(buf) else { return };
        let session = string(&d.session_id);
        if is_title {
            let Some(id) = session else { return };
            let t = titles.entry(id).or_default();
            if let Some(name) = string(&d.custom_title).filter(|s| !s.is_empty()) {
                t.title = Some(name);
            } else if let Some(name) = string(&d.ai_title).filter(|s| !s.is_empty()) {
                t.ai_title = Some(name);
            }
            return;
        }
        let Some(m) = d.message else { return };
        let (Some(id), u) = (string(&m.id), &m.usage) else { return };
        if d.r#type != "assistant" || !u.is_object() || m.model == "<synthetic>" {
            return;
        }
        let (write, cached) = (int(&u["cache_creation_input_tokens"]), int(&u["cache_read_input_tokens"]));
        let sub = d.is_sidechain == true;
        let ev = Event {
            id: id.clone(),
            ts: parse_time(&d.timestamp),
            root: session.clone(),
            thread: string(&d.agent_id).or_else(|| session.clone()),
            sub,
            model: Some(string(&m.model).unwrap_or_else(|| "unknown".into())),
            effort: string(&d.effort).unwrap_or_default(),
            tier: if u["speed"] == "fast" { "fast".into() } else { "default".into() },
            input: int(&u["input_tokens"]) + cached + write,
            cached,
            write,
            write1h: int(&u["cache_creation"]["ephemeral_1h_input_tokens"]),
            output: int(&u["output_tokens"]),
            reasoning: int(&u["output_tokens_details"]["thinking_tokens"]),
        };
        // One response is logged once per content block, and early lines can hold a partial output count.
        match index.get(&id) {
            Some(&i) => {
                if ev.output > events[i].output {
                    events[i] = ev;
                }
            }
            None => {
                index.insert(id, events.len());
                events.push(ev);
            }
        }
        if let (false, Some(cwd), Some(id)) = (sub, string(&d.cwd).filter(|c| !c.is_empty()), session) {
            titles.entry(id).or_default().project.get_or_insert_with(|| folder_name(&cwd));
        }
    });
    match read {
        Ok(end) => out.offset = end,
        Err(e) => out.error = Some(e.to_string()),
    }
    out
}
