#!/bin/bash
# services/nginx.sh — recreate the nginx-demo container.
# Captured from the LIVE container (nerdctl inspect nginx-demo,
# 2026-12-26 ~18:55): image docker.io/library/nginx:latest, --network host
# (port 80 via host networking — no -p mapping), custom nginx.conf bind-
# mounted read-only from state/nginx-root.conf (persistent, in home).
# No restart policy on the live container (matches the manual: "nginx-demo
# has no restart policy yet — start it by hand"). Idempotent: removes any
# old container of the same name first.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

"$PROJECT/services/_clean-stale-name.sh" nginx-demo || true
"$NERDCTL" --namespace moby rm -f nginx-demo >/dev/null 2>&1 || true
"$NERDCTL" --namespace moby run -d --name nginx-demo \
  --network host \
  -v "$PROJECT/state/nginx-root.conf:/etc/nginx/nginx.conf:ro" \
  docker.io/library/nginx:latest

# Health check: :80 must answer 200.
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:80/ 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then echo "nginx :80 OK (200)"; exit 0; fi
  sleep 1
done
echo "ERROR: nginx did not answer 200 on :80" >&2
exit 1
