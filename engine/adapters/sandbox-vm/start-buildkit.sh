#!/bin/bash
# start-buildkit.sh — start buildkitd (sandbox/VM adapter) for `nerdctl build`.
# BuildKit v0.35.2 (the version nerdctl-full 2.4.4 bundles). Uses the
# containerd worker against our bundled containerd (namespace moby,
# snapshotter native). The OCI worker is OFF: the containerd worker is
# what `nerdctl build` exports into, and it runs build-step containers
# through containerd's shim, which resolves the OCI runtime binary
# ("runc") via PATH — start-engine.sh puts resources/runtime/bin first,
# where `runc` is a symlink to the crun-nokeyring wrapper.
# Socket: /run/buildkit/buildkitd.sock (one of nerdctl's default candidates).
# State lives under the project (survives VM restarts); the socket is in
# /run for the same mount-namespace reason as containerd's (see nerdctl.toml).
# Usage: ./start-buildkit.sh  (idempotent: no-op if already running)
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
BIN="$PROJECT/resources/runtime/bin"
STATE="$PROJECT/state/buildkit"
LOG="$STATE/buildkitd.log"
SOCK="/run/buildkit/buildkitd.sock"
PIDFILE="$STATE/buildkitd.pid"

export PATH="$BIN:$PATH"

mkdir -p "$STATE" /run/buildkit

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "buildkitd already running (pid $(cat "$PIDFILE"))"
else
    nohup "$BIN/buildkitd" \
        --addr "unix://$SOCK" \
        --allow-insecure-entitlement network.host \
        --allow-insecure-entitlement security.insecure \
        --containerd-worker-addr /run/containerd/containerd.sock \
        --containerd-worker-namespace moby \
        --containerd-worker-snapshotter native \
        --containerd-worker-platform linux/amd64 \
        --oci-worker=false \
        --root "$STATE" \
        >"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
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
