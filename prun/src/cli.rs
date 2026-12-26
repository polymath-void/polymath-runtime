//! clap v4 derive CLI surface for `prun`.
//!
//! Follows the scaffold design (docs/scaffold-design.md §4): global flags,
//! seven subcommands, `config` with get/set/list. Exit code 2 (usage error)
//! is clap's own; the other codes (0/1/3/4/5) live in main.rs.

use clap::{Args, Parser, Subcommand};
use std::path::PathBuf;

/// Validate a --port HOST:CONTAINER override at parse time (bad flags
/// are clap's exit 2, not a runtime error).
fn parse_port_override(s: &str) -> Result<String, String> {
    let (host, container) = s
        .split_once(':')
        .ok_or_else(|| format!("--port must be HOST:CONTAINER, got {:?}", s))?;
    let bad = |part: &str| {
        part.is_empty()
            || !part.chars().all(|c| c.is_ascii_digit())
            || part.parse::<u16>().is_err()
    };
    if bad(host) || bad(container) {
        return Err(format!("--port must be HOST:CONTAINER, got {:?}", s));
    }
    Ok(s.to_string())
}

/// Polymath Runtime runner — one command to run any project in its own sandbox.
#[derive(Parser, Debug)]
#[command(name = "prun", version, about, long_about = None)]
pub struct Cli {
    /// Project folder (default: current directory).
    #[arg(long, global = true, value_name = "PATH")]
    pub project: Option<PathBuf>,

    /// Explicit polymath.yaml path (default: <project>/polymath.yaml).
    #[arg(long, global = true, value_name = "PATH")]
    pub config: Option<PathBuf>,

    /// Machine-readable output on stdout (for the dashboard).
    #[arg(long, global = true)]
    pub json: bool,

    /// Debug logging on stderr.
    #[arg(long, global = true)]
    pub verbose: bool,

    /// Print what would be done, do nothing, exit 0.
    #[arg(long, global = true)]
    pub dry_run: bool,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Resolve image, install deps into a lockfile-hash volume, build, run.
    Run(RunArgs),
    /// Build only; outputs go to the volume, never to the project.
    Build(BuildArgs),
    /// Test mode: throwaway container, runtime image + dep volume linked
    /// read-only, live environment untouched.
    Test(TestArgs),
    /// Drop this project's volumes (deps + outputs). Source untouched.
    Clean(CleanArgs),
    /// Drop volumes unused for N days (default 30). Rebuild guarantee:
    /// source, lockfiles, yamls and Dockerfiles are never pruned.
    Prune(PruneArgs),
    /// Per project: runtime version, image present/missing, volume size,
    /// last run, live = curl-verified health only.
    Status(StatusArgs),
    /// Sandbox overrides (decision #18): the CLI path that writes the
    /// same polymath.yaml the dashboard writes.
    Config(ConfigArgs),
    /// Open the runtime desktop (linux-package-design §5b, decision
    /// #54): start engine + buildkit, start the shared Xpra screen,
    /// start the dashboard, open the desktop view in a Chromium app
    /// window (Firefox window fallback, URL fallback).
    Desktop,
    /// Operate the shared Xpra display server container
    /// (polymath-xpra) only; does not touch apps.
    Display(DisplayArgs),
}

#[derive(Args, Debug)]
pub struct RunArgs {
    /// Run detached (in the background) instead of attached.
    #[arg(long)]
    pub detach: bool,

    /// Skip the build step.
    #[arg(long)]
    pub no_build: bool,

    /// Extra env file (on top of the one in polymath.yaml).
    #[arg(long, value_name = "PATH")]
    pub env_file: Option<PathBuf>,

    /// One-off port override HOST:CONTAINER. Does NOT edit the yaml.
    #[arg(long, value_name = "HOST:CONTAINER", value_parser = parse_port_override)]
    pub port: Vec<String>,
}

#[derive(Args, Debug)]
pub struct BuildArgs {
    /// Build just the runtime image (from images/<lang>/Dockerfile),
    /// not the project.
    #[arg(long)]
    pub runtime_only: bool,

    /// Build the app image from the project's own Dockerfile
    /// (apps/<name>/Dockerfile), tagged from runtime.image in
    /// polymath.yaml. The egress proxy reaches the build as
    /// BuildKit build args taken from the host env (by reference).
    #[arg(long)]
    pub app: bool,
}

#[derive(Args, Debug)]
pub struct TestArgs {
    /// Test file (default: <project>/polymath.test.yaml).
    #[arg(long, value_name = "PATH")]
    pub file: Option<PathBuf>,

    /// Force the smoke default (build + start + health check) even when
    /// a test file exists.
    #[arg(long)]
    pub smoke: bool,
}

#[derive(Args, Debug)]
pub struct CleanArgs {
    /// Skip the confirm prompt.
    #[arg(long)]
    pub force: bool,
}

#[derive(Args, Debug)]
pub struct PruneArgs {
    /// Drop volumes unused for at least N days (default 30).
    #[arg(long, default_value_t = 30)]
    pub days: u64,

    /// Skip the confirm prompt.
    #[arg(long)]
    pub force: bool,
}

#[derive(Args, Debug)]
pub struct StatusArgs {
    /// Status of every project (scans $POLYMATH_PROJECTS_DIR or ~/Projects).
    #[arg(long)]
    pub all: bool,
}

#[derive(Args, Debug)]
pub struct DisplayArgs {
    #[command(subcommand)]
    pub action: DisplayAction,
}

#[derive(Subcommand, Debug)]
pub enum DisplayAction {
    /// Ensure image polymath/runtime:xpra-1 exists (build it first
    /// if missing), ensure container polymath-xpra is Up, poll
    /// http://127.0.0.1:10000/ for 200. Fails loudly on a dead screen.
    Start,
    /// Stop and remove the polymath-xpra container.
    Stop,
    /// Print whether the Xpra screen is up (container + :10000).
    Status,
}

#[derive(Args, Debug)]
pub struct ConfigArgs {
    #[command(subcommand)]
    pub action: ConfigAction,
}

#[derive(Subcommand, Debug)]
pub enum ConfigAction {
    /// Print one sandbox/config value, e.g. sandbox.memory_mb.
    Get {
        /// Dotted key, e.g. sandbox.memory_mb
        key: String,
    },
    /// Set one value, validated before writing.
    /// Example: prun config set sandbox.memory_mb 1024
    Set {
        /// Dotted key, e.g. sandbox.memory_mb
        key: String,
        /// New value
        value: String,
    },
    /// Print the whole sandbox block.
    List,
}
