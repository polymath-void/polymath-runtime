#!/bin/bash
# stop-engine.sh — stop the bundled engine started by start-engine.sh.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
STATE="$PROJECT/state/containerd"
PIDFILE="$STATE/containerd.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    kill "$(cat "$PIDFILE")"
    echo "containerd (pid $(cat "$PIDFILE")) stopped"
    rm -f "$PIDFILE"
else
    echo "containerd not running (no live pid in $PIDFILE)"
    rm -f "$PIDFILE"
fi
