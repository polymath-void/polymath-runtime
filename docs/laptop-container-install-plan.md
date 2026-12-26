# Laptop Container Install Plan — New VM Containers to Laptop Docker

**Date:** 2026-12-25 ~22:45 +06
**Status:** ✅ COMPLETE 2026-12-26 ~00:02 +06 — all 4 phases done. docker-demo was SKIPPED on Shuvo's order ("Demo bad diye"). Full report: `docs/laptop-install-report.md`.
**Final result (verified live on the laptop):** new prun 0.1.0 (2,077,512 B, `--app` + mask), new GUI dashboard (server.mjs 1,644 lines, :8888 → 200), neofetch + jq apps working, nginx :80 fixed (see Phase 3 note), Hub :3000 → 200 untouched. Disk / 15G free.
**Goal:** Install the new containers built on the VM onto the laptop's Docker (Polymath Runtime), so the laptop runs the same apps as the VM.

## The new containers (VM, verified live 2026-12-25 ~22:45)

These are the containers/apps on the VM that are NOT on the laptop yet.

| # | Name | What it is | VM image | VM image id | Port |
|---|------|-----------|----------|-------------|------|
| 1 | **polymath-dashboard** | New GUI dashboard (server.mjs 1,644 lines, Simple + Advanced view) | polymath/dashboard:1 | 5b550f5f9cf7 | :8888 |
| 2 | **nginx-demo** | Real open-source web server (nginx) | nginx:latest | d7651a0bea49 | :80 |
| 3 | **docker-demo-run** | Node demo app ("Hello from Docker!") | polymath/runtime:node-22 | 2394e5dc7559 | :3000 |
| 4 | **neofetch** (app) | CLI app — prints system info (Debian logo, kernel, CPU) | polymath/apps/neofetch:1 | c1df2c5b6969 | — (run on demand) |
| 5 | **jq** (app) | CLI app — JSON tool (GitHub jqlang/jq), v1.6 | polymath/apps/jq:1 | c3cb497ccfce | — (run on demand) |

**NOT to transfer:** `polymath/apps/diag:1` — a diagnostic scratch image from the jq investigation, not a real app.

**Already on the laptop (no change needed):**
- `podconnect-hub-run` (Hub, :3000 → 200) — already Up.
- Old `polymath-dashboard` (914 lines, :8888 → 200) — will be REPLACED by the new GUI in Phase 1.
- Base image `polymath/runtime:base-bookworm` — laptop already has its own proper base (a3c1b090f950) under the same tag. No transfer needed.
- Runtime images `node-22`, `rust-1.82.0`, `rust-1.99.1` — already on the laptop.

**Laptop disk:** / has **15 GB free** (after the 2026-12-25 cleanup: 5.9G → 15G). Enough for rebuilds. Do NOT transfer the 2.0 GB VM image tarballs — rebuild images on the laptop instead (the proven path; avoids the `nerdctl load` containerd 2.x bug).

## Phase 0 — Prerequisite: new prun on the laptop (GATE — do this first) — ✅ DONE 2026-12-25 ~22:58

Nothing else can be built or installed on the laptop until this is done. The laptop prun is OLD (2,066,896 bytes, no `--app`, no proxy-mask fix). The VM prun is NEW (2,078,864 bytes, with `--app` + mask).

1. Transfer the prun **source** (not the binary) from the VM `~/workspace/projects/polymath-docker/prun/` to the laptop `~/polymath-runtime/prun/`.
2. Rebuild on the laptop: `cargo build --release` (in `~/polymath-runtime/prun/`).
3. Activate: copy the new binary to `~/bin/prun`.
4. Verify: `~/bin/prun --version` → 0.1.0; `prun build --help` shows `--app`; `prun run --dry-run` shows proxy values masked (`***`).
5. **Do NOT copy the VM binary** — glibc risk (VM binary needs GLIBC_2.39; rebuild on the laptop instead).

**Result:** DONE. 15 files transferred (sha256 match), cargo exit 0, binary 2,077,136 B → `~/bin/prun`, 0.1.0, `--app` present, mask verified. **But:** Phase 0 only did feature checks, not build/run tests — Phase 2 found 3 bugs (nerdctl.sh wrapper first candidate / nsenter EPERM, `--cgroup-parent` inject, `--user root` in run/service) and fixed them; rebuilt binary 2,077,512 B, unit 34/34 + CLI 16/16 pass. The laptop prun fixes are NOT yet backported to the VM (VM prun still old) — open, Shuvo's call.

## Phase 1 — New GUI dashboard — ✅ DONE 2026-12-25 ~23:00

1. Transfer dashboard files from the VM `~/workspace/projects/polymath-docker/dashboard/` to the laptop `~/polymath-runtime/dashboard/`:
   - `server.mjs` (1,644 lines) + `public/` (6 files: index.html, app.js, simple.js, advanced.js, launcher.js, style.css).
2. Rebuild the image on the laptop: `polymath/dashboard:1`.
3. Stop the OLD dashboard container, start the NEW one on :8888 (with `--restart=unless-stopped`, same as the VM start script).
4. Verify: `curl :8888/api/health` → 200, and open the GUI — Simple view loads, engine shows running.

**Result:** DONE. 7 files transferred (sha256 match). Image `polymath/dashboard:1` id `21ffecfbd2b2` rebuilt on the laptop (no tarball). Container `e64d0a66b1b6` Up, :8888, `--restart=unless-stopped`. Old container removed. `/api/health` → 200, `/api/status` → 200. Hub untouched. Live screenshots of the new GUI: `docs/gui-screenshots/laptop-dashboard-desktop.png` + `laptop-dashboard-mobile.png`.

## Phase 2 — neofetch + jq apps — ✅ DONE 2026-12-25 ~23:08

1. Transfer app sources from the VM to the laptop:
   - `apps/neofetch/` (polymath.yaml + Dockerfile) → laptop `~/polymath-runtime/apps/neofetch/`
   - `apps/jq/` (polymath.yaml + Dockerfile + `debs/` with 3 .deb files) → laptop `~/polymath-runtime/apps/jq/`
2. Build each on the laptop with the NEW prun (from Phase 0):
   - `prun build --app` in `apps/neofetch/` → image `polymath/apps/neofetch:1`
   - `prun build --app` in `apps/jq/` → image `polymath/apps/jq:1`
3. Verify by running each:
   - `prun --project apps/neofetch run` → prints real neofetch output (Debian logo, Debian 12, kernel), exit 0.
   - `prun --project apps/jq run` → `jq --version` prints `jq-1.6`, and `echo '{"a":1}' | jq .a` prints `1`.
4. **Note — proxy:** The laptop has direct internet, so `apt` inside the build should work without the VM's egress-proxy 407 problem. The jq agent found on the VM that the proxy credential goes stale per-process (407), and fixed it by downloading .deb files on the host + `COPY + dpkg -i` (no network inside the build). The jq app already uses that pattern (its `debs/` dir is included in the transfer). If `apt` fails on the laptop for any reason, use the same `.deb` approach for neofetch.

**Result:** DONE. 7 files transferred (4 text + 3 jq .deb base64, sha256 match) + neofetch .deb via curl on the laptop. Images: `polymath/apps/jq:1` id `fe54a9ba353e`, `polymath/apps/neofetch:1` id `fc785c9f006f`. Verified: neofetch real output (Debian 12, HP Pavilion g6, kernel 7.0.0-56), exit 0; jq `jq-1.6`, pipe test → `1`, exit 0. Dockerfile fix applied on the laptop: `USER root` → install → `USER polymath`; neofetch apt → .deb pattern (apt failed exit 100). The Dockerfile fix is NOT yet backported to the VM — open, Shuvo's call.

## Phase 3 — nginx + docker-demo — ✅ DONE (nginx) / docker-demo SKIPPED 2026-12-26 ~00:02

1. **nginx-demo:**
   - Pull the image on the laptop: try `nerdctl pull docker.io/library/nginx:latest` first; if it fails with the containerd 2.x unpack error (same bug as the VM), use `ctr images pull docker.io/library/nginx:latest`.
   - Run: `nerdctl run -d --name nginx-demo --network host docker.io/library/nginx:latest`
   - Verify: `curl :80` → 200, "Welcome to nginx!".
2. **docker-demo-run:** SKIPPED on Shuvo's order ("Demo bad diye", 2026-12-25 ~22:47) — docker-demo is a test app ("Hello from Docker!"), not a real app, and stays VM-only. It was NOT transferred to the laptop.
3. **Restart policy:** nginx-demo and docker-demo currently have NO restart policy (they will not auto-start after a laptop reboot). Add `restart: always` (docker-demo fixture) / `--restart=unless-stopped` (nginx) if Shuvo wants them kept running, or leave them as demos that are started on demand.

**Result — nginx:** DONE 2026-12-26 ~00:02. Image pulled fresh on the laptop (`nginx:latest` id `d7651a0bea49`, exact match with the VM; `nerdctl pull` worked, no ctr fallback needed). The container first went into a Restarting loop: `bind() to 0.0.0.0:80 failed (13: Permission denied)` — root cause: laptop rootless Docker (uid 1000) + `ip_unprivileged_port_start=1024`. Fixed with one sudo command (Shuvo provided the sudo password transiently, not stored): `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=0`, persisted in `/etc/sysctl.d/99-unprivileged-ports.conf` (survives reboot). Container `nginx-demo` id `14685d5f63d8` Up, host networking. Verified: `curl :80` → 200, real "Welcome to nginx!" page. Live screenshot: `docs/gui-screenshots/laptop-nginx.png`. nginx-demo has NO restart policy yet — start it by hand after a reboot, or ask to add one.

## Phase 4 — Verify everything + finish — ✅ DONE 2026-12-26 ~00:02

1. List all containers on the laptop: `nerdctl ps` — expect Hub, new dashboard, nginx-demo, docker-demo-run all Up.
2. HTTP checks: Hub :3000 → 200, dashboard :8888 → 200, nginx :80 → 200, docker-demo :3000 → 200.
3. App checks: neofetch runs (exit 0), jq runs (`jq-1.6`).
4. Confirm the old dashboard container is gone (replaced by the new one).
5. Report the final state to Shuvo.

**Result:** DONE. Laptop containers Up: dashboard `e64d0a66b1b6`, Hub `64732d7e8ad4`, nginx-demo `14685d5f63d8`. HTTP: Hub :3000 → 200, dashboard :8888/health → 200, :8888/status → 200, nginx :80 → 200. Apps: neofetch real output exit 0, jq `jq-1.6` exit 0. Old dashboard container gone (replaced). docker-demo NOT on the laptop (skipped per Shuvo). Disk / 15G free. User manual: `docs/docker-container-manual.md` (also synced to the laptop).

## Decisions needed from Shuvo (before starting) — all ANSWERED

1. **Start the transfer?** ✅ YES — approved 2026-12-25 ~22:47 ("laptop a install er plan approved"), Road 2 (source transfer + laptop rebuild). Executed 2026-12-25 ~22:47 → 2026-12-26 ~00:02.
2. **Restart policy for nginx-demo + docker-demo?** Still open — nginx-demo has NO restart policy (start by hand after a reboot, or ask to add `--restart=unless-stopped`). docker-demo is VM-only, skipped.
3. **jq + neofetch on the laptop — run on demand, or also keep as dashboard apps?** They run on demand via prun (verified). Dashboard listing is the GUI's project registry — no decision taken yet.

**Open follow-up (Shuvo's call awaited):** backport the laptop's 3 prun fixes + the Dockerfile fix (`USER root` → install → `USER polymath`) to the VM — the VM prun (`~/bin/prun`, 2,078,864 B) is still the old build without them.

## References

- VM state verified 2026-12-25 ~22:45: containers docker-demo-run (92aa89899f64), nginx-demo (50ebd4592be3), polymath-dashboard (1d90afc1733c) all Up.
- Laptop state verified 2026-12-25 ~22:17 (analysis agent) + disk re-checked after cleanup: / 15G free, Hub + old dashboard Up, prun OLD (2,066,896 B).
- jq install report: image `polymath/apps/jq:1` (c3cb497ccfce), `jq-1.6`, verified `jq --version` + `echo '{"a":1}' | jq .a` → `1`. Fix for VM proxy 407: host curl .deb + `COPY + dpkg -i` in `apps/jq/Dockerfile`.
- Package-install plan: `docs/package-install-plan.md` (decisions #39–#46). Laptop-shift analysis: see the 2026-12-25 ~22:17 analysis (verdict PARTIALLY, blocker = new prun).
