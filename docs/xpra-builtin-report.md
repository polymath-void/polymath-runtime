# Xpra Built-in — Finish Report

Date: 2026-12-26 ~02:00 +06. Verifier: XPRA FINISH agent (Wire agent died mid-task; this is the completion).
Design doc: `~/workspace/projects/polymath-docker/docs/xpra-builtin-design.md` (decisions #47–#53; #53 = Xpra is the DEFAULT screen, no per-app wiring).

## Xpra — Up

- Container `polymath-xpra` (b591761e7911), Up. Image `polymath/runtime:xpra-1` (04d4eaa97fb3) — note: actual tag is `xpra-1`, design §1 said `xpra:1`.
- `xpra list`: LIVE session at `:100`. HTML5 client `http://127.0.0.1:10000/` → **200**.
- Listener is `127.0.0.1:10000` only (nothing on `0.0.0.0:10000`). Dashboard `:8888` on `0.0.0.0` as before.
- Desktop size pin holds: `server.max_desktop_size=(1600, 1000)`.

## Firefox — drawing on Xpra (no re-run needed)

- Image `polymath/apps/firefox:1` (e829957d6f8f). Container `polymath-firefox` (d0a8c9879935), Up.
- Connected correctly already: volume `polymath-xpra-sockets` → `/tmp/.X11-unix` (socket `X100` present), `DISPLAY=:100`.
- `xpra info :100`: `window.count=1`, class `firefox-esr`, title **"Welcome to Firefox — Mozilla Firefox"**, geometry 1280×900.
- Firefox process running inside the container (`firefox-esr`, PID 1).
- Window visible in HTML5 client: **yes**.
- Screenshot: `docs/gui-screenshots/xpra-firefox-window.png` (1280×800, verified on disk — shows the Firefox window inside the Xpra client with its toolbar). Taken on the laptop via headless Chrome + CDP with a 14 s real wait for the WebSocket session to draw. (A plain `--screenshot` only caught the "Opening WebSocket connection" screen — the client needs real time to connect.)

## Dashboard registration — yes

- `POST /api/projects {"name":"firefox","folder":"/home/polymath/polymath-runtime/apps/firefox"}` → `{"ok":true}`.
- `GET /api/projects` lists `firefox` with `health: null` — no fake HTTP probe (its yaml has no `health:` section), no invented status.

## Checklist (design §7) — honest status

1. Image built — **pass** (`polymath/runtime:xpra-1` exists; `xpra list` + HTML5 prove the server runs).
2. Container Up, `:100` alive — **pass**.
3. HTML5 page 200 — **pass**.
4. Socket shared — **pass** (`X100` in the volume; Firefox draws on it).
5. Firefox window via default (Xpra), no per-app `display:` wiring — **pass** (its yaml has no `display:` field).
6. Screenshot of the window — **pass** (see above).
7. Size pin 1600×1000 — **pass** (`max_desktop_size=(1600, 1000)`).
8. Security — **half**: `127.0.0.1:10000` only, pass; **dashboard proxy `/xpra/` returns 404 — not built yet**.
9. Restart: stop Firefox, restart, window returns in the same session — **not tested**.
10. Settings switch (Xpra ↔ Host X11, both directions) — **pending** (needs prun + dashboard work, below).

## What prun still needs

- `display_mode` runtime config defaulting to `xpra`, read at launch time; `prun display start|stop|status` for the `polymath-xpra` service; app run argv `-v polymath-xpra-sockets:/tmp/.X11-unix -e DISPLAY=:100` (currently the Firefox run was done by hand with nerdctl, not by prun).
- Dashboard Settings toggle ("In-GUI screen (Xpra)" default vs "Host screen (X11)"), a real switch that writes the runtime config — step 10 pending.
- Dashboard `/xpra/` reverse proxy (websocket upgrade) — step 8 half-open.

## Phone-URL situation

**No phone URL for Xpra yet.** The HTML5 client is only on `127.0.0.1:10000` on the laptop; the dashboard `/xpra/` proxy does not exist (404), so there is nothing to open from the phone. Once the proxy lands, the URL will be the dashboard origin + `/xpra/` over the tailnet — nothing else to expose.

## Notes

- Nothing rebuilt, nothing restarted (dashboard, Hub, nginx untouched). PLAN.md not marked.
- Laptop nerdctl must go through `engine/adapters/laptop/nerdctl.sh` (userns wrapper); the bare binary fails with `nsenter: reassociate to namespace 'ns/net' failed`.
