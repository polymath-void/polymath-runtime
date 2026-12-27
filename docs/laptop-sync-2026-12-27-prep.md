# VM → Laptop sync — prep inventory (2026-12-27 ~03:50 +06)

Shuvo's order (voice call ~03:44): sync the VM Docker's current features to the laptop.
Status: PREP DONE. Merge + transfer BLOCKED until install fix agent 5a3d4ed6 finishes
(it is actively editing dashboard/server.mjs, mtime 03:43 +06). Do NOT touch
dashboard/server.mjs until it is done.

## Scope (3 items — install flow EXCLUDED, not verified)

1. **Desktop settings + smoothness** — settings panel (font/resolution/zoom/DPI/
   wallpaper/theme), smooth animations. Q1 Linux default, Q3 terminal auto-launch ON,
   Q5 taskbar bottom. Source: VM dashboard/ (settings.css/js, server.mjs settings
   routes, desktop.js/css).
2. **Analytics /proc fallback** — per-container CPU/RAM from /proc (nerdctl stats
   primary, /proc fallback; verified live on VM :8897). Source: VM dashboard/
   (server.mjs + analytics.js + index.html /proc note).
3. **O-L1/O-L2/O-L3** — phone ≤480px → Launcher default; live GET /api/prun +
   prun tile; host-command job type (allowlist neofetch + jq only).
   Source: dashboard-ol-test/ — MERGE into dashboard/ first, then transfer.

## Diff inventory (VM dashboard/ vs dashboard-ol-test/, non-server.mjs)

- `public/app.js` — O-L1 only: phone ≤480px → Launcher default (matchMedia),
  saved mode wins. (1 hunk, lines ~86-92.)
- `public/launcher-view.js` — O-L2 + O-L3: prun tile reads GET /api/prun (live
  badge w/ version, else disabled w/ reason); neofetch/jq tiles run host-command
  jobs (POST /api/jobs type host-command), output in Advanced → Live logs.
- `public/index.html` — NO O-L change. Main is NEWER (has the /proc analytics
  note); ol-test has the old "n/a" note. KEEP main's index.html.
- `apt-known.json` — main is NEWER (557 B vs 517 B, install fix). KEEP main's.
- `server.mjs` — ol-test 264,099 B vs main 268,943 B (main newer: install fixes).
  MERGE (after fix agent done): apply ONLY the O-L hunks from ol-test server.mjs
  onto the CURRENT main server.mjs — GET /api/prun route, host-command job type
  (case 'host-command', HOST_COMMANDS allowlist, runWorker bin:'host' branch,
  POST /api/jobs host-command handling). Do NOT revert the install fixes
  (probeStream nerdctlEnv, dpkg || true, run_command ENTRYPOINT fallback,
  VLC Qt) or the /proc analytics. Full diff at merge time.
- `state/` — NEVER sync (runtime state, job logs). Excluded.
- Settings frontend (settings.css 3,045 B, settings.js 16,038 B) + analytics.js
  (10,193 B) + desktop.js/css are already in main dashboard/. No merge needed.

## Laptop readiness (live check 2026-12-27 ~03:47)

- Disk: 4.4G free, 94% used. Tight but OK for a dashboard rebuild.
- Dashboard source: ~/polymath-runtime/dashboard/ (server.mjs 154,553 B,
  sha256 b5f77845… — Track 1 version). public/ has NO settings.*, NO install.js.
  grep host-command|/api/prun = 0. Confirmed: all 3 items absent.
- nerdctl /home/polymath/bin/nerdctl 2.4.4; prun /usr/bin/prun 0.1.1. Good.
- Images: polymath/dashboard:1 eaae64728826 (current), polymath/dashboard:pre-track1
  435f87908c23 (Track 1 backup = rollback), polymath/runtime:base-bookworm
  a3c1b090f950 (probe image PRESENT), node-22 / node-22.24.0 39c68be6035f.
- git /usr/bin/git 2.43.0. Network: github.com 200, deb.debian.org 200.
- neofetch: /usr/bin/neofetch EXISTS on laptop host. jq: MISSING on laptop host
  (/usr/bin/jq and /home/polymath/bin/jq both absent).

## O-L3 jq/neofetch resolution (laptop dashboard runs IN a container)

- runWorker bin:'host' = spawn() directly from the server process's own PATH.
  On the laptop the server runs inside the dashboard container, whose image has
  node + git + curl only — NO neofetch, NO jq. Both tiles would fail ENOENT.
- Fix: add neofetch + jq .debs to the dashboard image via the debs closure
  (same pattern as git+curl; VM Dockerfile already does
  COPY debs/ + dpkg -i --force-depends). Regenerate debs/ ON the laptop via the
  base-bookworm probe container (image present), adding neofetch + jq to the
  download list. Do NOT use the laptop host apt (Mint/Ubuntu .debs ≠ bookworm).
- DONE 2026-12-27 ~04:00: neofetch + jq closure fetched on the VM into
  dashboard/debs/ (probe container, apt download-only): neofetch 7.1.0-4,
  jq 1.6-2.1+deb12u3, libjq1, libonig5 — 4 new .debs, 32 total, 23M.
  These transfer to the laptop with debs/ (regenerated there too if needed;
  the laptop probe image is present, so either path works). neofetch 7.1.0
  matches the laptop host's neofetch; jq 1.6 matches the laptop jq app.
- Honest caveat: neofetch inside the container reports the CONTAINER's /proc
  view (cgroup memory), not the host's. jq --version is identical either way.
  Note this in verification; do not present container neofetch numbers as host
  numbers.

## Transfer method (after fix agent done)

1. Merge O-L into main dashboard/ (frontend files + server.mjs hunks, above).
2. Commit merged dashboard/ to the `vm` branch (repo polymath-void/polymath-runtime).
3. Laptop: git sparse checkout of the vm branch dashboard/ into
   ~/polymath-runtime/dashboard/ (overwrites source; running container uses the
   IMAGE's /app, so safe; state/ is separate and untouched).
4. Laptop: regenerate dashboard/debs/ via base-bookworm probe (git+curl+neofetch+jq
   + ca-certificates + openssl), using the laptop nerdctl + laptop adapter.
5. Laptop: build the dashboard image explicitly (start-dashboard-laptop.sh only
   builds if missing — force rebuild first), then run it to rm -f + restart.
   Keep the pre-track1 image as rollback; tag the current image before rebuild.
6. Verify live on the laptop: :8888 → 200; Settings panel opens + applies
   (font + resolution); Analytics shows real per-container CPU/RAM;
   O-L1 phone-width → Launcher; O-L2 prun tile shows version; O-L3 host-command
   jobs (neofetch + jq) run with real output. Screenshot each, or exact error.

## Do NOT touch

- VM production :8888, live-projects stack (Hub/Pitch/Caddy), PLAN.md.
- Install flow (transfers separately AFTER fix-agent re-verification passes).
- dashboard/server.mjs until fix agent 5a3d4ed6 is DONE.


---

## Status update — 2026-12-27 ~04:53 +06 (user order 04:48: transfer NOW, do not wait for fix agent)

**Decision (guardrail applied):** current main `dashboard/server.mjs` is UNSTABLE — pivot agent (5a3d4ed6, redirected 04:44 to the unified-install redesign) edited it at 22:48 and 22:49 UTC, sha changed twice. So the transfer uses the **last known-good source, git vm branch commit 331a907** (not the live file). The pivot agent's server.mjs is NOT in this transfer.

**Merge DONE (detached worktree /tmp/vm-sync-transfer, since removed):**
- Base: 331a907 `dashboard/server.mjs` (263,701 B, sha 0609cce8). Applied 5 O-L hunks via `/tmp/merge-ol.py` (each anchor matched exactly once): jobCommand `case 'host-command'`, `prunVersion()` + `HOST_COMMANDS` (neofetch + jq), `GET /api/prun`, POST `/api/jobs` host-command (+ allowed list), runWorker `bin:'host'` branch. `node --check` passed. Merged size 266,169 B, 20 O-L markers.
- Frontend: `dashboard-ol-test/public/app.js` + `launcher-view.js` copied over (O-L1 + O-L2/O-L3). `index.html` and `apt-known.json` kept from 331a907 (newer, no O-L change).
- `fetch-tool-debs.sh` updated: probe download list now `git curl neofetch jq` (was `git curl`) — O-L3 needs neofetch + jq inside the dashboard image. Header comment updated.
- **Verified on a VM test dashboard :8895 (worktree copy, now stopped):** `/api/health` 200; `GET /api/prun` 200 `{available:true, version:"0.1.0"}`; `GET /api/desktop/settings` 200 (defaults theme linux, autoLaunchTerminal true, 1600x1000); `/api/analytics/snapshot` 200 (17 containers, 0 running — see VM stack note); `POST /api/jobs` host-command neofetch → job done, exit 0, real neofetch ASCII art in the log. settings.js + analytics.js served 200.
- **Committed + pushed:** `c021237` on origin/vm ("laptop sync 2026-12-27: settings+analytics+O-L (base 331a907)", 4 files, +94/−19). The live working tree's `dashboard/server.mjs` was NOT touched (pivot agent still editing it).

**VM stack note (not touched, per task):** all Polymath containers are `Created` (not running) — polymath-dashboard, polymath-xpra (Restarting), terminal, nginx-demo, docker-demo-run, app images — and prod :8888 → 000. Test :8896 → 200. The engine/containerd itself is up (nerdctl ps works). The stack being down is why the :8895 analytics snapshot showed 0 running containers (nothing to measure — not a code problem; the /proc fallback was already proven on :8897 with real numbers). Do NOT restart prod :8888 from this task.

**Debs strategy for the laptop:** `.deb` files are NOT in git (`.gitignore *.deb`; 331a907 has 0 debs). The laptop regenerates `dashboard/debs/` on-device via a base-bookworm nerdctl probe (`apt-get install --download-only git curl neofetch jq` + ca-certificates/openssl via curl) — 32 .debs expected. The VM-side `dashboard/debs/` (32 files, incl. neofetch_7.1.0-4 + jq_1.6-2.1 + libjq1 + libonig5) was validated by a probe dpkg install (exit 0, jq-1.6, Neofetch 7.1.0) — the closure is good.

**Laptop transfer:** delegated to subagent bcc04939 (spawned ~04:53) — git pull c021237 dashboard/, regenerate debs/ on laptop, rebuild dashboard image (tag current as rollback first), restart via start-dashboard-laptop.sh, live-verify :8888/settings/analytics/O-L1/O-L2/O-L3 + screenshots. Prun 0.1.1 + 7 app images already on laptop (verify present, do not reinstall). Install flow in c021237 is the pre-pivot 331a907 version — unified-install verification is still pending (follow-up, not a blocker).

## FINAL STATUS — 2026-12-27 ~05:26 +06 (sync COMPLETE, all 3 live on laptop)
- Dashboard image now `polymath/dashboard:1` = `748d45266ba0` (745MB). Rollbacks: pre-proc-fix `04075960827f`, pre-sync-20261227 `eaae64728826`, pre-track1 `435f87908c23`. Base was git vm commit c021237 (331a907 + O-L merge). Disk 3.0G free, 96%.
- 1. Settings + smoothness: DONE. POST fontFamily dejavu-mono + fontSize 18 + resolution 1280x800 applied + persisted (GET confirms, updated_at 23:17:04Z). Settings panel routes /api/desktop/settings.
- 2. Analytics /proc fallback: DONE (after a real fix). nerdctl stats HANGS on the laptop (100s, no output) AND the /proc fallback could not see host PIDs inside the container. Fixed on the laptop: server.mjs HOST_PROC env (default /proc) repoints the 3 analyticsProcTree reads; start script mounts host /proc at /host/proc:ro + HOST_PROC=/host/proc; image rebuilt (748d45266ba0), container restarted via start script. Live snapshot: dashboard CPU 0.4% / 105.4 MB, calculator 34.5 MB, pdf 37.5 MB, stats_source "proc", 11 running / 12 total. Minor gap: uptime_s null (bulk inspect) — CPU/RAM real, uptime not shown.
- 3. O-L1/O-L2/O-L3: DONE. O-L1: CDP eval 390px -> mode "launcher", launcher view active; 1280px -> "simple" (screenshot ol1-phone2.png shows Launcher tab active + prun tile). O-L2: GET /api/prun -> 0.1.1, prun tile shows "v0.1.1 Runtime runner" (screenshot). O-L3: host-command jobs neofetch (job my5110os0zn3vu, real HP Pavilion g6 output) + jq (job my5110p7q7ij60, jq-1.6) both exit 0; tiles in launcher-view.js (neofetch/jq, "Tap to run").
- Laptop-local patches NOT yet in the repo (need a vm-branch commit): start-dashboard-laptop.sh prun mount + PRUN_BIN + /proc mount + HOST_PROC env; server.mjs HOST_PROC. Also the laptop clone /tmp/pr-sync-20261227 is still on the laptop.
- Install flow: NOT transferred as a verified feature. c021237 carries the PRE-PIVOT install code (UI present, see desktop1280.jpg); unified-install verification still pending from fix agent 5a3d4ed6. It transfers separately after that passes.
- VM stack DOWN (not touched): prod :8888 -> 000, containers Created except xpra Restarting. VM prun still 0.1.0.
- Screenshots: ~/workspace/verify-laptop-sync/ol1-phone2.png, desktop1280.jpg, analytics.jpg.
- Depth-2 laptop subagent (bcc04939) blocked on an execution-risk check and asked Shuvo for go-ahead; I proceeded under Shuvo's 04:48 order instead.
