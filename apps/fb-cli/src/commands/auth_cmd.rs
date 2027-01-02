//! `auth` commands (PLAN §5).

use super::print_out;
use crate::auth::{store_token, AuthStatus};
use crate::error::CliError;
use crate::graph::GraphClient;
use std::io::Read;

/// `auth status` — prove the token is alive and list its scopes.
pub async fn run_status(
    client: &GraphClient,
    page_id: &str,
    json_mode: bool,
) -> Result<(), CliError> {
    // GET /me/permissions lists granted/declined scopes — but only for
    // a *user* token. A Page token's /me is the Page, which has no
    // `permissions` edge (Graph error 100: "Tried accessing nonexisting
    // field (permissions)"); in that case the Page read below is the
    // proof the token is alive, and scopes are reported as not listable
    // here. Any other error (e.g. 190, bad token) still fails fast.
    let perms_result = client.get("me/permissions", &[]).await;
    let (granted, declined, page_token_mode) = match perms_result {
        Ok(perms) => {
            let mut granted = Vec::new();
            let mut declined = Vec::new();
            if let Some(list) = perms.get("data").and_then(|d| d.as_array()) {
                for p in list {
                    let name = p
                        .get("permission")
                        .and_then(|x| x.as_str())
                        .unwrap_or("?")
                        .to_string();
                    match p.get("status").and_then(|x| x.as_str()) {
                        Some("granted") => granted.push(name),
                        Some("declined") => declined.push(name),
                        _ => {}
                    }
                }
            }
            (granted, declined, false)
        }
        Err(CliError::Graph(g)) if g.code == 100 => (Vec::new(), Vec::new(), true),
        Err(e) => return Err(e),
    };
    // GET /{page-id} proves the token reaches the Page.
    let page = client
        .get(page_id, &[("fields", "id,name")])
        .await?;
    let page_name = page
        .get("name")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let status = AuthStatus {
        token_alive: true,
        page_id: page_id.to_string(),
        page_name: page_name.clone(),
        granted_scopes: granted.clone(),
        declined_scopes: declined.clone(),
    };
    let value = serde_json::to_value(&status).unwrap_or(serde_json::Value::Null);
    let human = format!(
        "token alive: yes\npage: {} ({})\ngranted scopes: {}\ndeclined scopes: {}",
        page_name.unwrap_or_else(|| "?".to_string()),
        page_id,
        if page_token_mode {
            "not listable for a Page token (Page read confirms access)".to_string()
        } else if granted.is_empty() {
            "(none listed)".to_string()
        } else {
            granted.join(", ")
        },
        if declined.is_empty() {
            "(none)".to_string()
        } else {
            declined.join(", ")
        }
    );
    print_out(json_mode, &human, &value);
    Ok(())
}

/// `auth store` — read a Page token from stdin and store it.
/// Never echoes the token. Keyring first, 0600 file fallback.
pub fn run_store() -> Result<(), CliError> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| CliError::Usage(format!("cannot read token from stdin: {}", e)))?;
    let where_stored = store_token(&buf)?;
    println!("token stored ({}). It is never printed or logged.", where_stored);
    Ok(())
}
