# Package Install Plan — install Linux packages the normal way, inside containers

Status: APPROVED for build by Shuvo (2026-12-25 ~15:20). Decisions #39–#46
are MADE (see §7): #45 = build on the VM first (per #38), #46 = one
container per app. The install paths are extended by his amendment:
package-source linking + manual install from a repo or a directory
(see §4c–§4d). Q3 (Install screen in the Simple view) is OK. This plan
builds on the high-performance architecture plan
(`docs/high-performance-architecture-plan.md`): its Phase 2 (prun X11
passthrough, `display: x11`) and Phase 3 (app images + native launch)
are the foundation. This plan is Phase 3 with the app coming from apt /
a .deb file instead of from source we wrote.

## Build status (review gate #25)

- **Phase 0 + Phase 1 COMPLETE and MASTER-APPROVED (2026-12-25 ~17:28).**
  Report: `docs/package-install-report.md` (19,186 bytes). Verified on
  disk by an independent agent + by the operator.
  - Phase 0: old base was dead (no dpkg status / no apt sources).
    Fixed with stock `debian:bookworm-slim` via `ctr images pull`,
    retagged `polymath/runtime:base-bookworm`, new id `8fc23199a669`.
    `apt-get update` exits 0, fetched 9,427 kB in 5 s.
  - Phase 1: `prun build --app` added (not `nerdctl build` directly).
    App `apps/neofetch/` (polymath.yaml + Dockerfile). Image
    `polymath/apps/neofetch:1` (id `818cff9addfd` after a --no-cache
    rebuild; the first build id `24eba95a7bac` is gone). neofetch 7.1.0-4
    runs, exit 0, real output. Tests 45/45.
  - Real fix found en route (#29): BuildKit exec containers do not
    inherit host `/etc/hosts`, so apt resolved the proxy hostname via
    DNS to a dead 198.18.x.x address. Fix: `egress_proxy_add_host()`
    adds `--add-host` (derives the IP from `/etc/hosts` at build time).
  - ACTIVATED: new prun binary (2,075,296 bytes) copied to `~/bin/prun`
    on the VM (was 2,059,120 bytes). `--app build --dry-run` confirms
    the `--add-host` flag and masked proxy values (`***`).
  - **Laptop too (2026-12-26 ~00:02):** neofetch + jq are now ALSO
    installed on the laptop via the laptop container install (all 4
    phases complete). Laptop images: `polymath/apps/neofetch:1`
    fc785c9f006f, `polymath/apps/jq:1` fe54a9ba353e — both verified
    running via the laptop's new prun (neofetch real output exit 0,
    jq 1.6 pipe test → 1). The laptop build also fixed 3 prun bugs
    (nerdctl.sh wrapper / cgroup-parent / `--user root`) and the
    Dockerfile pattern (`USER root` → install → `USER polymath`;
    neofetch apt → .deb pattern) — those fixes are NOT yet backported
    to the VM. Full report: `docs/laptop-install-report.md`. User
    manual: `docs/docker-container-manual.md`.
- **Follow-ups (not blocking):** `prun run --dry-run` prints proxy
  values UNMASKED (confirmed real, pre-existing — the old binary had
  it too; fix it, do not leave it). The runtime-build path
  (`build --runtime-only`) lacks the `--add-host` fix. Install paths
  §4c (linked source) and §4d (manual from repo/dir) are not built yet.
  Phases 2–5 are NOT started.
- **Needs Shuvo:** Phase 2 live screen check on his laptop (a GUI-app
  window must be confirmed on his screen — the VM has no screen).

## 1. Goal

The user installs a Linux package the normal way — a package name
(`apt install firefox`) or a `.deb` file — and it lands **inside a
container, not on the host**. The host stays clean. The app launches from
the GUI and works: a GUI app opens its window on the host screen, a CLI
tool runs in a terminal. No terminal commands, no yaml, no Dockerfile
written by the user.

## 2. What the user experiences

1. Open the GUI (dashboard) on the phone or laptop → **Install app**.
2. Two ways in:
   - **By name**: type a package name (e.g. `firefox`, `vlc`, `gimp`,
     `htop`). The system installs it from the distro repos (apt).
   - **By .deb file**: pick / upload a `.deb` file. The system installs
     it (`dpkg -i` + dependency fix).
3. The GUI shows progress (downloading → installing → ready).
4. When ready, the app appears in **My apps** with a **Launch** button.
   - GUI app: tap Launch → its window opens on the host screen.
   - CLI tool: tap Launch → a terminal opens with the tool ready.
5. Manage from the GUI: Start / Stop / Remove. Removing the app offers
   to keep or delete its data.

That is the whole UX. Everything below exists to make those five steps true.

## 3. How it works (the mechanism)

- **An app is a prun project.** Each installed app becomes a project with
  an auto-generated `polymath.yaml` + a `Dockerfile`, under
  `apps/<name>/` (a new folder, separate from `examples/` and from the
  user's own source projects). This makes every installed app a
  first-class Polymath project: same lifecycle (run/stop/restart),
  same restart policy, same config surface, managed by prun + the
  dashboard. No second system.
- **Install happens at image-build time, not at run time.** The Dockerfile
  is `FROM polymath/runtime:base-bookworm` + `apt-get install <pkg>`
  (or `dpkg -i` + `apt-get install -f -y` for a .deb). The built image
  is versioned `polymath/apps/<name>:<n>` (n starts at 1, bumps on
  reinstall / update). Build-time install is reproducible and fast to
  start; run-time install would re-download on every start and is not
  reproducible. A failed install fails the build — nothing half-installed
  ever runs.
- **GUI apps use native X11** (decision #33). The container mounts the
  host X11 socket (`/tmp/.X11-unix`) and sets `DISPLAY` (+ `XAUTHORITY`).
  The app draws on the real desktop at native speed. No VNC, no browser
  desktop as the primary path. This is high-perf Phase 2's `display: x11`
  prun feature — this plan consumes it, it does not re-invent it.
- **Each app gets a named volume for its data** (decision #37). App
  config / data lives in a volume (e.g. `apps/<name>-data`), so
  reinstalling or updating the app does not wipe it, and removing the
  app can offer to keep the data. Caches go on tmpfs.
- **The dashboard owns the Install UI; prun owns the build/run
  primitives.** Install is a dashboard job (same job system as the
  lifecycle jobs already in `server.mjs`): pull/build → create project →
  run → report. prun gains the small primitives this needs (an app-image
  build path and the X11 passthrough); it does not gain a UI.
- **Pull uses `ctr`, not `nerdctl pull`.** `nerdctl pull` is broken on
  this VM (containerd 2.x "no unpack platforms defined"); `ctr images
  pull` works (proven 2026-12-25 with nginx, 61.2 MB in 23.9 s). Any
  base-image fetch in this plan goes through `ctr`.

## 4. The two install paths (detail)

### 4a. By name (apt)

- Input: a package name (and, optionally, a distro/version pin).
- The generated Dockerfile:
  `FROM polymath/runtime:base-bookworm` → `apt-get update` →
  `apt-get install -y <pkg>` → cleanup (`apt-get clean`, remove lists).
- The build needs network + the egress proxy env inside the build
  (the proxy gap: `http_proxy`/`https_proxy` must reach the build, the
  same class of problem as the cargo proxy stall — it needs a proper fix,
  not a workaround, and it must work on the laptop too).
- Verification: after build, the image contains the package
  (`dpkg -l <pkg>` in a probe container); the app binary exists
  (`command -v <binary>`).

### 4b. By .deb file

- Input: a `.deb` file (uploaded from the phone/laptop, or picked from
  a folder on the host).
- The file is copied into the app's project dir (build context), and the
  Dockerfile does `dpkg -i <file>.deb` then `apt-get install -f -y`
  (resolves the .deb's dependencies from the repos).
- If the .deb's dependencies cannot be resolved, the build fails with
  the apt error shown to the user — no silent partial install.
- Verification: same as 4a (`dpkg -l`, binary exists), plus the .deb's
  own package name is recorded in the app's metadata.

### 4c. By linked source (package-source linking) — ADDED by Shuvo 2026-12-25

- The user links a package source — an apt repository (URL + key) or a
  package index. The source is added to the app image's apt sources
  (a `.list` file in `/etc/apt/sources.list.d/` + its key), then
  `apt-get update` + `apt-get install <pkg>` from that source.
- This is how packages NOT in the default Debian repos get installed
  (a vendor's repo, a PPA-style source, a project's own repo).
- The linked source is recorded in the app's metadata, so reinstall /
  update re-adds it. A bad source (unreachable URL, bad key) fails the
  build with the apt error shown — no silent partial install.
- Verification: `apt-get update` exits 0 with the source added;
  `dpkg -l <pkg>` shows the package.

### 4d. Manual install from a repo or a directory — ADDED by Shuvo 2026-12-25

- From a repo: the user gives a repository (URL) and a package name;
  the system adds the repo (like §4c) and installs the named package.
  This is §4c driven by hand, not from the catalog.
- From a directory: the user picks a local directory (on the laptop /
  VM) that holds package files (`.deb` files). The system copies the
  directory into the build context and installs the .debs from it
  (`dpkg -i *.deb` + `apt-get install -f -y` for dependencies).
- Verification: same as 4a/4b (`dpkg -l`, binary exists).

## 5. Prerequisites (Phase 0 — must be true before any install works)

- **A base image with a working apt.** The laptop base is proper
  (dpkg status + apt sources, built 2026-12-25). The VM base is the
  hand-stripped minbase and LACKS `/var/lib/dpkg/status` and apt
  sources (the known base debt). So: either fix the VM base first
  (stock debian:bookworm-slim — the proper-base follow-up), or build
  app images on the laptop base and transfer them. Decision needed:
  where app images are built (VM first, then laptop, per build order
  #38 — but the VM base must be fixed first if the VM builds them).
- **Proxy env reaches the build** (for apt inside the build container
  on the VM). Same rule as the cargo proxy: a proper fix, and it must
  work on the laptop too.
- **X11 passthrough exists in prun** (high-perf Phase 2). GUI apps
  cannot launch without it. CLI tools do not need it (Phase 1 proves
  the install mechanism without X11).

## 6. Phases (in order; no phase starts until the previous one is review-approved, #25)

### Phase 0 — Prerequisites (~1 h if the laptop base is used; longer if the VM base is fixed first)
1. Confirm the base image used for apps has working apt: run
   `apt-get update` in a probe container from the base image; assert
   it exits 0 and lists packages. (On the laptop base this is already
   true; on the VM base it will fail until the proper-base fix lands.)
2. Confirm the proxy env reaches a build container (apt can fetch).
3. Decide where app images are built (VM or laptop) — see decision #45.
- Verification: the probe container's `apt-get update` exits 0.
- Done: base + proxy proven; build location decided.

### Phase 1 — CLI proof: install a real CLI tool, run it (~2–3 h)
1. `prun`: add an app-image build path — given a generated Dockerfile
   (+ a .deb in the build context, when relevant), build
   `polymath/apps/<name>:<n>`. Reuse the existing `prun build` flow
   where it fits; add only what an app image needs (a Dockerfile
   input, a .deb in context).
2. Generate the app project: `apps/<name>/polymath.yaml` (runtime
   `base-bookworm`, `image: polymath/apps/<name>:1`, `run.command` =
   the tool's binary, `sandbox` defaults incl. `restart: no`) +
   `apps/<name>/Dockerfile` (FROM base + apt install).
3. Prove it with a real CLI package (e.g. `htop` or `neofetch`):
   build the image, run the tool in a container, assert its output.
- Verification: the tool's binary runs in the container and prints
  its real output (not a stub). `prun --dry-run` shows the build/run
  argv.
- Done: one real CLI package installed + run from an app image.

### Phase 2 — GUI app via X11 (~2–3 h; this IS high-perf Phase 2's `display: x11`)
1. `prun` `config.rs`: `sandbox.display: x11` (default off).
   `engine.rs`: when set, emit `-v /tmp/.X11-unix:/tmp/.X11-unix`,
   `-e DISPLAY=$DISPLAY`, `-v $HOME/.Xauthority:/home/polymath/.Xauthority:ro`.
   (These are the exact flags already specified in the high-perf plan.)
2. Prove with a tiny GUI app first (e.g. `xclock` or `xeyes` — small,
   fast, unmistakable if the window appears), then a real one
   (e.g. Firefox). The live check is on the laptop: Shuvo confirms
   the window appears on his screen. On the VM we can only verify the
   socket is mounted and DISPLAY is set (no screen to see).
3. Unit + integration tests for the flag generation (same as high-perf
   Phase 2).
- Verification: `prun --dry-run` prints the X11 flags; on the laptop
  the app window appears on the host screen.
- Done: a real GUI app installed + launched + visible on screen.

### Phase 3 — .deb file install (~1–2 h)
1. Accept a `.deb` file (path on the host, or an upload the dashboard
   saves into the app's project dir).
2. Dockerfile: copy the .deb into the build context, `dpkg -i` it,
   `apt-get install -f -y` for dependencies.
3. Prove with a real .deb (a small one first; a real app's .deb if
   one is at hand). Record the .deb's package name in the app metadata.
- Verification: `dpkg -l` shows the package in the image; its binary
  runs.
- Done: a real .deb installed + run from an app image.

### Phase 4 — GUI Install flow in the dashboard (~3–5 h)
1. Dashboard API: `POST /api/apps/install` (by name or by .deb) as a
   job (same job system as lifecycle); `GET /api/apps` (catalog +
   installed list); `POST /api/apps/<name>/launch` (GUI → X11 launch,
   CLI → terminal); `POST /api/apps/<name>/remove` (keep/delete data
   choice).
2. Dashboard UI (Simple view first — this is a non-dev feature):
   an **Install app** screen (name field + .deb picker), progress
   while the job runs, and **My apps** with a Launch button per app.
   Advanced view gets the app's project (yaml/Dockerfile) for inspection.
3. A starter catalog (a short curated list the user can tap without
   typing a name): nginx, PostgreSQL, Redis, Portainer, Nextcloud,
   WordPress, Firefox, VLC, GIMP, htop. Each entry: name, what it does,
   image/package, port (if any), GUI or CLI. The catalog is a file
   (`dashboard/apps-catalog.json`) the user can edit to add apps.
4. Verify from the phone: install an app by tapping it, watch it
   appear in My apps, launch it.
- Verification: a full install-by-tap from the phone, end to end, with
  the app running and (for a GUI app) its window on screen.
- Done: a non-dev user can install + launch an app without a terminal.

### Phase 5 — Polish + real-life test (~2–4 h)
1. Data volumes: each app's data in a named volume; remove offers
   keep/delete data; reinstall keeps data.
2. Update an app: rebuild the image (bump `:n`), keep the volume,
   restart. Show the version in My apps.
3. His daily use: install 2–3 apps he actually wants, use them for a
   day, measure (install time, start time, RAM).
- Verification: an update keeps the app's data; his apps work in
  daily use.
- Done: the feature is his daily installer, not a demo.

## 7. Proposed decisions (NOT made — a decision is made only by his word)

- **#39 — An app is a prun project** (auto-generated `polymath.yaml` +
  `Dockerfile` under `apps/<name>/`), one container per app. No
  second app system.
- **#40 — Install at image-build time** (`apt install` / `dpkg -i`
  baked into `polymath/apps/<name>:<n>`). Never install at run time.
- **#41 — GUI apps use native X11** (decision #33 applies). No VNC.
- **#42 — Each app gets a named volume for its data** (decision #37
  applies). Remove offers keep/delete data.
- **#43 — A .deb is installed via `dpkg -i` + `apt-get install -f -y`**
  in the image build; unresolvable deps fail the build with the apt
  error shown.
- **#44 — The dashboard owns the Install UI; prun owns the build/run
  primitives.** Install runs as a dashboard job.
- **#45 — Where app images are built** (VM first, then laptop, per
  #38 — but the VM base must be fixed first if the VM builds them; or
  build on the laptop base and transfer). UNDECIDED — needs his call.
- **#46 — One container per app** (default), not one shared "toolbox"
  container holding many packages. (A shared toolbox is cheaper for
  small CLI tools; per-app is cleaner and matches "one app = one
  container". If he prefers a toolbox for CLI tools, that is a
  variant of #39, not a new system.)

## 8. Boundaries (what this plan does NOT do)

- No VNC desktop as the primary path (#33). No VM. No new package
  manager and no new image registry (images are built locally; a
  registry is future scope, same as #15).
- No change to existing pilots (Hub, fb-cli, gantry) or to the
  dashboard's existing lifecycle routes. Install is additive.
- No promise that every .deb or every apt package will install:
  some packages need hardware, a kernel module, or a licence that a
  container cannot provide. Those fail the build with the real error
  shown — they are not papered over.
- No auto-update of installed apps in v1 (update is a manual
  rebuild, Phase 5). No app store account, no payments, no ratings.

## 9. Risks

- **X11 vs Wayland on Mint.** Mint defaults to X11, so socket
  sharing is the working path (same risk as the high-perf plan).
  If his session is Wayland, X11 apps need XWayland — probe in
  Phase 2.
- **The VM base has no apt.** Phase 0 must resolve this before
  anything else works (fix the VM base, or build on the laptop).
- **The proxy for apt in builds.** The build container needs the
  egress proxy on the VM (and the home network on the laptop). If
  apt cannot fetch, every install fails — this is a Phase 0 gate,
  not a Phase 4 surprise.
- **Large GUI apps are heavy.** Firefox in a container is a real
  browser with real RAM use; on the old laptop (8 GB) it is fine
  for one app, tight for many. The plan does not promise to make
  the laptop faster.
- **GUI scope is still being shaped.** The Install UI lives in the
  dashboard's Simple view; if he reshapes the Simple view, the
  Install screen moves with it. Phase 4 waits for his scope call
  the same way high-perf Phase 4 does.

## 10. Estimate

- Phase 0: ~1 h (laptop base) — longer if the VM base is fixed first.
- Phase 1: ~2–3 h. Phase 2: ~2–3 h (X11 is the hard part).
  Phase 3: ~1–2 h. Phase 4: ~3–5 h (GUI). Phase 5: ~2–4 h.
- **Total: ~2–4 days calendar, ~9–16 hours of work** (same shape as
  the high-performance plan). Slower if: the VM base needs fixing
  first, X11 needs a Wayland answer, or the GUI scope moves. Faster
  because: prun + the dashboard + the lifecycle jobs already exist,
  and high-perf Phase 2 (`display: x11`) is the same work — doing
  this plan and that phase together shares the X11 build.

## 11. What is needed from Shuvo (before building)

1. Approve (or change) this plan and decisions #39–#46 — in
   particular #45 (where app images are built) and #46 (one
   container per app vs a shared toolbox for CLI tools).
2. Say which apps he wants first (so Phase 1/2 prove with the ones
   he actually uses, not a random pick).
3. Confirm the GUI scope call for the Install screen (it lives in
   the Simple view, which he is still shaping).
