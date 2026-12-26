#!/bin/bash
# services/docker-demo.sh — recreate the docker-demo-run container.
# Captured from the LIVE container (nerdctl inspect docker-demo-run,
# 2026-12-26 ~18:55): image polymath/runtime:node-22, --network host
# (port 3002 via host networking — no -p mapping), --read-only rootfs with
# a tmpfs /tmp, command `sh -c 'cp -a /src/. /app/ && mkdir -p /app/.tmp
# && cd /app && node server.js'`. Port is 3002 (FIX 2026-12-27): :3000 is
# the PodConnect Hub (live-hub, Caddy :8080/hub/ -> 127.0.0.1:3000) and
# :3001 is the Pitch frontend — the demo must not fight production for a
# port. Source is bind-mounted read-only from examples/docker-demo (/src); /app and /app/node_modules are the named
# volumes docker-demo-out-nolock / docker-demo-deps-nolock (nerdctl
# volumes — they live under the relocated data root
# $PROJECT/state/nerdctl/1935db59/volumes/ and survive a recreate).
# Env: HOME=/app, TMPDIR=/app/.tmp. Idempotent: removes any old container
# of the same name first (volumes are NOT deleted by rm).
#
# PROXY ENV: the live container also carries HTTP(S)_PROXY / NO_PROXY /
# ALL_PROXY (injected by prun from the host environment at creation time,
# including a credential). They are NOT hardcoded here — the script passes
# through whatever proxy vars are set in the calling shell, if any. The
# demo server.js needs no proxy, so a restore without them still works.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

PROXY_ARGS=()
for v in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy ALL_PROXY all_proxy; do
  if [ -n "${!v:-}" ]; then PROXY_ARGS+=(-e "$v=${!v}"); fi
done

"$PROJECT/services/_clean-stale-name.sh" docker-demo-run || true
"$NERDCTL" --namespace moby rm -f docker-demo-run >/dev/null 2>&1 || true
"$NERDCTL" --namespace moby run -d --name docker-demo-run \
  --network host \
  --user root \
  --read-only \
  --tmpfs /tmp:noexec,nosuid,nodev \
  -v "$PROJECT/examples/docker-demo:/src:ro" \
  -v docker-demo-out-nolock:/app \
  -v docker-demo-deps-nolock:/app/node_modules \
  -e HOME=/app \
  -e TMPDIR=/app/.tmp \
  -e PORT=3002 \
  "${PROXY_ARGS[@]}" \
  docker.io/polymath/runtime:node-22 \
  sh -c 'cp -a /src/. /app/ && mkdir -p /app/.tmp && cd /app && node server.js'

# Health check: :3002 must answer 200 ("Hello from Docker!").
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3002/ 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then echo "docker-demo :3002 OK (200)"; exit 0; fi
  sleep 1
done
echo "ERROR: docker-demo did not answer 200 on :3002" >&2
exit 1
