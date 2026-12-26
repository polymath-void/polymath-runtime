# High-Performance Architecture — Real Integration Plan

Status: **DRAFT for Shuvo's review** (2026-12-25). Not approved, not built.
No mock, no simulation — every phase below names real files, real commands,
and a real verification. Nothing is marked done until the review gate (#25)
approves it on disk.

## 0. Goal (one line)

Minimal host (XFCE + Polymath Runtime only) + containerized apps, tools and
dependencies + native X11 display + web GUI as launcher/manager — high
performance on the old laptop (HP Pavilion g6, i5-2450M, 8 GB RAM), host
stays clean.

## 1. Principles (grounded in research, 2026-12-25)

- **Container CPU is native speed.** A container is a normal process on the
  host kernel; there is no emulation. The measurable costs are elsewhere.
- **The three real costs, and the fix for each:**
  1. **Disk writes through overlay** — first write to an image file copies
     the whole file (copy-on-write). Fix: data on named volumes / bind
     mounts (bypass overlay entirely); caches and temp on tmpfs.
  2. **Network through NAT + userland proxy** — bridge networking adds a
     hop. Fix: host networking (already prun's laptop default, decision
     #31) — no NAT, no userland proxy.
  3. **Display through VNC / browser** — every frame is encoded and sent
     over the network; slow and heavy. Fix: **native X11 socket sharing**
     — the container mounts the host's X11 socket and the app renders on
     the real desktop at native speed, light. (X11: 5/5 performance;
     VNC: 2/5, heavy.)
- **GPU:** pass `/dev/dri` into the container for hardware acceleration
  (Mesa, Intel HD 3000 on this laptop — needs a real probe, see §6).
- **Contention:** pin CPUs (`--cpuset-cpus`, keeps caches warm) and set a
  memory limit on every container, so one app cannot push the host into
  swap or the OOM killer.

## 2. Architecture (layers)

| Layer | What it is | Lives where |
|---|---|---|
| 0 — Host | Linux Mint + XFCE desktop + Polymath Runtime engine only. No other apps installed on the host. | Laptop `/` |
| 1 — prun | The runner, extended with performance features (X11 passthrough, `/dev/dri`, cpuset, volumes/tmpfs, memory limits) declared in `polymath.yaml`. | `~/polymath-runtime/prun/` (laptop), `~/workspace/projects/polymath-docker/prun/` (VM copy) |
| 2 — App images | Base + tool images built by prun (Debian bookworm base, already proven). Apps, tools, dependencies live here, not on the host. | `polymath/runtime:*` images |
| 3 — GUI launcher | Web app: engine monitor + config + app launcher. **It does NOT render the desktop** — it starts containers whose windows open natively on the XFCE desktop. Extends the existing dashboard (`:8888`). | `dashboard/` (extends `server.mjs`) |

## 3. Phases (real integration, in order — no phase starts until the previous one is review-approved)

### Phase 1 — Host slimming (XFCE + minimal services)
**Goal:** the host gets light; idle RAM drops; nothing but the runtime runs.
- Steps:
  1. Install XFCE (`sudo apt install xfce4 xfce4-goodies`) alongside Cinnamon; set XFCE as the default session. (Cinnamon stays installed as fallback — nothing is removed yet.)
  2. Disable unneeded startup services (list them first, disable only what Shuvo confirms).
  3. Measure before/after: idle RAM (`free -m`), boot time (`systemd-analyze`), desktop responsiveness (open a terminal, time it).
- Files: none in the project (host change, recorded here + in `docs/evidence.md`).
- Verification: `free -m` idle RAM + `systemd-analyze` before/after, both numbers recorded. XFCE session logs in and the Polymath Runtime engine still starts.
- Done when: MASTER verifies the numbers on the laptop and Shuvo confirms XFCE is his session.

### Phase 2 — prun performance features
**Goal:** prun can run a GUI app in a container that opens as a native window, with the disk/network/CPU/GPU tuning wired in.
- Steps:
  1. `config.rs`: new `sandbox` fields — `display: x11` (default off), `gpu: true/false`, `cpuset: "0-1"`, `volumes: [...]` (named volumes), `tmpfs: [...]`, `memory_mb` (already exists — enforce it).
  2. `engine.rs`: `run_argv`/`service_argv` emit the flags — `-v /tmp/.X11-unix:/tmp/.X11-unix`, `-e DISPLAY=$DISPLAY`, `-v $HOME/.Xauthority:/home/polymath/.Xauthority:ro` (X11 passthrough); `--device /dev/dri` (GPU, when `gpu: true`); `--cpuset-cpus` (when set); `-v <named-volume>:<path>` (data); `--tmpfs` (caches).
  3. `polymath.yaml` schema: document the new keys; a `desktop-app` example fixture (a GUI app, e.g. Firefox) that uses them.
  4. Tests: unit (flag generation for each new key) + integration (run a real GUI app container, assert the window path is wired — the display socket is mounted and DISPLAY is set; a headless probe cannot see the window, so the live check is Phase 3).
- Files: `prun/src/config.rs`, `prun/src/engine.rs`, `examples/desktop-app/polymath.yaml`, `prun/tests/` (new cases).
- Verification: `prun --dry-run` prints the full argv with the X11/GPU/cpuset/volume/tmpfs flags; `prun test` on the new fixture passes; the binary is rebuilt and re-activated at `~/bin/prun` on the laptop.
- Done when: MASTER verifies the flags on disk + the test run, review gate #25 approves.

### Phase 3 — App images + native launch (real proof)
**Goal:** a real GUI app runs in a container and its window opens natively on the XFCE desktop.
- Steps:
  1. Build the app image (Firefox, from the Debian base — `apt install firefox-esr` in a Dockerfile, or the distro package).
  2. `prun run` the desktop-app fixture; confirm the Firefox window opens on the XFCE desktop (screenshot or Shuvo's own eyes — his confirmation is the proof, a curl 200 is not enough for a window).
  3. Measure: cold start time (container start → window visible), idle RAM with the app running, and confirm the host stays clean (no app installed on the host).
  4. Repeat for one CLI tool (e.g. a dev tool) to prove the pattern is general, not Firefox-only.
- Files: `images/desktop-app/Dockerfile`, `examples/desktop-app/polymath.yaml`.
- Verification: the window is seen on the real desktop (Shuvo confirms, or a screenshot on disk); startup time + RAM numbers recorded; `nerdctl ps` shows the container up.
- Done when: MASTER verifies on disk + Shuvo confirms he saw the native window.

### Phase 4 — GUI launcher (web app)
**Goal:** the web GUI (scope still being shaped by Shuvo) manages the engine and launches apps; it does not render the desktop.
- Steps:
  1. Finalize the GUI scope with Shuvo (non-dev simple view + dev advanced view + Docker/container management + advanced system preferences — his shaping, in progress 2026-12-25).
  2. Extend the existing dashboard (`dashboard/server.mjs`, `:8888`): engine status, containers, images, resources, logs (monitor); start/stop/restart, restart policy, network, memory/CPU, volumes, display/GPU toggles (config); app launcher (start a desktop-app fixture → its window opens natively).
  3. Fix the known dashboard blemishes in the same pass (`/api/status` false `containerd_running:false`, `df` failing on the VM path, Hub folder path wrong).
  4. Verify from the phone (the user's path), not just localhost — the GUI must work from his phone over the tailnet.
- Files: `dashboard/server.mjs` (+ new routes), `dashboard/` static assets.
- Verification: GUI opens from the phone, shows real engine/container state, launches a desktop app whose window opens natively on the laptop; the blemish fixes verified by the API responses.
- Done when: MASTER verifies on disk + Shuvo confirms from his phone.

### Phase 5 — Integration + real-life test
**Goal:** the whole environment (host + runtime + apps + GUI) runs as one system, and Shuvo uses it for real work.
- Steps:
  1. Full stack up: XFCE host, engine, dashboard, one desktop app, one CLI tool — all through prun + the GUI.
  2. Real-life test: Shuvo uses it for a normal work session (his call on what "normal" is).
  3. Measure and record: boot time, idle RAM, app cold-start, responsiveness during use, and any failure.
  4. Fix what the real-life test finds (error recovery, #29 — analyse and fix, never park).
- Files: `docs/evidence.md` (the measured numbers), `PLAN.md` (mark the phases complete only after review approval).
- Verification: the measured numbers + Shuvo's verdict on the real-life test.
- Done when: review gate #25 approves the integration and PLAN.md marks it complete.

## 4. Proposed decisions (for Shuvo's review — a decision is made only by his word)

- **#33 — Display is native X11 socket sharing, not VNC / browser desktop (primary).** The desktop stays on the host (XFCE); container apps draw natively. A browser desktop (webtop-style) is a remote-access fallback only, not the primary path.
- **#34 — Host desktop is XFCE (light), not Cinnamon.** Cinnamon stays installed as fallback until Shuvo says to remove it.
- **#35 — prun gains the performance features** (X11 passthrough, `/dev/dri`, cpuset, named volumes, tmpfs, enforced memory limits) via `polymath.yaml`, same as the existing `sandbox.network` / `sandbox.restart` pattern (#31/#32).
- **#36 — The GUI launcher is a manager/launcher, not a desktop renderer.** It starts containers; their windows open natively. It never streams the desktop itself.
- **#37 — Data on named volumes, caches on tmpfs (prun defaults).** A project opts out explicitly; the default keeps write-heavy paths off the overlay layer.
- **#38 — Build order: host slimming → prun features → apps → GUI → integration test.** No phase starts until the previous one is review-approved (#25). The GUI phase waits for the final scope (Shuvo is still shaping it).

## 5. What it does NOT do (boundaries)

- **No VM.** The whole point is to avoid a second OS.
- **No VNC desktop as the primary path.** (See #33.)
- **No speed promise.** It will not be faster than native apps on a light desktop; it will be near-native, clean, rebuildable and portable. If raw speed is the goal, native apps on XFCE alone are faster than any container desktop.
- **No change to the existing pilots.** Hub, dashboard and fb-cli keep working as they are; this plan adds layers, it does not rebuild them.
- **No registry, no bridge networking, no phased install/run split** — those stay deferred/future (decisions #15, #31).

## 6. Risks / open questions (do not guess — probe or ask)

- **X11 vs Wayland on Mint.** Mint defaults to X11, so X11 socket sharing is the working path. Wayland is a future question, not assumed.
- **Intel HD 3000 (i5-2450M) GPU.** `/dev/dri` passthrough + Mesa needs a real probe on the laptop (does the render node exist, does a container see it). Probe in Phase 2 before promising GPU acceleration.
- **XFCE install changes his desktop.** Needs his explicit go — it is his daily machine.
- **The GUI scope is still being shaped.** Phase 4 waits for the final scope; do not build the GUI until he finishes shaping it.
- **Old hardware ceiling.** 8 GB RAM and a 2nd-gen i5 set a hard ceiling; the plan works within it (memory limits, small images, one desktop app at a time for the pilot), it does not pretend the ceiling is gone.

## 7. Verification standard

Per `code_change_completion_proof`: a test count is a claim about the
harness, not proof about the product. Each phase is proven by the real
thing — the real app, the real window on the real desktop, the real
numbers on the laptop, the real GUI from the phone. A localhost 200 is
proof a service is up, not proof the user's link works. What remains
unproven is stated plainly in the phase report.
