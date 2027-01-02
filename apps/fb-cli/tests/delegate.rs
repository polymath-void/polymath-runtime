//! Delegation / draft / watcher tests (PLAN §7).
//!
//! All of these run against a stub `facebook-cli` script (see
//! `tests/common/mod.rs::stub_facebook_cli`), never the real tool.
//! The stub records every argv line it receives, so tests can prove
//! that a write did NOT happen (no --confirm → stub never called).

mod common;

use common::{err_text, out_text, run_cli, run_cli_home, stub_facebook_cli, test_dir};

fn envs(stub: &std::path::Path) -> Vec<(&str, &str)> {
    vec![("FB_CLI_BIN", stub.to_str().unwrap())]
}

fn stub_calls(log: &std::path::Path) -> String {
    std::fs::read_to_string(log).unwrap_or_default()
}

#[test]
fn read_feed_delegates_and_passes_json_through() {
    let dir = test_dir("read-feed");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "read", "feed", "--friends", "--limit", "5"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("hello from friend"), "got: {}", text);
    assert!(text.contains("p1"), "got: {}", text);
}

#[test]
fn profile_show_delegates_me_and_profile_info() {
    let dir = test_dir("profile-show");
    let (stub, log) = stub_facebook_cli(&dir);
    let out = run_cli(&["--json", "profile", "show"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("Rahman Shuvo"), "got: {}", text);
    let calls = stub_calls(&log);
    assert!(calls.contains("me"), "stub was not called with me: {}", calls);
    assert!(
        calls.contains("profile info"),
        "stub was not called with profile info: {}",
        calls
    );
}

#[test]
fn friends_updates_reports_only_new_then_quiet() {
    let dir = test_dir("friends-updates");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    // First run: both stub posts are new.
    let out = run_cli_home(
        &["--json", "friends", "updates", "--limit", "10"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("p1") && text.contains("p2"), "got: {}", text);
    // JSON contract: object shape, not a bare array.
    assert!(
        text.contains("\"new\"") && text.contains("\"count\": 2"),
        "expected {{\"new\": [...], \"count\": 2}}, got: {}",
        text
    );
    // Second run, same HOME: nothing new — quiet JSON object.
    let out = run_cli_home(
        &["--json", "friends", "updates", "--limit", "10"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(
        text.contains("\"count\": 0") || text.contains("\"count\":0"),
        "expected zero-new JSON, got: {}",
        text
    );
    // Seen-state was written and holds both ids.
    let seen = std::fs::read_to_string(home.join(".config/fb-cli/friends-seen.json"))
        .expect("seen-state file exists");
    assert!(seen.contains("p1") && seen.contains("p2"), "seen: {}", seen);
}

#[test]
fn friends_updates_dry_run_does_not_write_state() {
    let dir = test_dir("updates-dry");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(
        &["--dry-run", "friends", "updates", "--limit", "10"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        !home.join(".config/fb-cli/friends-seen.json").exists(),
        "dry-run must not write seen-state"
    );
}

#[test]
fn reach_draft_send_confirm_flow() {
    let dir = test_dir("reach-flow");
    let (stub, log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    // Draft a comment.
    let out = run_cli_home(
        &[
            "reach", "draft", "--kind", "comment", "--target", "123",
            "--text", "great post, thanks",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let draft_text = out_text(&out);
    assert!(draft_text.contains("draft-"), "got: {}", draft_text);
    let id = draft_text
        .lines()
        .next()
        .unwrap()
        .trim_start_matches("draft saved: ")
        .trim()
        .to_string();
    // list-drafts shows it.
    let out = run_cli_home(&["reach", "list-drafts"], &envs(&stub), &home);
    assert!(out_text(&out).contains(&id), "got: {}", out_text(&out));
    // Send WITHOUT --confirm: exit 1, stub NOT called for the send.
    let calls_before = stub_calls(&log);
    let out = run_cli_home(
        &["reach", "send", "--draft", &id],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(1), "stderr: {}", err_text(&out));
    assert_eq!(
        stub_calls(&log),
        calls_before,
        "no --confirm must never run the delegated write"
    );
    // Send WITH --confirm: exit 0, stub called, draft deleted.
    let out = run_cli_home(
        &["reach", "send", "--draft", &id, "--confirm"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let calls = stub_calls(&log);
    assert!(
        calls.contains("post comments add --post-id 123 --text great post, thanks"),
        "stub calls: {}",
        calls
    );
    let out = run_cli_home(&["reach", "list-drafts"], &envs(&stub), &home);
    assert!(
        !out_text(&out).contains(&id),
        "draft must be deleted after send: {}",
        out_text(&out)
    );
}

#[test]
fn reach_dm_send_refuses_and_keeps_draft() {
    let dir = test_dir("reach-dm");
    let (stub, log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    // DM draft resolves the friend name via the stub.
    let out = run_cli_home(
        &[
            "reach", "draft", "--kind", "dm", "--target", "Test Friend",
            "--text", "hello, long time",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let id = out_text(&out)
        .lines()
        .next()
        .unwrap()
        .trim_start_matches("draft saved: ")
        .trim()
        .to_string();
    // Send with --confirm: still refuses (no personal DM API).
    let out = run_cli_home(
        &["reach", "send", "--draft", &id, "--confirm"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(1), "stderr: {}", err_text(&out));
    let err = err_text(&out);
    assert!(
        err.contains("Messenger") || err.contains("cannot send"),
        "refusal must name the reason, got: {}",
        err
    );
    // The stub was never asked to send anything for the DM.
    let calls = stub_calls(&log);
    assert!(
        !calls.contains("post create") && !calls.contains("comments add"),
        "DM send must not delegate: {}",
        calls
    );
    // Draft is kept.
    let out = run_cli_home(&["reach", "list-drafts"], &envs(&stub), &home);
    assert!(out_text(&out).contains(&id), "got: {}", out_text(&out));
}

#[test]
fn reach_react_requires_confirm() {
    let dir = test_dir("reach-react");
    let (stub, log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["reach", "react", "--post-id", "1", "--type", "LOVE"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1), "stderr: {}", err_text(&out));
    assert!(
        !stub_calls(&log).contains("reactions add"),
        "react without --confirm must not run"
    );
    let out = run_cli(
        &["reach", "react", "--post-id", "1", "--type", "LOVE", "--confirm"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        stub_calls(&log).contains("post reactions add --id 1 --reaction-type LOVE"),
        "stub calls: {}",
        stub_calls(&log)
    );
    // Bad reaction type is a usage error, no delegation.
    let out = run_cli(
        &["reach", "react", "--post-id", "1", "--type", "HUG", "--confirm"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn groups_queue_is_read_only_delegation() {
    let dir = test_dir("groups-queue");
    let (stub, log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "groups", "queue", "--group-id", "10", "--kind", "spam"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        stub_calls(&log).contains("groups spam list --group-id 10"),
        "stub calls: {}",
        stub_calls(&log)
    );
    let out = run_cli(
        &["groups", "queue", "--group-id", "10", "--kind", "nope"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn research_search_combines_sources() {
    let dir = test_dir("research");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "research", "search", "--query", "rust"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("\"groups\""), "got: {}", text);
    assert!(text.contains("\"events\""), "got: {}", text);
    assert!(text.contains("\"people\""), "got: {}", text);
    assert!(text.contains("G1") && text.contains("E1"), "got: {}", text);
}

#[test]
fn delegated_commands_need_no_page_token() {
    // No FB_PAGE_TOKEN in env (run_cli strips it) and no config:
    // a delegated read must still succeed — lazy token resolution.
    let dir = test_dir("no-token");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(&["read", "post", "--id", "1"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(out_text(&out).contains("a post"), "got: {}", out_text(&out));
    // But a native command without a token must fail with exit 2 (auth).
    let out = run_cli(&["page", "show"], &envs(&stub));
    assert_eq!(out.status.code(), Some(2), "stderr: {}", err_text(&out));
}
