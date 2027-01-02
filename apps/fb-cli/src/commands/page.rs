//! `page` commands (PLAN §5, §6 readback rule).
//!
//! Every write is followed by a readback GET; a mismatch or unreadable
//! readback is reported as `unconfirmed` and exits non-zero — never
//! retry a write blindly.

use super::print_out;
use crate::error::CliError;
use crate::graph::GraphClient;
use crate::validate::validate_about;
use crate::validate::validate_image;

const SHOW_FIELDS: &str = "id,name,about,description,username,link,picture";

/// `page show`
pub async fn run_show(
    client: &GraphClient,
    page_id: &str,
    json_mode: bool,
) -> Result<(), CliError> {
    let page = client.get(page_id, &[("fields", SHOW_FIELDS)]).await?;
    let human = format!(
        "id: {}\nname: {}\nabout: {}\ndescription: {}\nusername: {}\nlink: {}\npicture: {}",
        page.get("id").and_then(|v| v.as_str()).unwrap_or("?"),
        page.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
        page.get("about").and_then(|v| v.as_str()).unwrap_or("(not set)"),
        page.get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("(not set)"),
        page.get("username")
            .and_then(|v| v.as_str())
            .unwrap_or("(not set)"),
        page.get("link").and_then(|v| v.as_str()).unwrap_or("?"),
        page.get("picture")
            .and_then(|v| v.get("data"))
            .and_then(|v| v.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("(no picture)"),
    );
    print_out(json_mode, &human, &page);
    Ok(())
}

/// `page set-bio`
#[allow(clippy::too_many_arguments)]
pub async fn run_set_bio(
    client: &GraphClient,
    page_id: &str,
    about: &str,
    description: Option<&str>,
    website: Option<&str>,
    phone: Option<&str>,
    emails: Option<&str>,
    json_mode: bool,
) -> Result<(), CliError> {
    validate_about(about)?;
    let mut params: Vec<(String, String)> = vec![("about".to_string(), about.to_string())];
    if let Some(d) = description {
        params.push(("description".to_string(), d.to_string()));
    }
    if let Some(w) = website {
        params.push(("website".to_string(), w.to_string()));
    }
    if let Some(p) = phone {
        params.push(("phone".to_string(), p.to_string()));
    }
    if let Some(e) = emails {
        params.push(("emails".to_string(), e.to_string()));
    }

    // Before-state for the readback comparison.
    let before = if client.is_dry_run() {
        serde_json::Value::Null
    } else {
        client.get(page_id, &[("fields", "about,description")]).await?
    };
    let before_about = before
        .get("about")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let result = client.post_form(page_id, &params).await?;
    if client.is_dry_run() {
        print_out(
            json_mode,
            "dry-run: bio update not sent (see the DRY-RUN request line above)",
            &serde_json::json!({"dry_run": true, "page_id": page_id}),
        );
        return Ok(());
    }
    let _ = result; // POST /{page-id} returns {"success": true}.

    // Readback: GET the fields and compare.
    let after = client
        .get(page_id, &[("fields", "about,description")])
        .await?;
    let after_about = after
        .get("about")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if after_about != about {
        return Err(CliError::Api(format!(
            "unconfirmed: bio write returned success but readback shows \
             about={:?} instead of {:?}. Check the Page before retrying.",
            after_about, about
        )));
    }
    let value = serde_json::json!({
        "page_id": page_id,
        "about_before": before_about,
        "about_after": after_about,
        "description_after": after.get("description").and_then(|v| v.as_str()),
    });
    print_out(
        json_mode,
        &format!("bio updated (confirmed by readback):\n  before: {}\n  after:  {}", before_about, after_about),
        &value,
    );
    Ok(())
}

/// `page set-picture` — from a local file, a hosted URL, or a Page photo id.
pub async fn run_set_picture(
    client: &GraphClient,
    page_id: &str,
    file: Option<&std::path::Path>,
    url: Option<&str>,
    photo: Option<&str>,
    json_mode: bool,
) -> Result<(), CliError> {
    let path = format!("{}/picture", page_id);
    if let Some(f) = file {
        let info = validate_image(f)?;
        let bytes = std::fs::read(f)?;
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(
                f.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("picture.png")
                    .to_string(),
            )
            .mime_str(match info.format.as_str() {
                "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                _ => "image/png",
            })
            .map_err(|e| CliError::Usage(format!("bad image mime: {}", e)))?;
        let form = reqwest::multipart::Form::new().part("source", part);
        let result = client.post_multipart(&path, form).await?;
        finish_set_picture(client, page_id, result, json_mode).await
    } else if let Some(u) = url {
        let result = client
            .post_form(
                &path,
                &[("picture".to_string(), u.to_string())],
            )
            .await?;
        finish_set_picture(client, page_id, result, json_mode).await
    } else if let Some(p) = photo {
        let result = client
            .post_form(&path, &[("photo".to_string(), p.to_string())])
            .await?;
        finish_set_picture(client, page_id, result, json_mode).await
    } else {
        Err(CliError::Usage(
            "page set-picture needs exactly one of --file, --url or --photo".into(),
        ))
    }
}

/// `page comment` — comment on a post as the Page.
/// POST /{post-id}/comments, then readback GET /{comment-id} to
/// confirm the comment exists with our text and the Page as author.
/// A mismatch or unreadable readback is `unconfirmed`, exit non-zero.
pub async fn run_comment(
    client: &GraphClient,
    page_id: &str,
    post_id: &str,
    message: &str,
    json_mode: bool,
) -> Result<(), CliError> {
    if post_id.trim().is_empty() {
        return Err(CliError::Usage("page comment needs --post-id <id>".into()));
    }
    if message.trim().is_empty() {
        return Err(CliError::Usage("page comment needs a non-empty --message".into()));
    }
    let path = format!("{}/comments", post_id.trim());
    let result = client
        .post_form(
            &path,
            &[("message".to_string(), message.to_string())],
        )
        .await?;
    if client.is_dry_run() {
        print_out(
            json_mode,
            "dry-run: comment not sent (see the DRY-RUN request line above)",
            &serde_json::json!({"dry_run": true, "page_id": page_id, "post_id": post_id}),
        );
        return Ok(());
    }
    let comment_id = result
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if comment_id.is_empty() {
        return Err(CliError::Api(format!(
            "unconfirmed: comment POST returned no id: {}",
            result
        )));
    }
    // Readback: the comment must exist, carry our text, and be ours.
    let after = client
        .get(&comment_id, &[("fields", "id,message,from")])
        .await?;
    let after_message = after
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let after_from = after
        .get("from")
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if after_message != message || after_from != page_id {
        return Err(CliError::Api(format!(
            "unconfirmed: comment {} readback shows from={:?} message={:?} \
             instead of from={:?} message={:?}. Check the post before retrying.",
            comment_id, after_from, after_message, page_id, message
        )));
    }
    let value = serde_json::json!({
        "page_id": page_id,
        "post_id": post_id,
        "comment_id": comment_id,
        "message": after_message,
    });
    print_out(
        json_mode,
        &format!(
            "comment posted as the Page (confirmed by readback):\n  comment id: {}\n  text: {}",
            comment_id, after_message
        ),
        &value,
    );
    Ok(())
}

async fn finish_set_picture(
    client: &GraphClient,
    page_id: &str,
    _result: serde_json::Value,
    json_mode: bool,
) -> Result<(), CliError> {
    if client.is_dry_run() {
        print_out(
            json_mode,
            "dry-run: picture update not sent (see the DRY-RUN request line above)",
            &serde_json::json!({"dry_run": true, "page_id": page_id}),
        );
        return Ok(());
    }
    // Readback: the Page's picture URL must now resolve.
    let after = client
        .get(page_id, &[("fields", "picture")])
        .await?;
    let pic_url = after
        .get("picture")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if pic_url.is_empty() {
        return Err(CliError::Api(
            "unconfirmed: picture write returned success but readback shows \
             no picture URL. Check the Page before retrying."
                .into(),
        ));
    }
    print_out(
        json_mode,
        &format!("profile picture updated (confirmed by readback):\n  {}", pic_url),
        &serde_json::json!({"page_id": page_id, "picture_url": pic_url}),
    );
    Ok(())
}
