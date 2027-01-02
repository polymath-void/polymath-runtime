//! `reach` commands (DELEGATED lane, draft-first — PLAN §7.2).
//!
//! Nothing is ever auto-sent. `reach draft` only writes a local JSON
//! file. `reach send` needs `--confirm`, and even then a DM draft has
//! NO send path: it prints the refusal + the text for him to send by
//! hand, because no API can send a personal Messenger DM.

use super::print_out;
use crate::delegate;
use crate::drafts;
use crate::error::CliError;

const REACTIONS: [&str; 6] = ["LIKE", "LOVE", "WOW", "HAHA", "SORRY", "ANGER"];

/// `reach draft --kind <kind> --target <target> --text <text> [--reply-to <id>]`.
/// For kind=dm the target is a friend NAME: resolve it first via
/// `me friends --name` (exactly one match required).
pub fn run_draft(
    kind: &str,
    target: &str,
    reply_to: Option<&str>,
    text: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if !matches!(kind, "comment" | "dm" | "post") {
        return Err(CliError::Usage(format!(
            "unknown draft kind {:?} (want comment|dm|post)",
            kind
        )));
    }
    if text.trim().is_empty() {
        return Err(CliError::Usage("draft text must not be empty".into()));
    }
    let resolved_target = if kind == "dm" {
        resolve_friend(target, dry_run, verbose)?
    } else if kind == "post" {
        "profile".to_string()
    } else {
        if target.trim().is_empty() {
            return Err(CliError::Usage(
                "a comment draft needs --target <post-id>".into(),
            ));
        }
        target.trim().to_string()
    };
    if dry_run {
        eprintln!(
            "DRY-RUN draft not saved: kind={} target={} text={:?}",
            kind, resolved_target, text
        );
        return Ok(());
    }
    let draft = drafts::save_draft(kind, &resolved_target, reply_to, text)?;
    let value = serde_json::to_value(&draft).unwrap_or(serde_json::Value::Null);
    let dm_note = if draft.kind == "dm" {
        match messenger_link(&draft.target) {
            Some(link) => format!(
                " — DM drafts cannot be sent by the CLI; send it yourself: {}",
                link
            ),
            None => " — DM drafts cannot be sent by the CLI; see `reach send`".to_string(),
        }
    } else {
        String::new()
    };
    let human = format!(
        "draft saved: {}\nkind: {}\ntarget: {}\ntext: {}\n(send it with: fb-cli reach send --draft {} --confirm{})",
        draft.id, draft.kind, draft.target, draft.text, draft.id, dm_note
    );
    print_out(json_mode, &human, &value);
    Ok(())
}

/// Extract a numeric friend id from a resolved target of the form
/// "Name (123456)". `m.me/<id>` opens that exact chat.
pub fn friend_id_of(target: &str) -> Option<String> {
    let start = target.rfind('(')?;
    let end = target.rfind(')')?;
    if end <= start + 1 {
        return None;
    }
    let id = &target[start + 1..end];
    if id.chars().all(|c| c.is_ascii_digit()) {
        Some(id.to_string())
    } else {
        None
    }
}

/// Official Messenger deep link for a friend id (PLAN §11): one tap
/// opens the exact chat in the Facebook app.
pub fn messenger_link(target: &str) -> Option<String> {
    friend_id_of(target).map(|id| format!("https://m.me/{}", id))
}
fn resolve_friend(name: &str, dry_run: bool, verbose: bool) -> Result<String, CliError> {
    let value = delegate::run(&["me", "friends", "--name", name], dry_run, verbose)?;
    let items = delegate::items_of(&value);
    match items.len() {
        0 => Err(CliError::Usage(format!(
            "no friend matches {:?} — check the spelling, or use `friends list --name`",
            name
        ))),
        1 => {
            let item = &items[0];
            let id = item
                .get("fb_user_id")
                .or_else(|| item.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let who = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(name)
                .to_string();
            if id.is_empty() {
                Ok(who)
            } else {
                Ok(format!("{} ({})", who, id))
            }
        }
        _ => {
            let names: Vec<String> = items
                .iter()
                .filter_map(|i| i.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect();
            Err(CliError::Usage(format!(
                "{:?} matches several friends: {} — be more specific",
                name,
                names.join(", ")
            )))
        }
    }
}

/// `reach send --draft <id> [--confirm]`.
pub fn run_send(
    draft_id: &str,
    confirm: bool,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let draft = drafts::load_draft(draft_id)?;
    match draft.kind.as_str() {
        "dm" => {
            let link = messenger_link(&draft.target)
                .map(|l| format!("\nOpen the chat here: {}", l))
                .unwrap_or_default();
            Err(CliError::Usage(format!(
                "cannot send this draft: no API can send a personal Messenger DM. \
                 Send this text yourself from the Facebook app:{} \n\n{}",
                link, draft.text
            )))
        }
        "comment" | "post" => {
            if !confirm {
                eprintln!(
                    "refusing to send without --confirm (draft {}: {} on {}).\n\
                     Re-run with --confirm to send it.",
                    draft.id, draft.kind, draft.target
                );
                return Err(CliError::Usage(
                    "re-run with --confirm to send this draft".into(),
                ));
            }
            if dry_run {
                eprintln!("DRY-RUN send not executed (draft {})", draft.id);
                return Ok(());
            }
            let result = match draft.kind.as_str() {
                "comment" => {
                    let mut argv: Vec<&str> = vec![
                        "post", "comments", "add", "--post-id", &draft.target, "--text",
                        &draft.text,
                    ];
                    if let Some(parent) = &draft.parent {
                        argv.push("--parent-comment-id");
                        argv.push(parent);
                    }
                    delegate::run(&argv, false, verbose)?
                }
                _ => delegate::run(
                    &["post", "create", "--message", &draft.text],
                    false,
                    verbose,
                )?,
            };
            drafts::delete_draft(&draft.id)?;
            let value = serde_json::json!({"draft_id": draft.id, "kind": draft.kind, "result": result});
            print_out(
                json_mode,
                &format!("sent (draft {} deleted)", draft.id),
                &value,
            );
            Ok(())
        }
        _ => Err(CliError::Usage(format!(
            "unknown draft kind {:?}",
            draft.kind
        ))),
    }
}

/// `reach react --post-id <id> --type <TYPE> [--confirm]`.
/// A reaction has no text to review — the type + target ARE the review —
/// so it goes straight to the --confirm gate (no draft file).
pub fn run_react(
    post_id: &str,
    reaction: &str,
    confirm: bool,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let reaction = reaction.trim().to_uppercase();
    if !REACTIONS.contains(&reaction.as_str()) {
        return Err(CliError::Usage(format!(
            "unknown reaction {:?} (want one of {})",
            reaction,
            REACTIONS.join(", ")
        )));
    }
    if !confirm {
        eprintln!(
            "refusing to react without --confirm ({} on {}).\nRe-run with --confirm to send it.",
            reaction, post_id
        );
        return Err(CliError::Usage(
            "re-run with --confirm to send this reaction".into(),
        ));
    }
    let result = delegate::run(
        &[
            "post",
            "reactions",
            "add",
            "--id",
            post_id,
            "--reaction-type",
            &reaction,
        ],
        dry_run,
        verbose,
    )?;
    print_out(
        json_mode,
        &format!("reacted {} on {}", reaction, post_id),
        &result,
    );
    Ok(())
}

/// `reach list-drafts`.
pub fn run_list_drafts(json_mode: bool) -> Result<(), CliError> {
    let found = drafts::list_drafts()?;
    if found.is_empty() {
        print_out(json_mode, "(no drafts)", &serde_json::json!([]));
        return Ok(());
    }
    let mut human = String::new();
    for d in &found {
        let excerpt: String = d.text.chars().take(80).collect();
        human.push_str(&format!(
            "{}  {}  {}  {}\n  {}\n",
            d.id, d.kind, d.target, d.created_at, excerpt
        ));
    }
    let value = serde_json::to_value(&found).unwrap_or(serde_json::Value::Null);
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}
