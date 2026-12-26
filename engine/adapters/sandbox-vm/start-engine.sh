#!/bin/bash
# start-engine.sh — start the bundled engine (sandbox/VM adapter).
# Everything load-bearing lives under the project (~/workspace survives
# VM restarts; /etc, /var and systemd units do not). Run from anywhere.
# Usage: ./start-engine.sh  (idempotent: no-op if already running)
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNTIME="$PROJECT/resources/runtime"
STATE="$PROJECT/state/containerd"
BIN="$RUNTIME/bin"
LOG="$STATE/containerd.log"
SOCK="$STATE/containerd.sock"
PIDFILE="$STATE/containerd.pid"

export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
# The containerd shim resolves the OCI runtime binary ("runc") via PATH,
# so our bin dir (crun wrapper + a `runc` symlink to it) must be first.
# This also puts buildctl/buildkitd on PATH for `nerdctl build`.
export PATH="$BIN:$PATH"

mkdir -p "$STATE/root" "$STATE/state" /run/containerd
# FIX-B (2026-12-26): wipe-prone paths, recreated at every engine start.
# nerdctl state + CNI config now live under the project (see nerdctl.toml
# data_root / cni_netconfpath); /opt/cni/bin is still referenced by
# containerd's CRI defaults, so re-create it as symlinks to the persisted
# plugin binaries. If the home CNI conflist is ever missing but the old
# /etc copy survived, copy it in (belt & braces — nerdctl regenerates the
# bridge conflist on first bridge use anyway).
mkdir -p "$PROJECT/state/nerdctl" "$PROJECT/state/cni/net.d" /opt/cni/bin
for p in "$RUNTIME/cni/bin/"*; do ln -sf "$p" "/opt/cni/bin/$(basename "$p")"; done
# FIX (2026-12-27): /opt/engine must also be recreated at every engine
# start — /opt is overlay (wiped on reboot). The install-fix agent made
# this symlink by hand (2026-12-26 19:11); it dies on the next restart
# unless start-engine.sh owns it. The dashboard/prun resolve engine
# binaries through it.
ln -sfn "$RUNTIME" /opt/engine
if [ ! -f "$PROJECT/state/cni/net.d/nerdctl-bridge.conflist" ] && [ -f /etc/cni/net.d/nerdctl-bridge.conflist ]; then
    cp /etc/cni/net.d/nerdctl-bridge.conflist "$PROJECT/state/cni/net.d/"
fi

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "containerd already running (pid $(cat "$PIDFILE"))"
else
    # Socket: our own polymath.sock (FIX 2026-12-27 — the system
    # containerd owns the default /run/containerd/containerd.sock;
    # see nerdctl.toml). NOT under ~/workspace (mount-ns boundary).
    # --config is REQUIRED: without a config file containerd's built-in
    # defaults leave the unpacker platforms empty and every pull fails
    # with "no unpack platforms defined". The config is the stock
    # `containerd config default` output (version 4); root/state are
    # overridden by the flags below.
    nohup "$BIN/containerd" \
        --config "$PROJECT/engine/adapters/sandbox-vm/containerd-config.toml" \
        --root "$STATE/root" \
        --state "$STATE/state" \
        --log-level info \
        >"$LOG" 2>&1 &
    echo $! > "$PIDFILE"
    echo "containerd started (pid $(cat "$PIDFILE")), log: $LOG"
fi

# Wait for the socket to answer (max ~30 s).
for _ in $(seq 1 30); do
    if "$BIN/nerdctl" version >/dev/null 2>&1; then
        echo "engine up:"
        "$BIN/nerdctl" version
        exit 0
    fi
    sleep 1
done
echo "ERROR: containerd did not answer within 30 s; see $LOG" >&2
tail -n 30 "$LOG" >&2
exit 1
