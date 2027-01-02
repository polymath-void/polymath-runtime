//! Graph API client (PLAN §5 `graph.rs`).
//!
//! - Base URL `https://graph.facebook.com/<version>/`, version pinned
//!   in config (default v27.0, confirm at Step 4).
//! - Auth is a Page access token sent as the `access_token` query
//!   parameter (PLAN §9: placement to confirm at Vault registration;
//!   `bearer_header` is the fallback).
//! - Every printed URL / header / log line passes through
//!   `crate::error::redact` first: the token never appears in output.
//! - Throttling errors (4, 17, 32, 613, 80001) are retried with
//!   exponential backoff (1s, 2s, 4s, max 3 attempts). A throttled
//!   request is rejected before it executes, so retrying it is safe.
//! - Rate-limit headers (`X-App-Usage`, `X-Page-Usage`,
//!   `X-Business-Use-Case-Usage`) are read on every response; a value
//!   above 80% prints a warning.
//!
//! Test seam: `FB_GRAPH_BASE_URL` (env) overrides the base URL. It is
//! documented as test-only; production never sets it. Integration tests
//! point it at a local mock HTTP server — no real network in tests.

use crate::error::{redact, CliError, GraphError};
use serde_json::Value;

const MAX_ATTEMPTS: u32 = 3;
const RATE_LIMIT_CODES: [i64; 5] = [4, 17, 32, 613, 80001];

#[derive(Debug, Clone)]
pub struct GraphClient {
    base_url: String,
    token: String,
    client: reqwest::Client,
    dry_run: bool,
    verbose: bool,
}

impl GraphClient {
    pub fn new(token: String, version: &str, dry_run: bool, verbose: bool) -> Self {
        let base_url = std::env::var("FB_GRAPH_BASE_URL").unwrap_or_else(|_| {
            format!("https://graph.facebook.com/v{}/", version.trim_start_matches('v').trim())
        });
        // Normalise: keep exactly one trailing slash.
        let base_url = format!("{}/", base_url.trim_end_matches('/'));
        Self {
            base_url,
            token,
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .expect("reqwest client builds"),
            dry_run,
            verbose,
        }
    }

    pub fn is_dry_run(&self) -> bool {
        self.dry_run
    }

    fn redacted_url(&self, path: &str) -> String {
        let url = format!("{}{}", self.base_url, path.trim_start_matches('/'));
        redact(&url, &[&self.token])
    }

    /// Print a request line with the token redacted.
    fn log_request(&self, method: &str, path: &str, params: &[(String, String)]) {
        if self.verbose || self.dry_run {
            let param_str = params
                .iter()
                .map(|(k, v)| format!("{}={}", k, redact(v, &[&self.token])))
                .collect::<Vec<_>>()
                .join("&");
            eprintln!(
                "{} {} {} {}",
                if self.dry_run { "DRY-RUN" } else { "REQ" },
                method,
                self.redacted_url(path),
                param_str
            );
        }
    }

    /// Warn when any rate-limit usage header is above 80%.
    fn check_rate_headers(&self, headers: &reqwest::header::HeaderMap) {
        for name in ["x-app-usage", "x-page-usage", "x-business-use-case-usage"] {
            if let Some(v) = headers.get(name).and_then(|h| h.to_str().ok()) {
                if let Ok(json) = serde_json::from_str::<Value>(v) {
                    for key in ["call_count", "total_cputime", "total_time"] {
                        if let Some(n) = json.get(key).and_then(|x| x.as_u64()) {
                            if n > 80 {
                                eprintln!(
                                    "warning: Facebook rate-limit usage {}={}% on {} — slow down",
                                    key, n, name
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    fn parse_body(text: &str, status: reqwest::StatusCode) -> Result<Value, CliError> {
        let value: Value = serde_json::from_str(text).map_err(|_| {
            CliError::Api(format!(
                "Facebook returned HTTP {} with a non-JSON body: {}",
                status,
                text.chars().take(300).collect::<String>()
            ))
        })?;
        if !status.is_success() {
            if let Some(err) = value.get("error") {
                let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
                let subcode = err.get("error_subcode").and_then(|c| c.as_i64());
                let message = err
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("unknown error")
                    .to_string();
                return Err(CliError::Graph(GraphError {
                    code,
                    subcode,
                    message,
                }));
            }
            return Err(CliError::Api(format!(
                "Facebook returned HTTP {}: {}",
                status,
                text.chars().take(300).collect::<String>()
            )));
        }
        Ok(value)
    }

    /// GET `<base>/<path>?access_token=***&<params>`.
    pub async fn get(&self, path: &str, params: &[(&str, &str)]) -> Result<Value, CliError> {
        let owned: Vec<(String, String)> = params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        self.log_request("GET", path, &owned);
        if self.dry_run {
            return Ok(Value::Null);
        }
        let mut attempt = 0;
        loop {
            attempt += 1;
            let url = format!("{}{}", self.base_url, path.trim_start_matches('/'));
            let resp = self
                .client
                .get(&url)
                .query(&[("access_token", self.token.as_str())])
                .query(params)
                .send()
                .await
                .map_err(|e| CliError::Transport(e.to_string()))?;
            let status = resp.status();
            let headers = resp.headers().clone();
            self.check_rate_headers(&headers);
            let text = resp
                .text()
                .await
                .map_err(|e| CliError::Transport(e.to_string()))?;
            match Self::parse_body(&text, status) {
                Ok(v) => return Ok(v),
                Err(CliError::Graph(g)) if RATE_LIMIT_CODES.contains(&g.code) && attempt < MAX_ATTEMPTS => {
                    let backoff = std::time::Duration::from_secs(1 << (attempt - 1));
                    eprintln!(
                        "rate-limited (Graph error {}), backing off {:?} (attempt {}/{})",
                        g.code, backoff, attempt, MAX_ATTEMPTS
                    );
                    tokio::time::sleep(backoff).await;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// POST `<base>/<path>` with form-encoded params + access_token query.
    pub async fn post_form(
        &self,
        path: &str,
        params: &[(String, String)],
    ) -> Result<Value, CliError> {
        self.log_request("POST", path, params);
        if self.dry_run {
            return Ok(Value::Null);
        }
        let mut attempt = 0;
        loop {
            attempt += 1;
            let url = format!("{}{}", self.base_url, path.trim_start_matches('/'));
            let resp = self
                .client
                .post(&url)
                .query(&[("access_token", self.token.as_str())])
                .form(params)
                .send()
                .await
                .map_err(|e| CliError::Transport(e.to_string()))?;
            let status = resp.status();
            let headers = resp.headers().clone();
            self.check_rate_headers(&headers);
            let text = resp
                .text()
                .await
                .map_err(|e| CliError::Transport(e.to_string()))?;
            match Self::parse_body(&text, status) {
                Ok(v) => return Ok(v),
                Err(CliError::Graph(g)) if RATE_LIMIT_CODES.contains(&g.code) && attempt < MAX_ATTEMPTS => {
                    let backoff = std::time::Duration::from_secs(1 << (attempt - 1));
                    eprintln!(
                        "rate-limited (Graph error {}), backing off {:?} (attempt {}/{})",
                        g.code, backoff, attempt, MAX_ATTEMPTS
                    );
                    tokio::time::sleep(backoff).await;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// DELETE `<base>/<path>?access_token=***`.
    pub async fn delete(&self, path: &str) -> Result<Value, CliError> {
        self.log_request("DELETE", path, &[]);
        if self.dry_run {
            return Ok(Value::Null);
        }
        let url = format!("{}{}", self.base_url, path.trim_start_matches('/'));
        let resp = self
            .client
            .delete(&url)
            .query(&[("access_token", self.token.as_str())])
            .send()
            .await
            .map_err(|e| CliError::Transport(e.to_string()))?;
        let status = resp.status();
        let headers = resp.headers().clone();
        self.check_rate_headers(&headers);
        let text = resp
            .text()
            .await
            .map_err(|e| CliError::Transport(e.to_string()))?;
        Self::parse_body(&text, status)
    }

    /// POST `<base>/<path>` with a multipart body + access_token query.
    /// Used for picture/photo uploads (`source` part).
    pub async fn post_multipart(
        &self,
        path: &str,
        form: reqwest::multipart::Form,
    ) -> Result<Value, CliError> {
        self.log_request("POST", path, &[("multipart".to_string(), "<file bytes>".to_string())]);
        if self.dry_run {
            return Ok(Value::Null);
        }
        // No retry loop here: reqwest consumes the Form on send(), so a
        // throttled upload is reported and the caller retries manually.
        let url = format!("{}{}", self.base_url, path.trim_start_matches('/'));
        let resp = self
            .client
            .post(&url)
            .query(&[("access_token", self.token.as_str())])
            .multipart(form)
            .send()
            .await
            .map_err(|e| CliError::Transport(e.to_string()))?;
        let status = resp.status();
        let headers = resp.headers().clone();
        self.check_rate_headers(&headers);
        let text = resp
            .text()
            .await
            .map_err(|e| CliError::Transport(e.to_string()))?;
        Self::parse_body(&text, status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: the version must keep its leading `v` — Meta
    /// rejects `/27.0/...` ("Unknown path components"). Both spellings
    /// of the configured version must yield `/v27.0/`.
    #[test]
    fn base_url_keeps_version_v_prefix() {
        std::env::remove_var("FB_GRAPH_BASE_URL");
        for version in ["v27.0", "27.0"] {
            let client = GraphClient::new("token".into(), version, false, false);
            assert_eq!(
                client.base_url,
                "https://graph.facebook.com/v27.0/",
                "version {version:?} must build /v27.0/"
            );
        }
    }
}
