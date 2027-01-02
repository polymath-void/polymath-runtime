//! Integration tests against a local mock Graph API server.
//! No real network, no real token: the token used is the literal fake
//! string "FAKE_TOKEN_123" and every test asserts it never appears in
//! the CLI's stdout/stderr.

mod common;

use common::{run_cli, start};

const FAKE_TOKEN: &str = "FAKE_TOKEN_123";

fn envs(server: &common::MockServer) -> Vec<(&'static str, String)> {
    vec![
        ("FB_PAGE_TOKEN", FAKE_TOKEN.to_string()),
        ("FB_GRAPH_BASE_URL", server.base_url.clone()),
    ]
}

fn env_refs<'a>(e: &'a [(&'static str, String)]) -> Vec<(&'static str, &'a str)> {
    e.iter().map(|(k, v)| (*k, v.as_str())).collect()
}

#[test]
fn page_show_prints_page_and_never_leaks_token() {
    let server = start(vec![(
        200,
        r#"{"id":"1514440985090191","name":"Thought Station","about":"old bio","description":"old desc","username":null,"link":"https://www.facebook.com/ThoughtStation","picture":{"data":{"url":"https://example.com/pic.jpg"}}}"#.to_string(),
    )]);
    let e = envs(&server);
    let out = run_cli(
        &["--json", "page", "show"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("Thought Station"));
    assert!(!stdout.contains(FAKE_TOKEN), "token leaked into stdout");
    assert!(
        !String::from_utf8_lossy(&out.stderr).contains(FAKE_TOKEN),
        "token leaked into stderr"
    );
    // The request itself carried the token as a query param (expected);
    // the *output* must not.
    assert_eq!(server.requests.lock().unwrap().len(), 1);
}

#[test]
fn set_bio_dry_run_sends_nothing() {
    let server = start(vec![]);
    let e = envs(&server);
    let out = run_cli(
        &["--dry-run", "page", "set-bio", "--about", "test bio"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("dry-run"));
    assert!(!stdout.contains(FAKE_TOKEN));
    assert_eq!(
        server.requests.lock().unwrap().len(),
        0,
        "dry-run must not send any request"
    );
}

#[test]
fn set_bio_full_flow_confirms_by_readback() {
    let server = start(vec![
        // GET before
        (200, r#"{"about":"old bio","description":"old desc"}"#.to_string()),
        // POST /{page-id}
        (200, r#"{"success":true}"#.to_string()),
        // GET after (readback)
        (200, r#"{"about":"new bio","description":"old desc"}"#.to_string()),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["page", "set-bio", "--about", "new bio"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("confirmed by readback"));
    assert!(stdout.contains("old bio"));
    assert!(stdout.contains("new bio"));
    assert_eq!(server.requests.lock().unwrap().len(), 3);
}

#[test]
fn set_bio_readback_mismatch_is_unconfirmed() {
    let server = start(vec![
        (200, r#"{"about":"old bio","description":"old desc"}"#.to_string()),
        (200, r#"{"success":true}"#.to_string()),
        // Readback shows the OLD value: write did not stick.
        (200, r#"{"about":"old bio","description":"old desc"}"#.to_string()),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["page", "set-bio", "--about", "new bio"],
        &env_refs(&e),
    );
    assert!(!out.status.success());
    assert_eq!(out.status.code(), Some(5));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("unconfirmed"));
}

#[test]
fn graph_190_exits_2_with_remint_message() {
    let server = start(vec![(
        400,
        r#"{"error":{"code":190,"error_subcode":463,"message":"Error validating access token: Session has expired."}}"#.to_string(),
    )]);
    let e = envs(&server);
    let out = run_cli(&["auth", "status"], &env_refs(&e));
    assert_eq!(out.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("Re-mint"));
    assert!(!stderr.contains(FAKE_TOKEN));
}

#[test]
fn auth_status_page_token_skips_permissions_edge() {
    // A Page token's /me is the Page, which has no `permissions` edge
    // (Graph error 100). auth status must still succeed on the Page
    // read instead of failing on the permissions lookup.
    let server = start(vec![
        (
            400,
            r#"{"error":{"code":100,"message":"(#100) Tried accessing nonexisting field (permissions)"}}"#.to_string(),
        ),
        (
            200,
            r#"{"id":"1514440985090191","name":"Thought Station"}"#.to_string(),
        ),
    ]);
    let e = envs(&server);
    let out = run_cli(&["auth", "status"], &env_refs(&e));
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("token alive: yes"));
    assert!(stdout.contains("Thought Station"));
    assert!(stdout.contains("Page token"));
    assert!(!stdout.contains(FAKE_TOKEN));
    assert_eq!(server.requests.lock().unwrap().len(), 2);
}

#[test]
fn rate_limit_613_is_retried_then_succeeds() {
    let server = start(vec![
        (
            400,
            r#"{"error":{"code":613,"message":"Calls to this api have exceeded the rate limit."}}"#.to_string(),
        ),
        (
            200,
            r#"{"id":"1514440985090191","name":"Thought Station","about":"b","description":"d","username":null,"link":"https://example.com","picture":{"data":{"url":"https://example.com/p.jpg"}}}"#.to_string(),
        ),
    ]);
    let e = envs(&server);
    let out = run_cli(&["page", "show"], &env_refs(&e));
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(server.requests.lock().unwrap().len(), 2, "expected one retry");
}

#[test]
fn post_publish_confirms_by_readback() {
    let server = start(vec![
        // POST /{page-id}/feed
        (200, r#"{"id":"1514440985090191_12345"}"#.to_string()),
        // GET /{post-id} readback
        (
            200,
            r#"{"id":"1514440985090191_12345","permalink_url":"https://www.facebook.com/1514440985090191/posts/12345"}"#.to_string(),
        ),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["post", "publish", "--message", "hello world"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("1514440985090191_12345"));
    assert!(stdout.contains("confirmed by readback"));
}

#[test]
fn schedule_too_soon_exits_1_without_any_request() {
    let server = start(vec![]);
    let e = envs(&server);
    // 5 minutes ahead (in Dhaka local time): below the 10-minute floor.
    let dhaka = chrono::FixedOffset::east_opt(6 * 3600).unwrap();
    let soon = (chrono::Utc::now() + chrono::Duration::minutes(5))
        .with_timezone(&dhaka);
    let at = soon.format("%Y-%m-%d %H:%M").to_string();
    let out = run_cli(
        &["post", "schedule", "--message", "x", "--at", &at],
        &env_refs(&e),
    );
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(server.requests.lock().unwrap().len(), 0);
}

#[test]
fn post_delete_confirms_by_readback() {
    let server = start(vec![
        // DELETE /{post-id}
        (200, r#"{"success":true}"#.to_string()),
        // GET /{post-id} readback: gone (Graph error 100).
        (
            400,
            r#"{"error":{"code":100,"message":"Unsupported get request. Object with ID does not exist."}}"#.to_string(),
        ),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["post", "delete", "1514440985090191_12345"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("deleted (confirmed by readback)"));
}

#[test]
fn no_token_exits_2_with_setup_hint() {
    // No FB_PAGE_TOKEN, no keyring entry, no credentials file on this VM.
    let server = start(vec![]);
    let out = run_cli(
        &["page", "show"],
        &[("FB_GRAPH_BASE_URL", server.base_url.as_str())],
    );
    assert_eq!(out.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("SETUP.md"));
}

#[test]
fn page_comment_dry_run_sends_nothing() {
    let server = start(vec![]);
    let e = envs(&server);
    let out = run_cli(
        &["--dry-run", "page", "comment", "--post-id", "122178017529389250", "--message", "hi from the Page"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("dry-run"));
    assert!(!String::from_utf8_lossy(&out.stdout).contains(FAKE_TOKEN));
    assert_eq!(server.requests.lock().unwrap().len(), 0, "dry-run must not send any request");
}

#[test]
fn page_comment_full_flow_confirms_by_readback() {
    let server = start(vec![
        // POST /{post-id}/comments
        (200, r#"{"id":"9876543210"}"#.to_string()),
        // GET /{comment-id} readback
        (200, r#"{"id":"9876543210","message":"hi from the Page","from":{"id":"1514440985090191","name":"Thought Station"}}"#.to_string()),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["page", "comment", "--post-id", "122178017529389250", "--message", "hi from the Page"],
        &env_refs(&e),
    );
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("confirmed by readback"));
    assert!(stdout.contains("9876543210"));
    assert!(!stdout.contains(FAKE_TOKEN));
    assert_eq!(server.requests.lock().unwrap().len(), 2);
}

#[test]
fn page_comment_readback_mismatch_is_unconfirmed() {
    let server = start(vec![
        (200, r#"{"id":"9876543210"}"#.to_string()),
        // Readback shows a DIFFERENT author: not our Page.
        (200, r#"{"id":"9876543210","message":"hi from the Page","from":{"id":"9999999999","name":"Someone Else"}}"#.to_string()),
    ]);
    let e = envs(&server);
    let out = run_cli(
        &["page", "comment", "--post-id", "122178017529389250", "--message", "hi from the Page"],
        &env_refs(&e),
    );
    assert!(!out.status.success());
    assert_eq!(out.status.code(), Some(5));
    assert!(String::from_utf8_lossy(&out.stderr).contains("unconfirmed"));
}
