//! discover tests (PLAN §13): ranking, cache, watch diffs.
//!
//! All runs use the stub `facebook-cli` (tests/common), never the
//! real tool. The stub's canned group posts carry the live shape:
//! `content`, `react_count`, `comment_count`, `creation_time`.

mod common;

use common::{err_text, out_text, run_cli, run_cli_home, stub_facebook_cli, test_dir};

fn envs(stub: &std::path::Path) -> Vec<(&str, &str)> {
    vec![("FB_CLI_BIN", stub.to_str().unwrap())]
}

fn json_of(out: &std::process::Output) -> serde_json::Value {
    serde_json::from_str(&out_text(out)).expect("stdout is JSON")
}

#[test]
fn discover_posts_ranks_by_reacts_then_serves_from_cache() {
    let dir = test_dir("discover-reacts");
    let (stub, log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    // First run: live fetch, gp1 (30 reacts) first, gp2 second.
    let out = run_cli_home(
        &[
            "--json", "discover", "posts", "--area", "Feni", "--since", "7d", "--sort",
            "reacts", "--limit", "2",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["source"], "live");
    let items = v["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], "gp1");
    assert_eq!(items[1]["id"], "gp2");
    let calls_before = std::fs::read_to_string(&log).unwrap_or_default();
    let group_calls = calls_before.matches("groups posts").count();
    assert_eq!(group_calls, 1, "one live fetch: {}", calls_before);
    // Second run: cache-first — no further `groups posts` call.
    let out = run_cli_home(
        &[
            "--json", "discover", "posts", "--area", "Feni", "--since", "7d", "--sort",
            "reacts", "--limit", "2",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["source"], "cache");
    assert_eq!(v["items"][0]["id"], "gp1");
    let calls_after = std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(
        calls_after.matches("groups posts").count(),
        group_calls,
        "cached run must not fetch again: {}",
        calls_after
    );
    // --refresh forces a live fetch again.
    let out = run_cli_home(
        &[
            "--json", "discover", "posts", "--area", "Feni", "--since", "7d", "--sort",
            "reacts", "--limit", "2", "--refresh",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(json_of(&out)["source"], "live");
    assert_eq!(
        std::fs::read_to_string(&log)
            .unwrap_or_default()
            .matches("groups posts")
            .count(),
        group_calls + 1
    );
}

#[test]
fn discover_posts_funny_labels_the_proxy_score() {
    let dir = test_dir("discover-funny");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(
        &[
            "discover", "posts", "--area", "Feni", "--since", "7d", "--sort", "funny",
            "--limit", "2",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(
        text.contains("Haha-count proxy"),
        "funny output must say it is a proxy score, got: {}",
        text
    );
    assert!(
        text.contains("NOT a judgment"),
        "funny output must deny being a humor judgment, got: {}",
        text
    );
    assert!(
        !text.to_lowercase().contains("funniest"),
        "must never rank posts as 'funniest', got: {}",
        text
    );
}

#[test]
fn discover_posts_rejects_bad_args() {
    let dir = test_dir("discover-bad");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["discover", "posts", "--area", "Feni", "--sort", "hilarious"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
    let out = run_cli(
        &["discover", "posts", "--area", "Feni", "--since", "1y"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn discover_comments_sorts_by_replies_and_says_why() {
    let dir = test_dir("discover-comments");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["discover", "comments", "--post", "gp1", "--sort", "reacts", "--limit", "10"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(
        text.contains("reply count"),
        "must say comments carry no reaction counts, got: {}",
        text
    );
    // c1 (2 replies) before c2 (0 replies).
    let pos_c1 = text.find("nice post").unwrap_or(usize::MAX);
    let pos_c2 = text.find("agreed").unwrap_or(usize::MAX);
    assert!(pos_c1 < pos_c2, "got: {}", text);
}

#[test]
fn discover_watch_reports_new_only_then_quiet() {
    let dir = test_dir("discover-watch");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(
        &[
            "discover", "watch", "--save", "feni", "--area", "Feni", "--since", "7d",
            "--sort", "reacts", "--limit", "5",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(out_text(&out).contains("watch saved: feni"));
    // First run: all 3 stub posts are new.
    let out = run_cli_home(
        &["--json", "discover", "watch", "--run", "feni"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["count"], 3, "got: {}", v);
    // Second run: nothing new — quiet JSON.
    let out = run_cli_home(
        &["--json", "discover", "watch", "--run", "feni"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert_eq!(json_of(&out)["count"], 0);
    // --list shows the saved watch.
    let out = run_cli_home(&["discover", "watch", "--list"], &envs(&stub), &home);
    assert!(out_text(&out).contains("feni"), "got: {}", out_text(&out));
    // Unknown watch errors.
    let out = run_cli_home(&["discover", "watch", "--run", "nope"], &envs(&stub), &home);
    assert_eq!(out.status.code(), Some(1));
}
