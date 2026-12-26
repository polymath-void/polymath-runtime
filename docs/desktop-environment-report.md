# Desktop Environment — Independent Verification Report

**Verifier:** independent verification agent (not the build agents)
**Date:** 2026-12-26 ~12:05–12:14 +06 (VM time 12:05–12:14 UTC)
**Scope:** VM only. The laptop was NOT touched. Nothing was activated:
the production dashboard on :8888 is still the old build
(`/api/desktop/apps` → 404 there), PLAN.md was not marked, and no
running container was restarted — the only containers created and
removed were my own fresh test containers (`polymath-dashboard-verify`,
`polymath-verify-term2`).
**Design:** `docs/desktop-environment-design.md` (§0, §1.8 V2/V3, §4.5,
§6 + D8).

## Overall verdict

**Tier 1 (guaranteed): PASS.** The desktop shell, taskbar, task manager
(Kill), themes, launch routes and the Xpra window manager all work as
designed on the VM, proven live — including minimize, resize and restore
(clicked for real through the Xpra client with CDP, not assumed).

**Tier 2 (window list / dashboard-side close/restore/raise): NOT
available on the VM — honest 503, by the known VM limit.** `nerdctl
exec` into a running container fails on this VM (`OCI runtime exec
failed: fail startup`, re-confirmed live), so `GET /api/desktop/windows`
and the window actions fail with a real error and the UI correctly
hides the Close button and the Window column instead of faking them.
Tier 2 was proven on the laptop by the builders (per the V2/V3 comment
in `server.mjs`); it is **not proven here and not claimed here**.

**One builder claim does NOT verify — the big correction.** The
other-apps agent's "5/5 apps verified" is true for *image built +
program running*, but **false for "window on the shared :100 screen"**:
Files, Text Editor, Calculator, Image Viewer and PDF Viewer are all
running with `DISPLAY=:99` — the Xvfb probe (`x11-probe`), not the
shared Xpra session. Only Terminal is on `:100`. Their windows do NOT
appear in the Desktop iframe as they stand. See §"Per-app table" and
§"What is still missing".

## Method (what was actually run)

- Rebuilt the dashboard image fresh from current `dashboard/` source:
  `polymath/dashboard:desktop-verify` (`b7ec8ce4bce4`; build layers were
  cache-identical to the builders' image, i.e. the source had not
  changed since their build). Ran it as `polymath-dashboard-verify` on
  spare port **8899** (`--network host`, `PORT=8899`, separate state dir
  in `/tmp`), then removed it. All API checks below are against :8899.
- Drove the real Desktop view in headless Chrome two ways:
  `tools/headless-chrome/shot.sh` (static screenshots) and Chrome DevTools
  Protocol (websocket-client, installed for this task) to click the
  Xpra minimize button, drag-resize a window, open the Start menu and
  the task manager, and restore a minimized window from Xpra's own
  Open Windows list — with DOM state read back after each step.
- Cross-checked every container claim with `nerdctl inspect`
  (env/mounts/PID) and host `/proc/<pid>/cmdline`.

## Endpoint checks (test dashboard :8899)

| Check | Result |
|---|---|
| `GET /` | 200 |
| `GET /api/health` | 200 |
| `GET /api/status` | 200 (engine containerd running, nerdctl v2.4.4) |
| `GET /api/desktop/apps` | 200, 7 apps, 6 running, Firefox `image_built:false` |
| `GET /api/launcher/apps` | 200 — the 409 gate is gone for desktop apps |
| `GET /api/display/xpra` | 200 `{"status":"up","display":":100","size":"1600x1000"}` |
| `GET /api/desktop/windows` | **503 honest**: `xpra window list unavailable`, detail is the live `nerdctl exec` failure |
| `POST /api/desktop/windows/1/close` and `/raise` | **503 honest**: `xpra window action unavailable`, same detail |
| `POST /api/desktop/apps/terminal/launch` | 200 `already_running:true` |
| `POST /api/desktop/apps/firefox/launch` | 409 `image not built — run prun build --app` |
| `POST /api/desktop/apps/nope/launch` | 404 `unknown desktop app` |
| `GET /desktop.js`, `/desktop.css`, `/desktop-icons.js` | 200 |
| `GET /xpra/` | 200, 57,367 bytes HTML; `GET /xpra` → 302 to `/xpra/` |
| `GET /desktop-catalog.json` | 404 — non-issue: the catalog is server-only, no client code fetches it |

## Per-feature verdicts

| Feature | Verdict | Evidence |
|---|---|---|
| Open (launch → window in iframe) | **PASS** (terminal only on :100) | Two xterm windows in ONE `/xpra/` iframe, cascaded, Xpra title bars with min/max/close — `verify-desktop-linux-2.png`. The second window was my own fresh test container `polymath-verify-term2` (xterm, `DISPLAY=:100`); the first is `polymath-terminal`. Xpra logs confirm the clients connected (`title= xterm`, `startup complete`). The visible xterm shows a real shell prompt `polymath@htch-runtime:~$`. |
| Minimize (Xpra chrome) | **PASS** | Clicked the minimize button on xterm #1 via CDP: its DOM went `display:block → display:none`, height 350 → 0; xterm #2 stayed visible — `verify-cdp-minimized.png`. |
| Restore — dashboard-side | **FAIL on VM (Tier 2, honest)** | `POST /api/desktop/windows/<wid>/restore` → 503 (exec blocked). The taskbar has no minimized marker and no restore path without Tier 2, exactly as the design says for Tier 1. |
| Restore — Xpra's own window list | **PASS** | Xpra toolbar "Open Windows" lists both xterms (incl. the minimized one) — `verify-cdp-openwindows.png`. Clicked the minimized entry: both windows `display:block` again (488x350 + 610x432) — `verify-cdp-restored.png`. This is the design's documented fallback (§1.5) and it works. |
| Resize (drag edge/corner) | **PASS** | Dragged the SE handle +120/+80 via CDP: window 488x350 → **610x432** — `verify-cdp-resized.png`. |
| Taskbar | **PASS** | 6 running-app entries + 9-dot Start + clock, in both theme screenshots. Driven by container state (`/api/desktop/apps`), no invented entries. |
| Task manager | **PASS** | Start menu → Task manager opens a real table: 6 rows (App / Container / Status / CPU % / Memory / Actions), **Kill buttons only, no Window column, no Close button** — correct Tier 1 behaviour while the windows route 503s. CPU/mem show `—` (VM nulls, honest) except PDF `0.0% / 0.0 B` — `verify-cdp-taskmgr.png`. |
| Kill (task manager path) | **PASS** | The task-manager Kill button wires to the `container-stop` job. Proven on my fresh test container: `POST /api/containers/polymath-verify-term2/stop` → job `done`, exit 0; container `Exited (15)`; its window vanished from the iframe (2 windows → 1). The desktop stop route itself (`POST /api/desktop/apps/<id>/stop`) was NOT exercised on a real app — that would have stopped a builder container; the underlying job type is the same `container-stop`. |
| Start menu | **PASS** | 7 tiles; Firefox greyed with `Image not built — run prun build --app.`; 6 × `Running`; Theme switch; Task manager / Close menu — `verify-cdp-menu2.png`. |
| Linux theme | **PASS (screenshot)** | Dark taskbar, left-aligned entries, 9-dot Start, dark background — `verify-desktop-linux.png` / `verify-desktop-linux-2.png`. |
| Windows 11 theme | **PASS (screenshot, via `?theme=win11`)** | Light centred taskbar, 4-pane blue Start glyph, blue accent — `verify-desktop-win11.png`. |
| Theme persistence | **PARTIAL — code only** | `localStorage["polymath-desktop-theme"]` + `?theme=` deep-link are in `desktop.js` (`getTheme`/`applyTheme`) and the deep-link is screenshot-proven. Persistence *across a reload in the same browser* was NOT screenshot-proven: every headless run uses a fresh profile. Needs one real-browser reload on the laptop. |
| Firefox tile disabled, not faked | **PASS** | Disabled with the reason in the Start menu, in the Launcher "Desktop apps" tiles (`verify-launcher-tall.png`), and in the API (`image_built:false`). Launch returns an honest 409. |
| §0 Outcome A — Firefox rewired (on disk) | **PASS (VM side)** | `apps/firefox/Dockerfile` installs only `firefox-esr` + `fonts-liberation` (no xpra/xvfb); `apps/firefox/start.sh` is plain `exec firefox-esr`. Same no-xpra rule in the other app Dockerfiles. The *laptop* half of Outcome A (polymath-xpra live there) **cannot be verified from the VM** — no laptop touch in this task. |
| Direct launch D8 (`scripts/launch-desktop.sh`) | **PASS (logic; on-screen unproven)** | No `DISPLAY` → exit **2** with the honest message. With `DISPLAY=:0` + stub browser + `--no-start --dry-run` against the live test dashboard: exit **0**, exact argv `/tmp/stubbin/chromium --app=http://127.0.0.1:8899/#desktop --start-maximized` (readiness checks for `/api/health` + `/api/display/xpra` passed live). No browser on PATH → exit **3**. The visible full-screen window on a real X server **cannot be proven on the VM** — laptop step, still open. |
| No regression (Simple / Advanced / Launcher / `/xpra/`) | **PASS** | Simple renders with engine line green (`verify-simple.png`); Advanced Analysis renders (32 images, 15 containers, projects table — `verify-advanced.png`); Launcher renders Docker tools + Installed apps + Desktop apps tiles (`verify-launcher-tall.png`); `/xpra/` serves 200. |

Notes on things that look odd but are not defects:
- `engine: checking…` in the Desktop/Launcher screenshots is
  screenshot timing, not a regression: `loadEngineLine()` only runs
  when Simple/Advanced analysis loads (the Simple screenshot shows it
  green and correct).
- The themed desktop *background* is invisible while Xpra is up: the
  iframe fills the desktop area, and Xpra owns what is inside it
  (design §1.3 gap 2). The themes change the taskbar, menu, task
  manager and switcher — all screenshot-proven — not the screen area.
- Two early screenshots (`verify-desktop-linux.png`,
  `verify-xpra-direct.png`) caught the Xpra client mid-handshake
  ("Opening WebSocket connection"); the 30 s-budget shots supersede
  them and show the connected windows.

## Per-app table

| App | Image exists (id matches builder claim) | Container Up | Program process runs (host PID) | DISPLAY | Window in the :100 iframe |
|---|---|---|---|---|---|
| Terminal (`xterm`) | yes — `2a2df3e4ed00` ✓ | yes | yes — `xterm` | **`:100`** | **YES — proven, with prompt** |
| Files (`thunar`) | yes — `fa079b104bd5` ✓ | yes | yes — `thunar` | `:99` (Xvfb probe) | **NO** |
| Text Editor (`mousepad`) | yes — `b308d3df2be9` ✓ | yes | yes — `mousepad` | `:99` (Xvfb probe) | **NO** |
| Calculator (`gnome-calculator`) | yes — `3a9f1a895d93` ✓ | yes | yes — `gnome-calculator` | `:99` (Xvfb probe) | **NO** |
| Image Viewer (`ristretto`) | yes — `d94068d05935` ✓ | yes | yes — `ristretto` | `:99` (Xvfb probe) | **NO** |
| PDF Viewer (`evince`) | yes — `38aede3ca2ff` ✓ | yes | yes — `evince` | `:99` (Xvfb probe) | **NO** |
| Firefox (`firefox-esr`) | **NO — no VM image** (correct) | no | n/a | n/a | **NO — tile honestly disabled** |

How the `:99` finding was established: `nerdctl inspect --format`
on each container — Files/Editor/Calculator/Image Viewer/PDF all show
`DISPLAY=:99` with the `polymath-xpra-sockets` volume mounted, while
`x11-probe` runs `Xvfb :99 -screen 0 1600x1000x24` and the volume holds
both `X99` and `X100` sockets. `polymath-xpra`'s own logs show only
`title= xterm` windows, never thunar/mousepad/etc. The five `:99`
containers were created 11:23–11:47, *before* `polymath-xpra` was
created at 11:51 — consistent with the other-apps agent's own note
that it verified via the `:99` probe "because the VM Xpra image was
broken then". The programs are genuinely running; they are simply
drawing on the wrong screen.

## Tier 1 vs Tier 2 verdict

- **Tier 1: SHIPPED and VERIFIED on the VM** (launch, taskbar from
  container state, task manager with Kill, themes, honest disabled
  states). The one Tier 1 gap is the five `:99` apps above — they are
  built and running but not on the desktop screen.
- **Tier 2: SHIPPED in code, NOT VERIFIED on the VM, correctly
  degraded.** The routes exist (`GET /api/desktop/windows`,
  `POST /api/desktop/windows/<wid>/{close,restore,raise}`) and return
  honest 503s because `nerdctl exec` is blocked on this VM; the client
  degrades to Tier 1 (no Close button, no Window column, no minimized
  markers). The V2/V3 probes were proven on the laptop by the builders
  (comment in `server.mjs`); that proof was not re-checked here.

## Screenshots (all in `docs/gui-screenshots/`)

- `verify-desktop-linux-2.png` — **key proof**: 2 xterm windows in one
  iframe, Xpra title bars, taskbar with 6 apps (Linux theme).
- `verify-desktop-linux.png` — Linux theme, taskbar, Xpra client
  mid-handshake (superseded by linux-2).
- `verify-desktop-win11.png` — Windows 11 theme (`?theme=win11`):
  light centred taskbar, 4-pane Start.
- `verify-cdp-minimized.png` — after minimize click: 1 window left,
  real shell prompt visible.
- `verify-cdp-resized.png` — after SE drag: window 610x432.
- `verify-cdp-openwindows.png` — Xpra Open Windows list shows both
  xterms (minimized one included).
- `verify-cdp-restored.png` — after restore: both windows back.
- `verify-cdp-menu2.png` — Start menu: 7 tiles, Firefox disabled
  with reason, theme switch.
- `verify-cdp-taskmgr.png` — Task manager: 6 rows, Kill only.
- `verify-cdp-xpra-menu.png` — Xpra main menu (Start/Server/
  Information/Reload/Disconnect).
- `verify-cdp-taskbar.png`, `verify-cdp-before.png` — intermediate
  states.
- `verify-simple.png`, `verify-advanced.png`,
  `verify-launcher.png`, `verify-launcher-tall.png` — no-regression
  proof (Launcher tall shot shows the disabled Firefox tile).
- `verify-xpra-direct.png` — direct `/xpra/` load, mid-handshake.

## What is still missing + why

1. **Five apps on the wrong display (`:99` → `:100`).** Fix: stop
   `polymath-files/editor/calculator/image-viewer/pdf` and relaunch
   them through the dashboard launch route (`POST
   /api/desktop/apps/<id>/launch`, which runs `nerdctl run` with
   `DISPLAY=:100` + the socket volume) — that also exercises the real
   launch path for all five, which has never run end-to-end on the VM
   (only `already_running` was exercised). Not done here: it restarts
   running containers, which this task forbade.
2. **Tier 2 on the VM.** Blocked by the VM sandbox (`nerdctl exec`
   fails); it can only be proven on the laptop, where exec works.
   Nothing to fix in the dashboard code for this.
3. **`prun` has no `display_mode`.** Confirmed live: `prun --help`
   and `prun run --help` show no display/xpra flags. The dashboard
   works around it by running `nerdctl` directly for desktop apps
   (`desktop-app-run` job in `server.mjs`). A prun `display_mode`
   is still the proper fix, not done.
4. **Laptop activation + real-eyes check.** The production dashboard
   (:8888) is still the pre-desktop build; activating the new
   dashboard, the `:99`→`:100` relaunch, the theme-persistence reload,
   and the D8 on-screen proof (`polymath-desktop` opening full-screen)
   all need the laptop. None of that was touched here.
5. **Firefox on the VM.** No image, by design (laptop-only build);
   its tile is honestly disabled. Building it on the VM was not
   attempted and is not required for the VM verdict.
6. **Two windows of *different* apps in one iframe.** Proven only
   for two xterms (the only app on `:100`). Once item 1 is fixed,
   re-verify with e.g. Terminal + Files side by side.
