//! `polymath.yaml` / `polymath.test.yaml` parsing, validation, and the
//! `prun config` read/write path.
//!
//! Schema: standard YAML 1.2, our own schema (decision #14). Unknown keys
//! are an ERROR at every level (fail closed — a typo must never be
//! silently ignored). Sandbox defaults are decision #18: 512 MB, 1 CPU,
//! network internal-only. `prun config set` validates the key and the
//! value BEFORE writing anything; an invalid set writes nothing and
//! exits 3 (scaffold §4b).

use crate::ExitError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------------------
// polymath.yaml
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Node,
    Rust,
    Python,
    Go,
    Jdk,
}

impl Language {
    pub fn as_str(&self) -> &'static str {
        match self {
            Language::Node => "node",
            Language::Rust => "rust",
            Language::Python => "python",
            Language::Go => "go",
            Language::Jdk => "jdk",
        }
    }

    /// Lockfile name for this language, if it has one.
    pub fn lockfile_name(&self) -> Option<&'static str> {
        match self {
            Language::Node => Some("package-lock.json"),
            Language::Rust => Some("Cargo.lock"),
            Language::Python => Some("poetry.lock"),
            Language::Go => Some("go.sum"),
            Language::Jdk => None,
        }
    }

    /// Where the dependency volume is mounted inside the container.
    /// The project source is mounted read-only at /src and copied into
    /// the work volume at /app (see engine::Mounts — a volume cannot be
    /// mounted under a read-only bind). The dep volume overlays the
    /// language's conventional dep directory:
    /// node → /app/node_modules; rust → /cargo (CARGO_HOME, see
    /// deps_env — the image sets CARGO_HOME=/opt/rust, which is
    /// read-only under --read-only); python → /app/.venv;
    /// go → /app/.gocache; jdk → /app/.gradle.
    pub fn deps_mount_path(&self) -> &'static str {
        match self {
            Language::Node => "/app/node_modules",
            Language::Rust => "/cargo",
            Language::Python => "/app/.venv",
            Language::Go => "/app/.gocache",
            Language::Jdk => "/app/.gradle",
        }
    }

    /// Extra environment for containers of this language.
    pub fn deps_env(&self) -> Vec<(&'static str, &'static str)> {
        match self {
            // The rust image sets CARGO_HOME=/opt/rust; prun overrides
            // it to the dep volume so cargo has somewhere writable.
            Language::Rust => vec![("CARGO_HOME", "/cargo")],
            _ => vec![],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NetworkMode {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "internal-only")]
    InternalOnly,
    #[serde(rename = "full")]
    Full,
    #[serde(rename = "host")]
    Host,
}

impl NetworkMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            NetworkMode::None => "none",
            NetworkMode::InternalOnly => "internal-only",
            NetworkMode::Full => "full",
            NetworkMode::Host => "host",
        }
    }
}

fn default_memory_mb() -> u32 {
    512
}
fn default_cpu() -> f64 {
    1.0
}
fn default_pids() -> u32 {
    256
}
fn default_readonly_rootfs() -> bool {
    true
}
fn default_cap_drop() -> Vec<String> {
    vec!["NET_RAW".to_string(), "MKNOD".to_string()]
}
fn default_network() -> NetworkMode {
    // Revised decision #18 / #31: default is host on the laptop so
    // dependency installs and HTTP services work without RootlessKit/CNI.
    // A project opts into isolation with explicit `network: none`.
    NetworkMode::Host
}
fn default_restart() -> String {
    "no".to_string()
}
fn default_protocol() -> String {
    "tcp".to_string()
}
fn default_publish() -> bool {
    true
}
fn default_workdir() -> String {
    "/app".to_string()
}
fn default_interval_s() -> u64 {
    10
}
fn default_timeout_s() -> u64 {
    5
}
fn default_http_path() -> String {
    "/".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Runtime {
    pub language: Language,
    /// Fallback ONLY if the project's own manifest declares no version.
    /// If both the manifest and this field declare a version and they
    /// disagree, prun FAILS (no silent substitution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Pin an exact patch tag. Default: polymath/runtime:<language>-<major>
    /// resolved from the manifest requirement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Install {
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Build {
    pub command: String,
    #[serde(default = "default_workdir")]
    pub workdir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    pub command: String,
    #[serde(default = "default_workdir")]
    pub workdir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortMapping {
    pub container: u16,
    /// Host port. Default: same as container.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<u16>,
    #[serde(default = "default_protocol")]
    pub protocol: String,
    #[serde(default = "default_publish")]
    pub publish: bool,
}

impl PortMapping {
    pub fn host_port(&self) -> u16 {
        self.host.unwrap_or(self.container)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Service {
    pub name: String,
    pub image: String,
    #[serde(default)]
    pub volumes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sandbox {
    #[serde(default = "default_memory_mb")]
    pub memory_mb: u32,
    #[serde(default = "default_cpu")]
    pub cpu: f64,
    #[serde(default = "default_pids")]
    pub pids: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_mb: Option<u32>,
    #[serde(default = "default_network")]
    pub network: NetworkMode,
    #[serde(default = "default_readonly_rootfs")]
    pub readonly_rootfs: bool,
    #[serde(default = "default_cap_drop")]
    pub cap_drop: Vec<String>,
    /// Container restart policy (decision #32): "no" (default — the
    /// container is removed when it stops), "unless-stopped",
    /// "always", "on-failure". Quoted "no" in YAML: unquoted `no`
    /// is boolean false to YAML 1.1 parsers.
    #[serde(default = "default_restart")]
    pub restart: String,
}

impl Default for Sandbox {
    fn default() -> Self {
        Sandbox {
            memory_mb: default_memory_mb(),
            cpu: default_cpu(),
            pids: default_pids(),
            disk_mb: None,
            network: default_network(),
            readonly_rootfs: default_readonly_rootfs(),
            cap_drop: default_cap_drop(),
            restart: default_restart(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HttpHealth {
    #[serde(default = "default_http_path")]
    pub path: String,
    /// Default: first published port (resolved at use time).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Health {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<HttpHealth>,
    #[serde(default = "default_interval_s")]
    pub interval_s: u64,
    #[serde(default = "default_timeout_s")]
    pub timeout_s: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolymathConfig {
    /// Schema version. Only "1" exists.
    pub version: u32,
    /// Defaults to the project folder name if omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub runtime: Runtime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<Install>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<Build>,
    pub run: Run,
    #[serde(default)]
    pub ports: Vec<PortMapping>,
    #[serde(default)]
    pub services: Vec<Service>,
    #[serde(default)]
    pub sandbox: Sandbox,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_file: Option<String>,
}

impl PolymathConfig {
    /// Validate everything a YAML parse alone cannot catch.
    pub fn validate(&self) -> Result<(), ExitError> {
        if self.version != 1 {
            return Err(ExitError::config(format!(
                "unsupported polymath.yaml schema version {} — only version 1 exists",
                self.version
            )));
        }
        if self.run.command.trim().is_empty() {
            return Err(ExitError::config(
                "run.command must not be empty".to_string(),
            ));
        }
        if let Some(install) = &self.install {
            if install.command.trim().is_empty() {
                return Err(ExitError::config(
                    "install.command must not be empty".to_string(),
                ));
            }
        }
        if let Some(build) = &self.build {
            if build.command.trim().is_empty() {
                return Err(ExitError::config(
                    "build.command must not be empty".to_string(),
                ));
            }
        }
        for port in &self.ports {
            if port.container == 0 {
                return Err(ExitError::config(
                    "ports[].container must be 1..65535".to_string(),
                ));
            }
            if let Some(host) = port.host {
                if host == 0 {
                    return Err(ExitError::config(
                        "ports[].host must be 1..65535".to_string(),
                    ));
                }
            }
            if port.protocol != "tcp" && port.protocol != "udp" {
                return Err(ExitError::config(format!(
                    "ports[].protocol must be tcp or udp, got {:?}",
                    port.protocol
                )));
            }
        }
        self.validate_sandbox()?;
        for service in &self.services {
            if service.name.trim().is_empty() {
                return Err(ExitError::config(
                    "services[].name must not be empty".to_string(),
                ));
            }
            if service.image.trim().is_empty() {
                return Err(ExitError::config(format!(
                    "services[{}].image must not be empty",
                    service.name
                )));
            }
        }
        Ok(())
    }

    pub fn validate_sandbox(&self) -> Result<(), ExitError> {
        let s = &self.sandbox;
        if s.memory_mb == 0 {
            return Err(ExitError::config(
                "sandbox.memory_mb must be > 0".to_string(),
            ));
        }
        if !(s.cpu > 0.0) {
            return Err(ExitError::config(
                "sandbox.cpu must be > 0".to_string(),
            ));
        }
        if s.pids == 0 {
            return Err(ExitError::config("sandbox.pids must be > 0".to_string()));
        }
        match s.restart.as_str() {
            "no" | "unless-stopped" | "always" | "on-failure" => {}
            other => {
                return Err(ExitError::config(format!(
                    "sandbox.restart must be no, unless-stopped, always or on-failure, got {:?}",
                    other
                )))
            }
        }
        if let Some(disk) = s.disk_mb {
            if disk == 0 {
                return Err(ExitError::config(
                    "sandbox.disk_mb must be > 0 when set".to_string(),
                ));
            }
        }
        Ok(())
    }

    /// Project name: explicit, or the folder name.
    pub fn project_name(&self, project_dir: &Path) -> String {
        if let Some(name) = &self.project {
            return name.clone();
        }
        project_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "project".to_string())
    }

    /// First published port, if any (health default).
    pub fn first_published_port(&self) -> Option<u16> {
        self.ports
            .iter()
            .find(|p| p.publish)
            .map(|p| p.host_port())
    }
}

/// Load + validate a polymath.yaml. Missing file and parse errors are
/// exit 3 (config/validation error).
pub fn load_config(path: &Path) -> Result<PolymathConfig, ExitError> {
    let text = std::fs::read_to_string(path).map_err(|e| {
        ExitError::config(format!("cannot read {}: {}", path.display(), e))
    })?;
    let cfg: PolymathConfig = serde_yaml::from_str(&text).map_err(|e| {
        ExitError::config(format!("invalid polymath.yaml {}: {}", path.display(), e))
    })?;
    cfg.validate()?;
    Ok(cfg)
}

/// Write a config back to disk. NOTE: serde_yaml re-serializes the whole
/// file, so comments and hand formatting are lost. That is the documented
/// behaviour for `prun config set` in this skeleton; the dashboard writes
/// the same file the same way, so the two never fight over formatting.
pub fn write_config(path: &Path, cfg: &PolymathConfig) -> Result<(), ExitError> {
    let text = serde_yaml::to_string(cfg).map_err(|e| {
        ExitError::operational(format!("cannot serialize polymath.yaml: {}", e))
    })?;
    std::fs::write(path, text).map_err(|e| {
        ExitError::operational(format!("cannot write {}: {}", path.display(), e))
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------
// polymath.test.yaml (separate file, decision #20)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TestCheck {
    ExitCode { exit_code: i32 },
    StdoutContains { stdout_contains: String },
    Http200 { http_200: HttpCheck },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HttpCheck {
    #[serde(default = "default_http_path")]
    pub path: String,
    pub port: u16,
}

fn default_test_timeout_s() -> u64 {
    600
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TestConfig {
    pub version: u32,
    /// The test command, e.g. "cargo test" or "npm test".
    pub command: String,
    #[serde(default = "default_test_timeout_s")]
    pub timeout_s: u64,
    /// Seed files mounted read-only into the throwaway container.
    #[serde(default)]
    pub fixtures: Vec<String>,
    /// At least one check, or the exit code alone decides.
    #[serde(default)]
    pub checks: Vec<TestCheck>,
    /// True = throwaway test database, never the live one.
    #[serde(default)]
    pub ephemeral_db: bool,
}

impl TestConfig {
    pub fn validate(&self) -> Result<(), ExitError> {
        if self.version != 1 {
            return Err(ExitError::config(format!(
                "unsupported polymath.test.yaml schema version {} — only version 1 exists",
                self.version
            )));
        }
        if self.command.trim().is_empty() {
            return Err(ExitError::config(
                "test command must not be empty".to_string(),
            ));
        }
        if self.timeout_s == 0 {
            return Err(ExitError::config(
                "timeout_s must be > 0".to_string(),
            ));
        }
        Ok(())
    }

    /// The smoke default (PLAN §12b): build + start + HTTP 200, then
    /// destroy. Used when a project has no test file, or with --smoke.
    pub fn smoke(build_command: Option<&str>, health_path: &str, health_port: u16) -> Self {
        let command = build_command.unwrap_or("true").to_string();
        TestConfig {
            version: 1,
            command,
            timeout_s: 300,
            fixtures: vec![],
            checks: vec![
                TestCheck::ExitCode { exit_code: 0 },
                TestCheck::Http200 {
                    http_200: HttpCheck {
                        path: health_path.to_string(),
                        port: health_port,
                    },
                },
            ],
            ephemeral_db: false,
        }
    }
}

pub fn load_test_config(path: &Path) -> Result<TestConfig, ExitError> {
    let text = std::fs::read_to_string(path).map_err(|e| {
        ExitError::config(format!("cannot read {}: {}", path.display(), e))
    })?;
    let cfg: TestConfig = serde_yaml::from_str(&text).map_err(|e| {
        ExitError::config(format!(
            "invalid polymath.test.yaml {}: {}",
            path.display(),
            e
        ))
    })?;
    cfg.validate()?;
    Ok(cfg)
}

// ---------------------------------------------------------------------------
// prun config get / set / list
// ---------------------------------------------------------------------------

/// Keys `prun config` may read or write. Anything else is exit 3.
const SETTABLE_KEYS: &[&str] = &[
    "sandbox.memory_mb",
    "sandbox.cpu",
    "sandbox.pids",
    "sandbox.disk_mb",
    "sandbox.network",
    "sandbox.readonly_rootfs",
    "sandbox.cap_drop",
    "sandbox.restart",
    "runtime.language",
    "runtime.version",
    "runtime.image",
    "run.command",
    "build.command",
    "install.command",
    "project",
];

pub fn config_get(cfg: &PolymathConfig, key: &str) -> Result<String, ExitError> {
    let value = match key {
        "sandbox.memory_mb" => cfg.sandbox.memory_mb.to_string(),
        "sandbox.cpu" => cfg.sandbox.cpu.to_string(),
        "sandbox.pids" => cfg.sandbox.pids.to_string(),
        "sandbox.disk_mb" => cfg
            .sandbox
            .disk_mb
            .map(|v| v.to_string())
            .unwrap_or_else(|| "null".to_string()),
        "sandbox.network" => cfg.sandbox.network.as_str().to_string(),
        "sandbox.readonly_rootfs" => cfg.sandbox.readonly_rootfs.to_string(),
        "sandbox.cap_drop" => cfg.sandbox.cap_drop.join(","),
        "sandbox.restart" => cfg.sandbox.restart.clone(),
        "runtime.language" => cfg.runtime.language.as_str().to_string(),
        "runtime.version" => cfg
            .runtime
            .version
            .clone()
            .unwrap_or_else(|| "null".to_string()),
        "runtime.image" => cfg
            .runtime
            .image
            .clone()
            .unwrap_or_else(|| "null".to_string()),
        "run.command" => cfg.run.command.clone(),
        "build.command" => cfg
            .build
            .as_ref()
            .map(|b| b.command.clone())
            .unwrap_or_else(|| "null".to_string()),
        "install.command" => cfg
            .install
            .as_ref()
            .map(|i| i.command.clone())
            .unwrap_or_else(|| "null".to_string()),
        "project" => cfg
            .project
            .clone()
            .unwrap_or_else(|| "null".to_string()),
        "version" => cfg.version.to_string(),
        _ => {
            return Err(ExitError::config(format!(
                "unknown config key {:?} — see `prun config list`",
                key
            )))
        }
    };
    Ok(value)
}

/// Validate + apply a `prun config set`. Nothing is written until the
/// value passes validation; an invalid set writes nothing (exit 3).
pub fn config_set(cfg: &mut PolymathConfig, key: &str, value: &str) -> Result<(), ExitError> {
    if !SETTABLE_KEYS.contains(&key) {
        return Err(ExitError::config(format!(
            "unknown or read-only config key {:?}",
            key
        )));
    }
    match key {
        "sandbox.memory_mb" => {
            let v: u32 = parse_u32(value, key)?;
            if v == 0 {
                return Err(ExitError::config(
                    "sandbox.memory_mb must be > 0".to_string(),
                ));
            }
            cfg.sandbox.memory_mb = v;
        }
        "sandbox.cpu" => {
            let v: f64 = value.parse().map_err(|_| {
                ExitError::config(format!("{:?} must be a number, got {:?}", key, value))
            })?;
            if !(v > 0.0) {
                return Err(ExitError::config("sandbox.cpu must be > 0".to_string()));
            }
            cfg.sandbox.cpu = v;
        }
        "sandbox.pids" => {
            let v: u32 = parse_u32(value, key)?;
            if v == 0 {
                return Err(ExitError::config("sandbox.pids must be > 0".to_string()));
            }
            cfg.sandbox.pids = v;
        }
        "sandbox.disk_mb" => {
            if value == "null" || value == "none" {
                cfg.sandbox.disk_mb = None;
            } else {
                let v: u32 = parse_u32(value, key)?;
                if v == 0 {
                    return Err(ExitError::config(
                        "sandbox.disk_mb must be > 0 when set".to_string(),
                    ));
                }
                cfg.sandbox.disk_mb = Some(v);
            }
        }
        "sandbox.network" => {
            cfg.sandbox.network = match value {
                "none" => NetworkMode::None,
                "internal-only" => NetworkMode::InternalOnly,
                "full" => NetworkMode::Full,
                "host" => NetworkMode::Host,
                _ => {
                    return Err(ExitError::config(format!(
                        "sandbox.network must be none, internal-only, full or host, got {:?}",
                        value
                    )))
                }
            };
        }
        "sandbox.readonly_rootfs" => {
            cfg.sandbox.readonly_rootfs = parse_bool(value, key)?;
        }
        "sandbox.cap_drop" => {
            cfg.sandbox.cap_drop = value
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        "sandbox.restart" => {
            match value {
                "no" | "unless-stopped" | "always" | "on-failure" => {
                    cfg.sandbox.restart = value.to_string()
                }
                _ => {
                    return Err(ExitError::config(format!(
                        "sandbox.restart must be no, unless-stopped, always or on-failure, got {:?}",
                        value
                    )))
                }
            }
        }
        "runtime.language" => {
            cfg.runtime.language = match value {
                "node" => Language::Node,
                "rust" => Language::Rust,
                "python" => Language::Python,
                "go" => Language::Go,
                "jdk" => Language::Jdk,
                _ => {
                    return Err(ExitError::config(format!(
                        "runtime.language must be node, rust, python, go or jdk, got {:?}",
                        value
                    )))
                }
            };
        }
        "runtime.version" => {
            if value.trim().is_empty() {
                return Err(ExitError::config(
                    "runtime.version must not be empty".to_string(),
                ));
            }
            cfg.runtime.version = Some(value.to_string());
        }
        "runtime.image" => {
            if value.trim().is_empty() {
                return Err(ExitError::config(
                    "runtime.image must not be empty".to_string(),
                ));
            }
            cfg.runtime.image = Some(value.to_string());
        }
        "run.command" => {
            if value.trim().is_empty() {
                return Err(ExitError::config(
                    "run.command must not be empty".to_string(),
                ));
            }
            cfg.run.command = value.to_string();
        }
        "build.command" => {
            if value.trim().is_empty() {
                return Err(ExitError::config(
                    "build.command must not be empty".to_string(),
                ));
            }
            match &mut cfg.build {
                Some(b) => b.command = value.to_string(),
                None => {
                    cfg.build = Some(Build {
                        command: value.to_string(),
                        workdir: default_workdir(),
                    })
                }
            }
        }
        "install.command" => {
            if value.trim().is_empty() {
                return Err(ExitError::config(
                    "install.command must not be empty".to_string(),
                ));
            }
            cfg.install = Some(Install {
                command: value.to_string(),
            });
        }
        "project" => {
            if value.trim().is_empty() {
                return Err(ExitError::config("project must not be empty".to_string()));
            }
            cfg.project = Some(value.to_string());
        }
        _ => unreachable!("key checked against SETTABLE_KEYS above"),
    }
    cfg.validate()?;
    Ok(())
}

fn parse_u32(value: &str, key: &str) -> Result<u32, ExitError> {
    value.parse().map_err(|_| {
        ExitError::config(format!("{:?} must be a whole number, got {:?}", key, value))
    })
}

fn parse_bool(value: &str, key: &str) -> Result<bool, ExitError> {
    match value {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(ExitError::config(format!(
            "{:?} must be true or false, got {:?}",
            key, value
        ))),
    }
}

/// Default polymath.yaml path for a project: <project>/polymath.yaml.
pub fn default_config_path(project_dir: &Path) -> PathBuf {
    project_dir.join("polymath.yaml")
}

/// Default polymath.test.yaml path for a project.
pub fn default_test_config_path(project_dir: &Path) -> PathBuf {
    project_dir.join("polymath.test.yaml")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub_yaml() -> &'static str {
        r#"version: 1
project: podconnect-hub
runtime:
  language: node
install:
  command: "npm ci"
build:
  command: "npm run build"
run:
  command: "npm start"
ports:
  - container: 3000
    host: 3000
"#
    }

    #[test]
    fn parses_hub_yaml_with_defaults() {
        let cfg: PolymathConfig = serde_yaml::from_str(hub_yaml()).unwrap();
        cfg.validate().unwrap();
        assert_eq!(cfg.sandbox.memory_mb, 512);
        assert_eq!(cfg.sandbox.cpu, 1.0);
        assert_eq!(cfg.sandbox.network, NetworkMode::Host);
        assert_eq!(cfg.sandbox.readonly_rootfs, true);
        assert_eq!(cfg.sandbox.cap_drop, vec!["NET_RAW", "MKNOD"]);
        assert_eq!(cfg.ports[0].host_port(), 3000);
    }

    #[test]
    fn unknown_top_level_key_is_an_error() {
        let bad = format!("{}\ntypo_key: 1\n", hub_yaml());
        let err = serde_yaml::from_str::<PolymathConfig>(&bad).unwrap_err();
        assert!(err.to_string().contains("unknown field"));
    }

    #[test]
    fn bad_network_is_rejected_by_config_set() {
        let mut cfg: PolymathConfig = serde_yaml::from_str(hub_yaml()).unwrap();
        let err = config_set(&mut cfg, "sandbox.network", "wide-open").unwrap_err();
        assert_eq!(err.code, 3);
        // Nothing was written into the struct.
        assert_eq!(cfg.sandbox.network, NetworkMode::Host);
    }

    #[test]
    fn zero_memory_is_rejected() {
        let mut cfg: PolymathConfig = serde_yaml::from_str(hub_yaml()).unwrap();
        assert!(config_set(&mut cfg, "sandbox.memory_mb", "0").is_err());
        assert!(config_set(&mut cfg, "sandbox.memory_mb", "1024").is_ok());
        assert_eq!(cfg.sandbox.memory_mb, 1024);
    }

    #[test]
    fn restart_defaults_to_no_and_rejects_bad_values() {
        let cfg: PolymathConfig = serde_yaml::from_str(hub_yaml()).unwrap();
        assert_eq!(cfg.sandbox.restart, "no");
        let mut cfg2 = cfg.clone();
        assert!(config_set(&mut cfg2, "sandbox.restart", "unless-stopped").is_ok());
        assert_eq!(cfg2.sandbox.restart, "unless-stopped");
        assert_eq!(config_get(&cfg2, "sandbox.restart").unwrap(), "unless-stopped");
        let mut cfg3 = cfg.clone();
        assert!(config_set(&mut cfg3, "sandbox.restart", "sometimes").is_err());
        assert_eq!(cfg3.sandbox.restart, "no");
    }

    #[test]
    fn test_config_parses_checks() {
        let yaml = r#"version: 1
command: "cargo test"
timeout_s: 600
checks:
  - exit_code: 0
  - stdout_contains: "test result: ok"
"#;
        let cfg: TestConfig = serde_yaml::from_str(yaml).unwrap();
        cfg.validate().unwrap();
        assert_eq!(cfg.checks.len(), 2);
    }

    #[test]
    fn smoke_default_has_build_and_http_check() {
        let smoke = TestConfig::smoke(Some("npm run build"), "/", 3000);
        assert_eq!(smoke.command, "npm run build");
        assert_eq!(smoke.checks.len(), 2);
    }
}
