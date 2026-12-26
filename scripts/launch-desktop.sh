#!/bin/bash
# launch-desktop.sh — open the Polymath Runtime desktop directly on the
# Linux screen (D8: the runtime GUI engine is the DEFAULT desktop; the
# browser is remote-access only).
#
# What it does, in order:
#   1. Needs a graphical session (DISPLAY set). No DISPLAY → exit 2,
#      honest message: the desktop needs the laptop screen; use the
#      browser path (http://<laptop-ip>:8888/#desktop) instead.
#   2. Starts the runtime if it is not up, by CALLING the existing
#      start scripts (never reimplementing them): the adapter's
#      start-engine.sh, then the dashboard start script, then
#      polymath-xpra (the shared screen) if it is not running.
#      The dashboard + xpra both carry restart=unless-stopped, so on
#      a normal start they come back with the engine and step 2 is a
#      no-op wait.
#   3. Waits for readiness (up to 120 s): dashboard /api/health = 200
#      AND /api/display/xpra = up. Anything else → exit 4 with the
#      exact failing check.
#   4. Picks the display engine: first of google-chrome,
#      google-chrome-stable, chromium, chromium-browser, firefox on
#      PATH. POLYMATH_DESKTOP_BROWSER overrides it (a path to a
#      binary — also the test hook). None found → exit 3.
#   5. Opens the desktop window in the foreground (exec — closing the
#      window ends the session):
#        chromium-family:  "$BROWSER" --app="http://127.0.0.1:8888/#desktop" --start-maximized
#        firefox:          "$BROWSER" --kiosk "http://127.0.0.1:8888/#desktop"
#      --app / --kiosk is what makes it a desktop window instead of a
#      browser tab: no address bar, no tabs, just the desktop.
#      #desktop is the deep-link (app.js reads location.hash): the
#      window opens DIRECTLY on the Desktop view, never on Simple.
#
# The browser engine here is the DISPLAY ENGINE (the role Chromium
# plays inside Electron), not "the browser" as a user-facing app: the
# user never opens a browser and never types a URL. The browser path
# itself is unchanged and stays live for remote access (phone via
# Tailscale: http://<laptop-tailnet-ip>:8888/#desktop).
#
# Usage:
#   scripts/launch-desktop.sh [--adapter laptop|sandbox-vm]
#                             [--no-start] [--dry-run]
#   POLYMATH_ADAPTER=laptop|sandbox-vm   (default: laptop)
#   POLYMATH_DESKTOP_BROWSER=/path/to/browser   (override the pick)
#   PORT=8888                            (dashboard port, default 8888)
#   POLYMATH_DASHBOARD_URL=http://127.0.0.1:8888  (override the base URL)
#   --no-start: do not start the runtime, only wait + open (use when
#     the runtime is already up).
#   --dry-run: print the exact browser command instead of running it.
#
# Exit codes: 0 launched (or dry-run printed), 2 no graphical session,
# 3 no browser found, 4 runtime not ready, 5 start step failed.
set -u

PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ADAPTER="${POLYMATH_ADAPTER:-laptop}"
PORT="${PORT:-8888}"
BASE_URL="${POLYMATH_DASHBOARD_URL:-http://127.0.0.1:$PORT}"
DESKTOP_URL="$BASE_URL/#desktop"
NO_START=0
DRY_RUN=0

ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --adapter=*) ADAPTER="${1#--adapter=}" ;;
    --adapter) ADAPTER="${2:?--adapter needs a value (laptop|sandbox-vm)}"; shift ;;
    --no-start) NO_START=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      sed -n '2,45p' "${BASH_SOURCE[0]}"
      exit 0 ;;
    *) echo "unknown argument: $1 (see --help)" >&2; exit 5 ;;
  esac
  shift
done

die() { echo "launch-desktop: $1" >&2; exit "${2:-1}"; }
say() { echo "launch-desktop: $1"; }

# ---- 1. graphical session ----
if [ -z "${DISPLAY:-}" ]; then
  die "no graphical session (DISPLAY is unset). The desktop opens on the laptop screen — run this from the graphical session, or use the browser path instead: $DESKTOP_URL" 2
fi
say "graphical session: DISPLAY=$DISPLAY"

# ---- adapter paths ----
# nerdctl: the laptop adapter runs rootless through its wrapper script;
# the VM adapter uses the binary + NERDCTL_TOML directly.
if [ "$ADAPTER" = "laptop" ]; then
  NERDCTL="$PROJECT/engine/adapters/laptop/nerdctl.sh"
  DASHBOARD_START="$PROJECT/dashboard/start-dashboard-laptop.sh"
  ENGINE_START="$PROJECT/engine/adapters/laptop/start-engine.sh"
elif [ "$ADAPTER" = "sandbox-vm" ]; then
  export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
  export PATH="$PROJECT/resources/runtime/bin:$PATH"
  NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
  DASHBOARD_START="$PROJECT/dashboard/start-dashboard.sh"
  ENGINE_START="$PROJECT/engine/adapters/sandbox-vm/start-engine.sh"
else
  die "unknown adapter '$ADAPTER' (want laptop or sandbox-vm)" 5
fi

# ---- 2. start the runtime (unless --no-start) ----
if [ "$NO_START" = "0" ]; then
  if [ -x "$ENGINE_START" ]; then
    say "starting the engine ($ADAPTER) ..."
    "$ENGINE_START" || die "engine start failed ($ENGINE_START)" 5
  else
    die "engine start script not found: $ENGINE_START" 5
  fi

  # Dashboard: it carries restart=unless-stopped, so it usually comes
  # back with the engine. Only start it if the container does not exist.
  if ! "$NERDCTL" --namespace moby ps -a --format '{{.Names}}' 2>/dev/null | grep -qx 'polymath-dashboard'; then
    if [ "$ADAPTER" = "laptop" ]; then
      [ -x "$DASHBOARD_START" ] || die "dashboard start script not found: $DASHBOARD_START" 5
      say "starting the dashboard ..."
      "$DASHBOARD_START" || die "dashboard start failed ($DASHBOARD_START)" 5
    else
      [ -x "$DASHBOARD_START" ] || die "dashboard start script not found: $DASHBOARD_START" 5
      say "starting the dashboard ..."
      "$DASHBOARD_START" --container || die "dashboard start failed ($DASHBOARD_START)" 5
    fi
  else
    say "dashboard container exists — waiting for it to answer."
  fi

  # Xpra screen: same pattern — restart=unless-stopped brings it back
  # with the engine; only create it if it does not exist.
  if ! "$NERDCTL" --namespace moby ps --format '{{.Names}}' 2>/dev/null | grep -qx 'polymath-xpra'; then
    say "starting the shared screen (polymath-xpra) ..."
    "$NERDCTL" --namespace moby run -d --name polymath-xpra --network host \
      --restart unless-stopped -v polymath-xpra-sockets:/tmp/.X11-unix \
      polymath/runtime:xpra-1 \
      || die "polymath-xpra start failed" 5
  else
    say "shared screen container is running."
  fi
fi

# ---- 3. readiness: dashboard health + Xpra up (up to 120 s) ----
wait_for() { # url, label, timeout_s
  local url="$1" label="$2" timeout="${3:-120}" i=0
  while [ "$i" -lt "$timeout" ]; do
    if curl -fsS -m 5 "$url" >/dev/null 2>&1; then
      say "$label: up."
      return 0
    fi
    sleep 2
    i=$((i + 2))
  done
  return 1
}
wait_for "$BASE_URL/api/health" "dashboard ($BASE_URL)" 120 \
  || die "dashboard did not answer $BASE_URL/api/health within 120 s" 4

# Xpra up is read from the dashboard's own display endpoint (it probes
# the live session; a 200 with status up is the proof, not a guess).
i=0
while [ "$i" -lt 120 ]; do
  if curl -fsS -m 5 "$BASE_URL/api/display/xpra" 2>/dev/null | grep -q '"status":"up"'; then
    say "shared screen (:100): up."
    break
  fi
  sleep 2
  i=$((i + 2))
done
if [ "$i" -ge 120 ]; then
  die "shared screen (:100) is not up after 120 s — start polymath-xpra, then run this again" 4
fi

# ---- 4. pick the display engine ----
BROWSER="${POLYMATH_DESKTOP_BROWSER:-}"
if [ -z "$BROWSER" ]; then
  for cand in google-chrome google-chrome-stable chromium chromium-browser firefox; do
    if command -v "$cand" >/dev/null 2>&1; then
      BROWSER="$(command -v "$cand")"
      break
    fi
  done
fi
[ -n "$BROWSER" ] || die "no browser found (looked for google-chrome, google-chrome-stable, chromium, chromium-browser, firefox). Install Chrome or Firefox, or set POLYMATH_DESKTOP_BROWSER." 3
say "display engine: $BROWSER"

# ---- 5. open the desktop window (foreground) ----
case "$(basename "$BROWSER")" in
  *firefox*) BROWSER_ARGS=(--kiosk "$DESKTOP_URL") ;;
  *)         BROWSER_ARGS=(--app="$DESKTOP_URL" --start-maximized) ;;
esac
if [ "$DRY_RUN" = "1" ]; then
  printf '%s' "$BROWSER"
  printf ' %q' "${BROWSER_ARGS[@]}"
  printf '\n'
  exit 0
fi
say "opening the desktop: $DESKTOP_URL"
exec "$BROWSER" "${BROWSER_ARGS[@]}"
