//! `analyze` commands (PLAN §14): engagement pipeline, feed
//! analysis, audience — grounded in HIS data, never generic advice.
//!
//! Honest limits, printed in the output, never hidden:
//! * Personal profiles have NO reach/impressions data — engagement
//!   is reactions + comments per post, never a rate-vs-reach.
//! * `analyze engagement --source page` needs a Page token, which
//!   does not exist yet — it refuses plainly instead of pretending.
//! * Commenter identity comes from `post comments read` on his own
//!   posts (verified 2026-12-21: author_name is present there).
//!   Messenger threads are the strongest signal (PLAN §12) but live
//!   outside this CLI — the parent agent merges them, not this binary.
//! * Feed topic classification is a keyword heuristic, labelled so.

use super::{post_id_of, print_out};
use crate::delegate;
use crate::error::CliError;
use crate::score::{self, EngagementStats, PostEngagement};
use serde_json::Value;

/// "30d" | "7d" | "24h" → Unix lower bound for the window.
pub fn window_to_unix(since: &str) -> Result<i64, CliError> {
    let now = chrono::Utc::now().timestamp();
    let (num, unit) = since
        .split_at_checked(since.len().saturating_sub(1))
        .unwrap_or(("", ""));
    let n: i64 = num.parse().map_err(|_| {
        CliError::Usage(format!("unknown --since {:?} (want 24h|7d|30d)", since))
    })?;
    match unit {
        "h" => Ok(now - n * 3600),
        "d" => Ok(now - n * 86_400),
        _ => Err(CliError::Usage(format!(
            "unknown --since {:?} (want 24h|7d|30d)",
            since
        ))),
    }
}

fn text_of(item: &Value) -> String {
    for key in ["post_caption", "message", "text", "caption", "content"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn author_of(item: &Value) -> String {
    for key in ["author_name", "owner_name", "username", "author"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

/// Per-post enrichment for the profile source: `post read` gives the
/// inline comment count + media type; `post reactions read` gives the
/// per-type totals.
fn enrich_profile_post(
    item: &Value,
    dry_run: bool,
    verbose: bool,
) -> Result<PostEngagement, CliError> {
    let id = post_id_of(item);
    let mut comments = 0u64;
    let mut media_type = String::new();
    if !id.is_empty() && !dry_run {
        if let Ok(v) = delegate::run(&["post", "read", "--post-id", &id], false, verbose) {
            if let Some(first) = delegate::items_of(&v).into_iter().next() {
                comments = first.get("comments").and_then(|c| c.as_u64()).unwrap_or(0);
                media_type = first
                    .get("media_type")
                    .and_then(|m| m.as_str())
                    .unwrap_or("")
                    .to_string();
            }
        }
    }
    let mut reactions = score::Reactions::default();
    if !id.is_empty() && !dry_run {
        if let Ok(v) = delegate::run(
            &["post", "reactions", "read", "--post-id", &id],
            false,
            verbose,
        ) {
            reactions = score::reactions_of(&v);
        }
    }
    Ok(PostEngagement {
        id,
        author: author_of(item),
        text: text_of(item),
        created_unix: score::created_unix(item),
        media_type,
        reactions,
        comments,
    })
}

/// Own timeline posts (paginated, 20/call) with per-post engagement.
pub fn collect_profile_engagement(
    limit: usize,
    dry_run: bool,
    verbose: bool,
) -> Result<Vec<PostEngagement>, CliError> {
    let mut fetched: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    while fetched.len() < limit {
        let mut argv: Vec<String> = vec![
            "timeline".to_string(),
            "fetch".to_string(),
            "--limit".to_string(),
            "20".to_string(),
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
    let mut out = Vec::new();
    for item in &fetched {
        out.push(enrich_profile_post(item, dry_run, verbose)?);
    }
    Ok(out)
}

/// Group posts with engagement (inline totals; reactions read per
/// post for the Haha/Love split, bounded by the post count).
fn collect_group_engagement(
    group_id: &str,
    since_unix: i64,
    dry_run: bool,
    verbose: bool,
) -> Result<Vec<PostEngagement>, CliError> {
    let min_ts = since_unix.to_string();
    let value = delegate::run(
        &[
            "groups",
            "posts",
            "--group-id",
            group_id,
            "--sort-by",
            "MOST_RECENT_ACTIVITY",
            "--min-timestamp",
            &min_ts,
            "--limit",
            "20",
        ],
        dry_run,
        verbose,
    )?;
    let mut out = Vec::new();
    for item in delegate::items_of(&value) {
        let id = post_id_of(&item);
        let mut reactions = score::Reactions {
            total: item
                .get("react_count")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            ..Default::default()
        };
        if !id.is_empty() && !dry_run {
            if let Ok(v) = delegate::run(
                &["post", "reactions", "read", "--post-id", &id],
                false,
                verbose,
            ) {
                let full = score::reactions_of(&v);
                if full.total > 0 {
                    reactions = full;
                }
            }
        }
        out.push(PostEngagement {
            id,
            author: author_of(&item),
            text: text_of(&item),
            created_unix: score::created_unix(&item),
            media_type: String::new(),
            reactions,
            comments: item
                .get("comment_count")
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
        });
    }
    Ok(out)
}

fn excerpt(text: &str) -> String {
    let t: String = text.chars().take(80).collect();
    t.replace('\n', " ")
}

fn format_stats(source: &str, posts: &[PostEngagement], stats: &EngagementStats) -> String {
    let mut out = String::new();
    let strength = score::evidence_strength(stats.n);
    out.push_str(&format!(
        "engagement: {} — {} posts (evidence: {})\n",
        source, stats.n, strength
    ));
    out.push_str(&format!(
        "reactions/post: {:.1} · comments/post: {:.1} · Haha ratio: {:.0}% · Love ratio: {:.0}%\n",
        stats.avg_reactions,
        stats.avg_comments,
        stats.haha_ratio * 100.0,
        stats.love_ratio * 100.0
    ));
    out.push_str("Note: no reach/impressions data exists for personal profiles — these are reactions + comments per post, not a rate-vs-reach.\n");
    let by_id = |id: &str| posts.iter().find(|p| p.id == id);
    out.push_str("top performers:\n");
    for (id, s) in &stats.top {
        let ex = by_id(id).map(|p| excerpt(&p.text)).unwrap_or_default();
        out.push_str(&format!("  {:.1}  {}  {}\n", s, id, ex));
    }
    out.push_str("bottom performers:\n");
    for (id, s) in &stats.bottom {
        let ex = by_id(id).map(|p| excerpt(&p.text)).unwrap_or_default();
        out.push_str(&format!("  {:.1}  {}  {}\n", s, id, ex));
    }
    out.push_str("by topic (avg score):\n");
    for (topic, n, avg) in &stats.by_topic {
        out.push_str(&format!("  {} ({} posts): {:.1}\n", topic, n, avg));
    }
    out.push_str("by language (avg score):\n");
    for (lang, n, avg) in &stats.by_lang {
        out.push_str(&format!("  {} ({} posts): {:.1}\n", lang, n, avg));
    }
    out.push_str(&format!(
        "questions ({} posts, avg {:.1}) vs statements ({} posts, avg {:.1})\n",
        stats.by_question.0, stats.by_question.1, stats.by_question.2, stats.by_question.3
    ));
    out.push_str("by length (avg score):\n");
    for (bucket, n, avg) in &stats.by_length {
        out.push_str(&format!("  {} ({} posts): {:.1}\n", bucket, n, avg));
    }
    if let Some((hour, avg)) = stats.best_hour {
        out.push_str(&format!(
            "best time to post: {:02}:00 Dhaka (avg score {:.1})\n",
            hour, avg
        ));
    }
    if let Some((day, avg)) = stats.best_weekday {
        const DAYS: [&str; 7] = [
            "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
        ];
        out.push_str(&format!(
            "best day to post: {} (avg score {:.1})\n",
            DAYS[day as usize % 7], avg
        ));
    }
    out.trim_end().to_string()
}

/// `analyze engagement --source profile|page|group [--since 30d] [--group-id ID] [--limit N]`.
pub fn run_engagement(
    source: &str,
    since: &str,
    group_id: Option<&str>,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if !matches!(source, "profile" | "page" | "group") {
        return Err(CliError::Usage(format!(
            "unknown --source {:?} (want profile|page|group)",
            source
        )));
    }
    if source == "page" {
        return Err(CliError::Usage(
            "analyze engagement --source page needs a Page token, which is not minted yet \
             (see SETUP.md). Profile and group work without one."
                .into(),
        ));
    }
    if source == "group" && group_id.is_none() {
        return Err(CliError::Usage(
            "analyze engagement --source group needs --group-id".into(),
        ));
    }
    if limit == 0 || limit > 20 {
        return Err(CliError::Usage("limit must be 1..=20".into()));
    }
    let since_unix = window_to_unix(since)?;
    let posts = if source == "group" {
        collect_group_engagement(group_id.unwrap(), since_unix, dry_run, verbose)?
    } else {
        let mut posts = collect_profile_engagement(limit, dry_run, verbose)?;
        posts.retain(|p| p.created_unix >= since_unix || p.created_unix == 0);
        posts
    };
    let stats = score::engagement_stats(&posts);
    let value = serde_json::json!({
        "source": source,
        "since": since,
        "n": stats.n,
        "evidence": score::evidence_strength(stats.n),
        "avg_reactions": stats.avg_reactions,
        "avg_comments": stats.avg_comments,
        "haha_ratio": stats.haha_ratio,
        "love_ratio": stats.love_ratio,
        "top": stats.top,
        "bottom": stats.bottom,
        "by_topic": stats.by_topic,
        "by_language": stats.by_lang,
        "by_question": {
            "questions": stats.by_question.0,
            "questions_avg": stats.by_question.1,
            "statements": stats.by_question.2,
            "statements_avg": stats.by_question.3,
        },
        "by_length": stats.by_length,
        "best_hour": stats.best_hour,
        "best_weekday": stats.best_weekday,
    });
    print_out(json_mode, &format_stats(source, &posts, &stats), &value);
    Ok(())
}

/// `analyze feed [--since 24h|7d] [--limit N]`.
/// Newsfeed items carry only author, created_at, caption, url, rank —
/// no engagement counts inline — so the analysis classifies by text +
/// author and fetches nothing per post.
pub fn run_feed(
    since: &str,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if !matches!(since, "24h" | "7d") {
        return Err(CliError::Usage(format!(
            "unknown --since {:?} (want 24h|7d)",
            since
        )));
    }
    if limit == 0 || limit > 50 {
        return Err(CliError::Usage("limit must be 1..=50".into()));
    }
    let since_unix = window_to_unix(since)?;
    let mut fetched: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    while fetched.len() < limit {
        let mut argv: Vec<String> = vec![
            "feed".to_string(),
            "newsfeed".to_string(),
            "--limit".to_string(),
            "10".to_string(),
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
    fetched.retain(|i| score::created_unix(i) >= since_unix || score::created_unix(i) == 0);
    // Author type: verify each unique author against the friends list
    // (bounded: at most 10 name lookups). A match = friend; anything
    // else = not a friend (may be a Page or a non-friend — the feed
    // mixes both in, verified 2026-12-21).
    let mut authors: Vec<String> = Vec::new();
    for item in &fetched {
        let a = author_of(item);
        if !a.is_empty() && !authors.contains(&a) {
            authors.push(a);
        }
    }
    let mut friend_authors: Vec<String> = Vec::new();
    for a in authors.iter().take(10) {
        if dry_run {
            continue;
        }
        if let Ok(v) = delegate::run(&["me", "friends", "--name", a], false, verbose) {
            if !delegate::items_of(&v).is_empty() {
                friend_authors.push(a.clone());
            }
        }
    }
    let mut topics: Vec<(String, usize)> = Vec::new();
    let mut lengths: Vec<(String, usize)> = Vec::new();
    let mut friend_posts = 0usize;
    let mut total_len = 0usize;
    for item in &fetched {
        let text = text_of(item);
        let topic = score::topic_of(&text).to_string();
        match topics.iter_mut().find(|(t, _)| *t == topic) {
            Some((_, n)) => *n += 1,
            None => topics.push((topic, 1)),
        }
        let bucket = score::classify_text(&text).len_bucket.to_string();
        match lengths.iter_mut().find(|(t, _)| *t == bucket) {
            Some((_, n)) => *n += 1,
            None => lengths.push((bucket, 1)),
        }
        total_len += text.chars().count();
        if friend_authors.contains(&author_of(item)) {
            friend_posts += 1;
        }
    }
    topics.sort_by_key(|a| std::cmp::Reverse(a.1));
    let n = fetched.len();
    let avg_len = total_len.checked_div(n).unwrap_or(0);
    let mut out = String::new();
    out.push_str(&format!(
        "feed: {} stories since {} (evidence: {})\n",
        n,
        since,
        score::evidence_strength(n)
    ));
    out.push_str("by topic (keyword heuristic, first match wins):\n");
    for (topic, count) in &topics {
        out.push_str(&format!("  {}: {}\n", topic, count));
    }
    out.push_str("by caption length:\n");
    for (bucket, count) in &lengths {
        out.push_str(&format!("  {}: {}\n", bucket, count));
    }
    out.push_str(&format!("avg caption length: {} chars\n", avg_len));
    out.push_str(&format!(
        "authors: {} of {} stories are from verified friends; the rest are Pages or non-friends (the ranked feed mixes both in).\n",
        friend_posts, n
    ));
    let value = serde_json::json!({
        "since": since,
        "n": n,
        "evidence": score::evidence_strength(n),
        "topics": topics,
        "lengths": lengths,
        "friend_posts": friend_posts,
        "avg_caption_length": avg_len,
    });
    print_out(json_mode, out.trim_end(), &value);
    Ok(())
}

/// Count commenters on the given posts (first comment page per
/// post, max 20). Shared by `analyze audience` and `suggest content`.
pub fn collect_commenters(
    posts: &[PostEngagement],
    dry_run: bool,
    verbose: bool,
) -> (Vec<(String, u64)>, u64) {
    let mut counts: Vec<(String, u64)> = Vec::new();
    let mut total_comments = 0u64;
    for post in posts {
        if post.id.is_empty() || dry_run {
            continue;
        }
        if let Ok(v) = delegate::run(
            &[
                "post",
                "comments",
                "read",
                "--post-id",
                &post.id,
                "--limit",
                "20",
            ],
            false,
            verbose,
        ) {
            for c in delegate::items_of(&v) {
                total_comments += 1;
                let who = c
                    .get("author_name")
                    .and_then(|a| a.as_str())
                    .unwrap_or("")
                    .to_string();
                if who.is_empty() {
                    continue;
                }
                match counts.iter_mut().find(|(n, _)| *n == who) {
                    Some((_, n)) => *n += 1,
                    None => counts.push((who, 1)),
                }
            }
        }
    }
    counts.sort_by_key(|a| std::cmp::Reverse(a.1));
    (counts, total_comments)
}

/// `analyze audience [--limit N]`.
/// Top commenters on HIS posts (first comment page per post, max 20),
/// segments, and the honest gaps (Messenger, full-friends coverage).
pub fn run_audience(
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if limit == 0 || limit > 20 {
        return Err(CliError::Usage("limit must be 1..=20".into()));
    }
    let posts = collect_profile_engagement(limit, dry_run, verbose)?;
    let (counts, total_comments) = collect_commenters(&posts, dry_run, verbose);
    let n = posts.len();
    let mut out = String::new();
    out.push_str(&format!(
        "audience: {} posts analysed (evidence: {})\n",
        n,
        score::evidence_strength(n)
    ));
    out.push_str(&format!(
        "comments seen: {} (first page per post, max 20) · commenters: {}\n",
        total_comments,
        counts.len()
    ));
    out.push_str("top commenters (close circle — who actually talks back):\n");
    for (who, c) in counts.iter().take(10) {
        out.push_str(&format!("  {}: {}\n", who, c));
    }
    if counts.len() > 3 {
        out.push_str(&format!(
            "segments: top 3 commenters are the close circle; the other {} commenters are the broad circle.\n",
            counts.len() - 3
        ));
    }
    out.push_str(
        "Gaps, stated plainly: Messenger threads are the strongest signal (PLAN §12) but live \
         outside this CLI — the parent agent merges them. Who among the 4,125 friends never \
         engages needs the full friends list; this run only sees commenters on his own posts.\n",
    );
    let value = serde_json::json!({
        "n_posts": n,
        "evidence": score::evidence_strength(n),
        "total_comments": total_comments,
        "commenters": counts,
    });
    print_out(json_mode, out.trim_end(), &value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_to_unix_parses_h_and_d_and_rejects_junk() {
        let now = chrono::Utc::now().timestamp();
        let d = window_to_unix("24h").unwrap();
        assert!((now - d - 86_400).abs() < 5);
        let d = window_to_unix("7d").unwrap();
        assert!((now - d - 7 * 86_400).abs() < 5);
        let today = window_to_unix("24h").unwrap();
        let _ = today;
        assert!(window_to_unix("1y").is_err());
        assert!(window_to_unix("soon").is_err());
        assert!(window_to_unix("").is_err());
    }

    #[test]
    fn since_today_is_midnight_dhaka() {
        use chrono::{Datelike, TimeZone};
        let dhaka = chrono::FixedOffset::east_opt(6 * 3600).unwrap();
        let now_dhaka = chrono::Utc::now().with_timezone(&dhaka);
        let expect = dhaka
            .with_ymd_and_hms(now_dhaka.year(), now_dhaka.month(), now_dhaka.day(), 0, 0, 0)
            .single()
            .unwrap()
            .timestamp();
        let got = crate::commands::discover::since_to_unix("today").unwrap();
        assert_eq!(got, expect);
        assert!(crate::commands::discover::since_to_unix("1y").is_err());
    }
}
