//! Which prices to use. Mirrors prices.mjs.
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::store::Res;

const ONLINE: &str = "https://raw.githubusercontent.com/firleale2/GlobalUsageTracker/main/prices.json";
const BUILT_IN: &str = include_str!("../../prices.json");
const MAX_BYTES: u64 = 1 << 20;

fn read(file: &Path) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    Some(text.trim_start_matches('\u{feff}').to_string())
}

fn saved(data: &Path) -> PathBuf {
    data.join("prices-online.json")
}

/// Whether text is like 2026-12-26 or 2026-12-26T18:00. A time tells two lists from one day apart.
fn is_date(text: &str) -> bool {
    let like = |shape: &str| text.len() == shape.len() && text.bytes().zip(shape.bytes()).all(|(c, s)| if s == b'0' { c.is_ascii_digit() } else { c == s });
    like("0000-00-00") || like("0000-00-00T00:00")
}

/// Returns the list if every part of it can be used.
fn check(text: &str) -> Option<Value> {
    let list: Value = serde_json::from_str(text).ok()?;
    let amount = |v: &Value| v.as_f64().is_some_and(|n| (0.0..=10_000.0).contains(&n));
    let rates = |r: &Value| ["input", "cached", "output"].iter().all(|k| amount(&r[k])) && ["cacheWrite", "cacheWrite1h"].iter().all(|k| r.get(k).is_none_or(amount));
    let source = |s: &Value| s["name"].is_string() && s["checked"].is_string() && s["url"].as_str().is_some_and(|u| u.starts_with("https://"));
    let model = |p: &Value| {
        rates(&p["standard"])
            && p.get("long").is_none_or(|long| rates(long) && p["longThreshold"].as_i64().is_some_and(|n| n > 0))
            && p.get("fastMultiplier").is_none_or(|m| amount(m) && m.as_f64() > Some(0.0))
    };
    let ok = list["format"] == 1
        && list["updated"].as_str().is_some_and(is_date)
        && list["sources"].as_array().is_some_and(|s| s.iter().all(source))
        && list["models"].as_object().is_some_and(|m| !m.is_empty() && m.values().all(model));
    ok.then_some(list)
}

/// Your own prices.json beside the program or in the data folder comes first, then whichever is newer: the fetched
/// list or the built-in one.
pub fn load(data: &Path) -> Res<Value> {
    let beside = std::env::current_exe().ok().and_then(|e| Some(e.parent()?.join("prices.json")));
    for file in beside.into_iter().chain([data.join("prices.json")]) {
        if let Some(text) = read(&file) {
            return serde_json::from_str(&text).map_err(|e| format!("{} has a mistake in it: {e}", file.display()).into());
        }
    }
    let built_in: Value = serde_json::from_str(BUILT_IN)?;
    let online = read(&saved(data)).and_then(|t| check(&t));
    Ok(online.filter(|o| o["updated"].as_str() > built_in["updated"].as_str()).unwrap_or(built_in))
}

/// Fetches the newest list. Returns whether it changed. Being offline, or getting something unusable, changes nothing.
pub fn refresh(data: &Path) -> bool {
    let url = std::env::var("USAGE_TRACKER_PRICES_URL").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| ONLINE.into());
    if url == "off" {
        return false; // stays offline
    }
    let Some(text) = fetch(&url).filter(|t| check(t).is_some()) else { return false };
    let file = saved(data);
    if read(&file).as_deref() == Some(&text) {
        return false;
    }
    let new = data.join("prices-online.json.new");
    std::fs::write(&new, text).and_then(|_| std::fs::rename(&new, &file)).is_ok()
}

fn fetch(url: &str) -> Option<String> {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    // Windows' own HTTPS and its list of trusted certificates.
    let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
    let agent: ureq::Agent = ureq::Agent::config_builder().tls_config(tls).timeout_global(Some(Duration::from_secs(10))).build().into();
    agent.get(url).call().ok()?.body_mut().with_config().limit(MAX_BYTES).read_to_string().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_list_is_usable() {
        assert!(check(BUILT_IN).is_some());
    }

    #[test]
    fn dates() {
        assert!(is_date("2026-12-26") && is_date("2026-12-26T18:00"));
        assert!(!is_date("2026-12-26T18") && !is_date("26/12/2026") && !is_date(""));
    }
}
