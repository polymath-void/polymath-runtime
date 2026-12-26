#!/bin/bash
# services/restore-all.sh — full restore after a VM reboot (FIX-B).
# This is the ONE script the boot trigger (separate agent's job) should
# invoke, or the one manual command after a reboot. It does NOT install a
# boot hook itself. Order: engine -> buildkit -> xpra -> nginx ->
# docker-demo -> dashboard (dashboard last: its --rebuild takes longest).
# All state it needs lives under the project (home/btrfs, survives reboot):
# containerd root/state, buildkit state, nerdctl state
# (state/nerdctl), CNI config (state/cni/net.d), images (content store).
# Images are already in the home content store — no pull/rebuild except
# the dashboard, which is rebuilt from current dashboard/ source on
# purpose (see services/dashboard.sh stale-image trap).
# Usage: ./services/restore-all.sh   (idempotent; safe to re-run)
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$PROJECT/engine/adapters/sandbox-vm/start-engine.sh" || exit 1
"$PROJECT/engine/adapters/sandbox-vm/start-buildkit.sh" || exit 1
"$PROJECT/services/xpra.sh" || exit 1
"$PROJECT/services/nginx.sh" || exit 1
"$PROJECT/services/docker-demo.sh" || exit 1
"$PROJECT/services/dashboard.sh" || exit 1
echo "restore-all: all 4 services 200"
