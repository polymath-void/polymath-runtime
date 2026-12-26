# prun — the Polymath runtime runner

`prun` runs a project in its own container, on the project's own
runtime image, under the project's own sandbox. It is the runner in
PLAN.md §4 (decision #13: Rust, clap v4). It does **not** build
runtime images — `prun build --runtime-only` shells out to nerdctl
build on the Dockerfiles under `images/`; the runtime-builder owns
those. It does not talk to Docker Hub, and it never runs `dockerd`
— our Docker is our own customized Docker (decision #25, AGENT.md §3).

## Build

```sh
cargo build --offline        # debug, target/debug/prun
cargo build --release --offline   # release, target/release/prun
```

Toolchain: `~/.cargo/bin` (cargo 1.99.1) — not on PATH in
non-interactive shells, export it first. crates.io is 403 through
the VM egress proxy, so builds are `--offline` against the local
registry cache (serde_yaml 0.9.34, sha2 0.10.9, assert_cmd 2.2.2,
predicates 3.1.4, tempfile 3.27.0 all cached — verified by the
Cargo.lock + compiled target fingerprints).

## Install (after review — decision #25)

`prun` is **not** activated by copying it anywhere. When the work
is done it goes to review: MASTER verifies it on disk, and only
after approval is it activated/launched and marked complete in
PLAN.md. Until then the binary lives in `target/release/prun` and
nothing else points at it. After approval, install is one copy:

```sh
cp target/release/prun ~/bin/prun   # create ~/bin first if needed
```

`find_home` walks up from the binary (or cwd) for
`images/versions.yaml` or `resources/runtime`, so `~/bin/prun`
finds the project home the same way `target/debug/prun` does.

## Usage

```
prun [--project DIR] [--config FILE] [--json] [--verbose] [--dry-run] <cmd>
prun run [--detach] [--port HOST:CONTAINER] [--env-file FILE]
prun build [--runtime-only|--app]
prun test [--project DIR]
prun clean [--force] [--dry-run]
prun prune [--older-than DAYS] [--force] [--dry-run]
prun status [--project DIR] [--all] [--json]
prun config <get|set|list> [key] [value]
```

- `run` chains install + build + run in **one** container, then
  destroys it (`--rm`). `build` chains install + build.
- `build --app` builds an app image from the project's own
  `Dockerfile` (an installed app, decision #39/#40), tagged from
  `runtime.image` in `polymath.yaml` — e.g. `apps/neofetch/`
  builds `polymath/apps/neofetch:1`. The egress proxy reaches the
  build only as BuildKit `--build-arg` values taken from the host
  env by reference (never in the Dockerfile, never baked into the
  image); `--dry-run` prints them masked (`KEY=***`). `build
  --runtime-only` is the same shape for runtime images (toolchain
  pins from `images/versions.yaml` instead of apt).
- `sandbox.restart` (decision #32) is `no` by default (the
  container is removed when it stops); `unless-stopped`, `always`
  and `on-failure` replace `--rm` with `--restart <policy>`.
- `test` runs `polymath.test.yaml` in a throwaway container with
  an ephemeral work volume, the real out volume linked read-only
  at `/app-out` and copied in, the dep volume linked (read-only
  for node; read-write for Rust — cargo needs a writable
  CARGO_HOME), fixtures mounted read-only at `/fixtures/<name>`,
  no published ports, network capped at internal-only. Without a
  test file it smoke-tests: build + start + HTTP 200, then
  destroys the container. `--dry-run` prints the throwaway plan.
- `clean` removes the project's volumes and containers (asks
  first; `--force` skips the ask). `prune` removes volumes whose
  last use is older than 30 days (default), never volumes it has
  no record of. Both ask unless `--force`, both support `--dry-run`.
- `status` shows the project, the resolved image (present or
  missing), and the engine state; `--all` scans `$POLYMATH_PROJECTS_DIR`
  or `~/Projects`. `--json` prints machine-readable output.
- `config get|set|list` edits `polymath.yaml` in place (validated
  before writing; the file is re-serialized, so comments are lost —
  keep comments in `examples/`, not in live files). Settable keys:
  `sandbox.memory_mb/cpu/pids/disk_mb/network/readonly_rootfs/cap_drop`,
  `runtime.language/version/image`, `run.command`, `build.command`,
  `install.command`, `project`. `--port HOST:CONTAINER` on `run` is
  a one-off override; it never edits the yaml.

## Exit codes (scaffold-design.md §4c)

| code | meaning |
| --- | --- |
| 0 | ok |
| 1 | operational failure (container failed, check failed, engine error) |
| 2 | usage (bad flags — clap) |
| 3 | config / validation (bad yaml, version conflict, missing file) |
| 4 | engine unavailable (containerd/nerdctl not answering) |
| 5 | test failure |

Results go to stdout, diagnostics and container output to stderr
(scaffold-design.md §4d). `--json` prints one JSON document on
stdout; errors in JSON mode are still one line on stderr.

## Mount scheme (verified on this VM, 2026-12-24)

```
source dir            -> /src:ro        (bind, read-only)
work (out) volume     -> /app           (writable; container starts with
                                          cp -a /src/. /app/ )
dep volume            -> /app/node_modules | /cargo  (language path)
real out volume (test)-> /app-out:ro    (test mode only, copied in)
fixtures (test)       -> /fixtures/<name>:ro
```

Caveat: `cp -a /src/. /app/` overwrites but does **not** delete
stale files in the work volume — `prun clean` resets it. The
volumes are named `<project>-deps-<sha256(lockfile)[:12]>` and
`<project>-out-<...>` (suffix `nolock` when there is no lockfile);
service volumes are `<project>-<service>-data`. Prune bookkeeping
lives in `~/.local/share/prun/volumes.json` (volume → last-used
unix time) and `runs.json` (last 50 runs); prune never touches a
volume it has no record of.

## The VM adapter — what is true here, and what is not

Verified 2026-12-24 on this VM (docs/evidence.md):

- **Host networking only.** `--network none` fails with
  `ioctl SIOCSIFFLAGS: Operation not permitted`. prun maps every
  network policy (none / internal-only / full) to `--network host`
  on the VM adapter. The laptop adapter enforces the policy.
- **Root user in the container.** The image default user
  (polymath, uid 1000) cannot execute anything in this sandbox
  (`Permission denied`); prun runs containers as `--user root`
  on the VM.
- **Read-only rootfs + tmpfs.** `--read-only --tmpfs /tmp` works;
  without the tmpfs, npm/cargo have nowhere to write temp files.
- **Limits are recorded, not enforced.** `--memory 512m --cpus 1
  --pids-limit 256` are accepted (crun ignores them — cgroup
  manager is disabled on the VM). On the laptop (cgroup v2 live)
  they are enforced.
- **Slow starts.** A container takes ~35–90s to start here;
  timeouts are generous (test default 300s, file default 600s)
  and status probes do not assert on health.
- prun sets `NERDCTL_TOML` (the adapter's nerdctl.toml) and
  prepends `resources/runtime/bin` to PATH on every engine call,
  and requires `Server:` in `nerdctl version` output — a
  client-only reply is not "available".

## Test mode, open items

- `ephemeral_db: true` in a test file is rejected with a plain
  operational error — the ephemeral test database is not
  implemented yet (no database image exists in the project).
- Service containers on the VM adapter are unproven (no pilot
  has services); `service_argv` maps them to `--user root` +
  `--network host` the same way `run` does.
- The laptop adapter files do not exist yet (only
  `engine/adapters/sandbox-vm/`); `prun` auto-detects the adapter
  from `/sys/fs/cgroup/cgroup.controllers` (non-empty → laptop)
  and `POLYMATH_ADAPTER` overrides it.

## State files

- `~/.local/share/prun/volumes.json` — volume → last-used time
- `~/.local/share/prun/runs.json` — last 50 run records
