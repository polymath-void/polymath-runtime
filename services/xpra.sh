#!/bin/bash
# services/xpra.sh — recreate the polymath-xpra container (Docker's screen).
# Captured from the LIVE container (nerdctl inspect polymath-xpra,
# 2026-12-26 ~18:55): image polymath/runtime:xpra-1, --network host
# (HTML5 client on 127.0.0.1:10000 via host networking — no -p mapping),
# --restart unless-stopped, named volume polymath-xpra-sockets mounted on
# /tmp/.X11-unix (the X socket dir shared with GUI app containers; the
# volume lives under the relocated data root
# $PROJECT/state/nerdctl/1935db59/volumes/ and survives a recreate — the
# live X100 socket file inside it is recreated by Xpra at start, it is
# not copied state). MIT-SHM fix (2026-12-27, laptop parity): --ipc
# shareable so GUI app containers can share the X server's SHM segment,
# and --tmpfs /tmp so a stale /tmp/.X100-lock can never survive a
# restart (start-xpra.sh also rm -f's the lock for the next rebuild).
# Idempotent: removes any old container of the same name first.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
export PATH="$PROJECT/resources/runtime/bin:$PATH"

"$PROJECT/services/_clean-stale-name.sh" polymath-xpra || true
"$NERDCTL" --namespace moby rm -f polymath-xpra >/dev/null 2>&1 || true
"$NERDCTL" --namespace moby run -d --name polymath-xpra \
  --network host \
  --user root \
  --restart unless-stopped \
  --ipc shareable \
  --tmpfs /tmp \
  -v polymath-xpra-sockets:/tmp/.X11-unix \
  docker.io/polymath/runtime:xpra-1

# Health check: the Xpra HTML5 client on :10000 must answer 200.
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:10000/ 2>/dev/null || echo 000)
  if [ "$code" = "200" ]; then echo "xpra :10000 OK (200)"; exit 0; fi
  sleep 1
done
echo "ERROR: xpra did not answer 200 on :10000" >&2
exit 1
