//! Track 1 completion tests (PLAN §11 + live-shape fixes):
//! `open` deep links, `read reactions` parsing the live summary
//! shape, and DM drafts refusing with an m.me link.
//!
//! All runs use the stub `facebook-cli` (tests/common), never the
//! real tool.

mod common;

use common::{err_text, out_text, run_cli, run_cli_home, stub_facebook_cli, test_dir};

fn envs(stub: &std::path::Path) -> Vec<(&str, &str)> {
    vec![("FB_CLI_BIN", stub.to_str().unwrap())]
}

#[test]
fn open_dm_prints_messenger_link() {
    let dir = test_dir("open-dm");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(&["open", "dm", "--friend", "Test Friend"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        out_text(&out).contains("https://m.me/999"),
        "got: {}",
        out_text(&out)
    );
}

#[test]
fn open_group_post_and_profile_edit_print_links() {
    let dir = test_dir("open-links");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(&["open", "group-post", "--group-id", "10"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        out_text(&out).contains("https://www.facebook.com/groups/10/"),
        "got: {}",
        out_text(&out)
    );
    let out = run_cli(&["open", "profile-edit"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        out_text(&out).contains("profile.php?id=100"),
        "got: {}",
        out_text(&out)
    );
    let out = run_cli(&["open", "page-about"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(
        out_text(&out).contains("1514440985090191/about"),
        "got: {}",
        out_text(&out)
    );
}

#[test]
fn read_reactions_parses_live_summary_shape() {
    let dir = test_dir("read-reactions");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(&["read", "reactions", "--post-id", "1"], &envs(&stub));
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("18 total"), "got: {}", text);
    assert!(text.contains("10 Like"), "got: {}", text);
    assert!(text.contains("5 Love"), "got: {}", text);
    assert!(text.contains("3 Haha"), "got: {}", text);
}

#[test]
fn reach_dm_send_refusal_includes_messenger_link() {
    let dir = test_dir("reach-dm-link");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(
        &[
            "reach", "draft", "--kind", "dm", "--target", "Test Friend", "--text",
            "hello, long time",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    // The draft-saved message already carries the one-tap link.
    assert!(
        out_text(&out).contains("https://m.me/999"),
        "got: {}",
        out_text(&out)
    );
    let id = out_text(&out)
        .lines()
        .next()
        .unwrap()
        .trim_start_matches("draft saved: ")
        .trim()
        .to_string();
    let out = run_cli_home(
        &["reach", "send", "--draft", &id, "--confirm"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(1));
    let err = err_text(&out);
    assert!(err.contains("https://m.me/999"), "got: {}", err);
    assert!(err.contains("Messenger"), "got: {}", err);
    // Draft is kept.
    let out = run_cli_home(&["reach", "list-drafts"], &envs(&stub), &home);
    assert!(out_text(&out).contains(&id));
}

#[test]
fn research_search_uses_live_groups_and_events_shapes() {
    let dir = test_dir("research-shapes");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "research", "search", "--query", "rust"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let text = out_text(&out);
    assert!(text.contains("G1"), "got: {}", text);
    assert!(text.contains("E1"), "got: {}", text);
}
