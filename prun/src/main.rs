//! `prun` — Polymath Runtime runner.
//!
//! Exit codes (scaffold §4c): 0 ok, 1 operational failure, 2 usage
//! error (clap's own), 3 config/validation error, 4 engine unavailable,
//! 5 test failure. Results go to stdout, diagnostics to stderr.
//! Never panic on a broken pipe — `emit` exits 0 cleanly instead.

mod cli;
mod config;
mod engine;
mod maint;
mod proxy;
mod resolve;
mod status;
mod volumes;
mod xpra;

use clap::Parser;
use cli::{Cli, Commands};
use config::{load_config, load_test_config, TestConfig};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

pub const EXIT_OK: u8 = 0;
pub const EXIT_OPERATIONAL: u8 = 1;
pub const EXIT_USAGE: u8 = 2;
pub const EXIT_CONFIG: u8 = 3;
pub const EXIT_ENGINE: u8 = 4;
pub const EXIT_TEST: u8 = 5;

/// Error carrying a stable exit-code category. `main` prints one line
/// on stderr (`prun: <what>`) and exits with the code.
#[derive(Debug)]
pub struct ExitError {
    pub code: u8,
    pub message: String,
}

impl ExitError {
    pub fn new(code: u8, message: impl Into<String>) -> Self {
        ExitError {
            code,
            message: message.into(),
        }
    }
    pub fn operational(message: impl Into<String>) -> Self {
        Self::new(EXIT_OPERATIONAL, message)
    }
    pub fn config(message: impl Into<String>) -> Self {
        Self::new(EXIT_CONFIG, message)
    }
    pub fn engine(message: impl Into<String>) -> Self {
        Self::new(EXIT_ENGINE, message)
    }
    pub fn test(message: impl Into<String>) -> Self {
        Self::new(EXIT_TEST, message)
    }
}

impl std::fmt::Display for ExitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ExitError {}

impl From<anyhow::Error> for ExitError {
    fn from(e: anyhow::Error) -> Self {
        ExitError::operational(format!("{:#}", e))
    }
}

/// Write one line to stdout. On a broken pipe, exit 0 cleanly — never
/// panic (scaffold §4, rust-clap-cli skill).
pub fn emit(line: &str) {
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    if writeln!(lock, "{}", line).is_err() {
        // Broken pipe: the reader went away; a CLI exits 0 here.
        std::process::exit(0);
    }
    let _ = lock.flush();
}

pub struct Ctx {
    pub(crate) project_dir: PathBuf,
    pub(crate) config_path: PathBuf,
    pub(crate) json: bool,
    pub(crate) verbose: bool,
    pub(crate) dry_run: bool,
}

impl Ctx {
    fn log(&self, msg: &str) {
        if self.verbose {
            eprintln!("prun: {}", msg);
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let project_dir = cli
        .project
        .clone()
        .unwrap_or_else(|| PathBuf::from("."))
        .canonicalize()
        .unwrap_or_else(|_| {
            cli.project
                .clone()
                .unwrap_or_else(|| PathBuf::from("."))
        });
    let config_path = match &cli.config {
        Some(p) => p.clone(),
        None => config::default_config_path(&project_dir),
    };
    let ctx = Ctx {
        project_dir,
        config_path,
        json: cli.json,
        verbose: cli.verbose,
        dry_run: cli.dry_run,
    };
    match run(&ctx, &cli.command) {
        Ok(()) => ExitCode::from(EXIT_OK),
        Err(e) => {
            eprintln!("prun: {}", e.message);
            ExitCode::from(e.code)
        }
    }
}

fn run(ctx: &Ctx, cmd: &Commands) -> Result<(), ExitError> {
    match cmd {
        Commands::Run(args) => cmd_run(ctx, args),
        Commands::Build(args) => cmd_build(ctx, args),
        Commands::Test(args) => cmd_test(ctx, args),
        Commands::Clean(args) => maint::cmd_clean(ctx, args),
        Commands::Prune(args) => maint::cmd_prune(ctx, args),
        Commands::Status(args) => maint::cmd_status(ctx, args),
        Commands::Config(args) => maint::cmd_config(ctx, args),
        Commands::Desktop => xpra::cmd_desktop(ctx),
        Commands::Display(args) => xpra::cmd_display(ctx, args),
    }
}

pub(crate) fn load_project_config(ctx: &Ctx) -> Result<config::PolymathConfig, ExitError> {
    if !ctx.config_path.exists() {
        return Err(ExitError::config(format!(
            "no polymath.yaml at {} — run prun inside a project folder \
             or pass --project / --config",
            ctx.config_path.display()
        )));
    }
    load_config(&ctx.config_path)
}

/// Ask "y/N" on stdin. Non-tty or anything but "y" means no.
pub(crate) fn confirm(prompt: &str) -> bool {
    eprint!("{} [y/N] ", prompt);
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    match std::io::stdin().read_line(&mut line) {
        Ok(_) => line.trim().eq_ignore_ascii_case("y"),
        Err(_) => false,
    }
}

// ---------------------------------------------------------------------------
// prun run
// ---------------------------------------------------------------------------

fn cmd_run(ctx: &Ctx, args: &cli::RunArgs) -> Result<(), ExitError> {
    let cfg = load_project_config(ctx)?;
    let resolved = resolve::resolve(&ctx.project_dir, &cfg)?;
    let engine = engine::Engine::discover();
    ctx.log(&format!(
        "run {} → {} (engine {})",
        cfg.project_name(&ctx.project_dir),
        resolved.tag_exact,
        engine.nerdctl.display()
    ));
    if !ctx.dry_run {
        engine.require_available()?;
        if !engine.image_present(&resolved.tag_exact)? {
            return Err(ExitError::operational(format!(
                "runtime image {} is not present locally — run `prun build --runtime-only` \
                 first (the runtime-builder builds it; prun never substitutes another version)",
                resolved.tag_exact
            )));
        }
    }

    let project_name = cfg.project_name(&ctx.project_dir);
    let suffix = volumes::volume_suffix(&ctx.project_dir, resolved.language);
    let deps_vol = volumes::deps_volume(&project_name, &suffix);
    let out_vol = volumes::out_volume(&project_name, &suffix);
    let container = format!("{}-run", project_name);

    // One-off --port HOST:CONTAINER overrides (laptop only — on the VM
    // adapter host networking makes -p meaningless). They replace the
    // yaml ports for this run only; the file is never edited.
    let mut cfg = cfg.clone();
    if !args.port.is_empty() {
        cfg.ports = args
            .port
            .iter()
            .map(|p| {
                let (host, container) = p.split_once(':').unwrap_or(("0", "0"));
                config::PortMapping {
                    container: container.parse().unwrap_or(0),
                    host: Some(host.parse().unwrap_or(0)),
                    protocol: "tcp".to_string(),
                    publish: true,
                }
            })
            .collect();
    }

    // Services first (attached service containers). Ensure the internal
    // network only for internal-only; every network mode starts its services.
    if !cfg.services.is_empty() {
        if cfg.sandbox.network == config::NetworkMode::InternalOnly {
            let net = format!("polymath-{}-internal", project_name);
            if ctx.dry_run {
                eprintln!("prun: dry-run: would ensure network {}", net);
            } else {
                engine.ensure_internal_network(&net)?;
            }
        }
        for service in &cfg.services {
            let sargs = engine::service_argv(&engine, &project_name, service, cfg.sandbox.network);
            if ctx.dry_run {
                eprintln!("prun: dry-run: would start service: nerdctl {}", engine::mask_proxy_values(&sargs).join(" "));
            } else {
                let (code, _) = engine.run_capture(&sargs)?;
                if code != 0 {
                    return Err(ExitError::operational(format!(
                        "service {} failed to start (exit {})",
                        service.name, code
                    )));
                }
            }
        }
    }

    let mut steps: Vec<String> = vec![];
    if let Some(install) = &cfg.install {
        steps.push(install.command.clone());
    }
    if !args.no_build {
        if let Some(build) = &cfg.build {
            steps.push(build.command.clone());
        }
    }
    steps.push(cfg.run.command.clone());
    let chain = steps.join(" && ");

    let argv = engine::run_argv(
        &engine,
        &cfg,
        &ctx.project_dir,
        &resolved,
        &container,
        &engine::Mounts {
            src_dir: ctx.project_dir.clone(),
            work_volume: out_vol.clone(),
            deps_volume: deps_vol.clone(),
            deps_path: resolved.language.deps_mount_path().to_string(),
            deps_readonly: false,
            out_ro_volume: None,
            extra_ro_mounts: vec![],
        },
        &chain,
        args.detach,
        false,
        args.env_file.as_deref(),
    );
    if ctx.dry_run {
        emit(&format!("nerdctl {}", engine::mask_proxy_values(&argv).join(" ")));
        return Ok(());
    }
    if engine.container_running(&container) {
        return Err(ExitError::operational(format!(
            "container {} is already running — `prun status` to check it, \
             stop it first, then run again",
            container
        )));
    }
    engine.remove_container(&container); // clear a stopped leftover
    volumes::record_use(&[deps_vol, out_vol]);
    let code = engine.run_streaming(&argv)?;
    volumes::record_run(&project_name, "run", code);
    if code == 0 {
        Ok(())
    } else {
        Err(ExitError::operational(format!(
            "run failed — container exited {}",
            code
        )))
    }
}

// ---------------------------------------------------------------------------
// prun build
// ---------------------------------------------------------------------------

fn cmd_build(ctx: &Ctx, args: &cli::BuildArgs) -> Result<(), ExitError> {
    let cfg = load_project_config(ctx)?;
    let engine = engine::Engine::discover();

    if args.app {
        return cmd_build_app(ctx, &cfg, &engine);
    }

    let resolved = resolve::resolve(&ctx.project_dir, &cfg)?;

    if args.runtime_only {
        return cmd_build_runtime(ctx, &resolved, &engine);
    }

    ctx.log(&format!(
        "build {} → {}",
        cfg.project_name(&ctx.project_dir),
        resolved.tag_exact
    ));
    if !ctx.dry_run {
        engine.require_available()?;
        if !engine.image_present(&resolved.tag_exact)? {
            return Err(ExitError::operational(format!(
                "runtime image {} is not present locally — run `prun build --runtime-only` first",
                resolved.tag_exact
            )));
        }
    }
    let project_name = cfg.project_name(&ctx.project_dir);
    let suffix = volumes::volume_suffix(&ctx.project_dir, resolved.language);
    let deps_vol = volumes::deps_volume(&project_name, &suffix);
    let out_vol = volumes::out_volume(&project_name, &suffix);
    let mut steps: Vec<String> = vec![];
    if let Some(install) = &cfg.install {
        steps.push(install.command.clone());
    }
    match &cfg.build {
        Some(build) => steps.push(build.command.clone()),
        None => {
            return Err(ExitError::config(
                "no build block in polymath.yaml — nothing to build".to_string(),
            ))
        }
    }
    let chain = steps.join(" && ");
    let container = format!("{}-build", project_name);
    let argv = engine::run_argv(
        &engine,
        &cfg,
        &ctx.project_dir,
        &resolved,
        &container,
        &engine::Mounts {
            src_dir: ctx.project_dir.clone(),
            work_volume: out_vol.clone(),
            deps_volume: deps_vol.clone(),
            deps_path: resolved.language.deps_mount_path().to_string(),
            deps_readonly: false,
            out_ro_volume: None,
            extra_ro_mounts: vec![],
        },
        &chain,
        false,
        false,
        None,
    );
    if ctx.dry_run {
        emit(&format!("nerdctl {}", engine::mask_proxy_values(&argv).join(" ")));
        return Ok(());
    }
    engine.remove_container(&container); // clear a stopped leftover
    volumes::record_use(&[deps_vol, out_vol]);
    let code = engine.run_streaming(&argv)?;
    volumes::record_run(&project_name, "build", code);
    if code == 0 {
        Ok(())
    } else {
        Err(ExitError::operational(format!(
            "build failed — container exited {}",
            code
        )))
    }
}

/// Build the app image from the project's own Dockerfile
/// (apps/<name>/Dockerfile), tagged from runtime.image in
/// polymath.yaml. The egress proxy reaches the build only as
/// BuildKit build args taken from the host env by reference —
/// never written to a file, never baked into the image (the app
/// Dockerfile sets no proxy ENV). --dry-run prints the argv with
/// proxy values masked.
fn cmd_build_app(
    ctx: &Ctx,
    cfg: &config::PolymathConfig,
    engine: &engine::Engine,
) -> Result<(), ExitError> {
    let tag = cfg.runtime.image.clone().ok_or_else(|| {
        ExitError::config(
            "runtime.image must be set in polymath.yaml to build an app image".to_string(),
        )
    })?;
    let dockerfile = ctx.project_dir.join("Dockerfile");
    if !dockerfile.exists() {
        return Err(ExitError::config(format!(
            "no Dockerfile at {} — an app image builds from the project's own Dockerfile",
            dockerfile.display()
        )));
    }
    let args = engine::app_build_argv(engine, &tag, &dockerfile, &ctx.project_dir);
    if ctx.dry_run {
        emit(&format!(
            "nerdctl {}",
            engine::mask_proxy_values(&args).join(" ")
        ));
        return Ok(());
    }
    engine.require_available()?;
    let code = engine.run_streaming(&args)?;
    if code == 0 {
        Ok(())
    } else {
        Err(ExitError::operational(format!(
            "app image build failed (exit {})",
            code
        )))
    }
}

/// Build just the runtime image from images/<lang>/Dockerfile, with
/// build args from images/versions.yaml. No project code is involved.
fn cmd_build_runtime(
    ctx: &Ctx,
    resolved: &resolve::ResolvedRuntime,
    engine: &engine::Engine,
) -> Result<(), ExitError> {
    let Some(home) = engine::find_home() else {
        return Err(ExitError::operational(
            "cannot find the project home (images/versions.yaml) — \
             set POLYMATH_HOME"
                .to_string(),
        ));
    };
    let lang = resolved.language.as_str();
    let dockerfile = home.join("images").join(lang).join("Dockerfile");
    if !dockerfile.exists() {
        return Err(ExitError::operational(format!(
            "runtime Dockerfile not present at {} — the runtime-builder \
             has not written it yet",
            dockerfile.display()
        )));
    }
    let versions_path = resolve::find_versions_file().ok_or_else(|| {
        ExitError::operational("images/versions.yaml not found".to_string())
    })?;
    let pin = resolve::lookup_toolchain(&versions_path, resolved.language)?.ok_or_else(|| {
        ExitError::config(format!(
            "versions.yaml has no pin (version + sha256) for language {}",
            lang
        ))
    })?;
    let args = engine.argv(&[
        "build",
        "--build-arg",
        &format!("{}_VERSION={}", lang.to_uppercase(), pin.version),
        "--build-arg",
        &format!("{}_SHA256={}", lang.to_uppercase(), pin.sha256),
        "-t",
        &resolved.tag_exact,
        "-f",
        &dockerfile.display().to_string(),
        &home.join("images").join(lang).display().to_string(),
    ]);
    // nerdctl build takes the context path last; base args come first.
    if ctx.dry_run {
        emit(&format!("nerdctl {}", engine::mask_proxy_values(&args).join(" ")));
        return Ok(());
    }
    engine.require_available()?;
    let code = engine.run_streaming(&args)?;
    if code == 0 {
        Ok(())
    } else {
        Err(ExitError::operational(format!(
            "runtime image build failed (exit {})",
            code
        )))
    }
}

// ---------------------------------------------------------------------------
// prun test
// ---------------------------------------------------------------------------

fn cmd_test(ctx: &Ctx, args: &cli::TestArgs) -> Result<(), ExitError> {
    let cfg = load_project_config(ctx)?;
    let resolved = resolve::resolve(&ctx.project_dir, &cfg)?;
    let engine = engine::Engine::discover();
    let started = std::time::Instant::now();

    let test_path = match &args.file {
        Some(p) => {
            if !p.exists() {
                return Err(ExitError::config(format!(
                    "test file {} does not exist",
                    p.display()
                )));
            }
            p.clone()
        }
        None => config::default_test_config_path(&ctx.project_dir),
    };
    let (test_cfg, is_smoke) = if args.smoke || !test_path.exists() {
        let health = cfg.health.as_ref().and_then(|h| h.http.as_ref());
        let port = health
            .and_then(|h| h.port)
            .or_else(|| cfg.first_published_port())
            .unwrap_or(3000);
        let path = health.map(|h| h.path.as_str()).unwrap_or("/");
        let build_cmd = cfg.build.as_ref().map(|b| b.command.as_str());
        (TestConfig::smoke(build_cmd, path, port), true)
    } else {
        (load_test_config(&test_path)?, false)
    };
    ctx.log(&format!(
        "test {} (smoke={}) → {}",
        cfg.project_name(&ctx.project_dir),
        is_smoke,
        resolved.tag_exact
    ));

    let has_http_check = test_cfg
        .checks
        .iter()
        .any(|c| matches!(c, config::TestCheck::Http200 { .. }));

    let project_name = cfg.project_name(&ctx.project_dir);
    let suffix = volumes::volume_suffix(&ctx.project_dir, resolved.language);
    let deps_vol = volumes::deps_volume(&project_name, &suffix);
    let out_vol = volumes::out_volume(&project_name, &suffix);

    if ctx.dry_run {
        emit(&format!(
            "test {} in throwaway container (image {}, command {:?}, timeout {}s)",
            project_name,
            resolved.tag_exact,
            engine::mask_credential_urls(&test_cfg.command),
            test_cfg.timeout_s
        ));
        return Ok(());
    }
    engine.require_available()?;
    if !engine.image_present(&resolved.tag_exact)? {
        return Err(ExitError::operational(format!(
            "runtime image {} is not present locally — test mode links it, \
             it does not rebuild it; run `prun build --runtime-only` first",
            resolved.tag_exact
        )));
    }

    if test_cfg.ephemeral_db {
        return Err(ExitError::operational(
            "polymath.test.yaml sets ephemeral_db: true, but the ephemeral \
             test database is not implemented yet — the test would run \
             against no database at all. Unset it, or wait for the \
             database step (open item, see prun/README.md)"
                .to_string(),
        ));
    }

    // Phase A: run the test (or smoke build) command in a throwaway
    // container. The work volume is ephemeral (created for this run,
    // destroyed after); the real out volume is linked read-only at
    // /app-out and copied in (tar, excluding the deps mountpoint); the
    // dep volume is linked READ-WRITE — build tools write into the deps
    // tree (vite writes node_modules/.vite-temp; a read-only mount
    // fails the build with EROFS, verified 2026-12-24), and the live
    // run reinstalls deps from the lockfile anyway, so test writes never
    // leak into a deployment. No published ports, no live environment
    // touched.
    let test_container = format!("{}-test", project_name);
    let test_volume = format!(
        "polymath-{}-test-{}",
        project_name,
        std::process::id()
    );
    let mut test_cfg_clone = cfg.clone();
    // Tests never publish ports and never get host/full egress: clear
    // ports and cap the network at internal-only for the throwaway test
    // container so tests never collide with a live running container.
    test_cfg_clone.ports.clear();
    if matches!(
        test_cfg_clone.sandbox.network,
        config::NetworkMode::Full | config::NetworkMode::Host
    ) {
        test_cfg_clone.sandbox.network = config::NetworkMode::InternalOnly;
    }
    let mut extra_ro_mounts: Vec<(String, String)> = vec![];
    for fixture in &test_cfg.fixtures {
        let host = ctx.project_dir.join(fixture);
        let name = Path::new(fixture)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| fixture.clone());
        extra_ro_mounts.push((
            host.display().to_string(),
            format!("/fixtures/{}", name),
        ));
    }
    let argv = engine::run_argv(
        &engine,
        &test_cfg_clone,
        &ctx.project_dir,
        &resolved,
        &test_container,
        &engine::Mounts {
            src_dir: ctx.project_dir.clone(),
            work_volume: test_volume.clone(),
            deps_volume: deps_vol.clone(),
            deps_path: resolved.language.deps_mount_path().to_string(),
            deps_readonly: false,
            out_ro_volume: Some(out_vol.clone()),
            extra_ro_mounts,
        },
        &test_cfg.command,
        false,
        true,
        None,
    );
    engine.remove_container(&test_container); // clear a stale leftover
    let (code, stdout, stderr) = engine.run_with_timeout(&argv, test_cfg.timeout_s)?;
    eprint!("{}", stderr);
    // The throwaway container and its ephemeral volume are destroyed
    // after the run, pass or fail (--rm handles the container; the
    // volume is removed here, best effort).
    engine.remove_container(&test_container);
    let _ = engine.run_capture(
        &engine.argv(&["volume", "rm", &test_volume]),
    );
    volumes::record_run(&project_name, "test", code.unwrap_or(-1));

    let mut failures: Vec<String> = vec![];
    if code.is_none() {
        failures.push(format!(
            "test command timed out after {}s",
            test_cfg.timeout_s
        ));
    }
    for check in &test_cfg.checks {
        match check {
            config::TestCheck::ExitCode { exit_code } => {
                match code {
                    Some(c) if c == *exit_code => {}
                    Some(c) => failures.push(format!(
                        "exit_code check failed: expected {}, got {}",
                        exit_code, c
                    )),
                    None => {}
                }
            }
            config::TestCheck::StdoutContains { stdout_contains } => {
                if !stdout.contains(stdout_contains.as_str()) {
                    failures.push(format!(
                        "stdout_contains check failed: output has no {:?}",
                        stdout_contains
                    ));
                }
            }
            config::TestCheck::Http200 { .. } => {
                // Evaluated in phase B below.
            }
        }
    }

    // Phase B: http_200 — start the run command detached in a
    // throwaway container, probe, destroy.
    if has_http_check {
        if let Some(http) = test_cfg
            .checks
            .iter()
            .find_map(|c| match c {
                config::TestCheck::Http200 { http_200 } => Some(http_200),
                _ => None,
            })
        {
            let serve_container = format!("{}-test-serve", project_name);
            let serve_argv = engine::run_argv(
                &engine,
                &test_cfg_clone,
                &ctx.project_dir,
                &resolved,
                &serve_container,
                &engine::Mounts {
                    src_dir: ctx.project_dir.clone(),
                    work_volume: out_vol.clone(),
                    deps_volume: deps_vol.clone(),
                    deps_path: resolved.language.deps_mount_path().to_string(),
                    deps_readonly: false,
                    out_ro_volume: None,
                    extra_ro_mounts: vec![],
                },
                &cfg.run.command,
                true,
                false,
                None,
            );
            engine.remove_container(&serve_container); // clear a stale leftover
            let (serve_code, _) = engine.run_capture(&serve_argv)?;
            if serve_code != 0 {
                failures.push(format!(
                    "http_200 check failed: the app did not start (exit {})",
                    serve_code
                ));
            } else {
                let deadline = std::time::Instant::now()
                    + std::time::Duration::from_secs(test_cfg.timeout_s.min(120));
                let mut ok = false;
                while std::time::Instant::now() < deadline {
                    match status::http_get_200("127.0.0.1", http.port, &http.path, 5) {
                        Ok(true) => {
                            ok = true;
                            break;
                        }
                        _ => std::thread::sleep(std::time::Duration::from_secs(2)),
                    }
                }
                engine.remove_container(&serve_container);
                if !ok {
                    failures.push(format!(
                        "http_200 check failed: no HTTP 200 on :{}{} within {}s",
                        http.port, http.path, test_cfg.timeout_s.min(120)
                    ));
                }
            }
        }
    }

    let duration = started.elapsed();
    if failures.is_empty() {
        emit(&format!(
            "test passed: {} ({} checks, {:.1}s)",
            project_name,
            test_cfg.checks.len(),
            duration.as_secs_f64()
        ));
        Ok(())
    } else {
        emit(&format!(
            "test failed: {} ({} checks, {:.1}s)",
            project_name,
            test_cfg.checks.len(),
            duration.as_secs_f64()
        ));
        for f in &failures {
            eprintln!("prun: check failed — {}", f);
        }
        Err(ExitError::test(format!(
            "test failed: {}",
            failures.join("; ")
        )))
    }
}

// ---------------------------------------------------------------------------
// Maintenance commands (clean, prune, status, config) live in crate::maint;
// display + desktop commands live in crate::xpra (ADR-005).
