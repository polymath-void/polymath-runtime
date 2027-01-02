# LiquidRuntime × Polymath Docker — Integration Plan (Scope A + Scope B)

Status: **IMPLEMENTED & LIVE-VERIFIED** (2026-12-27 — approved by Shuvo: `"your recommand okay. before write create repo and commit"`).
Baseline repos committed (`LiquidRuntime` `e29508f`, `polymath-runtime` `3864a86`).
Approved defaults: **P1** (bookworm `python3` 3.11 `.deb`s → `polymath/runtime:python-3.11.2`), **P2** (single warm pooled worker container `liquid-runtime-run`, 256 MB RAM, `:8797` — `:8787` was occupied on host),
**P3** (`off` → `advisory` default, per-project opt-in `auto`), **P4** (tailnet + loopback allowlist + optional bearer token),
**P5** (`LiquidRuntimeEngine` deprecated), **P6** (pruned 2 stale dashboard backup images, reclaimed ~1.1 GB).
All Scope A (`A1`–`A3`) and Scope B (`B1`–`B4`) live checks passed (`docs/evidence.md`).

---

## 0. Goal (one line)

Run `LiquidRuntime`'s AST-offload worker as a sandboxed, source-only
container under `polymath-docker` (**Scope A**), then wire its telemetry,
cleaving, and elastic snapback into the `:8888` dashboard control plane under
an explicit opt-in policy (**Scope B**).

---

## 1. Verified Baseline (checked live 2026-12-27)

Every fact below was verified directly on disk or against the live laptop
(`polymath-void`):

| Area | Verified State | Source |
|---|---|---|
| Host & RAM | `polymath-void`, Linux `7.0.0-56-generic` x86_64, 7,833 MB RAM (4,309 MB available) | `uname -a`, `free -m` |
| Disk headroom | `/` is **96% used — 3.13 GB free** (78.15 GB total) | `GET /api/status` |
| Engine | `containerd + nerdctl + crun` v2.4.4, `prun 0.1.1` at `/usr/bin/prun` | `prun --version`, `GET /api/status` |
| Dashboard | Live on `:8888`, `server.mjs` (4,591 lines), **RSS 77.1 MB** (budget `< 100 MB`), analytics collector active (`dashboard/state/analytics.json`) | `GET /api/health`, `GET /api/status` |
| Runtime images | `images/versions.yaml` pins `base`, `node-22.24.0`, `rust-1.82.0`, `xpra-1` — **no Python runtime image yet** | `images/versions.yaml` |
| `prun` Python support | `Language::Python` already implemented in `config.rs` (`/app/.venv`, `poetry.lock`) and `resolve.rs` (`pyproject.toml` `requires-python`, `major_line` → `3.12`, `VersionsFile.python`) | `prun/src/config.rs`, `prun/src/resolve.rs` |
| `LiquidRuntime` | Full stdlib SQLite + HTTP implementation in `src_py/` (`db.py`, `telemetry.py`, `cleaver.py`, `proxy_injector.py`, `watchdog.py`) + 7-scenario E2E suite in `test_liquid_runtime.py`; **no standalone HTTP worker server yet** (test uses inline mock `ThreadingHTTPServer`) | `/media/polymath/workspace/projects/infra/LiquidRuntime/` |
| `LiquidRuntimeEngine` | Outdated ~200-LOC prototype pointing at missing `../LiquidRuntime/agy_nodeos.db`, 50%-random mock watchdog | `/media/polymath/workspace/projects/infra/LiquidRuntimeEngine/` |

### Hard constraints derived from the baseline

1. **Disk ceiling (3.13 GB free on `/`):** Do NOT compile CPython from source
   inside a container build (which pulls `build-essential` and adds 500+ MB).
   Keep the Python runtime image slim (`~50–120 MB` delta over `base-bookworm`)
   and optionally prune stale backup images (`polymath/dashboard:pre-proc-fix`
   535.8 MB, `polymath/dashboard:pre-sync-20261227` 386.9 MB) before building.
2. **Dashboard RAM ceiling (77.1 MB / 100 MB):** Zero npm dependencies, zero
   native SQLite addons in `dashboard/server.mjs`. Dashboard talks to
   `LiquidRuntime` over lightweight loopback HTTP (`node:http`) — adding
   `< 2 MB` RSS.
3. **8 GB RAM host ceiling:** Never spawn one container per cleaved AST
   function. Use **one warm, resource-capped worker pool container** (256 MB
   RAM, 1 CPU, 64 PIDs) that executes registered cleaved manifests in bounded
   subprocesses.
4. **Decision #5 (Manual control first):** No container starts/stops and no
   AST node cleaves automatically without either a manual tap or an explicit
   per-project opt-in flag.
5. **Decision #1 (Source-only project folder):** `LiquidRuntime` keeps only
   source, `pyproject.toml`, `polymath.yaml`, `polymath.test.yaml`, and docs.
   SQLite state (`liquid_runtime.db`) and cleaved manifests live in named
   Docker volumes or `~/.local/share/agents/liquid_runtime/`, never cluttering
   the source tree.

---

## 2. Architecture Overview

```text
  Caller (laptop / Termux phone over Tailscale)
        │
        ▼
  ASTProxyBridge (local) ──── if is_remote == 0 ────► Local Python callable
        │ (is_remote == 1)
        │ POST /invoke (HTTP/JSON, timeout 2s)
        ▼
  ┌──────────────────────────────────────────────────────────┐
  │  polymath-docker: liquid-worker container (:8787)        │
  │  Image: polymath/runtime:python-3.x (self-built)         │
  │  Sandbox: 256 MB RAM | 1 CPU | 64 PIDs | RO rootfs       │
  │                                                          │
  │  src_py/worker.py (stdlib ThreadingHTTPServer)           │
  │   • GET  /health           (watchdog & dashboard probe)  │
  │   • GET  /status           (loaded nodes, stats, events) │
  │   • POST /register         (load cleaved manifest+hash)  │
  │   • POST /invoke           (sandboxed exec + timeout)    │
  │   • DELETE /nodes/:id      (unload snapped-back node)    │
  └──────────────────────────┬───────────────────────────────┘
                             │ loopback HTTP (zero native deps)
                             ▼
  ┌──────────────────────────────────────────────────────────┐
  │  polymath-dashboard (:8888, tailnet-only)                │
  │   • GET  /api/liquid/status    (worker + nodes + events) │
  │   • GET  /api/liquid/nodes     (heat, drift, remote)     │
  │   • POST /api/liquid/nodes/:id/cleave   (manual tap)     │
  │   • POST /api/liquid/nodes/:id/snapback (manual tap)     │
  │   • POST /api/liquid/policy    (off / advisory / auto)   │
  │   • /api/issues hook           (snapback / worker down)  │
  │   • /api/analytics/snapshot → optional heat feed         │
  └──────────────────────────────────────────────────────────┘
```

---

## 3. Scope A — Containerized `LiquidRuntime` Worker Pool

### Phase A1 — Self-Built Python Runtime Image (`polymath/runtime:python-*`)

**Goal:** Add a pinned, reproducible Python runtime image to `polymath-docker`
following the existing host-fetch + SHA-256 verification convention
(Decision #2, `images/versions.yaml`).

- **Recommended path (slim, disk-safe):** Debian bookworm `python3` +
  `python3-minimal` + `libpython3.11-stdlib` + `libsqlite3-0` `.deb`s fetched
  on the host against bookworm's `Packages.gz` (same proven offline `dpkg -i`
  pattern used in `apps/jq/Dockerfile`), layered `FROM polymath/runtime:base-bookworm`.
  Tag: `polymath/runtime:python-3.11` / `python-3.11.2`. Estimated delta:
  `~45–60 MB`.
- **Alternative path (Python 3.12):** Pinned `python-build-standalone`
  `cpython-3.12.*-x86_64-unknown-linux-gnu-install_only.tar.gz` verified by
  SHA-256 (same tarball-copy pattern as `images/node/Dockerfile`), tagged
  `polymath/runtime:python-3.12`. Estimated delta: `~90–120 MB`.
- **Files:**
  - `images/versions.yaml` — add `python:` block (`version`, `line`, `sha256`, source).
  - `images/python/Dockerfile` (+ `fetch-python-debs.sh` or pinned tarball).
  - `prun/src/engine.rs` — verify `build_runtime_argv` handles `Language::Python`
    build args cleanly (`PYTHON_VERSION`, `PYTHON_SHA256`) if needed.
- **Verification:**
  - `nerdctl build` produces `polymath/runtime:python-<line>` exit 0.
  - Smoke run: `python3 -c "import sqlite3, json, urllib.request; print('ok')"`
    inside container exits 0.
  - Record exact image size in `docs/evidence.md` and confirm `/` still has
    `> 2.5 GB` free.

### Phase A2 — Standalone HTTP Worker & Coordinator in `LiquidRuntime`

**Goal:** Replace the inline test mock in `test_liquid_runtime.py` with a real,
hardened stdlib HTTP worker server in `LiquidRuntime/src_py/`.

- **Files (in `/media/polymath/workspace/projects/infra/LiquidRuntime/`):**
  - `src_py/worker.py` — stdlib `ThreadingHTTPServer` bound to `127.0.0.1` or
    configurable `LIQUID_BIND` (default `127.0.0.1:8787`, tailnet allowlist
    check matching `dashboard/server.mjs`'s `127.0.0.0/8` + `100.64.0.0/10`
    guard):
    - `GET /health` — returns `200 {"ok": true, "service": "liquid-worker", "loaded_nodes": N, "uptime_s": ...}`.
    - `GET /status` — returns worker stats, loaded node metadata (`node_id`,
      `name`, `content_hash`, `invocations`, `errors`, `last_latency_ms`), and
      recent DB events if `LIQUID_DB_PATH` is attached.
    - `POST /register` — accepts a cleaved manifest JSON, verifies
      `sha256(source_snapshot.source) == source_snapshot.sha256` and
      `content_hash`, stores manifest in `LIQUID_STATE_DIR/manifests/`, and
      registers the callable. Rejects unsigned/corrupted manifests with `400`.
    - `POST /invoke` — executes the registered symbol with a per-call timeout
      (default `5s`, configurable via `LIQUID_EXEC_TIMEOUT_S`) inside a
      bounded child process (`subprocess`/`multiprocessing` spawn) so a runaway
      or crashing AST function cannot hang or poison the worker server.
    - `DELETE /nodes/<node_id>` — unloads the node on snapback.
    - Optional `Authorization: Bearer <token>` check when `LIQUID_AUTH_TOKEN`
      env var is set (via `polymath.yaml` `env_file`, never hardcoded).
  - `src_py/cleaver.py` — add optional `register_remote: bool = False` on
    `SwarmCleaver.cleave_node()` to `POST /register` the cleaved manifest to
    the worker automatically when requested (preserving backward compatibility
    with existing callers/tests).
  - `src_py/watchdog.py` — on `fallback_to_local()`, best-effort `DELETE /nodes/<id>`
    if reachable (non-blocking, never delays snapback).
  - `src_py/__main__.py` — CLI entrypoints:
    `python3 -m src_py worker --host 127.0.0.1 --port 8787` and
    `python3 -m src_py status --db <path>`.
  - `test_liquid_runtime.py` — add real `worker.py` end-to-end test covering
    manifest registration, SHA-256 mismatch rejection, real `source_snapshot`
    execution via `POST /invoke`, execution timeout handling, and outage
    snapback.
- **Verification:**
  - `python3 test_liquid_runtime.py` passes all scenarios (existing 7 + new
    real worker scenarios).
  - `python3 ~/.gemini/config/skills/qa-analyzer/scripts/analyzer.py src_py/`
    passes with 0 errors.

### Phase A3 — `prun` Packaging & Live Container Proof

**Goal:** Package `LiquidRuntime` as a standard `polymath-docker` project and
prove it runs and passes tests in a sandboxed container.

- **Files:**
  - `/media/polymath/workspace/projects/infra/LiquidRuntime/pyproject.toml` —
    declares `[project] name = "liquid-runtime"`, `requires-python = ">=3.11"`
    (matching the Phase A1 image line).
  - `/media/polymath/workspace/projects/infra/LiquidRuntime/polymath.yaml`:
    - `runtime.language: python`
    - `run.command: "python3 -m src_py worker --host 0.0.0.0 --port 8787"`
      (or `127.0.0.1` + tailnet allowlist inside `worker.py`)
    - `ports: [{ container: 8787, host: 8787 }]`
    - `sandbox: { memory_mb: 256, cpu: 1.0, pids: 64, network: full, readonly_rootfs: true, restart: "unless-stopped" }`
    - `health.http: { path: /health, port: 8787 }`
    - Data volume / writable path at `/app/.liquid` (in work volume, outside RO source).
  - `/media/polymath/workspace/projects/infra/LiquidRuntime/polymath.test.yaml` —
    runs `python3 test_liquid_runtime.py` in a throwaway container.
  - Register `liquid-runtime` in `dashboard/state/projects.json` (manual tap
    in dashboard or `POST /api/projects`).
- **Verification:**
  - `prun --project /media/polymath/workspace/projects/infra/LiquidRuntime test`
    exits 0 (full E2E suite inside throwaway container).
  - `prun --project /media/polymath/workspace/projects/infra/LiquidRuntime run --detach`
    starts `liquid-runtime-run`, `curl http://127.0.0.1:8787/health` returns 200,
    dashboard `POST /api/projects/liquid-runtime/health` confirms healthy.
  - Live snapback proof: cleave a test node → `POST /invoke` runs inside the
    container → `nerdctl stop liquid-runtime-run` → `ElasticSnapback` flips
    `is_remote = 0` → local fallback returns cleanly.

---

## 4. Scope B — Control Plane & Engine Integration in `polymath-docker`

### Phase B1 — Opt-In Offload Policy (Preserving Decision #5)

**Goal:** Ensure `LiquidRuntime` never violates *manual control first*.

- Store policy in `dashboard/state/liquid-policy.json` (same JSON pattern as
  `global.json` and `desktop-settings.json`):
  ```json
  {
    "enabled": false,
    "mode": "advisory",
    "worker_url": "http://127.0.0.1:8787",
    "hot_threshold_ms": 500,
    "drift_threshold": 1000,
    "auto_cleave_projects": [],
    "updated_at": null
  }
  ```
- **Three explicit modes:**
  1. `off` (default until enabled) — zero polling, zero hooks active.
  2. `advisory` — reads telemetry and highlights drifted nodes in the dashboard
     with a manual **Cleave** button; never cleaves automatically.
  3. `auto` — only for projects explicitly listed in `auto_cleave_projects`;
     cleaves drifted nodes to the **existing warm worker pool container** (never
     auto-spawns new containers).

### Phase B2 — Telemetry Bridge (`/api/analytics/snapshot` → Heat Index)

**Goal:** Combine real container resource pressure with function-level latency.

- Add `src_py/analytics_bridge.py` inside `LiquidRuntime` (runs as an optional
  background thread inside the worker or standalone loop when `LIQUID_ANALYTICS_URL`
  is set, e.g., `http://127.0.0.1:8888/api/analytics/snapshot`):
  - Polls `/api/analytics/snapshot` at a gentle interval (default `15s`) to keep
    CPU overhead near zero.
  - Maps container CPU % (`> 80%`) and memory pressure (`mem_usage_bytes /
    mem_limit_bytes > 0.85`) or container restarts into synthetic thermal events
    in `SpatialTracker`, so overloaded containers build heat and drift toward
    cleaving even before a single call times out.
  - Fails silently/gracefully if dashboard is stopped (no crash loop).

### Phase B3 — Dashboard `/api/liquid/*` Endpoints & Issues Hook

**Goal:** Expose `LiquidRuntime` visibility and manual controls in
`dashboard/server.mjs` while keeping RSS `< 100 MB`.

- **Files (in `/home/polymath/polymath-runtime/dashboard/`):**
  - `server.mjs` — add route handler `liquidRoute(req, res, method, p, url)`
    (same modular pattern as `analyticsRoute` at line 4501):
    - `GET /api/liquid/status` — returns policy + live worker `/health` +
      `/status` (fetched over loopback HTTP with 1.5s timeout; returns
      `worker_reachable: false` cleanly if stopped).
    - `GET /api/liquid/nodes` — proxies node heat/drift/remote table from
      worker `/status` (returns `[]` if disabled/stopped).
    - `POST /api/liquid/nodes/:id/cleave` — enqueues a `liquid-cleave` job
      (logged in `actions.jsonl`), calls worker `/register` + updates node
      state.
    - `POST /api/liquid/nodes/:id/snapback` — enqueues a `liquid-snapback` job
      (logged in `actions.jsonl`), calls `DELETE /nodes/:id` + flips
      `is_remote = 0`.
    - `GET /api/liquid/policy` & `POST /api/liquid/policy` — read/validate/write
      `dashboard/state/liquid-policy.json` (mode must be `off` | `advisory` |
      `auto`; `worker_url` restricted to loopback/tailnet `http(s)`).
    - `computeIssues()` hook — when `policy.enabled === true`, emits issues for:
      - `liquid-worker` container stopped / `/health` failing;
      - recent `SNAPBACK_TO_LOCAL` events (within last 15 min);
      - cleave flapping (`cleave_count >= 3` on the same node within 10 min).
  - `public/advanced.js` (and `public/index.html` if adding a tab/section) —
    compact "Liquid Offload" panel in Advanced view: policy mode selector,
    worker status badge, node table (`name`, `heat`, `drift`, `state`), and
    one-tap **Cleave** / **Snapback** buttons.
- **Verification:**
  - `curl` checks on all 5 `/api/liquid/*` endpoints (both with worker Up and
    with worker Stopped — verifying clean degradation, never 500).
  - Action log (`GET /api/actions`) records manual cleave & snapback taps.
  - `GET /api/status` confirms `dashboard_rss_mb < 100`.
  - Rebuild `polymath/dashboard:1` only after Review Gate #25 approves the diff.

### Phase B4 — Full End-to-End Integration Proof

**Goal:** Prove Scope A + Scope B working together on the live laptop.

1. Start `liquid-runtime-run` container via dashboard (`POST /api/projects/liquid-runtime/run`).
2. Enable `advisory` mode via `POST /api/liquid/policy`.
3. Trigger a hot workload → verify node heat & drift appear in `GET /api/liquid/nodes`.
4. Tap **Cleave** (`POST /api/liquid/nodes/:id/cleave`) → verify manifest
   registered on `:8787` and `POST /invoke` executes inside container.
5. Stop container (`POST /api/projects/liquid-runtime/stop`) → verify
   `ElasticSnapback` flips `is_remote = 0`, caller falls back locally with
   zero failure, and `GET /api/issues` surfaces the snapback alert.
6. Record measured numbers (image size, container RSS, dashboard RSS, remote
   invoke latency, snapback latency) in `docs/evidence.md` and update `PLAN.md`.

---

## 5. Proposed Decisions (Pending Shuvo's Word)

Nothing in this list is decided until you confirm:

| # | Topic | Recommendation | Alternative |
|---|---|---|---|
| **P1** | Python runtime image (`images/python/`) | **Bookworm `python3` (3.11) `.deb`s** layered on `base-bookworm` (~50 MB delta — safest with 3.13 GB free on `/`) | Pinned `python-build-standalone` 3.12 tarball (~110 MB delta, newer Python) |
| **P2** | Worker container topology | **Single warm pooled container** (`256 MB` RAM / `1 CPU` / `64 PIDs`) | Per-cleaved-node ephemeral containers (heavier on 8 GB RAM + slow start) |
| **P3** | Offload control policy | **Default `off` → `advisory` (manual tap)**; `auto` only per opted-in project (preserves Decision #5) | Global auto-cleave |
| **P4** | Worker execution auth | **Tailnet + loopback allowlist** (same as `:8888`) + optional `LIQUID_AUTH_TOKEN` via `env_file` | Loopback-only (`127.0.0.1` — blocks Termux phone offloading over Tailscale) |
| **P5** | Legacy `LiquidRuntimeEngine/` | **Archive / mark deprecated** in its `project.meta.json` (single source of truth in `LiquidRuntime/src_py/`) | Rewrite `LiquidRuntimeEngine/` as a thin CLI wrapper around `LiquidRuntime/src_py` |
| **P6** | Disk cleanup before Phase A1 | **Prune the 2 stale dashboard backup images** (`pre-proc-fix` 536 MB + `pre-sync-20261227` 387 MB = ~923 MB reclaimed) | Keep backups and build tightly inside remaining 3.13 GB |

---

## 6. Risks & Guardrails

1. **Arbitrary code execution in `/register` + `/invoke`:** Executing
   `source_snapshot` Python code inside `worker.py` is RCE by design if exposed.
   **Guardrails:** tailnet/loopback allowlist + SHA-256 content-hash check +
   optional bearer token + container runs `--read-only`, `cap_drop: [NET_RAW, MKNOD]`,
   `256 MB` memory cap, `64` PIDs cap, non-root user where adapter allows, and
   per-call subprocess wall-clock timeout.
2. **Disk pressure (96% on `/`):** Building images at 96% disk risks ENOSPC
   mid-build. Address **P6** before starting Phase A1.
3. **Dashboard bloat / RSS creep:** `server.mjs` is already 4,591 lines and
   77.1 MB RSS. Keep `liquidRoute` self-contained (`< 200` lines), zero new
   deps, zero heavy in-memory history arrays.
4. **Cleave flapping:** If a worker is flaky, repeated cleave → snapback loops
   waste CPU. Enforce a cooldown window (e.g., 60s after snapback before a
   node is eligible for auto-cleave again) and surface flapping in `/api/issues`.

---

## 7. Non-Goals (Explicitly Out of Scope)

- No WASM compiler toolchain inside `polymath-docker` (the current
  `LiquidRuntime/src_py` cleaves Python AST snapshots over HTTP/JSON, not WASM).
- No multi-node Kubernetes/cluster scheduler (single laptop worker pool +
  Tailscale callers only).
- No Docker Hub pulls at runtime (Decision #2 stands).
- No auto-building or auto-launching before Review Gate #25 approval.
