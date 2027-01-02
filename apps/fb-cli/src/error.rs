//! Error types and exit codes (PLAN §5 "Error model").
//!
//! Exit codes: 0 ok, 1 usage/validation, 2 auth (incl. Graph 190),
//! 3 permission (missing scope or Page task), 4 rate-limited,
//! 5 API/transport error. After an uncertain write the caller must
//! read back state first and report confirmed / unconfirmed / not done
//! — never retry a write blindly.

use thiserror::Error;

/// A Graph API error object: `{ "error": { "code", "message",
/// "error_subcode", "error_data", ... } }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphError {
    pub code: i64,
    pub subcode: Option<i64>,
    pub message: String,
}

impl GraphError {
    /// Map a Graph error code to the CLI exit-code family.
    pub fn exit_code(&self) -> i32 {
        match self.code {
            // 190: invalid / expired OAuth token (subcodes 463 expired,
            // 458 app not installed, 467 password changed).
            190 => 2,
            // 200: permission error (missing scope or Page task).
            200 => 3,
            // Throttling: 4, 17, 32, 613, 80001 (Pages BUC).
            4 | 17 | 32 | 613 | 80001 => 4,
            _ => 5,
        }
    }

    pub fn plain_message(&self) -> String {
        match self.code {
            190 => format!(
                "Token invalid/expired (Graph error 190{}). Re-mint it \
                 (see SETUP.md §2 steps 2–5) and store it again.",
                self.subcode
                    .map(|s| format!(" subcode {}", s))
                    .unwrap_or_default()
            ),
            200 => format!(
                "Permission denied (Graph error 200): {}. Check the token \
                 carries the needed scopes and the Page task (MANAGE / \
                 CREATE_CONTENT).",
                self.message
            ),
            4 | 17 | 32 | 613 | 80001 => format!(
                "Rate-limited by Facebook (Graph error {}). Backoff was \
                 applied; retry later.",
                self.code
            ),
            _ => format!("Facebook API error {}: {}", self.code, self.message),
        }
    }
}

impl std::fmt::Display for GraphError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Graph error {}: {}", self.code, self.message)
    }
}

impl std::error::Error for GraphError {}

#[derive(Debug, Error)]
pub enum CliError {
    #[error("Usage/validation error: {0}")]
    Usage(String),

    #[error("Auth error: {0}")]
    Auth(String),

    #[error("Permission error: {0}")]
    Permission(String),

    #[error("Rate-limited: {0}")]
    RateLimited(String),

    #[error("API error: {0}")]
    Api(String),

    #[error("Transport error: {0}")]
    Transport(String),

    #[error("Config error: {0}")]
    Config(String),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Graph(#[from] GraphError),
}

impl CliError {
    pub fn exit_code(&self) -> i32 {
        match self {
            CliError::Usage(_) => 1,
            CliError::Auth(_) => 2,
            CliError::Permission(_) => 3,
            CliError::RateLimited(_) => 4,
            CliError::Api(_) | CliError::Transport(_) | CliError::Config(_) | CliError::Io(_) => 5,
            CliError::Graph(g) => g.exit_code(),
        }
    }

    /// Plain-language message plus what to do next.
    pub fn plain_message(&self) -> String {
        match self {
            CliError::Graph(g) => g.plain_message(),
            CliError::Auth(msg) => format!(
                "{}. Mint a Page token per SETUP.md and store it with \
                 `fb-cli auth store` (or set FB_PAGE_TOKEN).",
                msg
            ),
            other => other.to_string(),
        }
    }
}

/// Replace every occurrence of each secret in `text` with `***`.
/// Used on every URL, header and log line before it is printed, so a
/// token never appears in output, logs, or test captures.
pub fn redact(text: &str, secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.is_empty() {
            continue;
        }
        out = out.replace(secret, "***");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_replaces_token_everywhere() {
        let token = "EAABSecretToken123";
        let url = format!(
            "https://graph.facebook.com/v27.0/me?access_token={}",
            token
        );
        let redacted = redact(&url, &[token]);
        assert!(!redacted.contains(token));
        assert!(redacted.contains("access_token=***"));
    }

    #[test]
    fn redact_ignores_empty_secrets() {
        assert_eq!(redact("abc", &[""]), "abc");
    }

    #[test]
    fn graph_190_maps_to_auth_exit_code() {
        let g = GraphError {
            code: 190,
            subcode: Some(463),
            message: "Error validating access token".into(),
        };
        assert_eq!(g.exit_code(), 2);
        assert!(g.plain_message().contains("Re-mint"));
    }

    #[test]
    fn graph_200_maps_to_permission_exit_code() {
        let g = GraphError {
            code: 200,
            subcode: None,
            message: "Permissions error".into(),
        };
        assert_eq!(g.exit_code(), 3);
    }

    #[test]
    fn graph_rate_limit_maps_to_exit_code_4() {
        for code in [4, 17, 32, 613, 80001] {
            let g = GraphError {
                code,
                subcode: None,
                message: "throttled".into(),
            };
            assert_eq!(g.exit_code(), 4, "code {}", code);
        }
    }
}
