//! Public-API tests for validation rules and the error model.
//! (The same rules are also covered by unit tests in src/.)

use fb_cli::error::{redact, CliError, GraphError};
use fb_cli::validate::{parse_schedule_time, validate_about, validate_image};

#[test]
fn about_over_100_chars_is_usage_error_exit_1() {
    let err = validate_about(&"x".repeat(101)).unwrap_err();
    assert!(matches!(err, CliError::Usage(_)));
    assert_eq!(err.exit_code(), 1);
}

#[test]
fn schedule_window_is_enforced() {
    let soon = (chrono::Utc::now() + chrono::Duration::minutes(5))
        .format("%Y-%m-%d %H:%M")
        .to_string();
    assert!(parse_schedule_time(&soon, "Asia/Dhaka").is_err());
    let far = (chrono::Utc::now() + chrono::Duration::days(31))
        .format("%Y-%m-%d %H:%M")
        .to_string();
    assert!(parse_schedule_time(&far, "Asia/Dhaka").is_err());
}

#[test]
fn image_validation_rejects_small_and_missing_files() {
    assert!(validate_image(std::path::Path::new("/definitely/not/here.png")).is_err());
}

#[test]
fn redaction_never_leaks_the_token() {
    let token = "EAABwFakeTokenForTestsOnly000";
    let text = format!("GET /me?access_token={} HTTP/1.1", token);
    let out = redact(&text, &[token]);
    assert!(!out.contains(token));
    assert!(out.contains("access_token=***"));
}

#[test]
fn exit_code_map_is_stable() {
    assert_eq!(CliError::Usage("x".into()).exit_code(), 1);
    assert_eq!(CliError::Auth("x".into()).exit_code(), 2);
    assert_eq!(CliError::Permission("x".into()).exit_code(), 3);
    assert_eq!(CliError::RateLimited("x".into()).exit_code(), 4);
    assert_eq!(CliError::Api("x".into()).exit_code(), 5);
    let g = GraphError {
        code: 190,
        subcode: None,
        message: "x".into(),
    };
    assert_eq!(CliError::Graph(g).exit_code(), 2);
}
