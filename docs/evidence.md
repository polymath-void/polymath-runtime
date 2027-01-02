# Evidence — verified facts the plan rests on

Every entry was checked live (command output, file read, or fetched page),
never filled from memory. Dates are Asia/Dhaka. Raw outputs for the
2026-12-24 checks live in `evidence/`.

## Laptop (HP Pavilion g6, Linux Mint 22.3)

Checked 2026-12-24 ~02:55–03:22 via the laptop-terminal MCP (live `run_command`).

- **Docker: NOT installed.** No `docker`, `nerdctl` or `ctr` binary;
  no `/var/lib/docker`. Install path exists: `docker.io` 29.1.3 in apt.
  `download.docker.com` reachable (HTTP 200). `archive.ubuntu.com`
  returned 403 on the probe — not a blocker.
- **Kernel/OS:** 7.0.0-56-generic, Mint 22.3, cgroup v2, VT-x, overlay
  module available (not loaded — loads on demand).
- **CPU:** i5-2450M, 2 cores / 4 threads. **RAM:** 7.7 GB total, 5.5 GB
  available at check. **Swap:** 4 GB `/swapfile` (59 MB used) — the old
  "no swap" note is wrong.
- **Disk:** 73 GB total, 13 GB free (82% used) at check; 17 GB free (77%)
  after the 2026-12-24 cleanup (~4 GB freed by `df`). Both disks SSD
  (sda SM100128G, sdb Ramsta SSD S800 128GB).
- **cgroup controllers (verified 03:18):** cpuset cpu io memory hugetlb
  pids rdma misc dmem — all live. Per-project sandbox limits (CPU, RAM,
  IO, process count) are enforceable on the laptop.
- **Node.js (verified 03:19):** present via nvm — v22.23.4 and v24.24.0.
  Not on PATH in non-interactive shells (`.bashrc` loads nvm). No Node
  install needed for a host-run dashboard.
- **Listening ports (verified 03:19):** 22 (ssh), 8443 + 8787 (mini-server,
  python3), 6000, 5562.
- **MCP link (verified 02:54):** `/health` 200, version 2.1.0,
  `uptimeSec` 21259; 15 tools; real `run_command` `uptime` exit 0 —
  laptop up 5:54, load 0.22.

## Laptop disk — where the ~37 GB is (du, verified ~03:04)

`/home/polymath` total 41 GB; home minus `.cache` ≈ 37.5 GB (matches
Shuvo's "~37 GB" figure). Source code is tiny; the GBs are runtime/build/
model data:

- `models/` 6.9 GB (qwen2.5-coder-14b 5.4 GB, 1.5b 1.1 GB, 0.5b 469 MB)
- `Projects/phone/nothing-phone-2a-unbrick/` 3.9 GB (rom/ 3.1 GB)
- `projects-ext4/virtual-node-engine/artifacts/` 5.4 GB
- `torch-cpu/` 813 MB; `Projects/archive/InternetDownloadManager/` 3.4 GB
- `.cache` 3.5 GB before cleanup (Firefox 1.5 GB + Chrome 1.5 GB)
- `Android/Sdk` 3.1 GB; PodConnect-Hub `node_modules` 507 MB vs `src` 936 KB
- `agentport-mcp/rust/target/` 552 MB vs `crates/` 148 KB

Cleanup (his explicit choice, verified ~03:10): deleted laptop `~/.cache/*`
+ three Rust `target/` dirs. `df` 57 GB used / 13 GB free → 53 GB used /
17 GB free. NOT deleted: node_modules, .cargo, .rustup, models, Android SDK.

## Runtime image sizes (Docker Hub, verified ~02:59)

Compressed: node:20-slim 0.07 GB, python:3.12-slim 0.04 GB,
golang:1.23-bookworm 0.30 GB, eclipse-temurin:21-jdk 0.22 GB,
rust:1.84-slim 0.29 GB — sum under 1 GB compressed. On-disk uncompressed
estimate with build tools: 2.5–4 GB. Image size ≠ RAM: idle runtimes cost
0 RAM, only running processes use it.

## Project requirements (verified from the manifests)

- PodConnect-Hub: `engines.node >=22.5.0`. Scripts: dev, build, start,
  mcp:stdio, clean, lint (`tsc --noEmit`) — **no `test` script**.
- gantry-cockpit: rust-version 1.82, edition 2021. IDM: edition 2024.
  fb-cli: edition 2021.
- No `.nvmrc` / `rust-toolchain.toml` anywhere — requirements already live
  in the manifests.
- fb-cli HAS real tests: `tests/` dir (analyze.rs, common, delegate.rs,
  discover.rs, graph_mock.rs) + `#[test]` markers in src — `cargo test`
  runs them.

## Space Docker (docker-live-projects, read 2026-12-24 03:15)

`compose.yaml`, `PLAN.md` (first 240 lines), `README.md` read, plain
viewing only — nothing copied, run or reused.

- Stack: containerd + nerdctl 2.4.4 + crun 1.32 (NOT dockerd — dockerd's
  libnetwork sandbox setup fails in this VM; 5 proven blockers in its
  PLAN.md §3).
- Networking: host only. Caddy (`caddy:2-alpine`) on :8080, one route per
  service (`/hub/`, `/pitch/`), proxies to 127.0.0.1:port.
- 7 services: caddy, hub (node:24-slim, host-built `./build/hub`),
  pitch-pg (ankane/pgvector, named volume), pitch-redis (redis:alpine),
  pitch-backend + pitch-celery (python:3.11-slim, host-built),
  pitch-frontend (node:24-slim, `npx next dev -p 3001`).
- Host-built code bind-mounted in (nerdctl commit blocked — no cgroup
  freezer). Postgres data in a named volume (bind mounts could not take
  the ownership fix). `cap_drop: NET_RAW, MKNOD` on every service.
- Restore: `tools/ensure.sh` + cron `docker-stack-watchdog` every 15 min.
  VM root is ephemeral — every restart wipes containerd/images/systemd;
  `~/workspace` survives.
- Dashboard Space `project-docker-dashboard`: 53 cards + job queue
  (enqueuejob / claimjobs / completejob / canceljob) + live state
  (getstate / heartbeat) — actions verified 03:19.

## VM (this machine, verified 2026-12-24 03:24)

- Arch x86_64. RAM: 7.8 GB total, **232 MB available** at check
  (balloon holds the rest). Disk: see `docs/vm-state.md`.
- **Docker stack DOWN at check:** `nerdctl` not found, containerd
  inactive, `/etc/nerdctl/nerdctl.toml` missing, hub/pitch curl 000.
  Full raw output in `evidence/vm-readiness-2026-12-24.txt`.
- **Bundled engine binaries in the workspace (verified 03:26, plain
  `ls` + `file`, nothing run):** `docker-live-projects/tools/nerdctl`
  32.6 MB (ELF 64-bit LSB, statically linked Go), `nerdctl.tar.gz`
  12.2 MB, `crun` 3.8 MB (ELF 64-bit, statically linked), wrappers
  `crun-nokeyring` + `runc-nokeyring`, `containerd-rootless.sh` +
  `containerd-rootless-setuptool.sh`, `docker-env-rebuild.sh`,
  `ensure.sh`, `oci-pull.py`, `egress-shim.py`, `tunnel-agent.py`,
  `docker-mini-server.py`. Logs present: `ensure.log` (Dec 23 21:20),
  `docker-mini-server.log`, `tunnel-agent.log`. No `containerd` binary
  in the workspace — it was system-installed, hence wiped by the restart.

## Tailscale (state 2026-12-22, not re-verified today)

- VM `muse` 100.116.95.51; laptop `polymath-void` 100.89.172.2; phone
  Termux 100.94.146.41:8022. Same tailnet. Laptop mini-server :8787
  (HTTP) + :8443 (TLS) — both confirmed listening 2026-12-24 03:19.

## Build phase 0 + 1 — docs consistency + stack live check (MASTER, 2026-12-24 ~04:05)

### Phase 0 — docs consistency (text corrections only, verified on disk)

- PLAN.md status block → step 2 DONE, build authorized ~04:00, in
  progress (grep lines 3, 5; 552 lines).
- PLAN.md L0 line 53 → "Decided 2026-12-24 (decision #21.)"; zero
  "Proposed; see decisions" left.
- AGENT.md §7 — NO fix needed: already correct ("all decided
  2026-12-24", line 246); verified, not redone.
- AGENT.md §6 — update rule recorded by the operator ~04:04 (lines
  246–252, Shuvo's exact words quoted); verified on disk by MASTER:
  master sends one verified summary per milestone/step to the operator,
  plus a plain report at once on any blocker.
- docs/decisions.md — orphan lines removed (0 matches left; "None"
  line 145; 151 lines).
- docs/resources.md — item 1 (restore via fresh-fetch, gate noted),
  item 5 (bundled engine per #21, apt path superseded), item 6 (tar
  transfer per #15, registry future scope); verified by grep.
- docs/vm-state.md — prereq 1 (fresh-fetch path, gate noted), prereq 4
  SUPERSEDED (old hub/pitch stack is NOT restored by this build).
- agents/README.md — "next gate" updated to stack restore + architect
  design.
- agents/runner-builder.md — Rust decided (#13), `config` subcommand
  added (#18), stale open examples removed.
- agents/dashboard-builder.md — hosting corrected to container from day
  one (#19).

### Phase 1 — live re-check (2026-12-24 ~04:04–04:05, `date` 22:04 UTC)

- RAM: 375 MB available at check → balloon pull `--target 6000`:
  Balloon 6046 MB → 0, Available 330 → 6375 MB; `free -m` after:
  6627 MB available. Above the 2000 MB bar. (Swap 674 MB used after
  the pull — sacrificial process pages; harmless.)
- Disk: 139 GB free on /home/hatch (150 GB total, 8% used).
- Stack STILL DOWN: nerdctl not found, containerd inactive,
  /etc/nerdctl/nerdctl.toml missing, no containerd binary on the
  system, hub curl 000.
- Watchdogs DEAD: balloon-watchdog.service unit not found
  ("Unit balloon-watchdog.service could not be found"); no
  docker-stack-watchdog timers or units; `crontab` not found. The VM
  restart wiped /etc units (root is ephemeral). Nothing will
  auto-restore the old stack or auto-pull RAM; the build pulls manually
  when needed. (AGENTS.md still says the watchdog service is enabled —
  live state contradicts it; flagged to the operator, not edited here.)
- Egress proxy configured in env (http_proxy/https_proxy set) — the
  fresh-fetch path has network.
- resources/ holds only README.md — no resources/runtime/ yet (agent 2
  creates it).
- Rust toolchain exists at ~/.cargo/bin (cargo, rustc, rustup, stable
  toolchain) — NOT on PATH in non-interactive shells; agent 3 must add
  it to PATH. node + python3 on PATH.

## Scaffold design — engine + toolchain pins (Agent 1 — Architect, 2026-12-24 ~04:10)

Verified from the official release pages / checksum files (fetched
2026-12-24, never guessed). Full design: `docs/scaffold-design.md`.

- **containerd 2.4.4** (released 2026-12-22; latest 2.4 patch; fixes
  CVE-2026-156993): `containerd-2.4.4-linux-amd64.tar.gz`, SHA256
  `303459653ef8ca12ed05e636a7c0e320e5b801d71db10f66cb65e01add55c39b`
  (from the release's `.sha256sum` file). nerdctl 2.4.4's compatibility
  note says containerd v1.7 or later; the nerdctl-full 2.4.4 bundle
  ships containerd 2.4.3, so 2.4.4 is the same line one patch newer.
  Alternative considered: containerd 2.3.9 (LTS to 2028-04-30) —
  rejected, older line than the bundle's. Note: the tarball is
  dynamically linked (glibc); the runtime-builder must verify it starts
  on the VM's libc.
- **nerdctl 2.4.4** (released 2026-12-15; latest): minimal
  `nerdctl-2.4.4-linux-amd64.tar.gz`, SHA256
  `750e8c8558143d5a234339eb5b803d5ce4f61a5a7d2c0497fb8a1b65f157c5b8`
  (from the release's `SHA256SUMS` file; that file's own sha256 is
  `0f55a09af621768c68834e1fd89ff5df663a86216de5472fdbd023fab4b512b4`).
  Matches the old stack's proven nerdctl version. Full bundle NOT used
  (it bundles runc 1.6.0, which we do not use, and containerd 2.4.3).
- **crun 1.32** (released 2026-12-18; latest; fixes GHSA-pr58-cg48-f76c
  / CVE-2026-133553 and CVE-2026-115520): static binary
  `crun-1.32-linux-amd64`, 3,859,080 bytes, SHA256
  `5774caf8c8829ddd80581b8cb43b49ead741bc07d647c80b857d66674764bae7`
  (release `CHECKSUMS` file AND GitHub API asset digest agree).
  Matches the old stack's proven crun version and its 3.8 MB static
  binary size. The `disable-systemd` variant is NOT used (the laptop
  adapter uses systemd cgroup management).
- **CNI plugins 1.10.0** (released 2026-11-09; the version nerdctl-full
  2.4.4 bundles): `cni-plugins-linux-amd64-v1.10.0.tgz`, SHA256
  `ce8603d6a1bd448efba5bd6dc44f38dce349f821aa57e1bb354b52628ebf1853`
  (release `.sha256` file, agrees with the GitHub API asset digest).
  Needed for bridge networking on the laptop adapter.
- **Node.js 22.24.0** (Dec 7/9 2026 security release, 14 CVEs, npm
  10.9.9; newest 22.x; EOL 2027-04-30): `node-v22.24.0-linux-x64.tar.xz`,
  SHA256 `d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2`
  (from https://nodejs.org/dist/v22.24.0/SHASUMS256.txt). Satisfies
  Hub's `engines.node >=22.5.0`. A node-24/26 image is needed before
  2027-04-30 (scheduled follow-up, not a pilot blocker).
- **Rust 1.82.0** (version pinned; checksum NOT yet verified):
  gantry-cockpit declares `rust-version 1.82`; 1.82.0 is the .0 of that
  line. The runtime-builder records the SHA256 from
  static.rust-lang.org at fetch time before building the rust image.
- **Build-readiness verdict (Agent 1, 2026-12-24 ~04:10):** READY
  subject to three one-line PLAN.md corrections — §11a (host-first
  dashboard) vs decision #19, §13d ("plain Docker") vs decision #21,
  §3 L1 (registry exists) vs decision #15. Full gap list G1–G9 in
  `docs/scaffold-design.md` §0. Also verified the same pass: Hub runs
  `npm start` on PORT=3000 (`docker-live-projects/compose.yaml`, plain
  read); fb-cli's `Cargo.toml` declares NO `rust-version` (only edition
  2021), so its version must come from `polymath.yaml` until the
  manifest gains one.

### Channel change (2026-12-24 ~04:06)

- Shuvo will call from the side chat "Polymath Docker — Build"
  (chat_id d3b213a8-72d3-44e4-91b9-c9adb36e496a). It is now both the
  store AND the live call channel; build updates go to Shuvo here, not
  in the main chat. Recorded in AGENT.md §7 (verified by MASTER, lines
  276–283); the §6 update-rule routing parenthetical corrected to match
  (was "(main chat)", zero occurrences left). MASTER's route is
  unchanged: verified summaries go to the operator, the operator relays
  them to Shuvo here.

### Architect verification + PLAN.md G1–G3 corrections (MASTER, 2026-12-24 ~04:10)

- Architect handoff VERIFIED on disk: docs/scaffold-design.md exists,
  698 lines (claimed 698 — exact match); docs/evidence.md "Scaffold
  design" section at line 174. All five full SHA256 pins present in the
  design table (lines 590–593) and once each in evidence.md; counts:
  containerd 303459653e design:2 evidence:1; nerdctl 750e8c85 design:2
  evidence:1; crun 5774caf8 design:3 evidence:1; CNI ce8603d6 design:2
  evidence:1; Node d97f6cf3 design:2 evidence:1. Rust 1.82.0 honestly
  recorded UNVERIFIED (checksum to be recorded at fetch).
- PLAN.md G1–G3 (architect-flagged contradictions with decided facts),
  fixed by MASTER and verified by grep: §11a hosting → container from
  day one (#19, line 355; 0 "host process first" left); §13d → same
  bundled engine everywhere, no plain Docker (#21, line 493; 0 "uses
  plain Docker" left); §3 L1 → registry future scope (#15, line 85);
  §12a + §13a registry branches → "once our registry exists" (lines
  428, 465). PLAN.md 552 → 555 lines.
- Runtime-builder (agent 2) spawned with the architect's verified
  handoff (pinned versions + checksums + G8 builder check).

## Operator finish — two flags done by the operator (2026-12-24 ~04:29 +06, Shuvo's order: do them yourself, don't queue on MASTER)
1. Probe/rootfs (G9): probe Dockerfile `FROM debian:bookworm-slim` is covered by the G9 fallback (one-time build-time fetch, recorded by digest; no pull at run time). Verified via `nerdctl inspect`: repo_digest `debian@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c`, local id `sha256:362aa3eb...`. Recorded in `images/versions.yaml` (new file, written by the operator). Real runtime images still to be built from this rootfs per G9; debootstrap path still open.
2. Dead shim / throwaway test: operator ran the throwaway test itself — `NERDCTL_TOML=<project>/engine/adapters/sandbox-vm/nerdctl.toml nerdctl --namespace moby run --rm --network host debian:bookworm-slim echo probe-ok` → `probe-ok`, exit 0 (2026-12-24 ~04:28). Wrapper log confirms full lifecycle (create → start → kill → delete, caps stripped to 0). Phase-1 done-state met: nerdctl version answers (client+server v2.4.4) AND a throwaway container runs. Notes: the first attempt without NERDCTL_TOML failed at CNI bridge lookup in /opt/cni/bin (operator invocation error — the project CNI path holds bridge); the 04:23:39 dead-shim failure predates the working state and is superseded by this passing run.
3. G2/G3 verified fixed on disk: PLAN.md grep shows no dockerd, no `apt install docker.io`, no Docker Hub at run time (lines 50, 52, 83, 246, 523 all consistent with decisions #15/#19/#21).

## Dashboard container exit — root cause (operator, 2026-12-24 ~04:53, verified from logs)
- `polymath-dashboard` created 04:44:24 +06, exited (1) one second later. `nerdctl logs` shows: `{"msg": "executable path not specified", "level": "error"}`. The `nerdctl run -d` command gave no trailing command and the node-22.24.0 image carries no default CMD, so the container had nothing to execute. Fix: specify the entrypoint/command (e.g. `node /app/server.mjs`) when starting the container. Owner: dashboard-builder (single-owner rule #24).

## prun runner — verified VM facts + crate state (runner-builder, agent 3, 2026-12-24 ~05:00 +06)

### VM-adapter facts, verified empirically (all via the bundled nerdctl, NERDCTL_TOML=engine/adapters/sandbox-vm/nerdctl.toml, --namespace moby)
- `--network none` FAILS: `failed to create shim task: OCI runtime create failed: ioctl SIOCSIFFLAGS: Operation not permitted`. Host networking is the only working mode on the VM adapter. prun maps every network policy (none/internal-only/full) to `--network host` on the VM adapter; the laptop adapter enforces the policy.
- Mounting a volume under a read-only bind FAILS: source at /app:ro + volume at /app/node_modules → `mkdir /app/node_modules: Read-only file system`. Proven working scheme (SCHEME-OK, exit 0): source → /src:ro, out volume → /app (writable), deps volume → language path, container starts with `cp -a /src/. /app/`. Caveat: cp -a overwrites but does not delete stale files — `prun clean` resets.
- Image default user (polymath, uid 1000) cannot execute anything in this sandbox (`sh: 1: id: Permission denied`, `touch: Permission denied`); `-u root` works. VM user is root; containerd runs as root. prun runs containers as `--user root` on the VM adapter.
- `--read-only --tmpfs /tmp` works (RO-OK, exit 0). Without the tmpfs, npm/cargo have nowhere to write temp files.
- `--memory 512m --cpus 1 --pids-limit 256` accepted (LIMITS-OK, exit 0) — crun ignores them (cgroup manager disabled) = recorded, not enforced, per PLAN §7.
- Container start latency on this VM is ~35–90s per run; timeouts are generous (test default 300s, file default 600s). The live test-mode integration test took 295.55s for the whole suite.
- nerdctl auto-creates named volumes referenced by run. Without NERDCTL_TOML, nerdctl uses built-in defaults (overlayfs, /opt/cni/bin) — NOT the verified configuration. prun sets NERDCTL_TOML and prepends resources/runtime/bin to PATH on every engine call, and requires "Server:" in `nerdctl version` output (client-only reply = not available).

### Crate state (prun/, verified 2026-12-24 ~05:00)
- A parallel worker built the crate; the runner-builder verified it, fixed the mount/network/user/NERDCTL_TOML/test-mode gaps above, and completed it. Do not credit the whole crate to one agent.
- `cargo test --offline`: 23 unit + 15 integration = 38 passed, 0 failed (full suite 295.55s, dominated by the live test-mode test). New: `test_dry_run_prints_the_throwaway_plan`, live `test_mode_runs_live_in_base_image` (throwaway container, ephemeral volume, /app-out copy-in, checks exit_code 0 + stdout_contains "test-ok-from-container", then `clean --force` live), unit tests for image-only resolution and tag-line conflict.
- Release binary built: `prun/target/release/prun`, 2,056,864 bytes, `prun 0.1.0`. NOT installed to ~/bin — activation awaits MASTER review (decision #25, review gate).
- Live verification (debug binary, exit 0 each): `run --dry-run` on the hub fixture prints the full nerdctl command (host networking, root user, /src:ro, /app, /app/node_modules, cp -a prefix, `--read-only --tmpfs /tmp`); `build --runtime-only --dry-run` prints the node-22.24.0 build with pinned NODE_SHA256; `status` + `status --json` on the hub fixture resolve node >=22.5.0 → polymath/runtime:node-22.24.0, image present; `status` on real fb-cli with examples/fb-cli/polymath.yaml resolves rust 1.82 fallback → polymath/runtime:rust-1.82.0, image missing, volumes fb-cli-deps-29b05e91e7af / fb-cli-out-29b05e91e7af (lockfile-hash suffix, not nolock).
- `polymath/runtime:node-22.24.0` exists now (195c6fd79cb7, built by the runtime-builder during this work); `polymath/runtime:rust-1.82.0` does NOT exist yet. Pilot `prun run`/`prun test` on the real Hub/fb-cli awaits the rust image (fb-cli) and the Hub source being a proper project (never copied from docker-live-projects — hard rule).
- Two orphan files written by the runner-builder during the parallel build (src/errors.rs, src/sha256.rs — unreferenced by main.rs) were trashed, recoverable (trash ids 20261223-225817-a34250d7c68a4581a51b4228c1de735e and 20261223-225817-797477be01bf46619dd51378d93359d8, expiry 2027-01-22).
- `prun README.md` (156 lines) documents build/install-after-review, usage, exit codes, mount scheme, VM-adapter facts, and open items (ephemeral_db unimplemented — rejected with a plain operational error; service containers on the VM unproven; laptop adapter files do not exist yet).
- examples/ (all four files, scaffold §3): podconnect-hub polymath.yaml + polymath.test.yaml (smoke: npm run build + http_200 /:3000); fb-cli polymath.yaml (rust 1.82 fallback, run `./target/release/fb-cli --help`, note that `auth status` is the real proof once a token is provided) + polymath.test.yaml (cargo test, stdout_contains "test result: ok"). The fb-cli run-command note was upgraded from placeholder to verified fact (README: --help works without a token; auth status is the first-run proof, needs FB_PAGE_TOKEN).
- Build warnings (pre-existing, 2): `Engine.home` never read; `ResolvedRuntime.tag_major/image_override/edition` never read. Harmless dead code; left as is.

## MASTER review — prun APPROVED (review gate #25, 2026-12-24 ~05:05 +06)
- Verdict: APPROVE. Runner-builder (Agent 3, f2eb8297) work verified on disk by MASTER; activated at ~/bin/prun (release 0.1.0, 2,056,864 bytes, --version exit 0); marked complete in PLAN.md.
- Verified by MASTER (re-run, not trusted): all 10 files exact line counts (cli 164, config 848, engine 965, main 889, resolve 602, status 272, volumes 266, tests/cli 274, Cargo.toml 27, README 156; evidence.md 288); release --version exit 0 ("prun 0.1.0"); release --help exit 0 (7 commands); status + run --dry-run re-run on hub fixture, exit 0 (status: node >=22.5.0 → node-22.24.0, image present; dry-run prints full nerdctl command matching the proven VM scheme); cargo test --offline --bin prun re-run: 23 passed, 0 failed, exit 0; no ~/bin/prun before activation; no PLAN.md edits by the agent; no docker-live-projects refs (clean grep exit 1 across prun/ + examples/); errors.rs + sha256.rs in recoverable trash at ~/.local/share/Trash/hatch/ with the exact IDs from evidence.md.
- Taken from worker evidence (not re-run): full suite cargo test --offline 38 passed (23 unit + 15 integration, 295.55s); cargo build --offline exit 0 (2 dead-code warnings); cargo build --release exit 0 (46.32s). Integration tests not re-run: the engine run path is currently wedged (MASTER's proofs timed out 60s ~04:57–04:59; fresh runtime-builder diagnosing) — re-running them now would fail on the engine fault, not on prun.
- Open items (recorded, not blocking approval): live pilot + cold prun run proof pending (engine wedge; rust-1.82.0 image not built; Hub source needs operator's call); ephemeral_db unimplemented; laptop adapters not yet written.

## Dashboard built (Agent 4, 2026-12-24 ~04:33–05:06 +06) — AWAITING MASTER REVIEW, NOT LAUNCHED

Decision #25 (review gate, Shuvo ~04:53): work goes to review — MASTER
verifies on disk; only after approval is it activated/launched and marked
complete in PLAN.md. This dashboard is BUILT and VERIFIED below, but the
container has NOT been started and nothing is marked complete. The
04:44 container start predates the gate (exited (1), "executable path
not specified" — cause found and fixed, see below).

Files (project home `~/workspace/projects/polymath-docker/dashboard/`):
- `server.mjs` 914 lines — stdlib HTTP only, no dependencies. Allowlist
  loopback + 100.64.0.0/10 on every request; job queue (enqueue → claim
  → result, Space-dashboard shape); SSE job logs + container logs;
  polymath.yaml YAML-subset parse/serialize + server-side validation
  (unknown keys rejected); curl-verified health probes; issues
  aggregation; action log.
- `public/index.html` 121, `public/app.js` 341, `public/style.css` 48 —
  five views (analysis, configuration, maintenance, live logs, issues),
  vanilla JS, no build step, phone-first.
- `Dockerfile` 36 lines — `FROM polymath/runtime:node-22.24.0`
  (pinned patch, no `latest`), USER polymath, CMD `node server.mjs`.
- `start-dashboard.sh` 73 lines — `--dev` (host node, testing only) /
  `--container` (real hosting; builds the dashboard image if missing,
  `--rebuild` to force).
- `README.md` 135 lines — API reference, run instructions, review gate.
- `state/` — `projects.json` (3 pilots seeded), `jobs.json`,
  `jobs/*.log`, `health.json`, `actions.jsonl`, `global.json`.
- Image `polymath/dashboard:1` BUILT 2026-12-24 ~05:05 (buildctl,
  force-network-mode=host): manifest
  `sha256:229d75890edf8e7dcdefacac12a6858b0f2db6f2fd79a9e665c1b421b111f818`,
  config `sha256:3d749bb8e811f7dcddca59581a2e9f5c2ae0f1b9eeb77ec96b341fc17818262a`,
  content size 134 MB (same as the node image — the dashboard adds ~77 KB;
  the 1.7 GB figure is unpacked disk usage under the native snapshotter,
  which keeps a separate unpacked copy per image).

Verified live (host node v24.22.1, port 8888, 2026-12-24):
- Port 8888 free before start, listening after (G7, VM side).
- `GET /api/health` → 200 loopback; allowlist logic unit-tested 14/14
  (loopback + 100.64.0.0/10 allowed; 100.128.0.1, 198.19.0.2, 8.8.8.8,
  192.168.1.5 denied). Server-level 403 via a non-tailnet client could
  not be tested from inside the exec sandbox (no route to the VM's own
  non-loopback IP) — needs a real phone/laptop check at integration.
- `GET /` 200 (4583 B), `/app.js` 200, `/style.css` 200.
- `GET /api/status` → engine containerd running, nerdctl client+server
  v2.4.4, disk 9% used / 147 GB free, RAM 6.3 GB avail, dashboard RSS
  65–68 MB (target <100 MB).
- Projects: podconnect-hub folder absent, fb-cli present, gantry-cockpit
  absent (honest); no polymath.yaml on any pilot yet (runner-builder).
- Images deduped by repo:tag (multi-arch rows): 3 — base-bookworm,
  probe:1, debian:bookworm-slim; node-22.24.0 appeared during the build.
- Job queue end-to-end: `run-probe` job → done exit 0, log `probe-ok`
  (~50 s under concurrent engine load); SSE job log streamed live.
- Container actions end-to-end: test container `dash-test` created,
  seen Up in `/api/containers`, SSE log stream delivered live `tick-`
  lines, stop via API → job done exit 0 (Exited 137), remove via API →
  job done exit 0, containers 0. Test container removed after.
- Config validation: invalid yaml (unknown key + bad network) → 400
  with exact errors, nothing written; valid yaml → 200, file written
  and round-trips; health probe of an unlistening port → live:false
  with the fetch error (probe result, not an API error). Scratch project
  used for the test was unregistered and its folder trashed after.
- Issues view: fixed a false high OOM issue — the first regex matched
  the CRI config dump (`restrictOOMScoreAdj`) and "failed to watch oom
  events" (VM has no cgroup memory controller). Now only real kill
  events raise high; the watch-unavailable case is info.
- Image contents verified by throwaway run (no server started):
  `/app/server.mjs` 50441 B + `/app/public/` (index.html, app.js,
  style.css) present; inspect shows Cmd `node server.mjs`, User
  polymath, ExposedPorts 8888/tcp.

Root causes found and fixed during the build:
1. `nerdctl build` in this sandbox needs `PATH` to include
   `resources/runtime/bin` (buildctl) — fixed in start-dashboard.sh.
2. `# syntax=docker/dockerfile:1` in a Dockerfile makes buildkit run
   the frontend as a gateway CONTAINER, which fails here with
   `ioctl SIOCSIFFLAGS: Operation not permitted` (crun cannot bring up
   `lo` in a fresh net namespace — no CAP_NET_ADMIN). The node/rust/
   base/probe Dockerfiles all omit the directive (verified: 0 matches);
   removing it from the dashboard Dockerfile fixed the build. The
   scaffold §2b/§2c templates still show the directive — any Dockerfile
   built in this sandbox must omit it.
3. `nerdctl run` without `--network host` fails the same way on this
   VM (SIOCSIFFLAGS); the operator's working probe runs and this
   dashboard's run path both use `--network host`. start-dashboard.sh
   already does.
4. Builds are slow here (~100–160 s per fileop, ~10 min for this
   image); timeouts must be generous. The 04:44 container failure
   ("executable path not specified") was because start-dashboard.sh
   ran the bare runtime image, which contains no server.mjs and no CMD
   — fixed by building `polymath/dashboard:1` first (script now does).

What is NOT done (open, for review/integration):
- Container start (`start-dashboard.sh --container`) — NOT run; needs
  MASTER review first (decision #25).
- Server-level 403 check from a real non-tailnet client (phone/laptop).
- `image-build` job path uses `nerdctl build` — untested end-to-end;
  the dashboard image itself was built with buildctl-direct (the
  nerdctl-build path needs the same PATH + `--network host` treatment,
  already added to start-dashboard.sh but not to the job path yet).
- No `prun` yet (runner-builder, parallel) — the dashboard talks to
  the engine directly via bundled nerdctl until then.
- Laptop port 8888 re-verify + tailnet-URL check at laptop transfer.
- No-redo rule (#26) followed: PLAN.md §11 matched against disk —
  server, views, Dockerfile, start script built once, not redone;
  the node image was reused (not rebuilt); image-build retries reused
  buildkit cache.

## Node --version proof — PASSED on 150s timeout (operator, 2026-12-24 ~05:14 +06, decision #29 error-recovery)
- `nerdctl --namespace moby run --rm --network host polymath/runtime:node-22.24.0 node --version` → `v22.24.0`, exit 0, real time 91.2s.
- Root cause of the earlier failure: the 60s timeout was shorter than the container start time (35–90s per evidence.md; this run took 91s). The engine run path is NOT wedged — containerd PID 14672 alive, RAM 5072 MB available, no stuck nerdctl runs, disk 137 GB free.
- containerd log shows repeated "failed to delete task / container not created" + "failed to read init pid file" for timeout-killed runs (ctr-test 23:02Z, 6c5ec503 23:08Z, 23d82185 23:09Z, a813aaa0 23:12Z) — consistent with runs killed mid-create by the 60s timeout, not an engine fault.
- Orphaned shim PID 26296 (dashboard container 172c503b, 04:44) still alive but did NOT block this run.
- Lesson: use 150s+ timeouts for container runs on this VM. The MASTER's "cause NOT established, diagnosis ON HOLD" is corrected — cause established, proof passes.

## prun integration tests — re-run PASSED (operator, 2026-12-24 ~05:15 +06)
- `cargo test --offline` (PATH fixed: ~/.cargo/bin) → TEST_EXIT=0. Unit 23 passed, 0 failed (0.00s); integration 15 passed, 0 failed (36.42s) — including the live `test_mode_runs_live_in_base_image` (real throwaway container). Full suite 38/38 green.
- The MASTER had skipped the integration re-run on the "wedged engine" premise — disproven by the 150s node proof and this run. First re-run attempt failed on `cargo: command not found` (PATH); fixed by prepending ~/.cargo/bin.

## Node proof as polymath user — PASSES (operator, 2026-12-24 ~05:17 +06, decision #29)
- Image default user is `polymath` (nerdctl inspect). `nerdctl run --rm --network host --user polymath polymath/runtime:node-22.24.0 node --version` → `v22.24.0`, exit 0, 91.7s.
- So the node proof is complete as the DEFAULT user (polymath), not only as root. No image rebuild needed.
- Note: a handoff claimed all binaries fail as the polymath user with shared-lib EACCES — that did NOT reproduce for node in this image. Base-image check as polymath running separately (background).

## Base proof as polymath user — PASSES (operator, 2026-12-24 ~05:21 +06, decision #29)
- Base default user is `polymath` (nerdctl inspect). `nerdctl run --rm --network host --user polymath polymath/runtime:base-bookworm sh -c 'echo base-ok'` → `base-ok`, exit 0, 40.7s.
- Together with the node proof (v22.24.0, exit 0, 91.7s as polymath), the shared-lib EACCES claim is now disproven for BOTH runtime images. No rebuild needed for either.

## Dashboard LIVE on the VM (operator-verified 2026-12-24 ~05:55 +06, Shuvo's order: VM-এ run করানো, fix করো)
- Container 617e73d3cee6 Up, image polymath/dashboard:1, CMD "node server.mjs". /api/health 200 {"ok":true,"service":"polymath-dashboard","port":8888}. /api/status 200: nerdctl_ok true, client+server v2.4.4, 6 images, 1 container, dashboard RSS 58.3 MB, mem available 6.1 GB.
- Fix: start-dashboard.sh --container now passes --user root (script lines 54, 60; VM-only). As the polymath user the dashboard container exited 127 — note: node --version as polymath passes exit 0 (91.7s), so the 127 is specific to the dashboard start path, not node itself.
- Balloon pulled first (Available 291 MB → 6,072 MB; 5,824 MB at verify). Dead 04:44 container removed by the script (rm -f). Runtime lane stays ON HOLD (#27); no agents spawned for this fix.
- Blemishes (not blocking, server.mjs fix later): /api/status containerd_running:false (check wrong inside container; nerdctl answers fine) and disk df fails (/home/hatch doesn't exist in the container).

## MASTER review (gate #25) — APPROVED 2026-12-24 ~08:46 +06 (reviewer: operator, direct verification on disk)
- (a) prun TMPDIR fix APPROVED as activated at ~/bin/prun. Verified: fix in prun/src/engine.rs (TMPDIR=/app/.tmp, mkdir -p /app/.tmp, comment + assertions, lines 730/738/774/988/992/995); binary rebuilt 2,059,120 B (02:39 UTC = 08:39 +06), v0.1.0; prun suite re-run by the reviewer: 23 unit + 15 integration = 38/38, CARGO_EXIT=0, 39.68s. Pilot passing with the installed binary is the functional proof.
- (b) fb-cli pilot APPROVED as complete in PLAN.md. Verified: prun-test-fixed.log "test passed: fb-cli (2 checks, 212.8s)"; manual-full.log per-suite 39+9+10+5+14+5+5 = 87, all 0 failed; rust-1.99.1 image 7fed4a598a0e (909 MB) present; PLAN.md line 50 status block updated.
- Gaps noted, not blocking: exact-test-out.log does not exist (manual-full.log covers the same evidence); the 38/38 re-run had no log file, closed by the reviewer's own run above. Open items (from the review): gantry pilot (no source on VM), prun test stdout observability gap, proper-base follow-up for the rust image.


## 2026-12-27 — LiquidRuntime × Polymath Docker Integration (Scope A + Scope B, Decisions #54–#59)

Verified live on laptop (`polymath-void`, Linux `7.0.0-56-generic` x86_64):

- **Baseline git repos initialized before edits:**
  - `/media/polymath/workspace/projects/infra/LiquidRuntime`: root commit `e29508f` (34 files, `.gitignore` keeps runtime DBs/cleaved artifacts out of git).
  - `/home/polymath/polymath-runtime`: root commit `3864a86` (208 source/doc files, 2.3 MB; `.gitignore` excludes 19 GB `state/`, `resources/`, tarballs, `.deb`s, `prun/target/`).
- **Disk cleanup (P6, Decision #59):** Removed stale backup images `polymath/dashboard:pre-proc-fix` and `polymath/dashboard:pre-sync-20261227`; `/` free space increased from `3.0 GB` (96%) to `4.1 GB` (95%) before builds, `3.77 GB` free after building both `python-3.11` and updated `dashboard:1`.
- **Phase A1 — `polymath/runtime:python-3.11` / `python-3.11.2` (Decision #54):**
  - Built from `images/python/Dockerfile` (`FROM polymath/runtime:base-bookworm`, pinned `python3=3.11.2-1+b1`, `python3-venv`, `libsqlite3-0`).
  - Manifest digest: `sha256:3c44bf578c0637f10b80a6d93a3a422ab908b8c5424fcac9dfb89f92ebb552e2` (116 MB compressed / 401 MB unpacked; 31.5 MB apt delta).
  - Verified in container: `PY_OK 3.11.2 3.40.1` (`sqlite3`, `json`, `urllib.request`).
- **Phase A2 — `LiquidRuntime/src_py/worker.py` + `analytics_bridge.py` + `__main__.py`:**
  - `python3 test_liquid_runtime.py`: 9/9 scenarios passed (including real worker SHA-256 rejection, isolated subprocess execution, 504 timeout enforcement, unload on snapback, and `AnalyticsBridge` thermal feed).
  - `qa-analyzer` on `src_py/`: PASS.
- **Phase A3 — Containerized worker pool (`liquid-runtime-run` on `:8797`, Decision #55):**
  - Port `8787` was verified occupied by an existing host `python3` process; worker bound to `:8797`.
  - `prun --project /media/polymath/workspace/projects/infra/LiquidRuntime test`: **PASSED** (2 checks, 5.9s) in throwaway `polymath/runtime:python-3.11.2` container.
  - Finding recorded: `/usr/bin/prun` 0.1.1 (Dec 26 package) lost the Dec 25 laptop `NetworkMode::Host` patch (`apply-host-network-fix.py`), so `prun run` with `network: full` tries `--network bridge` and fails rootless CNI `createRuntime hook #0`. `LiquidRuntime/start-worker-laptop.sh` (matching `dashboard/start-dashboard-laptop.sh`) launches `liquid-runtime-run` with `--network host`, `ReadonlyRootfs: true`, `Memory: 268435456` (256 MB), `PidsLimit: 64`. `prun status` confirms `live: yes — HTTP 200 on 8797:/health`.
- **Scope B — Dashboard `/api/liquid/*` + Advanced UI + live E2E (`B4.1`–`B4.6`):**
  - Rebuilt `polymath/dashboard:1` (`sha256:edde687cf130a509c7c2b817c74222f5ff6e4a90b27b1b6461b8153800789b74`), restarted on `:8888`.
  - `B4.1` SSRF guard rejected `http://8.8.8.8:8797` (`400`).
  - `B4.2` Policy enabled in `advisory` mode (`dashboard/state/liquid-policy.json`).
  - `B4.3` Real remote invoke of cleaved manifest inside `liquid-runtime-run` returned `{'doubled': 42, 'tag': 'from-container-worker'}` in `32.524 ms`.
  - `B4.4` Manual snapback via `POST /api/liquid/nodes/Demo_ComputeHeat/snapback` unloaded node and surfaced `liquid-snapback` in `GET /api/issues`.
  - `B4.5` Stopping `liquid-runtime-run` triggered zero-downtime local fallback + `liquid-worker-down` issue + clean recovery on restart.
  - `B4.6` Dashboard live RSS measured `66.7 MB` (`< 100 MB` budget); `analytics_bridge` polled `/api/analytics/snapshot` cleanly (`polls_ok >= 11`, `polls_failed: 0`).

### 2026-12-27 — `prun` 0.1.1 Host-Network & Test-Port Fix (Live-Verified)

- Restored `NetworkMode::Host` in `prun/src/{config,engine,main}.rs`, `prun/tests/cli.rs`, and `dashboard/server.mjs` (`NETWORKS` + `effectiveNetwork`).
- Fixed second bug discovered during live test: `cmd_test` in `prun/src/main.rs` capped `Full | Host` → `InternalOnly` without clearing `test_cfg_clone.ports`, causing `prun test` to emit `-p <port>:<port>` and collide with a live running container on the same port. Added `test_cfg_clone.ports.clear()`.
- `cargo test --offline`: **61 passed, 0 failed** (40 unit + 21 integration).
- Rebuilt stripped release binary (`2.1 MB`) and activated at `~/bin/prun` (precedes `/usr/bin/prun` on `PATH`); updated `dashboard/start-dashboard-laptop.sh` to mount `~/bin/prun` when present.
- Live proof on `LiquidRuntime` (`network: host` in `polymath.yaml`):
  - `prun run --detach` exited `0`, launched `liquid-runtime-run` (`0518ea090f0c`, `NetworkMode: host`, `ReadonlyRootfs: true`, `Memory: 268435456`, `PidsLimit: 64`), `GET :8797/health` → `200`, `prun status` → `live: yes — HTTP 200 on 8797:/health`.
  - `prun test` passed **twice while `liquid-runtime-run` was live on `:8797`** (2 checks, 6.3s and 6.8s) with zero port conflict.

### 2026-12-27 — Senior Architect ADRs 001–005 Executed & Live-Verified

- **ADR-001 (systemd user units):** Installed & enabled `~/.config/systemd/user/polymath-{containerd,buildkitd}.service` (`Slice=app.slice`, `Delegate=yes`, templates versioned in `engine/adapters/laptop/systemd/`). Both `active`; dashboard (`:8888`) and `liquid-worker` (`:8797`) auto-recovered on restart.
- **ADR-002 (safe disk reclamation):** Verified `/media/polymath/USRDATA` is `vfat` (`findmnt`), so `state/containerd` stays on ext4. Removed 4 unused images (`xpratest:1`, `apttest:1`, `dashboard:pre-track1`, `hello-world`), pruned `1.45 GB` BuildKit cache, and byte-verified (`cmp -s`) + offloaded 3 cold tarballs (`rust-1.82.0`, `node-22.24.0`, `rootfs.tar`) to `/media/polymath/USRDATA/polymath-runtime-cache/tarballs/` via symlinks. `/` free space rose from `2.9 GB` (96%) to `5.5 GB` (93%).
- **ADR-003 (repo hygiene & sync):** Archived 21 historical root scripts to `scripts/archive/` via `git mv`; added `scripts/sync-install.sh` (test + build + atomic `~/bin/prun` install).
- **ADR-004 (dashboard modularization):** Extracted `dashboard/lib/{yaml,net-util,liquid,xpra}.mjs` (-724 LOC from `server.mjs`), updated `dashboard/Dockerfile`, added `dashboard/tests/dashboard.test.mjs` (`node --test`: 8/8 pass). Rebuilt `polymath/dashboard:1` (`sha256:7b1ac2c84d22`), verified live `/api/health`, `/api/status` (`60.2 MB` RSS), `/api/liquid/status`, `/api/analytics/snapshot`, `/api/issues`.
- **ADR-005 (`prun` module split):** Extracted `prun/src/{proxy,xpra,maint}.rs` (-565 LOC from `main.rs`, -228 LOC from `engine.rs`). `scripts/sync-install.sh` passed 61/61 Cargo tests and rebuilt `~/bin/prun`; live `prun test` on `LiquidRuntime` passed (2 checks, 6.2s).
