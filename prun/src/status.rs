//! `prun status` — real state, read live, never polled, never asserted.
//!
//! Per project: runtime version, image present/missing, volume sizes,
//! last run, live = curl-verified health only (an HTTP 200 on the
//! health path while the container runs; anything else is "not live",
//! never "live" by assertion).

use crate::config::PolymathConfig;
use crate::engine::Engine;
use crate::resolve::ResolvedRuntime;
use crate::volumes;
use crate::ExitError;
use serde::Serialize;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Serialize)]
pub struct Status {
    pub project: String,
    pub runtime: RuntimeStatus,
    pub engine: EngineStatus,
    pub volumes: Vec<VolumeStatus>,
    pub last_run: Option<LastRun>,
    pub live: LiveStatus,
}

#[derive(Debug, Serialize)]
pub struct RuntimeStatus {
    pub language: String,
    pub requirement: String,
    pub line: String,
    pub image_tag: String,
    pub image_present: bool,
    pub pinned_version: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EngineStatus {
    pub available: bool,
    pub nerdctl_version: Option<String>,
    pub nerdctl_path: String,
    pub adapter: String,
}

#[derive(Debug, Serialize)]
pub struct VolumeStatus {
    pub name: String,
    pub exists: bool,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct LastRun {
    pub command: String,
    pub at_unix: u64,
    pub exit_code: i32,
}

#[derive(Debug, Serialize)]
pub struct LiveStatus {
    /// true = HTTP 200 on the health path while the container runs;
    /// false = container runs but health fails; null = not running or
    /// no health configured.
    pub healthy: Option<bool>,
    pub detail: String,
}

pub fn collect(
    project_dir: &Path,
    cfg: &PolymathConfig,
    resolved: &ResolvedRuntime,
    engine: &Engine,
) -> Status {
    let project = cfg.project_name(project_dir);
    let available = engine.is_available();
    let image_present = if available {
        engine.image_present(&resolved.tag_exact).unwrap_or(false)
    } else {
        false
    };

    let vols = volumes::project_volumes(cfg, project_dir);
    let existing = if available {
        engine.volume_list().unwrap_or_default()
    } else {
        vec![]
    };
    let volumes: Vec<VolumeStatus> = vols
        .iter()
        .map(|name| {
            let exists = existing.iter().any(|e| e == name);
            let size_bytes = if exists {
                volumes::volume_size_bytes(engine, name)
            } else {
                None
            };
            VolumeStatus {
                name: name.clone(),
                exists,
                size_bytes,
            }
        })
        .collect();

    let last_run = volumes::last_run(&project).map(|r| LastRun {
        command: r.command,
        at_unix: r.at_unix,
        exit_code: r.exit_code,
    });

    let live = check_live(cfg, project_dir, engine);

    Status {
        project,
        runtime: RuntimeStatus {
            language: resolved.language.as_str().to_string(),
            requirement: resolved.requirement.clone(),
            line: resolved.line.clone(),
            image_tag: resolved.tag_exact.clone(),
            image_present,
            pinned_version: resolved.pinned_version.clone(),
        },
        engine: EngineStatus {
            available,
            nerdctl_version: if available {
                engine.version_string()
            } else {
                None
            },
            nerdctl_path: engine.nerdctl.display().to_string(),
            adapter: engine.adapter.clone(),
        },
        volumes,
        last_run,
        live,
    }
}

/// Health: container running + HTTP 200 on the health path.
/// Anything else is reported plainly, never asserted live.
fn check_live(cfg: &PolymathConfig, project_dir: &Path, engine: &Engine) -> LiveStatus {
    let Some(health) = &cfg.health else {
        return LiveStatus {
            healthy: None,
            detail: "no health block in polymath.yaml".to_string(),
        };
    };
    let Some(http) = &health.http else {
        return LiveStatus {
            healthy: None,
            detail: "no http health check configured".to_string(),
        };
    };
    let project = cfg.project_name(project_dir);
    let container = format!("{}-run", project);
    if !engine.container_running(&container) {
        return LiveStatus {
            healthy: None,
            detail: format!("container {} is not running", container),
        };
    }
    let port = http
        .port
        .or_else(|| cfg.first_published_port())
        .unwrap_or(3000);
    match http_get_200("127.0.0.1", port, &http.path, health.timeout_s) {
        Ok(true) => LiveStatus {
            healthy: Some(true),
            detail: format!("HTTP 200 on {}:{}", port, http.path),
        },
        Ok(false) => LiveStatus {
            healthy: Some(false),
            detail: format!("HTTP check on {}:{} did not return 200", port, http.path),
        },
        Err(e) => LiveStatus {
            healthy: Some(false),
            detail: format!("HTTP check failed: {}", e),
        },
    }
}

/// Minimal HTTP GET over std TcpStream (no extra deps). True only on
/// a 200 status line.
pub fn http_get_200(host: &str, port: u16, path: &str, timeout_s: u64) -> Result<bool, ExitError> {
    let timeout = Duration::from_secs(timeout_s.max(1));
    let mut stream = TcpStream::connect_timeout(
        &format!("{}:{}", host, port).parse().map_err(|e| {
            ExitError::operational(format!("bad health address: {}", e))
        })?,
        timeout,
    )
    .map_err(|e| ExitError::operational(format!("connect {}:{} failed: {}", host, port, e)))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|e| ExitError::operational(e.to_string()))?;
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
        path, host
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| ExitError::operational(format!("health request failed: {}", e)))?;
    let mut buf = [0u8; 1024];
    let n = stream
        .read(&mut buf)
        .map_err(|e| ExitError::operational(format!("health read failed: {}", e)))?;
    let head = String::from_utf8_lossy(&buf[..n]);
    Ok(head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200"))
}

/// Print a status: --json → deterministic JSON on stdout; otherwise a
/// human table on stdout. Diagnostics never go to stdout.
pub fn print(status: &Status, json: bool) {
    if json {
        let text = serde_json::to_string_pretty(status)
            .unwrap_or_else(|_| "{}".to_string());
        crate::emit(&text);
        crate::emit("");
        return;
    }
    crate::emit(&format!("project: {}", status.project));
    crate::emit(&format!(
        "runtime: {} {} (line {}) → {}",
        status.runtime.language,
        status.runtime.requirement,
        status.runtime.line,
        status.runtime.image_tag
    ));
    crate::emit(&format!(
        "image: {}",
        if status.runtime.image_present {
            "present"
        } else {
            "missing"
        }
    ));
    crate::emit(&format!(
        "engine: {} ({})",
        if status.engine.available {
            "available"
        } else {
            "unavailable"
        },
        status.engine.nerdctl_path
    ));
    for v in &status.volumes {
        let size = v
            .size_bytes
            .map(|b| format!("{} bytes", b))
            .unwrap_or_else(|| "unknown size".to_string());
        crate::emit(&format!(
            "volume: {} — {} ({})",
            v.name,
            if v.exists { "exists" } else { "missing" },
            size
        ));
    }
    match &status.last_run {
        Some(r) => crate::emit(&format!(
            "last run: {} (exit {}) at {}",
            r.command, r.exit_code, r.at_unix
        )),
        None => crate::emit("last run: none recorded"),
    }
    match status.live.healthy {
        Some(true) => crate::emit(&format!("live: yes — {}", status.live.detail)),
        Some(false) => crate::emit(&format!("live: no — {}", status.live.detail)),
        None => crate::emit(&format!("live: unknown — {}", status.live.detail)),
    }
}
