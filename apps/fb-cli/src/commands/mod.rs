//! Shared helpers for the command modules.

pub mod analyze;
pub mod auth_cmd;
pub mod discover;
pub mod friends;
pub mod groups;
pub mod open;
pub mod page;
pub mod post;
pub mod profile;
pub mod reach;
pub mod read;
pub mod research;
pub mod suggest;

use crate::delegate;
use serde_json::Value;

/// Print a result: pretty JSON in `--json` mode, human text otherwise.
pub fn print_out(json_mode: bool, human: &str, value: &Value) {
    if json_mode {
        println!(
            "{}",
            serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
        );
    } else {
        println!("{}", human);
    }
}

/// Post id from a delegated result item ("id" or "post_id").
pub fn post_id_of(item: &Value) -> String {
    item.get("id")
        .or_else(|| item.get("post_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Author display name from a delegated result item. The proxy's field
/// names are not all verified (Step 4 read matrix), so try the common
/// shapes: a plain string, or an object with a "name".
fn author_of(item: &Value) -> String {
    for key in ["author_name", "author", "from", "owner_name", "owner"] {
        if let Some(v) = item.get(key) {
            if let Some(s) = v.as_str() {
                return s.to_string();
            }
            if let Some(s) = v.get("name").and_then(|n| n.as_str()) {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn text_of(item: &Value) -> String {
    // Live field names (verified 2026-12-21): feed/post items use
    // `post_caption`; group posts use `content`.
    for key in ["message", "text", "story", "caption", "post_caption", "content"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn time_of(item: &Value) -> String {
    if let Some(s) = item
        .get("post_created_at")
        .and_then(|v| v.get("user_local"))
        .and_then(|v| v.as_str())
    {
        return s.to_string();
    }
    for key in ["created_time", "created", "time"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            return s.to_string();
        }
    }
    // Unix timestamps (group posts `creation_time`, comments
    // `created_time`) — render as Dhaka local time.
    for key in ["creation_time", "created_time"] {
        if let Some(n) = item.get(key).and_then(|v| v.as_i64()) {
            if let Some(dhaka) = chrono::FixedOffset::east_opt(6 * 3600) {
                use chrono::TimeZone;
                if let Some(dt) = dhaka.timestamp_opt(n, 0).single() {
                    return dt.format("%Y-%m-%d %H:%M").to_string();
                }
            }
        }
    }
    String::new()
}

fn link_of(item: &Value) -> String {
    for key in ["permalink_url", "link", "url"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

/// One human line per post/comment item: `id  author  time  excerpt`,
/// with the link on the next line when present. Tolerant of missing
/// fields — `--json` always carries the full object.
pub fn format_post_list(value: &Value) -> String {
    let items = delegate::items_of(value);
    if items.is_empty() {
        return "(nothing found)".to_string();
    }
    let mut out = String::new();
    for item in &items {
        let id = post_id_of(item);
        let author = author_of(item);
        let when = time_of(item);
        let text: String = text_of(item).chars().take(140).collect();
        let link = link_of(item);
        let head = [id.as_str(), author.as_str(), when.as_str()]
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join("  ");
        out.push_str(&format!("{}\n", head));
        if !text.is_empty() {
            out.push_str(&format!("  {}\n", text));
        }
        if !link.is_empty() {
            out.push_str(&format!("  {}\n", link));
        }
    }
    out.trim_end().to_string()
}
