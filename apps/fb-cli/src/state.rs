//! Seen-state for `friends updates` (PLAN §7.1).
//!
//! JSON file `~/.config/fb-cli/friends-seen.json`:
//! `{"seen_ids": [...], "updated_at": "<RFC3339>"}` — capped at the
//! newest 500 ids. A failed run updates NOTHING, so the next run
//! retries the same stories instead of silently dropping them.

use crate::auth::project_dirs;
use crate::error::CliError;
use std::path::PathBuf;

pub const MAX_SEEN: usize = 500;

pub fn seen_path() -> Result<PathBuf, CliError> {
    Ok(project_dirs()?.config_dir().join("friends-seen.json"))
}

/// Load stored ids; any problem (missing file, bad JSON) means "none
/// seen" — never fail a read-only command over state.
pub fn load_seen() -> Vec<String> {
    let path = match seen_path() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("seen_ids").cloned())
        .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
        .unwrap_or_default()
}

/// Merge `new_ids` in front of `seen`, cap at MAX_SEEN, write back.
/// Only call after a SUCCESSFUL fetch.
pub fn save_seen(new_ids: &[String], seen: &[String]) -> Result<(), CliError> {
    let mut merged: Vec<String> = new_ids.to_vec();
    for id in seen {
        if !merged.contains(id) {
            merged.push(id.clone());
        }
    }
    merged.truncate(MAX_SEEN);
    let path = seen_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let body = serde_json::json!({
        "seen_ids": merged,
        "updated_at": chrono::Utc::now().to_rfc3339(),
    });
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&body).unwrap_or_default(),
    )?;
    Ok(())
}

/// Ids in `fetched` that are not in `seen`, in fetch order.
pub fn diff_new(fetched: &[String], seen: &[String]) -> Vec<String> {
    fetched
        .iter()
        .filter(|id| !seen.contains(id))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_new_keeps_order_and_dedupes_against_seen() {
        let fetched = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let seen = vec!["b".to_string()];
        assert_eq!(diff_new(&fetched, &seen), vec!["a", "c"]);
        assert!(diff_new(&fetched, &fetched).is_empty());
    }
}
