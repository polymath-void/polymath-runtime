# Polymath Runtime — Dashboard (control plane)

PLAN.md §11, decisions #4 / #5 / #18 / #19. The dashboard **manages
Docker**; the Space dashboard stays the project browser (cards → open
apps). The two link to each other.

## Hosting (decision #19 — container from day one)

The dashboard runs in a container on our own self-built node image
(`polymath/runtime:node-22.24.0`), so it carries its own runtime and
runs the same everywhere. A host Node process would be a host
dependency, against the universal principle. The engine starts first
and launches the dashboard container; `prun` (static Rust binary) stays
the host-side fallback when the engine is down.

```bash
# real hosting — requires the engine running + the node image built.
# The script builds the dashboard image (FROM our node image) if it is
# missing, then runs it. Rebuild after changing the server with --rebuild.
./start-dashboard.sh --container
./start-dashboard.sh --container --rebuild

# Review gate (Shuvo, 2026-12-24 — decisions.md #25): when dashboard
# work is done, it goes to review — MASTER verifies it on disk. Only
# after approval is it activated/launched and marked complete in PLAN.md.
# Do not run --container (launch) before that review.

# development / testing ONLY — host node, never the run-time hosting
./start-dashboard.sh --dev
```

On the laptop the container is started by the same script (plain-Linux
adapter: bridge networking instead of host networking — the script uses
`--network host` here because this is the VM adapter; the laptop
adapter publishes port 8888 on the bridge). A systemd user unit is the
long-term way to keep it running on the laptop (`MemoryMax=100M`,
`CPUQuota=50%`, `TasksMax=128` — see skills/linux-sandbox/SKILL.md).

## Access

- Port **8888** (verified free on the VM 2026-12-24; G7).
- **Tailnet-only + loopback.** Every request is checked against
  `100.64.0.0/10` (Tailscale CGNAT) and `127.0.0.0/8`; anything else
  gets a 403 and nothing else. Owner-only: no login page, no accounts —
  the tailnet is the boundary. No public exposure, ever.
- Reachable from a phone browser and a laptop browser over the tailnet:
  `http://<tailnet-ip>:8888` (VM `100.116.95.51`, laptop `100.89.172.2`).

## Stack

- **Server:** Node.js stdlib `node:http` only — no framework, no
  dependencies. Target < 100 MB RAM.
- **Frontend:** static HTML + vanilla JS, served by the same server. No
  build step, no bundler. Works in a phone browser over the tailnet.
- **Live logs:** Server-Sent Events (`text/event-stream`). One stream
  per job/log view; the stream closes when the job finishes or the
  client leaves.
- **State:** local JSON in `dashboard/state/` (jobs, job logs, project
  registry, health probes, action log, global config). No third-party
  control plane, no outside account, no data leaves the machine.

## The five views

1. **Analysis** — the whole system at a glance: engine state, image /
   container / volume counts, disk + RAM, every project (runtime,
   folder, `polymath.yaml`, containers, curl-verified health, sandbox
   limits marked "not enforceable on VM").
2. **Configuration** — edit `polymath.yaml` per project (validated
   server-side before it applies; a bad edit is rejected with the exact
   error, never half-applied), sandbox overrides (decision #18 — memory
   / CPU / pids / network, written into the same `polymath.yaml`), and
   global config (prune policy).
3. **Per-resource maintenance** — images (inspect, rebuild from our
   Dockerfile with pinned build args), containers (start, stop, restart,
   logs, remove), volumes (prune), networks, runtime versions (from
   `images/versions.yaml`).
4. **Live build logs** — job list + SSE log stream per job; container
   log streaming. The throwaway probe container is the manual-action
   test (button → job queue → `nerdctl run --rm` → result shown).
5. **Runtime issues** — engine down, disk pressure, failed containers,
   unpinned runtimes/rootfs, OOM lines in the engine log, plus the
   standing "VM cannot enforce limits" note. Below it, the action log
   (who, what, when, result for every manual action).

## Manual control first (decision #5)

Everything is a button. Nothing starts, stops, rebuilds or deletes
without a tap. Destructive actions (remove a container, prune volumes)
ask once in the UI before acting. Long operations (builds, restarts,
probe runs) go through the job queue — the Space dashboard shape
(enqueue → claim → result posted back), new control plane.

## API (all under the same allowlist)

| Route | What it does |
|---|---|
| `GET /` (+ any non-`/api/` path) | static frontend (safe path check; `.html` no-store, `.js`/`.css` 1h) |
| `GET /api/health` | `{ok, service, at, port}` — curl check target |
| `GET /api/status` | engine, disk, RAM, counts, dashboard RSS |
| `GET /api/projects` | registry + live state per project |
| `POST /api/projects` | register a project (name, absolute folder, pilot) |
| `DELETE /api/projects/:name` | unregister only (409 while its containers run) |
| `GET /api/projects/:name` | one project, parsed config, health |
| `GET/POST /api/projects/:name/config` | read / validate + write `polymath.yaml` |
| `POST /api/projects/:name/config/field` | set one of the 14 prun settable keys (validate first) |
| `GET /api/projects/:name/config/fields` | the 14 keys + `effective_network`, `restart` (laptop prun supports it — decision #32; VM prun still `restart_supported: false` until the laptop fixes are backported) |
| `POST /api/projects/:name/config/ports` | replace the whole `ports` list |
| `POST /api/projects/:name/config/services` | replace the whole `services` list |
| `POST /api/projects/:name/run` | enqueue `project-run` (`prun run --detach`); `{job, container_name}` |
| `POST /api/projects/:name/stop` | enqueue `project-stop` (`nerdctl stop <name>-run`) |
| `POST /api/projects/:name/restart` | enqueue `project-restart` (`nerdctl restart <name>-run`) |
| `POST /api/projects/:name/build` | enqueue `project-build` (`prun build`) |
| `POST /api/projects/:name/test` | enqueue `project-test` (`prun test [--smoke]`) |
| `POST /api/projects/:name/clean` | enqueue `project-clean` (`prun clean --force`) |
| `POST /api/projects/:name/health` | fresh curl-verified health probe |
| `GET /api/projects/:name/env` | env file keys only — values are never returned |
| `POST /api/projects/:name/env/file` | set/clear top-level `env_file` (null clears) |
| `POST /api/projects/:name/env/key` | upsert one `KEY=VALUE` line (value never returned) |
| `DELETE /api/projects/:name/env/key/:key` | remove one key line (`removed: false` if absent) |
| `GET /api/images` `GET /api/images/:ref/inspect` | images, layers |
| `POST /api/images/:ref/remove` | enqueue `image-remove` (`nerdctl rmi`) |
| `GET /api/containers` | `nerdctl ps -a` |
| `POST /api/containers/:name/{start,stop,restart,remove}` | enqueue as a job |
| `POST /api/containers/:name/exec` | enqueue `container-exec` (one-shot argv, no TTY, timeout 1–300 s) |
| `GET /api/containers/:name/logs` | last 200 lines |
| `GET /api/containers/:name/logs/stream` | SSE live container logs |
| `GET /api/containers/:name/stats` | one-shot `nerdctl stats` (CPU %, RAM, PIDs, I/O) |
| `GET /api/volumes` `GET /api/networks` | volumes, networks |
| `POST /api/volumes/:name/remove` | enqueue `volume-remove` (`nerdctl volume rm`) |
| `GET /api/versions` | `images/versions.yaml` (pinned runtimes) + `buildable` per language |
| `GET /api/jobs` `POST /api/jobs` | job list; enqueue (`run-probe`, `image-prune`, `volume-prune`, `image-build` — node + rust) |
| `GET /api/jobs/:id` `POST /api/jobs/:id/cancel` | job detail + log; cancel queued jobs |
| `GET /api/jobs/:id/stream` | SSE live job log |
| `GET /api/issues` | computed issue list |
| `GET /api/actions` | action log (last 100) |
| `GET/POST /api/global` | global config (prune days, sandbox defaults, proxy, log_level; engine/storage/dashboard display-only) |
| `POST /api/system/prune` | enqueue `system-prune` (`prun prune --days N --force`) |
| `GET /api/engine/log` `GET /api/engine/log/stream` | engine log tail / SSE live tail |
| `GET /api/launcher/apps` `POST /api/launcher/:project/run` `POST /api/launcher/:project/seen` | GATED — 409 until Phase 2/3 (desktop-app support not built yet) |

## Honest limits

- The dashboard image is built from the `polymath/runtime:node-22.24.0`
  image, which exists on both the VM and the laptop now. The dashboard
  image `polymath/dashboard:1` is built and running on both: VM
  (id `5b550f5f9cf7`, :8888) and laptop (id `21ffecfbd2b2`, :8888).
  `server.mjs` is 1,644 lines (was 914 before the GUI build); the
  frontend is 6 files (`index.html`, `app.js`, `simple.js`,
  `advanced.js`, `launcher.js`, `style.css`).
- VM entries are marked "not enforceable" — the VM has zero cgroup
  controllers. The laptop is the enforcement host.
- Health is curl-verified, never asserted. A project with no
  `health.http` in its `polymath.yaml` cannot be probed — the button
  stays disabled and says so.
- `prun` exists now (0.1.0, `~/bin/prun` on both VM and laptop) and
  the dashboard's lifecycle jobs run through it (`prun run/build/test`
  + `nerdctl` for stop/restart/logs). The laptop prun also supports
  `--app` builds and the `sandbox.restart` config (decision #32); the
  VM prun has `--app` too but the laptop's 3 prun fixes (nerdctl.sh
  wrapper / cgroup-parent / `--user root`) are NOT yet backported to
  the VM — so `restart_supported` is true on the laptop and still
  false on the VM until the backport lands.
- The GUI is built and verified (2026-12-25 ~13:42, F1 fix; live
  end-to-end proof on the VM and the laptop) but NOT activated as the
  container-hosted service yet — activation is a separate review-gate
  (#25) step. The dashboard Install screen (one-tap app install) is
  NOT built yet (package-install Phase 4); installing today is via
  `prun build --app` from the terminal — see
  `docs/docker-container-manual.md` §8.

## Files

- `server.mjs` — the server (stdlib only), 1,644 lines
- `public/index.html`, `public/app.js`, `public/simple.js`,
  `public/advanced.js`, `public/launcher.js`, `public/style.css` —
  the frontend (Simple view + Advanced view + launcher)
- `Dockerfile` — `FROM polymath/runtime:node-22.24.0`
- `start-dashboard.sh` — `--dev` (host node, testing only) / `--container` (real hosting)
- `state/` — runtime state: `projects.json` (registry), `jobs.json`,
  `jobs/*.log`, `health.json`, `actions.jsonl`, `global.json`
