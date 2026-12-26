# Scaffold design — Polymath Runtime

Author: Agent 1 — Architect. Date: 2026-12-24.
Status: design only. No code, no build, no install, no download was done
to produce this document.
Rests on: PLAN.md (§1–§14), docs/decisions.md Made #1–#22 (step-2 review
DONE 2026-12-24, build authorized ~04:00), docs/evidence.md.
Target repo: `polymath-void/polymath-runtime` (GitHub). Local project
home stays `~/workspace/projects/polymath-docker/`; the repo is created
from it at the git step (integration reviewer), not by this design.

## 0. Build-readiness verification

Checks run 2026-12-24 ~04:10 (file reads only — PLAN.md, decisions.md,
evidence.md, resources.md, vm-state.md, skills.md, sources.md, and a
plain read of `docker-live-projects/compose.yaml`):

| # | Check | Result |
|---|-------|--------|
| V1 | All 10 step-2 decisions decided, none open | PASS — decisions.md Made #13–#22, Open: none |
| V2 | Every PLAN §9 item matches a Made decision #13–#22 | PASS |
| V3 | Pilot order, prune rule, sandbox defaults, dashboard hosting, test file, engine, transfer path all decided | PASS — #13–#22 cover all of them |
| V4 | PLAN.md text matches the Made decisions everywhere | FAIL — 3 stale lines (G1, G2, G3 below) |
| V5 | Engine versions pinned to proven versions | PASS — nerdctl 2.4.4 + crun 1.32 match the old stack (evidence.md); containerd 2.4.4 is the newer patch of the same line the nerdctl-full 2.4.4 bundle ships (2.4.3) — see §5 |
| V6 | Phase-1 live check (MASTER ~04:04–04:05): RAM 6627 MB available, disk 139 GB free, stack DOWN, watchdogs dead, Rust toolchain present but not on PATH | NOTED — the build prerequisites in vm-state.md still apply; nothing in this design removes them |
| V7 | Skills for the build exist (docker, containerd, rust-clap-cli, linux-sandbox, node-dashboard) | PASS — skills.md, verified on disk ~03:44 |
| V8 | Base OS rootfs source specified anywhere | FAIL — G9 below (open design question, not a Shuvo question) |

### Gaps and contradictions

- **G1 — BLOCKING (doc). PLAN.md §11a vs decision #19.** §11a still
  says "Hosting: host process first (simplest — needs no Docker to
  start it); containerised on our own node runtime image later" and
  "Node is already on the laptop via nvm — no install needed for a
  host run". Decision #19 says the dashboard runs in a container from
  day one, because a host Node process is a host dependency. The
  dashboard-builder agent file was already corrected (MASTER phase 0);
  PLAN.md §11a was not. Fix: rewrite §11a hosting to container-first
  before the dashboard builder starts.
- **G2 — BLOCKING (doc). PLAN.md §13d vs decision #21.** §13d says "a
  real Linux computer uses plain Docker". Decision #21 says
  containerd + nerdctl + crun on EVERY host, no `apt install
  docker.io`. Fix: rewrite §13d to say a real Linux host uses the same
  bundled engine, with the plain-Linux adapter (§3 L0).
- **G3 — BLOCKING (doc). PLAN.md §3 L1 vs decision #15.** L1 says
  "Images live in our own local registry (on the laptop)". Decision
  #15 keeps the registry as future scope, not built now. §13 route 3
  (registry push/pull) must be marked future scope. Fix: rewrite L1 to
  say images live in the engine's storage on each machine until the
  registry exists; mark §13 route 3 "future scope (decision #15)".
- **G4 — non-blocking (wording). PLAN.md §7.** "Docker daemon must be
  running. Laptop: systemd; VM: containerd already." Wrong twice: there
  is no dockerd anywhere, and the VM's containerd is DOWN/wiped
  (evidence.md, 2026-12-24). Correct to: "The bundled engine
  (containerd) must be running — started from `resources/runtime/` on
  the VM, by systemd on the laptop."
- **G5 — non-blocking (wording). PLAN.md §10b / decisions.md #9.**
  The "Leave" parenthetical lists "(containerd/nerdctl/crun stack,
  host networking, bind-mounted build dirs, proxy-token imports)" as
  left behind, while decision #21 adopts those same three binaries as
  the universal engine. Reading adopted here: the three BINARIES are
  kept (decision #21, the later decision, governs); what is left behind
  is the old stack's VM-only ARRANGEMENT — forced host networking,
  bind-mounted build dirs, proxy-token image imports. One clarifying
  line in decisions.md #9 would remove the tension; no decision
  changes.
- **G6 — non-blocking (wording). PLAN.md §4 step 3.** "Image missing
  locally → pulls it (first time only)." Pulls from where? There is no
  registry yet (#15). Must read "builds it from our Dockerfile (or
  pulls it from our own registry once that exists)". L1's build rule
  already says this; §4 must match.
- **G7 — builder check, not a doc gap. Dashboard port 8888.**
  Decisions.md #19 records it "proposed (verified free); not
  separately confirmed". The only evidence is the 2026-12-24 laptop
  port check listing 22/8443/8787/6000/5562 — 8888's absence from that
  list. Re-verify 8888 is free on the laptop AND the VM at dashboard
  build time.
- **G8 — builder check. containerd 2.4.4 is dynamically linked**
  (glibc, per the upstream release notes pattern). The runtime-builder
  must verify it starts on the VM's libc (`nerdctl version` + a
  throwaway container — already a vm-state.md prerequisite) before
  declaring the engine self-contained.
- **G9 — open design question (for the runtime-builder, NOT Shuvo).
  Base OS rootfs.** PLAN.md allows "a minimal OS rootfs" as an external
  input but never names it or says where it comes from. Recommendation
  adopted in §2 below: Debian 12 (bookworm) slim rootfs, because every
  pilot toolchain tarball (Node linux-x64, Rust, Go, Python) is built
  against glibc — Alpine/musl would break them. Sourcing rule: build
  the rootfs with `debootstrap` from deb.debian.org, pinned to the
  bookworm release; if that proves impractical in the sandbox, the
  fallback is a one-time build-time fetch of the `debian:bookworm-slim`
  OCI image recorded by digest — that fetch is the single allowed base
  input, and no image is ever pulled at run time. The runtime-builder
  verifies the exact rootfs bytes + digest and records them in
  `images/versions.yaml` before building any runtime image. This is a
  builder verification step, not a plan change.

### Verdict

**Build-ready, subject to the three one-line PLAN.md corrections G1, G2,
G3.** Those three lines contradict Made decisions #19, #21 and #15; a
builder following PLAN.md literally would build the wrong thing (host
dashboard, plain Docker on the laptop, a registry that does not exist).
Everything else the build needs is decided, evidenced, or pinned in
this document. The corrections are for the master (doc consistency,
phase 0's job) — this agent does not edit PLAN.md, because the parent
task binds it to design + evidence only.

## 1. Repo layout — `polymath-void/polymath-runtime`

One repo, four parts (engine, images, runner, dashboard), plus the
design record. Nothing in the repo is a project folder: no project
source, no dep volumes, no built images, no secrets — those live in the
engine's storage or in the project folders the system manages.

```text
polymath-runtime/
├── README.md                  # what the system is, build order, links to PLAN.md
├── engine/
│   ├── engine-manifest.yaml   # §5: pinned engine versions + SHA256 — single source of truth
│   ├── fetch-engine.sh        # runtime-builder: downloads exactly what the manifest pins,
│   │                          # verifies every SHA256, extracts into resources/runtime/
│   ├── resources/
│   │   └── runtime/           # SHIPPED binaries (decision #22): containerd, nerdctl, crun,
│   │                          # CNI plugins, + their .sha256 files. Versioned with the system.
│   └── adapters/
│       ├── sandbox-vm/        # VM adapter: containerd config.toml (native snapshotter),
│       │                      # nerdctl.toml, crun wrapper (cgroup-manager=disabled,
│       │                      # --no-new-keyring), start/stop scripts, host networking
│       └── laptop/            # plain-Linux adapter: bridge networking, cgroup limits,
│                              # systemd unit for containerd, nerdctl.toml
├── images/
│   ├── versions.yaml          # per-language pinned toolchain versions + SHA256 (§2)
│   ├── base/
│   │   └── Dockerfile.base    # minimal OS rootfs + ca-certificates only (§2, G9)
│   ├── node/Dockerfile        # ARG NODE_VERSION / NODE_SHA256 → polymath/runtime:node-22
│   ├── rust/Dockerfile        # ARG RUST_VERSION → polymath/runtime:rust-1.82
│   ├── python/Dockerfile      # stub for a later language (not built in the pilot)
│   ├── go/Dockerfile          # stub for a later language
│   └── jdk/Dockerfile         # stub for a later language
├── prun/                      # Rust crate (§4): the CLI. One static binary, clap v4.
│   ├── Cargo.toml
│   ├── src/
│   │   ├── main.rs            # CLI entry, exit-code mapping
│   │   ├── cli.rs             # clap derive: subcommands, flags
│   │   ├── config.rs          # polymath.yaml / polymath.test.yaml parsing + validation
│   │   ├── resolve.rs         # manifest → runtime version → image tag (never substitutes)
│   │   ├── engine.rs          # nerdctl/containerd calls, adapter selection
│   │   ├── volumes.rs         # lockfile-hash volume naming, prune/clean
│   │   └── status.rs          # curl-verified live status
│   └── tests/                 # assert_cmd CLI tests (rust-clap-cli skill)
├── dashboard/                 # Node.js control plane (§11, container from day one, #19)
│   ├── server.mjs             # stdlib HTTP only, no dependencies
│   ├── public/                # static vanilla-JS frontend
│   └── Dockerfile             # FROM polymath/runtime:node-22 — dashboard eats its own dogfood
├── examples/
│   ├── podconnect-hub/
│   │   ├── polymath.yaml      # §3 example (Hub)
│   │   └── polymath.test.yaml # smoke test (Hub has no test script — PLAN §12c)
│   └── fb-cli/
│       ├── polymath.yaml      # §3 example (fb-cli)
│       └── polymath.test.yaml # cargo test
├── scripts/
│   ├── restore.sh             # rebuild engine state from the workspace after a VM restart
│   │                          # (self-healing restore, PLAN §10a.7) — no manual steps
│   ├── build-images.sh        # builds every image in images/versions.yaml, in order
│   └── transfer.sh            # nerdctl save → scp over Tailscale → nerdctl load (§13, #15)
└── docs/
    ├── scaffold-design.md     # this file (copy kept with the repo)
    ├── decisions.md           # mirror of the project decisions record
    └── evidence.md            # mirror of the verified-facts record
```

Rules the layout enforces:

- Engine binaries live ONLY under `engine/resources/runtime/` and are
  versioned with the system (decision #22). Nothing under system paths
  (`/usr/local/bin`, `/etc`) is load-bearing — the VM root is wiped on
  every restart.
- `engine-manifest.yaml` and `images/versions.yaml` are the only places
  a version or checksum is written. Dockerfiles take them as build
  args; nothing hard-codes a version in two places.
- The dashboard's Dockerfile builds FROM our own node image — the
  dashboard never depends on a host Node install (#19).

## 2. Base Dockerfile design — self-built runtime images

### 2a. Principles (from PLAN.md L1 + decisions #2, #21)

1. **No Docker Hub at run time.** The only external inputs are the
   minimal OS rootfs (§0 G9) and official toolchain tarballs, each
   pinned by exact version + SHA256.
2. **One image per language + version.** Tag scheme:
   `polymath/runtime:<lang>-<major>` (the line a project declares,
   e.g. `node-22`) and `polymath/runtime:<lang>-<major>.<minor>.<patch>`
   (the exact pinned patch, e.g. `node-22.24.0`). `prun` resolves a
   project's declared requirement to the major tag, which always points
   at the exact pinned patch in `images/versions.yaml`. There is no
   `latest` tag, ever — a floating tag would silently substitute a
   version, which the L1 build rule forbids.
3. **Toolchain only, nothing else.** An image holds the toolchain +
   `ca-certificates` + a minimal shell. No project code, no deps, no
   build outputs — those go in named volumes at run time.
4. **Checksum verification happens INSIDE the Dockerfile.** Every
   `ADD` of a tarball is followed by `sha256sum -c` against the build
   arg; a mismatch fails the build. A bad tarball can never become an
   image.
5. **glibc base.** Debian 12 (bookworm) slim rootfs (see G9). All pilot
   toolchains are glibc builds; musl (Alpine) is excluded by design,
   not by accident.

### 2b. Base image (`images/base/Dockerfile.base`)

```dockerfile
# syntax=docker/dockerfile:1
# polymath/runtime:base-bookworm — the ONLY image that touches the OS rootfs.
# Built once; every language image is FROM this image, never FROM a Hub image.
ARG BASE_ROOTFS_DIGEST
FROM debian:bookworm-slim@${BASE_ROOTFS_DIGEST}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 polymath
USER polymath
WORKDIR /home/polymath
```

Notes: `BASE_ROOTFS_DIGEST` is the pinned digest of the bookworm-slim
rootfs, recorded in `images/versions.yaml` by the runtime-builder when
G9 is closed (see §0 G9). `apt-get` runs ONLY here, at image-build
time, to install `ca-certificates`; no package manager runs inside a
project container. The `polymath` user (uid 1000) is the run user —
containers never run as root.

### 2c. Language image pattern (Node shown; Rust/Python/Go/JDK follow it)

```dockerfile
# syntax=docker/dockerfile:1
# polymath/runtime:node-22.24.0 — Node 22.24.0 (LTS "Jod", EOL 2027-04-30)
# Source: https://nodejs.org/dist/v22.24.0/ (official dist, SHASUMS256.txt)
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
ARG NODE_URL=https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz
FROM polymath/runtime:base-bookworm
USER root
RUN curl -fsSL -o /tmp/node.tar.xz "${NODE_URL}" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 \
 && rm /tmp/node.tar.xz \
 && ln -s /opt/node/bin/node /usr/local/bin/node \
 && ln -s /opt/node/bin/npm /usr/local/bin/npm \
 && ln -s /opt/node/bin/npx /usr/local/bin/npx \
 && node --version && npm --version
ENV PATH=/opt/node/bin:$PATH
USER polymath
```

Rules for every language Dockerfile:

- `ARG` defaults come from `images/versions.yaml`; the build script
  passes them explicitly (`nerdctl build --build-arg ...`) so a stale
  default can never silently win.
- The tarball is downloaded INSIDE the build (the build host has the
  egress proxy), verified, extracted, and deleted in the SAME layer —
  the tarball never lands in the final image.
- The last `RUN` prints the toolchain version (`node --version`); the
  build log is the proof the image contains what was pinned.
- Rust: toolchain is the standalone `rust-1.82.0-x86_64-unknown-linux-gnu`
  tarball from `static.rust-lang.org/dist/` (rustup dist), NOT a
  `rustup toolchain install` (which would download at build time
  without a pinned checksum file in our manifest). Version pinned:
  **1.82.0** (gantry-cockpit declares `rust-version 1.82`; 1.82.0 is
  the .0 of that line). Checksum: the runtime-builder records it from
  the official `.sha256` file at fetch time — NOT verified by this
  design, and it must be verified before the rust image builds.
- Python/Go/JDK: same pattern, versions pinned in `images/versions.yaml`
  when a project first needs them. No language image is built before a
  project declares it.

### 2d. Pinned toolchain versions for the pilot

| Image tag | Toolchain | Version | SHA256 (verified) | Source |
|---|---|---|---|---|
| `polymath/runtime:node-22` / `node-22.24.0` | Node.js (LTS "Jod") | 22.24.0 | `d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2` (linux-x64 tar.xz) | https://nodejs.org/dist/v22.24.0/SHASUMS256.txt |
| `polymath/runtime:rust-1.82` / `rust-1.82.0` | Rust | 1.82.0 | UNVERIFIED — runtime-builder records from static.rust-lang.org at fetch | https://static.rust-lang.org/dist/ |

Why Node 22.24.0: it is the newest 22.x (Dec 7/9 2026 security release,
14 CVEs fixed, npm 10.9.9) and satisfies Hub's `engines.node >=22.5.0`.
Note for the record: Node 22 reaches end of life 2027-04-30, so a
`node-24` (24.24.0) or `node-26` image will be needed before then —
that is a scheduled follow-up, not a pilot blocker and not a Shuvo
question (Hub declares `>=22.5.0`, so 22 is correct for the pilot).

## 3. `polymath.yaml` schema — standard YAML, our schema (#14)

Standard YAML 1.2, parsed by a real YAML parser (Rust `serde_yaml`).
Unknown top-level keys are an ERROR (fail closed — a typo must never be
silently ignored). All paths are relative to the project folder.
Secrets are NEVER in this file — `env_file` points at a file outside
the repo, or the dashboard injects them at run time.

```yaml
version: 1                    # schema version. Required. Only "1" exists.
project: podconnect-hub       # Required. Defaults to the folder name if omitted.

runtime:
  language: node              # Required. node | rust | python | go | jdk
  version: ">=22.5.0"         # Optional. Fallback ONLY if the project's own manifest
                              # declares no version. If BOTH the manifest and this field
                              # declare a version and they disagree, prun FAILS (no silent
                              # substitution — PLAN L1 build rule).
  image: polymath/runtime:node-22   # Optional. Default is polymath/runtime:<language>-<major>
                              # resolved from the manifest requirement. Set only to pin
                              # an exact patch tag.

install:
  command: "npm ci"           # Optional. Dep install into the named volume.
                              # Omit for Rust (cargo build fetches deps itself).

build:
  command: "npm run build"    # Required for run (a project that only runs needs no build
                              # step — then omit the whole build block).
  workdir: /app               # Optional, default /app (the mounted source, read-only;
                              # outputs go to the volume, never here).

run:
  command: "npm start"        # Required. The process that serves the project.
  workdir: /app               # Optional, default /app.

ports:                        # Optional. Empty = no published ports.
  - container: 3000           # port inside the container
    host: 3000                # port on the host (laptop/bridge adapter)
    protocol: tcp             # tcp | udp, default tcp
    publish: true             # false = container-only (service-to-service)

services:                     # Optional. Attached services as separate containers.
  - name: hub-db              # data in a named volume, never a bind mount
    image: postgres:16        # EXTERNAL service image, pinned by digest in production;
                              # the one place external images are allowed (PLAN §6).
                              # Language runtimes are never external (decision #2).
    volumes:
      - hub-db-data:/var/lib/postgresql/data
    env_file: .env.db         # secrets live here, never in this file

sandbox:                      # Optional. Defaults are decision #18.
  memory_mb: 512              # default 512
  cpu: 1.0                    # default 1.0 (1 CPU)
  pids: 256                   # default 256 processes
  disk_mb: null               # default null (no quota until the builder proves one works)
  network: internal-only      # default internal-only | none | full
  readonly_rootfs: true       # default true
  cap_drop: [NET_RAW, MKNOD] # default [NET_RAW, MKNOD] (old stack's proven set)

health:                       # Optional. How prun status / the dashboard prove "live".
  http:
    path: /                   # default /
    port: 3000                # default: first published port
  interval_s: 10              # default 10
  timeout_s: 5                # default 5

env_file: .env                # Optional. Run-time env, loaded from the project folder.
```

Resolution order (the rule `prun` implements, in this order):

1. Read the project's own manifest (`package.json` `engines.node`,
   `Cargo.toml` `rust-version`, `go.mod` `go`, `pyproject.toml`
   `requires-python`). That is the version of record.
2. If the manifest declares nothing, use `runtime.version` from this
   file. If neither declares, FAIL with "no runtime version declared".
3. Map the declared requirement to a major line (`>=22.5.0` → `node-22`;
   `1.82` → `rust-1.82`). Look up the exact pinned patch in
   `images/versions.yaml`.
4. If the exact image is present locally, use it. If missing, build it
   from our Dockerfile. Never substitute a different major. If the
   exact version cannot be provided, FAIL with a clear message.

### Example 1 — PodConnect-Hub (pilot #1)

Grounded in: `engines.node >=22.5.0` (evidence.md); `npm start`,
`PORT=3000`, `NODE_ENV=production` (docker-live-projects/compose.yaml,
plain read 2026-12-24); build script `npm run build` (evidence.md);
no test script (evidence.md — test file is smoke only).

```yaml
version: 1
project: podconnect-hub

runtime:
  language: node
  # version comes from package.json engines.node (>=22.5.0) -> node-22 (22.24.0)

install:
  command: "npm ci"

build:
  command: "npm run build"

run:
  command: "npm start"

ports:
  - container: 3000
    host: 3000

sandbox:
  memory_mb: 512
  cpu: 1.0
  network: internal-only

health:
  http:
    path: /
    port: 3000
```

Notes: Hub has NO `services` block in the pilot — its Postgres/Redis
belong to PodPitch, not Hub. The `sandbox` block here repeats the
defaults on purpose: the pilot file is the readable example every later
project copies. On the VM adapter (host networking) `host: 3000` is the
container's own port; on the laptop adapter (bridge) it is a published
mapping — same file, different adapter (§1).

### Example 2 — fb-cli (pilot #2)

Grounded in: edition 2021 (evidence.md); real tests in `tests/` +
`#[test]` markers, so `cargo test` is the test command (evidence.md,
PLAN §12c). Gap, stated plainly: fb-cli's `Cargo.toml` declares NO
`rust-version` (evidence.md lists only edition 2021), so the version
MUST come from `runtime.version` here until/unless the manifest gains
one — the runtime-builder verifies this against fb-cli's actual
`Cargo.toml` at pilot time.

```yaml
version: 1
project: fb-cli

runtime:
  language: rust
  version: "1.82"   # fallback: fb-cli declares no rust-version in Cargo.toml
                    # -> rust-1.82 (1.82.0). Same line as gantry-cockpit.

build:
  command: "cargo build --release"

run:
  command: "./target/release/fb-cli --help"
  # NOTE: fb-cli is a CLI, not a server. The pilot run proves the binary
  # builds and answers; there is no long-lived process and no port.
  # The runner-builder confirms the real entry command from fb-cli's
  # README at pilot time — this line is a placeholder with a stated
  # verification step, not a verified fact.

ports: []

sandbox:
  memory_mb: 512
  cpu: 1.0
  network: none   # a CLI build needs no network at run time; cargo fetch
                  # happens in the build step, inside the build container

health:
  http: null
```

### `polymath.test.yaml` (separate file, decision #20)

Same YAML rules (unknown keys are an error). Fields:

```yaml
version: 1
command: "cargo test"         # Required. The test command.
timeout_s: 600                # Optional, default 600.
fixtures: []                  # Optional. Seed files mounted read-only into the
                              # throwaway container; never the live data.
checks:                       # Optional. At least one check, or the exit code alone decides.
  - exit_code: 0              # default check
  - stdout_contains: "test result: ok"
  - http_200:                 # for server projects: start, probe, destroy
      path: /
      port: 3000
ephemeral_db: false           # Optional. true = throwaway test database, never live.
```

Hub's test file (no test script — PLAN §12c): the smoke default —
build + start + HTTP 200 on `/`, then destroy:

```yaml
version: 1
command: "npm run build"
timeout_s: 300
checks:
  - exit_code: 0
  - http_200:
      path: /
      port: 3000
```

## 4. `prun` command surface

Language: Rust, clap v4 derive, `anyhow` errors (decision #13;
rust-clap-cli skill). One static binary, no runtime of its own. It runs
on the HOST (not in a container) and shells out to the bundled engine
(`nerdctl` / `containerd` under `engine/resources/runtime/`). It is the
host-side fallback when the engine is down and the dashboard container
cannot start (#19).

### 4a. Global flags

```text
prun [--project <path>] [--config <path>] [--json] [--verbose] [--dry-run] <subcommand>
```

- `--project <path>`: project folder (default: current directory).
- `--config <path>`: explicit `polymath.yaml` path (default:
  `<project>/polymath.yaml`).
- `--json`: machine-readable output on stdout (for the dashboard).
- `--verbose`: debug logging on stderr.
- `--dry-run`: print what would be done, do nothing, exit 0. (Every
  destructive subcommand supports it.)

### 4b. Subcommands

| Subcommand | What it does | Key flags |
|---|---|---|
| `prun run` | Resolve image → install deps into lockfile-hash volume → build → run, source read-only | `--detach`, `--no-build`, `--env-file <path>`, `--port <host:container>` (one-off override, does NOT edit the yaml) |
| `prun build` | Build only; outputs to the volume | `--runtime-only` (build just the runtime image) |
| `prun test` | Throwaway container, runtime image + dep volume mounted read-only, `polymath.test.yaml`; no live env touched | `--file <path>` (default `polymath.test.yaml`), `--smoke` (force the smoke default) |
| `prun clean` | Drop THIS project's volumes (deps + outputs). Source untouched. | `--force` (skip the confirm prompt), `--dry-run` |
| `prun prune` | Drop volumes unused for N days (default 30, decision #17). Rebuild guarantee: source, lockfiles, yamls and Dockerfiles are never pruned; a cold project rebuilds on demand. | `--days <N>` (default 30), `--force`, `--dry-run` |
| `prun status` | Per project: runtime version, image present/missing, volume size, last run, live = curl-verified health only | `--all` (every project), `--json` |
| `prun config` | Sandbox overrides (decision #18): the CLI path that writes the same `polymath.yaml` the dashboard writes | `get <key>`, `set <key> <value>`, `list` |

`prun config` examples (all three override paths write the same file):

```text
prun config set sandbox.memory_mb 1024
prun config set sandbox.network full
prun config get sandbox.memory_mb     # → 1024
prun config list                      # → whole sandbox block
```

Validation: `prun config set` validates the key against the §3 schema
and the value against its type/range (e.g. `memory_mb` > 0,
`network` in {none, internal-only, full}) BEFORE writing. An invalid
set writes nothing and exits 3.

### 4c. Exit codes

| Code | Meaning |
|---|---|
| 0 | Success (including `prun test` passing, `prun prune` with nothing to drop) |
| 1 | Operational failure (build failed, container failed to start, engine command failed) |
| 2 | CLI usage error (bad flags, unknown subcommand — clap's own code) |
| 3 | Config/validation error (`polymath.yaml` invalid, unknown key, version conflict, no runtime version declared) |
| 4 | Engine unavailable (containerd/nerdctl not found or not running) |
| 5 | Test failure (`prun test` only — a check failed or the test command exited non-zero) |

### 4d. stdout / stderr discipline

- **stdout is for results only.** Human tables (`prun status`) and
  `--json` output go here. Nothing else ever writes to stdout.
- **stderr is for progress and logs.** Build logs, pull logs, container
  logs, warnings, and `--verbose` output go here. This is what makes
  `prun status --json | jq` work and what lets the dashboard stream
  live build logs (SSE) without parsing progress lines out of JSON.
- **Errors** are one line on stderr (`prun: <what> — <why> — <what to
  do>`), plus `--verbose` detail. Exit code carries the category (§4c).
- **No colour** when stdout is not a terminal, or when `--json` is set.

### 4e. Volume naming (the rule, so every builder implements it once)

- Dep volume: `<project>-deps-<sha256(lockfile)[:12]>`
  (e.g. `hub-deps-9f2c…`). Two projects with the same lockfile share
  one volume; a lockfile change builds a new volume; the old one is
  pruned later (#17).
- Output volume: `<project>-out-<sha256(lockfile)[:12]>`.
- Service data volume: `<project>-<service>-data` (named in the
  service block; the dashboard's backup action targets these).

## 5. Engine pins — containerd, nerdctl, crun (+ CNI)

All four verified 2026-12-24 ~04:10 from the official release pages /
checksum files (never guessed). The runtime-builder fetches EXACTLY
these files and verifies each SHA256 before use. Do NOT download them
now — fetching is the runtime-builder's job, in the build phase.

| Component | Version | File (linux/amd64) | SHA256 | Download URL |
|---|---|---|---|---|
| containerd | **2.4.4** | `containerd-2.4.4-linux-amd64.tar.gz` | `303459653ef8ca12ed05e636a7c0e320e5b801d71db10f66cb65e01add55c39b` | https://github.com/containerd/containerd/releases/download/v2.4.4/containerd-2.4.4-linux-amd64.tar.gz |
| nerdctl | **2.4.4** | `nerdctl-2.4.4-linux-amd64.tar.gz` (minimal) | `750e8c8558143d5a234339eb5b803d5ce4f61a5a7d2c0497fb8a1b65f157c5b8` | https://github.com/containerd/nerdctl/releases/download/v2.4.4/nerdctl-2.4.4-linux-amd64.tar.gz |
| crun | **1.32** | `crun-1.32-linux-amd64` (static binary) | `5774caf8c8829ddd80581b8cb43b49ead741bc07d647c80b857d66674764bae7` | https://github.com/containers/crun/releases/download/1.32/crun-1.32-linux-amd64 |
| CNI plugins | **1.10.0** | `cni-plugins-linux-amd64-v1.10.0.tgz` | `ce8603d6a1bd448efba5bd6dc44f38dce349f821aa57e1bb354b52628ebf1853` | https://github.com/containernetworking/plugins/releases/download/v1.10.0/cni-plugins-linux-amd64-v1.10.0.tgz |

Checksum sources (all official, all fetched 2026-12-24):

- containerd: `containerd-2.4.4-linux-amd64.tar.gz.sha256sum` from the
  v2.4.4 release (same URL pattern, `.sha256sum` suffix).
- nerdctl: the release's `SHA256SUMS` file
  (`.../releases/download/v2.4.4/SHA256SUMS`); the release page also
  records the SHA256SUMS file's own sha256 as
  `0f55a09af621768c68834e1fd89ff5df663a86216de5472fdbd023fab4b512b4`.
- crun: the release's `CHECKSUMS` file
  (`.../releases/download/1.32/CHECKSUMS`) AND the GitHub API asset
  digest for `crun-1.32-linux-amd64` — both agree on
  `5774caf8…`. The binary is 3,859,080 bytes, matching the old stack's
  3.8 MB static crun.
- CNI: `cni-plugins-linux-amd64-v1.10.0.tgz.sha256` from the v1.10.0
  release (agrees with the GitHub API asset digest).

Why these versions (the reasoning, so a later bump is a decision, not
a drift):

- **nerdctl 2.4.4 + crun 1.32: match the proven pair.** The old stack
  already runs exactly these two (evidence.md). No newer version is
  justified — the task's instruction is to match the proven versions
  unless a newer pin is justified.
- **containerd 2.4.4: the newer patch of the line nerdctl 2.4.4 itself
  bundles.** The nerdctl-full 2.4.4 bundle ships containerd 2.4.3;
  2.4.4 (released 2026-12-22) is the same 2.4 line one patch newer and
  fixes CVE-2026-156993 (fixed in 2.0.15 / 2.3.9 / 2.4.4). nerdctl
  2.4.4's own compatibility note says "expected to be used with
  containerd v1.7 or later", so 2.4.4 is compatible. Alternative
  considered and rejected: containerd 2.3.9 (LTS, supported until
  2028-04-30) — longer support, but an older line than the one nerdctl
  2.4.4 bundles, and the pilot wants the pair the bundle tested.
- **CNI plugins 1.10.0: the version nerdctl-full 2.4.4 bundles.** It
  is needed for bridge networking on the laptop adapter; the VM
  adapter (host networking) does not use it, but it ships anyway so
  both hosts carry the identical engine.
- **What is NOT fetched:** `nerdctl-full` (it bundles runc 1.6.0,
  which we do not use — crun is our runtime — and containerd 2.4.3,
  one patch behind our pin), and the `crun-…-disable-systemd` variant
  (systemd cgroup management is used on the laptop adapter, so the
  systemd-enabled binary is the right one).

`engine-manifest.yaml` (the file the runtime-builder fetches from —
schema, not a build step):

```yaml
version: 1
arch: amd64
components:
  containerd:
    version: 2.4.4
    url: https://github.com/containerd/containerd/releases/download/v2.4.4/containerd-2.4.4-linux-amd64.tar.gz
    sha256: 303459653ef8ca12ed05e636a7c0e320e5b801d71db10f66cb65e01add55c39b
  nerdctl:
    version: 2.4.4
    url: https://github.com/containerd/nerdctl/releases/download/v2.4.4/nerdctl-2.4.4-linux-amd64.tar.gz
    sha256: 750e8c8558143d5a234339eb5b803d5ce4f61a5a7d2c0497fb8a1b65f157c5b8
  crun:
    version: 1.32
    url: https://github.com/containers/crun/releases/download/1.32/crun-1.32-linux-amd64
    sha256: 5774caf8c8829ddd80581b8cb43b49ead741bc07d647c80b857d66674764bae7
  cni-plugins:
    version: 1.10.0
    url: https://github.com/containernetworking/plugins/releases/download/v1.10.0/cni-plugins-linux-amd64-v1.10.0.tgz
    sha256: ce8603d6a1bd448efba5bd6dc44f38dce349f821aa57e1bb354b52628ebf1853
```

## 6. What this design does NOT decide (left to the named next step)

- **Base rootfs bytes + digest (G9):** runtime-builder closes it and
  records it in `images/versions.yaml` before any image builds.
- **Rust 1.82.0 checksum:** runtime-builder records it from the
  official `.sha256` file at fetch time (§2c).
- **fb-cli's real run command:** the `run.command` in §3 Example 2 is
  a placeholder with a stated verification step (check fb-cli's README
  at pilot time). `cargo build --release` and `cargo test` are verified
  facts; the serve/run command is not.
- **Dashboard internals** (routes, SSE shape, job queue): the
  dashboard-builder's design, from PLAN §11 + the node-dashboard skill.
  This document fixes only its hosting (container, day one, #19), its
  image (our node image), and its port (8888 proposed, re-verify — G7).
- **Transfer dry-run:** `scripts/transfer.sh` is a design entry; the
  portability proof (§13) tests it VM → laptop.
- **Registry:** future scope only (#15). Nothing in this design builds
  one, and §13 route 3 stays marked future until a decision says
  otherwise.

## 7. Handoff to the runtime-builder (phase order)

1. Master corrects PLAN.md G1, G2, G3 (one line each) and confirms the
   corrections on disk.
2. Restore the VM stack prerequisites (vm-state.md): RAM ≥ 2000 MB
   available, disk re-checked, engine started from
   `engine/resources/runtime/`.
3. Runtime-builder fetches exactly §5's manifest, verifies every SHA256,
   closes G9 (rootfs) and the Rust checksum, then builds the base +
   node-22 images and proves them with `node --version` inside the
   container.
4. Runner-builder implements `prun` from §4 (Rust, clap v4) — `run`
   first, then `build`, `test`, `clean`, `prune`, `status`, `config`.
5. Dashboard-builder builds the containerised dashboard from §1's
   `dashboard/` (port 8888, re-verify free — G7).
6. Pilot: Hub first, measured, then fb-cli, then gantry-cockpit (#16).
   No bulk migration.
