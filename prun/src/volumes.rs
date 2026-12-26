//! Named volumes keyed by lockfile hash (scaffold §4e) + the prune
//! bookkeeping (decision #17: 30 days, rebuild guarantee).
//!
//! - Dep volume: `<project>-deps-<sha256(lockfile)[:12]>`
//! - Output volume: `<project>-out-<sha256(lockfile)[:12]>`
//! - Service data volume: `<project>-<service>-data`
//!
//! Two projects with the same lockfile share one volume; a lockfile
//! change builds a new volume; the old one is pruned later. Source,
//! lockfiles, yamls and Dockerfiles are never pruned — only volumes.
//!
//! Prune needs "last used" times. nerdctl does not record them, so
//! prun records each run in ~/.local/share/prun/volumes.json. A volume
//! with no record is NEVER pruned (fail safe — an unrecorded volume
//! might belong to a project prun has never run).

use crate::config::{Language, PolymathConfig};
use crate::engine::Engine;
use crate::ExitError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// First 12 hex chars of the lockfile's SHA256. "nolock" when the
/// project has no lockfile for its language.
pub fn volume_suffix(project_dir: &Path, language: Language) -> String {
    let Some(lockfile) = language.lockfile_name() else {
        return "nolock".to_string();
    };
    let path = project_dir.join(lockfile);
    let Ok(bytes) = std::fs::read(&path) else {
        return "nolock".to_string();
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let hex = format!("{:x}", hasher.finalize());
    hex[..12].to_string()
}

pub fn deps_volume(project_name: &str, suffix: &str) -> String {
    format!("{}-deps-{}", project_name, suffix)
}

pub fn out_volume(project_name: &str, suffix: &str) -> String {
    format!("{}-out-{}", project_name, suffix)
}

pub fn service_volume(project_name: &str, service_name: &str) -> String {
    format!("{}-{}-data", project_name, service_name)
}

/// All volumes this project owns (deps + outputs + service data).
pub fn project_volumes(cfg: &PolymathConfig, project_dir: &Path) -> Vec<String> {
    let name = cfg.project_name(project_dir);
    let suffix = volume_suffix(project_dir, cfg.runtime.language);
    let mut vols = vec![
        deps_volume(&name, &suffix),
        out_volume(&name, &suffix),
    ];
    for service in &cfg.services {
        vols.push(service_volume(&name, &service.name));
    }
    vols
}

// ---------------------------------------------------------------------------
// last-use bookkeeping (~/.local/share/prun/volumes.json)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, Deserialize)]
struct VolumeRecord {
    /// volume name → last-used unix timestamp
    volumes: HashMap<String, u64>,
}

fn state_file() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("prun")
            .join("volumes.json"),
    )
}

fn load_records() -> VolumeRecord {
    let Some(path) = state_file() else {
        return VolumeRecord::default();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return VolumeRecord::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

/// Record that these volumes were just used (now).
pub fn record_use(volumes: &[String]) {
    let Some(path) = state_file() else {
        return;
    };
    let mut records = load_records();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    for v in volumes {
        records.volumes.insert(v.clone(), now);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(&records) {
        let _ = std::fs::write(&path, text);
    }
}

/// Volumes unused for at least `days` (and present in the engine).
/// Volumes with no record are never returned.
pub fn prune_candidates(engine: &Engine, days: u64) -> Result<Vec<String>, ExitError> {
    let records = load_records();
    if records.volumes.is_empty() {
        return Ok(vec![]);
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let cutoff = now.saturating_sub(days * 86_400);
    let existing = engine.volume_list()?;
    let mut out = vec![];
    for (name, last_used) in &records.volumes {
        if *last_used <= cutoff && existing.iter().any(|e| e == name) {
            out.push(name.clone());
        }
    }
    out.sort();
    Ok(out)
}

/// Drop volumes by name via the engine. Returns the names dropped.
pub fn remove_volumes(engine: &Engine, names: &[String]) -> Result<Vec<String>, ExitError> {
    let mut dropped = vec![];
    for name in names {
        let args = engine.argv(&["volume", "rm", name]);
        let (code, _) = engine.run_capture(&args)?;
        if code == 0 {
            dropped.push(name.clone());
        } else {
            return Err(ExitError::operational(format!(
                "nerdctl volume rm {} failed (exit {})",
                name, code
            )));
        }
    }
    Ok(dropped)
}

/// Size of a volume in bytes, via its mountpoint (du). None when the
/// volume does not exist or its size cannot be read.
pub fn volume_size_bytes(engine: &Engine, name: &str) -> Option<u64> {
    let mount = engine.volume_mountpoint(name)?;
    let out = std::process::Command::new("du")
        .args(["-sb", &mount.display().to_string()])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.split_whitespace()
        .next()
        .and_then(|n| n.parse::<u64>().ok())
}

/// Record of a prun invocation (for `prun status` "last run").
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunRecord {
    pub project: String,
    pub command: String,
    pub at_unix: u64,
    pub exit_code: i32,
}

fn runs_file() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("prun")
            .join("runs.json"),
    )
}

pub fn record_run(project: &str, command: &str, exit_code: i32) {
    let Some(path) = runs_file() else {
        return;
    };
    let mut runs: Vec<RunRecord> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    runs.push(RunRecord {
        project: project.to_string(),
        command: command.to_string(),
        at_unix: now,
        exit_code,
    });
    // Keep the last 50 records.
    if runs.len() > 50 {
        runs.drain(..runs.len() - 50);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(&runs) {
        let _ = std::fs::write(&path, text);
    }
}

pub fn last_run(project: &str) -> Option<RunRecord> {
    let path = runs_file()?;
    let runs: Vec<RunRecord> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    runs.into_iter()
        .rev()
        .find(|r| r.project == project)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suffix_is_first_12_of_sha256() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("package-lock.json"), b"{\"lockfileVersion\":3}").unwrap();
        let suffix = volume_suffix(dir.path(), Language::Node);
        let mut hasher = Sha256::new();
        hasher.update(b"{\"lockfileVersion\":3}");
        let expected = format!("{:x}", hasher.finalize());
        assert_eq!(suffix, &expected[..12]);
        assert_eq!(suffix.len(), 12);
    }

    #[test]
    fn no_lockfile_is_nolock() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(volume_suffix(dir.path(), Language::Node), "nolock");
    }

    #[test]
    fn volume_names_follow_the_scheme() {
        assert_eq!(deps_volume("hub", "9f2c00000000"), "hub-deps-9f2c00000000");
        assert_eq!(out_volume("hub", "9f2c00000000"), "hub-out-9f2c00000000");
        assert_eq!(service_volume("hub", "hub-db"), "hub-hub-db-data");
    }
}
