# VM state — current, and what must happen before any VM build

Checked 2026-12-24 03:24 +06 (raw output:
`evidence/vm-readiness-2026-12-24.txt`).

## Update 2026-12-24 ~03:42 +06 (master's live re-check)

- Balloon pulled full ~03:36 on Shuvo's order: Balloon 6292 MB → 0,
  Available 135 MB → 6247 MB right after (free -m showed 6509 MB
  available). Re-check ~03:42: **4579 MB available** — the balloon is
  re-inflating, still above the 2000 MB bar in prerequisite 2.
- Real VM disk verified: **139 GB free** on `/home/hatch` (150 GB total,
  8% used). Prerequisite 3's measurement is done.
- Stack **STILL DOWN**: `nerdctl` not found, containerd inactive,
  `/etc/nerdctl/nerdctl.toml` missing, hub/pitch curl 000.
  Prerequisite 1 (restore the stack) is still open — no build before it.

## Current state: Docker stack DOWN

- `nerdctl`: command not found.
- `containerd`: inactive (`systemctl is-active` → inactive, no process).
- `/etc/nerdctl/nerdctl.toml`: missing.
- Hub / Pitch: curl 000 (Caddy :8080 not answering).
- Arch: x86_64 (matches the laptop — good for portability).
- RAM: 7.8 GB total, **232 MB available at 03:24** (balloon holds the rest).
  Updated ~03:42 — see the Update above (4579 MB available).
- Disk: the `df` in that check showed the exec sandbox's overlay view
  (7.5G total) — NOT a VM disk measurement. Re-check real VM disk
  before building. (Done ~03:42: 139 GB free on `/home/hatch`, 150 GB
  total, 8% used.)

## Why it is down (most likely)

The VM's root filesystem is ephemeral: every restart/replacement wipes
containerd, nerdctl, `/etc/nerdctl`, all images and systemd units, while
`~/workspace` survives. A restart since the last restore (2026-12-23
~14:13) would explain this exactly. Either the restart happened less
than 15 minutes before the check (watchdog cron runs every 15 min), or
the restore is failing. Not established which — check the watchdog log
(`~/workspace/tools/balloon-watchdog.log` is the RAM log; the stack
restore log lives with the docker-live-projects tooling) before
assuming.

## Prerequisites before ANY VM build

1. Restore the stack by fetching fresh static containerd + nerdctl +
   crun into `resources/runtime/` and starting the bundled engine
   (decisions #21/#22). Do NOT run `tools/ensure.sh` in
   `docker-live-projects/` — the safety gate (AGENT.md §8) forbids
   running or copying anything from that project without Shuvo's
   explicit go-ahead, which has not been given. Verify the bundled
   engine with `nerdctl version` + a throwaway test container. (The old
   `curl http://127.0.0.1:8080/hub/` → 200 check belongs to the OLD
   hub/pitch stack, which this build does not restore — see
   prerequisite 4.)
2. Pull RAM up with the balloon tool (target ≥ 2000 MB available).
   Never start an image build at 232 MB available.
3. Re-check real VM disk space (images need ~2.5–4 GB).
4. ~~Confirm the old hub/pitch stack is healthy again, so the new build
   does not get blamed for an old stack's outage.~~ SUPERSEDED
   2026-12-24 ~04:03 (master): the old stack is NOT restored by this
   build — restoring it needs `tools/ensure.sh`, which the safety gate
   forbids without Shuvo's go-ahead. The new runtime is independent of
   hub/pitch; the old stack's health is a separate item for the
   operator to raise with Shuvo, not this build's prerequisite.

## What this does NOT change

- The plan, the docs, and the VM-first order all stand. This is a
  restore task, not a redesign.
- Nothing was built on the laptop — only the plan exists so far — so
  flipping the build to the VM loses no work.
