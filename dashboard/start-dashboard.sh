#!/bin/bash
# start-dashboard.sh — start the Polymath Runtime dashboard.
# Two modes:
#   --dev        host node (development/testing ONLY — never the run-time
#                hosting; decision #19 says container from day one).
#   --container  run the dashboard in its own container on our node image
#                (the real hosting). Requires: engine running + the
#                polymath/runtime:node-22.24.0 image built (runtime-builder).
# The engine starts first and launches the dashboard container (#19).
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="${1:- --container}"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"

engine_ok() {
  NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby version >/dev/null 2>&1
}

case "$MODE" in
  --dev)
    echo "DEV mode: host node (testing only — not the run-time hosting)."
    command -v node >/dev/null || { echo "node not on PATH (need nvm: source ~/.nvm/nvm.sh && nvm use 22)"; exit 1; }
    echo "node: $(node --version)"
    export POLYMATH_HOME="$PROJECT"
    export NERDCTL_BIN="$NERDCTL"
    export NERDCTL_TOML
    export PORT="${PORT:-8888}"
    cd "$PROJECT/dashboard" && exec node server.mjs
    ;;
  --container)
    engine_ok || { echo "engine not running — start it first (engine/adapters/sandbox-vm/start-engine.sh)"; exit 4; }
    NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby images -q polymath/runtime:node-22.24.0 | grep -q . \
      || { echo "image polymath/runtime:node-22.24.0 not built yet — build it first (dashboard Maintenance view, or the runtime-builder)"; exit 4; }
    # Build the dashboard image from its own Dockerfile (FROM our node
    # runtime image) if it is missing, or when --rebuild is passed.
    # The runtime image alone does NOT contain server.mjs — running it
    # directly fails with "executable path not specified".
    if [ "${2:-}" = "--rebuild" ] || ! NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby images -q polymath/dashboard:1 | grep -q .; then
      echo "building dashboard image polymath/dashboard:1 ..."
      # nerdctl finds buildctl via PATH; buildkitd must be up (its socket
      # is one of nerdctl's default candidates). Same PATH rule as
      # start-buildkit.sh / start-engine.sh.
      export PATH="$PROJECT/resources/runtime/bin:$PATH"
      NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby build \
        -t polymath/dashboard:1 -f "$PROJECT/dashboard/Dockerfile" "$PROJECT/dashboard" \
        || { echo "dashboard image build failed"; exit 1; }
    fi
    # Stop an old dashboard container, if any (idempotent start).
    NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby rm -f polymath-dashboard >/dev/null 2>&1 || true
    # Host networking on the VM adapter; the containerd socket and the
    # engine binaries are mounted in; state is the workspace state dir;
    # project folders are mounted so polymath.yaml edits land on disk.
    # --user root: the VM sandbox blocks the default polymath user from
    # loading shared libs (libc/libdl EACCES — node proof 2026-12-24:
    # node --version exit 127 as polymath, v22.24.0 exit 0 as root).
    # The laptop adapter runs as polymath; this flag is VM-only.
    # F1 fix (2026-12-25): the dashboard container could not execute its
    # main verbs (lifecycle/prune/exec) because the mounts did not line
    # up with the host paths. nerdctl/prun inside the container resolve
    # REAL host paths (/home/hatch/workspace/..., /var/lib/nerdctl/...),
    # so those paths are mounted at IDENTICAL locations here, and prun
    # is mounted + PRUN_BIN set (server.mjs defaults to ~/bin/prun,
    # which is /root/bin/prun inside the container and does not exist).
    # NOTE: prun is mounted at /usr/local/bin/prun (NOT under /opt/engine)
    # because /opt/engine is itself a read-only mount — a file mount
    # inside it fails at container creation ("No such file or directory").
    # --cap-add SYS_ADMIN (2026-12-25, THE REAL F1 FIX): nested container
    # creation needs mount() for snapshot bind-mounts. The VM sandbox
    # blocks mount() inside a plain container (even as root — proven by
    # a direct bind-mount test). --privileged was tried and REVERTED: it
    # makes container creation fail outright ("mount sysfs to sys:
    # Operation not permitted"). But --cap-add SYS_ADMIN alone WORKS:
    # a bind mount inside the container succeeds (MOUNT_OK), and it does
    # not trigger the sysfs mount that --privileged does. This is the
    # minimal capability the dashboard needs — not full privileged.
    # POLYMATH_HOME is the HOST path ($PROJECT), NOT /opt/polymath-runtime
    # (2026-12-25, durable F1 fix): prun computes nerdctl as
    # $POLYMATH_HOME/resources/runtime/bin/nerdctl, and the containerd
    # shim (on the host) execs that path — so it must exist on the host.
    # The identical-path mount (-v $HOME/workspace/projects:
    # /home/hatch/workspace/projects) makes the host path valid inside
    # the container too, so one path works on both sides. The old
    # /opt/polymath-runtime symlink on the host was LOST on a VM restart
    # (2026-12-25 14:16) — that is why this is now a code fix, not a
    # host-side symlink. /opt/polymath-runtime is still mounted (other
    # things reference it) but POLYMATH_HOME no longer points to it.
    # /run/buildkit mount (2026-12-26, self-service install fix): the
    # dashboard's install builds run `prun build --app` INSIDE this
    # container, and prun's buildctl talks to buildkitd on the host
    # socket /run/buildkit/buildkitd.sock. Without this mount no image
    # build works from inside the container ("no buildkit host is
    # available"). The container only mounts /run/containerd without it.
    # Proxy env passthrough (2026-12-26, same fix): the server's
    # hasEgressProxy() decides the VM .deb-closure path vs the direct-apt
    # path, the apt probe passes proxy through from this container's
    # env, and git clone / curl inside the container need the proxy to
    # reach the internet through the VM egress proxy. Without these the
    # server thinks the host has direct internet and uses apt-direct,
    # which dies with proxy 407 in the build. The credential is NOT
    # baked into the image — it is run-time container env only
    # (owner-only, tailnet-only), and server.mjs masks proxy values in
    # job logs (maskSecrets). The design's no-secret rule is about
    # generated Dockerfiles/images (build args -> layers), not this.
    exec env NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby run -d --name polymath-dashboard \
      --network host \
      --user root \
      --cap-add SYS_ADMIN \
      -v /run/containerd:/run/containerd \
      -v /run/buildkit:/run/buildkit \
      -v /proc:/host/proc:ro \
      -v "$PROJECT/resources/runtime:/opt/engine:ro" \
      -v "$PROJECT:/opt/polymath-runtime:ro" \
      -v "$PROJECT/dashboard/state:/app/state" \
      -v "$HOME/workspace/projects:/workspace/projects" \
      -v "$HOME/workspace/projects:/home/hatch/workspace/projects" \
      -v "$PROJECT/state/nerdctl:/var/lib/nerdctl" \
      -v "$HOME/bin/prun:/usr/local/bin/prun:ro" \
      -e POLYMATH_HOME=$PROJECT \
      -e PROJECTS_DIR=/workspace/projects \
      -e PATH_PREFIX_MAP="$HOME/workspace/projects=/workspace/projects" \
      -e NERDCTL_BIN=/opt/engine/bin/nerdctl \
      -e NERDCTL_TOML=$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml \
      -e PRUN_BIN=/usr/local/bin/prun \
      -e HOST_PROC=/host/proc \
      -e HTTP_PROXY="${HTTP_PROXY:-}" \
      -e HTTPS_PROXY="${HTTPS_PROXY:-}" \
      -e http_proxy="${http_proxy:-}" \
      -e https_proxy="${https_proxy:-}" \
      -e NO_PROXY="${NO_PROXY:-}" \
      -e no_proxy="${no_proxy:-}" \
      -e PORT=8888 \
      -e XPRA_IPC_MODE=shared \
      polymath/dashboard:1
    ;;
  *)
    echo "usage: $0 [--dev | --container]"
    exit 2
    ;;
esac
