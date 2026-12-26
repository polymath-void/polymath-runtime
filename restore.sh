#!/bin/bash
# restore.sh — ONE command to bring the whole Polymath Docker stack back
# after a VM restart. MANUAL, not automatic: this VM cell has NO boot hook
# (systemd-nspawn cell, /etc wiped on reboot, user systemd blocked, no
# cron/at, no D-Bus system bus). After every VM restart, run this:
#
#   ~/workspace/projects/polymath-docker/restore.sh
#
# Takes ~45 min on a loaded box, mostly the dashboard rebuild (~20 min) —
# that is normal, it has NOT hung. Safe to run twice (idempotent: the
# services/*.sh scripts remove any same-name container first, and the
# engine/buildkit starters are no-ops when already running).
#
# What it does, in order:
#   1. Exports NERDCTL_TOML + POLYMATH_HOME + runtime bin on PATH.
#      NERDCTL_TOML IS REQUIRED in every shell that runs nerdctl: without
#      it, nerdctl reads the default /var/lib/nerdctl (empty after a
#      reboot) and shows an EMPTY table. Authoritative state lives in
#      $PROJECT/state/nerdctl/ — never touch /var/lib/nerdctl.
#   2. start-engine.sh  (containerd, state in home; recreates /opt/cni/bin
#      symlinks + CNI config after the wipe)
#   3. start-buildkit.sh (buildkitd, needed for the dashboard rebuild)
#   4. services/restore-all.sh: xpra -> nginx -> docker-demo -> dashboard
#      (dashboard LAST — it rebuilds from current dashboard/ source, so it
#      is the slowest; never re-runs the stale Dec 23 image)
#   5. Verifies each service answers HTTP 200, retrying up to ~5 min each,
#      prints PASS/FAIL per service + a one-line summary, exits non-zero
#      if any service fails.
#
# Bridge networking does NOT work in this sandbox (no CAP_NET_ADMIN) —
# all 4 services use --network host, so the restore never needs a bridge.
# No proxy credential is hardcoded anywhere; docker-demo passes through
# whatever proxy vars are set in the calling shell.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export POLYMATH_HOME="$PROJECT"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

START=$(date +%s)
echo "restore.sh: full stack restore (manual — run after every VM restart)"
echo "restore.sh: project: $PROJECT"
echo "restore.sh: expect ~45 min on a loaded box, mostly the dashboard rebuild — this is normal, not hung."
echo "restore.sh: NERDCTL_TOML=$NERDCTL_TOML"

fail=0

step() { echo "restore.sh: [step] $*"; }

step "starting engine (containerd)..."
"$PROJECT/engine/adapters/sandbox-vm/start-engine.sh" || { echo "restore.sh: FAIL: start-engine.sh" >&2; exit 1; }

step "starting buildkitd..."
"$PROJECT/engine/adapters/sandbox-vm/start-buildkit.sh" || { echo "restore.sh: FAIL: start-buildkit.sh" >&2; exit 1; }

step "restoring services: xpra -> nginx -> docker-demo -> dashboard..."
"$PROJECT/services/restore-all.sh" || { echo "restore.sh: FAIL: services/restore-all.sh" >&2; fail=1; }

# Final verification: each service must answer HTTP 200. Retry up to
# ~5 min per service (dashboard rebuild is slow; the services/*.sh
# scripts already waited 60 s each, this is a second, longer pass).
verify() {
  local name="$1" url="$2" tries=0 code=""
  while [ "$tries" -lt 300 ]; do
    code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$url" 2>/dev/null || echo 000)
    if [ "$code" = "200" ]; then echo "restore.sh: PASS: $name ($url -> 200)"; return 0; fi
    tries=$((tries + 1)); sleep 1
  done
  echo "restore.sh: FAIL: $name ($url -> last HTTP $code, no 200 in 300 s)" >&2
  return 1
}

verify "xpra"     "http://127.0.0.1:10000/"            || fail=1
verify "nginx"    "http://127.0.0.1:80/"               || fail=1
verify "docker-demo" "http://127.0.0.1:3002/"         || fail=1
verify "dashboard" "http://127.0.0.1:8888/api/health" || fail=1

END=$(date +%s)
ELAPSED=$(( (END - START) / 60 ))
if [ "$fail" -eq 0 ]; then
  echo "restore.sh: SUMMARY: all 4 services 200 (xpra :10000, nginx :80, docker-demo :3002, dashboard :8888) in ~${ELAPSED} min"
  exit 0
else
  echo "restore.sh: SUMMARY: RESTORE FAILED — one or more services did not answer 200 (see FAIL lines above), elapsed ~${ELAPSED} min" >&2
  exit 1
fi
