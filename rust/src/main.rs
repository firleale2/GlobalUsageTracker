//! Global Usage Tracker as one self-contained program. A port of server.mjs that serves the same page.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod antigravity;
mod claude;
mod codex;
mod common;
mod prices;
mod store;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use store::{Res, Store};

const PAGE: &str = include_str!("../../public/index.html");
const NAME: &str = "Global Usage Tracker";
const IDENTITY: &str = concat!("Global Usage Tracker ", env!("CARGO_PKG_VERSION"));

struct App {
    store: Store,
    /// One channel per open page, for live updates.
    pages: Mutex<Vec<Sender<String>>>,
    open: AtomicUsize,
}

fn main() {
    if let Err(e) = run() {
        report(&format!("{NAME} could not start.\n\n{e}"));
        std::process::exit(1);
    }
}

fn run() -> Res<()> {
    let window = !std::env::args().any(|a| a == "--no-window");
    let Some((listener, port)) = listen(window)? else { return Ok(()) };
    let app = Arc::new(App { store: Store::open(data_dir())?, pages: Mutex::default(), open: AtomicUsize::new(0) });

    let server = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = server.clone();
            std::thread::spawn(move || {
                let _ = handle(&app, stream);
            });
        }
    });
    let scanner = app.clone();
    std::thread::spawn(move || scan_forever(&scanner));
    let pricer = app.clone();
    std::thread::spawn(move || {
        if prices::refresh(&pricer.store.data) && !pricer.store.status.lock().unwrap().scanning {
            tell(&pricer, "data");
        }
    });
    if window {
        open_window(port);
    }

    // Close with the window: exit once nobody has been connected for a while.
    let mut idle_since = Instant::now();
    loop {
        std::thread::sleep(Duration::from_secs(2));
        if !window || app.open.load(Ordering::Relaxed) > 0 || app.store.status.lock().unwrap().scanning {
            idle_since = Instant::now();
        } else if idle_since.elapsed() > Duration::from_secs(25) {
            return Ok(());
        }
    }
}

/// Usage history goes in a "data" folder beside the program if there is one, otherwise in the user's own app folder.
fn data_dir() -> PathBuf {
    if let Some(dir) = common::env_path("USAGE_TRACKER_DATA") {
        return dir;
    }
    let beside = std::env::current_exe().ok().and_then(|e| Some(e.parent()?.join("data")));
    if let Some(dir) = beside.filter(|d| d.join("usage.sqlite").exists()) {
        return dir;
    }
    if cfg!(windows) {
        common::env_path("LOCALAPPDATA").unwrap_or_else(|| common::home().join("AppData").join("Local")).join("GlobalUsageTracker")
    } else {
        common::env_path("XDG_DATA_HOME").unwrap_or_else(|| common::home().join(".local").join("share")).join("global-usage-tracker")
    }
}

/// Takes the usual port. If this version is already running there, opens its page and returns None.
/// Another version, such as the old one just after an update, is left alone and the next port is used.
fn listen(window: bool) -> Res<Option<(TcpListener, u16)>> {
    if let Some(port) = std::env::var("PORT").ok().and_then(|p| p.parse().ok()) {
        return Ok(Some((TcpListener::bind(("127.0.0.1", port))?, port)));
    }
    for port in 4788..4798 {
        match TcpListener::bind(("127.0.0.1", port)) {
            Ok(l) => return Ok(Some((l, port))),
            Err(_) if is_tracker(port) => {
                if window {
                    open_window(port);
                }
                return Ok(None);
            }
            Err(_) => {} // another program is using it
        }
    }
    Err("Ports 4788 to 4797 are all in use by other programs.".into())
}

fn is_tracker(port: u16) -> bool {
    let ask = || -> std::io::Result<String> {
        let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(1))?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        write!(s, "GET /api/version HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")?;
        let mut text = Vec::new();
        s.take(4096).read_to_end(&mut text)?;
        Ok(String::from_utf8_lossy(&text).into_owned())
    };
    ask().is_ok_and(|t| t.starts_with("HTTP/1.1 200") && t.trim_end().ends_with(&format!("\n{IDENTITY}")))
}

fn scan_forever(app: &Arc<App>) {
    let every = std::env::var("USAGE_TRACKER_SCAN_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000);
    let ticker = app.clone();
    std::thread::spawn(move || {
        while ticker.store.status.lock().unwrap().scanning {
            tell(&ticker, "progress");
            std::thread::sleep(Duration::from_millis(500));
        }
    });
    loop {
        let first = app.store.status.lock().unwrap().scanning;
        let result = app.store.scan(first);
        let kind = {
            let mut s = app.store.status.lock().unwrap();
            s.scanning = false;
            match result {
                Ok(added) => {
                    let recovered = s.problem.take().is_some();
                    (first || recovered || added > 0).then_some("data")
                }
                Err(e) => {
                    s.problem = Some(e.to_string());
                    Some("progress")
                }
            }
        };
        if let Some(kind) = kind {
            tell(app, kind);
        }
        std::thread::sleep(Duration::from_millis(every));
    }
}

fn message(app: &App, kind: &str) -> String {
    format!("data: {}\n\n", json!({ "type": kind, "status": app.store.status.lock().unwrap().json() }))
}

fn tell(app: &App, kind: &str) {
    let text = message(app, kind);
    app.pages.lock().unwrap().retain(|p| p.send(text.clone()).is_ok());
}

/* ---------- web page ---------- */

fn reply(s: &mut TcpStream, status: &str, kind: &str, body: &[u8]) -> std::io::Result<()> {
    write!(s, "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len())?;
    s.write_all(body)
}

fn handle(app: &App, mut s: TcpStream) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    s.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut reader = BufReader::new(s.try_clone()?.take(64 * 1024));
    let (mut first, mut host) = (String::new(), String::new());
    reader.read_line(&mut first)?;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                host = value.trim().to_string();
            }
        }
    }
    // Only answer this machine's own page (blocks other sites from reading your data).
    let local = host.rsplit_once(':').is_some_and(|(h, p)| (h == "localhost" || h == "127.0.0.1") && !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()));
    if !local {
        return reply(&mut s, "403 Forbidden", "text/plain", b"");
    }
    let (path, query) = { let url = first.split(' ').nth(1).unwrap_or(""); url.split_once('?').unwrap_or((url, "")) };
    match path {
        "/" => reply(&mut s, "200 OK", "text/html; charset=utf-8", PAGE.as_bytes()),
        "/api/version" => reply(&mut s, "200 OK", "text/plain", IDENTITY.as_bytes()),
        "/api/data" => match app.store.payload(query.split('&').find_map(|p| p.strip_prefix("shift=")?.parse().ok()).unwrap_or(0)) {
            Ok(v) => reply(&mut s, "200 OK", "application/json", v.to_string().as_bytes()),
            Err(e) => reply(&mut s, "500 Internal Server Error", "text/plain; charset=utf-8", e.to_string().as_bytes()),
        },
        "/api/events" => {
            app.open.fetch_add(1, Ordering::Relaxed);
            let result = stream_events(app, &mut s);
            app.open.fetch_sub(1, Ordering::Relaxed);
            result
        }
        _ => reply(&mut s, "404 Not Found", "text/plain", b""),
    }
}

fn stream_events(app: &App, s: &mut TcpStream) -> std::io::Result<()> {
    let (tx, rx) = channel();
    app.pages.lock().unwrap().push(tx);
    s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")?;
    s.write_all(message(app, "progress").as_bytes())?;
    loop {
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(text) => s.write_all(text.as_bytes())?,
            Err(RecvTimeoutError::Timeout) => s.write_all(b":\n\n")?, // fails once the page has closed
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}

/* ---------- desktop ---------- */

fn open_window(port: u16) {
    let url = format!("http://localhost:{port}/");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let browser = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"].iter().filter_map(|v| common::env_path(v))
            .flat_map(|d| [d.join(r"Microsoft\Edge\Application\msedge.exe"), d.join(r"Google\Chrome\Application\chrome.exe")])
            .find(|p| p.exists());
        let opened = browser.is_some_and(|b| Command::new(b).arg(format!("--app={url}")).arg("--window-size=1180,900").spawn().is_ok());
        if !opened {
            const NO_CONSOLE: u32 = 0x0800_0000;
            let _ = Command::new("cmd").args(["/c", "start", "", &url]).creation_flags(NO_CONSOLE).spawn();
        }
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        if Command::new(opener).arg(&url).spawn().is_err() {
            println!("Open {url} in your browser.");
        }
    }
}

/// There is no console on Windows, so problems are shown in a message box.
fn report(text: &str) {
    #[cfg(windows)]
    if !std::env::args().any(|a| a == "--no-window") {
        #[link(name = "user32")]
        extern "system" {
            fn MessageBoxW(owner: *mut std::ffi::c_void, text: *const u16, title: *const u16, kind: u32) -> i32;
        }
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (text, title) = (wide(text), wide(NAME));
        // SAFETY: both strings end in zero and outlive the call.
        unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10) };
        return;
    }
    eprintln!("{text}");
}
