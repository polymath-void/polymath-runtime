//! Token resolution, storage and config (PLAN §2.3, §5).
//!
//! Token sources, in order:
//!   1. `FB_PAGE_TOKEN` env var (Muse-driven mode: the parent agent
//!      resolves the Secure Vault credential and passes it at invocation
//!      time; the CLI never prints or writes it).
//!   2. OS keyring (`fb-cli` / `page-token`) — direct-terminal mode.
//!   3. `~/.config/fb-cli/credentials.toml` (mode 0600, fallback
//!      when no keyring is available). Contains only the token.
//!
//! No password, no login, ever. The CLI cannot mint a token; the user
//! mints it himself per SETUP.md.

use crate::error::CliError;
use directories::ProjectDirs;
use serde::Deserialize;
use std::path::PathBuf;

pub const ENV_TOKEN: &str = "FB_PAGE_TOKEN";
pub const KEYRING_SERVICE: &str = "fb-cli";
pub const KEYRING_USER: &str = "page-token";
pub const DEFAULT_PAGE_ID: &str = "1514440985090191";
pub const DEFAULT_GRAPH_VERSION: &str = "v27.0";
pub const DEFAULT_TIMEZONE: &str = "Asia/Dhaka";

#[derive(Debug, Clone, Deserialize)]
pub struct FileConfig {
    pub page_id: Option<String>,
    pub graph_version: Option<String>,
    pub timezone: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub page_id: String,
    pub graph_version: String,
    pub timezone: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            page_id: DEFAULT_PAGE_ID.to_string(),
            graph_version: DEFAULT_GRAPH_VERSION.to_string(),
            timezone: DEFAULT_TIMEZONE.to_string(),
        }
    }
}

pub fn project_dirs() -> Result<ProjectDirs, CliError> {
    ProjectDirs::from("dev.polymath-void", "polymath-void", "fb-cli")
        .ok_or_else(|| CliError::Config("cannot determine config directory".into()))
}

pub fn config_path() -> Result<PathBuf, CliError> {
    Ok(project_dirs()?.config_dir().join("config.toml"))
}

pub fn credentials_path() -> Result<PathBuf, CliError> {
    Ok(project_dirs()?.config_dir().join("credentials.toml"))
}

/// Load `~/.config/fb-cli/config.toml` if present; missing file or
/// missing keys fall back to defaults. No secrets live in config, ever.
pub fn load_config() -> Config {
    let mut cfg = Config::default();
    if let Ok(path) = config_path() {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(file) = toml::from_str::<FileConfig>(&text) {
                if let Some(v) = file.page_id {
                    if !v.trim().is_empty() {
                        cfg.page_id = v;
                    }
                }
                if let Some(v) = file.graph_version {
                    if !v.trim().is_empty() {
                        cfg.graph_version = v;
                    }
                }
                if let Some(v) = file.timezone {
                    if !v.trim().is_empty() {
                        cfg.timezone = v;
                    }
                }
            }
        }
    }
    cfg
}

fn read_token_file() -> Option<String> {
    let path = credentials_path().ok()?;
    let text = std::fs::read_to_string(&path).ok()?;
    #[derive(Deserialize)]
    struct Creds {
        page_token: Option<String>,
    }
    let creds: Creds = toml::from_str(&text).ok()?;
    creds.page_token.filter(|t| !t.trim().is_empty())
}

/// Resolve the Page access token from env → keyring → credentials file.
pub fn resolve_token() -> Result<String, CliError> {
    if let Ok(t) = std::env::var(ENV_TOKEN) {
        if !t.trim().is_empty() {
            return Ok(t.trim().to_string());
        }
    }
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        if let Ok(t) = entry.get_password() {
            if !t.trim().is_empty() {
                return Ok(t.trim().to_string());
            }
        }
    }
    if let Some(t) = read_token_file() {
        return Ok(t);
    }
    Err(CliError::Auth(
        "no Page access token found (checked FB_PAGE_TOKEN, OS keyring, \
         and ~/.config/fb-cli/credentials.toml)"
            .into(),
    ))
}

/// Store a token in the OS keyring; if no keyring is available, fall
/// back to `~/.config/fb-cli/credentials.toml` with mode 0600.
/// The token is never echoed or logged.
pub fn store_token(token: &str) -> Result<&'static str, CliError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(CliError::Usage("empty token: nothing to store".into()));
    }
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        match entry.set_password(token) {
            Ok(()) => return Ok("keyring"),
            Err(e) => eprintln!("warning: keyring unavailable ({}), falling back to file", e),
        }
    }
    let path = credentials_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let body = format!("page_token = {:?}\n", token);
    std::fs::write(&path, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok("file")
}

/// Result of `auth status`: proves the token is alive and lists the
/// scopes it carries, plus the Page it reaches.
#[derive(Debug, Clone, serde::Serialize)]
pub struct AuthStatus {
    pub token_alive: bool,
    pub page_id: String,
    pub page_name: Option<String>,
    pub granted_scopes: Vec<String>,
    pub declined_scopes: Vec<String>,
}
