#!/bin/bash
# services/dashboard.sh — recreate the polymath-dashboard container.
# Captured from the LIVE container (nerdctl inspect polymath-dashboard,
# 2026-12-26 ~18:55): image polymath/dashboard:1, --network host,
# `node server.mjs`, PORT=8888, --user root, --cap-add SYS_ADMIN, mounts +
# env exactly as below. The run itself lives in dashboard/start-dashboard.sh
# --container (which already matches this config); this file is the
# restore entry point for it.
#
# STALE-IMAGE TRAP: the dashboard image is built from dashboard/server.mjs.
# The Dec 23 image (polymath/dashboard:1) is STALE — server.mjs has changed
# since (incl. the /xpra/ proxy, 2026-12-26). The restore MUST rebuild from
# the CURRENT source when the source changed, never just re-run a stale
# image. The source hash (see below) decides: unchanged source reuses the
# image (fast restore), changed source rebuilds. Requires buildkitd up
# (start-buildkit.sh) for the rebuild path.
#
# NOTE (FIX-B 2026-12-26): the nerdctl state mount is now
#   $PROJECT/state/nerdctl:/var/lib/nerdctl
# (was /var/lib/nerdctl:/var/lib/nerdctl — wiped on reboot). The in-container
# nerdctl must see the state at /var/lib/nerdctl, and the host path must be
# the persistent one. dashboard/start-dashboard.sh was updated accordingly.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

# buildkitd must be up for the --rebuild step.
"$PROJECT/engine/adapters/sandbox-vm/start-buildkit.sh" >/dev/null 2>&1 || {
  echo "WARNING: buildkitd did not come up — rebuild may fail" >&2
}

# FAST RESTORE (2026-12-27): skip the dashboard rebuild when the source
# is unchanged since the last successful build. The stale-image trap (Dec 23)
# is avoided because ANY source change changes the hash, which forces a
# rebuild. The hash covers every file COPY'd into the image: server.mjs,
# lib/, public/, Dockerfile, the catalog JSONs, and the debs/ filenames +
# sizes (the .deb content is a downloaded closure; a regen changes the
# filenames/sizes). The hash lives in $PROJECT/state/ (persists across VM
# restarts, not in git). A missing hash file or a missing image forces a
# rebuild (safe default). The hash is stored ONLY after a successful
# rebuild + container start, so a failed build never marks a bad image good.
source_hash() {
  (
    cd "$PROJECT/dashboard" || exit 1
    find server.mjs lib public Dockerfile desktop-catalog.json install-catalog.json apt-known.json -type f -print0 2>/dev/null | sort -z | xargs -0 sha256sum 2>/dev/null
    find debs -type f -printf '%p %s\n' 2>/dev/null | sort
  ) | sha256sum | cut -d' ' -f1
}

HASH_FILE="$PROJECT/state/dashboard-build-hash"
mkdir -p "$PROJECT/state"
CURRENT_HASH="$(source_hash)"
IMAGE_EXISTS=0
NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby images -q polymath/dashboard:1 2>/dev/null | grep -q . && IMAGE_EXISTS=1

"$PROJECT/services/_clean-stale-name.sh" polymath-dashboard || true
if [ "$IMAGE_EXISTS" = "1" ] && [ -f "$HASH_FILE" ] && [ "$(cat "$HASH_FILE" 2>/dev/null)" = "$CURRENT_HASH" ]; then
  echo "dashboard source unchanged since last build (hash $CURRENT_HASH) — skipping rebuild, reusing image polymath/dashboard:1"
  "$PROJECT/dashboard/start-dashboard.sh" --container
  START_RC=$?
else
  echo "dashboard source changed (or no image/hash) — rebuilding from current dashboard/ source"
  "$PROJECT/dashboard/start-dashboard.sh" --container --rebuild
  START_RC=$?
  if [ "$START_RC" = "0" ]; then
    printf '%s\n' "$CURRENT_HASH" > "$HASH_FILE"
    echo "dashboard build hash stored: $CURRENT_HASH"
  fi
fi
[ "$START_RC" = "0" ] || exit "$START_RC"

# Health check: /api/health must answer 200.
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:8888/api/health 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then echo "dashboard :8888 OK (200)"; exit 0; fi
  sleep 1
done
echo "ERROR: dashboard did not answer 200 on :8888/api/health" >&2
exit 1
