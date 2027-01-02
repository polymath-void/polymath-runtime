//! Integration tests — every test runs the real `prun` binary
//! (assert_cmd). No test depends on the engine being up: tests that
//! touch engine state either set a temp HOME or assert only on
//! engine-independent output.

use assert_cmd::Command;
use predicates::prelude::*;
use std::io::Write;
use tempfile::TempDir;

fn prun() -> Command {
    Command::cargo_bin("prun").unwrap()
}

fn fixture_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
}

/// Copy the hub fixture (polymath.yaml + package.json) into a temp dir.
fn hub_project() -> TempDir {
    let dir = TempDir::new().unwrap();
    let src = fixture_dir().join("hub");
    for name in ["polymath.yaml", "package.json"] {
        std::fs::copy(src.join(name), dir.path().join(name)).unwrap();
    }
    dir
}

fn versions_file() -> std::path::PathBuf {
    fixture_dir().join("versions.yaml")
}

#[test]
fn help_exits_zero() {
    prun().arg("--help").assert().success();
}

#[test]
fn version_exits_zero() {
    prun()
        .arg("--version")
        .assert()
        .success()
        .stdout(predicate::str::contains("prun 0.1.1"));
}

#[test]
fn unknown_subcommand_is_usage_error() {
    prun()
        .arg("frobnicate")
        .assert()
        .failure()
        .code(2);
}

#[test]
fn run_without_polymath_yaml_is_exit_3() {
    let dir = TempDir::new().unwrap();
    prun()
        .arg("--project")
        .arg(dir.path())
        .arg("run")
        .assert()
        .failure()
        .code(3)
        .stderr(predicate::str::contains("no polymath.yaml"));
}

#[test]
fn config_set_get_list_roundtrip() {
    let dir = hub_project();
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "set", "sandbox.memory_mb", "1024"])
        .assert()
        .success()
        .stdout(predicate::str::contains("set sandbox.memory_mb = 1024"));
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "get", "sandbox.memory_mb"])
        .assert()
        .success()
        .stdout(predicate::str::contains("1024"));
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "list"])
        .assert()
        .success()
        .stdout(predicate::str::contains("memory_mb: 1024"));
    // The file on disk really changed.
    let text = std::fs::read_to_string(dir.path().join("polymath.yaml")).unwrap();
    assert!(text.contains("memory_mb: 1024"));
}

#[test]
fn config_set_invalid_network_is_exit_3_and_writes_nothing() {
    let dir = hub_project();
    let before = std::fs::read_to_string(dir.path().join("polymath.yaml")).unwrap();
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "set", "sandbox.network", "wide-open"])
        .assert()
        .failure()
        .code(3)
        .stderr(predicate::str::contains("must be none, internal-only, full or host"));
    let after = std::fs::read_to_string(dir.path().join("polymath.yaml")).unwrap();
    assert_eq!(before, after, "an invalid set must write nothing");
}

#[test]
fn config_set_unknown_key_is_exit_3() {
    let dir = hub_project();
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "set", "sandbox.bogus", "1"])
        .assert()
        .failure()
        .code(3);
}

#[test]
fn config_set_zero_memory_is_exit_3() {
    let dir = hub_project();
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["config", "set", "sandbox.memory_mb", "0"])
        .assert()
        .failure()
        .code(3);
}

#[test]
fn status_json_resolves_the_pinned_image() {
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    let out = prun()
        .env("HOME", home.path())
        .env("POLYMATH_VERSIONS_FILE", versions_file())
        .arg("--project")
        .arg(dir.path())
        .args(["status", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success(), "status must exit 0");
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["project"], "podconnect-hub");
    assert_eq!(v["runtime"]["language"], "node");
    assert_eq!(v["runtime"]["requirement"], ">=22.5.0");
    assert_eq!(v["runtime"]["image_tag"], "polymath/runtime:node-22.24.0");
    assert!(v["runtime"]["image_present"].is_boolean());
    assert!(v["engine"]["available"].is_boolean());
}

#[test]
fn status_human_output_names_project_and_image() {
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .env("POLYMATH_VERSIONS_FILE", versions_file())
        .arg("--project")
        .arg(dir.path())
        .arg("status")
        .assert()
        .success()
        .stdout(predicate::str::contains("project: podconnect-hub"))
        .stdout(predicate::str::contains("polymath/runtime:node-22.24.0"));
}

#[test]
fn test_with_missing_file_is_exit_3() {
    let dir = hub_project();
    prun()
        .arg("--project")
        .arg(dir.path())
        .args(["test", "--file", "does-not-exist.yaml"])
        .assert()
        .failure()
        .code(3);
}

#[test]
fn prune_dry_run_exits_zero_with_no_records() {
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .arg("--project")
        .arg(dir.path())
        .args(["prune", "--dry-run"])
        .assert()
        .success()
        .stdout(predicate::str::contains("prune: nothing to drop"));
}

#[test]
fn run_dry_run_prints_the_nerdctl_command() {
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .env("POLYMATH_VERSIONS_FILE", versions_file())
        .arg("--project")
        .arg(dir.path())
        .args(["run", "--dry-run"])
        .assert()
        .success()
        .stdout(predicate::str::contains("nerdctl"))
        .stdout(predicate::str::contains("polymath/runtime:node-22.24.0"))
        .stdout(predicate::str::contains("readonly"));
}

#[test]
fn run_dry_run_masks_proxy_credentials() {
    // Regression test for the dry-run credential leak: with a proxy
    // credential in the host environment, `prun run --dry-run` must
    // print `http_proxy=***` / `https_proxy=***` and never the secret.
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .env("POLYMATH_VERSIONS_FILE", versions_file())
        .env("http_proxy", "http://testuser:testsecret-fake@proxy:3128")
        .env("https_proxy", "http://testuser:testsecret-fake@proxy:3128")
        .arg("--project")
        .arg(dir.path())
        .args(["run", "--dry-run"])
        .assert()
        .success()
        .stdout(predicate::str::contains("http_proxy=***"))
        .stdout(predicate::str::contains("https_proxy=***"))
        .stdout(predicate::str::contains("testsecret-fake").not());
}

#[test]
fn test_dry_run_prints_the_throwaway_plan() {
    let dir = hub_project();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .env("POLYMATH_VERSIONS_FILE", versions_file())
        .arg("--project")
        .arg(dir.path())
        .args(["test", "--dry-run"])
        .assert()
        .success()
        .stdout(predicate::str::contains("throwaway"))
        .stdout(predicate::str::contains("polymath/runtime:node-22.24.0"));
}

/// LIVE test: `prun test` in a real throwaway container (base image).
/// Proves the mount scheme end to end: source at /src:ro, work volume
/// at /app, dep volume linked, ephemeral volume destroyed after.
/// Needs the bundled engine up; slow (container start ~1 min here),
/// so the timeout is generous.
#[test]
fn test_mode_runs_live_in_base_image() {
    let dir = TempDir::new().unwrap();
    std::fs::write(
        dir.path().join("polymath.yaml"),
        "version: 1\nproject: prun-live-fixture\nruntime:\n  language: node\n  image: polymath/runtime:base-bookworm\nrun:\n  command: \"true\"\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("polymath.test.yaml"),
        "version: 1\ncommand: \"echo test-ok-from-container\"\ntimeout_s: 300\nchecks:\n  - exit_code: 0\n  - stdout_contains: \"test-ok-from-container\"\n",
    )
    .unwrap();
    let home = TempDir::new().unwrap();
    prun()
        .env("HOME", home.path())
        .arg("--project")
        .arg(dir.path())
        .arg("test")
        .timeout(std::time::Duration::from_secs(300))
        .assert()
        .success()
        .stdout(predicate::str::contains("test passed"));
    // The fixture's real volumes are cleaned up live, too.
    prun()
        .env("HOME", home.path())
        .arg("--project")
        .arg(dir.path())
        .args(["clean", "--force"])
        .timeout(std::time::Duration::from_secs(120))
        .assert()
        .success();
}

#[test]
fn display_help_lists_start_stop_status() {
    prun()
        .args(["display", "--help"])
        .assert()
        .success()
        .stdout(predicate::str::contains("start"))
        .stdout(predicate::str::contains("stop"))
        .stdout(predicate::str::contains("status"));
}

#[test]
fn desktop_help_exits_zero() {
    prun().args(["desktop", "--help"]).assert().success();
}

#[test]
fn display_status_without_engine_reports_down() {
    // No engine needed: a missing/dead engine is "down", not an error.
    prun()
        .args(["display", "status"])
        .timeout(std::time::Duration::from_secs(60))
        .assert()
        .success()
        .stdout(predicate::str::contains("xpra: down"));
}

#[test]
fn display_start_dry_run_prints_xpra_argv() {
    // Dry-run from the repo tree (find_home resolves the repo):
    // prints the xpra image build (image absent on the test host)
    // and the polymath-xpra run argv, does nothing, exit 0.
    prun()
        .args(["--dry-run", "display", "start"])
        .timeout(std::time::Duration::from_secs(60))
        .assert()
        .success()
        .stdout(predicate::str::contains("polymath/runtime:xpra-1"))
        .stdout(predicate::str::contains("polymath-xpra"))
        .stdout(predicate::str::contains("polymath-xpra-sockets:/tmp/.X11-unix"));
}

#[test]
fn desktop_dry_run_prints_the_chain() {
    prun()
        .args(["--dry-run", "desktop"])
        .timeout(std::time::Duration::from_secs(60))
        .assert()
        .success()
        .stdout(predicate::str::contains("start-engine.sh"))
        .stdout(predicate::str::contains("start-buildkit.sh"))
        .stdout(predicate::str::contains("prun display start"))
        .stdout(predicate::str::contains("start-dashboard-laptop.sh"))
        .stdout(predicate::str::contains("chromium --app=http://127.0.0.1:8888/#desktop"));
}
