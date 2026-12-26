# Desktop Launcher View — Build Report

**Order:** Shuvo (2026-12-26 ~00:43): "Hub taa ekta desktop launcher view te create koro, jatee docker er built-in tools alada alada app akare listed thakbe. Ar install kora gula o thakbe."
**Built:** VM-first (decision #45). **NOT activated. PLAN.md NOT marked.** Review gate #25 — this report is the evidence; activation is the operator's call.
**Coordinator:** Desktop Launcher Build Coordinator. Agents: Design (2c6b439f), Frontend (b1e0a6a0), Verification (f34f7201). No backend agent — the design leaves backend routes as open questions for Shuvo (O-L2, O-L3).
**Design:** [docs/launcher-design.md](sandbox://workspace/projects/polymath-docker/docs/launcher-design.md) (118 lines).

## What it is

A third view in the existing dashboard — a phone home-screen grid of big tap tiles. It is a **VIEW**, not a separate app: same page, same header, same `window.PM` core. Mode switch is now **Launcher | Simple | Advanced**; default stays **Simple**. Phone-first: dashboard at `http://100.89.172.2:8888/` over Tailscale. Tiles min 88×88 px (tap target ≥ 64 px), labels ≥ 16 px, no hover-only actions, no horizontal scroll at 320 CSS px.

## What the launcher shows

### Docker tools (7 tiles — tap opens the matching Advanced section)

| Tile | Badge / data source | Tap action |
|---|---|---|
| Containers | count from `GET /api/containers` (verified: 6) | Advanced → Maintenance → #containers |
| Images | count from `GET /api/images` (verified: 23) | Advanced → Maintenance → #images |
| Volumes | count from `GET /api/volumes` (verified: 0) | Advanced → Maintenance → #volumes |
| Networks | count from `GET /api/networks` (verified: 2 — host, none) | Advanced → Maintenance → #networks |
| Engine | `GET /api/status` engine: Running + nerdctl v2.4.4 / v2.4.4 | Advanced → Live logs → Engine log |
| Logs | running-job count from `GET /api/jobs` (verified: —, none running) | Advanced → Live logs tab |
| prun | **COMING SOON — disabled.** No route reports prun version/availability. Reason on tile: "No prun status route yet — backend must add GET /api/prun first." | None |

### Installed apps (5 tiles — tap opens the app, or runs it)

Ports are **read from `GET /api/projects` at runtime** — never hardcoded. Open uses the same logic as Simple view (`http://location.hostname:<port>/`, never `127.0.0.1`).

| Tile | Badge / data source | Tap action |
|---|---|---|
| Hub | `podconnect-hub` project, badge LIVE/RUNNING/STOPPED/ERROR, port from config (expected 3000) | If live: open `http://<host>:3000/` in a new tab. If not live: Simple view Hub card. |
| nginx | `nginx-demo` project, same badge + port from config (expected 80) | Same as Hub. |
| Dashboard | This page. Port from `GET /api/global` (expected 8888) | Open the dashboard itself in a new tab. Badge: "This page". |
| neofetch | **COMING SOON — disabled.** CLI tool, no web page, no route runs a host CLI. Reason: "No route runs host commands yet — needs a backend job type first." | None |
| jq | **COMING SOON — disabled.** Same reason as neofetch. | None |

## Files changed (VM only — laptop untouched)

| File | Change | Size |
|---|---|---|
| `dashboard/public/launcher-view.js` | **NEW** — tile definitions, grid render, badge fetching, tap routing. Exposes `PM.loadLauncherView()`. Does NOT define `PM.renderLauncher`. | 12,350 bytes |
| `dashboard/public/index.html` | Touch — third mode button, `<section id="view-launcher">` with two `<h2>` + two grid mounts, script tag after `launcher.js`. | 6,768 bytes (was 6,417) |
| `dashboard/public/app.js` | Touch — `showMode()`/`currentMode()` gain `"launcher"`; same `localStorage` key; default stays Simple. | 26,730 bytes (was 26,399) |
| `dashboard/public/style.css` | Touch, additive only — `.tile-grid` (minmax 96px, gap 10px), `.tile` (min 88×88px, label 16px), `.tile:disabled` (opacity 0.5). No existing rule changed. | 8,076 bytes (was 6,992) |
| `dashboard/public/simple.js`, `advanced.js`, `launcher.js`, `server.mjs` | **NOT touched — byte-identical.** Verified against the laptop copies (same sha256): simple.js `4e303b39…`, advanced.js `08be154f…`, launcher.js `6574e1fc…`, server.mjs `f9bc8e0c…`. | — |

`node --check` passes on launcher-view.js + app.js (and on simple.js, advanced.js, launcher.js). Only new file is `launcher-view.js`. No file outside `dashboard/public/` touched.

## Verification evidence — ALL §5 checkboxes PASS

Verification agent (f34f7201), design §5 checklist, VM build + live test container:
- **Build:** image `polymath/dashboard:launcher-verify` (manifest `sha256:63021b1e6882…`, ~3.6 min). Fresh test container `launcher-verify-test` on port 8899. Running VM dashboard NOT touched (none was running — `polymath-dashboard` was in Created state after a VM restart; engine recovered via `start-engine.sh` + `start-buildkit.sh`, #29). Test container stopped + removed afterwards; port 8899 down.
- **Routes (test container, all 200):** `/` (6768B), `/api/health`, `/api/status`, `/launcher-view.js` (12350B), `/api/projects`, `/api/containers`.
- **§5 results:**
  1. Mode switch — PASS. Launcher | Simple | Advanced; fresh profile → Simple default; Launcher choice persists (`localStorage polymath-ui-mode=launcher`).
  2. No h-scroll / tap target / no emoji — PASS. 320px: scrollWidth 320 = innerWidth 320; 390px: 390=390; desktop 1280=1280. Tile min 112px (mobile/320), 97.8px (desktop) — above 64px. Labels 16px. Emoji regex false, none in screenshots.
  3. Tile counts match `/api/status` — PASS. Containers 6, Images 23, Volumes 0, Networks 2; Engine Running nerdctl v2.4.4/v2.4.4; Logs "—" (no queued/running jobs).
  4. Tap routing — PASS (live CDP click). Containers → Advanced + Maintenance + `view-maint`; Engine → Advanced + Live logs + `view-logs`; Logs → Advanced + `view-logs`.
  5. Hub tile — PASS with caveat (below).
  6. nginx tile — PASS. VM tile shows "Port 3000" (matches live VM `/api/projects` — VM nginx-demo points at the docker-demo folder). Laptop check: nginx-demo port **80**, `health.live=true`, status 200 — on the laptop the tile will show Port 80. Nothing hardcoded.
  7. Dashboard tile — PASS. Shows "This page / Port 8899" (test container port, from `/api/global`); opens `http://location.hostname:<dashboard.port>/` in a new tab.
  8. prun / neofetch / jq disabled — PASS. All three present, disabled, exact reason lines, no fake data.
  9. Byte-identical — PASS (see Files table above).
  10. Polling pause — PASS (code + reload proof). `visibilitychange` stops the timer when hidden, reloads + polls on visible; guard `mode==='launcher' && !document.hidden`. CDP reload re-rendered all 12 tiles each time.

### Screenshots (live test container, read back and confirmed)

- Desktop: [launcher-desktop.png](sandbox://workspace/projects/polymath-docker/docs/gui-screenshots/launcher-desktop.png) (1280×800, 88,052 bytes)
- Mobile: [launcher-mobile.png](sandbox://workspace/projects/polymath-docker/docs/gui-screenshots/launcher-mobile.png) (390×844, 59,744 bytes)
- Both show both sections (Docker tools 7 tiles + Installed apps 5 tiles), all badges/reasons rendering correctly.

## Caveats (not failures)

- **Hub live-open not click-proven on the VM.** The VM registry has no config for podconnect-hub, so the VM tile shows STOPPED / "No port published" and tap correctly goes to Simple view (verified by live CDP click). The live-open path is proven by laptop data instead: on the laptop Hub is `live=true`, port 3000, so the tile there opens `http://<tailnet-host>:3000/`. This is a VM config state, not a tile bug. After the launcher is transferred to the laptop, the Hub tile will open live.
- **nginx port differs VM vs laptop — by design.** VM tile shows Port 3000 (VM nginx-demo points at the docker-demo folder). Laptop reports port 80, health live. The tile reads the live config, so it is correct on each host.
- **Header "engine: checking..." in screenshots.** The shared header engine line was still loading at the screenshot moment, while the Launcher Engine tile already showed "Running". Shared header behaviour, not a launcher defect.
- **Open-app fix landed in parallel.** The separate Open-app fix agent completed while this build ran: Hub + nginx now show "Open app" in Simple view on the laptop (Hub port 3000 + health.live true; nginx-demo listed, port 80 + health.live true). The launcher was built against the fixed state; no file conflict occurred (the fix touched the laptop dashboard, the launcher was built on the VM).

## Coming soon (why)

- **prun tile** — needs backend route `GET /api/prun` (`{available, version, path}`). No such route exists; prun presence is only observable as a 409 when a project action is attempted. Backend task, not frontend.
- **neofetch / jq tiles** — need a backend job type that runs a host command via argv (no shell). `run-probe` only runs a command inside a container image, and no pinned image is verified to contain neofetch/jq. Do not fake a web page for CLI tools.

## Open questions (Shuvo's call — do not guess)

- **O-L1 — Should Launcher be the default view on the phone?** Design keeps Simple as default (gui-design §3.1). If Launcher should be the phone default, that is a one-line change to `currentMode()`.
- **O-L2 — prun tile data:** confirm the backend should add `GET /api/prun`, or drop the tile.
- **O-L3 — CLI Run:** confirm a host-command job type is wanted at all — it widens the dashboard's power, so it is his call.

## Related work (same evening, separate agents — not this build)

- **Open-app fix (c33d84be) — DONE.** Hub + nginx "Open app" buttons now show in Simple view on the laptop. Root cause was a `PATH_PREFIX_MAP` env issue in the dashboard container.
- **Docker/container manual + docs update (ce12bdd9) — DONE.** Manual `docs/docker-container-manual.md` (16,741 bytes) + updated docs, synced to VM and laptop.
- **Xpra / in-GUI screen direction — separate workstream.** Shuvo corrected the GUI-app approach during this build (container apps appear INSIDE the dashboard page, not as a native X11 window; Xpra as a separate built-in container). That work is owned by other coordinators (070975b0 stopped the X11 build; 92413608 is the Xpra built-in coordinator). It does not change this launcher: web apps open in a new tab per the approved design; in-GUI screen embedding is a later step if he wants it.

## Not done (review gate #25)

- **NOT activated.** The new dashboard image (`polymath/dashboard:launcher-verify`) was a test build only; the running dashboard was not replaced. Activation (rebuild `polymath/dashboard:1` with the launcher, restart the container, transfer to the laptop) is the operator's call after review.
- **PLAN.md NOT marked.** Nothing in PLAN.md changed.
