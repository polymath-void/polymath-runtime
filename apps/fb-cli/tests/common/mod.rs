#![allow(dead_code)]
//! Shared test helper: a tiny single-threaded HTTP server that serves
//! canned responses in order. No external crates, no real network.
//!
//! Each accepted connection is one request: the server reads the
//! request line + headers (+ body, per Content-Length), records it,
//! pops the next canned response, and writes it back.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

pub struct MockServer {
    pub base_url: String,
    pub requests: Arc<Mutex<Vec<String>>>,
}

pub fn start(responses: Vec<(u16, String)>) -> MockServer {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
    let port = listener.local_addr().unwrap().port();
    let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let q = Arc::clone(&queue);
    let r = Arc::clone(&requests);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = match stream {
                Ok(s) => s,
                Err(_) => continue,
            };
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            // Read until end of headers.
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let text = String::from_utf8_lossy(&buf).to_string();
            // Read the body, if any, so the client is not cut off.
            let content_len = text
                .lines()
                .find_map(|l| {
                    let lower = l.to_ascii_lowercase();
                    lower
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            let header_end = text.find("\r\n\r\n").map(|i| i + 4).unwrap_or(text.len());
            let mut body_read = buf.len().saturating_sub(header_end);
            while body_read < content_len {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        body_read += n;
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    Err(_) => break,
                }
            }
            let full = String::from_utf8_lossy(&buf).to_string();
            r.lock().unwrap().push(full);
            let (status, body) = q
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or((404, r#"{"error":{"code":0,"message":"mock ran out of responses"}}"#.to_string()));
            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                404 => "Not Found",
                _ => "OK",
            };
            let resp = format!(
                "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status,
                reason,
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        }
    });
    MockServer {
        base_url: format!("http://127.0.0.1:{}/", port),
        requests,
    }
}

/// Run the built CLI binary with the given args + env, capturing output.
/// HOME is pointed at a fresh temp dir so no real config or stored
/// credentials on the test machine can leak into a test run.
pub fn run_cli(args: &[&str], envs: &[(&str, &str)]) -> std::process::Output {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let home = std::env::temp_dir().join(format!(
        "fb-cli-test-home-{}-{}",
        std::process::id(),
        n
    ));
    run_cli_home(args, envs, &home)
}

/// Same as `run_cli`, but with an explicit HOME dir — so tests that need
/// state to persist across runs (friends seen-state, drafts) can reuse it.
pub fn run_cli_home(
    args: &[&str],
    envs: &[(&str, &str)],
    home: &std::path::Path,
) -> std::process::Output {
    std::fs::create_dir_all(home).expect("create temp HOME");
    let bin = env!("CARGO_BIN_EXE_fb-cli");
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args);
    // Never let a stray real token leak in from the test environment.
    cmd.env_remove("FB_PAGE_TOKEN");
    cmd.env("HOME", home);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.output().expect("run fb-cli")
}

/// Write a stub `facebook-cli` script that echoes canned JSON per
/// command and appends every argv line to the log file. Returns
/// (stub_path, log_path). Set FB_CLI_BIN to the stub path to use it.
pub fn stub_facebook_cli(dir: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let stub = dir.join("facebook-cli-stub.sh");
    let log = dir.join("stub-calls.log");
    let script = format!(
        r#"#!/bin/bash
echo "$@" >> "{log}"
# Dynamic timestamps so --since windows stay meaningful whenever
# the test runs (single quotes would leave $(...) unevaluated).
NOW=$(date +%s)
T1=$((NOW-3600))
T2=$((NOW-7200))
T3=$((NOW-10800))
D1=$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S+00:00)
D2=$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%S+00:00)
case "$*" in
  "me friends"*) echo '{{"data":[{{"name":"Test Friend","fb_user_id":"999","profile_url":"https://example.invalid/f"}}]}}' ;;
  "me") echo '{{"name":"Rahman Shuvo","fb_user_id":"100"}}' ;;
  "profile info"*) echo '{{"name":"Rahman Shuvo","username":"Rahmanshuvo0"}}' ;;
  "timeline fetch"*) echo '{{"data":[{{"id":"t1","message":"timeline post","author_name":"Rahman Shuvo"}}]}}' ;;
  "feed friends"*) echo '{{"data":[{{"id":"p1","message":"hello from friend","author_name":"Test Friend","permalink_url":"https://example.invalid/p1"}},{{"id":"p2","message":"second post","author_name":"Test Friend"}}],"paging":{{}}}}' ;;
  "feed newsfeed"*) echo '{{"posts":[{{"post_id":"n1","author_name":"Test Friend","post_caption":"my new software project is live","created_at":"'$D1'","url":"https://example.invalid/n1"}},{{"post_id":"n2","author_name":"Other Person","post_caption":"Happy birthday mama!","created_at":"'$D2'","url":"https://example.invalid/n2"}}],"count":2}}' ;;
  "post read"*) echo '{{"posts":[{{"post_id":"1","comments":25,"media_type":"entmobilestatusphoto","post_caption":"a post","author_name":"Rahman Shuvo","created_at":"2026-12-21T00:56:39+00:00","url":"https://example.invalid/p1"}}]}}' ;;
  "post comments read"*) echo '{{"data":[{{"id":"c1","author_name":"MD Azim","text":"nice post","reply_count":2,"created_time":1700000000,"comment_url":"https://example.invalid/c1"}},{{"id":"c2","author_name":"Test Friend","text":"agreed","reply_count":0,"created_time":1700000100,"comment_url":"https://example.invalid/c2"}}]}}' ;;
  "post comments add"*) echo '{{"id":"c1"}}' ;;
  "post reactions read"*) echo '{{"summary":{{"reaction_counts":[{{"count":10,"reaction_type":"Like"}},{{"count":5,"reaction_type":"Love"}},{{"count":3,"reaction_type":"Haha"}}],"total_count":18}}}}' ;;
  "post reactions add"*) echo '{{"success":true}}' ;;
  "post create"*) echo '{{"id":"post1"}}' ;;
  "story feed"*) echo '{{"data":[]}}' ;;
  "groups search"*) echo '{{"groups":[{{"name":"G1","id":"10"}}]}}' ;;
  "groups details"*) echo '{{"name":"G1","id":"10"}}' ;;
  "groups posts"*) echo '{{"data":[{{"id":"gp1","content":"funny post one","react_count":30,"comment_count":5,"creation_time":'$T1',"post_url":"https://example.invalid/gp1"}},{{"id":"gp2","content":"second post","react_count":12,"comment_count":2,"creation_time":'$T2',"post_url":"https://example.invalid/gp2"}},{{"id":"gp3","content":"third post","react_count":3,"comment_count":0,"creation_time":'$T3',"post_url":"https://example.invalid/gp3"}}]}}' ;;
  "groups pending-posts list"*) echo '{{"data":[]}}' ;;
  "groups spam list"*) echo '{{"data":[]}}' ;;
  "events search"*) echo '{{"events":[{{"name":"E1"}}]}}' ;;
  *) echo '{{"data":[]}}' ;;
esac
"#,
        log = log.display()
    );
    std::fs::write(&stub, script).expect("write stub");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).expect("chmod stub");
    }
    (stub, log)
}

/// Fresh temp dir for one test (stub + HOME live under it).
pub fn test_dir(tag: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "fb-cli-test-{}-{}-{}",
        tag,
        std::process::id(),
        n
    ));
    std::fs::create_dir_all(&dir).expect("create test dir");
    dir
}

fn stdout(out: &std::process::Output) -> String {
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn stderr(out: &std::process::Output) -> String {
    String::from_utf8_lossy(&out.stderr).to_string()
}

pub fn out_text(out: &std::process::Output) -> String {
    stdout(out)
}

pub fn err_text(out: &std::process::Output) -> String {
    stderr(out)
}

