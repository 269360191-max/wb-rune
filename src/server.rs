//! Tiny HTTP server: serves the built-in UI and reverse-proxies the official
//! CLI's HTTP/ACP endpoints so WKWebView talks only to the same origin (:18889).
//! SSE responses are streamed through verbatim (no buffering) so the UI can
//! render assistant output token by token.
//!
//! Two shell-only routes exist alongside the proxy:
//!   GET /__wb/product-config  newest WorkBuddy product config (model catalog)
//!   GET /__wb/account         CLI account status (name, userId)
//! They give the shell the same model list / credit multipliers the desktop
//! app shows, without this shell ever touching credentials.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime};

use crate::{acp_base, ui_port, PORT};

const PAGE: &str = include_str!("../web/index.html");


/// Command sent back from the proxy thread for logging.
pub enum ServerEvent {
    Started,
    Error(String),
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<(String, Vec<u8>)> {
    // Read header AND body from the same buffer. Using a separate BufReader on
    // a cloned socket would prefetch the body into its own buffer, leaving
    // `read_exact` on the original socket blocked forever for POST requests.
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp)?;
        if n == 0 { return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "no header")); }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break p + 4; }
        if let Some(p) = buf.windows(2).position(|w| w == b"\n\n") { break p + 2; }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_len = head.lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            if k.eq_ignore_ascii_case("content-length") { v.trim().parse::<usize>().ok() } else { None }
        }).unwrap_or(0);
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_len {
        let n = stream.read(&mut tmp)?;
        if n == 0 { break; }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Ok((head, body))
}

fn header(head: &str, name: &str) -> Option<String> {
    head.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        if k.eq_ignore_ascii_case(name) { Some(v.trim().to_string()) } else { None }
    })
}

fn request_path(head: &str) -> String {
    head.lines().next()
        .and_then(|l| l.split_whitespace().nth(1))
        .unwrap_or("/")
        .to_string()
}

/// Newest `acc-product-config-v3-*.json` under ~/.workbuddy/cache.
/// WorkBuddy writes one per process, so mtime wins; size breaks ties.
fn newest_product_config() -> Option<PathBuf> {
    let dir = crate::home().join(".workbuddy/cache");
    let mut best: Option<(SystemTime, u64, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.starts_with("acc-product-config-v3-") || !name.ends_with(".json") { continue; }
        let Ok(md) = std::fs::metadata(&path) else { continue };
        let (Ok(mtime), size) = (md.modified(), md.len()) else { continue };
        let better = match &best {
            None => true,
            Some((bm, bs, _)) => mtime > *bm || (mtime == *bm && size > *bs),
        };
        if better { best = Some((mtime, size, path)); }
    }
    best.map(|(_, _, p)| p)
}

fn send_json(stream: &mut TcpStream, status: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        status, body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

/// Serve a bundled webfont. The files live in `Resources/fonts` next to the
/// binary (`../Resources/fonts/<name>` from `Contents/MacOS`), with a
/// development fallback to the source tree.
fn serve_font(path: &str, stream: &mut TcpStream) {
    let name = path.rsplit('/').next().unwrap_or("").to_string();
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        // .../WB Rune.app/Contents/MacOS/wb-rune -> .../Contents/Resources/fonts
        if let Some(bin) = exe.parent() {
            if let Some(res) = bin.parent().map(|p| p.join("Resources/fonts")) {
                candidates.push(res.join(&name));
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("Resources/fonts").join(&name));
    }

    let bytes = candidates
        .iter()
        .find(|p| p.exists())
        .and_then(|p| std::fs::read(p).ok());

    match bytes {
        Some(bytes) => {
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: font/ttf\r\nContent-Length: {}\r\nCache-Control: public, max-age=31536000\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&bytes);
        }
        None => {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    }
}

/// Model catalog straight from WorkBuddy's own product config. The UI parses
/// `models` / `modelTiers` / `modelPromotions` out of it.
fn serve_product_config(stream: &mut TcpStream) {
    let Some(path) = newest_product_config() else {
        send_json(stream, "404 Not Found", br#"{"error":"no product config cache found"}"#);
        return;
    };
    match std::fs::read(&path) {
        Ok(bytes) => {
            let shown = path.display().to_string().replace('"', "'");
            let mut body = Vec::with_capacity(bytes.len() + 80);
            body.extend_from_slice(b"{\"path\":\"");
            body.extend_from_slice(shown.as_bytes());
            body.extend_from_slice(b"\",\"config\":");
            body.extend_from_slice(&bytes);
            body.extend_from_slice(b"}");
            send_json(stream, "200 OK", &body);
        }
        Err(e) => {
            let b = format!("{{\"error\":\"{}\"}}", e.to_string().replace('"', "'"));
            send_json(stream, "500 Internal Server Error", b.as_bytes());
        }
    }
}

/// Stream a request to the CLI and pipe its response (including SSE chunks)
/// straight back to the browser, with CORS headers injected.
fn proxy(head: &str, body: &[u8], browser: &mut TcpStream, path: &str) -> Result<(), String> {
    let first = head.lines().next().unwrap_or("");
    let method = first.split_whitespace().next().unwrap_or("GET");

    let addr = acp_base().replace("http://", "");
    let mut out = TcpStream::connect(&addr).map_err(|e| e.to_string())?;
    out.set_read_timeout(Some(Duration::from_secs(300))).ok();

    // The CLI's gateway only answers callers that carry its per-process
    // password; attach it here so the page stays origin-only.
    // The gateway authenticates by cookie, not by query parameter: putting the
    // session string into ?password= makes the CLI answer with the gateway
    // login payload instead of the real endpoint.
    let target = path.to_string();
    let own_backend = addr == format!("127.0.0.1:{PORT}");

    let mut req = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nx-codebuddy-request: wb-rune\r\n",
        method, target, addr
    );
    if own_backend {
        let cookie = crate::gateway_cookie();
        if !cookie.is_empty() {
            req.push_str(&format!("Cookie: {cookie}\r\n"));
        }
    }
    if let Some(cid) = header(head, "acp-connection-id") {
        req.push_str(&format!("acp-connection-id: {}\r\n", cid));
    }
    req.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()));
    out.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    if !body.is_empty() { out.write_all(body).map_err(|e| e.to_string())?; }

    let mut reader = BufReader::new(out);

    // Status line.
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    crate::debug_log(&format!("proxy req {} -> {}", target, line.trim()));
    browser.write_all(line.as_bytes()).map_err(|e| e.to_string())?;

    // Response headers up to the blank line. We strip both framing headers
    // (Content-Length and Transfer-Encoding) and decode chunked bodies below,
    // then frame our own response with `Connection: close`.
    let mut chunked = false;
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 { break; }
        let low = line.to_ascii_lowercase();
        if line == "\r\n" || line == "\n" {
            browser.write_all(b"Connection: close\r\n\r\n").map_err(|e| e.to_string())?;
            break;
        }
        if low.starts_with("content-length:") || low.starts_with("connection:")
            || low.starts_with("set-cookie:") || low.starts_with("access-control-") {
            continue;
        }
        if low.starts_with("transfer-encoding:") {
            chunked = low.contains("chunked");
            continue;
        }
        browser.write_all(line.as_bytes()).map_err(|e| e.to_string())?;
    }

    if chunked {
        // Decode HTTP chunked transfer encoding: <hex-size>\r\n<data>\r\n ...
        // Forwarding raw chunks with the header stripped corrupts the SSE
        // stream (chunk sizes leak into the body and split `data:` lines).
        loop {
            let mut size_line = String::new();
            reader.read_line(&mut size_line).map_err(|e| e.to_string())?;
            let hex = size_line.trim().split(';').next().unwrap_or("0");
            let size = usize::from_str_radix(hex, 16).unwrap_or(0);
            if size == 0 {
                // Consume trailers up to blank line, then finish.
                loop {
                    let mut t = String::new();
                    if reader.read_line(&mut t).map_err(|e| e.to_string())? == 0 { break; }
                    if t == "\r\n" || t == "\n" { break; }
                }
                break;
            }
            let mut data = vec![0u8; size];
            reader.read_exact(&mut data).map_err(|e| e.to_string())?;
            browser.write_all(&data).map_err(|e| e.to_string())?;
            browser.flush().ok();
            // Trailing CRLF after each chunk.
            let mut crlf = [0u8; 2];
            reader.read_exact(&mut crlf).map_err(|e| e.to_string())?;
        }
    } else {
        let mut buf = [0u8; 8192];
        loop {
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 { break; }
            browser.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            browser.flush().ok();
        }
    }
    Ok(())
}

/// Minimal base64 decoder — the UI uploads images as base64 JSON so the CLI
/// can read them from disk (ACP `image` blocks make the CLI hang; a
/// `resource_link` to a real file works fine).
fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

/// Pull a flat string field out of a small JSON object.
fn json_field(body: &[u8], key: &str) -> Option<String> {
    let s = String::from_utf8_lossy(body);
    let pat = format!("\"{}\":\"", key);
    let start = s.find(&pat)? + pat.len();
    let mut out = String::new();
    let mut it = s[start..].chars();
    while let Some(c) = it.next() {
        match c {
            '"' => return Some(out),
            '\\' => match it.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some(o) => out.push(o),
                None => break,
            },
            c => out.push(c),
        }
    }
    None
}

/// POST /__wb/upload  {"name":"a.png","data":"<base64>"} -> {"path":"/abs/path"}
fn handle_upload(body: &[u8], stream: &mut TcpStream) {
    let Some(name) = json_field(body, "name") else {
        send_json(stream, "400 Bad Request", br#"{"error":"missing name"}"#);
        return;
    };
    let Some(data) = json_field(body, "data") else {
        send_json(stream, "400 Bad Request", br#"{"error":"missing data"}"#);
        return;
    };
    let Some(bytes) = b64_decode(&data) else {
        send_json(stream, "400 Bad Request", br#"{"error":"bad base64"}"#);
        return;
    };
    let safe: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let dir = crate::home().join(".wb-rune/uploads");
    if std::fs::create_dir_all(&dir).is_err() {
        send_json(stream, "500 Internal Server Error", br#"{"error":"mkdir failed"}"#);
        return;
    }
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{}-{}", stamp, safe));
    match std::fs::write(&path, &bytes) {
        Ok(_) => {
            let shown = path.display().to_string().replace('"', "'");
            let out = format!("{{\"path\":\"{}\",\"size\":{}}}", shown, bytes.len());
            send_json(stream, "200 OK", out.as_bytes());
        }
        Err(e) => {
            let b = format!("{{\"error\":\"{}\"}}", e.to_string().replace('"', "'"));
            send_json(stream, "500 Internal Server Error", b.as_bytes());
        }
    }
}



fn handle(mut stream: TcpStream) {
    let (head, body) = match read_request(&mut stream) { Ok(v) => v, Err(_) => return };
    let first = head.lines().next().unwrap_or("");

    let host = format!("127.0.0.1:{}", ui_port());
    let origin = format!("http://{host}");
    if header(&head, "host").as_deref() != Some(host.as_str())
        || header(&head, "origin").is_some_and(|value| value != origin)
        || header(&head, "sec-fetch-site").is_some_and(|value| value != "same-origin" && value != "none")
    {
        send_json(&mut stream, "403 Forbidden", br#"{"error":"local origin required"}"#);
        return;
    }
    let path = request_path(&head);
    let method = first.split_whitespace().next().unwrap_or("");
    if !matches!(method, "GET" | "POST" | "DELETE" | "PUT" | "PATCH") {
        send_json(&mut stream, "405 Method Not Allowed", br#"{"error":"unsupported method"}"#);
        return;
    }
    if method == "GET" {
        if let Some((content_type, content)) = static_asset(&path) {
            send_asset(&mut stream, content_type, content);
            return;
        }
    }

    if method == "GET" && path == "/health" {
        let b = b"{\"ok\":true}";
        let r = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", b.len());
        let _ = stream.write_all(r.as_bytes()); let _ = stream.write_all(b);
        return;
    }

    if method == "GET" {
        if let Some(turn_id) = path.strip_prefix("/__wb/usage?turn=") {
            if turn_id.len() != 32 || !turn_id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
                send_json(&mut stream, "400 Bad Request", br#"{"error":"invalid turn id"}"#);
                return;
            }
            if let Some(usage) = crate::metrics::turn_usage(turn_id) {
                let body = serde_json::json!({
                    "output_tokens": usage.output_tokens, "generation_ms": usage.generation_ms,
                    "thinking_ms": usage.thinking_ms,
                }).to_string();
                send_json(&mut stream, "200 OK", body.as_bytes());
            } else {
                send_json(&mut stream, "204 No Content", b"");
            }
            return;
        }
    }

    if method == "POST" && path == "/__wb/delete-project-sessions" {
        if crate::session_delete::delete_from_project(&body).is_some() {
            send_json(&mut stream, "204 No Content", b"");
        } else {
            send_json(&mut stream, "502 Bad Gateway", r#"{"error":"无法连接该目录的 CLI"}"#.as_bytes());
        }
        return;
    }

    if method == "POST" && path == "/__wb/history-metrics" {
        if let Some(metrics) = crate::metrics::history_metrics(&body) {
            send_json(&mut stream, "200 OK", metrics.to_string().as_bytes());
        } else {
            send_json(&mut stream, "204 No Content", b"");
        }
        return;
    }

    if method == "GET" && path == "/__wb/product-config" {
        serve_product_config(&mut stream);
        return;
    }

    // UI self-test sink: the page POSTs its own interaction report here so the
    // shell can be verified without accessibility permissions.
    // Exact path only: "/__wb/login" would otherwise be swallowed as a log.
    if method == "POST" && path == "/__wb/log" {
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true).append(true).open("/tmp/wb-rune-ui.log")
        {
            let _ = writeln!(f, "===== {} =====", stamp);
            let _ = f.write_all(&body);
            let _ = writeln!(f);
        }
        send_json(&mut stream, "200 OK", b"{\"ok\":true}");
        return;
    }

    if method == "POST" && path == "/__wb/upload" {
        handle_upload(&body, &mut stream);
        return;
    }

    if path.starts_with("/__wb/font/") {
        serve_font(&path, &mut stream);
        return;
    }

    let route = if path == "/__wb/account" {
        Some("/api/v1/auth/account/status".to_string())
    } else if path == "/__wb/login" {
        Some("/api/v1/auth/account/login".to_string())
    } else if path.starts_with("/api/v1/") {
        Some(path.clone())
    } else {
        None
    };

    if let Some(target) = route {
        if let Err(e) = proxy(&head, &body, &mut stream, &target) {
            let b = format!("{{\"error\":\"{}\"}}", e.replace('"', "'"));
            let r = format!("HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", b.len());
            let _ = stream.write_all(r.as_bytes()); let _ = stream.write_all(b.as_bytes());
        }
        return;
    }

    if method == "GET" && path.split('?').next() == Some("/") {
        let page = PAGE
            .replace("__WB_THEME__", &crate::theme_mode())
            .replace("__WB_WORKSPACE__", &html_attribute(&crate::default_workspace()))
            .replace("__WB_HOME__", &html_attribute(&crate::home()));
        send_asset(&mut stream, "text/html; charset=utf-8", page.as_bytes());
        return;
    }
    send_json(&mut stream, "404 Not Found", br#"{"error":"not found"}"#);
}

fn html_attribute(path: &std::path::Path) -> String {
    path.to_string_lossy().replace('&', "&amp;").replace('"', "&quot;")
        .replace('<', "&lt;").replace('>', "&gt;")
}

fn serve_js(content: &'static str) -> (&'static str, &'static [u8]) {
    ("text/javascript; charset=utf-8", content.as_bytes())
}

fn static_asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    Some(match path {
        "/assets/styles.css" => ("text/css; charset=utf-8", include_bytes!("../web/styles.css")),
        "/assets/rune-mark.png" => ("image/png", include_bytes!("../Resources/RuneMark.png")),
        "/assets/app-icon.png" => ("image/png", include_bytes!("../Resources/AppIconSmall.png")),
        "/assets/core.js" => serve_js(include_str!("../web/core.js")),
        "/assets/models.js" => serve_js(include_str!("../web/models.js")),
        "/assets/sessions.js" => serve_js(include_str!("../web/sessions.js")),
        "/assets/conversation.js" => serve_js(include_str!("../web/conversation.js")),
        "/assets/pickers.js" => serve_js(include_str!("../web/pickers.js")),
        "/assets/theme.js" => serve_js(include_str!("../web/theme.js")),
        "/assets/workbench.js" => serve_js(include_str!("../web/workbench.js")),
        "/assets/app.js" => serve_js(include_str!("../web/app.js")),
        _ => return None,
    })
}

fn send_asset(stream: &mut TcpStream, content_type: &str, content: &[u8]) {
    let r = format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n", content.len());
    let _ = stream.write_all(r.as_bytes());
    let _ = stream.write_all(content);
}

pub fn start(tx: mpsc::Sender<ServerEvent>) {
    thread::spawn(move || {
        let addr = format!("127.0.0.1:{}", ui_port());
        let listener = match TcpListener::bind(&addr) {
            Ok(l) => l,
            Err(e) => { let _ = tx.send(ServerEvent::Error(e.to_string())); return; }
        };
        let _ = tx.send(ServerEvent::Started);
        for stream in listener.incoming() {
            if let Ok(s) = stream {
                s.set_nodelay(true).ok();
                thread::spawn(move || handle(s));
            }
        }
    });
}
