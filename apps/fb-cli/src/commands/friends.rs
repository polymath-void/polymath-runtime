//! `friends` commands (DELEGATED lane + seen-state).
//!
//! `friends list` shells out to `facebook-cli me friends`.
//! `friends updates` is the watcher (PLAN §7.1): fetch the ranked
//! friends feed, diff post ids against the seen-state file, print
//! only what's new, and update the state file — but only after a
//! SUCCESSFUL fetch, so a failed run retries the same stories.

use super::{format_post_list, post_id_of, print_out};
use crate::delegate;
use crate::error::CliError;
use crate::state;
use serde_json::Value;

const FEED_PAGE_SIZE: usize = 10;

/// `friends list`
pub fn run_list(
    name: Option<&str>,
    city: Option<&str>,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let limit_s = limit.to_string();
    let mut argv: Vec<&str> = vec!["me", "friends", "--limit", &limit_s];
    if let Some(n) = name {
        argv.push("--name");
        argv.push(n);
    }
    if let Some(c) = city {
        argv.push("--city");
        argv.push(c);
    }
    let value = delegate::run(&argv, dry_run, verbose)?;
    let items = delegate::items_of(&value);
    let mut human = String::new();
    for item in &items {
        let who = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("?");
        let link = item
            .get("profile_url")
            .or_else(|| item.get("link"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        human.push_str(&format!("{}  {}\n", who, link));
    }
    if human.is_empty() {
        human.push_str("(no friends found)");
    }
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}

/// Fetch up to `limit` friends-feed stories, following `paging`
/// cursors (10 per call). Returns the raw items in fetch order.
fn fetch_friends_feed(limit: usize, dry_run: bool, verbose: bool) -> Result<Vec<Value>, CliError> {
    let mut fetched: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    while fetched.len() < limit {
        let mut argv: Vec<String> = vec![
            "feed".to_string(),
            "friends".to_string(),
            "--limit".to_string(),
            FEED_PAGE_SIZE.to_string(),
        ];
        if let Some(a) = &after {
            argv.push("--after".to_string());
            argv.push(a.clone());
        }
        let arg_refs: Vec<&str> = argv.iter().map(|s| s.as_str()).collect();
        let page = delegate::run(&arg_refs, dry_run, verbose)?;
        let items = delegate::items_of(&page);
        if items.is_empty() {
            break;
        }
        fetched.extend(items);
        after = delegate::after_cursor(&page);
        if after.is_none() {
            break;
        }
    }
    fetched.truncate(limit);
    Ok(fetched)
}

/// `friends updates` — print only stories not seen before.
/// Zero new stories: exit 0 and print nothing in human mode,
/// `{"new": [], "count": 0}` in --json mode.
pub fn run_updates(
    limit: usize,
    all: bool,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let fetched = fetch_friends_feed(limit, dry_run, verbose)?;
    let ids: Vec<String> = fetched
        .iter()
        .map(post_id_of)
        .filter(|id| !id.is_empty())
        .collect();
    let seen = state::load_seen();
    let new_ids = state::diff_new(&ids, &seen);
    let new_items: Vec<&Value> = fetched
        .iter()
        .filter(|v| new_ids.contains(&post_id_of(v)))
        .collect();

    if !dry_run {
        // Only persist after a successful fetch.
        state::save_seen(&new_ids, &seen)?;
    }

    // Zero new + human mode: print nothing at all (watcher contract).
    if !all && new_items.is_empty() {
        if json_mode {
            println!(
                "{}",
                serde_json::json!({"new": [], "count": 0})
            );
        }
        return Ok(());
    }
    // JSON contract (PLAN §7.1, cron-friendly): always an object
    // {"new": [...], "count": n}. With --all, "new" holds everything
    // fetched (the flag only changes which items are shown).
    let shown: Vec<&Value> = if all {
        fetched.iter().collect()
    } else {
        new_items
    };
    let count = shown.len();
    let value = serde_json::json!({"new": shown, "count": count});
    let human = format_post_list(&serde_json::Value::Array(
        shown.iter().map(|v| (*v).clone()).collect(),
    ));
    print_out(json_mode, &human, &value);
    Ok(())
}
