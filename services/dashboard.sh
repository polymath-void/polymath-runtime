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
# the CURRENT source, never just re-run the old image. Hence --rebuild is
# passed unconditionally. Requires buildkitd up (start-buildkit.sh).
#
# NOTE (FIX-B 2026-12-26): the nerdctl state mount is now
#   $PROJECT/state/nerdctl:/var/lib/nerdctl
# (was /var/lib/nerdctl:/var/lib/nerdctl — wiped on reboot). The in-container
# nerdctl must see the state at /var/lib/nerdctl, and the host path must be
# the persistent one. dashboard/start-dashboard.sh was updated accordingly.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

# buildkitd must be up for the --rebuild step.
"$PROJECT/engine/adapters/sandbox-vm/start-buildkit.sh" >/dev/null 2>&1 || {
  echo "WARNING: buildkitd did not come up — rebuild may fail" >&2
}

# Always rebuild from current dashboard/ source (stale-image trap, see above).
"$PROJECT/services/_clean-stale-name.sh" polymath-dashboard || true
"$PROJECT/dashboard/start-dashboard.sh" --container --rebuild

# Health check: /api/health must answer 200.
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:8888/api/health 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then echo "dashboard :8888 OK (200)"; exit 0; fi
  sleep 1
done
echo "ERROR: dashboard did not answer 200 on :8888/api/health" >&2
exit 1
