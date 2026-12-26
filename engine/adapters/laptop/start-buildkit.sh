#!/bin/bash
# start-buildkit.sh — start buildkitd (laptop adapter) for `nerdctl build`.
# BuildKit v0.35.2 (the version nerdctl-full 2.4.4 bundles). Uses the
# containerd worker against our bundled containerd (namespace moby,
# snapshotter overlayfs). The OCI worker is OFF: the containerd worker is
# what `nerdctl build` exports into, and it runs build-step containers
# through containerd's shim.
# buildkitd runs as the mapped root in a user namespace with a MULTI-ID
# mapping (uid 0 -> 1000, uids 1..65535 -> subuids 100000..; same for
# gids, via newuidmap/newgidmap + /etc/subuid+subgid). Run as a plain
# non-root user it refuses ("rootless mode requires to be executed as the
# mapped root in a user namespace", verified 2026-12-25). A SINGLE-id
# mapping (`unshare -Urm`) is NOT enough: buildkitd extracts the base
# rootfs.tar, whose files carry system uids/gids (0:42 shadow, 0:50
# staff, 1000:1000 polymath home), and lchown to an unmapped id fails
# with EINVAL (found 2026-12-25 01:45, base image build). The multi-id
# map makes every uid/gid in the tar mappable. It also lets build-step
# containers run as non-root users. (uidmap package provides
# newuidmap/newgidmap; /etc/subuid+subgid hold polymath:100000:65536.)
# It only talks to containerd over the socket (state-dir path, on the
# home fs, so no /run bind-mount is needed); the mounts happen inside
# containerd. Socket: state/buildkit/buildkitd.sock (the laptop user
# cannot create /run/buildkit). State lives under the project (survives
# restarts). Containerd's socket is the standard rootless one (same
# computation as start-engine.sh); buildkitd's --containerd-worker-addr
# takes the BARE path (no unix:// prefix — ctr, same client library,
# fails on it).
# Usage: ./start-buildkit.sh  (idempotent: no-op if already running)
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ADAPTER="$PROJECT/engine/adapters/laptop"
BIN="$PROJECT/resources/runtime/bin"
# State lives in the user's home, program files in $PROJECT: the
# packaged install (deb, linux-package-design §2) sets
# POLYMATH_STATE_DIR=$HOME/polymath-runtime/state while $PROJECT is
# /usr/lib/polymath-runtime. Default is the project tree ($PROJECT/state).
STATE_BASE="${POLYMATH_STATE_DIR:-$PROJECT/state}"
STATE="$STATE_BASE/buildkit"
LOG="$STATE/buildkitd.log"
SOCK="$STATE/buildkitd.sock"
PIDFILE="$STATE/buildkitd.pid"
# Containerd's socket: the HOST path of the real socket file, in the
# containerd state dir ($PROJECT/state/containerd/containerd.sock — see
# start-engine.sh: the bind in enter-userns.sh makes it also appear at
# /run/containerd/containerd.sock inside the daemon's mount ns). The
# runtime-dir path ($XDG_RUNTIME_DIR/containerd-rootless/) holds only
# child_pid, NOT the socket. BARE path (no unix:// prefix — ctr, same
# client library, fails on it).
CTRD_SOCK="$STATE_BASE/containerd/containerd.sock"

# Containerd must be up first (start-engine.sh).
if [ ! -S "$CTRD_SOCK" ]; then
    echo "ERROR: containerd socket $CTRD_SOCK missing — run $ADAPTER/start-engine.sh first" >&2
    exit 1
fi
if [ ! -x "$BIN/buildkitd" ] || [ ! -x "$BIN/buildctl" ]; then
    echo "ERROR: buildkitd/buildctl missing — run $ADAPTER/extract-engine.sh first" >&2
    exit 1
fi

export PATH="$BIN:$PATH"

mkdir -p "$STATE"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "buildkitd already running (pid $(cat "$PIDFILE"))"
else
    # buildkitd runs INSIDE containerd's user+mount namespaces (via
    # nsenter), NOT in its own unshare. The worker mounts the image
    # snapshot (overlay) in ITS mount ns to serve as the RUN-step
    # container's rootfs; mounts are per-namespace, so in a SEPARATE
    # mount ns the shim/containerd sees only the underlying EMPTY
    # directory — every RUN step then failed with "executable file
    # `/bin/sh` not found" (found 2026-12-25 ~02:06: the bundle's
    # rootfs was an empty buildkit cachemount dir, not the image
    # overlay). Sharing containerd's mount ns makes the worker's
    # overlay mounts visible to the shim, so the rootfs is populated.
    # (An earlier attempt — buildkitd in its own unshare via
    # enter-userns.sh — fixed the /run/containerd mkdir error but left
    # the mount-ns split, so RUN steps still failed.)
    # The pidfile holds the containerd unshare-parent pid, which shares
    # the daemon's userns+mount ns; nsenter -U -m joins both. The
    # PIDFILE below then holds buildkitd's own pid (nsenter execs it).
    CTRD_PID="$(cat "$STATE_BASE/containerd/containerd.pid")"
    if ! kill -0 "$CTRD_PID" 2>/dev/null; then
        echo "ERROR: containerd (pid $CTRD_PID) not running — run $ADAPTER/start-engine.sh first" >&2
        exit 1
    fi
    nohup nsenter -t "$CTRD_PID" -U -m -- "$BIN/buildkitd" \
        --addr "unix://$SOCK" \
        --allow-insecure-entitlement network.host \
        --allow-insecure-entitlement security.insecure \
        --containerd-worker-addr "$CTRD_SOCK" \
        --containerd-worker-namespace moby \
        --containerd-worker-snapshotter overlayfs \
        --containerd-worker-platform linux/amd64 \
        --oci-worker=false \
        --root "$STATE" \
        >"$LOG" 2>&1 < /dev/null &
    echo $! > "$PIDFILE"
    disown
    echo "buildkitd started (pid $(cat "$PIDFILE")), log: $LOG"
fi

for _ in $(seq 1 30); do
    if "$BIN/buildctl" --addr "unix://$SOCK" debug workers >/dev/null 2>&1; then
        echo "buildkitd up:"
        "$BIN/buildctl" --addr "unix://$SOCK" debug workers 2>&1 | head -12
        exit 0
    fi
    sleep 1
done
echo "ERROR: buildkitd did not answer within 30 s; see $LOG" >&2
tail -n 30 "$LOG" >&2
exit 1
