//! Shared local index for discover/analyze/suggest (PLAN §13/§14).
//!
//! SQLite file `~/.config/fb-cli/discover.db` (same config dir as the
//! rest of the CLI; no secrets in it, ever — only public post data).
//! Tables:
//! * `posts` — cached discovered posts (PLAN §13 schema, plus a
//!   `query` column: the cache key is (area, query), otherwise two
//!   different queries over one area would poison each other).
//! * `watches` — saved discover queries (`discover watch --save`).
//! * `watch_seen` — post ids a watch already reported (new-only diff).
//! * `predictions` — `suggest track` predictions vs real results.

use crate::auth::project_dirs;
use crate::error::CliError;
use rusqlite::{params, Connection};
use std::path::PathBuf;

/// Cache freshness for repeat discover queries (PLAN §13): 1 hour.
pub const CACHE_TTL_SECS: i64 = 3600;

#[derive(Debug, Clone, PartialEq)]
pub struct PostRow {
    pub id: String,
    pub group_id: String,
    pub area: String,
    pub query: String,
    pub author: String,
    pub created_at: i64,
    pub reactions_json: String,
    pub comments_count: i64,
    pub score: f64,
    pub funny_score: f64,
    pub fetched_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Prediction {
    pub post_id: String,
    pub predicted_reactions: i64,
    pub predicted_comments: i64,
    pub note: String,
    pub created_at: i64,
    pub actual_reactions: Option<i64>,
    pub actual_comments: Option<i64>,
    pub checked_at: Option<i64>,
}

pub struct Index {
    conn: Connection,
}

pub fn index_path() -> Result<PathBuf, CliError> {
    Ok(project_dirs()?.config_dir().join("discover.db"))
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS posts(
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL DEFAULT '',
    area TEXT NOT NULL DEFAULT '',
    query TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    reactions TEXT NOT NULL DEFAULT '{}',
    comments_count INTEGER NOT NULL DEFAULT 0,
    score REAL NOT NULL DEFAULT 0,
    funny_score REAL NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_posts_area_query_fetched
    ON posts(area, query, fetched_at);
CREATE TABLE IF NOT EXISTS watches(
    name TEXT PRIMARY KEY,
    query TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watch_seen(
    watch TEXT NOT NULL,
    post_id TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY(watch, post_id)
);
CREATE TABLE IF NOT EXISTS predictions(
    post_id TEXT PRIMARY KEY,
    predicted_reactions INTEGER NOT NULL,
    predicted_comments INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    actual_reactions INTEGER,
    actual_comments INTEGER,
    checked_at INTEGER
);
";

impl Index {
    pub fn open() -> Result<Index, CliError> {
        let path = index_path()?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        Self::open_path(&path)
    }

    pub fn open_path(path: &std::path::Path) -> Result<Index, CliError> {
        let conn = Connection::open(path)
            .map_err(|e| CliError::Config(format!("cannot open index db: {}", e)))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| CliError::Config(format!("cannot create index schema: {}", e)))?;
        Ok(Index { conn })
    }

    pub fn upsert_post(&self, row: &PostRow) -> Result<(), CliError> {
        self.conn
            .execute(
                "INSERT INTO posts
                    (id, group_id, area, query, author, created_at, reactions,
                     comments_count, score, funny_score, fetched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    group_id=excluded.group_id, area=excluded.area,
                    query=excluded.query, author=excluded.author,
                    created_at=excluded.created_at, reactions=excluded.reactions,
                    comments_count=excluded.comments_count, score=excluded.score,
                    funny_score=excluded.funny_score, fetched_at=excluded.fetched_at",
                params![
                    row.id,
                    row.group_id,
                    row.area,
                    row.query,
                    row.author,
                    row.created_at,
                    row.reactions_json,
                    row.comments_count,
                    row.score,
                    row.funny_score,
                    row.fetched_at
                ],
            )
            .map_err(|e| CliError::Config(format!("index upsert failed: {}", e)))?;
        Ok(())
    }

    /// Fresh cached rows for one (area, query) — fetched within the
    /// TTL. Empty means "fetch live".
    pub fn fresh_posts(&self, area: &str, query: &str, max_age_secs: i64) -> Vec<PostRow> {
        let since = chrono::Utc::now().timestamp() - max_age_secs;
        let mut stmt = match self.conn.prepare(
            "SELECT id, group_id, area, query, author, created_at, reactions,
                    comments_count, score, funny_score, fetched_at
             FROM posts WHERE area = ?1 AND query = ?2 AND fetched_at >= ?3
             ORDER BY fetched_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt.query_map(params![area, query, since], |r| {
            Ok(PostRow {
                id: r.get(0)?,
                group_id: r.get(1)?,
                area: r.get(2)?,
                query: r.get(3)?,
                author: r.get(4)?,
                created_at: r.get(5)?,
                reactions_json: r.get(6)?,
                comments_count: r.get(7)?,
                score: r.get(8)?,
                funny_score: r.get(9)?,
                fetched_at: r.get(10)?,
            })
        });
        match rows {
            Ok(mapped) => mapped.flatten().collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn get_post(&self, id: &str) -> Option<PostRow> {
        self.conn
            .query_row(
                "SELECT id, group_id, area, query, author, created_at, reactions,
                        comments_count, score, funny_score, fetched_at
                 FROM posts WHERE id = ?1",
                params![id],
                |r| {
                    Ok(PostRow {
                        id: r.get(0)?,
                        group_id: r.get(1)?,
                        area: r.get(2)?,
                        query: r.get(3)?,
                        author: r.get(4)?,
                        created_at: r.get(5)?,
                        reactions_json: r.get(6)?,
                        comments_count: r.get(7)?,
                        score: r.get(8)?,
                        funny_score: r.get(9)?,
                        fetched_at: r.get(10)?,
                    })
                },
            )
            .ok()
    }

    pub fn save_watch(&self, name: &str, query_json: &str) -> Result<(), CliError> {
        self.conn
            .execute(
                "INSERT INTO watches(name, query, created_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(name) DO UPDATE SET query=excluded.query, created_at=excluded.created_at",
                params![name, query_json, chrono::Utc::now().timestamp()],
            )
            .map_err(|e| CliError::Config(format!("cannot save watch: {}", e)))?;
        Ok(())
    }

    pub fn get_watch(&self, name: &str) -> Option<String> {
        self.conn
            .query_row(
                "SELECT query FROM watches WHERE name = ?1",
                params![name],
                |r| r.get::<_, String>(0),
            )
            .ok()
    }

    pub fn list_watches(&self) -> Vec<(String, String)> {
        let mut stmt = match self
            .conn
            .prepare("SELECT name, query FROM watches ORDER BY name")
        {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        });
        match rows {
            Ok(mapped) => mapped.flatten().collect(),
            Err(_) => Vec::new(),
        }
    }

    /// Ids this watch already reported (new-only diff).
    pub fn watch_seen_ids(&self, watch: &str) -> Vec<String> {
        let mut stmt = match self
            .conn
            .prepare("SELECT post_id FROM watch_seen WHERE watch = ?1")
        {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt.query_map(params![watch], |r| r.get::<_, String>(0));
        match rows {
            Ok(mapped) => mapped.flatten().collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn mark_watch_seen(&self, watch: &str, post_ids: &[String]) -> Result<(), CliError> {
        let now = chrono::Utc::now().timestamp();
        for id in post_ids {
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO watch_seen(watch, post_id, seen_at) VALUES (?1, ?2, ?3)",
                    params![watch, id, now],
                )
                .map_err(|e| CliError::Config(format!("cannot mark watch seen: {}", e)))?;
        }
        Ok(())
    }

    pub fn save_prediction(
        &self,
        post_id: &str,
        predicted_reactions: i64,
        predicted_comments: i64,
        note: &str,
    ) -> Result<(), CliError> {
        self.conn
            .execute(
                "INSERT INTO predictions
                    (post_id, predicted_reactions, predicted_comments, note, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(post_id) DO UPDATE SET
                    predicted_reactions=excluded.predicted_reactions,
                    predicted_comments=excluded.predicted_comments,
                    note=excluded.note, created_at=excluded.created_at,
                    actual_reactions=NULL, actual_comments=NULL, checked_at=NULL",
                params![
                    post_id,
                    predicted_reactions,
                    predicted_comments,
                    note,
                    chrono::Utc::now().timestamp()
                ],
            )
            .map_err(|e| CliError::Config(format!("cannot save prediction: {}", e)))?;
        Ok(())
    }

    pub fn get_prediction(&self, post_id: &str) -> Option<Prediction> {
        self.conn
            .query_row(
                "SELECT post_id, predicted_reactions, predicted_comments, note,
                        created_at, actual_reactions, actual_comments, checked_at
                 FROM predictions WHERE post_id = ?1",
                params![post_id],
                |r| {
                    Ok(Prediction {
                        post_id: r.get(0)?,
                        predicted_reactions: r.get(1)?,
                        predicted_comments: r.get(2)?,
                        note: r.get(3)?,
                        created_at: r.get(4)?,
                        actual_reactions: r.get(5)?,
                        actual_comments: r.get(6)?,
                        checked_at: r.get(7)?,
                    })
                },
            )
            .ok()
    }

    pub fn record_actual(
        &self,
        post_id: &str,
        actual_reactions: i64,
        actual_comments: i64,
    ) -> Result<(), CliError> {
        self.conn
            .execute(
                "UPDATE predictions SET actual_reactions=?2, actual_comments=?3,
                 checked_at=?4 WHERE post_id=?1",
                params![
                    post_id,
                    actual_reactions,
                    actual_comments,
                    chrono::Utc::now().timestamp()
                ],
            )
            .map_err(|e| CliError::Config(format!("cannot record actuals: {}", e)))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_db(tag: &str) -> (Index, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "fb-cli-index-test-{}-{}.db",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let idx = Index::open_path(&path).expect("open temp index");
        (idx, path)
    }

    fn row(id: &str) -> PostRow {
        PostRow {
            id: id.to_string(),
            group_id: "g1".into(),
            area: "Feni".into(),
            query: "".into(),
            author: "A".into(),
            created_at: 1_700_000_000,
            reactions_json: "{\"total\":5}".into(),
            comments_count: 2,
            score: 9.0,
            funny_score: 1.0,
            fetched_at: chrono::Utc::now().timestamp(),
        }
    }

    #[test]
    fn upsert_and_fresh_cache_with_ttl() {
        let (idx, _p) = tmp_db("ttl");
        idx.upsert_post(&row("p1")).unwrap();
        assert_eq!(idx.fresh_posts("Feni", "", CACHE_TTL_SECS).len(), 1);
        // A different query key must not hit the same cache.
        assert!(idx.fresh_posts("Feni", "doctor", CACHE_TTL_SECS).is_empty());
        // A stale row (fetched long ago) is not fresh.
        let mut stale = row("p2");
        stale.fetched_at = chrono::Utc::now().timestamp() - CACHE_TTL_SECS - 10;
        idx.upsert_post(&stale).unwrap();
        let fresh = idx.fresh_posts("Feni", "", CACHE_TTL_SECS);
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].id, "p1");
        assert_eq!(idx.get_post("p1").unwrap().author, "A");
    }

    #[test]
    fn watches_and_seen_diff_round_trip() {
        let (idx, _p) = tmp_db("watch");
        idx.save_watch("feni-funny", "{\"area\":\"Feni\"}").unwrap();
        assert_eq!(idx.get_watch("feni-funny").as_deref(), Some("{\"area\":\"Feni\"}"));
        assert_eq!(idx.list_watches().len(), 1);
        assert!(idx.watch_seen_ids("feni-funny").is_empty());
        idx.mark_watch_seen("feni-funny", &["p1".to_string(), "p2".to_string()])
            .unwrap();
        assert_eq!(idx.watch_seen_ids("feni-funny").len(), 2);
    }

    #[test]
    fn predictions_record_actuals() {
        let (idx, _p) = tmp_db("pred");
        idx.save_prediction("post9", 50, 5, "test").unwrap();
        let p = idx.get_prediction("post9").unwrap();
        assert_eq!(p.predicted_reactions, 50);
        assert!(p.actual_reactions.is_none());
        idx.record_actual("post9", 61, 7).unwrap();
        let p = idx.get_prediction("post9").unwrap();
        assert_eq!(p.actual_reactions, Some(61));
        assert_eq!(p.actual_comments, Some(7));
        assert!(p.checked_at.is_some());
    }
}
