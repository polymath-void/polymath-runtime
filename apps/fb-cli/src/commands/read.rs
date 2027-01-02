//! `read` commands (DELEGATED lane, read-only).
//!
//! Thin wrappers over `facebook-cli` reads: post, comments, reactions,
//! feed, timeline, story tray. Nothing here writes anything.

use super::{format_post_list, print_out};
use crate::delegate;
use crate::error::CliError;

/// `read post --id <id>` or `--url <url>`.
pub fn run_post(
    id: Option<&str>,
    url: Option<&str>,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let (flag, value) = match (id, url) {
        (Some(i), None) => ("--post-id", i),
        (None, Some(u)) => ("--url", u),
        _ => {
            return Err(CliError::Usage(
                "read post needs exactly one of --id or --url".into(),
            ))
        }
    };
    let result = delegate::run(&["post", "read", flag, value], dry_run, verbose)?;
    print_out(json_mode, &format_post_list(&result), &result);
    Ok(())
}

/// `read comments --post-id <id> [--limit N]`.
pub fn run_comments(
    post_id: &str,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let limit_s = limit.to_string();
    let result = delegate::run(
        &[
            "post",
            "comments",
            "read",
            "--post-id",
            post_id,
            "--limit",
            &limit_s,
        ],
        dry_run,
        verbose,
    )?;
    print_out(json_mode, &format_post_list(&result), &result);
    Ok(())
}

/// `read reactions --post-id <id>`.
/// Live shape (verified 2026-12-21): `summary.reaction_counts`
/// (array of {count, reaction_type}) + `summary.total_count`.
/// `score::reactions_of` also accepts the older `by_type` /
/// top-level shapes, so the output stays right either way.
pub fn run_reactions(
    post_id: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let result = delegate::run(
        &["post", "reactions", "read", "--post-id", post_id],
        dry_run,
        verbose,
    )?;
    if json_mode {
        print_out(true, "", &result);
        return Ok(());
    }
    let r = crate::score::reactions_of(&result);
    let mut per_type = Vec::new();
    for (label, n) in [
        ("Like", r.like),
        ("Love", r.love),
        ("Haha", r.haha),
        ("Wow", r.wow),
        ("Sorry", r.sorry),
        ("Anger", r.anger),
    ] {
        if n > 0 {
            per_type.push(format!("{} {}", n, label));
        }
    }
    let human = if per_type.is_empty() {
        format!("reactions: {} total", r.total)
    } else {
        format!("reactions: {} total ({})", r.total, per_type.join(", "))
    };
    print_out(false, &human, &result);
    Ok(())
}

/// `read feed [--friends] [--limit N]`.
pub fn run_feed(
    friends_only: bool,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let limit_s = limit.to_string();
    let which = if friends_only { "friends" } else { "newsfeed" };
    let result = delegate::run(
        &["feed", which, "--limit", &limit_s],
        dry_run,
        verbose,
    )?;
    print_out(json_mode, &format_post_list(&result), &result);
    Ok(())
}

/// `read timeline --profile-id <id> [--limit N]`.
pub fn run_timeline(
    profile_id: Option<&str>,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let limit_s = limit.to_string();
    let mut argv: Vec<&str> = vec!["timeline", "fetch", "--limit", &limit_s];
    if let Some(p) = profile_id {
        argv.push("--profile-id");
        argv.push(p);
    }
    let result = delegate::run(&argv, dry_run, verbose)?;
    print_out(json_mode, &format_post_list(&result), &result);
    Ok(())
}

/// `read story` — the story tray.
pub fn run_story(json_mode: bool, dry_run: bool, verbose: bool) -> Result<(), CliError> {
    let result = delegate::run(&["story", "feed"], dry_run, verbose)?;
    print_out(json_mode, &format_post_list(&result), &result);
    Ok(())
}
