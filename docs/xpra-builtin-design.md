# Xpra Built-in Design — Xpra as Docker's screen for the GUI

Status: DESIGN ONLY — not approved, nothing built. Shuvo's order
(2026-12-26): "Xpra ke docker er built-in container banao jate o
docker er screen hisebe use kore gui" — make Xpra a built-in Docker
container, so it serves as Docker's screen for the GUI.

REFINEMENT (Shuvo, 2026-12-26 ~01:00): "Firefox ke manually
screen a connect korar chaite docker er apps er default screen e
oita thakbe. User chaile screen host korte parbe settings theke."
— NO manual per-app screen connection. Xpra is the DEFAULT screen
for Docker's apps; any GUI app renders on it with no per-app setup.
The screen mode is a USER SETTING (Xpra in-GUI by default, Host
X11 as the alternative) — see §4 and decision #53.

Xpra is a BUILT-IN container of the Polymath Runtime — part of the
core runtime (like the dashboard and the engine), NOT bundled inside
each app. It is the shared display server ("Docker's screen"). GUI
apps (Firefox first) run in their own containers and draw on it. The
dashboard shows those app windows inside the browser page via Xpra's
built-in HTML5 client — the in-GUI screen Shuvo wants.

This design builds on the package-install plan
(`docs/package-install-plan.md`, decisions #39–#46) and the
high-performance plan (`docs/high-performance-architecture-plan.md`,
`display: x11`): it adds a third display mode, `display: xpra`, next
to `display: x11`. It does NOT change `display: x11` (native host
screen stays for the laptop's own display) and does NOT touch the
dashboard code — the launcher view is being built by a sibling agent
right now; this doc only defines the link contract it consumes (§3).

## 1. The Xpra container image

- **Name:** `polymath/runtime:xpra:1` (version bumps on rebuild).
- **Base:** `polymath/runtime:base-bookworm` — same base as every app
  image, so apt + proxy behaviour is already proven on it.
- **Dockerfile location:** `images/xpra/` (next to `images/base/`,
  `images/node/` — same layout as the other runtime images).
- **Contents (apt, bookworm):**
  - `xpra` — the server.
  - `xpra-html5` — the web UI (`--html=on` needs it; if bookworm's
    copy is missing or too old, take it from repo.xpra.org — that is
    the only allowed exception, and it must still work on the laptop).
  - `xvfb` — the virtual display Xpra draws on.
  - `dbus-x11` — so GUI apps that expect a session bus do not crash.
  - Nothing else. No browser, no desktop environment, no app of its
    own. Xpra forwards ONE app window at a time to the browser, not
    a whole desktop — that is the point (Xpra 4/5 latency, not VNC 2/5).
- **Start command** (the container runs exactly this, `--daemon=no`
  so the container stays alive as long as Xpra does):
  `xpra start :100 --daemon=no --bind-tcp=127.0.0.1:10000 --html=on --xvfb="Xvfb -screen 0 1600x1000x24 -ac" --encoding=h264 --opengl=no --pulseaudio=no --notifications=no --mdns=no`
  - `:100` — the virtual display number. Fixed, never per-app.
  - `--xvfb="... 1600x1000x24 -ac"` — the size pin (§5) and `-ac`
    (no X access control — see auth in §2).
  - `--opengl=no` — software rendering for v1; GPU passthrough is
    a later decision, not smuggled in here.
  - `--pulseaudio=no --notifications=no --mdns=no` — no sound, no
    desktop notifications, no network discovery; a display server
    only.

## 2. How a GUI app container connects — SOCKET MOUNT (decision)

**Picked: shared-volume socket mount. NOT TCP.**

- prun mounts one named volume into BOTH containers:
  `-v polymath-xpra-sockets:/tmp/.X11-unix`.
  The Xpra container's Xvfb creates `/tmp/.X11-unix/X100` there;
  the app container sees the same socket.
- The app container sets `DISPLAY=:100` and draws with plain X11.
  The app image needs NO xpra client, NO extra package, NO config
  change — Firefox in `apps/firefox/` works as-is, which is why the
  Wire agent reuses it untouched.
- **Why not TCP:** TCP would mean each app runs `xpra attach` (an
  xpra client inside every app image), a per-app TCP port, and a
  second protocol hop for every frame. The socket is one local file,
  zero per-app cost, lowest latency, and the same mechanism as the
  already-approved `display: x11` socket share — only the socket
  comes from the Xpra container instead of the host.
- **Auth:** none on the socket. Xvfb runs with `-ac` (access control
  off). Trust comes from the mount itself: only containers prun
  starts with `display: xpra` get the volume, and the volume is
  never mounted on the host and never exposed on any network. An
  app that gets the socket can draw on the shared display — that is
  the whole trust model, and it is enough, because every app on it
  is one Shuvo installed.
- **What the app container does NOT get:** no Xpra TCP port, no
  HTML5 client, no knowledge of Xpra at all. From the app's side
  this is just an X display called `:100`.

## 3. How the dashboard reaches the HTML5 client — ONE SHARED SESSION (decision)

**Picked: one shared Xpra session on port 10000. NOT one session per app.**

- One Xpra server, display `:100`, TCP `127.0.0.1:10000`, HTML5 on.
  Every GUI app's window lives in that one session; the HTML5 client
  shows all of them, like windows on one screen.
- **Why not per-app sessions:** per-app would need one Xpra server
  (+ one port, + one display number) per app — N servers, N ports,
  N times the RAM, and prun would have to track a port map. One
  session is one container, one port, one URL, and it matches what
  the user sees: a screen with windows on it.
- **Port:** `10000`. Fixed. (Dashboard is 8888; 10000 does not
  collide with anything in the runtime.)
- **URL pattern:** the browser never talks to `:10000` directly.
  The dashboard reverse-proxies it (see §6):
  `http://<dashboard-host>:8888/xpra/` → `127.0.0.1:10000`.
  The HTML5 client is a websocket app, so the proxy must forward
  the websocket upgrade, not just plain HTTP.
- **Link contract for the launcher view** (the sibling agent builds
  the view; it reads this, it does not guess):
  - `GET /api/display/xpra` returns
    `{ "status": "up|down", "url": "/xpra/", "display": ":100", "size": "1600x1000" }`.
  - `GET /api/launcher/apps` gains one field per GUI app:
    `"display": "xpra"` and `"xpra_url": "/xpra/"`.
  - A tile tap opens `/xpra/` in an in-page iframe (the in-GUI
    screen). The iframe is the launcher's job; this doc only fixes
    the URL it opens. If the session is down, the tile shows the
    `status: down` state instead of a dead iframe.

## 4. How prun declares / launches it — Xpra is the DEFAULT screen (decision #53)

**The rule (Shuvo's refinement): no manual per-app screen
connection.** A GUI app does NOT get wired to the Xpra screen one
by one. Xpra is the DEFAULT screen for Docker's apps — any GUI app
prun launches renders on it automatically, with no per-app setup.

- **Runtime default, not per-app wiring.** prun's runtime config
  holds one setting, `display_mode`, defaulting to `xpra`. When
  prun launches a GUI app, it uses the CURRENT `display_mode` —
  Xpra by default. The app's own polymath.yaml does NOT need a
  `display:` field at all.
- **Per-app override (rare).** An app MAY still set `display:` in
  its own polymath.yaml — that overrides the runtime setting for
  that app only (e.g. an app that must run on the host screen).
  The override exists for exceptions; the normal path is the
  default, and the default needs no per-app field.
  ```yaml
  sandbox:
    display: xpra          # x11 | xpra | none — OVERRIDE only;
                           # omit it and the app uses the runtime
                           # display_mode (default: xpra)
    display_size: "1600x1000"   # default; §5
  ```
- **The setting (dashboard Settings, §4.5).** The user switches
  the screen mode from the dashboard: "In-GUI screen (Xpra)" (the
  default) or "Host screen (native X11 on the laptop desktop)".
  Changing it switches the mode for subsequently launched apps —
  prun reads the CURRENT `display_mode` at launch time. Already
  running apps are NOT moved mid-run (they keep the display they
  started on); the new mode applies to the next launch. The
  setting is stored in the runtime config (not in the browser),
  so it survives a dashboard restart and applies to every GUI app.
- **Host screen mode (`x11`).** When the setting is Host X11, prun
  uses the already-approved native X11 passthrough (host X socket
  mount, app renders on the laptop's own desktop). Nothing about
  `display: x11` changes — it is the alternative mode, not a
  removed one. The Xpra container keeps running in this mode too
  (it is cheap and always available); it simply gets no new apps
  until the setting returns to Xpra.
- **prun starts Xpra as a built-in service, NOT a sidecar per app.**
  When any app declares `display: xpra`, prun ensures the service
  container is Up before starting the app — the same way it ensures
  the engine is up. Service facts: image `polymath/runtime:xpra:1`,
  container name `polymath-xpra`, restart policy `unless-stopped`,
  `-p 127.0.0.1:10000:10000`, `-v polymath-xpra-sockets:/tmp/.X11-unix`.
  - **Why a built-in service, not an auto-started sidecar:** a
    sidecar would start (and die) with each app — two Firefox
    launches would fight over port 10000 and display :100. A
    service starts once, survives app restarts, and is shared by
    every GUI app. It is runtime infrastructure, like the dashboard.
  - prun gains a small command for it: `prun display start|stop|status`
    (operates the `polymath-xpra` container only; does not touch apps).
- **App run argv** (what prun emits for a `display: xpra` app):
  `-v polymath-xpra-sockets:/tmp/.X11-unix -e DISPLAY=:100`.
  Nothing else display-related. The app keeps its normal network
  (Firefox needs it to browse); only the X socket is shared.
- **Ordering:** prun starts (or verifies) `polymath-xpra` BEFORE the
  app container. If Xpra is down and cannot start, the app start
  fails with the real Xpra error shown — it does not start headless
  and pretend the window exists.

### 4.5 Dashboard Settings — the screen-mode switch (decision #53)

- **Where:** dashboard Settings (Simple view settings area, or the
  Advanced → Configuration area — the launcher agent owns the exact
  placement; this doc fixes the behaviour, not the pixel).
- **The control:** one setting, "Screen" (or "Display"), with two
  options:
  - **In-GUI screen (Xpra)** — the default. GUI apps render on the
    Xpra container; their windows show inside the dashboard page
    (`/xpra/`).
  - **Host screen (X11)** — GUI apps render on the laptop's own
    desktop via native X11 passthrough.
- **It must be a real switch, not a fake toggle.** Changing it
  writes the runtime config (`display_mode`), and prun reads that
  config on the NEXT app launch. Proof it works: launch Firefox
  with the setting on Xpra → window in `/xpra/`; switch the
  setting to Host X11, relaunch Firefox → window on the laptop
  desktop, nothing in `/xpra/`. The Build/Verify checklist (§7)
  must test both directions. A toggle that only changes a label
  and launches the same way is a defect, not a feature.
- **Scope:** the setting is per-runtime (one value for the whole
  laptop/VM), not per-app and not per-browser. It is stored
  server-side in the runtime config, so it survives a dashboard
  restart and a browser change.

## 5. Performance tuning — the size pin and the rest

- **PIN: 1600x1000.** Xpra's default virtual display is 8192x4096 —
  ~16 megapixels per frame, which is why it feels laggy out of the
  box. The `--xvfb` geometry in §1 pins it to 1600x1000 (~1.6 MP,
  10x fewer pixels). This is the single biggest latency win; do not
  ship without it.
- `display_size` in the yaml overrides the pin per app if ever needed;
  the default stays 1600x1000. No app gets a bigger display unless
  Shuvo asks for it.
- `--encoding=h264` — hardware-friendly, self-tuning; Xpra picks
  VP9/H.264 by bandwidth on its own after this. Do not force VP9.
- `--opengl=no` for v1 (software path is proven; GPU is a later
  decision). No `--video-scaling=off` — scaling stays on so a small
  phone screen still gets a usable picture.
- One Xpra server for all apps (§3) is itself a perf decision: no
  per-app server overhead.

## 6. Security boundary

- Xpra binds **127.0.0.1:10000 only. Never 0.0.0.0.** Nothing on the
  public internet, nothing on the LAN, can reach it directly.
- The only way in from outside the host is through the dashboard
  proxy (`/xpra/` on the dashboard origin, §3). The dashboard is
  already the tailnet-facing surface (nginx + Tailscale); Xpra adds
  no second surface. A phone on the tailnet opens the dashboard and
  gets the screen inside it — it never opens port 10000 itself.
- The socket volume (`polymath-xpra-sockets`) is container-local.
  It is never published, never mounted on the host, never shared
  with a container that did not ask for `display: xpra`.
- No Xpra password in v1: the TCP listener is localhost-only and
  the dashboard proxy is the gate. If Xpra is ever bound to a
  non-localhost address, a password (`--auth=...`) becomes mandatory
  first — that is a new decision, not a quiet change.
- Ports exposed by this design: exactly one, `127.0.0.1:10000`, to
  the host itself only. The dashboard proxy is the only thing that
  forwards it, to tailnet dashboard users only.

## 7. What the Build agent must verify (checklist)

Run in order; every line must pass before review (#25):

1. [ ] Image built: `polymath/runtime:xpra:1` exists; `xpra --version`
   and the HTML5 files exist inside it (probe container).
2. [ ] Container Up: `polymath-xpra` running, `xpra list` shows
   display `:100` alive.
3. [ ] HTML5 page 200: `curl http://127.0.0.1:10000/` returns 200
   and the page contains the xpra client (not a 404 / empty reply).
4. [ ] Socket shared: `/tmp/.X11-unix/X100` exists in the volume;
   a probe container with the mount + `DISPLAY=:100` can open the
   display (`xdpyinfo` or `xclock` starts, exit 0).
5. [ ] Firefox window: the existing `apps/firefox/` app (DO NOT
   rebuild it — the Wire agent reuses it) starts with the DEFAULT
   (Xpra) — NO per-app `display:` wiring in its yaml — and its
   window appears in the HTML5 client.
6. [ ] Screenshot: a screenshot of the browser showing the Firefox
   window inside the dashboard page (the in-GUI screen) — saved
   under `docs/gui-screenshots/`, same as the other GUI proofs.
7. [ ] Size pin holds: the Xvfb geometry is 1600x1000 (check
   `xdpyinfo` dimensions in the probe container).
8. [ ] Security: nothing listens on 0.0.0.0:10000 (check `ss -tlnp`);
   the dashboard proxy `/xpra/` returns the client page.
9. [ ] Restart: stop the Firefox app, restart it — the window comes
   back in the SAME Xpra session (no new server, same port).
10. [ ] Settings switch (decision #53): set the screen mode to Host
    X11, relaunch Firefox — its window appears on the laptop
    desktop and NOT in `/xpra/`; set it back to Xpra, relaunch —
    the window is back in `/xpra/`. Both directions must work.

## 8. Decisions proposed (NOT made — a decision is made only by Shuvo's word)

- **#47 — Xpra is a built-in runtime container** (`polymath/runtime:xpra:1`,
  service `polymath-xpra`), not per-app. One shared display server.
- **#48 — App connection is a shared-volume socket mount**
  (`polymath-xpra-sockets:/tmp/.X11-unix`, `DISPLAY=:100`), not TCP.
- **#49 — One shared Xpra session** (display `:100`, port 10000),
  not one session per app.
- **#50 — Dashboard reaches it by reverse proxy** (`/xpra/` on the
  dashboard origin), never by exposing port 10000 to the network.
- **#51 — prun mode is `display: xpra`** under `sandbox:` in
  polymath.yaml, with `display_size` defaulting to `1600x1000`;
  prun starts the Xpra service before the app.
- **#52 — Display pinned to 1600x1000** (Xpra's 8192x4096 default
  is never used).
- **#53 — Xpra is the DEFAULT screen for GUI apps; screen mode is
  a user setting (DECIDED by Shuvo's word, 2026-12-26 ~01:00).**
  No manual per-app screen connection: any GUI app prun launches
  renders on Xpra by default, with no `display:` field needed in
  its yaml. The user switches the mode from dashboard Settings —
  "In-GUI screen (Xpra)" (default) vs "Host screen (native X11)" —
  and the switch applies to subsequently launched apps. A per-app
  `display:` field remains only as a rare override.

## 9. Boundaries (what this design does NOT do)

- No rebuild of `apps/firefox/` (it exists; the Wire agent reuses
  it). No dashboard code change (sibling launcher agent owns that).
- No sound (pulseaudio off), no GPU passthrough, no per-app Xpra
  sessions in v1. No new registry, no new user accounts.
- No change to `display: x11` or to existing pilots (Hub, fb-cli,
  gantry). Xpra is additive.
- No promise every GUI app works in it: apps that need GPU, D-Bus
  services beyond `dbus-x11`, or a real desktop shell may fail —
  they fail with the real error shown, not papered over.

## 10. What is needed from Shuvo (before building)

1. Approve (or change) this design and decisions #47–#52 — in
   particular #48 (socket vs TCP) and #49 (shared vs per-app session).
   Decision #53 (Xpra is the default screen; screen mode is a user
   setting) is ALREADY DECIDED by his word (2026-12-26 ~01:00) —
   it is recorded, not awaiting approval.
2. Confirm port 10000 and the dashboard-proxy route (`/xpra/`).
3. Confirm the first live check is Firefox in the HTML5 client on
   his laptop (the VM has no screen — the screenshot in §7 step 6
   is the VM-side proof, his eyes are the real one).
