//! `suggest` commands (PLAN §14): content suggestions grounded in
//! HIS engagement data, and `suggest track` to close the loop.
//!
//! Every suggestion cites its evidence and carries a strength label
//! (strong/medium/weak by sample size). Suggestions are proposals,
//! not guarantees — and what flopped is listed too, so he stops
//! repeating it. `suggest content --for page` needs a Page token
//! (not minted yet) and refuses plainly, like `analyze`.

use super::print_out;
use crate::delegate;
use crate::error::CliError;
use crate::index::Index;
use crate::score::{self};
use serde_json::Value;

use super::analyze::{collect_commenters, collect_profile_engagement, window_to_unix};
use super::discover::resolve_post_id;

/// `suggest content --for profile|page`.
pub fn run_content(
    target: &str,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    if !matches!(target, "profile" | "page") {
        return Err(CliError::Usage(format!(
            "unknown --for {:?} (want profile|page)",
            target
        )));
    }
    if target == "page" {
        return Err(CliError::Usage(
            "suggest content --for page needs a Page token, which is not minted yet \
             (see SETUP.md). Profile suggestions work without one."
                .into(),
        ));
    }
    let since_unix = window_to_unix("30d")?;
    let mut posts = collect_profile_engagement(10, dry_run, verbose)?;
    posts.retain(|p| p.created_unix >= since_unix || p.created_unix == 0);
    let stats = score::engagement_stats(&posts);
    let strength = score::evidence_strength(stats.n);
    let (commenters, _total) = collect_commenters(&posts, dry_run, verbose);
    let overall = if stats.n > 0 {
        (stats.avg_reactions + stats.avg_comments * 2.0).max(0.0)
    } else {
        0.0
    };
    let mut suggestions: Vec<Value> = Vec::new();
    let mut human = String::new();
    human.push_str(&format!(
        "suggestions for your profile ({} posts in 30d, evidence: {})\n",
        stats.n, strength
    ));
    if stats.n == 0 {
        human.push_str("No posts in the window — nothing to learn from yet.\n");
    }
    if let Some((topic, n, avg)) = stats.by_topic.first() {
        if *n >= 2 {
            let text = format!(
                "Post more about {} — {} posts averaged {:.1} score vs {:.1} overall.",
                topic, n, avg, overall
            );
            suggestions.push(suggestion_json(&text, &format!("top topic by avg score ({} posts)", n), strength));
            human.push_str(&format!("1. {}\n   evidence: top topic by avg score ({} posts)\n", text, n));
        }
    }
    if let Some((bucket, n, avg)) = stats.by_length.first() {
        let text = format!(
            "Prefer {}-length captions — they averaged {:.1} score across {} posts.",
            bucket, avg, n
        );
        suggestions.push(suggestion_json(&text, "best length bucket by avg score", strength));
        human.push_str(&format!(
            "2. {}\n   evidence: best length bucket by avg score\n",
            text
        ));
    }
    let (qn, qa, sn, sa) = stats.by_question;
    if qn > 0 && sn > 0 {
        let (better, bavg, wavg) = if qa >= sa {
            ("questions", qa, sa)
        } else {
            ("statements", sa, qa)
        };
        let text = format!(
            "Lean into {} — they averaged {:.1} vs {:.1} for the other form.",
            better, bavg, wavg
        );
        suggestions.push(suggestion_json(
            &text,
            "questions vs statements by avg score",
            strength,
        ));
        human.push_str(&format!(
            "3. {}\n   evidence: questions vs statements by avg score\n",
            text
        ));
    }
    if let Some((hour, avg)) = stats.best_hour {
        let text = format!(
            "Post around {:02}:00 Dhaka — that hour averaged {:.1} score.",
            hour, avg
        );
        suggestions.push(suggestion_json(&text, "best hour by avg score", strength));
        human.push_str(&format!("4. {}\n   evidence: best hour by avg score\n", text));
    }
    if let Some((who, c)) = commenters.first() {
        let text = format!(
            "Write for {} (and the close circle) — {} commented {} times on your recent posts.",
            who, who, c
        );
        suggestions.push(suggestion_json(
            &text,
            "top commenter on your own posts",
            strength,
        ));
        human.push_str(&format!(
            "5. {}\n   evidence: top commenter on your own posts\n",
            text
        ));
    }
    human.push_str("what flopped (stop repeating it):\n");
    let by_id = |id: &str| posts.iter().find(|p| p.id == id);
    for (id, s) in &stats.bottom {
        let ex: String = by_id(id)
            .map(|p| p.text.chars().take(80).collect::<String>().replace('\n', " "))
            .unwrap_or_default();
        human.push_str(&format!("  - {:.1}  {}  {}\n", s, id, ex));
    }
    human.push_str(
        "These are evidence-grounded proposals, not guarantees. \
         A suggestion labelled weak rests on few posts.\n",
    );
    let value = serde_json::json!({
        "for": target,
        "n_posts": stats.n,
        "evidence": strength,
        "suggestions": suggestions,
        "flops": stats.bottom,
    });
    print_out(json_mode, human.trim_end(), &value);
    Ok(())
}

fn suggestion_json(text: &str, evidence: &str, strength: &str) -> Value {
    serde_json::json!({
        "text": text,
        "evidence": evidence,
        "strength": strength,
    })
}

/// `suggest track --post <id|url> [--predict-reactions N]
/// [--predict-comments N] [--note ...]`.
///
/// With prediction flags: save the prediction for this post.
/// Without them: fetch the live numbers and compare with the saved
/// prediction, closing the loop for the next suggestion.
pub fn run_track(
    post: &str,
    predict_reactions: Option<i64>,
    predict_comments: Option<i64>,
    note: Option<&str>,
    json_mode: bool,
    dry_run: bool,
    verbose: bool,
) -> Result<(), CliError> {
    let post_id = resolve_post_id(post, dry_run, verbose)?;
    let index = Index::open()?;
    match (predict_reactions, predict_comments) {
        (Some(pr), Some(pc)) => {
            if pr < 0 || pc < 0 {
                return Err(CliError::Usage("predictions must be >= 0".into()));
            }
            if dry_run {
                eprintln!(
                    "DRY-RUN prediction not saved: {} -> {} reactions, {} comments",
                    post_id, pr, pc
                );
                return Ok(());
            }
            index.save_prediction(&post_id, pr, pc, note.unwrap_or(""))?;
            let value = serde_json::json!({
                "post_id": post_id,
                "predicted_reactions": pr,
                "predicted_comments": pc,
                "note": note.unwrap_or(""),
            });
            print_out(
                json_mode,
                &format!(
                    "prediction saved for {}: {} reactions, {} comments. \
                     Check it later with: fb-cli suggest track --post {}",
                    post_id, pr, pc, post_id
                ),
                &value,
            );
            Ok(())
        }
        (Some(_), None) | (None, Some(_)) => Err(CliError::Usage(
            "suggest track needs both --predict-reactions and --predict-comments to save a prediction".into(),
        )),
        (None, None) => {
            let pred = index.get_prediction(&post_id).ok_or_else(|| {
                CliError::Usage(format!(
                    "no prediction saved for {} — save one first: \
                     fb-cli suggest track --post {} --predict-reactions N --predict-comments M",
                    post_id, post_id
                ))
            })?;
            // Live numbers: post read (inline comment count) +
            // reactions read (totals).
            let mut actual_comments = 0i64;
            let mut actual_reactions = 0i64;
            if !dry_run {
                if let Ok(v) = delegate::run(&["post", "read", "--post-id", &post_id], false, verbose) {
                    if let Some(first) = delegate::items_of(&v).into_iter().next() {
                        actual_comments = first
                            .get("comments")
                            .and_then(|c| c.as_i64())
                            .unwrap_or(0);
                    }
                }
                if let Ok(v) = delegate::run(
                    &["post", "reactions", "read", "--post-id", &post_id],
                    false,
                    verbose,
                ) {
                    actual_reactions = score::reactions_of(&v).total as i64;
                }
            }
            if !dry_run {
                index.record_actual(&post_id, actual_reactions, actual_comments)?;
            }
            let dr = actual_reactions - pred.predicted_reactions;
            let dc = actual_comments - pred.predicted_comments;
            let verdict = |d: i64| {
                if d > 0 {
                    format!("beat by {}", d)
                } else if d == 0 {
                    "met exactly".to_string()
                } else {
                    format!("missed by {}", -d)
                }
            };
            let human = format!(
                "track {}:\n  reactions: {} actual vs {} predicted ({})\n  comments: {} actual vs {} predicted ({})\n  note: {}",
                post_id,
                actual_reactions,
                pred.predicted_reactions,
                verdict(dr),
                actual_comments,
                pred.predicted_comments,
                verdict(dc),
                if pred.note.is_empty() { "(none)" } else { &pred.note }
            );
            let value = serde_json::json!({
                "post_id": post_id,
                "predicted_reactions": pred.predicted_reactions,
                "predicted_comments": pred.predicted_comments,
                "actual_reactions": actual_reactions,
                "actual_comments": actual_comments,
                "reactions_delta": dr,
                "comments_delta": dc,
                "note": pred.note,
            });
            print_out(json_mode, &human, &value);
            Ok(())
        }
    }
}
