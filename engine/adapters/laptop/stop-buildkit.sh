#!/bin/bash
# stop-buildkit.sh — stop the buildkitd started by start-buildkit.sh.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# State split (linux-package-design §2): POLYMATH_STATE_DIR wins,
# default is the project tree.
STATE_BASE="${POLYMATH_STATE_DIR:-$PROJECT/state}"
STATE="$STATE_BASE/buildkit"
PIDFILE="$STATE/buildkitd.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    kill "$(cat "$PIDFILE")"
    echo "buildkitd (pid $(cat "$PIDFILE")) stopped"
    rm -f "$PIDFILE"
else
    echo "buildkitd not running (no live pid in $PIDFILE)"
    rm -f "$PIDFILE"
fi
