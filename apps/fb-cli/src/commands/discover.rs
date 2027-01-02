//! `discover` commands (PLAN §13): ad-hoc discovery from real data.
//!
//! Pipeline — SOURCES (area → groups, keyword match on group names)
//! → FETCH (time-windowed `groups posts`, server-sorted) → SCORE
//! → RANK → PRESENT. A shared SQLite index caches results
//! (cache-first, TTL 1 h) and backs `discover watch` diffs.
//!
//! Honest limits, printed in the output, never hidden:
//! * No direct public-post search exists — area is a keyword match
//!   on group names; there is no geo-radius.
//! * "Funny" is a Haha-count proxy score (Haha + Haha ratio +
//!   comments, recency-decayed), never a claim a post IS funny, and
//!   there is no true humor classifier.
//! * Group posts carry no author name in the proxy's shape — author
//!   is shown only when the item carries one.

use super::{format_post_list, post_id_of, print_out};
use crate::delegate;
use crate::error::CliError;
use crate::index::{Index, PostRow, CACHE_TTL_SECS};
use crate::score;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const DEFAULT_MAX_GROUPS: usize = 5;
const MAX_ENRICH: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoverQuery {
    pub area: String,
    #[serde(default)]
    pub query: String,
    #[serde(default = "default_since")]
    pub since: String,
    #[serde(default = "default_sort")]
    pub sort: String,
    #[serde(default = "default_limit")]
    pub limit: usize,
    #[serde(default = "default_max_groups")]
    pub max_groups: usize,
    #[serde(default)]
    pub min_score: f64,
}

fn default_since() -> String {
    "24h".to_string()
}
fn default_sort() -> String {
    "reacts".to_string()
}
fn default_limit() -> usize {
    5
}
fn default_max_groups() -> usize {
    DEFAULT_MAX_GROUPS
}

impl DiscoverQuery {
    pub fn validate(&self) -> Result<(), CliError> {
        if self.area.trim().is_empty() {
            return Err(CliError::Usage("discover posts needs a non-empty --area".into()));
        }
        if !matches!(self.since.as_str(), "today" | "24h" | "7d") {
            return Err(CliError::Usage(format!(
                "unknown --since {:?} (want today|24h|7d)",
                self.since
            )));
        }
        if !matches!(self.sort.as_str(), "reacts" | "recent" | "funny") {
            return Err(CliError::Usage(format!(
                "unknown --sort {:?} (want reacts|recent|funny)",
                self.sort
            )));
        }
        if self.limit == 0 || self.limit > 20 {
            return Err(CliError::Usage("limit must be 1..=20".into()));
        }
        Ok(())
    }

    /// Score used for ranking/reporting under the chosen sort.
    pub fn score_of(&self, row: &PostRow) -> f64 {
        match self.sort.as_str() {
            "funny" => row.funny_score,
            "recent" => row.created_at as f64,
            _ => row.score,
        }
    }
}

/// Start of the `--since` window as a Unix timestamp. "today" is
/// midnight Asia/Dhaka (fixed +06:00 — Dhaka has no DST).
pub fn since_to_unix(since: &str) -> Result<i64, CliError> {
    let now = chrono::Utc::now().timestamp();
    match since {
        "today" => {
            let dhaka = chrono::FixedOffset::east_opt(6 * 3600)
                .ok_or_else(|| CliError::Config("cannot build Dhaka offset".into()))?;
            use chrono::{Datelike, TimeZone};
            let today = chrono::Utc::now().with_timezone(&dhaka);
            let start = dhaka
                .with_ymd_and_hms(today.year(), today.month(), today.day(), 0, 0, 0)
                .single()
                .ok_or_else(|| CliError::Config("cannot build start of day".into()))?;
            Ok(start.timestamp())
        }
        "24h" => Ok(now - 86_400),
        "7d" => Ok(now - 7 * 86_400),
        _ => Err(CliError::Usage(format!(
            "unknown --since {:?} (want today|24h|7d)",
            since
        ))),
    }
}

fn server_sort(sort: &str) -> &'static str {
    match sort {
        "recent" => "MOST_RECENT_ACTIVITY",
        _ => "MOST_REACTS",
    }
}

fn resolve_groups(
    area: &str,
    max_groups: usize,
    dry_run: bool,
    verbose: bool,
) -> Result<Vec<(String, String)>, CliError> {
    let limit_s = max_groups.to_string();
    let value = delegate::run(
        &[
            "groups",
            "search",
            "--keywords",
            area,
            "--sort-by",
            "RECENT_ACTIVITY",
            "--limit",
            &limit_s,
        ],
        dry_run,
        verbose,
    )?;
    let mut out = Vec::new();
    for item in delegate::items_of(&value) {
        let id = item
            .get("id")
            .or_else(|| item.get("group_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !id.is_empty() {
            out.push((id, name));
        }
    }
    Ok(out)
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

/// Build one index row from a group-post item. Inline `react_count` /
/// `comment_count` (live shape) are used for totals; for the funny
/// sort the Haha split is fetched per post (bounded by MAX_ENRICH).
fn enrich_post(
    item: &Value,
    group_id: &str,
    area: &str,
    query: &str,
    want_haha: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<PostRow, CliError> {
    let id = post_id_of(item);
    let created_at = score::created_unix(item);
    let comments = item
        .get("comment_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let mut reactions = score::Reactions {
        total: item
            .get("react_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        ..Default::default()
    };
    if want_haha && !id.is_empty() && !dry_run {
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
    let age = score::age_hours(created_at);
    Ok(PostRow {
        id,
        group_id: group_id.to_string(),
        area: area.to_string(),
        query: query.to_string(),
        author: author_of(item),
        created_at,
        reactions_json: serde_json::to_string(&serde_json::json!({
            "total": reactions.total,
            "like": reactions.like,
            "love": reactions.love,
            "haha": reactions.haha,
            "wow": reactions.wow,
            "sorry": reactions.sorry,
            "anger": reactions.anger,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        comments_count: comments as i64,
        score: score::reacts_score(&reactions, comments),
        funny_score: score::funny_score(&reactions, comments, age),
        fetched_at: chrono::Utc::now().timestamp(),
    })
}

/// Re-score a cached row at read time (funny score decays with age).
/// The stored reactions JSON is the flat object written by
/// `enrich_post`, so it is parsed with `parse_flat_reactions`.
fn rescore(row: &PostRow) -> PostRow {
    let reactions = parse_flat_reactions(&row.reactions_json);
    let age = score::age_hours(row.created_at);
    let mut row = row.clone();
    row.score = score::reacts_score(&reactions, row.comments_count as u64);
    row.funny_score = score::funny_score(&reactions, row.comments_count as u64, age);
    row
}

fn parse_flat_reactions(json: &str) -> score::Reactions {
    let v: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    let mut r = score::Reactions::default();
    for key in ["total", "like", "love", "haha", "wow", "sorry", "anger"] {
        if let Some(n) = v.get(key).and_then(|x| x.as_u64()) {
            match key {
                "total" => r.total = n,
                "like" => r.like = n,
                "love" => r.love = n,
                "haha" => r.haha = n,
                "wow" => r.wow = n,
                "sorry" => r.sorry = n,
                "anger" => r.anger = n,
                _ => {}
            }
        }
    }
    r
}

fn rank_rows(q: &DiscoverQuery, mut rows: Vec<PostRow>) -> Vec<PostRow> {
    // Dedupe by post id (keep the freshest copy), re-score, sort, cut.
    rows.sort_by_key(|a| std::cmp::Reverse(a.fetched_at));
    let mut seen: Vec<String> = Vec::new();
    rows.retain(|r| {
        if r.id.is_empty() || seen.contains(&r.id) {
            false
        } else {
            seen.push(r.id.clone());
            true
        }
    });
    let mut rows: Vec<PostRow> = rows.into_iter().map(|r| rescore(&r)).collect();
    rows.sort_by(|a, b| {
        q.score_of(b)
            .partial_cmp(&q.score_of(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    rows.truncate(q.limit);
    rows
}

/// Run one discover query. Returns (rows, from_cache).
/// Cache-first (TTL 1 h) unless `refresh` is set.
pub fn run_posts_query(
    q: &DiscoverQuery,
    refresh: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(Vec<PostRow>, bool), CliError> {
    q.validate()?;
    let index = Index::open()?;
    if !refresh && !dry_run {
        let cached = index.fresh_posts(&q.area, &q.query, CACHE_TTL_SECS);
        if cached.len() >= q.limit {
            return Ok((rank_rows(q, cached), true));
        }
    }
    let min_ts = since_to_unix(&q.since)?;
    let min_ts_s = min_ts.to_string();
    let groups = resolve_groups(&q.area, q.max_groups, dry_run, verbose)?;
    let want_haha = q.sort == "funny";
    let mut rows: Vec<PostRow> = Vec::new();
    for (gid, _name) in &groups {
        let mut argv: Vec<&str> = vec![
            "groups",
            "posts",
            "--group-id",
            gid,
            "--sort-by",
            server_sort(&q.sort),
            "--min-timestamp",
            &min_ts_s,
            "--limit",
            "20",
        ];
        if !q.query.trim().is_empty() {
            argv.push("--query");
            argv.push(&q.query);
        }
        let value = delegate::run(&argv, dry_run, verbose)?;
        let mut candidates = delegate::items_of(&value);
        candidates.truncate(MAX_ENRICH);
        for item in &candidates {
            match enrich_post(item, gid, &q.area, &q.query, want_haha, dry_run, verbose) {
                Ok(row) if !row.id.is_empty() => rows.push(row),
                _ => {}
            }
        }
        if rows.len() >= MAX_ENRICH {
            break;
        }
    }
    if !dry_run {
        for row in &rows {
            let _ = index.upsert_post(row);
        }
    }
    Ok((rank_rows(q, rows), false))
}

fn row_to_json(row: &PostRow) -> Value {
    let reactions: Value =
        serde_json::from_str(&row.reactions_json).unwrap_or(Value::Null);
    serde_json::json!({
        "id": row.id,
        "group_id": row.group_id,
        "area": row.area,
        "author": row.author,
        "created_at": row.created_at,
        "reactions": reactions,
        "comments_count": row.comments_count,
        "score": row.score,
        "funny_score": row.funny_score,
    })
}

fn format_rows(q: &DiscoverQuery, rows: &[PostRow], from_cache: bool) -> String {
    let mut out = String::new();
    match q.sort.as_str() {
        "funny" => out.push_str(
            "Funny = Haha-count proxy score (Haha + Haha share + comments, \
             recency-decayed). It is NOT a judgment that a post is funny.\n",
        ),
        "reacts" => out.push_str("Sorted by reactions (comments as tiebreak).\n"),
        _ => out.push_str("Sorted by most recent activity.\n"),
    }
    if from_cache {
        out.push_str("From the local cache (fresh within 1 h) — re-run with --refresh for live data.\n");
    }
    if rows.is_empty() {
        out.push_str("(nothing found)");
        return out;
    }
    for (i, row) in rows.iter().enumerate() {
        let reactions: Value =
            serde_json::from_str(&row.reactions_json).unwrap_or(Value::Null);
        let total = reactions.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
        let haha = reactions.get("haha").and_then(|v| v.as_u64()).unwrap_or(0);
        let when = if row.created_at > 0 {
            let dhaka = chrono::FixedOffset::east_opt(6 * 3600).unwrap();
            use chrono::TimeZone;
            dhaka
                .timestamp_opt(row.created_at, 0)
                .single()
                .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let score = q.score_of(row);
        let author = if row.author.is_empty() {
            "(unknown author)".to_string()
        } else {
            row.author.clone()
        };
        out.push_str(&format!(
            "#{}. {} — score {:.1} · {} reactions ({} Haha) · {} comments · {}\n   https://www.facebook.com/groups/{}/permalink/{}/\n",
            i + 1,
            author,
            score,
            total,
            haha,
            row.comments_count,
            when,
            row.group_id,
            row.id
        ));
    }
    out.trim_end().to_string()
}

/// `discover posts --area <place> [--query ...] [--since ...] [--sort ...] [--limit N] [--max-groups N] [--refresh]`.
pub fn run_posts(
    q: &DiscoverQuery,
    refresh: bool,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let (rows, from_cache) = run_posts_query(q, refresh, dry_run, verbose)?;
    let value = serde_json::json!({
        "area": q.area,
        "query": q.query,
        "since": q.since,
        "sort": q.sort,
        "source": if from_cache { "cache" } else { "live" },
        "items": rows.iter().map(row_to_json).collect::<Vec<_>>(),
    });
    print_out(json_mode, &format_rows(q, &rows, from_cache), &value);
    Ok(())
}

/// Resolve a post id or URL to a post id. URLs go through
/// `post read --url` first (the proxy resolves them).
pub(crate) fn resolve_post_id(post: &str, dry_run: bool, verbose: bool) -> Result<String, CliError> {
    let trimmed = post.trim();
    if !trimmed.starts_with("http") {
        return Ok(trimmed.to_string());
    }
    let value = delegate::run(&["post", "read", "--url", trimmed], dry_run, verbose)?;
    let items = delegate::items_of(&value);
    items
        .first()
        .map(post_id_of)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| CliError::Api(format!("could not resolve post URL {:?}", trimmed)))
}

/// `discover comments --post <id|url> [--sort reacts|recent] [--limit N]`.
/// Comments carry no reaction counts (verified 2026-12-21), so the
/// "reacts" sort ranks by reply count and says so.
pub fn run_comments(
    post: &str,
    sort: &str,
    limit: usize,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if !matches!(sort, "reacts" | "recent") {
        return Err(CliError::Usage(format!(
            "unknown --sort {:?} (want reacts|recent)",
            sort
        )));
    }
    if limit == 0 || limit > 100 {
        return Err(CliError::Usage("limit must be 1..=100".into()));
    }
    let post_id = resolve_post_id(post, dry_run, verbose)?;
    let mut fetched: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    while fetched.len() < limit {
        let mut argv: Vec<String> = vec![
            "post".to_string(),
            "comments".to_string(),
            "read".to_string(),
            "--post-id".to_string(),
            post_id.clone(),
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
    let mut items = fetched;
    if sort == "reacts" {
        items.sort_by_key(|c| {
            std::cmp::Reverse(c.get("reply_count").and_then(|v| v.as_u64()).unwrap_or(0))
        });
    } else {
        items.sort_by_key(|c| std::cmp::Reverse(score::created_unix(c)));
    }
    let value = serde_json::json!({
        "post_id": post_id,
        "sort": sort,
        "sort_note": if sort == "reacts" {
            "comments carry no reaction counts — ranked by reply count"
        } else {
            "newest first by creation time"
        },
        "items": items,
    });
    let mut human = String::new();
    if sort == "reacts" {
        human.push_str(
            "Sorted by reply count — comments carry no reaction counts, \
             so there is no most-reacted-comment ranking.\n",
        );
    }
    if items.is_empty() {
        human.push_str("(no comments found)");
    } else {
        human.push_str(&format_post_list(&Value::Array(items.clone())));
    }
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}

fn valid_watch_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && !name.contains("..")
}

/// `discover watch --save <name> ...` — store the query for re-runs.
pub fn run_watch_save(q: &DiscoverQuery, name: &str) -> Result<(), CliError> {
    q.validate()?;
    if !valid_watch_name(name) {
        return Err(CliError::Usage(format!(
            "bad watch name {:?} (letters, digits, - and _ only)",
            name
        )));
    }
    let index = Index::open()?;
    let body = serde_json::to_string(q).unwrap_or_default();
    index.save_watch(name, &body)?;
    println!("watch saved: {} — re-run with: fb-cli discover watch --run {}", name, name);
    Ok(())
}

/// `discover watch --run <name>` — re-run the saved query, report
/// only NEW items above the score threshold. Zero new: quiet.
pub fn run_watch_run(
    name: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let index = Index::open()?;
    let body = index
        .get_watch(name)
        .ok_or_else(|| CliError::Usage(format!("no such watch {:?} (see `discover watch --list`)", name)))?;
    let q: DiscoverQuery = serde_json::from_str(&body).map_err(|e| {
        CliError::Config(format!("watch {:?} is unreadable: {}", name, e))
    })?;
    let (rows, _from_cache) = run_posts_query(&q, true, dry_run, verbose)?;
    let seen = index.watch_seen_ids(name);
    let new_rows: Vec<&PostRow> = rows
        .iter()
        .filter(|r| !seen.contains(&r.id) && q.score_of(r) >= q.min_score)
        .collect();
    if !dry_run {
        let ids: Vec<String> = new_rows.iter().map(|r| r.id.clone()).collect();
        index.mark_watch_seen(name, &ids)?;
    }
    if new_rows.is_empty() {
        if json_mode {
            println!("{}", serde_json::json!({"new": [], "count": 0}));
        }
        return Ok(());
    }
    let rows: Vec<PostRow> = new_rows.into_iter().cloned().collect();
    let value = serde_json::json!({
        "watch": name,
        "new": rows.iter().map(row_to_json).collect::<Vec<_>>(),
        "count": rows.len(),
    });
    print_out(json_mode, &format_rows(&q, &rows, false), &value);
    Ok(())
}

/// `discover watch --list`.
pub fn run_watch_list(json_mode: bool) -> Result<(), CliError> {
    let index = Index::open()?;
    let watches = index.list_watches();
    if watches.is_empty() {
        print_out(json_mode, "(no saved watches)", &serde_json::json!([]));
        return Ok(());
    }
    let mut human = String::new();
    for (name, body) in &watches {
        let q: DiscoverQuery = serde_json::from_str(body).unwrap_or(DiscoverQuery {
            area: "?".into(),
            query: String::new(),
            since: "24h".into(),
            sort: "reacts".into(),
            limit: 5,
            max_groups: DEFAULT_MAX_GROUPS,
            min_score: 0.0,
        });
        human.push_str(&format!(
            "{}  area={} query={} since={} sort={} limit={} min_score={}\n",
            name, q.area, q.query, q.since, q.sort, q.limit, q.min_score
        ));
    }
    let value: Vec<Value> = watches
        .iter()
        .map(|(name, body)| serde_json::json!({"name": name, "query": body}))
        .collect();
    print_out(json_mode, human.trim_end(), &Value::Array(value));
    Ok(())
}
