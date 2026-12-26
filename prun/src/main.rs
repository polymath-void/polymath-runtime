//! `prun` — Polymath Runtime runner.
//!
//! Exit codes (scaffold §4c): 0 ok, 1 operational failure, 2 usage
//! error (clap's own), 3 config/validation error, 4 engine unavailable,
//! 5 test failure. Results go to stdout, diagnostics to stderr.
//! Never panic on a broken pipe — `emit` exits 0 cleanly instead.

mod cli;
mod config;
mod engine;
mod resolve;
mod status;
mod volumes;

use clap::Parser;
use cli::{Cli, Commands, ConfigAction};
use config::{config_get, config_set, load_config, load_test_config, write_config, TestConfig};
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
    project_dir: PathBuf,
    config_path: PathBuf,
    json: bool,
    verbose: bool,
    dry_run: bool,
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
        Commands::Clean(args) => cmd_clean(ctx, args),
        Commands::Prune(args) => cmd_prune(ctx, args),
        Commands::Status(args) => cmd_status(ctx, args),
        Commands::Config(args) => cmd_config(ctx, args),
        Commands::Desktop => cmd_desktop(ctx),
        Commands::Display(args) => cmd_display(ctx, args),
    }
}

fn load_project_config(ctx: &Ctx) -> Result<config::PolymathConfig, ExitError> {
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
fn confirm(prompt: &str) -> bool {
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

    // Services first (attached service containers on the internal net).
    if !cfg.services.is_empty() && cfg.sandbox.network == config::NetworkMode::InternalOnly {
        let net = format!("polymath-{}-internal", project_name);
        if ctx.dry_run {
            eprintln!("prun: dry-run: would ensure network {}", net);
        } else {
            engine.ensure_internal_network(&net)?;
        }
        for service in &cfg.services {
            let sargs = engine::service_argv(&engine, &project_name, service);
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
    // Tests never publish ports and never get full egress: cap the
    // network at internal-only for the test container.
    if test_cfg_clone.sandbox.network == config::NetworkMode::Full {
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
// prun clean / prune
// ---------------------------------------------------------------------------

fn cmd_clean(ctx: &Ctx, args: &cli::CleanArgs) -> Result<(), ExitError> {
    let cfg = load_project_config(ctx)?;
    let engine = engine::Engine::discover();
    let vols = volumes::project_volumes(&cfg, &ctx.project_dir);
    if ctx.dry_run {
        for v in &vols {
            emit(&format!("would drop volume {}", v));
        }
        return Ok(());
    }
    engine.require_available()?;
    let existing = engine.volume_list()?;
    let present: Vec<String> = vols
        .into_iter()
        .filter(|v| existing.iter().any(|e| e == v))
        .collect();
    if present.is_empty() {
        emit("clean: no volumes to drop");
        return Ok(());
    }
    if !args.force && !confirm(&format!("drop volumes {}?", present.join(", "))) {
        emit("clean: aborted");
        return Ok(());
    }
    let dropped = volumes::remove_volumes(&engine, &present)?;
    for v in &dropped {
        emit(&format!("dropped volume {}", v));
    }
    Ok(())
}

fn cmd_prune(ctx: &Ctx, args: &cli::PruneArgs) -> Result<(), ExitError> {
    let engine = engine::Engine::discover();
    if ctx.dry_run {
        let candidates = volumes::prune_candidates(&engine, args.days)
            .unwrap_or_default();
        for v in &candidates {
            emit(&format!("would prune volume {}", v));
        }
        if candidates.is_empty() {
            emit("prune: nothing to drop");
        }
        return Ok(());
    }
    engine.require_available()?;
    let candidates = volumes::prune_candidates(&engine, args.days)?;
    if candidates.is_empty() {
        emit("prune: nothing to drop");
        return Ok(());
    }
    if !args.force
        && !confirm(&format!(
            "prune {} volume(s) unused for {}+ days: {}?",
            candidates.len(),
            args.days,
            candidates.join(", ")
        ))
    {
        emit("prune: aborted");
        return Ok(());
    }
    // Rebuild guarantee: only volumes are pruned. Source, lockfiles,
    // yamls and Dockerfiles are never touched by this command.
    let dropped = volumes::remove_volumes(&engine, &candidates)?;
    for v in &dropped {
        emit(&format!("pruned volume {}", v));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// prun status
// ---------------------------------------------------------------------------

fn cmd_status(ctx: &Ctx, args: &cli::StatusArgs) -> Result<(), ExitError> {
    if args.all {
        return cmd_status_all(ctx);
    }
    let cfg = load_project_config(ctx)?;
    let resolved = resolve::resolve(&ctx.project_dir, &cfg)?;
    let engine = engine::Engine::discover();
    let st = status::collect(&ctx.project_dir, &cfg, &resolved, &engine);
    status::print(&st, ctx.json);
    Ok(())
}

fn cmd_status_all(ctx: &Ctx) -> Result<(), ExitError> {
    let projects_dir = match std::env::var("POLYMATH_PROJECTS_DIR") {
        Ok(d) => PathBuf::from(d),
        Err(_) => std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Projects"))
            .unwrap_or_else(|| PathBuf::from("Projects")),
    };
    let mut statuses = vec![];
    let entries = std::fs::read_dir(&projects_dir).map_err(|e| {
        ExitError::operational(format!(
            "cannot list projects dir {}: {}",
            projects_dir.display(),
            e
        ))
    })?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || !dir.join("polymath.yaml").exists() {
            continue;
        }
        let cfg = match load_config(&dir.join("polymath.yaml")) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("prun: skipping {}: {}", dir.display(), e.message);
                continue;
            }
        };
        let resolved = match resolve::resolve(&dir, &cfg) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("prun: skipping {}: {}", dir.display(), e.message);
                continue;
            }
        };
        let engine = engine::Engine::discover();
        statuses.push(status::collect(&dir, &cfg, &resolved, &engine));
    }
    if ctx.json {
        let text = serde_json::to_string_pretty(&statuses)
            .unwrap_or_else(|_| "[]".to_string());
        emit(&text);
    } else {
        for st in &statuses {
            status::print(st, false);
            emit("");
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// prun config
// ---------------------------------------------------------------------------

fn cmd_config(ctx: &Ctx, action: &cli::ConfigArgs) -> Result<(), ExitError> {
    let mut cfg = load_project_config(ctx)?;
    match &action.action {
        ConfigAction::Get { key } => {
            let value = config_get(&cfg, key)?;
            if ctx.json {
                emit(
                    &serde_json::to_string(&serde_json::json!({ "key": key, "value": value }))
                        .unwrap_or_else(|_| "{}".to_string()),
                );
            } else {
                emit(&value);
            }
            Ok(())
        }
        ConfigAction::Set { key, value } => {
            config_set(&mut cfg, key, value)?;
            if ctx.dry_run {
                // A proxy key's value is a credential; any other value
                // is still scrubbed of embedded credential URLs.
                let shown = if engine::PROXY_ENV_KEYS.contains(&key.as_str()) {
                    "***".to_string()
                } else {
                    engine::mask_credential_urls(value)
                };
                emit(&format!("would set {} = {}", key, shown));
                return Ok(());
            }
            write_config(&ctx.config_path, &cfg)?;
            emit(&format!("set {} = {}", key, value));
            Ok(())
        }
        ConfigAction::List => {
            if ctx.json {
                let text = serde_json::to_string_pretty(&cfg.sandbox)
                    .unwrap_or_else(|_| "{}".to_string());
                emit(&text);
            } else {
                let text = serde_yaml::to_string(&cfg.sandbox).map_err(|e| {
                    ExitError::operational(format!("cannot serialize sandbox: {}", e))
                })?;
                for line in text.lines() {
                    emit(line);
                }
            }
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// prun desktop / prun display (linux-package-design §5b, decision #54)
// ---------------------------------------------------------------------------

/// The packaged install ships the laptop adapter only, so the desktop
/// chain always runs against it — even on a host whose cgroup probe
/// would auto-detect another adapter. The adapter env override is
/// prun's own mechanism (engine.rs `discover`), set here before the
/// engine is discovered.
fn laptop_engine() -> engine::Engine {
    std::env::set_var("POLYMATH_ADAPTER", "laptop");
    engine::Engine::discover()
}

/// Minimal HTTP GET over stdlib TcpStream: connect, send a GET, read
/// the reply, report (status_is_200, body). No HTTP client crate —
/// prun's deps are clap/serde only. `body_must_contain`, when given,
/// must also appear in the body.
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

/// Poll an HTTP endpoint until it answers 200 (and the body matches,
/// when asked) or the deadline passes. Returns true on success.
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

/// Run a shell script, inheriting stdio so the user sees its output.
/// Non-zero exit is an operational error carrying the real output
/// (the script already printed it); a missing script is exit 1 too —
/// a packaged install must contain it.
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

/// The shared Xpra screen, started. Shared by `prun display start`
/// and step 3 of `prun desktop` — one implementation, two entries.
fn display_start(engine: &engine::Engine, ctx: &Ctx) -> Result<(), ExitError> {
    let Some(home) = engine::find_home() else {
        return Err(ExitError::operational(
            "cannot find the project home (images/versions.yaml) — set POLYMATH_HOME"
                .to_string(),
        ));
    };
    // Ensure the image exists; build it first if missing (from the
    // text build inputs shipped in the package — no image tarball).
    if !ctx.dry_run {
        engine.require_available()?;
    }
    let image_present = if ctx.dry_run {
        false
    } else {
        engine.image_present(engine::XPRA_IMAGE)?
    };
    if !image_present {
        let dockerfile = home.join("images").join("xpra").join("Dockerfile");
        if !dockerfile.exists() {
            return Err(ExitError::operational(format!(
                "xpra image {} is not present and no Dockerfile at {} — \
                 the packaged install is incomplete",
                engine::XPRA_IMAGE,
                dockerfile.display()
            )));
        }
        let build_args = engine::app_build_argv(
            engine,
            engine::XPRA_IMAGE,
            &dockerfile,
            &home.join("images").join("xpra"),
        );
        if ctx.dry_run {
            emit(&format!(
                "nerdctl {}",
                engine::mask_proxy_values(&build_args).join(" ")
            ));
        } else {
            eprintln!("prun: building xpra image {} ...", engine::XPRA_IMAGE);
            let code = engine.run_streaming(&build_args)?;
            if code != 0 {
                return Err(ExitError::operational(format!(
                    "xpra image build failed (exit {})",
                    code
                )));
            }
        }
    }
    // Ensure the container is Up.
    if !ctx.dry_run && engine.container_running(engine::XPRA_CONTAINER) {
        eprintln!("prun: xpra screen already up (:100)");
    } else {
        let run_args = engine::xpra_run_argv(engine);
        if ctx.dry_run {
            emit(&format!(
                "nerdctl {}",
                engine::mask_proxy_values(&run_args).join(" ")
            ));
        } else {
            engine.remove_container(engine::XPRA_CONTAINER);
            let code = engine.run_streaming(&run_args)?;
            if code != 0 {
                return Err(ExitError::operational(format!(
                    "could not start {} (exit {}) — see the nerdctl output above",
                    engine::XPRA_CONTAINER, code
                )));
            }
        }
    }
    // Poll the HTML5 client for 200. If Xpra fails, print the real
    // error and exit non-zero — never open a window on a dead screen.
    if ctx.dry_run {
        emit("would poll http://127.0.0.1:10000/ for 200 (<=30 s)");
        return Ok(());
    }
    if wait_for_http("127.0.0.1", engine::XPRA_HTTP_PORT, "/", None, 30) {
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

fn cmd_display(ctx: &Ctx, args: &cli::DisplayArgs) -> Result<(), ExitError> {
    let engine = laptop_engine();
    match &args.action {
        cli::DisplayAction::Start => display_start(&engine, ctx),
        cli::DisplayAction::Stop => {
            if ctx.dry_run {
                emit("nerdctl --namespace moby stop polymath-xpra");
                emit("nerdctl --namespace moby rm polymath-xpra");
                return Ok(());
            }
            engine.require_available()?;
            let (code, out) = engine.run_capture(
                &engine.argv(&["stop", engine::XPRA_CONTAINER]),
            )?;
            if code != 0 {
                eprintln!("prun: stop polymath-xpra: {}", out.trim());
            }
            engine.remove_container(engine::XPRA_CONTAINER);
            emit("xpra: stopped");
            Ok(())
        }
        cli::DisplayAction::Status => {
            let running = if ctx.dry_run {
                false
            } else {
                engine.container_running(engine::XPRA_CONTAINER)
            };
            let (http_ok, _) = if ctx.dry_run {
                (false, String::new())
            } else {
                http_get("127.0.0.1", engine::XPRA_HTTP_PORT, "/", None)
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

/// `prun desktop` — the default way into the runtime (decision #54):
/// engine → buildkit → Xpra screen → dashboard → app window. Each
/// step is verified before the next; a dead screen never opens a
/// window. The chain is the packaged (laptop-adapter) layout.
fn cmd_desktop(ctx: &Ctx) -> Result<(), ExitError> {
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
    // 1. Engine (idempotent start script), then the Server: probe —
    // plain exit 0 is a false positive (verified 2026-12-25).
    run_script(&start_engine, "start-engine.sh")?;
    if !engine.is_available() {
        return Err(ExitError::engine(
            "engine did not answer (nerdctl version has no Server: section) — \
             see the start-engine.sh output above"
                .to_string(),
        ));
    }
    // 2. BuildKit.
    run_script(&start_buildkit, "start-buildkit.sh")?;
    // 3. Xpra screen (fails loudly on a dead screen — never opens a
    // window on it).
    display_start(&engine, ctx)?;
    // 4. Dashboard on :8888, then its health + the Xpra status.
    run_script(&start_dashboard, "start-dashboard-laptop.sh")?;
    if !wait_for_http("127.0.0.1", 8888, "/api/health", None, 30) {
        return Err(ExitError::operational(
            "dashboard did not answer on http://127.0.0.1:8888/api/health within 30 s"
                .to_string(),
        ));
    }
    // The endpoint always answers 200 ({ok, status: 'up'|'down',
    // ...}); poll until the body reports status up — a 'down' screen
    // must fail loudly, never open a window on it. The JSON spacing
    // is not pinned, so accept either form.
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
    // 5. Window: Chromium app window; Firefox normal window as a
    // fallback (with a printed note); else print the URL, exit 2.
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
            // Detach: the window outlives prun.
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
