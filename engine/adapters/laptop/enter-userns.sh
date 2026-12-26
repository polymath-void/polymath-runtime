#!/bin/bash
# enter-userns.sh — mount-ns setup for the rootless engine (laptop adapter).
# Must run inside `unshare -Urm` (user + mount ns, uid 1000 -> 0).
# nerdctl in rootless mode expects the daemon socket at
# /run/containerd/containerd.sock inside the daemon's mount namespace
# (it reaches it via /proc/<pid>/root). /run is root-owned on the host,
# so the daemon cannot create /run/containerd there — instead we
# over-mount /run with a tmpfs (private to this mount ns; the host's
# /run is unaffected), mkdir /run/containerd on it, and bind-mount the
# state dir there. The real socket then lives in the state dir (visible
# on the host at $STATE/containerd.sock) AND at
# /run/containerd/containerd.sock inside this namespace — both paths
# resolve to the same socket.
# The tmpfs over /run also hides the host's /run/systemd/resolve/, which
# the host's /etc/resolv.conf (a symlink) points at — without restoring
# it, the daemon cannot resolve registry hostnames (DNS fails). So we
# save the resolv.conf content first and restore it onto the tmpfs.
# The tmpfs ALSO hides /run/user/1000 (the runtime dir), which nerdctl's
# OCI hooks (createRuntime/poststop, run by crun as a child of the
# daemon) use via XDG_RUNTIME_DIR. So we stage a bind of the runtime
# dir under $STATE/.host first, then re-expose it on the tmpfs.
# Usage: enter-userns.sh <state-dir> <command...>
#   (execs the command after the mounts; normally containerd itself)
set -u
STATE="$1"; shift
# Save the host's DNS config before hiding /run (resolves the symlink).
mkdir -p "$STATE/.host"
cp -L /etc/resolv.conf "$STATE/.host/resolv.conf" 2>/dev/null || true
# Stage the runtime dir so it survives the /run tmpfs (bind to a path
# on the home fs, which stays visible after the over-mount).
if [ -d /run/user/1000 ]; then
    mkdir -p "$STATE/.host/run-user-1000"
    mount --bind /run/user/1000 "$STATE/.host/run-user-1000" 2>/dev/null || true
fi
# Over-mount /run with a tmpfs so we can create /run/containerd.
mount -t tmpfs tmpfs /run || { echo "enter-userns: mount tmpfs /run failed" >&2; exit 1; }
mkdir -p /run/containerd /run/systemd/resolve /run/user/1000 || { echo "enter-userns: mkdir /run/... failed" >&2; exit 1; }
mount --bind "$STATE" /run/containerd || { echo "enter-userns: bind $STATE -> /run/containerd failed" >&2; exit 1; }
# Re-expose the host runtime dir inside the namespace.
if [ -d "$STATE/.host/run-user-1000" ]; then
    mount --bind "$STATE/.host/run-user-1000" /run/user/1000 2>/dev/null || true
fi
# Restore DNS: put the saved resolv.conf where /etc/resolv.conf points.
if [ -f "$STATE/.host/resolv.conf" ]; then
    cp "$STATE/.host/resolv.conf" /run/systemd/resolve/stub-resolv.conf 2>/dev/null || true
fi
exec "$@"
