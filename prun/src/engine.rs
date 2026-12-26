//! The bundled engine: `nerdctl` / `containerd` under the project home.
//!
//! Discovery order: on the `laptop` adapter the adapter wrapper
//! <home>/engine/adapters/laptop/nerdctl.sh comes first (bare nerdctl
//! outside a user namespace is in rootless mode and nsenters the
//! daemon's net namespace -> EPERM; the wrapper enters a multi-id
//! user+mount namespace first). Otherwise $POLYMATH_ENGINE_DIR, then
//! <home>/resources/runtime/bin (live layout), then
//! <home>/engine/resources/runtime/bin (repo layout, scaffold §1), then
//! PATH. The namespace is `moby` (the old stack's namespace, proven by
//! the operator's probe). The adapter is $POLYMATCH_ADAPTER or
//! `sandbox-vm` on this VM (`laptop` on a plain-Linux host).
//!
//! prun shells out to nerdctl; it never talks to containerd's socket
//! directly. All argv construction is pure functions (unit-tested);
//! only the small `run_nerdctl` helpers actually spawn a process.

use crate::config::{NetworkMode, PolymathConfig};
use crate::resolve::ResolvedRuntime;
use crate::ExitError;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct Engine {
    /// Full path to the nerdctl binary.
    pub nerdctl: PathBuf,
    /// containerd namespace (default "moby").
    pub namespace: String,
    /// "sandbox-vm" (host networking) or "laptop" (bridge networking).
    pub adapter: String,
    /// Project home (polymath-docker dir), if found.
    pub home: Option<PathBuf>,
    /// Adapter nerdctl.toml (sets namespace/snapshotter/cni_path).
    /// Every nerdctl invocation inherits it via $NERDCTL_TOML — without
    /// it nerdctl falls back to built-in defaults (overlayfs snapshotter,
    /// /opt/cni/bin), which is NOT the verified engine configuration.
    pub nerdctl_toml: Option<PathBuf>,
    /// Directory holding the bundled binaries (nerdctl, buildctl, ...).
    /// Prepended to PATH for nerdctl invocations so `nerdctl build`
    /// finds buildctl.
    pub bin_dir: Option<PathBuf>,
}

impl Engine {
    /// Locate the bundled engine. Missing binary is NOT an error here —
    /// the caller decides (exit 4) when a command actually needs it.
    pub fn discover() -> Engine {
        let home = find_home();
        let namespace =
            std::env::var("POLYMATH_NAMESPACE").unwrap_or_else(|_| "moby".to_string());
        // Adapter: $POLYMATH_ADAPTER wins; otherwise auto-detect from the
        // cgroup hierarchy — the VM has zero cgroup controllers (verified
        // 2026-12-24), a plain-Linux host has them live.
        let adapter = std::env::var("POLYMATH_ADAPTER").unwrap_or_else(|_| {
            match std::fs::read_to_string("/sys/fs/cgroup/cgroup.controllers") {
                Ok(text) if !text.trim().is_empty() => "laptop".to_string(),
                _ => "sandbox-vm".to_string(),
            }
        });

        let mut candidates: Vec<PathBuf> = vec![];
        if let Ok(dir) = std::env::var("POLYMATH_ENGINE_DIR") {
            candidates.push(PathBuf::from(&dir).join("bin").join("nerdctl"));
            candidates.push(PathBuf::from(&dir).join("nerdctl"));
        }
        // Laptop adapter: nerdctl must run through the adapter wrapper,
        // not the bare binary (see module docs). The wrapper takes the
        // same argv as nerdctl, so it is a drop-in command path.
        if adapter == "laptop" {
            if let Some(h) = &home {
                candidates.push(
                    h.join("engine")
                        .join("adapters")
                        .join("laptop")
                        .join("nerdctl.sh"),
                );
            }
        }
        if let Some(h) = &home {
            candidates.push(h.join("resources").join("runtime").join("bin").join("nerdctl"));
            candidates.push(
                h.join("engine")
                    .join("resources")
                    .join("runtime")
                    .join("bin")
                    .join("nerdctl"),
            );
            candidates.push(
                h.join("engine")
                    .join("resources")
                    .join("runtime")
                    .join("nerdctl"),
            );
        }
        for dir in std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
            .unwrap_or_default()
        {
            candidates.push(dir.join("nerdctl"));
        }

        let nerdctl = candidates
            .into_iter()
            .find(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from("nerdctl"));

        let nerdctl_toml = home.as_ref().and_then(|h| {
            let p = h
                .join("engine")
                .join("adapters")
                .join(&adapter)
                .join("nerdctl.toml");
            if p.is_file() {
                Some(p)
            } else {
                None
            }
        });
        let bin_dir = home.as_ref().and_then(|h| {
            for cand in [
                h.join("resources").join("runtime").join("bin"),
                h.join("engine")
                    .join("resources")
                    .join("runtime")
                    .join("bin"),
            ] {
                if cand.join("nerdctl").is_file() {
                    return Some(cand);
                }
            }
            None
        });

        Engine {
            nerdctl,
            namespace,
            adapter,
            home,
            nerdctl_toml,
            bin_dir,
        }
    }

    /// A nerdctl Command with the engine environment applied:
    /// $NERDCTL_TOML (adapter config) and the bundled bin dir on PATH
    /// (so `nerdctl build` finds buildctl). Every spawn site goes
    /// through here — never `Command::new(&self.nerdctl)` directly.
    pub fn cmd(&self, args: &[String]) -> Command {
        let mut cmd = Command::new(&self.nerdctl);
        cmd.args(args);
        if let Some(toml) = &self.nerdctl_toml {
            cmd.env("NERDCTL_TOML", toml);
        }
        if let Some(bin) = &self.bin_dir {
            let old = std::env::var_os("PATH").unwrap_or_default();
            let mut paths: Vec<PathBuf> = vec![bin.clone()];
            paths.extend(std::env::split_paths(&old));
            if let Ok(joined) = std::env::join_paths(paths) {
                cmd.env("PATH", joined);
            }
        }
        cmd
    }

    fn base_args(&self) -> Vec<String> {
        vec![
            "--namespace".to_string(),
            self.namespace.clone(),
        ]
    }

    /// Full argv for a nerdctl invocation (argv[0] excluded).
    pub fn argv(&self, sub: &[&str]) -> Vec<String> {
        let mut args = self.base_args();
        args.extend(sub.iter().map(|s| s.to_string()));
        args
    }

    /// Probe: `nerdctl --namespace moby version`. 10s timeout — a hung
    /// engine must not hang prun. Available means the SERVER answers:
    /// a client-only reply (containerd down) is not available.
    pub fn is_available(&self) -> bool {
        if !self.nerdctl.is_file() {
            return false;
        }
        let args = self.argv(&["version"]);
        let (tx, rx) = mpsc::channel();
        let mut cmd = self.cmd(&args);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return false,
        };
        std::thread::spawn(move || {
            let out = child.wait_with_output();
            let ok = out
                .map(|o| {
                    o.status.success()
                        && String::from_utf8_lossy(&o.stdout).contains("Server:")
                })
                .unwrap_or(false);
            let _ = tx.send(ok);
        });
        rx.recv_timeout(Duration::from_secs(10))
            .unwrap_or(false)
    }

    /// Client version string from the probe, if the engine answers.
    pub fn version_string(&self) -> Option<String> {
        if !self.nerdctl.is_file() {
            return None;
        }
        let args = self.argv(&["version"]);
        let out = self.cmd(&args).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        text.lines()
            .find(|l| l.contains("Client:"))
            .map(|l| l.trim().to_string())
    }

    /// Is the resolved image present locally? Parses
    /// `nerdctl images --format json` (one JSON object per line);
    /// falls back to a plain-text contains check.
    pub fn image_present(&self, tag: &str) -> Result<bool, ExitError> {
        let args = self.argv(&["images", "--format", "json"]);
        let out = self
            .cmd(&args)
            .output()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        if !out.status.success() {
            return Err(ExitError::engine(format!(
                "nerdctl images failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                let repo = v.get("Repository").and_then(|r| r.as_str()).unwrap_or("");
                let t = v.get("Tag").and_then(|r| r.as_str()).unwrap_or("");
                if format!("{}:{}", repo, t) == tag {
                    return Ok(true);
                }
            } else if line.contains(tag) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// List volume names (`nerdctl volume ls --format json`, JSON per
    /// line; falls back to plain parsing).
    pub fn volume_list(&self) -> Result<Vec<String>, ExitError> {
        let args = self.argv(&["volume", "ls", "--format", "json"]);
        let out = self
            .cmd(&args)
            .output()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        if !out.status.success() {
            return Err(ExitError::engine(format!(
                "nerdctl volume ls failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut names = vec![];
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(name) = v.get("Name").and_then(|n| n.as_str()) {
                    names.push(name.to_string());
                    continue;
                }
            }
            // Plain fallback: first whitespace-separated field is the name.
            if let Some(first) = line.split_whitespace().next() {
                if first != "VOLUME" {
                    names.push(first.to_string());
                }
            }
        }
        Ok(names)
    }

    /// `nerdctl volume inspect <name>` → mountpoint, if the volume exists.
    pub fn volume_mountpoint(&self, name: &str) -> Option<PathBuf> {
        let args = self.argv(&["volume", "inspect", name]);
        let out = self.cmd(&args).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
        v.get("Mountpoint")
            .and_then(|m| m.as_str())
            .map(PathBuf::from)
    }

    /// Is a container with this exact name running?
    pub fn container_running(&self, name: &str) -> bool {
        let args = self.argv(&["ps", "--format", "{{.Names}}"]);
        let Ok(out) = self.cmd(&args).output() else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .any(|l| l.trim() == name)
    }

    /// Remove a container by name (best effort, ignores "not found").
    pub fn remove_container(&self, name: &str) {
        let args = self.argv(&["rm", "-f", name]);
        let _ = self
            .cmd(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    /// Ensure an internal network exists (created once, reused after).
    pub fn ensure_internal_network(&self, name: &str) -> Result<(), ExitError> {
        let args = self.argv(&["network", "ls", "--format", "{{.Name}}"]);
        let out = self
            .cmd(&args)
            .output()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        let exists = String::from_utf8_lossy(&out.stdout)
            .lines()
            .any(|l| l.trim() == name);
        if exists {
            return Ok(());
        }
        let args = self.argv(&["network", "create", "--internal", name]);
        let status = self
            .cmd(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .status()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        if !status.success() {
            return Err(ExitError::engine(format!(
                "nerdctl network create {} failed",
                name
            )));
        }
        Ok(())
    }

    /// Run nerdctl, forwarding ALL output to stderr. Container logs,
    /// build logs and pull logs are diagnostics (scaffold §4d) — stdout
    /// stays reserved for prun's own results.
    pub fn run_streaming(&self, args: &[String]) -> Result<i32, ExitError> {
        let mut child = self
            .cmd(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;

        let mut stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");
        let t_out = std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let stderr_out = std::io::stderr();
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let _ = stderr_out.lock().write_all(&buf[..n]);
                    }
                    Err(_) => break,
                }
            }
        });
        let t_err = std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let stderr_out = std::io::stderr();
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let _ = stderr_out.lock().write_all(&buf[..n]);
                    }
                    Err(_) => break,
                }
            }
        });
        let status = child
            .wait()
            .map_err(|e| ExitError::engine(format!("nerdctl wait failed: {}", e)))?;
        let _ = t_out.join();
        let _ = t_err.join();
        Ok(status.code().unwrap_or(1))
    }

    /// Run nerdctl capturing stdout (for checks). Returns (code, stdout).
    pub fn run_capture(&self, args: &[String]) -> Result<(i32, String), ExitError> {
        let out = self
            .cmd(args)
            .output()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        Ok((
            out.status.code().unwrap_or(1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        ))
    }

    /// Run nerdctl capturing stdout+stderr, killing the child after
    /// `timeout_s`. Returns (exit code — None on timeout, stdout, stderr).
    pub fn run_with_timeout(
        &self,
        args: &[String],
        timeout_s: u64,
    ) -> Result<(Option<i32>, String, String), ExitError> {
        let mut child = self
            .cmd(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| ExitError::engine(format!("cannot run nerdctl: {}", e)))?;
        let deadline = std::time::Instant::now() + Duration::from_secs(timeout_s.max(1));
        loop {
            match child.try_wait() {
                Ok(Some(_)) => {
                    let out = child.wait_with_output().map_err(|e| {
                        ExitError::engine(format!("nerdctl wait failed: {}", e))
                    })?;
                    return Ok((
                        out.status.code(),
                        String::from_utf8_lossy(&out.stdout).into_owned(),
                        String::from_utf8_lossy(&out.stderr).into_owned(),
                    ));
                }
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let out = child.wait_with_output().unwrap_or_else(|_| {
                            std::process::Output {
                                status: std::process::ExitStatus::default(),
                                stdout: vec![],
                                stderr: vec![],
                            }
                        });
                        return Ok((
                            None,
                            String::from_utf8_lossy(&out.stdout).into_owned(),
                            String::from_utf8_lossy(&out.stderr).into_owned(),
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                Err(e) => {
                    return Err(ExitError::engine(format!("nerdctl wait failed: {}", e)));
                }
            }
        }
    }

    /// Require the engine to be up, else exit 4 with a plain message.
    pub fn require_available(&self) -> Result<(), ExitError> {
        if !self.nerdctl.is_file() {
            return Err(ExitError::engine(format!(
                "nerdctl not found at {} — the bundled engine is missing; \
                 run the engine restore (resources/runtime/) first",
                self.nerdctl.display()
            )));
        }
        if !self.is_available() {
            return Err(ExitError::engine(
                "containerd/nerdctl is not answering — start the bundled engine first".to_string(),
            ));
        }
        Ok(())
    }
}

/// Find the project home (polymath-docker dir): $POLYMATH_HOME, else
/// walk up from the prun binary / working directory for a dir that
/// holds images/versions.yaml or resources/runtime, else the packaged
/// install at /usr/lib/polymath-runtime (linux-package-design §6:
/// the compiled-in system fallback, tried AFTER $POLYMATH_HOME so a
/// developer's tree and the user's old ~/polymath-runtime keep
/// winning until they choose to switch).
pub fn find_home() -> Option<PathBuf> {
    if let Ok(h) = std::env::var("POLYMATH_HOME") {
        let p = PathBuf::from(h);
        if p.is_dir() {
            return Some(p);
        }
    }
    let mut starts: Vec<PathBuf> = vec![];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut dir = Some(start.as_path());
        for _ in 0..8 {
            let Some(d) = dir else { break };
            if d.join("images").join("versions.yaml").exists()
                || d.join("resources").join("runtime").is_dir()
            {
                return Some(d.to_path_buf());
            }
            dir = d.parent();
        }
    }
    // Packaged install (deb): /usr/lib/polymath-runtime holds the
    // program files; state lives in the user's home, never here.
    let system = PathBuf::from("/usr/lib/polymath-runtime");
    if system.join("images").join("versions.yaml").exists()
        || system.join("resources").join("runtime").is_dir()
    {
        return Some(system);
    }
    None
}

/// The shared Xpra display server (linux-package-design §5b, step 3;
/// xpra-builtin-design §4): one service container, display :100,
/// HTML5 client on 127.0.0.1:10000 (bound inside start-xpra.sh),
/// socket volume shared with every GUI app. The run shape matches
/// the live laptop container (verified 2026-12-26 by inspect:
/// NetworkMode host, RestartPolicy unless-stopped, User polymath —
/// the image default, so NO --user flag here — volume
/// polymath-xpra-sockets mounted at /tmp/.X11-unix).
pub const XPRA_IMAGE: &str = "polymath/runtime:xpra-1";
pub const XPRA_CONTAINER: &str = "polymath-xpra";
pub const XPRA_SOCKET_VOLUME: &str = "polymath-xpra-sockets";
pub const XPRA_HTTP_PORT: u16 = 10000;

/// Full `nerdctl run` argv (after the base --namespace args) for the
/// shared Xpra display server. Pure — unit-tested, no process spawned.
pub fn xpra_run_argv(engine: &Engine) -> Vec<String> {
    let mut args = engine.base_args();
    args.push("run".to_string());
    args.push("-d".to_string());
    args.push("--name".to_string());
    args.push(XPRA_CONTAINER.to_string());
    args.push("--restart".to_string());
    args.push("unless-stopped".to_string());
    args.push("--network".to_string());
    args.push("host".to_string());
    args.push("-v".to_string());
    args.push(format!("{}:/tmp/.X11-unix", XPRA_SOCKET_VOLUME));
    args.push(XPRA_IMAGE.to_string());
    args
}

// ---------------------------------------------------------------------------
// nerdctl argv construction (pure — unit-tested, no process spawned)
// ---------------------------------------------------------------------------

/// Sandbox flags for a container run, from the config (decision #18).
/// --memory/--cpus/--pids-limit are accepted on the VM too (verified
/// 2026-12-24: LIMITS-OK) — crun ignores them there (cgroup-manager
/// disabled), so on the VM they are recorded, not enforced, exactly as
/// PLAN.md §7 says. --read-only always gets a writable /tmp (tmpfs):
/// without it npm/cargo have nowhere to write temp files.
pub fn sandbox_flags(cfg: &PolymathConfig) -> Vec<String> {
    let s = &cfg.sandbox;
    let mut flags = vec![
        "--memory".to_string(),
        format!("{}m", s.memory_mb),
        "--cpus".to_string(),
        s.cpu.to_string(),
        "--pids-limit".to_string(),
        s.pids.to_string(),
    ];
    if s.readonly_rootfs {
        flags.push("--read-only".to_string());
        flags.push("--tmpfs".to_string());
        flags.push("/tmp".to_string());
    }
    for cap in &s.cap_drop {
        flags.push("--cap-drop".to_string());
        flags.push(cap.clone());
    }
    flags
}

/// Network flags. On the VM adapter EVERY policy maps to host
/// networking: `--network none` fails in this sandbox (verified
/// 2026-12-24: ioctl SIOCSIFFLAGS EPERM) and the CNI bridge plugins
/// cannot create interfaces here either. The declared policy stays in
/// polymath.yaml (recorded, not enforced on the VM — same treatment
/// as cgroup limits); the laptop adapter enforces it for real.
/// `internal_net` is the project-internal network name (laptop only).
pub fn network_flags(cfg: &PolymathConfig, adapter: &str, internal_net: &str) -> Vec<String> {
    if adapter != "laptop" {
        return vec!["--network".to_string(), "host".to_string()];
    }
    match cfg.sandbox.network {
        NetworkMode::None => vec!["--network".to_string(), "none".to_string()],
        NetworkMode::InternalOnly => {
            if cfg.services.is_empty() {
                vec!["--network".to_string(), "none".to_string()]
            } else {
                vec!["--network".to_string(), internal_net.to_string()]
            }
        }
        NetworkMode::Full => vec!["--network".to_string(), "bridge".to_string()],
    }
}

/// Port mappings. On the VM adapter (host networking) there is nothing
/// to publish — the container's port IS the host port. On the laptop
/// adapter (bridge) publish with -p.
pub fn port_flags(cfg: &PolymathConfig, adapter: &str) -> Vec<String> {
    if adapter != "laptop" {
        return vec![];
    }
    let mut flags = vec![];
    for p in &cfg.ports {
        if p.publish {
            flags.push("-p".to_string());
            flags.push(format!("{}:{}", p.host_port(), p.container));
        }
    }
    flags
}

/// The mount set for one container invocation (verified live on the
/// VM 2026-12-24 — the earlier scheme is impossible and must not come
/// back):
///
/// * Source is mounted read-only at /src — NOT at /app. Mounting the
///   dep volume at /app/node_modules over a read-only /app bind fails:
///   the runtime cannot create the mountpoint (`mkdir /app/node_modules:
///   Read-only file system`, verified).
/// * The OUT volume is the writable work dir at /app. The container
///   starts with `cp -a /src/. /app/` (source is ~2 MB; the copy is
///   the price of a writable tree). Deps and outputs live in volumes,
///   never in the project folder (PLAN.md §3).
/// * The DEP volume mounts at the language path (node /app/node_modules,
///   rust /cargo with CARGO_HOME=/cargo). In test mode it may mount
///   read-only; the work volume is then an ephemeral throwaway volume
///   and the real out volume is linked read-only at /app-out and copied
///   in as well (`copy_from_out`).
#[derive(Debug, Clone)]
pub struct Mounts {
    /// Project source folder on the host → /src:ro.
    pub src_dir: PathBuf,
    /// Volume mounted writable at /app (the out volume, or an ephemeral
    /// throwaway volume in test mode).
    pub work_volume: String,
    /// Dependency volume name.
    pub deps_volume: String,
    /// Where the dep volume mounts (language path, see
    /// `Language::deps_mount_path`).
    pub deps_path: String,
    /// Mount the dep volume read-only (test mode).
    pub deps_readonly: bool,
    /// Real out volume, linked read-only at /app-out (test mode only).
    pub out_ro_volume: Option<String>,
    /// Extra read-only bind mounts (test fixtures → /fixtures/<name>).
    pub extra_ro_mounts: Vec<(String, String)>,
}

pub fn mount_flags(m: &Mounts) -> Vec<String> {
    let mut flags = vec![
        "--mount".to_string(),
        format!("type=bind,source={},target=/src,readonly", m.src_dir.display()),
        "--mount".to_string(),
        format!("type=volume,source={},target=/app", m.work_volume),
        "--mount".to_string(),
        format!(
            "type=volume,source={},target={}{}",
            m.deps_volume,
            m.deps_path,
            if m.deps_readonly { ",readonly" } else { "" }
        ),
    ];
    if let Some(out) = &m.out_ro_volume {
        flags.push("--mount".to_string());
        flags.push(format!(
            "type=volume,source={},target=/app-out,readonly",
            out
        ));
    }
    for (source, target) in &m.extra_ro_mounts {
        flags.push("--mount".to_string());
        flags.push(format!(
            "type=bind,source={},target={},readonly",
            source, target
        ));
    }
    flags
}

/// `--env` flags passing the host's egress proxy into the container.
/// The VM reaches the internet through an egress proxy (host env
/// HTTP_PROXY/HTTPS_PROXY/NO_PROXY); containers share the host network
/// but not its environment, so without these a tool inside the
/// container (cargo, pip, ...) tries direct egress and times out
/// (verified 2026-12-24: cargo → index.crates.io SSL timeout while
/// the host, via the proxy, gets 200). The values may carry the
/// runtime proxy credential; they stay inside the user's own
/// containers and are never printed. Only vars actually set on the
/// host are passed.
pub fn proxy_env_args() -> Vec<String> {
    let mut args = Vec::new();
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(value) = std::env::var(key) {
            args.push("--env".to_string());
            args.push(format!("{}={}", key, value));
        }
    }
    args
}

/// The egress proxy's hostname as used in the proxy env vars.
const EGRESS_PROXY_HOST: &str = "hatch-egress-proxy";

/// `--add-host` value pinning the egress proxy hostname to its live
/// gateway address for a build, derived from the host's /etc/hosts.
/// Why: BuildKit exec containers do NOT inherit the host's /etc/hosts,
/// so `hatch-egress-proxy` inside a build resolves via DNS — and the
/// DNS A record is a rotating 198.18.x.x address that is unreachable
/// from this VM (verified 2026-12-25: dig returns 198.18.208.85,
/// curl to it times out; apt in the build failed "Connection failed
/// [IP: 198.18.200.225 3128]"). The host's /etc/hosts maps the name
/// to the live veth gateway (198.19.0.1, a static render constant),
/// which answers 200 for curl and node alike. Pinning the same
/// mapping with --add-host makes the build resolve the proxy the
/// same way the host does. IPv4 is preferred: the IPv6 gateway
/// endpoint answered 407 to a node client while accepting curl.
/// Returns None when /etc/hosts has no such mapping (e.g. laptop),
/// in which case the build falls back to plain DNS.
pub fn egress_proxy_add_host_with(hosts_content: &str) -> Option<String> {
    for line in hosts_content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let ip = match parts.next() {
            Some(ip) => ip,
            None => continue,
        };
        if parts.any(|name| name == EGRESS_PROXY_HOST) && ip.contains('.') {
            return Some(format!("{}:{}", EGRESS_PROXY_HOST, ip));
        }
    }
    None
}

pub fn egress_proxy_add_host() -> Option<String> {
    let content = std::fs::read_to_string("/etc/hosts").ok()?;
    egress_proxy_add_host_with(&content)
}

/// Proxy build args for `nerdctl build`, taken from the host
/// environment by reference. BuildKit's predefined proxy args
/// (http_proxy/https_proxy/no_proxy, either case) are passed into
/// RUN steps of the build, so apt inside the build can fetch through
/// the VM's egress proxy. The values may carry the runtime proxy
/// credential: they are passed as process argv to nerdctl only —
/// never written to a file, never baked into the image (the app
/// Dockerfile sets no proxy ENV), and masked in --dry-run output
/// (see mask_proxy_values). Only vars actually set on the host are
/// passed.
pub const PROXY_ENV_KEYS: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// `--build-arg KEY=value` pairs for the proxy vars the getter
/// returns. The getter form keeps this unit-testable without
/// mutating the process environment (tests run in parallel).
pub fn proxy_build_args_with<F: Fn(&str) -> Option<String>>(get: F) -> Vec<String> {
    let mut args = Vec::new();
    for key in PROXY_ENV_KEYS {
        if let Some(value) = get(key) {
            args.push("--build-arg".to_string());
            args.push(format!("{}={}", key, value));
        }
    }
    args
}

pub fn proxy_build_args() -> Vec<String> {
    proxy_build_args_with(|k| std::env::var(k).ok())
}

/// Full `nerdctl build` argv (after the base --namespace args) for
/// an app image: the project's own Dockerfile, the project dir as
/// build context, tagged from runtime.image in polymath.yaml.
/// Mirrors cmd_build_runtime's shape, minus the toolchain pins
/// (app images install from apt; they build no toolchain).
/// On the VM adapter the build's RUN steps use host networking:
/// BuildKit's default isolated network cannot reach the egress
/// proxy (verified 2026-12-25: apt-get update in a RUN step failed
/// "Connection failed" to the proxy IP, while a --network host
/// probe container fetched 9427 kB through the same proxy).
/// buildkitd is started with --allow-insecure-entitlement
/// network.host, so the daemon permits it. The laptop adapter
/// keeps BuildKit's default network.
pub fn app_build_argv(
    engine: &Engine,
    tag: &str,
    dockerfile: &Path,
    context: &Path,
) -> Vec<String> {
    let mut args = engine.base_args();
    args.push("build".to_string());
    args.extend(proxy_build_args());
    if let Some(add_host) = egress_proxy_add_host() {
        args.push("--add-host".to_string());
        args.push(add_host);
    }
    if engine.adapter != "laptop" {
        args.push("--network".to_string());
        args.push("host".to_string());
        args.push("--allow".to_string());
        args.push("network.host".to_string());
    }
    args.push("-t".to_string());
    args.push(tag.to_string());
    args.push("-f".to_string());
    args.push(dockerfile.display().to_string());
    args.push(context.display().to_string());
    args
}

/// Mask proxy values in an argv for display (--dry-run): any
/// `--build-arg KEY=value` whose key is a proxy var, and any bare
/// `KEY=value` proxy arg, becomes `KEY=***`. The proxy value may
/// carry the runtime credential and must never be printed.
///
/// Proxy values reach an argv in three shapes, and all three are
/// masked here:
/// - `--build-arg KEY=value` / `--env KEY=value` (two-arg flags)
///   and the joined forms `--build-arg=KEY=value`, `--env=KEY=value`;
/// - a bare credential URL as its own arg
///   (`http://user:pass@host:3128`), which has no `KEY=` to key on;
/// - a credential URL embedded in a non-proxy `KEY=value` pair
///   (e.g. `DATABASE_URL=postgres://user:pass@host/db`), where only
///   the userinfo between `://` and `@` is replaced with `***`.
/// A bare value after `-e`/`--env` with no `=` and no credential
/// URL is a var-name passthrough (`--env FOO`), not a secret, and
/// is left alone. Non-proxy args pass through byte-identical.
pub fn mask_proxy_values(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut after_flag = false;
    for arg in args {
        if after_flag {
            after_flag = false;
            out.push(mask_proxy_assignment(arg));
            continue;
        }
        match arg.as_str() {
            "--build-arg" | "--env" | "-e" => {
                after_flag = true;
                out.push(arg.clone());
                continue;
            }
            _ => out.push(mask_proxy_assignment(arg)),
        }
    }
    out
}

/// Scrub `scheme://user:pass@host` userinfo in free text: the
/// credential between `://` and the next `@` becomes `***`, the
/// rest of the URL is untouched. Text with no credential URL is
/// returned unchanged.
pub fn mask_credential_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(scheme_end) = rest.find("://") {
        let after_scheme = &rest[scheme_end + 3..];
        // The userinfo ends at the first `@` before any `/`, `?`,
        // `#` or whitespace; anything else means no credentials.
        let mut at = None;
        for (i, c) in after_scheme.char_indices() {
            if c == '@' {
                at = Some(i);
                break;
            }
            if c == '/' || c == '?' || c == '#' || c.is_whitespace() {
                break;
            }
        }
        match at {
            Some(i) if i > 0 => {
                out.push_str(&rest[..scheme_end + 3]);
                out.push_str("***@");
                rest = &after_scheme[i + 1..];
            }
            _ => {
                out.push_str(&rest[..scheme_end + 3]);
                rest = after_scheme;
            }
        }
    }
    out.push_str(rest);
    out
}

fn mask_proxy_assignment(arg: &str) -> String {
    // Joined flag forms: --env=KEY=value / --build-arg=KEY=value.
    for prefix in ["--env=", "--build-arg=", "-e="] {
        if let Some(rest) = arg.strip_prefix(prefix) {
            return format!("{}{}", prefix, mask_proxy_assignment(rest));
        }
    }
    if let Some((key, _)) = arg.split_once('=') {
        if PROXY_ENV_KEYS.contains(&key) {
            return format!("{}=***", key);
        }
    }
    mask_credential_urls(arg)
}

/// Build the full `nerdctl run` argv (after the base --namespace args)
/// for one container invocation. `shell_chain` is the `sh -c` command
/// (install && build && run, or a single step); prun prefixes the
/// source copy into the work volume. `copy_from_out` (test mode) also
/// copies the linked /app-out tree into /app after the source.
pub fn run_argv(
    engine: &Engine,
    cfg: &PolymathConfig,
    project_dir: &Path,
    resolved: &ResolvedRuntime,
    container_name: &str,
    mounts: &Mounts,
    shell_chain: &str,
    detach: bool,
    copy_from_out: bool,
    extra_env_file: Option<&Path>,
) -> Vec<String> {
    let internal_net = format!("polymath-{}-internal", cfg.project_name(project_dir));
    let mut args = engine.base_args();
    args.push("run".to_string());
    // nerdctl rejects `-d` together with `--rm` ("flags -d and --rm
    // cannot be specified together", verified 2026-12-24 on
    // `prun run --detach` and on the test Phase B serve container).
    // A detached container is removed explicitly by its caller
    // (cmd_run clears a stopped leftover before starting; test Phase B
    // removes the serve container after probing).
    // Restart policy (decision #32): "no" is the default — the
    // container is removed when it stops (--rm). Any other policy
    // conflicts with --rm (nerdctl rejects the combination, like
    // docker), so it replaces --rm with --restart <policy>.
    if cfg.sandbox.restart == "no" {
        if detach {
            args.push("-d".to_string());
        } else {
            args.push("--rm".to_string());
        }
    } else {
        if detach {
            args.push("-d".to_string());
        }
        args.push("--restart".to_string());
        args.push(cfg.sandbox.restart.clone());
    }
    args.push("--name".to_string());
    args.push(container_name.to_string());
    // Run as root on every adapter. The image default user
    // (polymath, uid 1000) cannot execute anything in this sandbox
    // (verified 2026-12-24: `id` and `touch` both fail with
    // Permission denied) — and on the laptop the named-volume data
    // dirs are drwx------ owned by the host user, which inside the
    // container is root, so the image user cannot even stat /app and
    // `cp -a /src/. /app/` fails (verified live 2026-12-25 Phase 2;
    // same argv with --user root copies fine). Files created as
    // container-root land owned by the host user, so copy-out works.
    args.push("--user".to_string());
    args.push("root".to_string());
    args.extend(sandbox_flags(cfg));
    args.extend(network_flags(cfg, &engine.adapter, &internal_net));
    args.extend(port_flags(cfg, &engine.adapter));
    args.extend(mount_flags(mounts));
    // HOME points at the writable work volume: with a read-only rootfs
    // tools (npm, pip, ...) need somewhere writable for their caches.
    args.push("--env".to_string());
    args.push("HOME=/app".to_string());
    // TMPDIR points at the work volume, not /tmp: with a read-only
    // rootfs the /tmp tmpfs is mounted noexec (nerdctl/containerd
    // default, verified 2026-12-24 — an explicit --mount tmpfs keeps
    // noexec too), so any tool that writes a helper script to the temp
    // dir and runs it (e.g. fb-cli's test stub) fails with EACCES.
    // The work volume is a regular (exec-allowed) mount, so temp
    // files that need to execute belong there.
    args.push("--env".to_string());
    args.push("TMPDIR=/app/.tmp".to_string());
    for (k, v) in resolved.language.deps_env() {
        args.push("--env".to_string());
        args.push(format!("{}={}", k, v));
    }
    // Egress proxy: containers need the host's proxy to reach the
    // internet (see proxy_env_args).
    args.extend(proxy_env_args());
    if let Some(env_file) = &cfg.env_file {
        args.push("--env-file".to_string());
        args.push(env_file.clone());
    }
    if let Some(extra) = extra_env_file {
        args.push("--env-file".to_string());
        args.push(extra.display().to_string());
    }
    args.push(resolved.tag_exact.clone());
    args.push("sh".to_string());
    args.push("-c".to_string());
    let mut chain = String::from("cp -a /src/. /app/");
    if copy_from_out {
        // The real out volume always carries an empty <deps> dir: it is
        // the mountpoint the runtime created for the deps volume in the
        // last live run, and it persists in the volume after unmount
        // (verified 2026-12-24: /v/node_modules exists, 0 bytes).
        // Copying it into /app hits the read-only deps mount and `cp -a`
        // fails on the utime (`preserving times ... Read-only file
        // system`), which fails the whole test before the command runs.
        // tar excludes the deps basename, so the mountpoint is never
        // copied (tar is in the base image: the rust/node builds use it).
        let deps_base = mounts.deps_path.rsplit('/').next().unwrap_or("");
        chain.push_str(&format!(
            " && tar --exclude={} -C /app-out -cf - . | tar -C /app -xf -",
            deps_base
        ));
    }
    chain.push_str(" && mkdir -p /app/.tmp && cd /app && ");
    chain.push_str(shell_chain);
    args.push(chain);
    args
}

/// `nerdctl run` argv for an attached service container (detached,
/// on the project-internal network, data in its named volume).
/// On the VM adapter the service shares host networking and runs as
/// root, like every other prun container (the CNI bridge cannot create
/// interfaces in this sandbox; the image user cannot execute). Service
/// images on the VM are unproven — the pilot has no services.
pub fn service_argv(
    engine: &Engine,
    project_name: &str,
    service: &crate::config::Service,
) -> Vec<String> {
    let mut args = engine.base_args();
    args.push("run".to_string());
    args.push("-d".to_string());
    args.push("--rm".to_string());
    args.push("--name".to_string());
    args.push(format!("{}-{}", project_name, service.name));
    // Root on every adapter (same volume-permission reason as
    // run_argv: service volumes are root-owned drwx------, the image
    // user cannot use them). Network stays adapter-dependent.
    args.push("--user".to_string());
    args.push("root".to_string());
    if engine.adapter != "laptop" {
        args.push("--network".to_string());
        args.push("host".to_string());
    } else {
        args.push("--network".to_string());
        args.push(format!("polymath-{}-internal", project_name));
    }
    args.extend(proxy_env_args());
    for vol in &service.volumes {
        // "name:/path" — named volume mount.
        args.push("--mount".to_string());
        args.push(format!("type=volume,source={},target={}", vol.split(':').next().unwrap_or(vol), vol.split(':').nth(1).unwrap_or(vol)));
    }
    if let Some(env_file) = &service.env_file {
        args.push("--env-file".to_string());
        args.push(env_file.clone());
    }
    args.push(service.image.clone());
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::*;

    fn test_cfg() -> PolymathConfig {
        PolymathConfig {
            version: 1,
            project: Some("hub".into()),
            runtime: Runtime {
                language: Language::Node,
                version: None,
                image: None,
            },
            install: Some(Install {
                command: "npm ci".into(),
            }),
            build: Some(Build {
                command: "npm run build".into(),
                workdir: "/app".into(),
            }),
            run: Run {
                command: "npm start".into(),
                workdir: "/app".into(),
            },
            ports: vec![PortMapping {
                container: 3000,
                host: Some(3000),
                protocol: "tcp".into(),
                publish: true,
            }],
            services: vec![],
            sandbox: Sandbox::default(),
            health: None,
            env_file: None,
        }
    }

    fn test_engine() -> Engine {
        Engine {
            nerdctl: PathBuf::from("/nonexistent/nerdctl"),
            namespace: "moby".into(),
            adapter: "sandbox-vm".into(),
            home: None,
            nerdctl_toml: None,
            bin_dir: None,
        }
    }

    fn test_mounts() -> Mounts {
        Mounts {
            src_dir: PathBuf::from("/home/polymath/Projects/PodConnect-Hub"),
            work_volume: "hub-out-9f2c00000000".to_string(),
            deps_volume: "hub-deps-9f2c00000000".to_string(),
            deps_path: "/app/node_modules".to_string(),
            deps_readonly: false,
            out_ro_volume: None,
            extra_ro_mounts: vec![],
        }
    }

    #[test]
    fn sandbox_flags_carry_defaults() {
        let flags = sandbox_flags(&test_cfg());
        assert!(flags.contains(&"--memory".to_string()));
        assert!(flags.contains(&"512m".to_string()));
        assert!(flags.contains(&"--cpus".to_string()));
        assert!(flags.contains(&"1".to_string()));
        assert!(flags.contains(&"--read-only".to_string()));
        assert!(flags.contains(&"--cap-drop".to_string()));
        assert!(flags.contains(&"NET_RAW".to_string()));
    }

    #[test]
    fn internal_only_without_services_is_host_on_vm_none_on_laptop() {
        let flags = network_flags(&test_cfg(), "sandbox-vm", "polymath-hub-internal");
        assert_eq!(flags, vec!["--network".to_string(), "host".to_string()]);
        let flags = network_flags(&test_cfg(), "laptop", "polymath-hub-internal");
        assert_eq!(flags, vec!["--network".to_string(), "none".to_string()]);
    }

    #[test]
    fn vm_adapter_maps_every_network_policy_to_host() {
        // Verified 2026-12-24: --network none fails in this sandbox
        // (ioctl SIOCSIFFLAGS EPERM); the bridge cannot create
        // interfaces either. The declared policy stays in the yaml.
        let mut cfg = test_cfg();
        for mode in [
            NetworkMode::None,
            NetworkMode::InternalOnly,
            NetworkMode::Full,
        ] {
            cfg.sandbox.network = mode;
            let flags = network_flags(&cfg, "sandbox-vm", "polymath-hub-internal");
            assert_eq!(
                flags,
                vec!["--network".to_string(), "host".to_string()],
                "mode {:?} on the VM must be host networking",
                mode
            );
        }
        // The laptop adapter enforces the policy for real.
        cfg.sandbox.network = NetworkMode::None;
        assert_eq!(
            network_flags(&cfg, "laptop", "x"),
            vec!["--network".to_string(), "none".to_string()]
        );
        cfg.sandbox.network = NetworkMode::Full;
        assert_eq!(
            network_flags(&cfg, "laptop", "x"),
            vec!["--network".to_string(), "bridge".to_string()]
        );
    }

    #[test]
    fn full_on_vm_is_host_networking() {
        let mut cfg = test_cfg();
        cfg.sandbox.network = NetworkMode::Full;
        let flags = network_flags(&cfg, "sandbox-vm", "x");
        assert_eq!(flags, vec!["--network".to_string(), "host".to_string()]);
        let flags = network_flags(&cfg, "laptop", "x");
        assert_eq!(flags, vec!["--network".to_string(), "bridge".to_string()]);
    }

    #[test]
    fn run_argv_mounts_source_readonly_and_names_container() {
        let engine = test_engine();
        let cfg = test_cfg();
        let resolved = ResolvedRuntime {
            language: Language::Node,
            requirement: ">=22.5.0".into(),
            line: "22".into(),
            tag_major: "polymath/runtime:node-22".into(),
            tag_exact: "polymath/runtime:node-22.24.0".into(),
            pinned_version: Some("22.24.0".into()),
            image_override: false,
            edition: None,
        };
        let argv = run_argv(
            &engine,
            &cfg,
            Path::new("/home/polymath/Projects/PodConnect-Hub"),
            &resolved,
            "hub",
            &test_mounts(),
            "npm ci && npm run build && npm start",
            false,
            false,
            None,
        );
        assert!(argv.contains(&"polymath/runtime:node-22.24.0".to_string()));
        assert!(argv.contains(&"hub".to_string()));
        // Source is read-only at /src; the work volume is /app.
        assert!(argv.iter().any(|a| a.contains("target=/src,readonly")));
        assert!(argv.iter().any(|a| a.contains("target=/app")));
        assert!(argv.iter().any(|a| a.contains("/app/node_modules")));
        // VM adapter: root user (the image user cannot exec here),
        // host networking, no -p flags, read-only rootfs + tmpfs.
        assert!(argv.contains(&"--user".to_string()));
        assert!(argv.contains(&"root".to_string()));
        assert!(argv.iter().any(|a| a == "host"));
        assert!(!argv.contains(&"-p".to_string()));
        assert!(argv.contains(&"--read-only".to_string()));
        assert!(argv.contains(&"--tmpfs".to_string()));
        // The command copies the source into the work volume first.
        assert!(argv.iter().any(|a| a.starts_with("cp -a /src/. /app/")));
        // HOME points at the writable work volume.
        assert!(argv.iter().any(|a| a == "HOME=/app"));
        // TMPDIR points at the work volume, not /tmp: the /tmp tmpfs
        // is mounted noexec, so a tool that writes a helper script to
        // the temp dir and runs it fails with EACCES (fb-cli stub,
        // 2026-12-24). The chain creates the dir before the command.
        assert!(argv.iter().any(|a| a == "TMPDIR=/app/.tmp"));
        assert!(argv
            .iter()
            .any(|a| a.contains("mkdir -p /app/.tmp")));
    }

    #[test]
    fn test_mounts_link_out_readonly_and_copy_it_in() {
        let engine = test_engine();
        let cfg = test_cfg();
        let resolved = ResolvedRuntime {
            language: Language::Node,
            requirement: ">=22.5.0".into(),
            line: "22".into(),
            tag_major: "polymath/runtime:node-22".into(),
            tag_exact: "polymath/runtime:node-22.24.0".into(),
            pinned_version: Some("22.24.0".into()),
            image_override: false,
            edition: None,
        };
        let mut mounts = test_mounts();
        mounts.work_volume = "hub-test-ephemeral".to_string();
        mounts.deps_readonly = true;
        mounts.out_ro_volume = Some("hub-out-9f2c00000000".to_string());
        let argv = run_argv(
            &engine,
            &cfg,
            Path::new("/home/polymath/Projects/PodConnect-Hub"),
            &resolved,
            "hub-test",
            &mounts,
            "npm test",
            false,
            true,
            None,
        );
        assert!(argv
            .iter()
            .any(|a| a.contains("target=/app-out,readonly")));
        assert!(argv.iter().any(|a| a.contains(",readonly")));
        assert!(argv.iter().any(|a| a.contains(
            "tar --exclude=node_modules -C /app-out -cf - . | tar -C /app -xf -"
        )));
    }

    #[test]
    fn proxy_build_args_pass_only_set_vars() {
        let args = proxy_build_args_with(|k| match k {
            "http_proxy" => Some("http://proxy:3128".to_string()),
            "NO_PROXY" => Some("localhost".to_string()),
            _ => None,
        });
        assert_eq!(
            args,
            vec![
                "--build-arg".to_string(),
                "NO_PROXY=localhost".to_string(),
                "--build-arg".to_string(),
                "http_proxy=http://proxy:3128".to_string(),
            ]
        );
        // Nothing set → no build args at all.
        let empty = proxy_build_args_with(|_| None);
        assert!(empty.is_empty());
    }

    #[test]
    fn egress_proxy_add_host_picks_ipv4_from_hosts() {
        let hosts = "# comment\n127.0.0.1 localhost\n198.19.0.1 hatch-egress-proxy\nfd8b:4f84:7d32:99::1 hatch-egress-proxy\n";
        assert_eq!(
            egress_proxy_add_host_with(hosts).as_deref(),
            Some("hatch-egress-proxy:198.19.0.1")
        );
    }

    #[test]
    fn egress_proxy_add_host_none_without_mapping() {
        assert_eq!(
            egress_proxy_add_host_with("127.0.0.1 localhost\n"),
            None
        );
        // IPv6-only mapping is skipped (IPv4 preferred; see doc comment).
        assert_eq!(
            egress_proxy_add_host_with("fd8b:4f84:7d32:99::1 hatch-egress-proxy\n"),
            None
        );
    }

    #[test]
    fn app_build_argv_has_tag_dockerfile_and_context() {
        let engine = test_engine();
        let argv = app_build_argv(
            &engine,
            "polymath/apps/neofetch:1",
            Path::new("/proj/apps/neofetch/Dockerfile"),
            Path::new("/proj/apps/neofetch"),
        );
        assert_eq!(argv[0], "--namespace");
        assert_eq!(argv[1], "moby");
        assert!(argv.contains(&"build".to_string()));
        // VM adapter: RUN steps need host networking to reach the
        // egress proxy (BuildKit's default network cannot).
        assert!(argv.contains(&"--network".to_string()));
        assert!(argv.contains(&"host".to_string()));
        assert!(argv.contains(&"--allow".to_string()));
        assert!(argv.contains(&"network.host".to_string()));
        assert!(argv.contains(&"-t".to_string()));
        assert!(argv.contains(&"polymath/apps/neofetch:1".to_string()));
        assert!(argv.contains(&"-f".to_string()));
        assert!(argv.contains(&"/proj/apps/neofetch/Dockerfile".to_string()));
        assert_eq!(argv.last().unwrap(), "/proj/apps/neofetch");
    }

    #[test]
    fn mask_proxy_values_hides_credentials() {
        let args = vec![
            "--namespace".to_string(),
            "moby".to_string(),
            "build".to_string(),
            "--build-arg".to_string(),
            "http_proxy=http://user:secret@proxy:3128".to_string(),
            "--build-arg".to_string(),
            "FOO=bar".to_string(),
            "-t".to_string(),
            "polymath/apps/neofetch:1".to_string(),
        ];
        let masked = mask_proxy_values(&args);
        assert!(masked.contains(&"http_proxy=***".to_string()));
        assert!(!masked.iter().any(|a| a.contains("secret")));
        // Non-proxy values pass through untouched.
        assert!(masked.contains(&"FOO=bar".to_string()));
        assert!(masked.contains(&"polymath/apps/neofetch:1".to_string()));
    }

    #[test]
    fn mask_proxy_values_masks_env_flag_standalone_values() {
        // The run argv shape: proxy vars arrive as a standalone
        // KEY=value arg after `-e` / `--env` (see proxy_env_args).
        let args = vec![
            "run".to_string(),
            "--env".to_string(),
            "http_proxy=http://user:secret@proxy:3128".to_string(),
            "--env".to_string(),
            "https_proxy=http://user:secret@proxy:3128".to_string(),
            "-e".to_string(),
            "NO_PROXY=localhost".to_string(),
            "--env".to_string(),
            "HOME=/app".to_string(),
        ];
        let masked = mask_proxy_values(&args);
        assert!(masked.contains(&"http_proxy=***".to_string()));
        assert!(masked.contains(&"https_proxy=***".to_string()));
        assert!(masked.contains(&"NO_PROXY=***".to_string()));
        assert!(!masked.iter().any(|a| a.contains("secret")));
        assert!(!masked.iter().any(|a| a.contains("user:secret")));
        // Non-proxy env values pass through byte-identical.
        assert!(masked.contains(&"HOME=/app".to_string()));
    }

    #[test]
    fn mask_proxy_values_masks_bare_credential_urls_and_joined_flags() {
        let args = vec![
            "--build-arg=http_proxy=http://user:secret@proxy:3128".to_string(),
            "--env=https_proxy=http://user:secret@proxy:3128".to_string(),
            "http://user:secret@proxy:3128".to_string(),
            "DATABASE_URL=postgres://dbuser:dbpass@db:5432/app".to_string(),
            "http://proxy:3128".to_string(),
            "plain-arg".to_string(),
        ];
        let masked = mask_proxy_values(&args);
        assert!(!masked.iter().any(|a| a.contains("secret")));
        assert!(!masked.iter().any(|a| a.contains("dbpass")));
        assert!(masked.contains(&"--build-arg=http_proxy=***".to_string()));
        assert!(masked.contains(&"--env=https_proxy=***".to_string()));
        assert!(masked.contains(&"http://***@proxy:3128".to_string()));
        assert!(masked.contains(
            &"DATABASE_URL=postgres://***@db:5432/app".to_string()
        ));
        // A URL with no userinfo is not a credential and is untouched.
        assert!(masked.contains(&"http://proxy:3128".to_string()));
        assert!(masked.contains(&"plain-arg".to_string()));
    }

    #[test]
    fn mask_proxy_values_masks_build_runtime_argv_shape() {
        // cmd_build_runtime's argv shape: toolchain pins plus the
        // proxy build args an app/runtime build carries.
        let args = vec![
            "--namespace".to_string(),
            "moby".to_string(),
            "build".to_string(),
            "--build-arg".to_string(),
            "NODE_VERSION=22.24.0".to_string(),
            "--build-arg".to_string(),
            "NODE_SHA256=deadbeef".to_string(),
            "--build-arg".to_string(),
            "http_proxy=http://user:secret@proxy:3128".to_string(),
            "--build-arg".to_string(),
            "https_proxy=http://user:secret@proxy:3128".to_string(),
            "-t".to_string(),
            "polymath/runtime:node-22.24.0".to_string(),
        ];
        let masked = mask_proxy_values(&args);
        assert!(masked.contains(&"http_proxy=***".to_string()));
        assert!(masked.contains(&"https_proxy=***".to_string()));
        assert!(!masked.iter().any(|a| a.contains("secret")));
        // Pins and tag pass through byte-identical.
        assert!(masked.contains(&"NODE_VERSION=22.24.0".to_string()));
        assert!(masked.contains(&"NODE_SHA256=deadbeef".to_string()));
        assert!(masked.contains(&"polymath/runtime:node-22.24.0".to_string()));
    }

    #[test]
    fn mask_credential_urls_leaves_plain_text_untouched() {
        assert_eq!(
            mask_credential_urls("npm ci && npm start"),
            "npm ci && npm start"
        );
        assert_eq!(
            mask_credential_urls("http://proxy:3128"),
            "http://proxy:3128"
        );
        assert_eq!(
            mask_credential_urls("curl http://user:secret@proxy:3128/x"),
            "curl http://***@proxy:3128/x"
        );
    }

    #[test]
    fn restart_no_keeps_rm_and_restart_policy_replaces_it() {
        let engine = test_engine();
        let cfg = test_cfg();
        let resolved = ResolvedRuntime {
            language: Language::Node,
            requirement: ">=22.5.0".into(),
            line: "22".into(),
            tag_major: "polymath/runtime:node-22".into(),
            tag_exact: "polymath/runtime:node-22.24.0".into(),
            pinned_version: Some("22.24.0".into()),
            image_override: false,
            edition: None,
        };
        let argv = run_argv(
            &engine,
            &cfg,
            Path::new("/home/polymath/Projects/PodConnect-Hub"),
            &resolved,
            "hub",
            &test_mounts(),
            "npm start",
            false,
            false,
            None,
        );
        assert!(argv.contains(&"--rm".to_string()));
        assert!(!argv.contains(&"--restart".to_string()));
        let mut cfg2 = test_cfg();
        cfg2.sandbox.restart = "unless-stopped".to_string();
        let argv2 = run_argv(
            &engine,
            &cfg2,
            Path::new("/home/polymath/Projects/PodConnect-Hub"),
            &resolved,
            "hub",
            &test_mounts(),
            "npm start",
            false,
            false,
            None,
        );
        assert!(!argv2.contains(&"--rm".to_string()));
        assert!(argv2.contains(&"--restart".to_string()));
        assert!(argv2.contains(&"unless-stopped".to_string()));
    }

    #[test]
    fn run_argv_runs_as_root_on_laptop_adapter_too() {
        // Laptop fix (3), merged 2026-12-26 (0.1.1): --user root on
        // EVERY adapter. The laptop's named-volume data dirs are
        // drwx------ owned by the host user, so the image user cannot
        // even stat /app (verified live 2026-12-25 Phase 2).
        let mut engine = test_engine();
        engine.adapter = "laptop".to_string();
        let cfg = test_cfg();
        let resolved = ResolvedRuntime {
            language: Language::Node,
            requirement: ">=22.5.0".into(),
            line: "22".into(),
            tag_major: "polymath/runtime:node-22".into(),
            tag_exact: "polymath/runtime:node-22.24.0".into(),
            pinned_version: Some("22.24.0".into()),
            image_override: false,
            edition: None,
        };
        let argv = run_argv(
            &engine,
            &cfg,
            Path::new("/home/polymath/Projects/PodConnect-Hub"),
            &resolved,
            "hub",
            &test_mounts(),
            "npm start",
            false,
            false,
            None,
        );
        assert!(argv.contains(&"--user".to_string()));
        assert!(argv.contains(&"root".to_string()));
    }

    #[test]
    fn service_argv_runs_as_root_on_laptop_adapter_too() {
        // Same laptop fix (3) for services: service volumes are
        // root-owned drwx------, the image user cannot use them.
        let mut engine = test_engine();
        engine.adapter = "laptop".to_string();
        let service = crate::config::Service {
            name: "db".to_string(),
            image: "postgres:16".to_string(),
            volumes: vec!["hub-db:/var/lib/postgresql/data".to_string()],
            env_file: None,
        };
        let argv = service_argv(&engine, "hub", &service);
        assert!(argv.contains(&"--user".to_string()));
        assert!(argv.contains(&"root".to_string()));
        // Network stays adapter-dependent (laptop: internal net).
        assert!(argv.contains(&"polymath-hub-internal".to_string()));
    }

    #[test]
    fn xpra_run_argv_matches_live_container() {
        // linux-package-design §5b step 3; shape verified against the
        // live laptop polymath-xpra container (inspect 2026-12-26):
        // NetworkMode host, RestartPolicy unless-stopped, User
        // polymath (image default — NO --user flag), socket volume
        // polymath-xpra-sockets at /tmp/.X11-unix.
        let engine = test_engine();
        let argv = xpra_run_argv(&engine);
        assert_eq!(argv[0], "--namespace");
        assert_eq!(argv[1], "moby");
        assert!(argv.contains(&"run".to_string()));
        assert!(argv.contains(&"-d".to_string()));
        assert!(argv.contains(&"polymath-xpra".to_string()));
        assert!(argv.contains(&"--restart".to_string()));
        assert!(argv.contains(&"unless-stopped".to_string()));
        assert!(argv.contains(&"--network".to_string()));
        assert!(argv.contains(&"host".to_string()));
        assert!(argv.contains(&"polymath-xpra-sockets:/tmp/.X11-unix".to_string()));
        assert!(argv.contains(&"polymath/runtime:xpra-1".to_string()));
        assert!(!argv.contains(&"--user".to_string()));
        assert!(!argv.contains(&"-p".to_string()));
        assert_eq!(argv.last().unwrap(), "polymath/runtime:xpra-1");
    }
}
