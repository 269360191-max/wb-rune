#![allow(unused_unsafe)]
//! WB Rune — a lightweight native Rust shell for WorkBuddy's core chat.
//!
//! Uses the official `codebuddy --serve` CLI (ACP over HTTP) as the backend:
//! the CLI handles auth and all model/agent traffic, so the server sees a
//! normal official client. This shell owns the window, menus, shortcuts and
//! a minimal built-in web UI rendered in system WKWebView. No Electron,
//! no Chromium — the heavy WorkBuddy desktop UI is not involved.

mod metrics;
mod server;
mod session_delete;

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadOnly};
use objc2_app_kit::{
    NSAlert, NSApplication, NSApplicationActivationPolicy, NSApplicationDelegate, NSApp,
    NSControl, NSControlTextEditingDelegate,
    NSAutoresizingMaskOptions, NSBackingStoreType, NSColor, NSEventModifierFlags, NSMenu,
    NSMenuItem, NSOpenPanel, NSSavePanel, NSScreen, NSTextField, NSTextFieldDelegate, NSTextView, NSView, NSWindow, NSWindowStyleMask,
    NSWindowTitleVisibility, NSWorkspace,
};
use objc2_core_foundation::CGFloat;
use objc2_foundation::{
    MainThreadMarker, NSArray, NSError, NSNumber, NSPoint, NSRect, NSSize, NSString, NSURL, NSURLRequest,
};
use objc2_web_kit::{
    WKFrameInfo, WKOpenPanelParameters, WKNavigation, WKScriptMessage, WKScriptMessageHandler,
    WKUIDelegate, WKUserContentController, WKWebView, WKWebViewConfiguration,
};

pub struct Ivars {
    window: RefCell<Option<Retained<NSWindow>>>,
    web_view: RefCell<Option<Retained<WKWebView>>>,
    url_field: RefCell<Option<Retained<NSTextField>>>,
    address_visible: Cell<bool>,
}

fn ns(s: &str) -> Retained<NSString> { NSString::from_str(s) }
fn mtm() -> MainThreadMarker { MainThreadMarker::new().expect("must run on main thread") }

unsafe extern "C" {
    fn pipe(fds: *mut i32) -> i32;
}

/// Discover the standalone CLI without selecting the WorkBuddy.app copy.
fn cli_path() -> Option<PathBuf> {
    let override_path = std::env::var_os("WB_RUNE_CLI").map(PathBuf::from);
    let path = std::env::var_os("PATH").unwrap_or_default();
    override_path.into_iter()
        .chain([
            home().join(".local/bin/codebuddy"),
            PathBuf::from("/opt/homebrew/bin/codebuddy"),
            PathBuf::from("/usr/local/bin/codebuddy"),
        ])
        .chain(std::env::split_paths(&path).map(|dir| dir.join("codebuddy")))
        .filter_map(|candidate| candidate.canonicalize().ok())
        .find(|candidate| {
            candidate.is_file() && !candidate.components().any(|part| part.as_os_str() == "WorkBuddy.app")
        })
}
const PORT: u16 = 18888;

fn ui_port() -> u16 {
    static UI_PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
    *UI_PORT.get_or_init(|| std::env::var("WB_RUNE_UI_PORT").ok()
        .and_then(|port| port.parse().ok())
        .filter(|port| *port > 1023 && *port != PORT)
        .unwrap_or(PORT + 1))
}

fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_else(std::env::temp_dir)
}

fn default_workspace() -> PathBuf {
    let documents = home().join("Documents");
    std::env::var_os("WB_RUNE_WORKSPACE").map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir())
        .unwrap_or_else(|| if documents.is_dir() { documents } else { home() })
}

/// URL of the locally-served built-in UI. We serve our own HTML through a
/// tiny built-in HTTP server (see `web.rs`) so WKWebView can use fetch/SSE
/// against the CLI's ACP endpoint without file:// origin restrictions.
fn app_url() -> String {
    let base = format!("http://127.0.0.1:{}/", ui_port());
    let args: Vec<String> = std::env::args().collect();
    // `--selftest` makes the UI exercise its own interactions and report back.
    // `--panel model|mode|cwd` leaves that popover open for visual inspection.
    if args.iter().any(|a| a == "--selftest") {
        let panel = args.iter().position(|a| a == "--panel")
            .and_then(|i| args.get(i + 1))
            .map(|s| s.as_str())
            .unwrap_or("");
        return if panel.is_empty() {
            format!("{}?selftest=1", base)
        } else {
            format!("{}?selftest=1&panel={}", base, panel)
        };
    }
    // `open -a "WB Rune" --args --query "some text"` auto-sends a message.
    if let Some(i) = args.iter().position(|a| a == "--query") {
        if let Some(q) = args.get(i + 1) {
            let mut enc = String::new();
            for b in q.bytes() {
                match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => enc.push(b as char),
                    _ => enc.push_str(&format!("%{:02X}", b)),
                }
            }
            return format!("{}?q={}", base, enc);
        }
    }
    base
}

/// The backend may be our own spawned CLI or an already-running, already
/// signed-in instance (the interactive TUI advertises one). Whichever we bind
/// to is stored here so the proxy follows the decision.
static BACKEND_PORT: std::sync::atomic::AtomicU16 =
    std::sync::atomic::AtomicU16::new(PORT);

pub fn acp_base() -> String {
    let port = BACKEND_PORT.load(std::sync::atomic::Ordering::Relaxed);
    format!("http://127.0.0.1:{}", port)
}

fn set_backend(port: u16) {
    BACKEND_PORT.store(port, std::sync::atomic::Ordering::Relaxed);
}

/// One-shot HTTP GET against a local port; returns the body when the service
/// answers at all. Used only for health/auth probes.
fn probe(port: u16, path: &str) -> Option<String> {
    use std::io::{Read as _, Write as _};
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_millis(900))).ok();
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-codebuddy-request: wb-rune\r\nConnection: close\r\n\r\n",
        path, port
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).to_string();
    text.split_once("\r\n\r\n").map(|(_, b)| b.to_string())
}

fn port_is_signed_in(port: u16) -> bool {
    probe(port, "/api/v1/auth/account/status")
        .map(|b| b.contains("\"authenticated\":true"))
        .unwrap_or(false)
}

/// Port advertised by whichever CLI process most recently opened its web
/// server — the interactive TUI writes this file.
fn advertised_port() -> Option<u16> {
    let path = home().join(".codebuddy").join("web-ui-port.json");
    let text = std::fs::read_to_string(path).ok()?;
    let key = "\"port\"";
    let at = text.rfind(key)? + key.len();
    let rest = &text[at..];
    let start = rest.find(|c: char| c.is_ascii_digit())?;
    let digits: String = rest[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// Tell the user why nothing is happening: the standalone CLI is missing.
/// WB Rune deliberately does not fall back to the copy inside WorkBuddy.app —
/// that build cannot complete a login from a third-party shell.
fn show_missing_cli_alert() {
    let alert = NSAlert::new(mtm());
    alert.setMessageText(&ns("找不到 CodeBuddy 命令行"));
    alert.setInformativeText(&ns(
        "WB Rune 需要独立安装的 codebuddy CLI 来提供对话与登录。\n\n\
         装好后重开 WB Rune 即可：\n\
         npm install -g @tencent-ai/codebuddy\n\n\
         （WB Rune 不使用 WorkBuddy 应用内置的那份，它无法在第三方壳里完成登录。）",
    ));
    let _: i64 = unsafe { msg_send![&alert, runModal] };
}

/// Holds the write end of the parent-liveness pipe for the whole lifetime of
/// the process. Dropping it (at exit) produces the EOF that tells the CLI to
/// shut itself down.
static LIVENESS_WRITE_END: std::sync::Mutex<Option<std::fs::File>> =
    std::sync::Mutex::new(None);

/// Create a pipe the CLI can watch for the shell's death.
///
/// The CLI reads `CODEBUDDY_PARENT_LIVENESS_FD` and exits as soon as that
/// descriptor reports EOF/error. We keep the write end in this process and
/// hand the read end to the child, so the CLI shuts itself down when the
/// window closes instead of lingering as an orphan holding its port.
///
/// Returns the read-end descriptor number for the child.
fn parent_liveness_pipe() -> Option<i32> {
    use std::os::unix::io::FromRawFd;
    let mut fds = [0i32; 2];
    // pipe() gives descriptors without FD_CLOEXEC, which is what we want:
    // the child needs the read end to survive the exec.
    let rc = unsafe { pipe(fds.as_mut_ptr()) };
    if rc != 0 {
        return None;
    }
    let (read_fd, write_fd) = (fds[0], fds[1]);
    let write_end = unsafe { std::fs::File::from_raw_fd(write_fd) };
    if let Ok(mut guard) = LIVENESS_WRITE_END.lock() {
        *guard = Some(write_end);
    }
    Some(read_fd)
}

/// Ensure the official `codebuddy --serve` CLI is running. The CLI owns
/// authentication and all agent/model traffic; we only talk to its local ACP.
fn ensure_cli_running() {
    use std::process::{Command, Stdio};
    // 1. Our own service, already up and signed in.
    if port_is_signed_in(PORT) {
        set_backend(PORT);
        log(&format!("reusing signed-in CLI on {PORT}"));
        return;
    }
    // 2. Any other signed-in CLI instance (e.g. the interactive TUI). Attaching
    //    to it inherits the account the user actually logged into.
    if let Some(port) = advertised_port() {
        if port != PORT && port_is_signed_in(port) {
            set_backend(port);
            log(&format!("attached to signed-in CLI on {port}"));
            return;
        }
    }
    // 3. Nothing signed in: spawn our own and let it run unauthenticated.
    set_backend(PORT);
    if std::net::TcpStream::connect(format!("127.0.0.1:{}", PORT)).is_ok() {
        if let Ok(mut g) = GATEWAY_PW.lock() { *g = read_gateway_password(); }
        log("CLI service already running");
        return;
    }
    let mut path = std::env::var("PATH").unwrap_or_default();
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        if Path::new(dir).is_dir() && !path.split(':').any(|p| p == dir) {
            path.push(':');
            path.push_str(dir);
        }
    }
    // The standalone CLI is a self-contained Mach-O binary: it needs no node
    // runtime and nothing from the WorkBuddy desktop app.
    let Some(program) = cli_path() else {
        log("no standalone codebuddy CLI found");
        show_missing_cli_alert();
        return;
    };
    // Keep the CLI's own diagnostics: a silent failure here looks like a dead
    // app, so the log is the only way to tell "not started" from "crashed".
    let log_dir = home().join(".wb-rune");
    let _ = std::fs::create_dir_all(&log_dir);
    let open_log = || {
        std::fs::OpenOptions::new()
            .create(true).append(true).open(log_dir.join("cli.log")).ok()
    };
    let stderr = match open_log() { Some(f) => Stdio::from(f), None => Stdio::null() };
    let stdout = match open_log() { Some(f) => Stdio::from(f), None => Stdio::null() };
    log(&format!("starting CLI via {} (PATH={})", program.display(), path));
    let mut cmd = Command::new(&program);
    // Parent-liveness pipe: the CLI watches the read end and exits when it
    // sees EOF. Without this the CLI outlives the shell and keeps its port
    // (and its memory) bound after the window is closed.
    let liveness_fd = parent_liveness_pipe();
    {
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        let keep = liveness_fd;
        unsafe {
            cmd.pre_exec(move || {
                // Close descriptors inherited from the launcher (sandbox IPC
                // sockets and the like). A child that keeps them open can
                // wedge the CLI's own server on startup. The liveness read end
                // must survive, or the CLI would see EOF and quit at once.
                for fd in 3..512 {
                    if Some(fd) == keep { continue; }
                    let _ = std::fs::File::from_raw_fd(fd);
                }
                Ok(())
            });
        }
    }
    match cmd
        .args(["--serve", "--port", &PORT.to_string()])
        // A clean environment: a GUI app inherits whatever its launcher had,
        // and stray sandbox/tooling variables make the CLI hang on startup.
        .env_clear()
        .env("HOME", home())
        .env("PATH", &path)
        .env("TMPDIR", std::env::temp_dir())
        .env("LANG", "en_US.UTF-8")
        // Set after env_clear(), which would otherwise wipe it.
        .env(
            "CODEBUDDY_PARENT_LIVENESS_FD",
            liveness_fd.map(|fd| fd.to_string()).unwrap_or_default(),
        )
        // A neutral working directory: the CLI scans its cwd for a project
        // and the home folder is far too big to walk.
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(stdout).stderr(stderr)
        .spawn()
    {
        Ok(child) => {
            log(&format!("started official CLI pid={}", child.id()));
            // Give it a moment to bind the port.
            for _ in 0..40 {
                if std::net::TcpStream::connect(format!("127.0.0.1:{}", PORT)).is_ok() {
                    if let Ok(mut g) = GATEWAY_PW.lock() { *g = read_gateway_password(); }
                    let cookie = gateway_login(PORT);
                    if let Ok(mut g) = GATEWAY_COOKIE.lock() { *g = cookie.clone(); }
                    log(match cookie.is_some() {
                        true => "CLI service ready (gateway session established)",
                        false => "CLI service ready (no gateway session)",
                    });
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            log("CLI service did not become ready in time");
        }
        Err(e) => log(&format!("failed to start CLI: {}", e)),
    }
}

/// The CLI gates its HTTP API behind a per-process gateway password. We read it
/// straight out of the CLI's own settings file (only that one field) and let the
/// proxy attach it, so the page never has to know about it.
static GATEWAY_PW: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn read_gateway_password() -> Option<String> {
    let path = home().join(".codebuddy").join("settings.json");
    let text = std::fs::read_to_string(path).ok()?;
    // The file also contains `"auth":"password"`, so the key must be matched
    // with its colon — a plain value search returns the literal word.
    let key = "\"password\"";
    let mut from = 0;
    while let Some(rel) = text[from..].find(key) {
        let at = from + rel + key.len();
        let rest = text[at..].trim_start();
        // `"auth":"password"` puts the key later; only a colon right after the
        // closing quote marks the real field, everything else keeps scanning.
        if let Some(after_colon) = rest.strip_prefix(':') {
            let after_colon = after_colon.trim_start();
            if let Some(body) = after_colon.strip_prefix('"') {
                if let Some(end) = body.find('"') {
                    let pw = body[..end].trim().to_string();
                    return if pw.is_empty() { None } else { Some(pw) };
                }
            }
        }
        from = at;
    }
    None
}

pub fn gateway_password() -> String {
    if let Ok(guard) = GATEWAY_PW.lock() {
        if let Some(pw) = guard.as_ref() {
            if !pw.is_empty() {
                return pw.clone();
            }
        }
    }
    let pw = read_gateway_password().unwrap_or_default();
    if let Ok(mut guard) = GATEWAY_PW.lock() {
        *guard = Some(pw.clone());
    }
    pw
}

/// The HTTP gateway wants a *session*, not just the password: POST the
/// password once, keep the cookie, and let the proxy present it. This is what
/// lets the shell run headlessly — no terminal, no interactive login.
static GATEWAY_COOKIE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn gateway_login(port: u16) -> Option<String> {
    use std::io::{Read as _, Write as _};
    let pw = gateway_password();
    if pw.is_empty() {
        return None;
    }
    let body = format!("{{\"password\":\"{pw}\"}}");
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_millis(1500))).ok();
    let req = format!(
        "POST /api/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nx-codebuddy-request: wb-rune\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(), body
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).to_string();
    if !text.contains("\"success\":true") {
        return None;
    }
    // Collect every Set-Cookie's name=value pair, dropping attributes.
    let mut jar: Vec<String> = Vec::new();
    for line in text.lines() {
        let low = line.to_ascii_lowercase();
        if !low.starts_with("set-cookie:") {
            continue;
        }
        let value = line[11..].trim();
        if let Some(pair) = value.split(';').next() {
            if pair.contains('=') {
                jar.push(pair.trim().to_string());
            }
        }
    }
    if jar.is_empty() { None } else { Some(jar.join("; ")) }
}

/// Last login attempt, so a gateway that is still booting is retried at most
/// a few times a second instead of on every proxied request.
static LAST_LOGIN: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

pub fn gateway_cookie() -> String {
    // The account status and ACP startup requests often arrive together.
    // They share the first gateway login instead of racing an empty cookie.
    let Ok(mut cookie) = GATEWAY_COOKIE.lock() else { return String::new() };
    if let Some(value) = cookie.as_ref() {
        return value.clone();
    }
    let Ok(mut last) = LAST_LOGIN.lock() else { return String::new() };
    if last.is_some_and(|time| time.elapsed() < Duration::from_secs(2)) {
        return String::new();
    }
    *last = Some(std::time::Instant::now());
    let port = BACKEND_PORT.load(std::sync::atomic::Ordering::Relaxed);
    *cookie = gateway_login(port);
    cookie.clone().unwrap_or_default()
}

/// Appearance preference: "system" | "light" | "dark".
fn theme_path() -> PathBuf {
    home().join(".wb-rune").join("theme")
}

/// The mode the shell persists; the page reads the same value at load.
pub fn theme_mode() -> String {
    let raw = std::fs::read_to_string(theme_path()).unwrap_or_default();
    let mode = raw.trim().to_string();
    match mode.as_str() {
        "light" | "dark" | "system" => mode,
        _ => "system".to_string(),
    }
}

fn write_theme(mode: &str) {
    let dir = home().join(".wb-rune");
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(theme_path(), mode);
}

/// Pin the whole app — window chrome included — to one appearance.
fn apply_appearance(mode: &str) {
    let name = match mode {
        "dark" => Some(unsafe { objc2_app_kit::NSAppearanceNameDarkAqua }),
        "light" => Some(unsafe { objc2_app_kit::NSAppearanceNameAqua }),
        _ => None,
    };
    match name {
        Some(n) => {
            if let Some(a) = objc2_app_kit::NSAppearance::appearanceNamed(unsafe { n }) {
                NSApp(mtm()).setAppearance(Some(&a));
            }
        }
        None => {
            // Back to following the system.
            NSApp(mtm()).setAppearance(None);
        }
    }
}

/// Append a line to the app log (used for diagnostics).
pub fn debug_log(msg: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true).append(true).open(home().join(".wb-rune/app.log"))
    {
        use std::io::Write as _;
        let _ = writeln!(f, "[proxy] {msg}");
    }
}

fn log(msg: &str) {
    eprintln!("[wb-rune] {msg}");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true).append(true).open(home().join(".wb-rune/app.log"))
    {
        use std::io::Write as _;
        let _ = writeln!(f, "{msg}");
    }
}

unsafe fn add_shortcut(menu: &NSMenu, title: &str, action: Sel, key: &str, extra: NSEventModifierFlags) -> Retained<NSMenuItem> {
    let item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
        &ns(title),
        Some(action),
        &ns(key),
    );
    item.setKeyEquivalentModifierMask(NSEventModifierFlags::Command | extra);
    menu.addItem(&item);
    item
}

unsafe fn add_web_shortcut(menu: &NSMenu, title: &str, id: &str, key: &str, extra: NSEventModifierFlags) {
    let item = unsafe { add_shortcut(menu, title, sel!(runWebCommand:), key, extra) };
    unsafe { item.setRepresentedObject(Some(&ns(id))) };
}

fn js_string(value: &str) -> String {
    let mut escaped = String::from("'");
    for ch in value.chars() {
        if ch == '\\' || ch == '\'' {
            escaped.push('\\');
            escaped.push(ch);
        } else if ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}') {
            use std::fmt::Write as _;
            let _ = write!(escaped, "\\u{:04x}", ch as u32);
        } else {
            escaped.push(ch);
        }
    }
    escaped.push('\'');
    escaped
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "WBRuneAppDelegate"]
    #[ivars = Ivars]
    pub struct AppDelegate;

    impl AppDelegate {
        #[unsafe(method(reloadPage:))]
        fn reload_page(&self, _sender: Option<&AnyObject>) {
            if let Some(web) = self.ivars().web_view.borrow().as_ref() {
                let _: Option<Retained<WKNavigation>> = unsafe { web.reload() };
            }
        }

        #[unsafe(method(reloadSessionURL:))]
        fn reload_session_url(&self, _sender: Option<&AnyObject>) {
            self.load_session_url();
        }

        #[unsafe(method(openInDefaultBrowser:))]
        fn open_in_default_browser(&self, _sender: Option<&AnyObject>) {
            let opened = NSURL::URLWithString(&self.current_url())
                .is_some_and(|url| NSWorkspace::sharedWorkspace().openURL(&url));
            if !opened {
                let alert = NSAlert::new(mtm());
                alert.setMessageText(&ns("无法在默认浏览器中打开"));
                let _: i64 = unsafe { msg_send![&alert, runModal] };
            }
        }

        #[unsafe(method(toggleURLField:))]
        fn toggle_url_field(&self, _sender: Option<&AnyObject>) {
            let visible = !self.ivars().address_visible.get();
            self.ivars().address_visible.set(visible);
            let field = self.ivars().url_field.borrow();
            if let Some(field) = field.as_ref() {
                field.setHidden(!visible);
                if visible {
                    // Re-anchor to the *actual* content bounds: the window may
                    // have been restored from autosave at a different size.
                    if let Some(window) = self.ivars().window.borrow().as_ref() {
                        if let Some(content) = window.contentView() {
                            let bounds = content.bounds();
                            field.setFrame(NSRect::new(
                                NSPoint::new(12.0, bounds.size.height - 52.0),
                                NSSize::new(bounds.size.width - 24.0, 26.0),
                            ));
                        }
                    }
                    field.setStringValue(&self.current_url());
                    if let Some(window) = self.ivars().window.borrow().as_ref() {
                        let _ = window.makeFirstResponder(Some(field as &NSView));
                    }
                } else if let (Some(window), Some(web)) = (
                    self.ivars().window.borrow().as_ref(),
                    self.ivars().web_view.borrow().as_ref(),
                ) {
                    let _ = window.makeFirstResponder(Some(web as &NSView));
                }
            }
        }

        #[unsafe(method(urlFieldSubmitted:))]
        fn url_field_submitted(&self, _sender: Option<&AnyObject>) {
            let field = self.ivars().url_field.borrow();
            if let Some(field) = field.as_ref() {
                let text = field.stringValue();
                if let Some(url) = NSURL::URLWithString(&text) {
                    if let Some(web) = self.ivars().web_view.borrow().as_ref() {
                        let request = NSURLRequest::requestWithURL(&url);
                        let _: Option<Retained<WKNavigation>> =
                            unsafe { web.loadRequest(&request) };
                    }
                }
                field.setHidden(true);
            }
            self.ivars().address_visible.set(false);
            if let (Some(window), Some(web)) = (
                self.ivars().window.borrow().as_ref(),
                self.ivars().web_view.borrow().as_ref(),
            ) {
                let _ = window.makeFirstResponder(Some(web as &NSView));
            }
        }

        #[unsafe(method(openInspector:))]
        fn open_inspector(&self, _sender: Option<&AnyObject>) {
            let shown = self.ivars().web_view.borrow().as_ref().is_some_and(|web| unsafe {
                let selector = sel!(_inspector);
                if !web.respondsToSelector(selector) { return false; }
                let inspector: Option<Retained<AnyObject>> = msg_send![&**web, _inspector];
                let Some(inspector) = inspector else { return false };
                let responds: Bool = msg_send![&*inspector, respondsToSelector: sel!(show)];
                if !responds.as_bool() { return false; }
                let _: () = msg_send![&*inspector, show];
                true
            });
            if !shown {
                let alert = NSAlert::new(mtm());
                alert.setMessageText(&ns("无法打开 Web 检查器"));
                alert.setInformativeText(&ns("可以从 Safari 的开发菜单选择 WB Rune。"));
                let _: i64 = unsafe { msg_send![&alert, runModal] };
            }
        }

        #[unsafe(method(zoomIn:))]
        fn zoom_in(&self, _sender: Option<&AnyObject>) {
            self.set_zoom(0.1);
        }

        #[unsafe(method(zoomOut:))]
        fn zoom_out(&self, _sender: Option<&AnyObject>) {
            self.set_zoom(-0.1);
        }

        #[unsafe(method(zoomReset:))]
        fn zoom_reset(&self, _sender: Option<&AnyObject>) {
            if let Some(web) = self.ivars().web_view.borrow().as_ref() {
                unsafe { web.setPageZoom(1.0) };
            }
        }

        #[unsafe(method(runWebCommand:))]
        fn run_web_command(&self, sender: &NSMenuItem) {
            if let Some(object) = sender.representedObject() {
                if let Some(id) = object.downcast_ref::<NSString>() {
                    self.eval_js(&format!("window.wbRune?.runCommand({})", js_string(&id.to_string())));
                }
            }
        }

        #[unsafe(method(runEditCommand:))]
        fn run_edit_command(&self, sender: &NSMenuItem) {
            let Some(value) = sender.representedObject() else { return };
            let Some(command) = value.downcast_ref::<NSString>() else { return };
            let action = match command.to_string().as_str() {
                "Undo" => sel!(undo:),
                "Redo" => sel!(redo:),
                "Cut" => sel!(cut:),
                "Copy" => sel!(copy:),
                "Paste" => sel!(paste:),
                "SelectAll" => sel!(selectAll:),
                _ => return,
            };
            if self.ivars().address_visible.get() {
                let _: Bool = unsafe { msg_send![&*NSApp(mtm()), sendAction: action, to: None::<&AnyObject>, from: sender] };
                return;
            }
            let view = self.ivars().web_view.borrow();
            let Some(web) = view.as_ref() else { return };
            if web.respondsToSelector(sel!(_executeEditCommand:argument:completion:)) {
                let callback: Option<&block2::DynBlock<dyn Fn(Bool)>> = None;
                let _: () = unsafe { msg_send![&**web, _executeEditCommand: command, argument: &*ns(""), completion: callback] };
            } else {
                let _: Bool = unsafe { msg_send![&*NSApp(mtm()), sendAction: action, to: None::<&AnyObject>, from: sender] };
            }
        }

        #[unsafe(method(closeActive:))]
        fn close_active(&self, _sender: Option<&AnyObject>) {
            if self.ivars().address_visible.get() {
                self.hide_address_field();
                return;
            }
            let Some(window) = self.ivars().window.borrow().clone() else { return };
            let view = self.ivars().web_view.borrow();
            let Some(web) = view.as_ref() else { window.performClose(None); return };
            let completion = block2::RcBlock::new(move |value: *mut AnyObject, _: *mut NSError| {
                let handled = unsafe { value.as_ref() }
                    .and_then(|value| value.downcast_ref::<NSNumber>())
                    .is_some_and(|value| value.boolValue());
                if !handled { window.performClose(None); }
            });
            unsafe {
                web.evaluateJavaScript_completionHandler(
                    &ns("window.wbRune?.closeActiveSurface() ?? false"), Some(&completion),
                );
            }
        }

        // ── 外观 ─────────────────────────────────────────────────────
        // One source of truth: the shell persists the choice, pins the native
        // window to it and tells the page, so both sides always agree.
        #[unsafe(method(themeSystem:))]
        fn theme_system(&self, _sender: Option<&AnyObject>) {
            self.set_theme("system");
        }

        #[unsafe(method(themeLight:))]
        fn theme_light(&self, _sender: Option<&AnyObject>) {
            self.set_theme("light");
        }

        #[unsafe(method(themeDark:))]
        fn theme_dark(&self, _sender: Option<&AnyObject>) {
            self.set_theme("dark");
        }

        /// Native folder picker → the page switches its workspace.
        #[unsafe(method(pickFolder:))]
        fn pick_folder(&self, _sender: Option<&AnyObject>) {
            self.pick_workspace("project", None);
        }

        #[unsafe(method(showHelp:))]
        fn show_help(&self, _sender: Option<&AnyObject>) {
            self.eval_js("window.wbRune?.runCommand('help')");
        }
    }

    unsafe impl NSControlTextEditingDelegate for AppDelegate {
        #[unsafe(method(control:textView:doCommandBySelector:))]
        unsafe fn address_command(&self, _control: &NSControl, _view: &NSTextView, action: Sel) -> Bool {
            if action == sel!(cancelOperation:) {
                self.hide_address_field();
                return Bool::YES;
            }
            Bool::NO
        }
    }

    unsafe impl NSTextFieldDelegate for AppDelegate {}

    unsafe impl NSObjectProtocol for AppDelegate {}

    /// WKWebView ignores `<input type=file>` unless the host app implements
    /// this. Without it the attach button looks dead.
    /// The page talks back through this channel (currently: appearance).
    unsafe impl WKScriptMessageHandler for AppDelegate {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        unsafe fn user_content_controller_did_receive_script_message(
            &self,
            _controller: &WKUserContentController,
            message: &WKScriptMessage,
        ) {
            let frame = message.frameInfo();
            let Some(source) = (unsafe { frame.request() }).URL().and_then(|url| url.absoluteString()) else { return };
            let local = format!("http://127.0.0.1:{}/", ui_port());
            if !unsafe { frame.isMainFrame() } || !source.to_string().starts_with(&local) {
                return;
            }
            let body = message.body();
            let Some(text) = body.downcast_ref::<NSString>() else { return };
            let text = text.to_string();
            if let Some(mode) = text.strip_prefix("theme|") {
                if matches!(mode, "system" | "light" | "dark") {
                    self.set_theme(mode);
                }
            } else if text == "folder" {
                self.pick_workspace("project", None);
            } else if let Some((mode, path)) = text.strip_prefix("folder|").and_then(|arg| arg.split_once('|')) {
                if matches!(mode, "cwd" | "project") {
                    self.pick_workspace(mode, Some(path));
                }
            } else if text == "inspector" {
                unsafe { self.open_inspector(sel!(openInspector:), None) };
            } else if text == "browser" {
                unsafe { self.open_in_default_browser(sel!(openInDefaultBrowser:), None) };
            } else if let Some(content) = text.strip_prefix("export|") {
                let panel = NSSavePanel::savePanel(mtm());
                panel.setNameFieldStringValue(&ns("WB Rune 会话.md"));
                if panel.runModal() == 1 {
                    if let Some(path) = panel.URL().and_then(|url| url.path()) {
                        if let Err(error) = std::fs::write(path.to_string(), content) {
                            let alert = NSAlert::new(mtm());
                            alert.setMessageText(&ns("保存失败"));
                            alert.setInformativeText(&ns(&error.to_string()));
                            let _: i64 = unsafe { msg_send![&alert, runModal] };
                        }
                    }
                }
            } else if let Some(path) = text.strip_prefix("terminal|") {
                let dir = Path::new(path);
                if dir.is_absolute() && dir.is_dir() {
                    let _ = Command::new("/usr/bin/open").arg("-a").arg("Terminal").arg(dir).spawn();
                }
            } else if let Some(path) = text.strip_prefix("finder|") {
                let dir = Path::new(path);
                if dir.is_absolute() && dir.is_dir() {
                    let _ = Command::new("/usr/bin/open").arg(dir).spawn();
                }
            } else if let Some(url) = text.strip_prefix("open|") {
                if !url.starts_with("https://") && !url.starts_with("http://") { return; }
                // Hand a URL to the user's default browser (login flows).
                let nsurl = NSURL::URLWithString(&ns(url));
                if let Some(u) = nsurl {
                    NSWorkspace::sharedWorkspace().openURL(&u);
                }
            }
        }
    }

    unsafe impl WKUIDelegate for AppDelegate {
        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn run_open_panel(
            &self,
            _web_view: &WKWebView,
            parameters: &WKOpenPanelParameters,
            _frame: &WKFrameInfo,
            completion_handler: &block2::DynBlock<dyn Fn(*mut NSArray<NSURL>)>,
        ) {
            let panel = NSOpenPanel::openPanel(mtm());
            unsafe {
                panel.setAllowsMultipleSelection(parameters.allowsMultipleSelection());
                panel.setCanChooseDirectories(false);
                panel.setCanChooseFiles(true);
                panel.setMessage(Some(&ns("选择要发送给 WorkBuddy 的文件")));
            }
            let response = unsafe { panel.runModal() };
            // NSModalResponseOK == 1
            if response == 1 {
                let urls = panel.URLs();
                let ptr = Retained::as_ptr(&urls) as *mut NSArray<NSURL>;
                completion_handler.call((ptr,));
            } else {
                completion_handler.call((std::ptr::null_mut(),));
            }
        }
    }

    unsafe impl NSApplicationDelegate for AppDelegate {
        #[unsafe(method(applicationDidFinishLaunching:))]
        fn application_did_finish_launching(
            &self,
            _note: &objc2_foundation::NSNotification,
        ) {
            NSApp(mtm()).setActivationPolicy(NSApplicationActivationPolicy::Regular);
            // Apply the persisted appearance before the window exists, so the
            // first frame is already in the right colour scheme.
            apply_appearance(&theme_mode());
            // Start the embedded UI server and the official CLI backend.
            let (tx, rx) = std::sync::mpsc::channel();
            server::start(tx);
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(server::ServerEvent::Started) => {}
                result => {
                    let detail = match result {
                        Ok(server::ServerEvent::Error(error)) => error,
                        Err(error) => error.to_string(),
                        _ => unreachable!(),
                    };
                    log(&format!("UI server unavailable: {detail}"));
                    let alert = NSAlert::new(mtm());
                    alert.setMessageText(&ns("无法打开 WB Rune"));
                    alert.setInformativeText(&ns(&format!("界面端口 {} 无法启动：{detail}", ui_port())));
                    let _: i64 = unsafe { msg_send![&alert, runModal] };
                    NSApp(mtm()).terminate(None);
                    return;
                }
            }
            ensure_cli_running();
            unsafe { self.build_menu() };
            unsafe { self.build_window() };
            self.load_session_url();
            NSApp(mtm()).activate();

        }

        #[unsafe(method(applicationShouldTerminateAfterLastWindowClosed:))]
        fn application_should_terminate_after_last_window_closed(
            &self,
            _sender: &NSApplication,
        ) -> bool {
            true
        }
    }
);

impl AppDelegate {
    /// One source of truth for the appearance: the shell persists the choice,
    /// pins the native window to it and tells the page, so both agree.
    fn hide_address_field(&self) {
        self.ivars().address_visible.set(false);
        if let Some(field) = self.ivars().url_field.borrow().as_ref() {
            field.setHidden(true);
        }
        if let (Some(window), Some(web)) = (self.ivars().window.borrow().as_ref(), self.ivars().web_view.borrow().as_ref()) {
            let _ = window.makeFirstResponder(Some(web as &NSView));
        }
    }

    fn pick_workspace(&self, mode: &str, directory: Option<&str>) {
        let panel = NSOpenPanel::openPanel(mtm());
        unsafe {
            panel.setCanChooseDirectories(true);
            panel.setCanChooseFiles(false);
            panel.setAllowsMultipleSelection(false);
            panel.setMessage(Some(&ns("选择工作目录")));
            panel.setPrompt(Some(&ns("使用此文件夹")));
        }
        if let Some(path) = directory.filter(|path| Path::new(path).is_absolute()) {
            panel.setDirectoryURL(Some(&NSURL::fileURLWithPath_isDirectory(&ns(path), true)));
        }
        if panel.runModal() != 1 { return; }
        if let Some(path) = panel.URLs().firstObject().and_then(|url| url.path()) {
            self.eval_js(&format!("window.wbRune?.setCwd({}, {})", js_string(&path.to_string()), js_string(mode)));
        }
    }

    fn set_theme(&self, mode: &str) {
        write_theme(mode);
        apply_appearance(mode);
        let escaped = mode.replace('\'', "\\'");
        self.eval_js(&format!("window.wbRune && window.wbRune.setTheme('{escaped}')"));
    }

    fn new() -> Retained<Self> {
        let this = Self::alloc(mtm()).set_ivars(Ivars {
            window: RefCell::new(None),
            web_view: RefCell::new(None),
            url_field: RefCell::new(None),
            address_visible: Cell::new(false),
        });
        unsafe { msg_send![super(this), init] }
    }

    fn current_url(&self) -> Retained<NSString> {
        self.ivars()
            .web_view
            .borrow()
            .as_ref()
            .and_then(|web| unsafe { web.URL() })
            .and_then(|url| url.absoluteString())
            .unwrap_or_else(|| ns(&app_url()))
    }

    unsafe fn build_menu(&self) {
        let main = NSMenu::new(mtm());

        let app_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("WB Rune"));
        app_menu.addItemWithTitle_action_keyEquivalent(
            &ns("关于 WB Rune"),
            Some(sel!(orderFrontStandardAboutPanel:)),
            &ns(""),
        );
        app_menu.addItem(&NSMenuItem::separatorItem(mtm()));
        app_menu.addItemWithTitle_action_keyEquivalent(
            &ns("隐藏 WB Rune"),
            Some(sel!(hide:)),
            &ns("h"),
        );
        app_menu.addItem(&NSMenuItem::separatorItem(mtm()));
        app_menu.addItemWithTitle_action_keyEquivalent(
            &ns("退出 WB Rune"),
            Some(sel!(terminate:)),
            &ns("q"),
        );
        let app_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("WB Rune"),
            None,
            &ns(""),
        );
        app_item.setSubmenu(Some(&app_menu));
        main.addItem(&app_item);

        let edit = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("编辑"));
        for (title, command, key, extra) in [
            ("撤销", "Undo", "z", NSEventModifierFlags::empty()),
            ("重做", "Redo", "z", NSEventModifierFlags::Shift),
            ("剪切", "Cut", "x", NSEventModifierFlags::empty()),
            ("拷贝", "Copy", "c", NSEventModifierFlags::empty()),
            ("粘贴", "Paste", "v", NSEventModifierFlags::empty()),
            ("全选", "SelectAll", "a", NSEventModifierFlags::empty()),
        ] {
            if command == "Cut" { edit.addItem(&NSMenuItem::separatorItem(mtm())); }
            let item = unsafe { add_shortcut(&edit, title, sel!(runEditCommand:), key, extra) };
            unsafe {
                item.setTarget(Some(self));
                item.setRepresentedObject(Some(&ns(command)));
            }
        }
        let edit_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("编辑"),
            None,
            &ns(""),
        );
        edit_item.setSubmenu(Some(&edit));
        main.addItem(&edit_item);

        let file = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("文件"));
        add_web_shortcut(&file, "新建会话", "new", "n", NSEventModifierFlags::empty());
        add_web_shortcut(&file, "搜索会话", "open", "f", NSEventModifierFlags::Shift);
        add_web_shortcut(&file, "查找项目文件", "file", "p", NSEventModifierFlags::empty());
        add_shortcut(&file, "打开文件夹…", sel!(pickFolder:), "o", NSEventModifierFlags::Shift);
        file.addItem(&NSMenuItem::separatorItem(mtm()));
        add_shortcut(&file, "重新加载", sel!(reloadPage:), "r", NSEventModifierFlags::empty());
        file.addItem(&NSMenuItem::separatorItem(mtm()));
        add_shortcut(
            &file,
            "在默认浏览器中打开",
            sel!(openInDefaultBrowser:),
            "o",
            NSEventModifierFlags::empty(),
        );
        let file_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("文件"),
            None,
            &ns(""),
        );
        file_item.setSubmenu(Some(&file));
        main.addItem(&file_item);

        let view = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("视图"));
        add_web_shortcut(&view, "侧边栏", "sidebar", "b", NSEventModifierFlags::empty());
        add_web_shortcut(&view, "命令面板", "commands", "k", NSEventModifierFlags::empty());
        add_web_shortcut(&view, "快捷键", "help", "/", NSEventModifierFlags::empty());
        add_web_shortcut(&view, "项目文件", "files", "e", NSEventModifierFlags::Shift);
        add_web_shortcut(&view, "选择模型", "model", "m", NSEventModifierFlags::Option);
        add_web_shortcut(&view, "搜索当前会话消息", "jump", "f", NSEventModifierFlags::empty());
        add_web_shortcut(&view, "跳转到消息", "jump", "g", NSEventModifierFlags::Option);
        add_web_shortcut(&view, "聚焦输入框", "focus", "l", NSEventModifierFlags::Option);
        view.addItem(&NSMenuItem::separatorItem(mtm()));

        // 外观
        let appearance = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("外观"));
        appearance.addItemWithTitle_action_keyEquivalent(
            &ns("跟随系统"),
            Some(sel!(themeSystem:)),
            &ns(""),
        );
        appearance.addItemWithTitle_action_keyEquivalent(
            &ns("浅色"),
            Some(sel!(themeLight:)),
            &ns(""),
        );
        appearance.addItemWithTitle_action_keyEquivalent(
            &ns("深色"),
            Some(sel!(themeDark:)),
            &ns(""),
        );
        let appearance_item = NSMenuItem::initWithTitle_action_keyEquivalent(
            NSMenuItem::alloc(mtm()),
            &ns("外观"),
            None,
            &ns(""),
        );
        appearance_item.setSubmenu(Some(&appearance));
        view.addItem(&appearance_item);

        add_shortcut(&view, "显示 / 隐藏地址栏", sel!(toggleURLField:), "l", NSEventModifierFlags::empty());
        add_shortcut(
            &view,
            "开发人员工具",
            sel!(openInspector:),
            "i",
            NSEventModifierFlags::Option,
        );
        view.addItem(&NSMenuItem::separatorItem(mtm()));
        add_shortcut(&view, "放大", sel!(zoomIn:), "+", NSEventModifierFlags::empty());
        add_shortcut(&view, "缩小", sel!(zoomOut:), "-", NSEventModifierFlags::empty());
        add_shortcut(&view, "实际大小", sel!(zoomReset:), "0", NSEventModifierFlags::empty());
        let view_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("视图"),
            None,
            &ns(""),
        );
        view_item.setSubmenu(Some(&view));
        main.addItem(&view_item);

        let window_menu = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("窗口"));
        window_menu.addItemWithTitle_action_keyEquivalent(
            &ns("最小化"),
            Some(sel!(performMiniaturize:)),
            &ns("m"),
        );
        add_shortcut(&window_menu, "关闭当前面板、标签或窗口", sel!(closeActive:), "w", NSEventModifierFlags::empty());
        add_web_shortcut(&window_menu, "关闭会话标签", "close", "w", NSEventModifierFlags::Option);
        add_web_shortcut(&window_menu, "恢复关闭的标签", "reopen", "t", NSEventModifierFlags::Shift);
        let window_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("窗口"),
            None,
            &ns(""),
        );
        window_item.setSubmenu(Some(&window_menu));
        main.addItem(&window_item);

        let help = NSMenu::initWithTitle(NSMenu::alloc(mtm()), &ns("帮助"));
        add_shortcut(&help, "WB Rune 使用说明", sel!(showHelp:), "", NSEventModifierFlags::empty());
        let help_item = NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(mtm()), 
            &ns("帮助"),
            None,
            &ns(""),
        );
        help_item.setSubmenu(Some(&help));
        main.addItem(&help_item);

        NSApp(mtm()).setMainMenu(Some(&main));
    }

    unsafe fn build_window(&self) {
        // Start as a normal window centred on the screen: an autosaved frame
        // can restore a full-screen size, which hides the menu bar and with
        // it the app's own menus.
        let screen = NSScreen::mainScreen(mtm());
        let visible = screen.map(|s| s.visibleFrame()).unwrap_or(NSRect::new(
            NSPoint::new(0.0, 0.0),
            NSSize::new(1400.0, 900.0),
        ));
        let width = 1360.0_f64.min(visible.size.width);
        let height = 880.0_f64.min(visible.size.height);
        let frame = NSRect::new(
            NSPoint::new(
                visible.origin.x + (visible.size.width - width) / 2.0,
                visible.origin.y + (visible.size.height - height) / 2.0,
            ),
            NSSize::new(width, height),
        );
        let content = NSView::initWithFrame(NSView::alloc(mtm()), frame);

        let config = WKWebViewConfiguration::new(mtm());
        // Remote inspectability and the in-app inspector have separate gates.
        let preferences = unsafe { config.preferences() };
        if preferences.respondsToSelector(sel!(_setDeveloperExtrasEnabled:)) {
            let _: () = unsafe { msg_send![&*preferences, _setDeveloperExtrasEnabled: Bool::YES] };
        }
        // A message channel lets the page drive native behaviour (appearance).
        let content_controller = WKUserContentController::new(mtm());
        let msg_handler: &ProtocolObject<dyn WKScriptMessageHandler> = ProtocolObject::from_ref(self);
        unsafe { content_controller.addScriptMessageHandler_name(msg_handler, &ns("wbRune")) };
        unsafe { config.setUserContentController(&content_controller) };
        let web = WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm()), frame, &config);
        web.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
        );
        if web.respondsToSelector(sel!(setInspectable:)) {
            unsafe { web.setInspectable(true) };
        }
        let ui_delegate: &ProtocolObject<dyn WKUIDelegate> = ProtocolObject::from_ref(self);
        unsafe { web.setUIDelegate(Some(ui_delegate)) };
        content.addSubview(&web);

        let field = NSTextField::initWithFrame(NSTextField::alloc(mtm()), NSRect::new(
            NSPoint::new(78.0, 828.0),
            NSSize::new(1270.0, 26.0),
        ));
        field.setPlaceholderString(Some(&ns("输入地址后回车 · Esc 隐藏")));
        field.setTarget(Some(self));
        field.setAction(Some(sel!(urlFieldSubmitted:)));
        let field_delegate: &ProtocolObject<dyn NSTextFieldDelegate> = ProtocolObject::from_ref(self);
        unsafe { field.setDelegate(Some(field_delegate)) };
        field.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewMinYMargin,
        );
        field.setHidden(true);
        content.addSubview(&field);

        let window = NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm()), 
            frame,
            NSWindowStyleMask::Titled
                | NSWindowStyleMask::Closable
                | NSWindowStyleMask::Miniaturizable
                | NSWindowStyleMask::Resizable
                | NSWindowStyleMask::FullSizeContentView,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setTitle(&ns("WB Rune"));
        window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
        // The page paints its own chrome edge to edge; the traffic lights float
        // on top of a strip that has exactly the same colour, so there is no
        // second titlebar and no seam.
        window.setTitlebarAppearsTransparent(true);
        window.setMovableByWindowBackground(true);
        window.setMinSize(NSSize::new(900.0, 600.0));
        // Follow the system appearance instead of forcing a dark window.
        window.setBackgroundColor(Some(&NSColor::windowBackgroundColor()));
        window.setContentView(Some(&content));
        window.setReleasedWhenClosed(false);
        // Remember the size, but never the position: a restored frame that
        // fills the screen would swallow the menu bar.
        window.setFrameAutosaveName(&ns("WBRuneMainWindow"));
        window.makeKeyAndOrderFront(None);

        *self.ivars().window.borrow_mut() = Some(window.clone());
        *self.ivars().web_view.borrow_mut() = Some(web.clone());
        *self.ivars().url_field.borrow_mut() = Some(field);
        let _ = window.makeFirstResponder(Some(&web));
    }

    fn load_session_url(&self) {
        let url = app_url();
        log(&format!("loading {url}"));
        if let Some(web) = self.ivars().web_view.borrow().as_ref() {
            if let Some(nsurl) = NSURL::URLWithString(&ns(&url)) {
                let request = NSURLRequest::requestWithURL(&nsurl);
                let _: Option<Retained<WKNavigation>> = unsafe { web.loadRequest(&request) };
            }
        }
    }

    fn set_zoom(&self, delta: CGFloat) {
        if let Some(web) = self.ivars().web_view.borrow().as_ref() {
            let current = unsafe { web.pageZoom() };
            let next = (current + delta).clamp(0.3, 3.0);
            unsafe { web.setPageZoom(next) };
        }
    }

    fn eval_js(&self, code: &str) {
        if let Some(web) = self.ivars().web_view.borrow().as_ref() {
            unsafe {
                web.evaluateJavaScript_completionHandler(&ns(code), None);
            }
        }
    }

}

fn main() {
    let marker = mtm();
    let app = NSApplication::sharedApplication(marker);
    let delegate = AppDelegate::new();
    app.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    app.run();
}
