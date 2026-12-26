#!/bin/bash
# services/_clean-stale-name.sh — remove a stale nerdctl name file.
# A VM restart (or an interrupted `nerdctl run`) can leave a name file
# (state/nerdctl/*/names/moby/<name>) pointing at a container ID that no
# longer exists in containerd. `nerdctl rm -f <name>` does NOT remove such
# a stale name — it looks the container up first, finds nothing, and
# returns without touching the name file — so a later
# `nerdctl run --name <name>` fails with:
#   name-store error / name "<name>" is already used by ID <dead-id>
# This helper removes the name file ONLY when the container does not exist
# in containerd, so a live/created container is never orphaned.
# Usage: _clean-stale-name.sh <name>
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
export NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
NAME="${1:?usage: _clean-stale-name.sh <name>}"
# Container exists (running or created)? Leave it — `nerdctl rm -f` handles it.
if "$NERDCTL" --namespace moby inspect "$NAME" >/dev/null 2>&1; then
  exit 0
fi
for f in "$PROJECT"/state/nerdctl/*/names/moby/"$NAME"; do
  if [ -e "$f" ]; then rm -f "$f" && echo "cleaned stale name: $NAME ($f)"; fi
done
exit 0
