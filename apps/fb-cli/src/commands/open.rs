//! `open` — official deep links for the manual steps (PLAN §11).
//!
//! Print-only: the CLI never opens a browser (no browser automation).
//! The printed link is the one tap that finishes the job by hand:
//! `m.me/<id>` for a Messenger chat, the group page for its composer,
//! the profile/Page for their edit screens. Nothing here sends
//! anything.

use super::print_out;
use crate::delegate;
use crate::error::CliError;

/// `open dm --friend <name>`: resolve the friend, print m.me link.
pub fn run_dm(
    friend: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let value = delegate::run(&["me", "friends", "--name", friend], dry_run, verbose)?;
    let items = delegate::items_of(&value);
    match items.len() {
        0 => Err(CliError::Usage(format!(
            "no friend matches {:?} — check the spelling, or use `friends list --name`",
            friend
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
                .unwrap_or(friend)
                .to_string();
            if id.is_empty() {
                return Err(CliError::Api(format!(
                    "found {:?} but no id came back, so no chat link can be built",
                    who
                )));
            }
            let link = format!("https://m.me/{}", id);
            let value = serde_json::json!({"friend": who, "url": link});
            print_out(
                json_mode,
                &format!("chat with {} — open this link and send your message:\n{}", who, link),
                &value,
            );
            Ok(())
        }
        _ => {
            let names: Vec<String> = items
                .iter()
                .filter_map(|i| i.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect();
            Err(CliError::Usage(format!(
                "{:?} matches several friends: {} — be more specific",
                friend,
                names.join(", ")
            )))
        }
    }
}

/// `open group-post --group-id <id>`: the group page — its composer
/// is there (native scheduling lives inside the group, PLAN §11).
pub fn run_group_post(group_id: &str, json_mode: bool) -> Result<(), CliError> {
    let link = format!("https://www.facebook.com/groups/{}/", group_id.trim());
    let value = serde_json::json!({"group_id": group_id, "url": link});
    print_out(
        json_mode,
        &format!(
            "post into the group from its own composer (Groups API was removed 2024-04-22 — no CLI can post there):\n{}",
            link
        ),
        &value,
    );
    Ok(())
}

/// `open profile-edit`: own profile — tap "Edit profile" there.
/// No public API edits a personal bio/picture (PLAN §11).
pub fn run_profile_edit(
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let me = delegate::run(&["me"], dry_run, verbose)?;
    let id = me
        .get("fb_user_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let link = if id.is_empty() {
        "https://www.facebook.com/me".to_string()
    } else {
        format!("https://www.facebook.com/profile.php?id={}", id)
    };
    let value = serde_json::json!({"url": link});
    print_out(
        json_mode,
        &format!(
            "edit your profile bio/picture in the Facebook app (no API exists for it):\n{}\nTap \"Edit profile\".",
            link
        ),
        &value,
    );
    Ok(())
}

/// `open page-about --page-id <id>`: the Page's About tab, where the
/// Description field lives (Settings → Page setup → About in the app).
pub fn run_page_about(page_id: &str, json_mode: bool) -> Result<(), CliError> {
    let link = format!("https://www.facebook.com/{}/about", page_id.trim());
    let value = serde_json::json!({"page_id": page_id, "url": link});
    print_out(
        json_mode,
        &format!(
            "edit the Page About/Description in Facebook (or run `fb-cli page set-bio` once the Page token exists):\n{}",
            link
        ),
        &value,
    );
    Ok(())
}
