//! `post` commands (PLAN §5, §6 readback rule).
//!
//! Photo flow (Graph standard): upload each photo unpublished via
//! `POST /{page-id}/photos` (`published=false`), collect the ids, then
//! publish/schedule/draft via `POST /{page-id}/feed` with
//! `attached_media=[{"media_fbid": id}, ...]`. A single photo with no
//! link goes straight to `/photos` with `published=true`.

use super::print_out;
use crate::error::CliError;
use crate::graph::GraphClient;
use crate::validate::{parse_schedule_time, validate_image};
use std::path::Path;

fn validate_message(message: &str) -> Result<String, CliError> {
    let m = message.trim().to_string();
    if m.is_empty() {
        return Err(CliError::Usage("`--message` must not be empty".into()));
    }
    Ok(m)
}

/// Upload photos as unpublished and return their ids.
async fn upload_photos_unpublished(
    client: &GraphClient,
    page_id: &str,
    photos: &[&Path],
) -> Result<Vec<String>, CliError> {
    let mut ids = Vec::new();
    for photo in photos {
        let info = validate_image(photo)?;
        let bytes = std::fs::read(photo)?;
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(
                photo
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("photo.png")
                    .to_string(),
            )
            .mime_str(match info.format.as_str() {
                "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                _ => "image/png",
            })
            .map_err(|e| CliError::Usage(format!("bad image mime: {}", e)))?;
        let form = reqwest::multipart::Form::new()
            .part("source", part)
            .text("published", "false");
        let path = format!("{}/photos", page_id);
        let result = client.post_multipart(&path, form).await?;
        let id = result
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                CliError::Api(format!("photo upload returned no id: {}", result))
            })?
            .to_string();
        ids.push(id);
    }
    Ok(ids)
}

/// Build the /feed params for publish / schedule / draft.
fn feed_params(
    message: &str,
    link: Option<&str>,
    attached: &[String],
    published: bool,
    scheduled_unix: Option<i64>,
) -> Vec<(String, String)> {
    let mut params = vec![("message".to_string(), message.to_string())];
    if let Some(l) = link {
        params.push(("link".to_string(), l.to_string()));
    }
    if !attached.is_empty() {
        let media: Vec<serde_json::Value> = attached
            .iter()
            .map(|id| serde_json::json!({"media_fbid": id}))
            .collect();
        params.push((
            "attached_media".to_string(),
            serde_json::to_string(&media).unwrap_or_default(),
        ));
    }
    params.push(("published".to_string(), published.to_string()));
    if let Some(t) = scheduled_unix {
        params.push(("scheduled_publish_time".to_string(), t.to_string()));
    }
    params
}

/// One feed write: publish / schedule / draft share this shape.
pub struct FeedCall<'a> {
    pub message: &'a str,
    pub link: Option<&'a str>,
    pub photos: &'a [&'a Path],
    pub published: bool,
    pub scheduled_unix: Option<i64>,
}

async fn feed_post(
    client: &GraphClient,
    page_id: &str,
    call: &FeedCall<'_>,
    json_mode: bool,
    verb: &str,
) -> Result<(), CliError> {
    let message = validate_message(call.message)?;
    let path = format!("{}/feed", page_id);

    // Single photo, no link, publishing now: direct /photos post.
    if call.photos.len() == 1 && call.link.is_none() && call.published && call.scheduled_unix.is_none() {
        let photo = call.photos[0];
        let info = validate_image(photo)?;
        let bytes = std::fs::read(photo)?;
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(
                photo
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("photo.png")
                    .to_string(),
            )
            .mime_str(match info.format.as_str() {
                "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                _ => "image/png",
            })
            .map_err(|e| CliError::Usage(format!("bad image mime: {}", e)))?;
        let form = reqwest::multipart::Form::new()
            .part("source", part)
            .text("caption", message.clone())
            .text("published", "true");
        let photo_path = format!("{}/photos", page_id);
        let result = client.post_multipart(&photo_path, form).await?;
        return finish_feed_post(client, result, json_mode, verb).await;
    }

    // Otherwise: upload photos unpublished, then one /feed call.
    let attached = if call.photos.is_empty() {
        Vec::new()
    } else {
        upload_photos_unpublished(client, page_id, call.photos).await?
    };
    let params = feed_params(
        &message,
        call.link,
        &attached,
        call.published,
        call.scheduled_unix,
    );
    let result = client.post_form(&path, &params).await?;
    finish_feed_post(client, result, json_mode, verb).await
}

/// Handle the /feed (or /photos) receipt + readback.
async fn finish_feed_post(
    client: &GraphClient,
    result: serde_json::Value,
    json_mode: bool,
    verb: &str,
) -> Result<(), CliError> {
    if client.is_dry_run() {
        print_out(
            json_mode,
            "dry-run: post not sent (see the DRY-RUN request line above)",
            &serde_json::json!({"dry_run": true}),
        );
        return Ok(());
    }
    let post_id = result
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::Api(format!("post call returned no id: {}", result)))?
        .to_string();
    // Readback: the post must exist.
    let after = client
        .get(&post_id, &[("fields", "id,permalink_url")])
        .await?;
    let permalink = after
        .get("permalink_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    print_out(
        json_mode,
        &format!("post {} (confirmed by readback):\n  id: {}\n  link: {}", verb, post_id, permalink),
        &serde_json::json!({"post_id": post_id, "permalink_url": permalink}),
    );
    Ok(())
}

/// Compose an episode announcement from `meta.json` contents and a
/// caller-supplied template. Placeholders: {title}, {topic}, {slug},
/// {duration} (m:ss from duration_secs). Pure — unit-tested below.
fn compose_episode_message(meta: &serde_json::Value, template: &str) -> Result<String, CliError> {
    let title = meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let topic = meta
        .get("topic")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let slug = meta
        .get("slug")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let duration_secs = meta
        .get("duration_secs")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    if title.is_empty() && topic.is_empty() {
        return Err(CliError::Usage(
            "episode meta.json has neither title nor topic".into(),
        ));
    }
    let total = duration_secs.round() as i64;
    let duration = format!("{}:{:02}", total / 60, total % 60);
    Ok(template
        .replace("{title}", if title.is_empty() { &topic } else { &title })
        .replace("{topic}", &topic)
        .replace("{slug}", &slug)
        .replace("{duration}", &duration))
}

/// `post episode --dir <dir> --template <template> [--link URL]`.
/// Reads `<dir>/meta.json` (Thought Station episode metadata: title,
/// topic, slug, duration_secs) and publishes the announcement text
/// composed from the caller-supplied template — the CLI invents no
/// wording. Placeholders: {title}, {topic}, {slug}, {duration} (m:ss).
pub async fn run_episode(
    client: &GraphClient,
    page_id: &str,
    dir: &std::path::Path,
    template: &str,
    link: Option<&str>,
    json_mode: bool,
) -> Result<(), CliError> {
    let meta_path = dir.join("meta.json");
    let meta_text = std::fs::read_to_string(&meta_path).map_err(|e| {
        CliError::Usage(format!(
            "cannot read episode meta.json at {}: {}",
            meta_path.display(),
            e
        ))
    })?;
    let meta: serde_json::Value = serde_json::from_str(&meta_text).map_err(|e| {
        CliError::Usage(format!("episode meta.json is not valid JSON: {}", e))
    })?;
    let message = compose_episode_message(&meta, template)?;
    let call = FeedCall {
        message: &message,
        link,
        photos: &[],
        published: true,
        scheduled_unix: None,
    };
    feed_post(client, page_id, &call, json_mode, "published (episode)").await
}

/// `post publish`
pub async fn run_publish(call: &FeedCall<'_>, client: &GraphClient, page_id: &str, json_mode: bool) -> Result<(), CliError> {
    let mut call = FeedCall { ..*call };
    call.published = true;
    call.scheduled_unix = None;
    feed_post(client, page_id, &call, json_mode, "published").await
}

/// `post schedule`
pub async fn run_schedule(
    call: &FeedCall<'_>,
    client: &GraphClient,
    page_id: &str,
    at: &str,
    timezone: &str,
    json_mode: bool,
) -> Result<(), CliError> {
    let when = parse_schedule_time(at, timezone)?;
    let mut call = FeedCall { ..*call };
    call.published = false;
    call.scheduled_unix = Some(when.timestamp());
    feed_post(
        client,
        page_id,
        &call,
        json_mode,
        &format!("scheduled for {} UTC", when.to_rfc3339()),
    )
    .await
}

/// `post draft`
pub async fn run_draft(call: &FeedCall<'_>, client: &GraphClient, page_id: &str, json_mode: bool) -> Result<(), CliError> {
    let mut call = FeedCall { ..*call };
    call.published = false;
    call.scheduled_unix = None;
    feed_post(client, page_id, &call, json_mode, "saved as draft").await
}

/// `post list`
pub async fn run_list(
    client: &GraphClient,
    page_id: &str,
    limit: usize,
    json_mode: bool,
) -> Result<(), CliError> {
    let path = format!("{}/feed", page_id);
    let data = client
        .get(
            &path,
            &[
                ("fields", "id,message,created_time,permalink_url"),
                ("limit", &limit.to_string()),
            ],
        )
        .await?;
    let items = data
        .get("data")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut human = String::new();
    for item in &items {
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("?");
        let when = item
            .get("created_time")
            .and_then(|v| v.as_str())
            .unwrap_or("?");
        let msg: String = item
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("(no text)")
            .chars()
            .take(80)
            .collect();
        let link = item
            .get("permalink_url")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        human.push_str(&format!("{}  {}  {}\n  {}\n", id, when, msg, link));
    }
    if human.is_empty() {
        human.push_str("(no posts found)");
    }
    print_out(json_mode, human.trim_end(), &data);
    Ok(())
}

/// `post delete` — readback: the post must be gone afterwards.
pub async fn run_delete(
    client: &GraphClient,
    post_id: &str,
    json_mode: bool,
) -> Result<(), CliError> {
    let result = client.delete(post_id).await?;
    if client.is_dry_run() {
        print_out(
            json_mode,
            "dry-run: delete not sent (see the DRY-RUN request line above)",
            &serde_json::json!({"dry_run": true, "post_id": post_id}),
        );
        return Ok(());
    }
    let _ = result; // DELETE returns {"success": true}.
    match client.get(post_id, &[("fields", "id")]).await {
        Ok(_) => Err(CliError::Api(format!(
            "unconfirmed: delete returned success but the post {} is still \
             readable. Check the Page before retrying.",
            post_id
        ))),
        Err(_) => {
            print_out(
                json_mode,
                &format!("post {} deleted (confirmed by readback)", post_id),
                &serde_json::json!({"post_id": post_id, "deleted": true}),
            );
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rag_meta() -> serde_json::Value {
        serde_json::json!({
            "title": "মডেল RAG এবং ফাইন টিউনিং",
            "topic": "মডেল RAG এবং ফাইন টিউনিং",
            "slug": "rag",
            "duration_secs": 368.04,
            "words": 828
        })
    }

    #[test]
    fn episode_template_substitutes_all_placeholders() {
        let msg = compose_episode_message(
            &rag_meta(),
            "নতুন এপিসোড: {title} ({duration}) — {topic} [{slug}]",
        )
        .unwrap();
        assert!(msg.contains("মডেল RAG এবং ফাইন টিউনিং"), "got: {}", msg);
        assert!(msg.contains("6:08"), "368s must format as 6:08, got: {}", msg);
        assert!(msg.contains("[rag]"), "got: {}", msg);
    }

    #[test]
    fn episode_template_falls_back_to_topic_when_title_missing() {
        let meta = serde_json::json!({"topic": "শুধু টপিক", "duration_secs": 61.0});
        let msg = compose_episode_message(&meta, "{title}").unwrap();
        assert_eq!(msg, "শুধু টপিক");
    }

    #[test]
    fn episode_meta_without_title_or_topic_is_usage_error() {
        let meta = serde_json::json!({"slug": "x"});
        assert!(compose_episode_message(&meta, "{title}").is_err());
    }
}
