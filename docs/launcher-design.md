# Launcher View — Design Note

Status: **DESIGN ONLY — research + design, 2026-12-26.** No code written, no
dashboard file edited. This is the exact spec the frontend agent follows.
It amends `docs/gui-design.md` §4.3 (adds one file row) and nothing else in
that doc. Backend work named here is a separate task — the frontend does
not touch `server.mjs`.

## 0. What it is

A third view in the existing dashboard — a phone home-screen grid of big
tap tiles. It is a **VIEW**, not a separate app: same page, same header,
same `window.PM` core. Reach it from the header mode switch, which gains
a third button: **Launcher | Simple | Advanced**. Default stays **Simple**
(gui-design §3.1); Launcher is one tap away.

Phone-first: dashboard at `http://100.89.172.2:8888/` over Tailscale.
Tiles are min 88×88 px (tap target ≥ 64 px), labels ≥ 16 px, no
hover-only actions, no horizontal scroll at 320 CSS px.

## 1. Grounding — verified on disk 2026-12-26 (not guessed)

- Static route is already generalized (`server.mjs` ~line 958:
  `!p.startsWith('/api/')` → `serveStatic`), so a new `.js` file is
  served with **no backend change**.
- `index.html` already loads `launcher.js` — the existing desktop-app
  launcher **widget** (`PM.renderLauncher`, gated 409 pre-Phase 2/3).
  The new view must not clash with it: different filename, different
  `PM` name (see §4).
- `app.js`: shared core on `window.PM` (`api`, `esc`, `fmtBytes`,
  `pollJob`, `lastJobLine`, `confirmOnce`, `showMode`, `currentMode`,
  `loadView`). Mode persisted in `localStorage` key
  `polymath-ui-mode` (`"simple"` | `"advanced"` today).
- `simple.js`: `openAppUrl(p)` = `http://` + `location.hostname` +
  `:` + first published port from the project config + `/` — never
  `127.0.0.1`. Project badges LIVE / RUNNING / STOPPED / ERROR come
  from `GET /api/projects` + `GET /api/issues` (kind
  `container-failed`).
- `style.css`: dark theme, plain hex (no CSS variables). Reuse:
  `.cards` / `.card` / `.card-k` / `.card-v`, `.btn-big` (min 48 px),
  `.btn-link`, `.status-badge` (live/running/stopped/error),
  `.engine-card`, `.note`, `.disabled-note`, `.bad`. New tile classes
  go in `style.css` (§4).
- Routes verified by grep in `server.mjs` (only these exist — nothing
  else may be used):
  `GET /api/status` (engine, disk, mem, images/containers/volumes
  counts, dashboard RSS), `GET /api/projects`, `GET /api/containers`,
  `GET /api/images`, `GET /api/volumes`, `GET /api/networks`,
  `GET /api/versions`, `GET /api/issues`, `GET /api/jobs`,
  `GET /api/engine/log`, `GET /api/containers/:name/logs`,
  `GET /api/global` (incl. `dashboard.port`), `POST /api/jobs`
  (allowed types only: `run-probe`, `image-prune`, `volume-prune`,
  `image-build`), `POST /api/containers/:name/exec`,
  `POST /api/projects/:name/run|stop|restart|build|test|clean`,
  `GET /api/launcher/apps` (currently **always 409** — Phase 2/3 gate).
- There is **NO** route that reports prun version/availability, and
  **NO** route that runs an arbitrary host CLI. `POST /api/jobs`
  `run-probe` only runs a command inside a throwaway container image
  (`nerdctl run --rm --network host <image> <argv...>`); `prun run`
  takes a project, not a command. Tiles that need those routes render
  disabled with the reason (§3) — never faked data.

## 2. Layout

```
Header (unchanged: title, engine line, mode switch Launcher|Simple|Advanced)
<h2>Docker tools</h2>
.tile-grid — Containers, Images, Volumes, Networks, Engine, Logs, prun
<h2>Installed apps</h2>
.tile-grid — Hub, nginx, Dashboard, neofetch, jq
```

- `.tile-grid`: `display:grid; grid-template-columns:
  repeat(auto-fill, minmax(96px, 1fr)); gap:10px;` → 3 columns at
  390 px, 2 at 320 px. No horizontal scroll at 320 px.
- `.tile`: `<button type="button">` (whole tile is the tap target),
  min-height 88 px, background `#1c2126`, border `1px solid #2c343c`,
  radius 8 px, padding 10 px. Contents, top to bottom: inline SVG
  icon (24 px, `currentColor`, stroke style) OR a two-letter text mark;
  label (16 px, 600 weight); status/badge line (0.85 rem, muted
  `#9aa5ad`, or `.status-badge` colours for LIVE/RUNNING/STOPPED/
  ERROR). **Text/SVG only — no emoji as UI icons, ever.**
- Disabled tile: `opacity:0.5`, `cursor:default`, plus a one-line
  reason under the label in `.disabled-note` style. Disabled tiles
  are shown, never hidden (gui-design §5.2).
- Data: one `GET /api/status` + one `GET /api/projects` (+ `GET
  /api/jobs` for the Logs badge, `GET /api/global` for the Dashboard
  port) per load. Poll every 10 s while the view is visible; pause
  on `document.visibilitychange` hidden — same pattern as `simple.js`.
  A failed fetch shows `Failed to load: <message>` in plain words,
  never a silent empty grid.

## 3. Tile list

### 3.1 Docker built-in tools — tap opens the matching Advanced section

Tap behaviour for every live tool tile: `PM.showMode('advanced')`,
activate the tab, then `scrollIntoView` the section. The tile never
re-implements the section — it navigates to it.

| # | Tile | Badge / data source | Tap action |
|---|---|---|---|
| 1 | Containers | count from `GET /api/containers` (or `/api/status` `containers.count`) | Advanced → Maintenance → `#containers` |
| 2 | Images | count from `GET /api/images` (or `/api/status` `images.count`) | Advanced → Maintenance → `#images` |
| 3 | Volumes | count from `GET /api/volumes` (or `/api/status` `volumes.count`) | Advanced → Maintenance → `#volumes` |
| 4 | Networks | count from `GET /api/networks` | Advanced → Maintenance → `#networks` |
| 5 | Engine | `GET /api/status` `engine`: `Running` green / `DOWN` red + nerdctl client/server versions | Advanced → Live logs → Engine log section |
| 6 | Logs | running-job count from `GET /api/jobs` (status `queued`/`running`); `—` when none | Advanced → Live logs tab |
| 7 | prun | **COMING SOON — disabled.** No route reports prun version or availability; prun presence is only observable as a 409 (`prun not available on this host`) when a project action is attempted. Reason shown on tile: `No prun status route yet — backend must add GET /api/prun first.` Backend task, not frontend. | None (disabled) |

### 3.2 Installed apps — tap opens the app, or runs it

Ports are **read from `GET /api/projects` at runtime** (first
published port, same `firstPort` rule as `simple.js`) — never
hardcoded in the frontend. Expected values below are what the
verification agent checks on the laptop.

| # | Tile | Badge / data source | Tap action |
|---|---|---|---|
| 1 | Hub | `GET /api/projects` → project `podconnect-hub`: badge LIVE/RUNNING/STOPPED/ERROR (same logic as `simple.js`); port from its config (expected 3000) | If health live: open `http://<location.hostname>:<port>/` in a new tab (same `openAppUrl` logic as `simple.js` — never `127.0.0.1`). If not live: switch to Simple view, where the Hub card has Start/Stop. |
| 2 | nginx | `GET /api/projects` → project `nginx-demo`: same badge + port from config (expected 80) | Same as Hub. **Caveat (verify on laptop):** on this VM `nginx-demo` points at the `docker-demo` folder, whose `polymath.yaml` publishes port 3000, not 80 — the tile shows whatever the live config publishes; if that is not 80, the laptop config (not the tile) is wrong. |
| 3 | Dashboard | This page. Port from `GET /api/global` `dashboard.port` (expected 8888), fallback `location.port` | Open `http://<location.hostname>:<port>/` in a new tab. Badge: `This page`. |
| 4 | neofetch | **COMING SOON — disabled.** CLI tool, no web page, and no route runs a host CLI: `run-probe` only runs a command inside a container image, and no pinned image is verified to contain neofetch. Reason on tile: `No route runs host commands yet — needs a backend job type first.` Do not fake a web page for it. | None (disabled) |
| 5 | jq | **COMING SOON — disabled.** Same reason as neofetch. (`POST /api/containers/:name/exec` only execs inside an already-running container and does not prove jq is in any image.) | None (disabled) |

## 4. File boundary

| File | Action |
|---|---|
| `dashboard/public/launcher-view.js` | **NEW — frontend owns it.** Owns: tile definitions (§3), grid render into `#view-launcher`, badge fetching (§2), tap routing (mode/tab switch + `openAppUrl`-style links). Exposes `PM.loadLauncherView()`. Must NOT define `PM.renderLauncher` (that is the existing `launcher.js` widget) and must NOT read another file's internals except through `window.PM`. |
| `dashboard/public/index.html` | **TOUCH (small).** Add third mode button `<button id="mode-launcher" class="mode-btn">Launcher</button>`; add `<section id="view-launcher" class="view">` with the two `<h2>` headings + `<div id="launcher-grid-tools">` / `<div id="launcher-grid-apps">` mounts; add `<script src="/launcher-view.js"></script>` after `launcher.js`. Nothing else changes. |
| `dashboard/public/app.js` | **TOUCH (small).** Extend `showMode()` / `currentMode()` for the third value `"launcher"` (persisted in the same `localStorage` key); when mode is `launcher`, show `#view-launcher` and call `PM.loadLauncherView()`. No other behaviour changes. |
| `dashboard/public/style.css` | **TOUCH (additive only).** Add `.tile-grid` and `.tile` (+ `.tile:disabled`) rules per §2. No existing rule changes. |
| `dashboard/public/simple.js`, `advanced.js`, `launcher.js` | **DO NOT TOUCH.** No rewrites, no edits. |
| `dashboard/server.mjs`, `dashboard/state/*`, anything outside `dashboard/public/` | **DO NOT TOUCH.** Backend work (a `GET /api/prun` route; a host-CLI job type for neofetch/jq) is a separate design + backend task. |

## 5. Verification checklist (for the verification agent — phone over Tailscale, `http://100.89.172.2:8888/`)

- [ ] Mode switch shows Launcher | Simple | Advanced; Launcher opens the tile grid; Simple is still the default on first load; the choice persists across reloads.
- [ ] No horizontal scroll at 320 CSS px; every tile ≥ 64 px tap target; labels ≥ 16 px; no emoji anywhere in the view.
- [ ] Tool-tile counts match `GET /api/status` counts; Engine tile matches engine state (Running/DOWN + versions).
- [ ] Containers/Images/Volumes/Networks tiles land on Advanced → Maintenance at the right section; Engine/Logs tiles land on Advanced → Live logs (Engine log section).
- [ ] Hub tile: when live, Open goes to `http://100.89.172.2:3000/` (tailnet host, never `127.0.0.1`); when stopped, tap goes to the Simple view Hub card.
- [ ] nginx tile opens whatever port `GET /api/projects` reports for `nginx-demo` (expected 80 — flag it if the laptop reports otherwise; do not hardcode).
- [ ] Dashboard tile opens the dashboard itself in a new tab.
- [ ] prun, neofetch, jq tiles are present, disabled, and show their §3 reason lines — no fake data, no dead buttons that look live, no invented web page for the CLI tools.
- [ ] `simple.js`, `advanced.js`, `launcher.js` byte-identical to before; no file outside `dashboard/public/` touched; no new file except `launcher-view.js`.
- [ ] Polling pauses when the tab is hidden; grid re-loads on return.

## 6. Open questions (Shuvo's call — do not guess)

- **O-L1 — Should Launcher be the default view on the phone?**
  This design keeps Simple as default (gui-design §3.1). If Launcher
  should be the phone default, that is a one-line change to
  `currentMode()` — his call.
- **O-L2 — prun tile data:** `GET /api/prun` (`{available, version,
  path}`) is the backend route the tile waits on. Confirm the backend
  should add it, or drop the tile.
- **O-L3 — CLI Run:** neofetch/jq need a backend job type that runs a
  host command via argv (no shell). Confirm that is wanted at all —
  it widens the dashboard's power, so it is his call, not the
  frontend's.
