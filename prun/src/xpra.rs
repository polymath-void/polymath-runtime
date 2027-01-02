//! Shared Xpra display server and `prun display` / `prun desktop` commands
//! (extracted from engine.rs + main.rs, ADR-005).

use crate::cli::{DisplayAction, DisplayArgs};
use crate::engine::{self, Engine};
use crate::{emit, Ctx, ExitError, EXIT_USAGE};
use std::path::Path;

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

fn laptop_engine() -> Engine {
    std::env::set_var("POLYMATH_ADAPTER", "laptop");
    Engine::discover()
}

fn http_get(
    host: &str,
    port: u16,
    path: &str,
    body_must_contain: Option<&str>,
) -> (bool, String) {
    use std::io::{Read, Write};
    let addr = format!("{}:{}", host, port);
    let mut stream = match std::net::TcpStream::connect(&addr) {
        Ok(s) => s,
        Err(_) => return (false, String::new()),
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(3)));
    let req = format!(
        "GET {} HTTP/1.0\r\nHost: {}\r\nConnection: close\r\n\r\n",
        path, host
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return (false, String::new());
    }
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).into_owned();
    let mut parts = text.splitn(2, "\r\n\r\n");
    let head = parts.next().unwrap_or("");
    let body = parts.next().unwrap_or("").to_string();
    let ok_status = head
        .lines()
        .next()
        .map(|l| l.contains(" 200 "))
        .unwrap_or(false);
    let ok_body = match body_must_contain {
        Some(needle) => body.contains(needle),
        None => true,
    };
    (ok_status && ok_body, body)
}

fn wait_for_http(
    host: &str,
    port: u16,
    path: &str,
    body_must_contain: Option<&str>,
    secs: u64,
) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    loop {
        let (ok, _) = http_get(host, port, path, body_must_contain);
        if ok {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}

fn run_script(path: &Path, what: &str) -> Result<(), ExitError> {
    if !path.is_file() {
        return Err(ExitError::operational(format!(
            "{} script missing at {} — the packaged install is incomplete",
            what,
            path.display()
        )));
    }
    let status = std::process::Command::new("bash")
        .arg(path)
        .status()
        .map_err(|e| {
            ExitError::operational(format!("cannot run {} ({}): {}", what, path.display(), e))
        })?;
    if status.success() {
        Ok(())
    } else {
        Err(ExitError::operational(format!(
            "{} failed (exit {}) — see its output above",
            what,
            status.code().unwrap_or(-1)
        )))
    }
}

pub fn display_start(engine: &Engine, ctx: &Ctx) -> Result<(), ExitError> {
    let Some(home) = engine::find_home() else {
        return Err(ExitError::operational(
            "cannot find the project home (images/versions.yaml) — set POLYMATH_HOME"
                .to_string(),
        ));
    };
    if !ctx.dry_run {
        engine.require_available()?;
    }
    let image_present = if ctx.dry_run {
        false
    } else {
        engine.image_present(XPRA_IMAGE)?
    };
    if !image_present {
        let dockerfile = home.join("images").join("xpra").join("Dockerfile");
        if !dockerfile.exists() {
            return Err(ExitError::operational(format!(
                "xpra image {} is not present and no Dockerfile at {} — \
                 the packaged install is incomplete",
                XPRA_IMAGE,
                dockerfile.display()
            )));
        }
        let build_args = engine::app_build_argv(
            engine,
            XPRA_IMAGE,
            &dockerfile,
            &home.join("images").join("xpra"),
        );
        if ctx.dry_run {
            emit(&format!(
                "nerdctl {}",
                engine::mask_proxy_values(&build_args).join(" ")
            ));
        } else {
            eprintln!("prun: building xpra image {} ...", XPRA_IMAGE);
            let code = engine.run_streaming(&build_args)?;
            if code != 0 {
                return Err(ExitError::operational(format!(
                    "xpra image build failed (exit {})",
                    code
                )));
            }
        }
    }
    if !ctx.dry_run && engine.container_running(XPRA_CONTAINER) {
        eprintln!("prun: xpra screen already up (:100)");
    } else {
        let run_args = xpra_run_argv(engine);
        if ctx.dry_run {
            emit(&format!(
                "nerdctl {}",
                engine::mask_proxy_values(&run_args).join(" ")
            ));
        } else {
            engine.remove_container(XPRA_CONTAINER);
            let code = engine.run_streaming(&run_args)?;
            if code != 0 {
                return Err(ExitError::operational(format!(
                    "could not start {} (exit {}) — see the nerdctl output above",
                    XPRA_CONTAINER, code
                )));
            }
        }
    }
    if ctx.dry_run {
        emit("would poll http://127.0.0.1:10000/ for 200 (<=30 s)");
        return Ok(());
    }
    if wait_for_http("127.0.0.1", XPRA_HTTP_PORT, "/", None, 30) {
        emit("xpra: up (:100, http://127.0.0.1:10000/)");
        Ok(())
    } else {
        Err(ExitError::operational(
            "xpra did not answer on http://127.0.0.1:10000/ within 30 s — \
             the screen is down; check `nerdctl --namespace moby logs polymath-xpra`"
                .to_string(),
        ))
    }
}

pub fn cmd_display(ctx: &Ctx, args: &DisplayArgs) -> Result<(), ExitError> {
    let engine = laptop_engine();
    match &args.action {
        DisplayAction::Start => display_start(&engine, ctx),
        DisplayAction::Stop => {
            if ctx.dry_run {
                emit("nerdctl --namespace moby stop polymath-xpra");
                emit("nerdctl --namespace moby rm polymath-xpra");
                return Ok(());
            }
            engine.require_available()?;
            let (code, out) = engine.run_capture(
                &engine.argv(&["stop", XPRA_CONTAINER]),
            )?;
            if code != 0 {
                eprintln!("prun: stop polymath-xpra: {}", out.trim());
            }
            engine.remove_container(XPRA_CONTAINER);
            emit("xpra: stopped");
            Ok(())
        }
        DisplayAction::Status => {
            let running = if ctx.dry_run {
                false
            } else {
                engine.container_running(XPRA_CONTAINER)
            };
            let (http_ok, _) = if ctx.dry_run {
                (false, String::new())
            } else {
                http_get("127.0.0.1", XPRA_HTTP_PORT, "/", None)
            };
            if running && http_ok {
                emit("xpra: up (:100, http://127.0.0.1:10000/)");
            } else if running {
                emit("xpra: container up but :10000 not answering");
            } else {
                emit("xpra: down (container polymath-xpra not running)");
            }
            Ok(())
        }
    }
}

pub fn cmd_desktop(ctx: &Ctx) -> Result<(), ExitError> {
    const DASHBOARD_URL: &str = "http://127.0.0.1:8888/#desktop";
    let Some(home) = engine::find_home() else {
        return Err(ExitError::operational(
            "cannot find the project home (images/versions.yaml) — set POLYMATH_HOME"
                .to_string(),
        ));
    };
    let engine = laptop_engine();
    let adapter = home.join("engine").join("adapters").join("laptop");
    let start_engine = adapter.join("start-engine.sh");
    let start_buildkit = adapter.join("start-buildkit.sh");
    let start_dashboard = home.join("dashboard").join("start-dashboard-laptop.sh");
    if ctx.dry_run {
        emit(&format!("would run {}", start_engine.display()));
        emit("would wait for nerdctl version to print a Server: section (<=30 s)");
        emit(&format!("would run {}", start_buildkit.display()));
        emit("would run: prun display start");
        emit(&format!("would run {}", start_dashboard.display()));
        emit("would poll http://127.0.0.1:8888/api/health for 200, then /api/display/xpra for status up (<=30 s)");
        emit(&format!("would open chromium --app={}", DASHBOARD_URL));
        return Ok(());
    }
    run_script(&start_engine, "start-engine.sh")?;
    if !engine.is_available() {
        return Err(ExitError::engine(
            "engine did not answer (nerdctl version has no Server: section) — \
             see the start-engine.sh output above"
                .to_string(),
        ));
    }
    run_script(&start_buildkit, "start-buildkit.sh")?;
    display_start(&engine, ctx)?;
    run_script(&start_dashboard, "start-dashboard-laptop.sh")?;
    if !wait_for_http("127.0.0.1", 8888, "/api/health", None, 30) {
        return Err(ExitError::operational(
            "dashboard did not answer on http://127.0.0.1:8888/api/health within 30 s"
                .to_string(),
        ));
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let xpra_up = loop {
        let (_, body) = http_get("127.0.0.1", 8888, "/api/display/xpra", None);
        if body.contains("\"status\":\"up\"") || body.contains("\"status\": \"up\"") {
            break true;
        }
        if std::time::Instant::now() >= deadline {
            break false;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    };
    if !xpra_up {
        return Err(ExitError::operational(
            "dashboard is up but /api/display/xpra does not report status up within 30 s — \
             the screen is down; `prun display status` to check it"
                .to_string(),
        ));
    }
    let spawn = |prog: &str, args: &[&str]| -> std::io::Result<std::process::Child> {
        std::process::Command::new(prog)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    };
    match spawn("chromium", &["--app", DASHBOARD_URL]) {
        Ok(mut child) => {
            let _ = child.try_wait();
            emit("desktop: opened in Chromium");
            Ok(())
        }
        Err(_) => match spawn("firefox", &["--new-window", DASHBOARD_URL]) {
            Ok(mut child) => {
                let _ = child.try_wait();
                eprintln!(
                    "prun: Chromium is not installed — opened {} in a normal Firefox window, not the app window",
                    DASHBOARD_URL
                );
                emit("desktop: opened in Firefox");
                Ok(())
            }
            Err(_) => {
                eprintln!(
                    "prun: no Chromium or Firefox found — open the desktop yourself: {}",
                    DASHBOARD_URL
                );
                Err(ExitError::new(
                    EXIT_USAGE,
                    format!("no browser found; desktop is at {}", DASHBOARD_URL),
                ))
            }
        },
    }
}
