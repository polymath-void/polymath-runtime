//! analyze + suggest tests (PLAN §14).
//!
//! All runs use the stub `facebook-cli` (tests/common), never the
//! real tool. The stub's canned shapes mirror the live ones verified
//! 2026-12-21: `post read` carries an inline `comments` count,
//! `post reactions read` carries `summary.reaction_counts`,
//! comments on his own posts carry `author_name`.

mod common;

use common::{err_text, out_text, run_cli, run_cli_home, stub_facebook_cli, test_dir};

fn envs(stub: &std::path::Path) -> Vec<(&str, &str)> {
    vec![("FB_CLI_BIN", stub.to_str().unwrap())]
}

fn json_of(out: &std::process::Output) -> serde_json::Value {
    serde_json::from_str(&out_text(out)).expect("stdout is JSON")
}

#[test]
fn analyze_engagement_profile_reports_stats() {
    let dir = test_dir("analyze-eng");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &[
            "--json", "analyze", "engagement", "--source", "profile", "--since", "30d",
            "--limit", "5",
        ],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["n"], 1);
    assert_eq!(v["avg_reactions"], 18.0);
    assert_eq!(v["avg_comments"], 25.0);
    assert_eq!(v["evidence"], "weak", "one post is weak evidence");
}

#[test]
fn analyze_engagement_page_refuses_without_token() {
    let dir = test_dir("analyze-page");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["analyze", "engagement", "--source", "page", "--since", "30d"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
    let err = err_text(&out);
    assert!(
        err.contains("Page token"),
        "refusal must name the missing token, got: {}",
        err
    );
}

#[test]
fn analyze_feed_classifies_topics_and_author_mix() {
    let dir = test_dir("analyze-feed");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "analyze", "feed", "--since", "24h", "--limit", "10"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["n"], 2);
    let topics = v["topics"].as_array().unwrap();
    let names: Vec<&str> = topics
        .iter()
        .filter_map(|t| t[0].as_str())
        .collect();
    assert!(names.contains(&"tech"), "topics: {:?}", topics);
    assert!(names.contains(&"personal"), "topics: {:?}", topics);
    // The stub's `me friends --name` matches every name, so both
    // stub authors count as friends here.
    assert_eq!(v["friend_posts"], 2);
}

#[test]
fn analyze_audience_lists_top_commenters() {
    let dir = test_dir("analyze-aud");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "analyze", "audience", "--limit", "5"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["n_posts"], 1);
    assert_eq!(v["total_comments"], 2);
    let commenters = v["commenters"].as_array().unwrap();
    assert_eq!(commenters[0][0], "MD Azim");
    assert_eq!(commenters[0][1], 1);
}

#[test]
fn suggest_content_cites_evidence_and_labels_weak() {
    let dir = test_dir("suggest-content");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["--json", "suggest", "content", "--for", "profile"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["n_posts"], 1);
    assert_eq!(v["evidence"], "weak");
    let suggestions = v["suggestions"].as_array().unwrap();
    assert!(
        !suggestions.is_empty(),
        "at least one suggestion from one post"
    );
    for s in suggestions {
        assert_eq!(s["strength"], "weak");
        assert!(
            s["evidence"].as_str().is_some_and(|e| !e.is_empty()),
            "every suggestion cites its evidence: {}",
            s
        );
    }
    assert!(v["flops"].is_array());
}

#[test]
fn suggest_content_page_refuses_without_token() {
    let dir = test_dir("suggest-page");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["suggest", "content", "--for", "page"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(err_text(&out).contains("Page token"));
}

#[test]
fn suggest_track_saves_prediction_then_compares() {
    let dir = test_dir("suggest-track");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(
        &[
            "suggest", "track", "--post", "1", "--predict-reactions", "10",
            "--predict-comments", "5", "--note", "test post",
        ],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    assert!(out_text(&out).contains("prediction saved"));
    // Live numbers from the stub: 18 reactions, 25 comments.
    let out = run_cli_home(
        &["--json", "suggest", "track", "--post", "1"],
        &envs(&stub),
        &home,
    );
    assert_eq!(out.status.code(), Some(0), "stderr: {}", err_text(&out));
    let v = json_of(&out);
    assert_eq!(v["actual_reactions"], 18);
    assert_eq!(v["actual_comments"], 25);
    assert_eq!(v["reactions_delta"], 8);
    assert_eq!(v["comments_delta"], 20);
}

#[test]
fn suggest_track_without_prediction_errors() {
    let dir = test_dir("suggest-track-none");
    let (stub, _log) = stub_facebook_cli(&dir);
    let home = dir.join("home");
    let out = run_cli_home(&["suggest", "track", "--post", "1"], &envs(&stub), &home);
    assert_eq!(out.status.code(), Some(1));
    assert!(err_text(&out).contains("no prediction saved"));
}

#[test]
fn suggest_track_needs_both_predictions_to_save() {
    let dir = test_dir("suggest-track-half");
    let (stub, _log) = stub_facebook_cli(&dir);
    let out = run_cli(
        &["suggest", "track", "--post", "1", "--predict-reactions", "10"],
        &envs(&stub),
    );
    assert_eq!(out.status.code(), Some(1));
}
