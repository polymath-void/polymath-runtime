//! `research` commands (DELEGATED lane).
//!
//! Facebook-native search only, through `facebook-cli`: groups, events,
//! people. Open-web research stays with Muse's own tools, not the CLI.
//! Each selected source is attempted; the output carries per-source
//! errors instead of failing the whole search when one source fails.

use super::print_out;
use crate::delegate;
use crate::error::CliError;
use serde_json::Value;

/// `research search --query "..." [--scope groups|events|people]`.
/// Scope is a comma-separated list; default is all three.
pub fn run_search(
    query: &str,
    scope: Option<&str>,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if query.trim().is_empty() {
        return Err(CliError::Usage("research search needs a non-empty --query".into()));
    }
    let wanted: Vec<&str> = match scope {
        Some(s) => s.split(',').map(|x| x.trim()).collect(),
        None => vec!["groups", "events", "people"],
    };
    for w in &wanted {
        if !matches!(*w, "groups" | "events" | "people") {
            return Err(CliError::Usage(format!(
                "unknown research scope {:?} (want groups|events|people)",
                w
            )));
        }
    }
    let mut out = serde_json::Map::new();
    let mut any_ok = false;
    let mut human = String::new();
    if wanted.contains(&"groups") {
        match delegate::run(
            &["groups", "search", "--keywords", query, "--limit", "10"],
            dry_run,
            verbose,
        ) {
            Ok(v) => {
                any_ok = true;
                human.push_str(&format!("== groups ==\n{}\n", section_names(&v)));
                out.insert("groups".to_string(), v);
            }
            Err(e) => {
                out.insert("groups_error".to_string(), Value::String(e.plain_message()));
            }
        }
    }
    if wanted.contains(&"events") {
        match delegate::run(
            &[
                "events", "search", "--keywords", query, "--scope", "discover",
            ],
            dry_run,
            verbose,
        ) {
            Ok(v) => {
                any_ok = true;
                human.push_str(&format!("== events ==\n{}\n", section_names(&v)));
                out.insert("events".to_string(), v);
            }
            Err(e) => {
                out.insert("events_error".to_string(), Value::String(e.plain_message()));
            }
        }
    }
    if wanted.contains(&"people") {
        let jq = serde_json::json!({
            "intent": "FindPeople",
            "target": "users",
            "filters": {"topic": [query]}
        });
        let jq_s = serde_json::to_string(&jq).unwrap_or_default();
        match delegate::run(
            &["me", "friends", "--json-query", &jq_s],
            dry_run,
            verbose,
        ) {
            Ok(v) => {
                any_ok = true;
                human.push_str(&format!("== people ==\n{}\n", section_names(&v)));
                out.insert("people".to_string(), v);
            }
            Err(e) => {
                out.insert("people_error".to_string(), Value::String(e.plain_message()));
            }
        }
    }
    if !any_ok {
        return Err(CliError::Api(
            "research search: every source failed (see the per-source errors above)".into(),
        ));
    }
    print_out(
        json_mode,
        human.trim_end(),
        &Value::Object(out),
    );
    Ok(())
}

fn section_names(value: &Value) -> String {
    let items = delegate::items_of(value);
    if items.is_empty() {
        return "(nothing found)".to_string();
    }
    items
        .iter()
        .filter_map(|i| i.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect::<Vec<_>>()
        .join("\n")
}
