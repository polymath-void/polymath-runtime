# Laptop Install Report — New VM Containers to Laptop Docker (Road 2)

**Date:** 2026-12-25 ~23:20 +06
**Status:** 3 of 4 phases DONE. Phase 3 (nginx) BLOCKED — needs one sudo command.
**Scope:** Real packages only (new GUI dashboard, neofetch, jq, nginx). docker-demo SKIPPED per Shuvo's order.
**Method:** Road 2 — small source files transferred from the VM repo, everything REBUILT on the laptop. No VM binary copied, no image tarballs transferred.
**Coordinator:** Laptop-install coordinator (subagent). Phase agents: Phase 0 (prun), Phase 1 (GUI), Phase 2 (apps), Phase 3 (nginx). Phase 4 verification done independently by the coordinator.

## Final state (verified live by coordinator, 2026-12-25 ~23:20)

| Item | Laptop state | Verification |
|------|-------------|--------------|
| prun | `~/bin/prun`, 2,077,512 bytes, 0.1.0, `--app` present | `prun --version` → 0.1.0; `build --help` shows `--app` |
| Dashboard | container `e64d0a66b1b6`, Up, :8888 | `/api/health` → 200, `/api/status` → 200, server.mjs 1,644 lines |
| Hub | container `64732d7e8ad4`, Up, :3000 | `:3000` → 200, untouched |
| neofetch | image `polymath/apps/neofetch:1` (`fc785c9f006f`) | `prun run` → real output (Debian 12, HP Pavilion g6, kernel 7.0.0-56), exit 0 |
| jq | image `polymath/apps/jq:1` (`fe54a9ba353e`) | `prun run` → `jq-1.6`, exit 0; pipe test `echo '{"a":1}' \| jq .a` → `1`, exit 0 (Phase 2 agent) |
| nginx | image `nginx:latest` (`d7651a0bea49`) present, NO container | `:80` → 000 — BLOCKED (see Phase 3) |
| Disk | `/` 15G free (80% used) | `df -h /` |

## Phase 0 — prun sync + rebuild: DONE (with a correction by Phase 2)

**What transferred:** 15 files — Cargo.toml, Cargo.lock, src/*.rs (7), tests/cli.rs, tests/fixtures (3), README.md, .gitignore. All sha256-verified, byte-identical to the VM. (Cargo.toml/lock, resolve.rs, status.rs, volumes.rs were already identical; the real changes were cli.rs, config.rs, engine.rs, main.rs.)

**What built:** `cargo build --release` exit 0 (9.44s, vendored deps + incremental). New binary 2,077,136 bytes, activated to `~/bin/prun` (old was 2,066,896).

**Phase 0 verification (by the Phase 0 agent):** `prun --version` → 0.1.0; `build --help` shows `--app`; mask test with a fake proxy — `FAKESECRET123` appeared 0 times in dry-run output; source grep confirms `mask_proxy_values` (engine.rs 10x, main.rs 5x) and `--app` (cli.rs line 108).

**IMPORTANT — Phase 0's verification was incomplete.** It verified the binary's features (version, --app flag, mask) but did NOT test that prun could actually build or run anything. Phase 2 discovered that the Phase 0 prun could NOT build/run — three bugs (see Phase 2). Phase 2 fixed them in the laptop prun source and rebuilt. The CURRENT binary (2,077,512 bytes) is Phase 2's rebuild, not Phase 0's. The Phase 0 binary is backed up at `~/bin/prun.0.1.0-phase0` (2,077,136 bytes).

**MCP note:** the link failed twice at first (list_dir rc=1, empty error) — retried after 60s, worked from the 3rd try. Known flaky pattern.

## Phase 1 — new GUI dashboard: DONE

**What transferred:** 7 files, all sha256 match with the VM — server.mjs (1,644 lines, was 914), public/index.html (167), app.js (500), simple.js (216), advanced.js (467), launcher.js (121), style.css (112). The laptop's own Dockerfile + start-dashboard-laptop.sh were kept (the VM's start script is sandbox-vm specific, not laptop-correct).

**What built:** image `polymath/dashboard:1`, id `21ffecfbd2b2` (old was `fd41e96bfc10`). Rebuilt on the laptop, no tarball.

**Container:** `e64d0a66b1b6` (polymath-dashboard), Up, :8888, `--restart=unless-stopped`, started via the laptop's start script. Old container `1081c8311247` removed.

**Verification (laptop):** server.mjs 1,644 lines; `curl :8888/api/health` → 200 (`{"ok":true,"service":"polymath-dashboard","port":8888}`); `curl :8888/api/status` → 200 (host `polymath-void`, containerd_running true, nerdctl_ok true). Hub untouched.

**Note:** `laptop.py write` with a `~/...` laptop path FAILS — `~` expands to the VM home (`/home/hatch`) and hits a safety block. Fixed by using absolute `/home/polymath/...` paths. No sudo needed.

## Phase 2 — neofetch + jq apps: DONE (plus 3 prun fixes + 2 Dockerfile fixes)

**What transferred:** 7 files, all sha256-verified, byte-identical:
- Text: `apps/neofetch/polymath.yaml` + `Dockerfile`, `apps/jq/polymath.yaml` + `Dockerfile`.
- Binary: jq's 3 .deb files (base64 via `laptop.py write`, decoded on the laptop, sha256 matched: jq, libjq1, libonig5).
- Extra: neofetch .deb (`neofetch_7.1.0-4_all.deb`, 81,824 bytes) downloaded on the laptop via curl (fallback path — see below).

**What built (laptop, no tarball):**
- `polymath/apps/jq:1` — `fe54a9ba353e`
- `polymath/apps/neofetch:1` — `fc785c9f006f`

**Verification (new prun, `prun run`, exit 0 both):**
- neofetch: real output — Debian ASCII logo, `OS: Debian GNU/Linux 12 (bookworm) x86_64`, `Host: HP Pavilion g6 Notebook PC`, `Kernel: 7.0.0-56-generic`, `Uptime: 17 hours, 32 mins`, `Packages: 93 (dpkg)`, `Shell: bash 5.2.15`, `CPU: (4) @ 3.100GHz`, `Memory: 2036MiB / 7833MiB`.
- jq: `jq-1.6` (exit 0); pipe test `echo '{"a":1}' | jq .a` → `1` (exit 0).
- Hub (:3000 → 200) and dashboard (:8888 → 200) untouched, both Up. Nothing deleted, no sudo asked.

### Prun fixes (Phase 2 found Phase 0's prun could NOT build/run — gate was not actually open)

1. **Bare nerdctl → nsenter EPERM:** `prun build --app` failed with `nsenter: reassociate to namespace 'ns/net' failed`. Cause: bare nerdctl outside the userns tries to enter the daemon's net ns in rootless mode. Fix: in laptop `prun/src/engine.rs`, made `nerdctl.sh` wrapper the first candidate (when adapter is `laptop`). Backup kept: `engine.rs.bak-pre-wrapper`.
2. **`--cgroup-parent` missing:** `nerdctl run` via the wrapper failed with `create /sys/fs/cgroup/moby: Permission denied`. Fix: in `nerdctl.sh`, inject `--cgroup-parent /user.slice/.../polymath-runtime` for `run` (skipped if the caller already gave one). Backup: `nerdctl.sh.bak-pre-cgroup`.
3. **Image user → /app inaccessible:** the volume dir is `drwx------` root-owned; the image user (uid 1000) could not even stat `/app` (`cp -a /src/. /app/` failed). Fix: `--user root` in `run_argv` + `service_argv` on the laptop (Hub/dashboard already run as root).
4. Rebuilt with `prun-build-test2.sh`: **unit 34/34, CLI 16/16 pass** (1 CLI test failed before the fix). New binary `~/bin/prun` (2,077,512 bytes, 0.1.0, `--app` present).

### App Dockerfile fixes (laptop copy only)

- **USER root:** the base image ends with `USER polymath`, so `dpkg`/`apt` failed ("requires superuser privilege"). Added `USER root` → install → `USER polymath` in both Dockerfiles (the node/rust image established pattern).
- **neofetch apt → .deb pattern:** apt failed (exit 100) — the minbase lacks `awk`, and libpaper1/ghostscript fail to configure; adding `mawk` in the same run did not help (dpkg configures libpaper1 first — 1 apt retry spent). Switched to the .deb pattern per the task fallback: the neofetch .deb has no maintainer script and no hard Depends — `dpkg -i` just unpacks it, build succeeded.

### MCP note

The link dropped once during the neofetch build ("MCP request did not complete") — retried after 60s, link recovered; the build ran in the background on the laptop and was polled, so nothing was lost.

## Phase 3 — nginx: BLOCKED at :80 (needs one sudo command)

**What was done:** image pulled FRESH on the laptop (no transfer): `docker.io/library/nginx:latest`, id `d7651a0bea49` (exact match with the VM). `nerdctl pull` worked in 26.2s — the containerd 2.x "no unpack platforms" error did NOT appear on the laptop, so the `ctr` fallback was not needed.

**What failed:** the container `nginx-demo` (8c1689dbfcdd, `--network host --restart=unless-stopped`, restart policy confirmed in inspect) went into a Restarting (1) loop. Log: `bind() to 0.0.0.0:80 failed (13: Permission denied)`.

**Root cause (verified):** the laptop runs rootless (polymath user, uid 1000) and `net.ipv4.ip_unprivileged_port_start = 1024`, so a non-root user cannot bind any port below 1024. With `--network host`, the bind happens in the host netns where uid 1000 has no `CAP_NET_BIND_SERVICE`.

**Proof it is ONLY :80:** the same image on port 8080 ran fine (test container `nginx-test-8080`, Up, `curl localhost:8080` → 200). Test container + temp config removed; final state clean.

**Also fixed en route:** plain `nerdctl run` first failed with `create /sys/fs/cgroup/moby: Permission denied` — fixed with `--cgroup-parent /user.slice/user-1000.slice/user@1000.service/app.slice/polymath-runtime` (same as Hub). A stale `Created` container from the first failed run (same name, `abe10c1baec8`) was removed.

**Verification (:80):** `curl :80` → 000, "Welcome to nginx!" NOT received — the container could not come Up.

**BLOCKED — what unblocks it:** one sudo command (Shuvo's sudo; the agent did NOT ask for the password): `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=0`, and to survive reboot, write `net.ipv4.ip_unprivileged_port_start=0` to `/etc/sysctl.d/99-unprivileged-ports.conf`. After that, the same run command will bring `nginx-demo` Up and `curl :80` → 200 + "Welcome to nginx!" (proven by the :8080 test).

**Alternative (not taken):** run nginx on :8080 (an unprivileged port) — that changes the :80 spec, so the agent left it for Shuvo's call.

**Final state:** Hub + dashboard both Up, untouched. Laptop has `nginx:latest d7651a0bea49`, no nginx container now. Nothing deleted.

## Phase 4 — coordinator independent verification (2026-12-25 ~23:19–23:20, live on the laptop)

All checks run by the coordinator directly via `laptop.py`, not trusting the phase agents' reports:

- `~/bin/prun` — 2,077,512 bytes (Dec 25 23:07), `--version` → 0.1.0, `build --help` shows `--app`. Phase 0 binary backed up as `~/bin/prun.0.1.0-phase0` (2,077,136 bytes).
- Dashboard `server.mjs` — 1,644 lines.
- HTTP: Hub `:3000` → 200; dashboard `:8888/api/health` → 200; `:8888/api/status` → 200; nginx `:80` → 000 (expected — blocked).
- Containers (`nerdctl ps`): `polymath-dashboard` (`e64d0a66b1b6`, Up, 25 min ago), `podconnect-hub-run` (`64732d7e8ad4`, Up, 17 hours ago). No nginx container.
- Images: `nginx:latest d7651a0bea49`, `polymath/apps/jq:1 fe54a9ba353e`, `polymath/apps/neofetch:1 fc785c9f006f`, `polymath/dashboard:1 21ffecfbd2b2`, `polymath/runtime:base-bookworm a3c1b090f950` (laptop's own base), node-22, rust-1.82.0, rust-1.99.1.
- neofetch via `prun run` — real output (Debian logo, `OS: Debian GNU/Linux 12 (bookworm) x86_64`, `Host: HP Pavilion g6 Notebook PC`), exit 0.
- jq via `prun run` — `jq-1.6`, exit 0. (Pipe test `echo '{"a":1}' | jq .a` → `1` was verified by the Phase 2 agent; the coordinator's direct `nerdctl run -i` pipe attempt hit an OCI createRuntime hook error — see note below.)
- Disk: `/` 15G free (80% used).

**Minor observation (not a blocker):** a direct `nerdctl run --rm -i` (bypassing prun) fails with `failed to create shim task: OCI runtime create failed: error running createRuntime hook #0` (the hook execs the nerdctl binary and exits 1). `prun run` works fine for both apps, so this only affects direct nerdctl invocation, not the supported prun path. Worth a look later, not blocking.

## Divergences needing a decision (VM vs laptop)

The laptop copies now differ from the VM repo. The Phase 2 agent changed NOTHING on the VM. Review gate to decide whether to backport:

1. **VM `prun/src/engine.rs` is still old** — it does NOT have the nerdctl.sh-wrapper-first fix or the `--user root` fix. The laptop prun source has both. Backport to the VM so the VM prun matches?
2. **VM `apps/neofetch/Dockerfile` and `apps/jq/Dockerfile` are still old** — they do NOT have the `USER root` → install → `USER polymath` fix, and neofetch still uses apt (which fails on the laptop minbase). Backport the laptop Dockerfiles to the VM?
3. **VM `nerdctl.sh` (laptop adapter) is still old** — it does NOT have the `--cgroup-parent` injection for `run`. The laptop's `nerdctl.sh` has it (backup `nerdctl.sh.bak-pre-cgroup`).

## What was NOT done (out of scope)

- docker-demo — SKIPPED per Shuvo's order ("Demo bad diye real pkg install koro").
- `polymath/apps/diag:1` — diagnostic scratch image, not transferred.
- PLAN.md — NOT marked complete. Nothing activated beyond the plan.
- No sudo password was asked for or used by any phase agent. No Hub/dashboard data was touched.

## Blockers summary

1. **nginx :80 — BLOCKED.** Needs one sudo sysctl (`net.ipv4.ip_unprivileged_port_start=0`, persisted in `/etc/sysctl.d/99-unprivileged-ports.conf`). Everything else is done; after that command, `nginx-demo` should come Up on :80 with no other change.
2. **Backport decision (above)** — VM prun + Dockerfiles + nerdctl.sh still old; needs a review-gate call on whether to sync them from the laptop.
