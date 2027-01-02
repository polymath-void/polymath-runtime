//! DELEGATED lane: run the existing `facebook-cli` and parse its JSON.
//!
//! The child authenticates with its own connected session (its token
//! lives server-side in the stefi proxy). `fb-cli` never passes it a
//! token, a password, or any secret — only arguments — and never sees
//! that credential. If the child reports the account is not connected,
//! that surfaces as an auth error, not a silent empty result.
//!
//! Test seam: `FB_CLI_BIN` (env) overrides the binary path, so tests
//! can point it at a stub script that echoes canned JSON.

use crate::error::CliError;
use serde_json::Value;

pub fn binary() -> String {
    std::env::var("FB_CLI_BIN").unwrap_or_else(|_| "/opt/hatch/bin/facebook-cli".to_string())
}

/// Run `facebook-cli <args...>` and return its stdout parsed as JSON.
///
/// * `dry_run` — print the exact argv to stderr and run nothing.
/// * `verbose` — print the argv to stderr before running.
/// * Empty stdout on success → `Value::Null`.
/// * Non-zero exit → `CliError::Api`, unless the output looks like an
///   auth/consent problem, which maps to `CliError::Auth` (exit 2).
/// * Non-JSON stdout on success → `CliError::Api`.
pub fn run(args: &[&str], dry_run: bool, verbose: bool) -> Result<Value, CliError> {
    let bin = binary();
    if verbose || dry_run {
        eprintln!(
            "{} {} {}",
            if dry_run { "DRY-RUN" } else { "RUN" },
            bin,
            args.join(" ")
        );
    }
    if dry_run {
        return Ok(Value::Null);
    }
    let out = std::process::Command::new(&bin)
        .args(args)
        .output()
        .map_err(|e| CliError::Transport(format!("cannot run {}: {}", bin, e)))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        let text = if stderr.is_empty() {
            stdout.clone()
        } else {
            stderr.clone()
        };
        return Err(map_child_error(&text));
    }
    if stdout.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&stdout).map_err(|_| {
        CliError::Api(format!(
            "facebook-cli returned non-JSON output: {}",
            stdout.chars().take(300).collect::<String>()
        ))
    })
}

fn snippet(text: &str) -> String {
    text.chars().take(300).collect()
}

fn map_child_error(text: &str) -> CliError {
    let lower = text.to_lowercase();
    for needle in [
        "not connected",
        "isn't connected",
        "token",
        "expired",
        "consent",
        "professional_consent_required",
        "invalid_viewer_context",
    ] {
        if lower.contains(needle) {
            return CliError::Auth(format!("facebook-cli: {}", snippet(text)));
        }
    }
    CliError::Api(format!("facebook-cli failed: {}", snippet(text)))
}

/// Pull the item list out of a `facebook-cli` result: usually
/// `{"data": [...], "paging": {...}}`; tolerate a bare array, a
/// `{"messages": [...]}` shape, the feed shape `{"posts": [...]}`,
/// and the search shapes `{"groups": [...]}` / `{"events": [...]}`.
/// Verified 2026-12-21 against the live `feed friends` output, which
/// returns `posts` + top-level `next_cursor` — the earlier version only
/// knew `data`/`messages` and silently returned zero stories. The
/// `groups`/`events` shapes were verified the same day against live
/// `groups search` / `events search` output.
pub fn items_of(value: &Value) -> Vec<Value> {
    if let Some(arr) = value.get("data").and_then(|d| d.as_array()) {
        return arr.clone();
    }
    if let Some(arr) = value.get("posts").and_then(|d| d.as_array()) {
        return arr.clone();
    }
    if let Some(arr) = value.get("groups").and_then(|d| d.as_array()) {
        return arr.clone();
    }
    if let Some(arr) = value.get("events").and_then(|d| d.as_array()) {
        return arr.clone();
    }
    if let Some(arr) = value.get("messages").and_then(|d| d.as_array()) {
        return arr.clone();
    }
    if let Some(arr) = value.as_array() {
        return arr.clone();
    }
    // Bare object (e.g. a single `post read`, `profile info`) counts
    // as one item — the human formatter would otherwise print
    // "(nothing found)" for a perfectly good single result.
    if value.is_object() {
        return vec![value.clone()];
    }
    Vec::new()
}

/// Pagination cursor, if the result carries one: `paging.cursors.after`
/// or the feed's top-level `next_cursor` (live `feed friends` uses the
/// latter; verified 2026-12-21).
pub fn after_cursor(value: &Value) -> Option<String> {
    if let Some(s) = value
        .get("next_cursor")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    {
        return Some(s);
    }
    value
        .get("paging")
        .and_then(|p| p.get("cursors"))
        .and_then(|c| c.get("after"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_of_handles_data_messages_and_bare_arrays() {
        let v: Value = serde_json::json!({"data": [{"id": "1"}], "paging": {}});
        assert_eq!(items_of(&v).len(), 1);
        let v: Value = serde_json::json!({"messages": [{"id": "2"}]});
        assert_eq!(items_of(&v).len(), 1);
        let v: Value = serde_json::json!([{"id": "3"}]);
        assert_eq!(items_of(&v).len(), 1);
        let v: Value = serde_json::json!({"name": "x"});
        assert_eq!(items_of(&v).len(), 1);
    }

    #[test]
    fn items_of_handles_live_feed_posts_shape() {
        // Live `facebook-cli feed friends` shape (2026-12-21):
        // {"posts": [...], "count": n, "next_cursor": "..."}.
        let v: Value = serde_json::json!({"posts": [{"post_id": "1"}], "count": 1, "next_cursor": "abc"});
        assert_eq!(items_of(&v).len(), 1);
        assert_eq!(after_cursor(&v).as_deref(), Some("abc"));
    }

    #[test]
    fn items_of_handles_live_groups_and_events_shapes() {
        // Live `groups search` returns {"groups": [...]};
        // `events search` returns {"events": [...]} (2026-12-21).
        let v: Value = serde_json::json!({"groups": [{"name": "G1", "id": "10"}]});
        assert_eq!(items_of(&v).len(), 1);
        let v: Value = serde_json::json!({"events": [{"name": "E1"}]});
        assert_eq!(items_of(&v).len(), 1);
    }

    #[test]
    fn after_cursor_reads_paging() {
        let v: Value =
            serde_json::json!({"paging": {"cursors": {"after": "abc123"}}});
        assert_eq!(after_cursor(&v).as_deref(), Some("abc123"));
        let v: Value = serde_json::json!({});
        assert_eq!(after_cursor(&v), None);
    }

    #[test]
    fn child_error_maps_auth_words_to_exit_2() {
        let e = map_child_error("Facebook isn't connected");
        assert_eq!(e.exit_code(), 2);
        let e = map_child_error("Professional consent is required");
        assert_eq!(e.exit_code(), 2);
        let e = map_child_error("something else broke");
        assert_eq!(e.exit_code(), 5);
    }
}
