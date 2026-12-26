#!/bin/bash
# stop-engine.sh — stop the bundled engine started by start-engine.sh.
# Stop running containers first (nerdctl stop); killing containerd with
# live containers leaves them orphaned under their shims.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# State split (linux-package-design §2): POLYMATH_STATE_DIR wins,
# default is the project tree.
STATE_BASE="${POLYMATH_STATE_DIR:-$PROJECT/state}"
STATE="$STATE_BASE/containerd"
PIDFILE="$STATE/containerd.pid"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
SOCK_DIR="$RUNTIME_DIR/containerd-rootless"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    kill "$(cat "$PIDFILE")"
    echo "containerd (pid $(cat "$PIDFILE")) stopped"
    rm -f "$PIDFILE"
else
    echo "containerd not running (no live pid in $PIDFILE)"
    rm -f "$PIDFILE"
fi
rm -f "$SOCK_DIR/child_pid"
