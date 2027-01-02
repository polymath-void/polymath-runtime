//! `groups` commands (DELEGATED lane, read-only in v1).
//!
//! Groups have no public API since 2024-04-22, so everything here
//! reads through `facebook-cli` (its connected session). The review
//! queues are LIST-only in fb-cli: the connector doc claims
//! approve/decline exists, but `facebook-cli --help` shows only `list`
//! for them — until the exact flags are verified (PLAN §11), approvals
//! happen in the Facebook app, not here.

use super::{format_post_list, print_out};
use crate::delegate;
use crate::error::CliError;

/// `groups list [--query ...] [--role ...]`.
pub fn run_list(
    query: Option<&str>,
    role: Option<&str>,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let mut argv: Vec<&str> = vec!["groups", "search"];
    if let Some(q) = query {
        argv.push("--keywords");
        argv.push(q);
    }
    if let Some(r) = role {
        argv.push("--role");
        argv.push(r);
    }
    let value = delegate::run(&argv, dry_run, verbose)?;
    let items = delegate::items_of(&value);
    let mut human = String::new();
    for item in &items {
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("?");
        let id = item
            .get("id")
            .or_else(|| item.get("group_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        human.push_str(&format!("{}  {}\n", name, id));
    }
    if human.is_empty() {
        human.push_str("(no groups found)");
    }
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}

/// `groups show --group-id <id>`.
pub fn run_show(
    group_id: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let value = delegate::run(
        &["groups", "details", "--group-id", group_id],
        dry_run,
        verbose,
    )?;
    print_out(json_mode, &format_post_list(&value), &value);
    Ok(())
}

/// `groups posts --group-id <id> [--query ...]`.
pub fn run_posts(
    group_id: &str,
    query: Option<&str>,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let mut argv: Vec<&str> = vec!["groups", "posts", "--group-id", group_id];
    if let Some(q) = query {
        argv.push("--query");
        argv.push(q);
    }
    let value = delegate::run(&argv, dry_run, verbose)?;
    print_out(json_mode, &format_post_list(&value), &value);
    Ok(())
}

/// `groups queue --group-id <id> --kind <kind>`.
/// kind: pending-posts | membership | participation | spam.
pub fn run_queue(
    group_id: &str,
    kind: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let sub = match kind {
        "pending-posts" => "pending-posts",
        "membership" => "pending-membership-requests",
        "participation" => "pending-participation-requests",
        "spam" => "spam",
        _ => {
            return Err(CliError::Usage(format!(
                "unknown queue kind {:?} (want pending-posts|membership|participation|spam)",
                kind
            )))
        }
    };
    // --group-id is verified only for pending-posts and spam (their
    // --help shows it). Membership/participation list showed no such
    // flag (PLAN §11) — pass none until Step 4 verifies it.
    let argv: Vec<&str> = match kind {
        "pending-posts" | "spam" => vec!["groups", sub, "list", "--group-id", group_id],
        _ => vec!["groups", sub, "list"],
    };
    let value = delegate::run(&argv, dry_run, verbose)?;
    print_out(json_mode, &format_post_list(&value), &value);
    Ok(())
}
