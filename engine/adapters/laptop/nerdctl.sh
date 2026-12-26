#!/bin/bash
# nerdctl.sh — run nerdctl against the laptop engine (laptop adapter).
# nerdctl must run inside a user+mount namespace (via enter-userns.sh):
#  * outside a userns it is in rootless mode and tries to nsenter the
#    daemon's network namespace, which fails with EPERM for a non-root
#    user (verified 2026-12-25: ps/images/pull/info all fail);
#  * inside a userns it runs as uid 0 (root mode), uses the default
#    socket /run/containerd/containerd.sock (bind-mounted to the state
#    dir by enter-userns.sh), and does not do the rootless nsenter.
# The userns uses a MULTI-ID mapping (uid 0 -> 1000, uids 1..65535 ->
# subuids 100000..; same for gids, via newuidmap/newgidmap +
# /etc/subuid+subgid). A SINGLE-id mapping (`unshare -Urm`) is NOT
# enough: image layers carry system uids/gids (0:42 shadow, 0:50 staff,
# 1000:1000 polymath home), and any chown to an unmapped id fails with
# EINVAL (found 2026-12-25 01:45, base image build). The multi-id map
# makes every uid/gid in an image mappable. (uidmap package provides
# newuidmap/newgidmap; /etc/subuid+subgid hold polymath:100000:65536.)
# The data-root is passed as a flag (nerdctl.toml has no data-root field
# in 2.4.4 — it rejects unknown fields in strict mode). It must be a path
# the unprivileged user can write: root-mode nerdctl (inside a userns,
# euid 0) would otherwise want /var/lib/nerdctl, which it cannot create.
# Usage: ./nerdctl.sh <nerdctl args...>
# prun (step 6) must invoke nerdctl through this wrapper, not the bare binary.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ADAPTER="$PROJECT/engine/adapters/laptop"
BIN="$PROJECT/resources/runtime/bin"
# State lives in the user's home, program files in $PROJECT: the
# packaged install (deb, linux-package-design §2) sets
# POLYMATH_STATE_DIR=$HOME/polymath-runtime/state while $PROJECT is
# /usr/lib/polymath-runtime. Default is the project tree ($PROJECT/state).
STATE_BASE="${POLYMATH_STATE_DIR:-$PROJECT/state}"
STATE="$STATE_BASE/containerd"
export NERDCTL_TOML="$ADAPTER/nerdctl.toml"
export PATH="$BIN:$PATH"
# BUILDKIT_HOST: buildkitd's socket is in the state dir (start-buildkit.sh),
# not /run/buildkit — `nerdctl build` otherwise only tries the three
# default /run/buildkit-* sockets and fails "no buildkit host is
# available" even though buildkitd is up (found 2026-12-25 01:45, base
# image build). `buildkit_host` is NOT a valid nerdctl.toml field in
# 2.4.4 (strict mode rejects it), so it goes here as an env var, which
# `nerdctl build` reads. Other subcommands ignore it. The path is on the
# home fs, so it is reachable from inside the userns.
export BUILDKIT_HOST="unix://$STATE_BASE/buildkit/buildkitd.sock"
# `nerdctl run` through this wrapper runs as root inside the user
# namespace, so crun creates the container cgroup directly; without
# --cgroup-parent it tries /sys/fs/cgroup/moby and fails with
# "Permission denied" (found 2026-12-25 Phase 2: prun's live-container
# test failed exactly this way; bare rootless nerdctl lets systemd place
# the cgroup, which is why the failure only appears via the wrapper).
# The established parent is the polymath-runtime slice (step 7, the
# build-test scripts, the dashboard start script). Only inject when the
# caller did not already pass one.
# NOTE: prun calls `nerdctl --namespace moby run ...`, so the "run"
# subcommand is NOT $1 — scan "$@" for it and insert the flag after it.
ARGS=("$@")
_run_idx=-1
_i=0
for _a in "$@"; do
    if [ "$_a" = "run" ]; then _run_idx=$_i; break; fi
    _i=$((_i + 1))
done
if [ "$_run_idx" -ge 0 ]; then
    _has_parent=0
    for _a in "$@"; do
        case "$_a" in --cgroup-parent|--cgroup-parent=*) _has_parent=1 ;; esac
    done
    if [ "$_has_parent" -eq 0 ]; then
        _uid="$(id -u)"
        _parent="/user.slice/user-${_uid}.slice/user@${_uid}.service/app.slice/polymath-runtime"
        _dir="/sys/fs/cgroup${_parent}"
        mkdir -p "$_dir" 2>/dev/null || true
        for _c in cpu memory pids; do
            echo "+$_c" > "$_dir/cgroup.subtree_control" 2>/dev/null || true
        done
        _head=("${@:1:$((_run_idx + 1))}")
        _tail=("${@:$((_run_idx + 2))}")
        ARGS=("${_head[@]}" --cgroup-parent "$_parent" "${_tail[@]}")
    fi
fi
exec unshare --user --map-user=0 --map-users=1:100000:65535 \
    --map-group=0 --map-groups=1:100000:65535 --mount --fork \
    "$ADAPTER/enter-userns.sh" "$STATE" "$BIN/nerdctl" \
    --data-root "$HOME/.local/share/nerdctl" "${ARGS[@]}"
