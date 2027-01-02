//! Scoring + classification for discover/analyze/suggest (PLAN §13/§14).
//!
//! Pure functions only — no I/O, no delegation — so every rule is
//! unit-testable. All scores are documented in the output that uses
//! them; "funny" is a Haha-count proxy score, never a claim that a
//! post IS funny. Personal profiles have no reach/impressions data,
//! so engagement is always reactions + comments per post, never a
//! rate-vs-reach.

use serde_json::Value;

/// Reaction totals for one post, by type.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Reactions {
    pub total: u64,
    pub like: u64,
    pub love: u64,
    pub haha: u64,
    pub wow: u64,
    pub sorry: u64,
    pub anger: u64,
}

/// Parse reaction totals from every shape the proxy has returned:
/// * `summary.reaction_counts`: `[{"count": n, "reaction_type": "Like"}]`
///   + `summary.total_count` (live shape, verified 2026-12-21).
/// * top-level `reaction_counts` (same array shape) or `by_type`
///   object (`{"Like": n, ...}`), plus `total_count`/`total`.
pub fn reactions_of(value: &Value) -> Reactions {
    let mut r = Reactions::default();
    let summary = value.get("summary");
    let mut total_seen = false;
    if let Some(s) = summary {
        if let Some(t) = s.get("total_count").and_then(|v| v.as_u64()) {
            r.total = t;
            total_seen = true;
        }
        if let Some(arr) = s.get("reaction_counts").and_then(|v| v.as_array()) {
            read_counts_array(arr, &mut r);
        }
    }
    if let Some(arr) = value.get("reaction_counts").and_then(|v| v.as_array()) {
        read_counts_array(arr, &mut r);
    }
    if let Some(obj) = value.get("by_type").and_then(|v| v.as_object()) {
        read_counts_object(obj, &mut r);
    }
    if !total_seen {
        if let Some(t) = value
            .get("total_count")
            .or_else(|| value.get("total"))
            .and_then(|v| v.as_u64())
        {
            r.total = t;
            total_seen = true;
        }
    }
    if !total_seen {
        r.total = r.like + r.love + r.haha + r.wow + r.sorry + r.anger;
    }
    r
}

fn read_counts_array(arr: &[Value], r: &mut Reactions) {
    for item in arr {
        let n = item
            .get("count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let kind = item
            .get("reaction_type")
            .or_else(|| item.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_uppercase();
        add_kind(r, &kind, n);
    }
}

fn read_counts_object(obj: &serde_json::Map<String, Value>, r: &mut Reactions) {
    for (k, v) in obj {
        let n = v.as_u64().unwrap_or(0);
        add_kind(r, &k.to_ascii_uppercase(), n);
    }
}

fn add_kind(r: &mut Reactions, kind: &str, n: u64) {
    match kind {
        "LIKE" => r.like = n,
        "LOVE" => r.love = n,
        "HAHA" => r.haha = n,
        "WOW" => r.wow = n,
        "SORRY" | "SAD" => r.sorry = n,
        "ANGER" | "ANGRY" => r.anger = n,
        _ => {}
    }
}

/// "Funny" proxy score (PLAN §13): Haha count + Haha share of all
/// reactions + comment volume, with recency decay. The output must
/// always say this is a proxy — never that the post IS funny.
pub fn funny_score(r: &Reactions, comments: u64, age_hours: f64) -> f64 {
    let haha_ratio = if r.total > 0 {
        r.haha as f64 / r.total as f64
    } else {
        0.0
    };
    let raw = r.haha as f64 * 2.0 + haha_ratio * 50.0 + comments as f64 * 0.5;
    raw / (1.0 + age_hours.max(0.0) / 24.0)
}

/// Reacts score (PLAN §13): total reactions, comments as tiebreak.
pub fn reacts_score(r: &Reactions, comments: u64) -> f64 {
    r.total as f64 + comments as f64 * 2.0
}

/// Language bucket for a caption (Unicode ranges; Bangla has no case,
/// so lowercase first for the English checks).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Bangla,
    English,
    Mixed,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextClass {
    pub lang: Lang,
    pub is_question: bool,
    /// Short (<80 chars), Medium (80–300), Long (>300).
    pub len_bucket: &'static str,
}

pub fn classify_text(text: &str) -> TextClass {
    let bangla = text.chars().any(|c| ('\u{0980}'..='\u{09FF}').contains(&c));
    let latin = text
        .chars()
        .any(|c| c.is_ascii_alphabetic());
    let lang = match (bangla, latin) {
        (true, true) => Lang::Mixed,
        (true, false) => Lang::Bangla,
        (false, true) => Lang::English,
        (false, false) => Lang::Other,
    };
    let is_question = text.contains('?');
    let len = text.chars().count();
    let len_bucket = if len < 80 {
        "short"
    } else if len <= 300 {
        "medium"
    } else {
        "long"
    };
    TextClass {
        lang,
        is_question,
        len_bucket,
    }
}

/// Topic heuristic (PLAN §14): keyword match on the caption, first
/// match wins. Keywords match whole words only — substring matching
/// would call "Happy birthday" tech, because "happy" contains "app".
/// Labelled a heuristic in every output that uses it.
pub fn topic_of(text: &str) -> &'static str {
    let lower = text.to_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    const TOPICS: &[(&str, &[&str])] = &[
        (
            "tech",
            &[
                "software", "ai", "code", "app", "android", "phone", "computer", "কোড",
                "সফটওয়্যার", "মোবাইল",
            ],
        ),
        (
            "sports",
            &["cricket", "football", "খেলা", "ক্রিকেট", "ফুটবল", "match", "ম্যাচ"],
        ),
        (
            "food",
            &["food", "খাবার", "restaurant", "রেস্টুরেন্ট", "recipe"],
        ),
        (
            "news",
            &["news", "খবর", "election", "নির্বাচন", "breaking"],
        ),
        (
            "personal",
            &[
                "birthday", "জন্মদিন", "family", "পরিবার", "eid", "ঈদ", "anniversary",
            ],
        ),
        (
            "religion",
            &["allah", "আল্লাহ", "islam", "ইসলাম", "prayer", "নামাজ", "quran"],
        ),
        (
            "entertainment",
            &["song", "গান", "movie", "মুভি", "video", "ভিডিও", "music"],
        ),
    ];
    for (name, keywords) in TOPICS {
        if keywords.iter().any(|k| tokens.iter().any(|t| t == k)) {
            return name;
        }
    }
    "other"
}

/// One post's engagement, as `analyze` collects it.
#[derive(Debug, Clone)]
pub struct PostEngagement {
    pub id: String,
    pub author: String,
    pub text: String,
    pub created_unix: i64,
    pub media_type: String,
    pub reactions: Reactions,
    pub comments: u64,
}

impl PostEngagement {
    pub fn score(&self) -> f64 {
        reacts_score(&self.reactions, self.comments)
    }
}

#[derive(Debug, Clone, Default)]
pub struct EngagementStats {
    pub n: usize,
    pub avg_reactions: f64,
    pub avg_comments: f64,
    pub haha_ratio: f64,
    pub love_ratio: f64,
    /// (id, score) top 3 by reacts score.
    pub top: Vec<(String, f64)>,
    /// (id, score) bottom 3 by reacts score.
    pub bottom: Vec<(String, f64)>,
    /// Average reacts score per language bucket.
    pub by_lang: Vec<(String, usize, f64)>,
    /// (questions, avg score) vs (statements, avg score).
    pub by_question: (usize, f64, usize, f64),
    /// Average reacts score per length bucket.
    pub by_length: Vec<(String, usize, f64)>,
    /// Average reacts score per topic.
    pub by_topic: Vec<(String, usize, f64)>,
    /// Best hour of day (Dhaka, 0–23) by average score, if any.
    pub best_hour: Option<(u32, f64)>,
    /// Best weekday (0 = Monday) by average score, if any.
    pub best_weekday: Option<(u32, f64)>,
}

fn avg(scores: &[f64]) -> f64 {
    if scores.is_empty() {
        0.0
    } else {
        scores.iter().sum::<f64>() / scores.len() as f64
    }
}

fn group_avg(items: &[PostEngagement], key: impl Fn(&PostEngagement) -> String) -> Vec<(String, usize, f64)> {
    let mut groups: Vec<(String, Vec<f64>)> = Vec::new();
    for p in items {
        let k = key(p);
        match groups.iter_mut().find(|(g, _)| *g == k) {
            Some((_, scores)) => scores.push(p.score()),
            None => groups.push((k, vec![p.score()])),
        }
    }
    let mut out: Vec<(String, usize, f64)> = groups
        .into_iter()
        .map(|(k, s)| (k, s.len(), avg(&s)))
        .collect();
    out.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    out
}

pub fn engagement_stats(posts: &[PostEngagement]) -> EngagementStats {
    let n = posts.len();
    if n == 0 {
        return EngagementStats::default();
    }
    let total_reactions: u64 = posts.iter().map(|p| p.reactions.total).sum();
    let total_comments: u64 = posts.iter().map(|p| p.comments).sum();
    let total_haha: u64 = posts.iter().map(|p| p.reactions.haha).sum();
    let total_love: u64 = posts.iter().map(|p| p.reactions.love).sum();
    let mut ranked: Vec<(String, f64)> = posts
        .iter()
        .map(|p| (p.id.clone(), p.score()))
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let top = ranked.iter().take(3).cloned().collect();
    // Worst first: reverse the descending ranking, take 3.
    let bottom: Vec<(String, f64)> = ranked.iter().rev().take(3).cloned().collect();
    let questions: Vec<&PostEngagement> = posts
        .iter()
        .filter(|p| classify_text(&p.text).is_question)
        .collect();
    let statements: Vec<&PostEngagement> = posts
        .iter()
        .filter(|p| !classify_text(&p.text).is_question)
        .collect();
    let q_scores: Vec<f64> = questions.iter().map(|p| p.score()).collect();
    let s_scores: Vec<f64> = statements.iter().map(|p| p.score()).collect();
    EngagementStats {
        n,
        avg_reactions: total_reactions as f64 / n as f64,
        avg_comments: total_comments as f64 / n as f64,
        haha_ratio: if total_reactions > 0 {
            total_haha as f64 / total_reactions as f64
        } else {
            0.0
        },
        love_ratio: if total_reactions > 0 {
            total_love as f64 / total_reactions as f64
        } else {
            0.0
        },
        top,
        bottom,
        by_lang: group_avg(posts, |p| format!("{:?}", classify_text(&p.text).lang).to_lowercase()),
        by_question: (
            questions.len(),
            avg(&q_scores),
            statements.len(),
            avg(&s_scores),
        ),
        by_length: group_avg(posts, |p| classify_text(&p.text).len_bucket.to_string()),
        by_topic: group_avg(posts, |p| topic_of(&p.text).to_string()),
        best_hour: best_time_bucket(posts, true),
        best_weekday: best_time_bucket(posts, false),
    }
}

/// Best hour-of-day (Dhaka) or weekday by average reacts score.
/// Weekday: 0 = Monday (chrono `Weekday::num_days_from_monday`).
fn best_time_bucket(posts: &[PostEngagement], by_hour: bool) -> Option<(u32, f64)> {
    use chrono::{Datelike, TimeZone, Timelike};
    let dhaka = chrono::FixedOffset::east_opt(6 * 3600)?;
    let mut buckets: Vec<(u32, Vec<f64>)> = Vec::new();
    for p in posts {
        if p.created_unix <= 0 {
            continue;
        }
        let dt = dhaka.timestamp_opt(p.created_unix, 0).single()?;
        let key = if by_hour {
            dt.hour()
        } else {
            dt.weekday().num_days_from_monday()
        };
        match buckets.iter_mut().find(|(k, _)| *k == key) {
            Some((_, scores)) => scores.push(p.score()),
            None => buckets.push((key, vec![p.score()])),
        }
    }
    buckets
        .into_iter()
        .map(|(k, s)| (k, avg(&s)))
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
}

/// Evidence strength from the sample size (PLAN §14): weak evidence
/// is always labelled weak in the output.
pub fn evidence_strength(n: usize) -> &'static str {
    if n >= 10 {
        "strong"
    } else if n >= 4 {
        "medium"
    } else {
        "weak"
    }
}

/// Creation time of a delegated item, as a Unix timestamp, from any
/// shape seen live: `creation_time`/`created_time` ints, ISO strings
/// in `created_at`/`post_created_at.utc`, or `post_created_at`
/// objects. Returns 0 when nothing parses.
pub fn created_unix(item: &Value) -> i64 {
    for key in ["creation_time", "created_time"] {
        if let Some(n) = item.get(key).and_then(|v| v.as_i64()) {
            return n;
        }
    }
    let mut iso: Option<&str> = None;
    if let Some(s) = item.get("created_at").and_then(|v| v.as_str()) {
        iso = Some(s);
    }
    if iso.is_none() {
        iso = item
            .get("post_created_at")
            .and_then(|v| v.get("utc"))
            .and_then(|v| v.as_str());
    }
    if let Some(s) = iso {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
            return dt.timestamp();
        }
    }
    0
}

/// Age of a Unix timestamp in hours from now (0 when unknown).
pub fn age_hours(created_unix: i64) -> f64 {
    if created_unix <= 0 {
        return 0.0;
    }
    let age = chrono::Utc::now().timestamp() - created_unix;
    (age.max(0) as f64) / 3600.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reactions_of_reads_live_summary_shape() {
        let v = json!({
            "summary": {
                "reaction_counts": [
                    {"count": 29, "reaction_type": "Like"},
                    {"count": 15, "reaction_type": "Love"},
                    {"count": 3, "reaction_type": "Haha"}
                ],
                "total_count": 47
            }
        });
        let r = reactions_of(&v);
        assert_eq!(r.total, 47);
        assert_eq!(r.like, 29);
        assert_eq!(r.love, 15);
        assert_eq!(r.haha, 3);
    }

    #[test]
    fn reactions_of_falls_back_to_by_type_and_sums_total() {
        let v = json!({"by_type": {"Like": 5, "Haha": 2}});
        let r = reactions_of(&v);
        assert_eq!(r.like, 5);
        assert_eq!(r.haha, 2);
        assert_eq!(r.total, 7);
    }

    #[test]
    fn funny_score_is_haha_weighted_and_decays() {
        let r = Reactions {
            total: 40,
            haha: 20,
            ..Default::default()
        };
        let fresh = funny_score(&r, 10, 0.0);
        let old = funny_score(&r, 10, 48.0);
        assert!(fresh > old, "recency decay must lower the score");
        // Haha-heavy beats like-heavy at the same totals.
        let likes = Reactions {
            total: 40,
            like: 20,
            ..Default::default()
        };
        assert!(funny_score(&r, 10, 0.0) > funny_score(&likes, 10, 0.0));
    }

    #[test]
    fn reacts_score_counts_comments_as_tiebreak() {
        let r = Reactions {
            total: 10,
            ..Default::default()
        };
        assert!(reacts_score(&r, 5) > reacts_score(&r, 0));
    }

    #[test]
    fn classify_text_detects_bangla_question_and_length() {
        let c = classify_text("তুমি কেমন আছো?");
        assert_eq!(c.lang, Lang::Bangla);
        assert!(c.is_question);
        assert_eq!(c.len_bucket, "short");
        let c = classify_text("Hello world, this is a plain English statement.");
        assert_eq!(c.lang, Lang::English);
        assert!(!c.is_question);
        let c = classify_text("Hello বন্ধু, how are you?");
        assert_eq!(c.lang, Lang::Mixed);
        assert!(c.is_question);
        let long = "x".repeat(400);
        assert_eq!(classify_text(&long).len_bucket, "long");
    }

    #[test]
    fn topic_of_matches_keywords_first_match_wins() {
        assert_eq!(topic_of("আমার নতুন software project"), "tech");
        assert_eq!(topic_of("Happy birthday মামা!"), "personal");
        assert_eq!(topic_of("random words here"), "other");
    }

    #[test]
    fn engagement_stats_ranks_and_groups() {
        let mk = |id: &str, total: u64, comments: u64, text: &str| PostEngagement {
            id: id.to_string(),
            author: "me".into(),
            text: text.to_string(),
            created_unix: 1_700_000_000,
            media_type: String::new(),
            reactions: Reactions {
                total,
                ..Default::default()
            },
            comments,
        };
        let posts = vec![
            mk("a", 100, 10, "big win post"),
            mk("b", 5, 0, "quiet post"),
            mk("c", 50, 5, "তুমি কেমন আছো?"),
        ];
        let s = engagement_stats(&posts);
        assert_eq!(s.n, 3);
        assert_eq!(s.top[0].0, "a");
        assert_eq!(s.bottom[0].0, "b");
        assert!((s.avg_reactions - 155.0 / 3.0).abs() < 0.01);
        assert_eq!(s.by_question.0, 1, "one question post");
        assert_eq!(evidence_strength(3), "weak");
        assert_eq!(evidence_strength(5), "medium");
        assert_eq!(evidence_strength(12), "strong");
    }

    #[test]
    fn created_unix_reads_int_and_iso_shapes() {
        let v = json!({"creation_time": 1_700_000_000});
        assert_eq!(created_unix(&v), 1_700_000_000);
        let v = json!({"post_created_at": {"utc": "2026-12-21T00:56:39.000Z"}});
        assert!(created_unix(&v) > 1_700_000_000);
        let v = json!({});
        assert_eq!(created_unix(&v), 0);
    }
}
