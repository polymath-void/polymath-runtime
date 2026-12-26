# Desktop Environment Design — Polymath Runtime Hub

Status: DESIGN ONLY — not approved, nothing built. Shuvo's order
(2026-12-26): a full desktop environment in the Hub GUI — multiple apps
opening, minimizing, resizing, taskbar, built-in task manager, Linux +
Windows 11 visual themes, Linux built-in apps (terminal first) as container
apps linked in the GUI.

This doc is ADDITIVE. It does not rewrite `dashboard/server.mjs`
(1,765 lines), `dashboard/public/index.html`, `app.js`, `simple.js`,
`advanced.js`, `launcher.js`, `launcher-view.js`, or `style.css`, and it
does not rebuild `apps/firefox/`. It adds one new view ("Desktop"), new
files, new routes, and new `apps/<name>/` entries. Review gate #25
applies: no activation, no PLAN.md change, until Shuvo approves this doc.

Build order: VM first (decision #45). The VM has no screen — VM
verification is the dashboard + Xpra proxy + container state, with
screenshots of the desktop shell; the laptop is the real-eyes check
after VM verification. Laptop MCP is flaky (403 twice on the morning
of 2026-12-26, back by ~12:15) — retry once after 60 s if it drops.

Related docs (read before building):
- `docs/xpra-builtin-design.md` — decisions #47–#53, Xpra as the
  DEFAULT screen, one shared session `:100`, 1600x1000 pin, `/xpra/`
  proxy. This doc consumes that design; it does not redo it.
- `docs/package-install-plan.md` — decisions #39–#46, app image
  pattern (`polymath/runtime:base-bookworm` + apt at build time,
  `prun build --app`).

## 0. Pre-build verification — the one fact that decides everything

**GAP FOUND (do not skip): the live Firefox topology contradicts the
shared-session design.** The xpra-builtin-design doc (#47–#49) says
one shared Xpra service (`polymath-xpra`, display `:100`, port 10000)
and apps that draw on it through a socket mount, with no xpra inside
the app image. But the Firefox app AS IT EXISTS ON DISK does the
opposite:

- `apps/firefox/Dockerfile` installs `xpra xpra-html5 xvfb` INSIDE
  the Firefox image (base `polymath/runtime:base-bookworm`).
- `apps/firefox/start.sh` runs its OWN server:
  `xpra start :100 --start-child=firefox-esr --bind-tcp=100.89.172.2:10000
  --html=on --xvfb="Xvfb -screen 0 1600x1000x24" --no-daemon`
  — its own session, its own port bind, its own display.

A desktop with several apps in ONE shared session is impossible while
each app starts its own Xpra server: two servers would fight over
display `:100` and port 10000, and each app's window would live in a
different HTML5 client, not one desktop. The task handoff said a
`polymath-xpra` container runs on the laptop — that was NOT verified
on disk in this design pass (no laptop touch allowed). Before any
desktop build, the Build agent must verify on the laptop, in this
order:

1. Does `polymath-xpra` exist and run (`nerdctl ps`, `xpra list`)?
2. Does `polymath-firefox` still run its own in-container Xpra server
   (check its start.sh / process list), or was it already rewired to
   the shared socket?
3. Which one actually serves port 10000 / the `/xpra/` proxy?

**Outcome A (shared service is live, Firefox already rewired):**
proceed with this doc as written.
**Outcome B (Firefox still self-hosts Xpra, no shared service):**
the FIRST build step is the rewire, and it is a Firefox change, not a
desktop change: strip `xpra xpra-html5 xvfb` from the Firefox image,
replace `start.sh` with a plain `exec firefox-esr` (DISPLAY comes
from prun, `:100`), and let prun start `polymath-xpra` before the app
(per xpra-builtin-design §4). That rewire needs its own review — it
touches the one proven GUI app — and the desktop build does not start
until Firefox's window is proven again in the shared session.
**Outcome C (both run, two servers):** stop one. Two Xpra servers on
one host is a defect, not a fallback.

Owner of this check: Build agent, step 0, laptop, before any file
is written. It is NOT Shuvo's question — it is a fact to look up.

## 1. Window manager — how Xpra windows become GUI windows

### 1.1 The one-sentence answer

Each app's window is drawn by Xpra's own HTML5 client inside ONE
iframe (`/xpra/`) that fills the desktop area; the dashboard does NOT
re-implement Xpra's window rendering — it builds its own desktop shell
(taskbar, window list, themes) AROUND that iframe, and drives
minimize/restore/close through the dashboard backend talking to the
Xpra server, because the dashboard cannot reach inside the Xpra
client's JavaScript.

### 1.2 What the Xpra HTML5 client already does (verified, not assumed)

The HTML5 client served by Xpra (`xpra-html5`, same package the
Firefox image already installs) has its OWN window manager — this is
confirmed by its public changelog and its window-manager API surface:

- Every forwarded app window renders as a floating HTML element with
  its own title bar (app title + app icon), draggable by the title
  bar, resizable, with minimize / maximize / close controls.
  Evidence: xpra-html5 changelog entries for "window dragging",
  "minimization bugs", "focus and raise windows when their title bar
  is clicked", "windows that shouldn't be collapsible can be collapsed
  but not restored back", "modal windows should not be minimized",
  "desktop windows should be shown fullscreen" (v20.0), and the
  `XpraWindowManager` methods `minimize / maximize / moveResize /
  close / setActiveWindow`.
- It shows ALL windows of the one shared session `:100` at once —
  like windows on one screen. That is exactly decision #49 (one
  shared session, not one per app), and it is why §0 matters: the
  multi-window desktop only exists if there is one session.

### 1.3 What the HTML5 client can NOT do — the honest gaps

1. **The dashboard cannot see or control the client's windows from
   outside the iframe.** The HTML5 client is Xpra's JavaScript,
   served from the Xpra server through the `/xpra/` proxy. It exposes
   no documented postMessage API and no window-list API to the
   embedding page. The dashboard page therefore cannot enumerate open
   windows, read their titles, or tell the client to minimize /
   restore / focus a specific window. Any design that claims the
   dashboard taskbar "clicks to focus window X inside the iframe"
   by DOM scripting is fake. The taskbar is driven by CONTAINER
   state + the backend window list (§1.6), not by scripting the
   iframe.
2. **The client's window chrome cannot be themed by the dashboard.**
   Title-bar colour, buttons and fonts inside the iframe are Xpra's
   own CSS. The Linux / Windows 11 themes (§2) style the dashboard's
   OWN shell — the desktop background, the taskbar, the dashboard's
   window frames (see §1.5) — not the inside of the Xpra iframe.
   The Xpra client does have a "window border" option (changelog
   v21.0: "support the window border provided by the server, which
   can be overriden from the connect dialog's advanced options"),
   but that is a server-side Xpra setting, not a dashboard theme
   switch, and it is NOT part of v1. Do not promise themed Xpra
   title bars in v1.
3. **No per-window "close the window but keep the container" via the
   client alone from outside.** Closing from the dashboard means
   either asking the Xpra server (see §1.6, to be verified) or
   stopping the container. There is no dashboard-side "close window
   only" button that is proven to work in v1 — see §1.7.
4. **The client is one screen, not one window per app.** There is no
   "one iframe per app" mode: every app window lives in the same
   iframe, the same 1600x1000 virtual display. The dashboard must
   never open a second `/xpra/` iframe for a second app — two
   iframes would be two views of the SAME session, doubling
   bandwidth and confusing focus. One iframe, always.

### 1.4 The architecture (chosen)

```
Dashboard "Desktop" view
├── Desktop area (fills the view, 1600x1000 virtual space scaled to fit)
│   └── ONE <iframe src="/xpra/"> — the Xpra HTML5 client.
│       Inside it, Xpra renders every app window, draggable /
│       resizable / minimizable / closable with Xpra's own chrome.
├── Taskbar (dashboard-owned, bottom in Linux theme, bottom-centred
│   in Windows 11 theme) — driven by backend data, §1.6.
└── Task manager panel (dashboard-owned overlay) — driven by
    backend data, §1.7.
```

Why this shape and not the alternatives:

- **Chosen: one shared iframe + dashboard shell.** Least code, uses
  Xpra's proven window manager, zero per-app work, matches
  decisions #49/#50.
- **Rejected: dashboard-owned window frames around a per-app Xpra
  view.** There is no per-app Xpra view to frame (one session, one
  client). Building fake frames around the single iframe would
  double-drag (dashboard frame + Xpra title bar) and break Xpra's
  own move/resize.
- **Rejected: one iframe per app.** Same session twice; see gap 4.
- **Rejected: replacing the HTML5 client with a custom Xpra client.**
  Re-implementing the Xpra wire protocol in the dashboard is a
  multi-week project, not a desktop view. Never in v1.

### 1.5 Open / move / resize / minimize — the real behaviour

- **Open (§1.6):** tap a tile in the Launcher view or an icon on the
  desktop/taskbar → `POST /api/desktop/apps/<id>/launch` (§4) →
  server starts the app container (prun, `display: xpra` default) →
  the app's window appears inside the `/xpra/` iframe, positioned by
  the app itself (Xpra places new windows cascaded; the dashboard
  does not set the position — it cannot). The Desktop view auto-switches
  to foreground when a launch succeeds, so the user sees the window
  appear. If the Xpra session is down, the launch fails with the real
  error (per xpra-builtin-design §4 ordering rule), never a fake
  window.
- **Move:** drag the window's title bar INSIDE the iframe (Xpra's
  own dragging). The dashboard does not implement dragging — it
  cannot, the window lives in Xpra's DOM. Touch: Xpra HTML5 supports
  pointer drag; on the phone it works through the iframe, same as
  the Firefox proof.
- **Minimize:** click the minimize button on the window's title bar
  inside the iframe (Xpra's own minimize — the window collapses and
  Xpra keeps it in its own window list). Restore: the dashboard
  taskbar's entry for that app (see §1.6) sends a restore request
  to the backend (§1.6, route `POST /api/desktop/windows/<wid>/restore`);
  if that backend restore is NOT proven in build verification, the
  fallback is documented, not hidden: the user restores from Xpra's
  own window list inside the iframe (the client shows minimized
  windows in its floating menu / Alt-Tab preview). The build agent
  must prove one of the two paths and record which one shipped.
  Minimizing from the DASHBOARD taskbar (a "—" button on the taskbar
  entry) is v2 — it needs the same unproven server control as
  restore, and v1 does not fake it.
- **Resize:** drag the window edge/corner INSIDE the iframe (Xpra's
  own resize). The dashboard adds no resize handles — Xpra already
  has them.
- **Max size (the 1600x1000 pin):** the virtual display is pinned to
  1600x1000 (decision #52). A window can never be bigger than the
  display: Xpra clamps it. "Maximize" inside the iframe means
  "fill the 1600x1000 virtual display", NOT fill the user's physical
  screen. If the browser window is smaller than 1600x1000 (a phone),
  the iframe scales the whole virtual display down to fit
  (Xpra's `--video-scaling` stays on, per xpra-builtin-design §5),
  so a maximized window still fits. If a user drags a window partly
  off the virtual display edge, Xpra clips it — the dashboard does
  not add scrolling. The desktop area in the dashboard is sized to
  the iframe's aspect (16:10) and letterboxed; it never scrolls.
- **Close (window):** click the X on the window's title bar inside
  the iframe (Xpra's own close — it closes the app's window; for
  most apps this quits the app, and the container then exits).
  Dashboard-side close is the task manager's Close/Kill (§1.7).

### 1.6 Taskbar

Dashboard-owned, rendered by `desktop.js` (§4), NOT by Xpra.

- **Shows:** one entry per RUNNING desktop app: icon (inline SVG,
  §2) + title (the app's display name from the catalog, §3).
  Source of truth: `GET /api/desktop/apps` (§4) — the server lists
  app containers (`polymath-<app>`) from `listContainers()` and
  joins each to the catalog entry. A running container = a taskbar
  entry. No entry is ever invented for a container that is not up.
- **Click:** focuses the app. Honest limit: the dashboard cannot
  reach into the iframe to raise one Xpra window (gap 1). So click
  does the two things that ARE possible: (a) it brings the Desktop
  view / iframe to the front and focuses the iframe element, and
  (b) it calls `POST /api/desktop/windows/<wid>/raise` — IF the
  build agent proves an `xpra control` / `xpra info` path that can
  raise a window by id (see §1.8 verification item V3). If V3
  fails, click = (a) only, and the doc records that plainly: the
  user then clicks the window's title bar inside the iframe to
  raise it. The taskbar never pretends to raise a window it did
  not raise.
- **Minimized state:** an app whose window is minimized inside Xpra
  still shows its taskbar entry (container still running); the
  entry gets a "minimized" marker (dimmed underline) ONLY if the
  backend window list (§1.8) reports the window iconic — otherwise
  no marker is shown, never guessed.
- **Right-click / X to close:** right-click on a taskbar entry opens
  a small dashboard menu: "Close window" and "Kill app" — the same
  two actions as the task manager (§1.7). The X button on the
  taskbar entry (where the theme shows one) is "Close window".
  On touch (phone, no right-click) a long-press opens the same menu.
- **Start / menu button:** left end of the taskbar (Linux theme) or
  centred group (Windows 11 theme, §2). Opens the app menu: the
  catalog grid (§3) + theme switch + task manager entry. It is a
  dashboard menu, not a Linux start menu — it lists container apps
  only.

### 1.7 Task manager

A dashboard-owned overlay panel (opened from the taskbar or the app
menu), rendered by `desktop.js`. It lists RUNNING desktop apps AND
their containers — one row per app container:

| Column | Source (exact) |
|---|---|
| App (icon + name) | catalog entry (§3), joined by container name `polymath-<app>` |
| Container | `GET /api/containers` (`listContainers()`: `name`, `image`, `status`, `created`) |
| Status | same: `status` string (`Up …` / `Exited …`), shown verbatim |
| CPU % | `GET /api/containers/<name>/stats` (`cpu_percent`) — may be `null` on the VM (zero cgroup controllers; the server code already documents this) and real on the laptop. Null is shown as "—", never invented. |
| Memory | same route (`mem_usage_bytes` / `mem_limit_bytes`), null → "—" |
| Window | `GET /api/desktop/windows` (§1.8, NEW) — window title + state, only if V2 proves it; otherwise the column is omitted, not faked |
| Actions | Close / Kill (below) |

- **Close (close window):** `POST /api/desktop/windows/<wid>/close`
  (NEW, §4). Intended meaning: ask the Xpra server to close that
  window, container keeps running if the app survives without its
  window (most GUI apps quit when their last window closes — the
  row then disappears on the next poll because the container
  exited). This route is CONDITIONAL on verification item V3 (§1.8):
  if no server-side window-close command is proven, the route is
  NOT shipped and the task manager offers Kill only. No fake Close.
- **Kill (stop container):** `POST /api/containers/<name>/stop`
  (EXISTS — enqueues a `container-stop` job, same path the Advanced
  view already uses). This is the guaranteed action in v1: it stops
  the container, the window vanishes from the iframe, the taskbar
  entry disappears on the next poll. There is also "Remove" via the
  existing `POST /api/containers/<name>/remove` — NOT in the task
  manager v1 (stop is enough; remove deletes the container and
  invites accidents).
- **Polling:** the task manager polls `GET /api/containers` + stats
  every 5 s while open (same cadence style as the launcher badges),
  and stops polling when closed. No live stream in v1.
- **Scope:** desktop app containers ONLY (`polymath-<app>` from the
  catalog). The Hub, engine and other project containers are NOT
  listed here — they already have the Advanced view. The task
  manager is a desktop tool, not a second containers page.

### 1.8 The window-list problem — what the backend can and cannot know (verification items)

The dashboard backend (Node, `server.mjs`) talks to containers
through `nerdctl` today. It has NO Xpra protocol client. There are
exactly two honest ways for the backend to learn about Xpra windows,
and the build agent must probe BOTH on the live `polymath-xpra`
container and ship whichever proves out:

- **V2 — `xpra info :100` (read):** run
  `nerdctl exec polymath-xpra xpra info :100` (or `xpra info` via
  the dashboard's existing `container-exec` job path) and check
  whether its output lists windows (id, title, geometry, iconic
  state). If yes: `GET /api/desktop/windows` parses that output
  and returns `[{ wid, title, app, iconic, geometry }]`. If the
  output has no usable window list, the route is NOT shipped and
  the taskbar/task manager run on container state alone.
- **V3 — `xpra control :100 …` (write):** run
  `nerdctl exec polymath-xpra xpra control :100 --help` (or the
  server's `xpra control` command list) and check for a window
  close / iconify / raise command. Xpra's server-side control
  interface is version-dependent and NOT assumed here — the build
  agent reads the live `--help` output and records the exact
  command names. If a close/iconify/raise command exists, the
  backend routes `POST /api/desktop/windows/<wid>/{close,restore,
  raise}` shell out to it (through the existing job queue, same as
  container actions). If no such command exists, those routes are
  NOT shipped — minimize/restore/close stay inside the iframe
  (Xpra's own chrome) and the dashboard offers Kill only.

V2 and V3 are BUILD-TIME probes, not design assumptions. The design
ships in two tiers and says so upfront: **Tier 1 (guaranteed)** —
launch from the launcher/taskbar, taskbar from container state,
task manager with Close-via-Kill (container stop), themes; **Tier 2
(only if V2/V3 prove out)** — window titles + minimized markers in
the taskbar, dashboard-side minimize/restore/raise/close. Tier 2 is
never faked into Tier 1.

## 2. Themes — Linux + Windows 11

Theme switching is a REAL switch, not a label. Mechanism: one CSS
variable set per theme + one icon set per theme, toggled by a
`data-theme` attribute on the desktop root element, stored in
`localStorage` under key `polymath-desktop-theme` (`"linux"` |
`"win11"`), read on Desktop view load, applied before first paint
(no flash). The setting is per-browser (a display preference, like
the screen-mode setting is per-runtime — the two are different
settings and must not be confused: screen mode lives server-side in
the runtime config per xpra-builtin-design §4.5; theme lives in the
browser's localStorage).

Files: ONE new file, `dashboard/public/desktop.css` — both themes
live in it as `[data-theme="linux"]` and `[data-theme="win11"]`
variable blocks, plus shared desktop layout. No changes to the
existing `style.css` (the desktop view is a new view; its CSS is
self-contained, so Simple/Advanced/Launcher cannot regress).
Icons: inline SVG only, defined in `desktop.js` (same convention as
`launcher-view.js` `ICONS` — 24 px, `currentColor`, stroke style).
No hotlinked URLs, no icon font CDN, no expiring links — ever.
Theme-specific icon shapes (e.g. the Start button) are two SVG
variants in the same file, switched by the same `data-theme`.

### 2.1 Linux theme (default)

- **Window chrome (dashboard shell):** the desktop area itself has
  no dashboard-drawn window frames (windows live in the iframe,
  §1.5). The chrome the theme owns is the taskbar + app menu +
  task manager panel: flat, square corners (2 px radius), dark
  charcoal `#2b2b2b` taskbar, light text `#ececec`, thin 1 px top
  border `#454545`. Task manager panel: dark `#333333` surface,
  square corners.
- **Taskbar:** bottom edge, full width, height 48 px, left-aligned:
  Start button (left), then app entries left-to-right, clock at the
  far right. Start button: 9-dot grid SVG ("Show Applications",
  GNOME-style) in a square button.
- **Icons:** GNOME/Adwaita-style: simple stroke icons, 24 px,
  `currentColor`, rounded joins — same stroke style as the existing
  launcher `ICONS` so the desktop matches the rest of the Hub.
  App icons are the per-app SVGs in §3.
- **Background:** dark slate desktop `#1e2a32` with a subtle radial
  vignette (pure CSS, no image). No wallpaper file in v1.
- **Fonts:** system stack — `system-ui, "Segoe UI", Roboto, sans-serif`
  (same as the Hub). No webfont download.
- **Accent:** Mint green `#87cf3e`-ish? No — pick the Hub's own
  accent so the desktop matches the dashboard: use the existing
  Hub accent variable value (read it from `style.css` at build
  time; do NOT invent a second accent). Active taskbar entry:
  accent underline, 3 px. Focused window marker: accent left
  border on the taskbar entry.

### 2.2 Windows 11 theme

- **Window chrome (dashboard shell):** taskbar + app menu + task
  manager panel: light `#f3f3f3` surfaces (dark text `#1b1b1b`),
  8 px rounded corners, soft shadow
  `0 8px 24px rgba(0,0,0,.18)`, 1 px border `#e0e0e0`.
  Task manager panel: white `#ffffff` card, 8 px radius.
- **Taskbar:** bottom edge, full width, height 48 px, CENTRED
  entries (Windows 11 style): Start button + app icons centred as
  a group; clock + tray at the far right; a thin 1 px top border
  `#e5e5e5`. Start button: four-pane Windows logo SVG (four equal
  squares, accent blue `#0078d4`) in a rounded button.
- **Icons:** Fluent-style: filled shapes with rounded corners,
  slightly heavier stroke (2 px) and soft corners — still inline
  SVG, same 24 px box. The per-app glyph stays the same shape as
  the Linux theme (a terminal is a terminal); only the START button
  glyph and the taskbar styling change, plus icon containers get
  the 6 px rounded background chip Windows 11 uses.
- **Background:** light blue-grey gradient
  `linear-gradient(160deg, #c7e0f4, #e8f1f8 55%, #dbeafe)` (pure
  CSS, no image) — the "Bloom" feel without a wallpaper file.
- **Fonts:** `"Segoe UI Variable", "Segoe UI", system-ui, sans-serif`
  (falls back cleanly on the laptop's Mint + the phone).
- **Accent:** Windows blue `#0078d4`. Active taskbar entry: accent
  underline 3 px + light accent tint background `#e5f1fb`.
  Focused marker: same accent.

### 2.3 Theme switcher (real)

- Location: the app menu (Start button) + a small switch in the
  Desktop view header. Two options, "Linux" / "Windows 11".
- Behaviour: sets `data-theme` on `#view-desktop`, writes
  `localStorage["polymath-desktop-theme"]`, re-renders taskbar +
  menu icons from the theme's icon set. No page reload, no server
  call. Default when nothing is stored: `"linux"`.
- Proof it works (build checklist): switch to Windows 11 → taskbar
  centres, Start glyph becomes the four-pane logo, background
  turns light, accent turns `#0078d4`; reload the page → Windows 11
  persists; switch back → Linux returns. A switch that only changes
  a label is a defect.

## 3. App catalog (7 apps — every one is a real X11 program)

Rule applied: an app is in the catalog only if a real X11 program
exists for it. No fake apps. All GUI apps need the Xpra screen
(`display: xpra`, the default — no per-app field needed, decision
#53). All images build FROM `polymath/runtime:base-bookworm` with apt
at build time (proven pattern from `apps/firefox/`), one container
per app, container name `polymath-<app>`, `DISPLAY=:100` via the
shared socket mount (per xpra-builtin-design §2 — after the §0
rewire, if needed). Memory budget: the laptop has 8 GB total and
Firefox alone takes 2048 MB — the catalog keeps every other app
small (256–512 MB) so 3–4 apps can run together.

| # | App (launcher name) | Real X11 program | Image plan (base + apt) | RAM | Icon (inline SVG, §2) |
|---|---|---|---|---|---|
| 1 | Terminal | `xterm` (package `xterm`) — the lightest real terminal; runs `bash`. `gnome-terminal` was rejected: pulls half of GNOME. `xfce4-terminal` is the nicer alternative if Shuvo wants tabs — v2, not v1. | `base-bookworm` + `xterm` | 256 MB | `>_` prompt glyph |
| 2 | Firefox | `firefox-esr` — ALREADY BUILT (`apps/firefox/`, image `polymath/apps/firefox:1`). Wire only: catalog entry + launch route. Do NOT rebuild. (After the §0 rewire, if Outcome B: its `start.sh` becomes plain `exec firefox-esr`.) | exists | 2048 MB | globe / fox mark (existing style) |
| 3 | Files | `thunar` (package `thunar`) — XFCE file manager, light, no GNOME deps. `nautilus` rejected: heavy. | `base-bookworm` + `thunar` | 256 MB | folder glyph |
| 4 | Text Editor | `mousepad` (package `mousepad`) — XFCE editor, light. `gedit` rejected: heavy. | `base-bookworm` + `mousepad` | 256 MB | pencil / document glyph |
| 5 | Calculator | `gnome-calculator` (package `gnome-calculator`) — the standard one, still maintained, moderate weight. `galculator` is the lighter fallback if the build proves gnome-calculator too heavy on this laptop. | `base-bookworm` + `gnome-calculator` | 256 MB | calculator grid glyph |
| 6 | Image Viewer | `ristretto` (package `ristretto`) — XFCE viewer, very light. `eog` rejected: GNOME deps. | `base-bookworm` + `ristretto` | 256 MB | picture / mountain glyph |
| 7 | PDF Viewer | `evince` (package `evince`) — the standard GNOME PDF viewer; the one heavy-ish pick, justified because PDFs are real work. If the build proves it too heavy, drop it — the catalog falls to 6, no replacement is invented. | `base-bookworm` + `evince` | 512 MB | document / PDF glyph |

Dropped on purpose (no real X11 program, or wrong for v1): a
"Settings" app (the dashboard Settings already exists — do not
duplicate it as a container app); a "Store" (the package-install plan
is a dashboard screen, not an X11 app); VS Code (too heavy for
8 GB RAM, no GPU — v2 question for Shuvo, §5); any media player
(sound is off in Xpra v1, xpra-builtin-design §1).

Each app gets `apps/<name>/` with the Firefox pattern:
`Dockerfile` (FROM base-bookworm + apt), `polymath.yaml`
(`project: <name>`, `runtime.image: polymath/apps/<name>:1`,
`sandbox.memory_mb` per the table, `restart: "no"`), `start.sh`
(`exec <program>` — plain exec, DISPLAY comes from prun).
Terminal's `start.sh` is `exec xterm` (xterm runs the user's shell;
no `-e` wrapper needed). No app installs `xpra`/`xvfb` itself —
that is the §0 rewire rule for all of them.

## 4. File boundary — exactly what goes where

### 4.1 `dashboard/public/` (new files only)

- `desktop.html` — NO. The Hub is a single-page app (`index.html`
  + view divs). The Desktop view is a `<section id="view-desktop">`
  added to `index.html` by the build agent (one section + one nav
  entry, the only edits to existing files), and its content is
  rendered by JS. No separate HTML file.
- `desktop.js` (NEW) — the whole Desktop view: desktop area +
  single `/xpra/` iframe, taskbar render + click/long-press menu,
  app menu (catalog grid + theme switch + task manager entry),
  task manager overlay (polling, Close/Kill), theme apply +
  `localStorage` read/write, `PM.loadDesktopView()` exposed on
  `window.PM` like `PM.loadLauncherView()`. Communicates only
  through `window.PM` (same convention as `launcher-view.js`).
- `desktop.css` (NEW) — all desktop styling, both themes as
  `[data-theme="linux"]` / `[data-theme="win11"]` variable blocks
  (§2). `style.css` is NOT edited.
- `desktop-icons.js` (NEW, small) — the per-app inline SVGs (§3)
  + the two Start-button glyphs, one object per theme. Kept
  separate from `desktop.js` so the icon set can grow without
  touching logic. (Or fold into `desktop.js` if the build agent
  prefers one file — the split is a recommendation, not a rule.)

### 4.2 `server.mjs` (new routes, additive — append in the route table, same style as the launcher gate)

Existing routes REUSED (no change): `GET /api/containers`
(list), `GET /api/containers/<name>/stats` (CPU/mem, nulls allowed),
`POST /api/containers/<name>/stop` (Kill), `POST /api/containers/<name>/start`,
`GET /api/display/xpra` (session status), `GET /api/launcher/apps`
(once UN-gated — see below).

New routes:

- `GET /api/desktop/apps` → `{ ok, apps: [{ id, name, icon, container: "polymath-<id>", image: "polymath/apps/<id>:1", running: bool, status: string|null }] }`.
  Built from the catalog (§3, a server-side constant — the catalog
  lives in ONE place, `dashboard/desktop-catalog.json`, read by both
  the server and served to the client) joined with `listContainers()`.
- `POST /api/desktop/apps/<id>/launch` → `{ ok, job }`.
  Starts the app container via the existing job queue (same pattern
  as `POST /api/projects/<name>/run`): prun run with the runtime
  `display_mode` (Xpra default). If the container is already Up,
  returns `{ ok: true, already_running: true }` — launching twice
  never starts a second copy. If Xpra is down, fails with the real
  Xpra error (xpra-builtin-design §4 ordering rule).
- `POST /api/desktop/apps/<id>/stop` → `{ ok, job }` — thin alias
  over the container-stop job for `polymath-<id>`. (The task manager
  may call the existing container route directly; this alias exists
  so the desktop client never needs container names.)
- `GET /api/desktop/windows` → `{ ok, windows: [{ wid, title, app, iconic, x, y, w, h }] }` — CONDITIONAL on V2 (§1.8). Not shipped if the probe fails.
- `POST /api/desktop/windows/<wid>/{close,restore,raise}` → `{ ok }` — CONDITIONAL on V3 (§1.8). Not shipped if the probe fails.

And one UN-gate (not a new route): `GET /api/launcher/apps` and
`POST /api/launcher/<id>/run` currently return 409
("desktop-app support not built yet", `LAUNCHER_DETAIL`). The
desktop build replaces the 409 with the real implementation for
desktop apps (same catalog, same launch path as
`/api/desktop/apps/<id>/launch`) — that is how the new apps appear
in the Launcher view: each catalog app becomes a tile (icon + name
+ running badge from `/api/desktop/apps`), tapping it launches the
app and switches to the Desktop view. The 409 gate is removed ONLY
for the catalog apps; non-desktop launcher behaviour keeps its
existing gate until its own phase lands.

### 4.3 `apps/<name>/` (per app, Firefox pattern)

- `apps/terminal/` — `Dockerfile`, `polymath.yaml`, `start.sh`
  (`exec xterm`). Build: `prun build --app` → `polymath/apps/terminal:1`.
- `apps/files/` — same three files, `exec thunar`.
- `apps/editor/` — same three files, `exec mousepad`.
- `apps/calculator/` — same three files, `exec gnome-calculator`.
- `apps/image-viewer/` — same three files, `exec ristretto`.
- `apps/pdf/` — same three files, `exec evince`.
- `apps/firefox/` — NO new files. Catalog entry + launch route
  only (plus the §0 rewire IF Outcome B, as its own reviewed step).

### 4.4 What the Launcher view needs

`launcher-view.js` gains a "Desktop apps" tile section (additive):
tiles from `GET /api/desktop/apps` (or the un-gated
`/api/launcher/apps` — the build agent picks one source, not both),
each tile: icon, name, running badge. Tap → launch (§4.2) → switch
to the Desktop view. Tiles for apps whose image is not built yet
render disabled with the reason ("image not built — run
`prun build --app`"), same convention as the existing disabled
tiles — never faked as launchable. The Desktop view itself is a 4th
top-level view next to Simple / Advanced / Launcher (nav entry
"Desktop"), default view stays Simple.

### 4.5 What the build agent must verify (checklist, VM first)

1. [ ] §0 resolved (Outcome A/B/C recorded, rewire done if B).
2. [ ] `polymath-xpra` Up on the VM; `/api/display/xpra` = up;
   `/xpra/` returns the HTML5 client page through the proxy.
3. [ ] Terminal image builds (`prun build --app`), container starts,
   `xterm` window appears in the `/xpra/` iframe (screenshot).
4. [ ] Second app (Files) launched while Terminal runs — TWO windows
   in the SAME iframe, both draggable/resizable, both closable from
   their own title bars (screenshot).
5. [ ] Taskbar shows both apps; Kill from the task manager stops the
   container and the entry disappears.
6. [ ] V2/V3 probes run; Tier 1 vs Tier 2 recorded honestly (§1.8).
7. [ ] Theme switch Linux ↔ Windows 11: taskbar position/style,
   Start glyph, background, accent all change; choice persists
   across reload (§2.3 proof).
8. [ ] Simple / Advanced / Launcher views untouched and working;
   `/xpra/` proxy still serves; no regression in the existing
   routes.
9. [ ] Laptop check after VM pass: same 8 steps on the laptop, his
   eyes on the real screen.

## 5. Decisions + open questions for Shuvo

Decisions this design already makes (recommendations, his call to
change — NOT presented as his answers):

- **D1 — Default theme: Linux.** Reason: the Hub is a Linux tool
  and the laptop runs Mint. Windows 11 is one tap away.
- **D2 — Taskbar: bottom in both themes** (left-aligned Linux,
  centred Windows 11). Reason: matches both OS conventions; a
  top taskbar is not offered in v1.
- **D3 — One shared Xpra iframe, Xpra's own window chrome inside
  it** (§1.4). Reason: the only honest architecture; dashboard
  frames would double-drag.
- **D4 — Task manager lists desktop apps only**, not all containers
  (§1.7). Reason: the Advanced view already lists everything.
- **D5 — Terminal is `xterm`** (lightest), `xfce4-terminal` is v2
  (§3). Reason: 8 GB RAM, no GPU; tabs are a want, not a need.
- **D6 — Catalog is 7 apps** (§3). Reason: each one is a real,
  light X11 program; more would be weight without use.
- **D7 — Theme is per-browser (localStorage)**, screen mode stays
  per-runtime server-side (§2). Reason: theme is a display
  preference; screen mode changes how apps launch.
- **D8 — The runtime GUI engine is the DEFAULT desktop; the browser
  is remote-access only** (§6). Shuvo's rule, 2026-12-26: when the
  runtime starts, the desktop opens directly on the Linux screen —
  nobody opens a browser and types a URL. The browser (dashboard
  :8888, `/xpra/`) stays as the remote-access path (phone via
  Tailscale) and as the explicit opt-in, never the default.

Questions ONLY he can answer (do not invent his answers):

**ANSWERED 2026-12-27 (blanket "yes" — approved per the design recommendations):**
- Q1: Linux default theme (D1).
- Q2: Yes — strip xpra/xvfb out of the Firefox image, draw on the shared session.
- Q3: xterm for v1 (light); terminal opens at Desktop-view open.
- Q4: No extra heavy apps in v1 — VS Code stays v2, media player stays out (sound off in Xpra v1).
- Q5: Taskbar bottom for both themes (D2).
- Q6: Minimize behaviour acceptable for v1 (Xpra's own button + taskbar restore if the V3 probe proves out).
- Q7: Phone is for launching + task manager only, not full desktop use.
- Q8: Yes — runtime autostarts at login (autostart entry, .deb-owned).

1. **Q1 — Default theme:** Linux or Windows 11 on first open?
   (Recommendation: Linux, D1.)
2. **Q2 — The §0 rewire:** if Firefox still self-hosts its Xpra
   server (Outcome B), may the build strip `xpra`/`xvfb` out of
   the Firefox image and let it draw on the shared session? This
   touches the one proven GUI app.
3. **Q3 — Terminal choice:** plain `xterm` (v1, light) or
   `xfce4-terminal` (tabs, slightly heavier)? And should the
   terminal open at login / Desktop-view open, or only on tap?
4. **Q4 — More apps in v1?** VS Code (heavy, 8 GB RAM, no GPU —
   the design says v2), a media player (sound is off in Xpra v1),
   anything else he actually uses daily?
5. **Q5 — Taskbar position:** bottom for both themes (D2), or does
   he want a choice (top/bottom/left) in Settings?
6. **Q6 — Minimize behaviour:** is "minimize lives inside the
   iframe (Xpra's own button), taskbar restores IF the V3 probe
   proves out, otherwise restore from Xpra's own window list"
   acceptable for v1 — or must dashboard-side minimize/restore
   be proven before he calls it a desktop?
7. **Q7 — Phone use:** the desktop is built for the laptop screen
   first; on the phone the 1600x1000 display scales down (§1.5).
   Is phone-desktop use a real need, or is the phone only for
   launching + the task manager?
8. **Q8 — Auto-start at login?** D8 makes the desktop the default
   when the runtime starts — but should the runtime itself start
   at login (autostart entry, .deb-owned, §6.4), or only when he
   runs the launch command?

## 6. Direct launch — the runtime IS the GUI engine (D8)

Shuvo's rule, 2026-12-26: *"Ar ei runtime ei gui desktop ta open
hobe. Browser a shudhu remote access ba user chaile access korbe. By
default etaa runtime gui engine hobe."* The desktop opens directly in
the runtime itself when the runtime starts. The browser is only for
remote access (phone via Tailscale) or if he explicitly wants it that
way. It is the secondary path, not the default.

### 6.1 The honest constraint

The desktop is a web app: a Node dashboard serving HTML/JS (the
window-manager shell — taskbar, app menu, task manager, themes) plus
one Xpra HTML5 client in an iframe (the shared `:100` screen). There
is no native window-manager binary to launch. So "opens directly on
the Linux screen" cannot mean "no browser engine anywhere" — it
means **the runtime start opens a dedicated desktop window itself;
the user never opens a browser and never types a URL**. The browser
engine is the display engine (the same role Chromium plays inside
Electron), not a user-facing browser: the window has no address bar,
no tabs, no browser UI — it shows the desktop and nothing else.

What this rules OUT for v1:
- A native Xpra client (`xpra attach`) as the desktop: it shows app
  windows as native X11 windows, but it has NO taskbar, NO app menu,
  NO task manager, NO themes — the whole shell in this doc is web UI.
  It is a complement (a way to see one app window natively), never
  the desktop itself.
- A new Electron/Capacitor shell: a real native app around the
  dashboard, but a new build + packaging job. Not v1. Noted as a
  future option in §6.4, not the mechanism.

### 6.2 The mechanism (v1, shippable)

One host-side script, `scripts/launch-desktop.sh`, is the runtime
start command for the desktop. It runs ON THE HOST (the laptop, in
the graphical session — it needs the laptop's X11 screen), not in a
container:

```
polymath-desktop            # the command Shuvo runs (see §6.4 for the .deb part)
  └─ scripts/launch-desktop.sh
       1. DISPLAY must be set (a graphical session). If not, exit 2
          with the honest message — the desktop needs the laptop
          screen; use the browser path instead.
       2. Start the runtime if it is not up, by CALLING the existing
          start scripts (never reimplementing them):
          engine/adapters/<adapter>/start-engine.sh, then
          dashboard/start-dashboard.sh --container, then start
          polymath-xpra (the shared screen). Adapter picked by
          POLYMATH_ADAPTER (laptop | sandbox-vm), default laptop.
       3. Wait for readiness (up to 120 s): dashboard
          /api/health = 200 AND /api/display/xpra = up.
          Anything else → exit 4 with the exact failing check.
       4. Pick the display engine: first of google-chrome,
          google-chrome-stable, chromium, chromium-browser, firefox
          found on PATH; POLYMATH_DESKTOP_BROWSER overrides it
          (path to a binary — also the test hook).
       5. Open the desktop window and stay in the foreground
          (exec — closing the window ends the session):
            chromium-family:  "$BROWSER" --app="http://127.0.0.1:8888/#desktop"
            firefox:          "$BROWSER" --kiosk "http://127.0.0.1:8888/#desktop"
          --app / --kiosk is what makes it a desktop window instead
          of a browser tab. #desktop is the deep-link (app.js reads
          location.hash): the window opens DIRECTLY on the Desktop
          view, never on Simple. Port is $PORT (default 8888).
```

### 6.3 What runs where

| Piece | Where | What it does |
|---|---|---|
| `scripts/launch-desktop.sh` | laptop host, graphical session | the start command; waits, then opens the window |
| Browser window (`--app` / `--kiosk`) | laptop host, laptop screen | the display engine; renders the Desktop view |
| dashboard container (`:8888`) | runtime | serves the Desktop view + API |
| `polymath-xpra` container | runtime | the `:100` screen + HTML5 client (`:10000`, proxied at `/xpra/`) |
| app containers | runtime | draw their windows on `:100` |

The browser path is UNCHANGED and stays live: the same URL over
Tailscale (`http://<laptop-tailnet-ip>:8888/#desktop`) is the
remote-access path from the phone, and the dashboard keeps serving
Simple / Advanced / Launcher exactly as before. D8 changes the
DEFAULT (what opens when the runtime starts), not the routes.

### 6.4 What the .deb package owns (NOT this build)

The runtime repo owns the script and the web app. The .deb package
owns the OS integration — do NOT build the .deb here; note it for
the .deb coordinator:

1. **`/usr/bin/polymath-desktop`** (or equivalent) — the installed
   launcher entry point that runs `scripts/launch-desktop.sh`
   from the installed runtime tree.
2. **`polymath-desktop.desktop`** — a desktop file installed to
   `/usr/share/applications/` (appears in the app menu as
   "Polymath Desktop") AND, only if Shuvo answers Q8 yes, to
   `~/.config/autostart/` so the desktop opens at login.
3. **(Future, not v1)** a dedicated Electron/Capacitor shell so the
   desktop stops depending on the system Chrome/Firefox. Only if
   the system-browser dependency ever becomes a problem — it is
   not one today (Chrome is already on the laptop).

### 6.5 Verification (what counts as proven)

- VM (no screen): the script's logic is proven headlessly — it
  fails honestly with no DISPLAY (exit 2) and with no browser on
  PATH (exit 3); with a stub browser it reaches the launch step
  and invokes the EXACT `--app` argv; the URL it opens renders
  the Desktop view in the real Chrome binary (headless screenshot).
  A visible window on a real X server CANNOT be proven on the VM.
- Laptop (has the screen): the on-screen proof — run
  `polymath-desktop`, the desktop window opens full-screen on the
  laptop, Start menu / taskbar / a launched terminal are visible
  and usable, closing the window ends the session. Screenshot on
  the laptop is the proof. That step is still open (see §6.5 in
  the build report).
