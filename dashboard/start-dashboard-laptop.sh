#!/bin/bash
# Start the Polymath dashboard on the laptop (port 8888).
# Packaged layout (linux-package-design §2, §8 item 4): program files
# live in $PROJECT (/usr/lib/polymath-runtime when installed from the
# .deb, or the repo tree in development); per-user state lives in
# $HOME/polymath-runtime (POLYMATH_STATE_DIR wins). The laptop's live
# copy (~/polymath-runtime/dashboard/start-dashboard-laptop.sh) is the
# source of this file; the only changes are the paths below.
# Laptop adapter: nerdctl.sh wrapper (userns, uid 0), host networking,
# --user root, --cgroup-parent under the dedicated parent
# (app.slice/polymath-runtime — stable, delegates cpu+memory+pids).
# The containerd socket + nerdctl binary + project dir are mounted in so
# the server can call nerdctl (read ops: ps, images, version, logs).
# NERDCTL_TOML is overridden to the laptop adapter at run time (the image
# default points at the VM's sandbox-vm adapter).
set -eu
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ADAPTER="$PROJECT/engine/adapters/laptop"
NERDCTL="$ADAPTER/nerdctl.sh"
IMAGE="polymath/dashboard:1"
# State split (linux-package-design §2): engine state in $STATE_BASE,
# dashboard state in $DASH_STATE — both under the user's home, never
# under the read-only program tree.
HOME_RT="$HOME/polymath-runtime"
STATE_BASE="${POLYMATH_STATE_DIR:-$HOME_RT/state}"
DASH_STATE="$HOME_RT/dashboard/state"

# Dedicated cgroup parent (stable: app.slice + fixed name).
CGROUP_PARENT="/user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/polymath-runtime"

# Build the image if missing.
if ! "$NERDCTL" images -q "$IMAGE" 2>/dev/null | grep -q .; then
  echo "building dashboard image $IMAGE ..."
  "$NERDCTL" build -t "$IMAGE" -f "$PROJECT/dashboard/Dockerfile" "$PROJECT/dashboard"
fi

# State dir for jobs/logs/registry (survives container restarts).
mkdir -p "$DASH_STATE"

# Stop an old dashboard container, if any (idempotent start).
"$NERDCTL" rm -f polymath-dashboard >/dev/null 2>&1 || true

echo "starting polymath-dashboard on :8888 ..."
"$NERDCTL" run -d --name polymath-dashboard \
  --restart=unless-stopped \
  --network host \
  --user root \
  --cgroup-parent "$CGROUP_PARENT" \
  -v "$STATE_BASE/containerd/containerd.sock:/run/containerd/containerd.sock" \
  -v /proc:/host/proc:ro \
  -v "$PROJECT/resources/runtime/bin/nerdctl:/opt/engine/bin/nerdctl:ro" \
  -v "$PROJECT:/opt/polymath-runtime:ro" \
  -v "$DASH_STATE:/app/state" \
  -e POLYMATH_HOME=/opt/polymath-runtime \
  -e NERDCTL_BIN=/opt/engine/bin/nerdctl \
  -e NERDCTL_TOML=/opt/polymath-runtime/engine/adapters/laptop/nerdctl.toml \
  -e NERDCTL_NS=moby \
  -e HOST_PROC=/host/proc \
  -e PATH_PREFIX_MAP="$PROJECT=/opt/polymath-runtime" \
  -e PORT=8888 \
  "$IMAGE"
