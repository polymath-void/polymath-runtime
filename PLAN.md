# Polymath Runtime — PLAN

Status: Step 2 (plan review) DONE 2026-12-24 — all 10 decisions decided
(Made #13–#22, `docs/decisions.md`; PLAN.md §9 lists them). Build
AUTHORIZED by Shuvo 2026-12-24 ~04:00 ("হ্যাঁ শুরু কর") and in progress
from ~04:03 (MASTER + three agents running). Home:
`~/workspace/projects/polymath-docker/` (moved from `polymath-runtime/`,
2026-12-24 03:25). Build order: VM first, confirm portable, then transfer
to the laptop (his call 2026-12-24 03:24). Plan complete first, then
architecture, then build (his call 2026-12-24 03:25). Nothing is built
yet — the laptop never had a build, only the plan. Step 1 support
(2026-12-24 ~03:35, verified ~03:44): skills/ holds 3 downloaded skills
(docker, containerd, rust-clap-cli) + 2 authored in-house (linux-sandbox,
node-dashboard); agent roster defined in docs/decisions.md #11–#12,
agent files + AGENT.md written and verified.

Build progress (verified on disk 2026-12-24 ~05:14, operator): engine running — containerd 2.4.4 +
nerdctl 2.4.4 + crun 1.32 + CNI plugins v1.10.0 + buildkit v0.35.2, all
in `resources/runtime/`; nerdctl client + server both answer v2.4.4;
throwaway probe container exit 0 (`probe-ok`). Node `--version` proof
PASSED 2026-12-24 ~05:14 (operator, decision #29 error-recovery):
`v22.24.0`, exit 0, 91s start — the 60s timeout was too short, the
engine run path is NOT wedged; use 150s+ timeouts for container runs
on this VM. Image default user is `polymath` (inspect); `--user
polymath` run FAILS (exit 127, `libdl.so.2: Permission denied` —
re-verified 2026-12-24 06:18, same as 05:16): the image user cannot
execute anything in this sandbox; proof is as root only, no rebuild. Images built:
`polymath/runtime:base-bookworm` (f959f05a94c6, 43.1 MB; rootfs
assembled, `images/base/rootfs.tar` 113 MB present) and
`polymath/runtime:node-22` / `node-22.24.0` (195c6fd79cb7, 134 MB).
`prun` REVIEWED + APPROVED by MASTER 2026-12-24 ~05:05 (review gate
#25) and ACTIVATED at `~/bin/prun` (release 0.1.0, 2,056,864 bytes,
`--version` exit 0): 7 commands (run/build/test/clean/prune/status/
config); `cargo test --offline` 38 passed — 23 unit re-run by MASTER, 0
failed; 15 integration re-run by the operator ~05:15: 15 passed, 0
failed, 36.42s, live container test included; `status` + `run --dry-run`
re-run by MASTER on the hub fixture, exit 0. Milestones since ~05:55: **Hub LIVE 2026-12-24 ~06:09** (real clone,
container podconnect-hub-run, :3000 http=200, real page; npm ci ~10
min; dev mode; GEMINI_API_KEY not configured — Hub's own warning).
**Rust image built + proven ~06:17** (polymath/runtime:rust-1.82.0 +
rust-1.82, 28fee7b94ce9, 673 MB; cargo 1.82.0 + rustc 1.82.0, proof
exit 0 — decision #27's hold fulfilled). **prun test (Hub smoke)
PASSED ~06:24** (2 checks, 190.8s, exit 0 — clean-container vite
build; the http_200 check's 200 came from the live Hub on :3000, the
test's own serve container cannot bind the same port while live holds
it — the build is the verified part). prun fixes since approval:
copy_from_out now tar --exclude (mountpoint dir), test deps
read-write (vite .vite-temp), detach no --rm (nerdctl rejects -d +
--rm); 38/38 tests re-verified, release rebuilt, ~/bin/prun
reinstalled by rename (live Hub untouched). **fb-cli pilot PASSED
2026-12-24 ~08:43** (operator, direct — no agent, runtime lane
#27 hold): standard pattern applied (cargo vendor 221 crates +
rust-toolchain.toml pin 1.99.1 + multiplexing=false/timeout=60/
low-speed-limit=102400/retry=3 in the image ENV); rust-1.99.1 image
built + proven with gcc (7fed4a598a0e, 909 MB; cargo 1.99.1, cc
12.2.0); `prun run` exit 0 (vendor offline release build compiled,
`./target/release/fb-cli --help` prints the full CLI); `prun test`
exit 0 (2 checks, 212.8s — 87 tests: lib 39, analyze 9, delegate
10, discover 5, graph_mock 14, lanes 5, validation 5). The test
failed twice first (exit 5, analyze, no visible output) — root cause
was a prun sandbox defect, NOT fb-cli: with --read-only the /tmp
tmpfs mounts noexec (nerdctl/containerd default; an explicit
--mount tmpfs keeps noexec), so the test stub script written to
/tmp failed EACCES. Fix in prun engine.rs run_argv: TMPDIR=/app/.tmp
(work volume, exec-allowed) + `mkdir -p /app/.tmp` in the chain;
prun's own suite re-verified 38/38 (incl. new TMPDIR assertions),
release rebuilt, ~/bin/prun reinstalled. MASTER review under gate
#25: APPROVED 2026-12-24 ~08:46 (reviewer verified on disk — fix in
source, binary rebuilt, prun suite 38/38 re-run by the reviewer,
pilot logs 87/87; activation at ~/bin/prun stands). Open: gantry live test blocked (no source on VM);
ephemeral_db unimplemented; laptop adapters not yet written;
service_argv has the same -d/--rm conflict (services unproven,
needs lifecycle design); prun test prints only the container's
stderr, never the test binaries' stdout (observability gap — the
fb-cli failure detail was invisible until a manual --nocapture run);
proper-base follow-up for the rust image (stock bookworm-slim or
rust:1-bookworm, drop the 50 vendored gcc .debs). Dashboard: code
`dashboard/server.mjs` 914 lines, image `polymath/dashboard:1`
(229d75890edf, 134 MB) built ~05:05 with CMD `node server.mjs` (the
04:44 fix); builder finished 05:11. **Dashboard LIVE on the VM
2026-12-24 ~05:55 (Shuvo's order: "VM-এ run করানো, fix করো" — launched
on his direct order):** container 617e73d3cee6 Up, image
polymath/dashboard:1, CMD `node server.mjs`, /api/health 200
`{"ok":true,"service":"polymath-dashboard","port":8888}`, /api/status
200 (nerdctl_ok:true, v2.4.4, 6 images, 1 container, dashboard RSS
58.3 MB). Fix: `start-dashboard.sh --container` now passes `--user
root` (VM-only; as the polymath user the dashboard container exited
127 — the same cause: the polymath user cannot execute anything in
this sandbox, `node --version` as polymath also exits 127,
re-verified 2026-12-24 06:18). Balloon pulled
first (Available 291 MB → 6,072 MB). The dead 04:44 container was
removed by the script (`rm -f`). Blemishes (not blocking, need a
server.mjs fix later): /api/status reports `containerd_running:false`
(the check is wrong inside the container; nerdctl answers fine) and
the disk `df` fails (`/home/hatch` doesn't exist in the container).
The 04:44 container (`polymath-dashboard`,
from `polymath/runtime:node-22.24.0`) exited (1) one second after
start, logs: `executable path not specified` (no command was given to
the run; the image carries no default CMD). Remaining: integration review, gantry pilot, portability proof,
laptop transfer. Rule (Shuvo, 2026-12-24): after every milestone, PLAN.md
is updated with that milestone's completed work — the record lives in
the plan, not only in chat.

**Laptop build — steps 3–6 COMPLETE + MASTER-APPROVED 2026-12-25 ~03:13 (review gate #25).** Engine up (containerd 2.4.4, buildkitd, nerdctl.sh wrapper); base-bookworm a3c1b090f950 (proper minbase, dpkg 92, CA 285); node-22 39c68be6035f (node v22.24.0, npm 10.9.9); rust-1.82.0 305a29a60133 + rust-1.99.1 008afca75031 (gcc 12.2.0, cargo/rustc pinned). **prun ACTIVATED at ~/bin/prun on the laptop** (release 0.1.0, 2,060,808 bytes, `prun --version` exit 0; ~/bin on login PATH via ~/.profile): 41/41 tests (26 unit + 15 integration, re-run by the reviewer on the host), `prun --project ~/prun-verify test` passes (2 checks, 0.9s). **Three divergences APPROVED:** (1) apt-sources in the laptop base (a proper minbase ships them, like stock bookworm-slim; the VM base is the broken one); (2) apt-based Dockerfile.laptop for rust (standard, like rust:1-bookworm; the VM vendored .debs patched a broken base) — follow-up: pin gcc=4:12.2.0-3 for strict reproducibility; (3) laptop prun runs containers as root + dedicated cgroup parent (root in userns maps to the polymath user on the host, not host root; the dedicated parent app.slice/polymath-runtime fixes memory delegation and cgroup-parent stability). Disk: / 6.6 GB free (91%). **Step 7 — COMPLETE + MASTER-APPROVED 2026-12-25 ~06:17 (review gate #25).** Dashboard + Hub both verified running on the laptop. prun host-network + restart fix: laptop default flipped to `--network host` (decision #31, revises #18), `sandbox.restart` config added (default `no`, decision #32). Tests 53 passed, 0 failed (38 unit + 15 integration). New prun binary 2,066,896 bytes, v0.1.0, ACTIVATED at ~/bin/prun on the laptop. Hub verified via the new prun: container Up, :3000 HTTP 200, title "PodConnect Hub AI", `--restart always`, host networking. Dashboard: script got `--restart=unless-stopped`, container recreated (1081c8311247) Up, /api/health 200. Hub container remade via ~/bin/prun (64732d7e8ad4) Up, :3000 200. Activation bug found + fixed: ~/bin/prun could not find nerdctl until `POLYMATH_HOME="$HOME/polymath-runtime"` was added to laptop ~/.profile (line 33) — find_home() walks up from the exe path, and ~/bin/ is not under the project. Hub fixture memory 512→2048 MB (Vite build needs >512MB; approved as evidence-based). Full report: laptop ~/polymath-runtime/prun-host-network-report.md.

**Laptop container install — COMPLETE 2026-12-26 ~00:02 (review gate #25, coordinator report).** Shuvo approved the plan 2026-12-25 ~22:47 ("laptop a install er plan approved") and chose Road 2 (transfer small source files, rebuild on the laptop; do NOT copy the VM binary, do NOT transfer the 2.0 GB image tarballs). docker-demo SKIPPED on his order ("Demo bad diye") — it is a test app, VM-only. All 4 phases done: **Phase 0** new prun on the laptop (15 files, sha256 match; cargo exit 0; binary 2,077,136 B → `~/bin/prun`, 0.1.0, `--app` present, mask verified). **Phase 1** new GUI dashboard (7 files, sha256 match; server.mjs 1,644 lines; image `polymath/dashboard:1` id `21ffecfbd2b2` rebuilt on the laptop; container `e64d0a66b1b6` Up, :8888, `--restart=unless-stopped`; old dashboard container removed; `/api/health` → 200). **Phase 2** neofetch + jq apps (images `polymath/apps/neofetch:1` fc785c9f006f, `polymath/apps/jq:1` fe54a9ba353e; both verified: neofetch real output exit 0, jq 1.6 pipe test → 1). **Phase 3** nginx (image `nginx:latest` d7651a0bea49 pulled fresh; first Restarting loop on `:80 bind Permission denied` — rootless Docker + `ip_unprivileged_port_start=1024`; fixed 2026-12-26 ~00:02 with sudo sysctl `net.ipv4.ip_unprivileged_port_start=0`, persisted in `/etc/sysctl.d/99-unprivileged-ports.conf`; container `14685d5f63d8` Up, :80 → 200 "Welcome to nginx!"). Hub untouched (:3000 → 200). Disk / 15G free. Full report: `docs/laptop-install-report.md`. User manual: `docs/docker-container-manual.md` (synced to the laptop). **Open follow-ups (NOT marked complete):** backport the laptop's 3 prun fixes + Dockerfile fix to the VM (VM prun still old); nginx-demo has no restart policy; the GUI is built + verified but NOT activated as the container-hosted service (activation is a separate gate #25 step); package-install Phases 2–5 not started.

**.deb follow-ups — DONE 2026-12-27 ~06:30 (review gate #25, .deb follow-ups agent, VM only).** Five items, each verified on disk or in a test-tag image. Production images, the production containers and the .deb file itself were NOT touched (the .deb on disk, built 2026-12-26 10:52, predates items 1–2 — a future .deb rebuild picks them up). **(1) `packaging/build.sh` cargo step:** it ran `cargo build --manifest-path` from the caller's cwd, so rustup never applied `prun/rust-toolchain.toml` (1.99.1 pin). Fixed to `(cd "$ROOT/prun" && cargo build --release --offline --locked)`. Verified: the step run from /tmp rebuilt prun, `prun --version` → `prun 0.1.1`. (Note: default `stable` currently IS 1.99.1, so the bug was latent, not active — the fix makes the pin deterministic.) **(2) Firefox CMD:** `apps/firefox/Dockerfile` now ends with `CMD ["/usr/local/bin/start-firefox.sh"]` (execs `firefox-esr`). Entry point verified against the real bookworm package (firefox-esr 140.12.0esr-1~deb12u1: `/usr/bin/firefox-esr` → `../lib/firefox-esr/firefox-esr`). No firefox image rebuild on the VM (apt-in-build is 407-blocked here; the image builds on the laptop). **(3) Dashboard jq/neofetch backport:** `dashboard/Dockerfile` now names jq + neofetch as part of the debs closure (O-L3 tiles); `dashboard/debs/` already held them (28 files). Verified two ways: production `polymath/dashboard:1` already runs `jq-1.6` / `neofetch 7.1.0`, AND a fresh test-tag rebuild from the current Dockerfile (`polymath/dashboard:deb-followup-test`, sha256:41cada6f…) runs `jq-1.6`, `neofetch 7.1.0`, git 2.39.5, curl 7.88.1, node v22.24.0. Production `:1` untouched. **(4) Node dpkg-db rebuild:** old `polymath/runtime:node-22.24.0` had NO `/var/lib/dpkg/status` (`dpkg -l` = 0 lines) because it was built 2026-12-24 from the old minbase. `images/node/Dockerfile` now (a) installs xz-utils from a host-downloaded .deb first — stock slim ships tar but no xz binary, so the first rebuild failed on `tar -xJf` with exit 2 (`.deb` SHA256-verified, pin in `images/versions.yaml`, `images/node/debs/`); (b) asserts the db with `RUN test -s /var/lib/dpkg/status && dpkg -l | grep -q '^ii'`; (c) creates the `polymath` user (uid 1000) — the stock base has none, so the first rebuilt image could not even be created (`no users found`; proven with a trivial image) — and restores `WORKDIR /home/polymath`. Verified in test-tag image `polymath/runtime:node-22.24.0-dpkgtest` (sha256:94c2ab3a…): `dpkg -l` = 89 installed, xz-utils 5.4.1-1+deb12u1, node v22.24.0 / npm 10.9.9, `dpkg -i` of the jq closure WITHOUT `--force-depends` succeeds and `jq` works. The `--force-depends` workaround in the dashboard Dockerfile stays as a fallback (not removed). Production `node-22.24.0` tag NOT replaced — promotion is a separate decision. **(5) This entry is the PLAN.md marking.** Verified on disk for `docs/linux-package-design.md` §8: (1) `prun/Cargo.toml` 0.1.1 + `desktop`/`display` commands in `prun/src/cli.rs`; (2) `POLYMATH_STATE_DIR` honoured in `start-engine.sh` / `start-buildkit.sh` / `nerdctl.sh`; (3) the built .deb's `nerdctl.toml` has `cni_path = "/usr/lib/polymath-runtime/resources/runtime/cni/bin"`; (4) `dashboard/start-dashboard-laptop.sh` in repo; (5) Firefox rewire source changes in place (Dockerfile: firefox-esr only, no xpra; `start.sh` plain `exec firefox-esr`) — the live re-proof (xpra info + screenshot) was laptop-side, not re-verified here; (6) icon + `.desktop` + `polymath-desktop` shim inside the built .deb; (7) decision #54 recorded in `docs/decisions.md` (:244). **Open follow-ups from the 2026-12-26 entry, updated:** the "Dockerfile fix" half of item (a) is now done (items 3–4 above); the "3 prun fixes" half is NOT done and was NOT in this job's scope (prun source untouched). Still open, unchanged: nginx-demo restart policy; GUI built + verified but NOT activated; package-install Phases 2–5 not started. **Prod-stack note:** at ~05:09 the VM prod stack was DOWN (curl 000 on :8888/:80/:3002/:10000; dashboard container Created, xpra Restarting) — the task context said UP; prod was not touched by this job.

**Future work — prun phased network (DEFERRED, saved 2026-12-25 on Shuvo's order).** The laptop prun default is `--network host` (2026-12-25 fix) so dependency installs get network access, but that gives up runtime network isolation by default (decision #18's "internal-only" intent). The proper fix, for a later implementation, is a phased split: install in a short-lived container with host networking (populates the deps volume), then run the service in a separate container with the fixture's network policy (`none` for internal-only, `host` for port-publishing). Full plan: `docs/prun-phased-network.md`. Implement when runtime isolation matters (untrusted / third-party projects) or when Shuvo asks — not for purity.

## 1. Problem (measured, not guessed)

Projects keep their own runtime data inside the project folder, each in its own way.
Measured 2026-12-24 on the laptop (`du`):

- PodConnect-Hub: source `src` 936 KB, `node_modules` 507 MB (~500x).
- agentport-mcp/rust: real code `crates` 148 KB, `target/` 552 MB (~3700x).
- Laptop totals: `node_modules` 768 MB, Rust `target/` 2.1 GB, `.cache` 3.5 GB.
- VM: fb-cli `target/debug` alone 3.8 GB.
- Laptop home 41 GB total; the code itself is a small fraction of it.

Result: ~100 small projects, ~37 GB of disk — almost all of it runtime data,
not code. Every project rebuilds and re-stores its own runtime.

## 2. Goal

**A project folder holds source code only. Nothing else. Ever.**

All build files, runtimes, dependencies and build outputs live in Docker.
A project uses Docker to build its own runtime, from its own requirements.

## 3. Architecture — four layers

### L0 — The system carries its own runtime (Universal / Unified)

The system does NOT depend on the host Linux having Docker, or on any
particular Linux. It ships its own container engine as static binaries
that live in the workspace (they survive VM restarts — verified: the old
stack's `nerdctl` 32.6 MB and `crun` 3.8 MB static binaries already sit
in the workspace). The host provides only a Linux kernel; everything
above it is ours.

- **One engine everywhere:** containerd + nerdctl + crun, the same on the
  VM and the laptop. No dockerd on one machine and nerdctl on the other —
  one engine, one behaviour, one set of images. (The laptop's `apt
  install docker.io` is therefore NOT the path any more — the laptop gets
  the same bundled engine. Decided 2026-12-24 (decision #21.)
- **Host adapters, same interface:** the engine adapts to what the host
  allows, but `prun`, the dashboard and `polymath.yaml` stay identical.
  Sandbox adapter (this VM): host networking, native snapshotter, no
  cgroup limits, crun wrapper — the old stack's proven workarounds,
  now the standard adapter, not a special case. Plain-Linux adapter
  (laptop, real Linux): bridge networking, cgroup limits enforced,
  `docker exec`-style debugging available.
- **Images are OCI-standard**, so they run on any OCI engine — the
  portability proof (§13) works because the format is standard, not
  because the hosts match.
- **Missing components are installed as part of the system** (his call
  2026-12-24 03:26): nerdctl, containerd, crun, CNI/network pieces —
  whatever the runtime needs, we provide it. Nothing is left to the
  host's package manager.
- Docker is the only runtime manager on the machine. No per-project
  toolchains installed on the host (no nvm, no rustup-per-project, no
  venvs in projects).

### L1 — Runtime store: versioned images, built by us, shared by all projects

One image per language + version, built once, reused by every project:

- `polymath/runtime:node-22`, `node-20`, `python-3.12`, `rust-1.82`,
  `rust-1.84`, `go-1.23`, `jdk-21`, ...
- **Self-built, not downloaded.** No prebuilt language images from Docker
  Hub. Our images are built by our own Dockerfiles, in our own way, so the
  whole architecture stays under our control. The only external inputs are
  a minimal OS rootfs and the toolchains' official release tarballs
  (nodejs.org, python.org, rustup, go.dev, Adoptium), each pinned by exact
  version and checksum. Nothing is pulled from Docker Hub at run time.
- Images live in the engine's storage on each machine — never in a
  project folder. (Our own local registry is future scope — decision
  #15 — not built now; transfer between machines is `docker save` tar
  over Tailscale.)
- **Build rule:** the runner checks local images first. If the exact
  version is missing, it builds it from our Dockerfile (or, once our
  registry exists, pulls it from there). Never silently substitutes a
  different major version — if the exact version cannot be provided, it
  fails with a clear message.

### L2 — Project manifest: requirements, not files

The runner reads the version the project already declares — no new version
files needed (verified 2026-12-24: no `.nvmrc` / `rust-toolchain.toml` exists
in any project; requirements live inside existing manifests):

- `package.json` → `engines.node` (PodConnect-Hub already declares `>=22.5.0`)
- `Cargo.toml` → `rust-version` + `edition` (gantry-cockpit: 1.82 / 2021;
  IDM: edition 2024; fb-cli: edition 2021)
- `go.mod` → `go` directive; `requirements.txt` / `pyproject.toml` → Python
- One small file per project, `polymath.yaml`, holds only what manifests
  cannot: build command, run command, ports, attached services
  (postgres/redis as separate containers, data in volumes).

What a project folder contains after this: source, its manifests
(`package.json` / `Cargo.toml` / ...), `polymath.yaml`, `.gitignore`, README.
No `node_modules`, no `target/`, no `.venv`, no `dist/`, no `build/`.

### L3 — Runner `prun`: one command, same on laptop and VM

A small CLI (proposed: Rust — matches fb-cli and agentport-mcp, one static
binary, no runtime of its own):

- `prun run` — read requirements → resolve runtime image (pull/build if
  missing) → mount source read-only → install deps into a named volume →
  build → run. Build outputs also go to the volume, never to the project.
- `prun build` — build only, output to the volume.
- `prun test` — test mode (§12): throwaway container, linked runtime,
  live environment untouched.
- `prun clean` — drop this project's volumes (deps + outputs). Source untouched.
- `prun prune` — drop volumes unused for N days (default 30). Disk guard.
- `prun status` — per project: runtime version, image present/missing, volume
  size, last run.

### Sandbox — every project in its own box

Because we build the images ourselves, we control the sandbox too. Each
project runs in its own container with its own limits, declared in
`polymath.yaml` — no project can take another project's resources or see
another project's network:

- **Runtime:** its own image (one language + version per project, or one
  image per service inside a multi-service project).
- **Resources:** CPU limit, memory limit, process limit, disk quota on its
  volumes. Defaults to be decided (§9).
- **Network:** per project — none (fully offline), internal-only (talks to
  its own services, e.g. its Postgres, nothing else), or full egress.
  No project reaches another project's ports by default.
- **Filesystem:** root filesystem read-only; only its named volumes are
  writable; source mounted read-only. No privileged containers; unneeded
  capabilities dropped.
- **Enforcement (verified 2026-12-24):** the laptop runs cgroup v2 with
  cpu, memory, io and pids controllers live, so all of the above is
  actually enforceable there. On the VM it is NOT — the VM's cgroup
  hierarchy has zero controllers, so limits are recorded but not
  enforced. The laptop is therefore the enforcement host; the VM stays a
  preview host.

Dependency volumes are keyed by lockfile hash (`package-lock.json`,
`Cargo.lock`). Two projects with the same lockfile share one volume.
A lockfile change builds a new volume; the old one is pruned later.

## 4. Example flow — PodConnect-Hub (pilot)

1. `prun run` in `Projects/PodConnect-Hub`.
2. Reads `engines.node >=22.5.0` → resolves `polymath/runtime:node-22`.
3. Image missing locally → pulls it (first time only).
4. Mounts source read-only, creates volume `hub-deps-<lockfile-hash>`,
   runs `npm ci` into the volume, `vite build` into the volume,
   `tsx server.ts` from the volume. Port mapped to host.
5. Project folder on disk after: ~2 MB source. Before: 512 MB.

## 5. Disk math — before vs after

| | Before (measured) | After (design) |
|---|---|---|
| PodConnect-Hub folder | 512 MB | ~2 MB source |
| agentport-mcp/rust | 553 MB | ~200 KB source |
| fb-cli (VM) | 3.8 GB target | source only |
| Shared runtime images | — | ~3–4 GB once |
| Per-project dep volumes | — | only what projects actually need, deduped by lockfile, prunable |

Dep volumes still use disk — the saving is dedup and location, not magic.
53 projects' dep volumes will not all fit in 17 GB free; `prun prune` is the
guard, and cold projects rebuild on demand.

## 6. What stays out of Docker images

- Databases (Postgres/Redis): separate containers, data in named volumes.
- Secrets/credentials: never baked into images. Mounted at run time only.
- AI models (`~/models`, 6.9 GB): stay on the host, mounted read-only when a
  project needs them.
- The Rust toolchain itself (`.rustup`, 769 MB): lives inside the Rust runtime
  image, not on the host.

## 7. Honest limits

- First pull/build downloads ~3–4 GB; on the laptop's 2-core CPU a cold build
  of the base image takes 10–20 min. Cached rebuilds are seconds.
- Self-built means we own updates: a new toolchain version only arrives
  when we rebuild our image for it — no automatic upstream patches.
- Sandbox limits are enforced on the laptop only (cgroup v2 with cpu,
  memory, io and pids controllers, verified 2026-12-24). On the VM they
  are recorded but not enforceable (zero cgroup controllers there).
- `prun run` on a cold project is slower than running locally — it installs
  deps first. Warm runs are fast (volume reuse).
- Docker daemon must be running. Laptop: systemd; VM: containerd already.
- Network needed for the first pull of a version. After that, fully offline.
- Disk headroom: ~8–10 GB for images + warm dep volumes. Laptop free is
  17 GB after the 2026-12-24 cleanup — fits, with prune as the guard.

## 8. Build order (7-step method)

1. Plan — this document. In progress 2026-12-24; home is
   `~/workspace/projects/polymath-docker/` with evidence, sources,
   resources and decisions documented under `docs/`.
2. Review — Shuvo reviews this plan. Done 2026-12-24 — all 10 decisions
   decided (see §9; full record in `docs/decisions.md`).
3. Second idea — integrate his corrections into the plan.
4. Test the whole thing — pilot on PodConnect-Hub only, one project, measure
   real disk + real run time before touching anything else.
5. Scaffold — repo `polymath-void/polymath-runtime`, runner skeleton,
   base Dockerfile, `polymath.yaml` schema.
6. Implement — runner + runtime images + Hub pilot end to end.
   **Build host: VM first** (his call 2026-12-24 03:24) — build on the VM,
   confirm portable, then transfer to the laptop and set it up there.
   Prerequisite: restore the VM stack first (currently DOWN — see
   `docs/vm-state.md`).
7. Real-life test — Hub runs from Docker; then fb-cli (Rust),
   then gantry-cockpit. One project at a time, no bulk migration.

## 9. Decisions (step-2 review — all decided 2026-12-24)

Full record with Shuvo's exact words: `docs/decisions.md` (Made #13–#22).

1. Runner language: **Rust** — `prun` is built in Rust (static binary,
   clap CLI).
2. Manifest file: **`polymath.yaml`**, standard YAML, our own schema
   (build, run, ports, services, sandbox limits).
3. Transfer: **`docker save` tar over Tailscale**; registry kept as
   future scope, not built now.
4. Pilot order: **PodConnect-Hub → fb-cli → gantry-cockpit**.
5. Prune: **30 days**, with the rebuild guarantee — only volumes are
   pruned; source, lockfiles, `polymath.yaml` and Dockerfiles stay, and
   a cold project rebuilds on demand at the next run.
6. Sandbox defaults: **512 MB, 1 CPU, network internal-only**; override
   in `polymath.yaml`, or manually from the dashboard/GUI or the CLI —
   all three write the same file.
7. Dashboard: **container from day one**, on our own self-built node
   runtime image; port 8888 proposed.
8. Test file: **separate `polymath.test.yaml`** next to `polymath.yaml`.
9. Universal engine: **containerd + nerdctl + crun on EVERY host** —
   laptop included, no `apt install docker.io`.
10. Engine binaries: **ship in the project** (e.g. `resources/runtime/`),
    versioned with the system.

## 10. Integration analysis — what to take from the Space Docker (2026-12-24)

Source: plain reading of `docker-live-projects/PLAN.md`, `README.md` and
`compose.yaml` (the Docker system built for the Space dashboard). No files
were copied, run or reused — this section is design analysis only. Reusing
any of that project's files needs Shuvo's explicit go-ahead first, because
those files carry executable code (same gate as that project's own plan §1).

### 10a. Take — proven patterns that belong in this design

1. **Pinned runtime image per service.** The old stack pins one image per
   service (a Node image for Hub, a Python image for the backend, and so
   on). This design does the same, except the version comes from the
   project's own declared requirement instead of being hand-written.
2. **Version-match rule.** The old stack learned the hard way that
   dependencies must be installed with the SAME runtime version that later
   runs the service (a mismatch between the version in the repo's
   Dockerfile and the version the deps were installed with forced a
   runtime change). The runner must therefore install dependencies
   inside the resolved runtime image, never on the host with whatever
   version happens to be there.
3. **One front door, one route per service.** A single reverse proxy in
   front, with a route per project, is the access pattern. Keep it. On
   the laptop (real Linux) the proxy can address containers directly;
   the host-port routing of the old stack was a VM workaround, not the
   pattern itself.
4. **Named volumes for stateful data.** The old stack keeps database data
   in a named volume because bind mounts could not take the ownership
   fix the database needed at first start. Same rule here: deps,
   outputs and service data live in named volumes, never as bind mounts
   into project folders.
5. **Live means curl-verified.** The old dashboard never shows a status
   it did not check with a real request. `prun status` and any dashboard
   follow the same rule: a project is "live" only if its health endpoint
   answers, not because the container was started.
6. **Auto-update watcher (design, not built yet there).** The old plan's
   watcher design — poll the repo, pull on a new commit, rebuild, health
   check, log — is the right shape for keeping projects current. Adopt
   the design; it still needs implementing here.
7. **Self-healing restore.** The old stack survives VM restarts because a
   restore routine re-applies the whole state from the workspace whenever
   a health check fails, guarded so only one copy runs. Adopt the same
   property: after any restart, the runtime must be rebuildable from the
   workspace alone, with no manual steps. (On the VM this matters most:
   the VM's root filesystem is wiped on every restart, while the
   workspace survives — so everything the system needs must live in the
   workspace, never under system paths.)
8. **Start one, measure, then add — and prune.** The old plan's resource
   discipline (one tiny service first, measured, then the next; regular
   pruning of unused images/volumes) is adopted as-is. The pilot order
   in §8 is this discipline.
9. **Dashboard reuse.** The existing Space dashboard (cards per project,
   search, live status) is the UI for this system too. Do not rebuild a
   dashboard; point its cards at the new runtime's routes once a project
   runs under it.

### 10b. Leave — VM sandbox workarounds, not part of this design

The old stack runs on containerd + a custom OCI runtime wrapper because
the VM sandbox blocks the calls plain Docker needs (network setup,
namespace joining, cgroup controllers, overlay mounts). None of that
belongs in the new system: the laptop is real Linux and plain Docker
works there (verified 2026-12-24: cgroup v2, overlay module, Docker in
apt). The sandbox workarounds stay on the VM only, and only for the old
stack. Likewise left behind: host-built directories bind-mounted into
containers (that IS the pattern this design removes), deps installed on
the host, and the old stack's proxy-token image import dance (an
egress-proxy workaround — plain pulls work on the laptop).

### 10c. Adapt — same shape, new content

- The old stack's per-service definitions (runtime, commands, ports,
  dependencies, attached services) become the template for
  `polymath.yaml`: same shape, but filled in from each project's own
  requirements instead of hand-written.
- The tailnet edge (laptop as reverse-proxy edge for phone access) stays
  as the access layer; the new runtime plugs in behind it, served
  through the same front door.
- Hub and Pitch stay the pilot projects (Hub first), as in §8 — the old
  stack already proved they run; the new runtime must prove they run
  from source-only folders.

### 10d. Latency

The old stack's fast path is a front-door proxy with local routing and
no extra hops — keep that, and keep health checks as real requests.
The slow path to exclude is polling: the old Space-to-VM status poll
was rejected for minute-scale latency, so `prun status` reads live
state directly instead of polling.

## 11. Dashboard & control system

Shuvo's call 2026-12-24: the dashboard GUI is Node.js (lightweight), served
by our own web server, reachable from phone and laptop browsers, with the
whole control system staying with us.

### 11a. What it is

A control plane for the Docker system — not a second project browser. The
existing Space dashboard stays the project browser (cards → open apps). The
new Node.js dashboard manages Docker. The two link to each other.

- **Stack:** Node.js, lightweight. No heavy framework: stdlib HTTP server
  + static vanilla-JS frontend, minimal dependencies. Target under 100 MB
  RAM. Node is already on the laptop via nvm (v22.23.4 and v24.24.0,
  verified 2026-12-24). Hosting: container from day one on our own node
  runtime image (decided 2026-12-24, decision #19 — a host Node process
  would be a host dependency, against the universal principle).
- **Access:** web server on the laptop, tailnet-only (same allowlist as
  the mini-server), reachable from phone and laptop browsers. Proposed
  port 8888 (8787/8443/3000/3001/8000/8080 are already in use). No public
  exposure. Owner-only.
- **State:** local, in the workspace (SQLite/JSON). No third-party control
  plane, no outside account, no data leaves the machine.

### 11b. Views

1. **Analysis dashboard** — the whole Docker system at a glance: every
   project, its runtime version, container state, live CPU/RAM/disk per
   project (Docker API + cgroup stats), image and volume sizes, health
   (curl-verified, never asserted), disk trend, and an issues list.
2. **Configuration dashboard** — edit `polymath.yaml` per project (runtime
   version, limits, network policy, ports, services) and global config
   (registry, defaults, prune policy). Changes are validated before they
   apply, and applying restarts only the affected containers.
3. **Per-resource maintenance** — separate config per resource type:
   images (rebuild, prune), volumes (prune, resize), networks,
   containers (start, stop, restart, logs), runtime versions (add a
   version → build its image).
4. **Live build logs** — streaming logs of image builds and container
   logs (server-sent events), per project, while they run.
5. **Runtime issue view** — what is inside a runtime (image layers,
   installed toolchain versions, outdated versions), failed health
   checks, OOM kills, disk pressure. This is the "analysis" view: if
   something is kept in the runtime, its problem shows here.

### 11c. Manual control first

Everything is a button. Nothing starts, stops, rebuilds or deletes without
his tap, unless he enables the auto-update watcher for that project
(opt-in per project). Long operations (builds, restarts) run through the
job-queue pattern proven by the Space dashboard: enqueue → a loop claims
→ result posted back. The new dashboard adopts that pattern (it does not
rebuild the queue — same shape, new control plane).

### 11d. Honest limits

- The dashboard itself costs ~50–100 MB RAM on the 2-core laptop.
- Live log streaming needs the daemon reachable. Laptop: direct. VM: via
  the existing mini-server/tunnel pattern, state only — the VM cannot
  enforce limits, so the dashboard marks VM entries "not enforceable".
- The dashboard manages Docker; it does not replace the Space dashboard.

## 12. Test mode — run a project without touching the live environment

Shuvo's call 2026-12-24: since we work on development, the architecture
needs a test mode. When working on a specific project, we run it in test
mode instead of hitting the live environment directly — and testing the
runtime must not need the Docker system set up.

### 12a. How it works

- **Test file.** Each project gets a `polymath.test.yaml` next to its
  `polymath.yaml`. It declares the test command (e.g. `cargo test`,
  `npm test`), fixtures/seed data, expected checks (exit code, output
  contains, HTTP 200 on a test port) and a timeout.
- **Link, don't rebuild.** Test mode reuses the main Docker's already-built
  runtime image and dependency volume, mounted read-only (linked in, not
  rebuilt, not re-installed). The test runs against the exact runtime the
  project will run on.
- **Isolation.** One throwaway container, destroyed after the run. Ephemeral
  volume for test outputs. Network none or internal-only. No published
  ports. No access to live databases — a test that needs a database gets
  an ephemeral test database, never the live one. Same sandbox limits as
  the project (or tighter).
- **No system setup needed.** Test mode needs only the Docker engine and
  the runtime image — no Caddy, no registry, no dashboard, no watcher, no
  compose stack. If the runtime image is missing, it builds just that one
  image (or, once our registry exists, pulls it from there) and nothing else.
- **Result.** Pass/fail + logs + duration, shown in the terminal and in
  the dashboard's live-log view. The container is gone after the run; the
  live environment is untouched.

### 12b. Default when a project has no test file

Smoke test: build + start + health check, then destroy. A project with no
tests still gets verified that it builds and answers.

### 12c. Grounded in the pilots (verified 2026-12-24)

- **fb-cli** has real tests: a `tests/` directory and `#[test]` markers in
  its source, so `cargo test` is its test command.
- **PodConnect-Hub has no test script** — its package.json has build,
  lint (`tsc --noEmit`) and start only. Test mode falls back to the smoke
  test for Hub until a test script is added.

### 12d. Honest limits

- Test mode still needs the Docker engine (one throwaway container) — what
  it skips is the whole system setup, not Docker itself.
- A test is only as good as its test file. The smoke default proves the
  project builds and answers; it does not prove its features work.

## 13. Portability — moving the whole system to another computer

Shuvo's question 2026-12-24: once Docker is set up and built, can it be
shifted to another computer? Yes — three routes, in order of preference.
(Verified the same day: Docker is not installed on the laptop yet, so
nothing exists to shift — this section is design, not a current state.)

### 13a. Route 1 — rebuild from the Dockerfile (preferred)

The project folder holds only source + `polymath.yaml` + lockfiles, so the
project itself is already portable: copy the folder to the new computer
and `prun run` resolves the runtime, builds the image from our Dockerfile
(or, once our registry exists, pulls it from there) and installs deps into a fresh volume
from the lockfile. Nothing else needs to move. This is the payoff of the
source-only design — the Dockerfile IS the portable artifact.

### 13b. Route 2 — save/load a built image as a file

`docker save` writes a built image to a tar file; copy the file (USB,
Tailscale/scp, any transfer) and `docker load` imports it on the other
machine. No rebuild, the image moves as-is. Sizes: a runtime image is
~1–4 GB on disk (measured 2026-12-24), so a full set of runtimes is a
few GB to copy.

### 13c. Route 3 — registry push/pull

Push the image to our own registry (laptop) and pull it on the other
machine over the tailnet. Same image, no file copying. Needs the registry
reachable from the new machine.

### 13d. What moves, what does not

- **Moves:** source + manifests (route 1), built images (routes 2–3),
  dependency volumes rebuild from lockfiles (no need to move them),
  database data only if the data itself must move (volume export, or the
  dashboard's backup action).
- **Does not move:** running containers (containers are throwaway — you
  move images, not containers), the engine's own state, and the VM's
  sandbox adapter (host networking, native snapshotter, crun wrapper —
  VM-specific; every host runs the same bundled containerd + nerdctl +
  crun engine, decision #21, only the host adapter differs).
- **Architecture caveat:** images are architecture-specific. The laptop
  is x86_64 (verified). A saved tar from x86_64 will not run on an ARM
  machine — route 1 (rebuild) fixes that, because our Dockerfiles build
  from source tarballs.
- **Phone:** Docker runs on computers, not on the phone. The phone
  controls the system through the dashboard over the tailnet; it does not
  host Docker.

## 14. Universal / Unified — one system, any Linux host

Shuvo's call 2026-12-24 03:26: the Docker must not depend on a particular
Linux. Make the whole thing Universal / Unified — it carries whatever it
needs to run, installs whatever is missing (nerdctl and the rest), and
works the same in the sandbox here, on the laptop, and on another
computer. Thought through 2026-12-24 03:26–03:27; this section is the
result.

### 14a. What "universal" means here

- **Self-contained engine.** The system ships containerd + nerdctl + crun
  as static binaries in the workspace. The host needs no Docker install,
  no package manager step, no particular distro. Verified pattern: the
  old stack's nerdctl (32.6 MB, statically linked Go) and crun (3.8 MB,
  statically linked) already live in the workspace and survive restarts.
- **Self-contained networking.** The system brings its own network setup
  per host: host networking where the sandbox blocks bridges, bridge
  networking on real Linux. The project never sees the difference — its
  ports and policies are declared once in `polymath.yaml`.
- **Self-contained images.** Our runtime images are built by our
  Dockerfiles from pinned official tarballs. No Docker Hub, no host
  toolchain, no per-host variation in what a runtime contains.
- **One interface.** `prun`, the dashboard, `polymath.yaml`,
  `polymath.test.yaml` — identical on every host. Only the adapter
  underneath changes.

### 14b. What it does NOT mean (honest limits)

- **Still needs a Linux kernel.** Namespaces and cgroups are kernel
  features. It does not run on Windows or macOS without a Linux machine
  or VM underneath, and it does not run on the phone as a host.
- **Host blocks stay host blocks.** The sandbox's blocks (no setns, no
  cgroup controllers, no overlay mounts) are facts about the host, not
  things a bundled binary removes. The sandbox adapter works around
  them; it does not defeat them.
- **One gap to close in the build phase:** the containerd binary itself
  does not live in the workspace yet (it was installed system-wide, which
  is why the restart wiped it). The build fetches a static containerd
  into the workspace, next to nerdctl and crun. Until then the engine
  is not fully self-contained.
- **Architecture still matters:** images are x86_64 (VM and laptop both).
  An ARM host rebuilds from the Dockerfiles (route 1, §13) — it cannot
  load an x86_64 saved image.

### 14c. How it is proven

- Build on the VM → confirm portable → transfer to the laptop (§13).
  The proof is the same system running on two different hosts with the
  same commands.
- The engine binaries are part of the project: they live in
  `resources/` (or a `runtime/` directory under this project) and are
  versioned with the system — a new machine gets them by copying the
  project, not by installing packages.
