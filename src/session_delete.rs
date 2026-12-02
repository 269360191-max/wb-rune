use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

struct ProjectCli(Child);

impl Drop for ProjectCli {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn request(port: u16, path: &str, method: &str, cookie: &str) -> Option<Vec<u8>> {
    let mut child = Command::new("/usr/bin/curl")
        .args([
            "--silent",
            "--fail",
            "--noproxy",
            "*",
            "--max-time",
            "4",
            "--request",
            method,
            "--header",
            "@-",
        ])
        .arg(format!("http://127.0.0.1:{port}/api/v1{path}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let _ = write!(
        child.stdin.take()?,
        "Cookie: {cookie}\nx-codebuddy-request: wb-rune\n"
    );
    let output = child.wait_with_output().ok()?;
    output.status.success().then_some(output.stdout)
}

pub fn delete_from_project(body: &[u8]) -> Option<()> {
    let data: Value = serde_json::from_slice(body).ok()?;
    let cwd = Path::new(data["cwd"].as_str()?);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return None;
    }
    let ids = data["ids"].as_array()?;
    let port = TcpListener::bind(("127.0.0.1", 0))
        .ok()?
        .local_addr()
        .ok()?
        .port();
    let _cli = ProjectCli(
        Command::new(crate::cli_path()?)
            .args([
                "--serve",
                "--host",
                "127.0.0.1",
                "--port",
                &port.to_string(),
            ])
            .current_dir(cwd)
            .env_remove("CODEBUDDY_PARENT_LIVENESS_FD")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?,
    );
    let deadline = Instant::now() + Duration::from_secs(6);
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(80));
    }
    let cookie = crate::gateway_login(port)?;
    let scoped: Value =
        serde_json::from_slice(&request(port, "/sessions", "GET", &cookie)?).ok()?;
    let scoped = scoped["data"]["sessions"].as_array()?;
    for id in ids.iter().filter_map(Value::as_str) {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
        {
            continue;
        }
        // The auxiliary CLI can only delete the session in its own catalog.
        if scoped
            .iter()
            .any(|session| session["id"].as_str() == Some(id))
        {
            request(port, &format!("/sessions/{id}"), "DELETE", &cookie);
        }
    }
    Some(())
}
