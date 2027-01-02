# Polymath Runtime — Senior Architect Review

Date: 2026-12-27  
Host verified: `polymath-void` (`Linux 7.0.0-56-generic x86_64`, 7.8 GB RAM)  
Commit reviewed: `4c90cb8` (`main`)  
Toolchain used: `senior-architect` (`project_architect.py`, `dependency_analyzer.py`, `architecture_diagram_generator.py`) run against a clean `git archive HEAD` snapshot + live host inspection.

---

## 1. Executive Summary

`polymath-runtime` has strong foundational engineering: **zero external npm dependencies** in the control plane (`66.7 MB` live RSS), **7 direct Cargo crates** in `prun` (`2.1 MB` static binary, 61/61 passing tests), **zero circular dependencies**, a clean self-built OCI image chain (`base-bookworm` → `node-22` / `rust-1.82` / `python-3.11` / `xpra-1`), and consistent tailnet-only security boundaries (`127.0.0.0/8` + `100.64.0.0/10`).

Its **five architectural risks** are operational and structural rather than dependency bloat:

| Priority | Finding | Measured Evidence | Impact |
|---|---|---|---|
| **P0** | **Root disk saturation (`state/` on `/`)** | `/` is **96% used (`3.0 GB` free)**; `state/` is **19 GB** on `/`, while `/media/polymath/USRDATA` has **60 GB free** | ENOSPC during image builds, container pulls, or log writes |
| **P0** | **Imperative engine supervision (`nohup` vs `systemd --user`)** | Starting `start-engine.sh` from `session-c2.scope` failed cgroup v2 migration (`cgroup.procs: Permission denied`) until wrapped in `systemd-run --user -p Delegate=yes` | Containers fail to start after manual restarts or reboots |
| **P1** | **`dashboard/server.mjs` God-file monolith** | **4,807 LOC** in one file handling 11 domains (missed by `project_architect.py` because `.mjs` isn't scanned) | High change risk, hard to test individual routes, slow code review |
| **P1** | **Dual-install & VM/Laptop config drift** | `/usr/bin/prun` (`0.1.1` `.deb`) lost `NetworkMode::Host` vs `~/bin/prun`; `/usr/lib/polymath-runtime` vs `~/polymath-runtime`; `apps/fb-cli` embeds a full repo copy | Silent regressions on updates or packaging |
| **P2** | **Root-dir script litter & `prun` module bloat** | 20+ one-off `apply-*.py` / `patch-*.py` / `move-to-usrdata*.sh` scripts in repo root; `engine.rs` (1,699 LOC), `main.rs` (1,316 LOC), `config.rs` (902 LOC) | Cognitive overhead and noisy repo surface |

---

## 2. System Architecture Diagrams

### 2.1 Component Architecture

```mermaid
flowchart TD
    User["User (Laptop Browser / Termux Phone via Tailscale)"]

    subgraph ControlPlane["Control Plane (:8888, tailnet-only)"]
        DashUI["Static Vanilla JS UI (dashboard/public/, 13 files)"]
        DashSrv["dashboard/server.mjs (4,807 LOC, 0 npm deps, 66.7 MB RSS)"]
        DashState[("dashboard/state/ JSON + JSONL")]
        DashUI --> DashSrv
        DashSrv --> DashState
    end

    subgraph Runner["Runner CLI (L3)"]
        Prun["prun (Rust static bin, 2.1 MB, 7 Cargo deps)"]
        PrunState[("~/.local/share/prun/ volumes.json + runs.json")]
        Prun --> PrunState
    end

    subgraph Engine["Bundled Container Engine (L0)"]
        Adapter["engine/adapters/{laptop,sandbox-vm}/nerdctl.sh"]
        Containerd["containerd v2.4.4 + crun v1.32"]
        Buildkit["buildkitd v0.35.2"]
        Store[("state/ (19 GB overlayfs + cache)")]
        Adapter --> Containerd
        Adapter --> Buildkit
        Containerd --> Store
        Buildkit --> Store
    end

    subgraph Workloads["Sandboxed Containers (L1/L2)"]
        Hub["podconnect-hub-run (:3000, node-22)"]
        Liquid["liquid-runtime-run (:8797, python-3.11, 256 MB)"]
        Xpra["polymath-xpra (:10000, xpra-1)"]
        Apps["Desktop/CLI Apps (firefox, terminal, jq, ...)"]
    end

    User -->|"HTTP :8888"| DashUI
    User -->|"CLI"| Prun
    DashSrv -->|"execFile"| Adapter
    DashSrv -->|"execFile"| Prun
    DashSrv -->|"HTTP loopback /api/liquid/*"| Liquid
    DashSrv -->|"WS/HTTP proxy /xpra/*"| Xpra
    Prun -->|"shells out"| Adapter
    Containerd --> Workloads
    Liquid -->|"polls /api/analytics/snapshot"| DashSrv
```

### 2.2 Layered Architecture

```mermaid
flowchart TB
    subgraph L4["L4 — Presentation & Control Plane"]
        UI["Web UI (Simple / Advanced / Desktop / Install)"]
        API["Dashboard HTTP/SSE Server (:8888)"]
    end

    subgraph L3["L3 — Orchestration & Runner"]
        PRUN["prun CLI (run / build / test / clean / prune / status / config / display)"]
        LIQ["LiquidRuntime Offload Worker (:8797, opt-in advisory/auto)"]
    end

    subgraph L2["L2 — Declarative Specs & Contracts"]
        YAML["polymath.yaml + polymath.test.yaml (deny_unknown_fields)"]
        VERS["images/versions.yaml (pinned versions + SHA-256)"]
    end

    subgraph L1["L1 — Self-Built OCI Runtime Images"]
        BASE["polymath/runtime:base-bookworm"]
        LANG["node-22.24.0 | rust-1.82.0 | python-3.11.2 | xpra-1"]
        BASE --> LANG
    end

    subgraph L0["L0 — Universal Host-Independent Engine"]
        ADP["Host Adapters (laptop cgroup v2 | sandbox-vm)"]
        OCI["containerd + nerdctl + crun + buildkitd"]
        ADP --> OCI
    end

    L4 --> L3
    L3 --> L2
    L2 --> L1
    L1 --> L0
```

### 2.3 Laptop Deployment Topology

```mermaid
flowchart LR
    subgraph Host["polymath-void (Linux 7.0 x86_64, 7.8 GB RAM)"]
        subgraph RootFS["/dev/sda5 (73 GB, 96% full — 3.0 GB free)"]
            Repo["~/polymath-runtime/ (2.3 MB source)"]
            Bin["~/bin/prun + /usr/bin/prun"]
            State["state/ (19 GB — MOVE CANDIDATE)"]
        end
        subgraph UsrData["/dev/sdb1 /media/polymath/USRDATA (120 GB, 60 GB free)"]
            TargetState["Recommended: POLYMATH_STATE_DIR"]
        end
        subgraph Workspace["/dev/sda2 /media/polymath/workspace (44 GB, 9.4 GB free)"]
            Projects["projects/infra/LiquidRuntime (+ sibling repos)"]
        end
        subgraph UserSlice["systemd user@1000.service/app.slice/polymath-runtime"]
            CTRD["containerd + buildkitd (userns uid 0 -> 1000)"]
            C1["polymath-dashboard :8888"]
            C2["liquid-runtime-run :8797 (256M/64pids/RO)"]
            C3["podconnect-hub-run :3000 (2048M/RO)"]
            CTRD --> C1
            CTRD --> C2
            CTRD --> C3
        end
    end
    State -.->|"Relocate 19 GB"| TargetState
```

---

## 3. Automated Tooling & Dependency Audit

### 3.1 Dependency & Coupling Summary

| Component | Package Manager | Direct Deps | Dev Deps | Circular Deps | Coupling Score | Notes |
|---|---|---:|---:|---:|---:|---|
| `prun/` | Cargo (`--offline`) | 7 | 3 | 0 | 0/100 (low) | `anyhow`, `clap`, `serde`, `serde_json`, `serde_yaml` (deprecated upstream), `sha2`, `toml` |
| `dashboard/` | Node stdlib | 0 | 0 | 0 | 0/100 (low) | Pure `node:http` / `node:fs` / `node:child_process`; 66.7 MB live RSS |
| `LiquidRuntime/src_py/` | Python stdlib | 0 | 0 | 0 | 0/100 (low) | Pure `sqlite3` / `http.server` / `subprocess` |

### 3.2 File Size Hotspots (> 500 LOC)

| File | LOC | Risk / Observation |
|---|---:|---|
| `dashboard/server.mjs` | **4,807** | **Critical monolith** — mixes 11 domains (static/auth, jobs, nerdctl, YAML validation, Xpra proxy, desktop, installer, analytics, logs, LiquidRuntime, issues) |
| `prun/src/engine.rs` | 1,699 | Mixes nerdctl execution, argv builders, Xpra lifecycle, proxy masking, mount planning |
| `prun/src/main.rs` | 1,316 | Mixes CLI dispatch with all 8 subcommand handlers |
| `prun/src/config.rs` | 902 | Schema structs, defaults, validation, `config set` writer, unit tests |
| `dashboard/public/install.js` | 627 | Self-service GitHub/APT/`.deb`/Hub UI |
| `dashboard/public/desktop.js` | 616 | Xpra/desktop app management UI |
| `dashboard/public/app.js` | 615 | Core frontend router/state |
| `prun/src/resolve.rs` | 602 | Manifest parsers + `versions.yaml` resolution |
| `dashboard/public/advanced.js` | 533 | Advanced config + System + LiquidRuntime UI |

---

## 4. Detailed Findings & Recommendations

### Finding 1 (P0) — Relocate 19 GB `state/` Off `/` to `/media/polymath/USRDATA`
- **Problem:** `/` has only `3.0 GB` free (96% used), while `/media/polymath/USRDATA` has `60 GB` free (51% used). A single Rust image rebuild or 2–3 app installs can exhaust `/` and corrupt SQLite/JSON state.
- **Recommendation:** Standardize `POLYMATH_STATE_DIR=/media/polymath/USRDATA/polymath-runtime/state` (already supported by `nerdctl.sh`, `start-engine.sh`, `start-buildkit.sh`, and `start-dashboard-laptop.sh`). Also drop unused cross-arch `buildkit-qemu-{aarch64,arm,i386,ppc64le,riscv64,s390x}` binaries (`~53 MB`) on x86_64-only hosts if not doing cross-arch builds.

### Finding 2 (P0) — Promote Engine & BuildKit to Persistent `systemd --user` Units
- **Problem:** `start-engine.sh` / `start-buildkit.sh` use `nohup ... disown`. When invoked from an interactive session (`session-c2.scope`), `containerd` runs outside `user@1000.service/app.slice` and hits `cgroup.procs: Permission denied` when launching containers with `--cgroup-parent`.
- **Recommendation:** Create two small user units in `~/.config/systemd/user/`:
  - `polymath-containerd.service` (`Slice=app.slice`, `Delegate=yes`, `Restart=on-failure`)
  - `polymath-buildkitd.service` (`After=polymath-containerd.service`, `Requires=polymath-containerd.service`, `Slice=app.slice`, `Delegate=yes`)
  - Keep `start-engine.sh` as a thin fallback/wrapper when `systemd --user` is unavailable (e.g., sandbox VM).

### Finding 3 (P1) — Modularize `dashboard/server.mjs` (4,807 LOC → ~8 Focused ES Modules)
- **Problem:** Every dashboard feature (analytics, desktop, installer, Xpra, LiquidRuntime) has been appended into `server.mjs`. Because Node 22 supports native ESM (`import` with zero build step and zero npm deps), splitting costs **0 MB RAM** and **0 build complexity**.
- **Recommended target layout (`dashboard/lib/`):**
  ```text
  dashboard/
  ├── server.mjs              # ~250 LOC: HTTP/upgrade server, allowlist middleware, route dispatch
  └── lib/
      ├── state.mjs           # atomic JSON/JSONL persistence, action log, global config
      ├── engine.mjs          # nerdctl/prun execFile wrappers, container/image/volume/network queries
      ├── jobs.mjs            # job queue, worker loop, SSE log streaming
      ├── projects.mjs        # project registry, polymath.yaml validator, config/env endpoints
      ├── analytics.mjs       # /api/analytics/* + periodic collector
      ├── xpra-desktop.mjs    # /xpra/* HTTP+WS reverse proxy + /api/desktop/* + /api/launcher/*
      ├── installer.mjs       # /api/install/* (GitHub/APT/.deb/Hub)
      └── liquid.mjs          # /api/liquid/* + computeIssues() liquid hook
  ```
- **Benefit:** Each module stays `250–600 LOC`, individually testable with `node --test` (built into Node 22!).

### Finding 4 (P1) — Eliminate Dual-Install & Monorepo Drift
- **Problem:**
  1. `~/bin/prun` (patched `0.1.1`) and `/usr/bin/prun` (older `.deb` `0.1.1`) diverge; `/usr/lib/polymath-runtime` and `~/polymath-runtime` diverge.
  2. `apps/fb-cli/` vendors an entire copy of `fb-cli`'s Rust source tree inside `polymath-runtime/apps/` instead of referencing it as a registered project in `projects.json`.
  3. 20+ one-off migration/patch scripts (`apply-*.py`, `patch-*.py`, `move-to-usrdata*.sh`) clutter the repo root.
- **Recommendation:**
  1. Make `~/polymath-runtime` (git `main`) the single source of truth; add a `scripts/sync-install.sh` (or `Makefile` target) that builds `prun`, verifies `cargo test --offline`, and installs atomically to `~/bin/prun` (and optionally `/usr/bin/prun` when invoked with sudo).
  2. Archive historical one-off patch scripts into `scripts/archive/` (using `git mv`, zero deletion).
  3. Keep `apps/` strictly for lightweight app wrappers (`Dockerfile` + `polymath.yaml` + `start.sh`); keep full project repos under `/media/polymath/workspace/projects/`.

### Finding 5 (P2) — Split `prun/src/` by Subcommand & Capability
- **Problem:** `engine.rs` (1,699 LOC) and `main.rs` (1,316 LOC) are growing rapidly as features (`display`, `desktop`, `--app`, `LiquidRuntime`) land.
- **Recommendation (incremental, no rewrite):**
  - Split `prun/src/commands/{run,build,test,status,config,display,prune}.rs` out of `main.rs`.
  - Extract `prun/src/xpra.rs` and `prun/src/proxy.rs` (masking/env) out of `engine.rs`.
  - Add a Cargo ADR note for replacing archived `serde_yaml 0.9` with `serde_yml` / `yaml-rust2` on the next online dependency refresh.

### Finding 6 (P2) — Network Isolation Roadmap (Phased Networking)
- **Current trade-off:** Laptop defaults to `--network host` (Decision #31) because RootlessKit/slirp4netns isn't bundled, so `network: full` (`--network bridge`) fails `createRuntime hook #0`.
- **Recommendation:** Keep `--network host` for trusted personal projects and `prun test` isolated (`--network none` + cleared ports, just fixed in `4c90cb8`). Only invest in `docs/prun-phased-network.md` or bundling `slirp4netns` when running untrusted third-party containers.

---

## 5. Proposed ADRs & Execution Status (ALL EXECUTED & LIVE-VERIFIED 2026-12-27)

| Order | ADR / Workstream | Status | Verified Result |
|---:|---|---|---|
| **1** | **ADR-001: `systemd --user` engine units (`Delegate=yes`)** | **DONE** | `engine/adapters/laptop/systemd/polymath-{containerd,buildkitd}.service` installed & enabled in `~/.config/systemd/user/`; both `active`, containers auto-recovered |
| **2** | **ADR-002: Safe disk reclamation + USRDATA cold cache** | **DONE** | Live `findmnt` proved `/media/polymath/USRDATA` is **`vfat`** (cannot host containerd overlayfs/sockets/subuid — `state/containerd` kept safely on ext4). Pruned 4 unused test/backup images + 1.45 GB BuildKit cache + offloaded 3 byte-verified cold tarballs (~492 MB) to `/media/polymath/USRDATA/polymath-runtime-cache/tarballs/` via symlinks; `/` freed from `2.9 GB` (96%) → `5.5 GB` (93%) |
| **3** | **ADR-003: Archive root one-off scripts + `scripts/sync-install.sh`** | **DONE** | 21 historical root scripts moved to `scripts/archive/` via `git mv`; `scripts/sync-install.sh` tests, builds, and atomically installs `~/bin/prun` (`--system` optional for `/usr/bin/prun`) |
| **4** | **ADR-004: Modularize `dashboard/server.mjs` → `dashboard/lib/*.mjs` + `node --test`** | **DONE** | Extracted `lib/{yaml,net-util,liquid,xpra}.mjs` (-724 LOC from `server.mjs`), updated `dashboard/Dockerfile`, added `tests/dashboard.test.mjs` (8/8 pass), rebuilt & restarted `polymath/dashboard:1` (`60.2 MB` RSS < 100 MB) |
| **5** | **ADR-005: Split `prun/src/` (`proxy.rs`, `xpra.rs`, `maint.rs`)** | **DONE** | Cut `main.rs` (-565 LOC) and `engine.rs` (-228 LOC); `cargo test --offline` 61/61 pass; live `prun test` + `prun status` green |
