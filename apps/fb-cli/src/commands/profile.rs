//! `profile` commands (DELEGATED lane).
//!
//! Read-only. Own identity via `facebook-cli me`, profile details via
//! `profile info`, own timeline via `timeline fetch`.

use super::{format_post_list, print_out};
use crate::delegate;
use crate::error::CliError;

/// `profile show` — identity + own profile info.
pub fn run_show(json_mode: bool, dry_run: bool, verbose: bool) -> Result<(), CliError> {
    let me = delegate::run(&["me"], dry_run, verbose)?;
    let info = delegate::run(&["profile", "info"], dry_run, verbose)?;
    let human = format!(
        "name: {}\nprofile id: {}\n{}",
        me.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
        me.get("fb_user_id")
            .and_then(|v| v.as_str())
            .unwrap_or("?"),
        format_profile_info(&info)
    );
    let value = serde_json::json!({"me": me, "profile": info});
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}

fn format_profile_info(info: &serde_json::Value) -> String {
    let mut lines = Vec::new();
    for (label, key) in [
        ("username", "username"),
        ("bio", "bio"),
        ("work", "work"),
        ("education", "education"),
        ("hometown", "hometown"),
        ("current city", "current_city"),
        ("link", "profile_url"),
    ] {
        if let Some(s) = info.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                lines.push(format!("{}: {}", label, s));
            }
        }
    }
    lines.join("\n")
}

/// `profile feed` — own timeline posts.
pub fn run_feed(limit: usize, json_mode: bool, dry_run: bool, verbose: bool) -> Result<(), CliError> {
    let value = delegate::run(
        &["timeline", "fetch", "--limit", &limit.to_string()],
        dry_run,
        verbose,
    )?;
    print_out(json_mode, &format_post_list(&value), &value);
    Ok(())
}
