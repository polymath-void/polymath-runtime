#!/bin/bash
# Hub pilot on the laptop — direct nerdctl run (NOT prun).
# Why direct: prun on the laptop maps the fixture's network internal-only
# (no services) to --network none, which blocks npm ci (registry unreachable)
# and leaves :3000 unbound. Bridge does not exist on the laptop (no
# rootlesskit). Only --network host works (verified: registry HTTP 200).
# This mirrors prun's run steps (same image, volumes, sandbox limits,
# cgroup-parent, --user root) but with --network host (the laptop v1 model).
# Memory 2048m (not the fixture 512m): vite build needs >512m; the VM pilot
# never enforced the limit, so its real usage is unknown. fb-cli precedent
# used 2048m for builds. No -p with host networking (port IS the host port).
set -eu
PROJECT="$HOME/polymath-runtime"
NERDCTL="$PROJECT/engine/adapters/laptop/nerdctl.sh"
LOG="$PROJECT/repos/hub-pilot.log"
exec > >(tee -a "$LOG") 2>&1
echo "=== HUB PILOT (direct) START $(date -u +%FT%TZ) ==="
CGROUP_PARENT="/user.slice/user-1000.slice/user@1000.service/app.slice/polymath-runtime"
"$NERDCTL" rm -f podconnect-hub-run >/dev/null 2>&1 || true
"$NERDCTL" run -d --name podconnect-hub-run \
  --user root \
  --cgroup-parent "$CGROUP_PARENT" \
  --memory 2048m --cpus 1 --pids-limit 256 --read-only --tmpfs /tmp \
  --cap-drop NET_RAW --cap-drop MKNOD \
  --network host \
  --mount type=bind,source="$PROJECT/repos/podconnect-hub",target=/src,readonly \
  --mount type=volume,source=podconnect-hub-out-931b9b82e53a,target=/app \
  --mount type=volume,source=podconnect-hub-deps-931b9b82e53a,target=/app/node_modules \
  --env HOME=/app --env TMPDIR=/app/.tmp \
  polymath/runtime:node-22.24.0 \
  sh -c "cp -a /src/. /app/ && mkdir -p /app/.tmp && cd /app && npm ci && npm run build && npm start"
echo "container started; waiting for :3000 ..."
for i in $(seq 1 90); do
  if curl -s -m 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/ 2>/dev/null | grep -q "^200$"; then
    echo "HUB UP on :3000 after ${i}0s"
    break
  fi
  sleep 10
done
curl -s -m 8 -o /tmp/hub-page.html -w "HTTP:%{http_code} size:%{size_download}\n" http://127.0.0.1:3000/ || echo "hub not up yet"
echo "=== HUB PILOT END $(date -u +%FT%TZ) ==="
