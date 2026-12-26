# GUI Build Report — Polymath Runtime Manager / Launcher

**Date:** 2026-12-25 ~08:31 +06 (build 07:32–08:31)
**Coordinator:** GUI BUILD COORDINATOR (agent 244d8860)
**Status:** BUILT + VERIFIED on disk. **NOT activated** (review gate #25). **NOT READY to activate as the container-hosted service** — one deployment gap (F1), not a code rewrite. The server code is correct and the full lifecycle works on host node.

## Verdict (one line)

The GUI is built, the API + UI work, and the 3 blemishes are fixed — but the dashboard container cannot execute its main verbs (lifecycle, prune, exec) because the container mounts don't line up with the host paths (F1). Fix the mounts (separate step), re-verify, then activate. Screenshots are BLOCKED (no browser on the VM shell) — the operator takes them via the live browser; the dashboard URL + restart command are in §7.

## 1. What was built (5 scoped agents, in order)

| Agent | Scope | Output |
|---|---|---|
| Research (2f915632) | Web research + RAG, design only | `docs/gui-design.md` — 1,056 lines, 63,516 bytes |
| Blemish-fix (0edefcd4) | 3 known dashboard bugs | `dashboard/server.mjs` + `dashboard/state/projects.json` |
| Backend (f954a63a) | §2 API routes + §4.2 static route | `dashboard/server.mjs` 914 → 1,636 lines; `dashboard/README.md` API table |
| Frontend (5ee60dcf) | Two views, `public/*` only | 6 files, 85,844 B total (under 150 KB budget) |
| Verification (6da466c5) | Build image, run container, curl, screenshots | Image `polymath/dashboard:1` (d540abc025da); this report |

### Files changed (final state, verified on disk by the coordinator)

- `dashboard/server.mjs` — 1,636 lines (was 914). Backend owns it.
- `dashboard/README.md` — API table updated (Dec 25 01:39).
- `dashboard/public/index.html` — 6,417 B, shell only (script order app → simple → advanced → launcher).
- `dashboard/public/app.js` — 26,399 B, shared core on `window.PM`.
- `dashboard/public/simple.js` — 10,813 B, Simple view (default).
- `dashboard/public/advanced.js` — 29,968 B, Advanced views + System tab (32 B under the 30 KB split threshold — any future growth needs a design amendment first).
- `dashboard/public/launcher.js` — 5,255 B, launcher widget (both views).
- `dashboard/public/style.css` — 6,992 B, dark theme kept, phone rules.
- `dashboard/state/projects.json` — Hub folder corrected (blemish-fix).
- `docs/gui-design.md` — 1,056 lines (the contract; not edited by implementation agents).
- `docs/gui-build-coordinator-note.md` — coordinator working note (not a deliverable).
- `docs/gui-build-report.md` — this file.
- `docs/gui-screenshots/` — EMPTY (screenshots blocked, §7).

Nothing else was touched: `PLAN.md`, `decisions.md`, `prun/`, `dashboard/Dockerfile`, `dashboard/state/*` (except projects.json) are unchanged by this build.

## 2. The design (research)

`docs/gui-design.md` defines: 27 new routes (§2.2–§2.8 + extended `/api/global`, `/api/versions` + `buildable`); all 27 existing routes kept unchanged; two views (Simple default + persisted switch, Advanced five tabs + new System tab); file boundary (backend owns `server.mjs` only, frontend owns `public/*` only); static route generalized to serve any file under `public/` with the existing traversal guard; patterns to use/avoid (Dockge config-as-files, Portainer REST-mirror, SSE live logs, Lazydocker one-glance state; avoid kitchen-sink scope, Electron/heavy clients). Deliberately NO image-pull route and NO volume-resize.

## 3. The 3 blemishes — FIXED and re-verified in-container

1. **`/api/status` false `containerd_running:false`** — root cause proven: `process.kill(pid, 0)` throws EPERM when the dashboard uid differs from containerd's (Dockerfile `USER polymath`, containerd as root). Fix: `nerdctl version` server result is now the primary liveness signal; PID check is a hardened fallback (confirms `/proc/<pid>/cmdline` contains `containerd`); new `pid_alive` field. Also fixed hardcoded `host: 'vm'` → `POLYMATH_HOST || os.hostname()` (this VM: `htch-runtime`). Re-verified in-container: `containerd_running:true`, `nerdctl_ok:true`, server v2.4.4. (`pid_alive:false` in-container is expected — the container cannot see host PIDs — and does not affect the verdict.)
2. **Disk `df` fails in-container** — root cause: `df … /home/hatch` doesn't exist inside the container. Fix: `DASHBOARD_DISK_PATH` env, default `/`, same output shape. Re-verified in-container: real numbers, `target:"/"`, 161 GB disk, 18% used.
3. **Hub folder path wrong** — seed + `state/projects.json` now point at `docker-live-projects/repos/podconnect-hub` (verified on disk first). Re-verified: `folder_exists:true`. fb-cli path was correct; gantry source is not on the VM (left alone).

## 4. Verification evidence (verification agent, 2026-12-25 02:31 UTC)

### Image build — PASS
- `nerdctl --namespace moby build -t polymath/dashboard:1 -f dashboard/Dockerfile dashboard/` (PATH included `resources/runtime/bin` for buildctl; no proxy needed — Dockerfile has no RUN steps, no proxy value printed or baked in).
- Built: tag `polymath/dashboard:1`, id `d540abc025da`, content size 134 MB (disk 1.85 GB), manifest `sha256:d540abc0…`. Build time 5m54s (COPY 86s + 79s, unpack 175s — sandbox slowness).
- Note: `dashboard/Dockerfile` does NOT set the buildctl PATH itself — the start script does (`export PATH="$PROJECT/resources/runtime/bin:$PATH"` before build). A manual `nerdctl build` without that PATH fails to find buildctl (backend's flag confirmed).

### Container run — STARTED, VM restarted mid-verification, recovered
- `start-dashboard.sh --container` → container `3694bd4765bf`, `polymath-dashboard`, Up, `0.0.0.0:8888` (node pid 2020).
- **VM restarted ~02:07 UTC during verification** (uptime 0 min; exec interrupted). Engine down (socket gone). Recovered per #29: engine restarted via `engine/adapters/sandbox-vm/start-engine.sh` → containerd PID 1716, nerdctl server v2.4.4. The built image survived in `state/containerd/`; the container re-started cleanly from the same image.
- Proof lines against the RUNNING CONTAINER (02:10 UTC): `GET / → 200` (6,417 B); `GET /api/health → 200`; `GET /api/status → 200` (`containerd_running:true`, `nerdctl_ok:true`, server v2.4.4, `dashboard_rss_mb:57.6`, disk 18% target `/`).

### Route groups checked (against the running container)
- **Static (§4.2):** `/index.html /app.js /simple.js /advanced.js /launcher.js /style.css` → all 200; `/nonexistent.js` → 404.
- **Pre-existing (§2.1):** `/api/health, /status, /projects, /images, /containers, /volumes, /networks, /versions, /jobs, /issues, /actions, /global` → all 200; project detail 200; image inspect 200 with real digest; `POST /api/jobs/doesnotexist123/cancel` → 404 `unknown job`; `POST /api/projects` bad folder → 400.
- **Config (§2.3):** `GET config/fields` → 200, all 14 keys, `effective_network:"host"`, `restart:null, restart_supported:false`; `POST config/field memory_mb=768` → 200, yaml on disk shows `memory_mb: 768`; bad key `sandbox.restart` → 400 `unknown or read-only config key`; bad values → 400 with exact messages; yaml md5 identical after all rejects (`99354f6d…`); ports + services replace → 200.
- **Env (§2.4):** `env/file` set → 200; `env/key MY_SECRET` set → 200 (response echoes key only); `GET env` → `{"keys":["MY_SECRET"]}` — the secret value NEVER appeared on the wire (confirmed landed only by reading the file on disk); key delete → `{"removed":true}`.
- **Stats (§2.5):** `GET /api/containers/<name>/stats` → 200, all-null shape (on a Created container and on a RUNNING container — see F5; the nulls are the designed fallback, not a bug).
- **Launcher (§2.6):** all three routes → 409 `desktop-app support not built yet` with the exact detail.
- **Global (§2.7):** `GET /api/global` → 200 extended shape; `POST` with `engine` → 400 `engine is display-only`; proxy with `user:pass@` → 400; valid proxy set → 200 then cleared; `log_level` debug → 200 with restart note, restored to `info`.
- **System prune (§2.7):** `POST /api/system/prune` → job enqueued, then job FAILED `spawn /root/bin/prun ENOENT` — see F1.
- **Engine log (§2.7):** `GET /api/engine/log` → 200 real containerd lines; SSE stream delivered a live marker line appended by the agent (`gui-verify-sse-marker-12345`) — see F6; marker removed afterward.
- **Jobs (§2.8):** `image-remove` on a scratch image → done exit 0, image gone (host check); `volume-remove` on a scratch volume → FAILED `"volume gui-verify-vol": not found` although it exists — see F1; `container-exec` route verified, job fails — see F2.
- **Lifecycle (§2.2) in-container: ALL 409** `{"error":"prun not available on this host","detail":"/root/bin/prun"}` — see F1. Re-verified on host node (§5).

### Lifecycle on host node — WORKS end to end (scratch project `gui-verify-scratch`, fully removed after)
Same `server.mjs` on host node (PORT 8888, `POLYMATH_HOME`/`NERDCTL_BIN`/`NERDCTL_TOML` set):
- `project-build` → done exit 0 ("install-ok build-ok", ~86s).
- `project-run --no-build` → done exit 0, container `gui-verify-scratch-run` Up; direct `curl :3000` → `gui-verify-ok`; dashboard health probe → `{"live":true,"status":200,"ms":13}`.
- `project-stop` → done exit 0 (Exited 137); `project-restart` → done exit 0 (Up again, `:3000` ok).
- `project-test --smoke` → done exit 0 ("test passed: gui-verify-scratch (2 checks, 164.5s)").
- `project-clean` while container Up → FAILED (`nerdctl volume rm …-deps-nolock failed (exit 1)`) — confirms the known limit "prun clean never succeeds while `<project>-run` exists" (see §6.5); after stop + `rm -f` of the run container, clean failed again only because the agent had already deleted the scratch folder (`prun: no polymath.yaml` — the agent's cleanup-ordering error, stated plainly). Leftover scratch volumes removed directly via host nerdctl.
- `DELETE /api/projects/gui-verify-scratch` while container running → correctly 409 `project has running containers`; after container removal → 200 `{"removed":"gui-verify-scratch"}`; registry back to the 3 seeded projects.

### RSS — PASS (< 100 MB)
Idle 46.3 → 57.6 → 61.8 → 65.5 MB across the run; while streaming one log view 46.4 MB; after stream 47.3 MB. All well under 100 MB.

### Frontend verification (frontend agent, on disk — phone check still open)
- `node --check` passes on all 4 JS files; script order confirmed; no inline JS/CSS in `index.html`; no external assets/webfonts; all 62 HTML ids + 67 dynamic ids resolve; all 27 `PM.*` members defined; phone rules static (buttons/tabs ≥ 48 px, inputs 16 px, `overflow-x: hidden` under 480 px, no fixed width ≥ 320 px).
- Live host-node test: `/`, `/api/health`, `/api/status` 200; all 4 new JS files serve 200. Launcher 409 with exact §2.6 detail shown verbatim by the widget.
- Could NOT test live: lifecycle routes, config writes, exec, image/volume remove (no `polymath.yaml` for the seeded projects on this host) — coded strictly to §2 shapes; the verification agent has now covered lifecycle/config/env on the scratch project (see above).

## 5. Findings (analysis per #29 — root causes, not "unknown")

- **F1 — HEADLINE: container hosting cannot execute anything (deployment gap, not server code).** `start-dashboard.sh --container` mounts the project at `/opt/polymath-runtime` and `/workspace/projects`, but in-container nerdctl resolves host paths (`/home/hatch/workspace/...`, `/var/lib/nerdctl/...`) that are not mounted at those locations, and prun is not mounted at all (no `PRUN_BIN` set). Evidence: `run-probe` + `container-start` fail (`stat …/snapshots/1: no such file or directory`; `cannot stat /var/lib/nerdctl/…/resolv.conf`); `logs` fail (host log path); `volume-remove` fails ("not found" although it exists); lifecycle routes 409 (`/root/bin/prun`); `system-prune` job fails `spawn /root/bin/prun ENOENT`. The same commands work from host nerdctl (`direct-probe-ok` exit 0). **Fix (separate step, not this build): mount the host paths at identical locations in `start-dashboard.sh` and mount `~/bin/prun` + set `PRUN_BIN` — or run the dashboard on host node until then.** Reads + config/env/global writes + image-remove work in-container. **This is why the verdict is NOT READY to activate as the container-hosted service (decision #19 is the real deployment).**
- **F2 — `container-exec` fails on this VM (known limit, confirmed).** Direct `nerdctl exec` → `OCI runtime exec failed: setns 'mnt': Operation not permitted`; via API on a running container → `OCI runtime exec failed: fail startup`. The route and job plumbing are correct; the sandbox blocks exec. A real exec needs the laptop.
- **F3 — `system-prune` does not pre-check prun.** Project lifecycle routes 409 up front when prun is missing; `system-prune` enqueues and the job fails with `spawn ENOENT`. Inconsistent gate (one-line fix in the route, separate step).
- **F4 — Stats implementation differs from the design text, same output shape.** §2.5 says `nerdctl stats --no-stream --format '{{json .}}'`; `server.mjs` runs table-format stats + `parseStatsTable` with a 10s timeout. Response shape matches §2.5 exactly.
- **F5 — Stats nulls are the designed fallback, not a bug.** Direct `nerdctl stats --no-stream` on a running container hangs indefinitely on this VM (killed after 2.5+ min — zero cgroup controllers); the server's 10s timeout returns the §2.5 all-null shape.
- **F6 — Engine-log SSE quirk (minor).** The stream sends 0 bytes (not even headers) until the first new log line arrives — verified: 5s idle → 0 bytes; after appending a marker line, the line streamed immediately. A client waiting for headers sees a delayed open. Job SSE streams send headers + lines immediately (verified, 493 bytes of real log lines).
- **F7 — prun resolves a relative `env_file` against its CWD, not the project folder.** `prun build` failed with `failed to open env file .env.verify` although the file existed in the project folder. Prun-side behavior; the dashboard's env routes themselves are correct. Flagged, not fixed here.

## 6. Design discrepancies (backend's 6, assessed by verification)

1. **§2.5 stats JSON form hangs** — CONFIRMED (F4/F5). `nerdctl stats --no-stream --format '{{json .}}'` hangs indefinitely; table form is instant. Needs a design amendment if the JSON form is required.
2. **§2.8 `buildable` example says `rust:false`** — REFUTED as a discrepancy: `rust:true` follows §2.8's own rule (a `images/rust/Dockerfile` exists). Backend implemented the rule.
3. **§2.6 launcher GET contradictory** (intro says 409, spec gives a 200 shape) — CONFIRMED as written; backend implemented 409 for all three. Needs a design amendment (one line: GET returns 409 until Phase 2/3, like the other two).
4. **§2.2 prun command lines schematic** — CONFIRMED; backend used the real flags (`--project <folder>`, `--force` for clean/prune).
5. **`prun clean` never succeeds while `<project>-run` exists** — CONFIRMED twice (backend + verification, `main.rs:711`). Fix belongs in prun, not the dashboard.
6. **Image-build needs `buildctl` on PATH** — CONFIRMED (verification: the start script sets it before build; a manual `nerdctl build` without it fails). The dashboard Dockerfile sets no PATH for `resources/runtime/bin` — check at review.

## 7. Screenshots — BLOCKED (no browser on the VM shell)

Shuvo's order (2026-12-25 ~07:49): screenshots of the GUI at test time (desktop + phone width), shared in the main chat. **No screenshots were taken and none were faked. No files exist under `docs/gui-screenshots/`.**

Probed twice (coordinator 07:50, verification agent at runtime): `chromium`/`google-chrome`/`firefox` not on PATH; no Playwright/puppeteer; no `wkhtmltoimage`. `/opt/meta-chromium/chrome --headless=new --screenshot=…` → `ERROR: chrome_main_delegate.cc:1292 — Hatch WebGL domain policy is required for browser startup`, no file created. `/opt/hatch/bin/hatch-chromium-sandbox` fails (`FATAL: execlp failed`). Generic subagents cannot operate the live browser.

**To capture them (operator / main agent — the only working browser path):**
- Restart the dashboard: `cd ~/workspace/projects/polymath-docker/dashboard && ./start-dashboard.sh --container` (engine must be up first; image `polymath/dashboard:1` is already built). The verification container was stopped per cleanup; port 8888 is free (confirmed 02:31 UTC).
- URL: `http://100.116.95.51:8888/` (VM tailnet IP) or `http://127.0.0.1:8888/` — desktop width and phone/mobile width.
- Save as `docs/gui-screenshots/gui-desktop.png` and `docs/gui-screenshots/gui-mobile.png`.

## 8. What remains unproven / unverified

- **Phone/tailnet rendering and Simple-view behavior** (§7 frontend items: Simple default, switch persistence, Hub Start/Stop from the phone, no horizontal scroll at 320 px, "Open app" link) — no browser and no phone from any subagent role. Needs Shuvo or the operator from the phone.
- **Live 403** — could not be demonstrated from inside the VM: the VM cannot reach its own tailnet IP (`100.116.95.51:8888` → connection failed, known client-only Tailscale behavior), and `198.19.0.2:8888` is unreachable entirely. The code gate was verified on disk instead: single check at `server.mjs:948` calling `isAllowedRemote` (loopback + `100.64.0.0/10` only) before routing; the backend unit-tested `isAllowedRemote` with all 13 vectors passing (127/8 + ::1 allowed, 100.64.0.0/10 boundaries, external IPs denied). A phone/tailnet 403 check still needs the operator.
- **Full-YAML `POST /api/projects/:name/config` write** was not exercised live (field/ports/services writes cover the same validate+write path; no project with a yaml existed after scratch cleanup).
- **`GET /api/containers/:name/logs/stream`** (container SSE) not exercised live (job SSE + engine-log SSE verified).
- **Rust image-build execution** (route accepts it; only node executed).
- **In-container behaviour of the 3 blemish fixes** was verified this round (see §3) — no longer open.
- **Hub lifecycle via jobs** — fails `prun exited 3` (`no polymath.yaml` at `repos/podconnect-hub/`; the yaml lives in `examples/podconnect-hub/`). Proven on scratch projects instead.

## 9. What needs Shuvo's decision (do NOT guess)

- **BLOCKED-1:** `sandbox.restart` not implemented in VM prun — verified 0 mentions in VM `prun/src/config.rs`/`engine.rs`. The laptop prun HAS it; the VM copy is behind (a sync gap, not a GUI job). GUI exposes no restart control until it lands. Owner: runner-builder (prun), then dashboard-backend.
- **BLOCKED-2/3/4:** Phase 2 prun fields (`display`, `gpu`, `cpuset`, `volumes`, `tmpfs`) are proposals only; no `examples/desktop-app/` fixture; `/dev/dri` unprobed. Launcher stays 409.
- **Open questions O-1–O-10** (design doc §6): who Simple view is for; interactive exec vs one-shot; env values in the browser; proxy record-only vs wired into start scripts; storage paths/port editable or display-only; volume resize; `polymath.test.yaml` editing; disk-trend graph; "Open app" link target (tailnet IP vs mini-server proxy path); Simple view showing medium issues too. Implemented per the design doc's defaults; all still open.
- **Design amendments needed** (from §6): stats JSON form vs table form (§2.5); launcher GET 409 vs 200 shape (§2.6); `prun clean` while run container exists (prun fix); `buildctl` PATH in the dashboard Dockerfile; `system-prune` pre-check prun (F3); engine-log SSE headers (F6).

## 10. Cleanup — confirmed

Verification container stopped (`rm -f polymath-dashboard`); host-node test server stopped; port 8888 free (02:31 UTC). Scratch project unregistered, folder deleted, scratch image removed, all scratch volumes removed (`gui-verify-vol`, `gui-verify-scratch-deps-nolock`, `gui-verify-scratch-out-nolock`). Only pre-existing containers remain: `gui-probe` (Created, backend agent's) and `podconnect-hub-run` (Created, pre-existing). No real data touched. No files edited by verification: `server.mjs`, `public/*`, `PLAN.md`, `decisions.md`, `gui-design.md` all untouched.

## 11. Next steps (for the operator / MASTER)

1. **Fix F1 (deployment gap)** — mount the host paths at identical locations in `start-dashboard.sh` and mount `~/bin/prun` + set `PRUN_BIN` (or run the dashboard on host node until then). Re-verify the container-hosted lifecycle, then activate via review gate #25.
2. **Take the screenshots** (§7) via the live browser and share them with Shuvo in the main chat.
3. **Phone check** — Simple view from Shuvo's phone over the tailnet (the one verification no subagent can do).
4. **Design amendments** (§9) — stats form, launcher GET, prune pre-check, SSE headers, buildctl PATH.
5. **Prun fixes (separate lane)** — `sandbox.restart` sync VM copy ← laptop; `prun clean` while run container exists; relative `env_file` resolution (F7).
