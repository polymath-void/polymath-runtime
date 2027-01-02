//! Input validation (PLAN §5 `validate.rs`, §6 rules).
//!
//! - `about` (Page bio): max 100 characters (Meta's figure; chars, not
//!   bytes — the bio is Bengali).
//! - Schedule window: 10 minutes – 30 days ahead (safe under every
//!   Graph version; Meta's own docs disagree between 30 and 75 days).
//! - Images: JPEG/PNG/GIF, ≤ 10 MB, at least 200×200 px.

use crate::error::CliError;
use chrono::{DateTime, FixedOffset, NaiveDateTime, TimeZone, Utc};
use std::path::Path;

pub const ABOUT_MAX_CHARS: usize = 100;
pub const IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const IMAGE_MIN_DIM: u32 = 200;

/// Schedule window, in seconds ahead of now.
pub const SCHEDULE_MIN_SECS: i64 = 10 * 60;
pub const SCHEDULE_MAX_SECS: i64 = 30 * 24 * 60 * 60;

pub fn validate_about(about: &str) -> Result<(), CliError> {
    let n = about.chars().count();
    if n > ABOUT_MAX_CHARS {
        return Err(CliError::Usage(format!(
            "`about` is {} characters; Meta allows at most {}",
            n, ABOUT_MAX_CHARS
        )));
    }
    if about.trim().is_empty() {
        return Err(CliError::Usage("`about` must not be empty".into()));
    }
    Ok(())
}

/// Parse a schedule time like "2026-12-22 10:00" in the given timezone
/// ("Asia/Dhaka" or "UTC") and enforce the 10 min – 30 day window.
/// Returns the instant in UTC.
pub fn parse_schedule_time(s: &str, timezone: &str) -> Result<DateTime<Utc>, CliError> {
    let offset = match timezone {
        "Asia/Dhaka" => FixedOffset::east_opt(6 * 3600)
            .ok_or_else(|| CliError::Usage("bad fixed offset".into()))?,
        "UTC" => FixedOffset::east_opt(0)
            .ok_or_else(|| CliError::Usage("bad fixed offset".into()))?,
        other => {
            return Err(CliError::Usage(format!(
                "unsupported timezone {:?}: only Asia/Dhaka and UTC are \
                 supported (no tz database in this build)",
                other
            )))
        }
    };
    let naive = NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M")
        .or_else(|_| NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M:%S"))
        .map_err(|_| {
            CliError::Usage(format!(
                "bad schedule time {:?}: use \"YYYY-MM-DD HH:MM\" (e.g. \
                 \"2026-12-22 10:00\")",
                s
            ))
        })?;
    let local = offset
        .from_local_datetime(&naive)
        .single()
        .ok_or_else(|| CliError::Usage(format!("ambiguous schedule time {:?}", s)))?;
    let utc = local.with_timezone(&Utc);
    let now = Utc::now();
    let delta = (utc - now).num_seconds();
    if delta < SCHEDULE_MIN_SECS {
        return Err(CliError::Usage(format!(
            "schedule time is {} seconds ahead; posts must be scheduled at \
             least 10 minutes ahead",
            delta
        )));
    }
    if delta > SCHEDULE_MAX_SECS {
        return Err(CliError::Usage(format!(
            "schedule time is {} days ahead; posts can be scheduled at most \
             30 days ahead",
            delta / 86_400
        )));
    }
    Ok(utc)
}

/// Information about an image file that passed validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageInfo {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
}

/// Validate an image for upload: exists, ≤ 10 MB, PNG/JPEG/GIF,
/// at least 200×200 px. Reads only the header for dimensions.
pub fn validate_image(path: &Path) -> Result<ImageInfo, CliError> {
    let meta = std::fs::metadata(path).map_err(|e| {
        CliError::Usage(format!("cannot read image {:?}: {}", path, e))
    })?;
    if meta.len() > IMAGE_MAX_BYTES {
        return Err(CliError::Usage(format!(
            "image {:?} is {} bytes; the limit is {} bytes (10 MB)",
            path,
            meta.len(),
            IMAGE_MAX_BYTES
        )));
    }
    let reader = image::ImageReader::open(path)
        .map_err(|e| CliError::Usage(format!("cannot open image {:?}: {}", path, e)))?;
    let reader = reader
        .with_guessed_format()
        .map_err(|e| CliError::Usage(format!("cannot detect image format {:?}: {}", path, e)))?;
    let format = reader
        .format()
        .ok_or_else(|| CliError::Usage(format!("unknown image format for {:?}", path)))?;
    let format_name = match format {
        image::ImageFormat::Png => "png",
        image::ImageFormat::Jpeg => "jpeg",
        image::ImageFormat::Gif => "gif",
        other => {
            return Err(CliError::Usage(format!(
                "unsupported image format {:?} for {:?}: use PNG, JPEG or GIF",
                other, path
            )))
        }
    };
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| CliError::Usage(format!("cannot read image dimensions {:?}: {}", path, e)))?;
    if width < IMAGE_MIN_DIM || height < IMAGE_MIN_DIM {
        return Err(CliError::Usage(format!(
            "image {:?} is {}x{} px; Meta requires at least {}x{} px",
            path, width, height, IMAGE_MIN_DIM, IMAGE_MIN_DIM
        )));
    }
    Ok(ImageInfo {
        format: format_name.to_string(),
        width,
        height,
        bytes: meta.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    #[test]
    fn about_exactly_100_chars_is_ok() {
        assert!(validate_about(&"x".repeat(100)).is_ok());
    }

    #[test]
    fn about_101_chars_is_rejected() {
        let err = validate_about(&"x".repeat(101)).unwrap_err();
        assert_eq!(err.exit_code(), 1);
    }

    #[test]
    fn about_counts_chars_not_bytes() {
        // Bengali: each char is 3 bytes. 100 Bengali chars must pass.
        let s = "অ".repeat(100);
        assert!(validate_about(&s).is_ok());
        assert!(validate_about(&"অ".repeat(101)).is_err());
    }

    /// Format an instant as a Dhaka-local "YYYY-MM-DD HH:MM" string,
    /// which is what `parse_schedule_time(..., "Asia/Dhaka")` reads.
    fn dhaka_string(instant: chrono::DateTime<Utc>) -> String {
        let dhaka = FixedOffset::east_opt(6 * 3600).unwrap();
        instant.with_timezone(&dhaka).format("%Y-%m-%d %H:%M").to_string()
    }

    #[test]
    fn schedule_too_soon_is_rejected() {
        let soon = dhaka_string(Utc::now() + Duration::minutes(5));
        assert!(parse_schedule_time(&soon, "Asia/Dhaka").is_err());
    }

    #[test]
    fn schedule_30_minutes_ahead_is_ok() {
        let t = dhaka_string(Utc::now() + Duration::minutes(30));
        assert!(parse_schedule_time(&t, "Asia/Dhaka").is_ok());
    }

    #[test]
    fn schedule_too_far_is_rejected() {
        let t = dhaka_string(Utc::now() + Duration::days(31));
        assert!(parse_schedule_time(&t, "Asia/Dhaka").is_err());
    }

    #[test]
    fn schedule_bad_format_is_rejected() {
        assert!(parse_schedule_time("tomorrow 10am", "Asia/Dhaka").is_err());
    }

    #[test]
    fn image_too_small_is_rejected() {
        // Build a real 100x100 PNG in a temp dir.
        let dir = std::env::temp_dir().join("fb-cli-test-small");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("small.png");
        let img = image::RgbImage::new(100, 100);
        img.save(&path).unwrap();
        let err = validate_image(&path).unwrap_err();
        assert_eq!(err.exit_code(), 1);
        assert!(err.to_string().contains("100x100"));
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn image_200x200_is_ok() {
        let dir = std::env::temp_dir().join("fb-cli-test-ok");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ok.png");
        let img = image::RgbImage::new(200, 200);
        img.save(&path).unwrap();
        let info = validate_image(&path).unwrap();
        assert_eq!((info.width, info.height), (200, 200));
        assert_eq!(info.format, "png");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn image_over_10mb_is_rejected() {
        let dir = std::env::temp_dir().join("fb-cli-test-big");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.png");
        // Sparse file: size check fires before any decode.
        let f = std::fs::File::create(&path).unwrap();
        f.set_len(IMAGE_MAX_BYTES + 1).unwrap();
        drop(f);
        let err = validate_image(&path).unwrap_err();
        assert_eq!(err.exit_code(), 1);
        std::fs::remove_file(&path).unwrap();
    }
}
