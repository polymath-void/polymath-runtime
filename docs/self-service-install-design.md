# Self-Service App Install Design — install any app from the dashboard, no Muse, no terminal

Status: **DESIGN ONLY — nothing built, nothing changed, laptop untouched.**
Date: 2026-12-26. Author: design agent (VM repo read only).
Home: `~/workspace/projects/polymath-docker/` (this doc lives in `docs/`).
Review gate #25 applies: no activation, no PLAN.md change, until Shuvo approves this doc.

## 0. Why this doc exists — Shuvo's words, and the gap

Shuvo, voice call 2026-12-26 ~18:26:

> "You can't always tell Muse, and a user also won't tell you 'install this app'.
> Suppose I'm the user, I want to install an app — how do I install it?
> Suppose I see an open-source GitHub repo and want to install something,
> or Google Chrome browser, or any software — how do I install it?"

The gap: the package-install plan (`docs/package-install-plan.md`) Phase 4 —
the GUI Install flow — was **never built**. Phase 0 + Phase 1 are done
(proper base `polymath/runtime:base-bookworm`, `prun build --app`, neofetch
and jq installed as container apps). Phases 2–5 are not started. This doc
designs Phase 4 as Shuvo re-asked it: **four input methods, all
self-service, from the dashboard Simple view**.

**This is NOT the `.deb` package.** The Linux package
(`polymath-runtime_0.1.1-1`, `docs/linux-package-design.md`) installs the
*runtime itself* on a machine (dpkg, root, one time). This doc installs
*apps inside the runtime* from the GUI (no dpkg on the host, no root, any
time). The two share the word ".deb" in one method below and nothing else —
do not confuse them anywhere in this doc or in the build.

## 0.1 The one-sentence answer

The user opens the dashboard, taps **Install app**, pastes a link / types a
name / uploads a file, watches a progress bar with live logs, and the app
appears as a tile with an **Open** button. Everything else in this doc
exists to make that sentence true.

## 0.2 Principles (decisions #39/#40/#44/#46 apply unchanged)

- **An installed app is a prun project** (#39): auto-generated
  `apps/<name>/polymath.yaml` + `Dockerfile`, one container per app (#46).
  No second app system. Installs are first-class Polymath projects: same
  lifecycle (run/stop/remove), same restart policy (`restart: "no"` by
  default, #32), same config surface.
- **Install happens at image-build time, never at run time** (#40):
  `polymath/apps/<name>:<n>`. A failed install fails the build — nothing
  half-installed ever runs, and a failed install never leaves a runnable
  app behind.
- **The dashboard owns the Install UI; prun owns the build/run
  primitives** (#44). Install runs as a dashboard job (same job queue as
  the lifecycle jobs in `server.mjs`).
- **No Muse, no terminal, no password.** The whole flow runs inside the
  dashboard. If a step cannot be done without one of those, the design
  says so plainly instead of hiding it (§7 proves none of the four
  methods needs one).
- **Fail loudly, in plain words.** Every failure names its cause on the
  screen ("Chrome's .deb needs libnss3, and apt could not fetch it:
  proxy 407 — try again, the proxy credential goes stale"). Never a
  silent 409, never a fake success, never a spinner that dies quietly.
- **Never guess.** If the system cannot detect what an app is, it says
  "I could not tell what this is" and stops — it does not install the
  wrong thing confidently (§3a.3).

## 0.2a Unified install/run contract (Shuvo's correction, 2026-12-27)

Fixing each app's error separately does not scale — there are millions of
apps. So the install flow has ONE contract, the same for every app, and
per-app patches are out. Three mechanisms, each exactly one:

- **INSTALL — one standard procedure: plain apt.** Every packaged app
  installs the same way: `apt install` the local .debs (a .deb file and
  its downloaded Depends closure, or an apt package's closure). apt
  resolves dependencies itself, in dependency order. Never bare
  `dpkg -i` for resolution — it does not resolve deps, so ordering
  breaks (Chrome: `systemd` pre-depends on `libssl3` unpacked-but-
  unconfigured) and the `|| true` + `apt-get install -f` safety net only
  hid the failure. One procedure fixes Chrome AND every future .deb.
  (Plumbing that stays: the fetch probe downloads the closure on the
  host, and `probeStream` passes `nerdctlEnv` so nerdctl talks to the
  right containerd — that is the procedure working the same everywhere,
  not a per-app patch.)

- **RUN — the package's own declared entry point, never invented.**
  For a .deb/apt app: the package's .desktop file Exec line (field
  codes stripped), else the binary name. For a GitHub Dockerfile app:
  the Dockerfile's ENTRYPOINT/CMD, else the base image's default
  command (read from the image config). For a Node repo: `npm start` /
  the `bin` entry; for Rust: the built binary. Never generate
  `run.command: "true"`. If no entry point can be found, fail fast
  with a clear message ("I could not tell how this app runs") instead
  of installing a dead app. (A server daemon's foreground mode, e.g.
  nginx's `nginx -g 'daemon off;'`, is the daemon's own declared way
  to run in the foreground — it is not an invented command.)

- **GUI — one standard desktop session for ALL GUI apps.** DISPLAY=:100,
  the Xpra X11 socket, and a D-Bus session bus — the same setup for
  VLC, Chrome, Firefox, any Qt/GTK app. The session bus is started by
  the one shared `start.sh` template (dbus is in the standard GUI
  runtime set alongside libxcursor1, downloaded for every GUI install).
  No per-app GUI flag, no per-app run-command tweak, no per-app
  library. A GUI install is verified by proving a real window exists
  on the Xpra screen, never by container-Up alone.

Why per-app fixes are out: each one fixes one app and leaves the next
million broken the same way. The contract above is the only thing that
scales — a new app works because it follows the same procedure, the
same entry-point rule, and the same session, not because someone
patched its error.

## 0.2b .deb-to-container (generic runtime install) (Shuvo's correction, 2026-12-27 ~06:23)

For thousands of .deb apps we must NOT build a separate image per app
via Dockerfile. One generic mechanism for every .deb:

- **ONE generic app-runner image** (`polymath/runtime:app-runner-1`,
  `app-runner/`): base-bookworm + apt + the standard GUI runtime set
  (dbus, libxcursor1) + a small launcher script
  (`/usr/local/bin/polymath-app-run`). No per-app Dockerfile, no
  buildkit, no per-app build step.
- **Install flow for a .deb:** download the official .deb → store it on
  the host per-app dir → create a container from the GENERIC image with
  the .deb dir mounted in → at container start the launcher runs
  `apt-get install -y /path/to/package.deb` — apt resolves dependencies
  from the Debian repos exactly like normal Linux. Then the launcher
  detects the entry point from the installed .desktop file (Exec line,
  same detection as before, just at runtime) and runs it.
- **After the first successful install + run, COMMIT the container** to
  a per-app image (`nerdctl commit`) so subsequent launches are instant
  (no reinstall). The image is created automatically at runtime, NOT by
  a Dockerfile build. This is the one-time cost; launches after are
  instant.
- **For apt apps (vlc):** same path — `apt-get install -y vlc` at
  runtime in the generic container, then commit.
- **For GitHub repo apps (docker-nginx-hello-world): KEEP the Dockerfile
  build** — the repo HAS its own Dockerfile (the provider's image
  definition). Only .deb/apt apps use the runtime-install path.
- **Proxy:** the runtime install needs apt to reach the repos. The
  container gets NO proxy `-e` flags — apt reaches the repos via the
  cell's direct / transparent egress (proven APT-OK with no proxy env,
  2026-12-27). Passing the dashboard's stale startup credential caused
  the 407. The launcher prints a masked proxy-check line to the job log
  so the actual proxy env is visible. When apt fails, the real apt
  output is reported, never a generic fallback.
- **Launch:** the committed image already contains the app + the
  launcher. A launch runs `polymath-app-run run <entry-point>` — the
  launcher starts the standard GUI session (D-Bus bus) and execs the
  entry point as user polymath (never root — Chrome refuses root).
- This replaces the per-app Dockerfile build for .deb/apt apps. The
  unified install/run contract (§0.2a) still holds: one standard apt
  procedure, the package's own declared entry point, one standard GUI
  session.

## 0.3 What was verified on disk before writing this (not assumed)

- `dashboard/server.mjs` is 2,012 lines. Job queue: single serial worker
  (`runWorker`), job object `{id, type, label, params, status,
  created_at, started_at, finished_at, exit_code, result}`, SSE log at
  `GET /api/jobs/:id/stream`, job log files under `dashboard/state/jobs/`.
  Job types include `project-run`, `project-build`, `container-exec`,
  `image-remove`, and `desktop-app-run` (nerdctl-direct launch of a GUI
  app: `-v polymath-xpra-sockets:/tmp/.X11-unix -e DISPLAY=:100
  --network host --memory <n>m [--shm-size <n>m] <image> <program>`).
- `prun` (0.1.0) has commands run / build / test / clean / prune /
  status / config. It has **no `install` command and no display support**
  — the desktop launch bypasses prun with a nerdctl-direct job, and its
  own comment says so. `prun build --app` exists and is the app-image
  build path. `prun run` has **no `--shm-size`** (Firefox's yaml notes
  this). See §6 for the prun gap.
- `readJsonBody` limit is 256 KB (`server.mjs:90`). There is **no
  multipart / file-upload path anywhere** in the server. A .deb upload
  needs a new one (§5.4).
- `apps/` pattern (verified in `apps/jq/`, `apps/neofetch/`,
  `apps/terminal/`, `apps/firefox/`): `polymath.yaml` (`version: 1`,
  `runtime.language: node` — schema-required, the image pin IS the
  resolution — `runtime.image: polymath/apps/<name>:1`, `run.command`,
  `sandbox` defaults incl. `restart: "no"` quoted) + `Dockerfile`
  (`FROM polymath/runtime:base-bookworm` + install) + `start.sh` for GUI
  apps (plain `exec <program>`, DISPLAY comes from the launcher).
- The `.deb` closure pattern (jq, terminal): apt inside a BuildKit build
  **cannot be trusted on the VM** — the egress proxy credential is
  injected fresh into every new process, so the credential prun passes as
  a build-arg is already stale when apt runs → **407 Proxy
  Authentication Required**. Host curl works (it owns the fresh
  credential). So jq/terminal download .debs **on the host** (`debs/`)
  and the Dockerfile does `COPY debs/ + dpkg -i`. No network inside the
  build, no credential in the image. BUT neofetch's apt-in-build DID work
  once (Phase 1 report: apt fetched 9,427 kB, exit 0, build 261 s) — so
  apt-in-build is **flaky on the VM, not always broken**. The design
  below treats it as unreliable and defaults to the closure path on the
  VM (§3b).
- Firefox is already rewired to the shared Xpra session
  (`apps/firefox/polymath.yaml` comment, 2026-12-26): no xpra inside the
  image, plain `exec firefox-esr`, `DISPLAY=:100` + socket from the
  launcher, `memory_mb: 2048`, `shm_mb: 512`, `readonly_rootfs: false`
  (profile + cache need a writable HOME).
- `dashboard/desktop-catalog.json` is the ONE place for desktop apps
  (7 entries: terminal, firefox, files, editor, calculator,
  image-viewer, pdf). `GET /api/desktop/apps` joins it with live
  container state; `POST /api/desktop/apps/<id>/launch` starts it.
  The launcher 409 gate is already removed for catalog apps.
- `dashboard/public/simple.js` (216 lines) renders My-apps cards with
  Start/Stop/Restart + Logs + Open-app link (`location.hostname` + port,
  never 127.0.0.1), Resources, Problems (high issues only), Running jobs,
  10 s poll while visible. `launcher-view.js` renders the tile grid.
- `nerdctl pull` is BROKEN on the VM (containerd 2.x); `ctr images pull`
  works. `nerdctl load` is broken; `ctr images import --local` works.
  The dashboard container mounts the project folders (so `polymath.yaml`
  edits land on disk) — the build agent must verify the mount covers
  `apps/` before the generator writes there (the F1 lesson: mounts that
  don't line up are the failure mode).
- Decision #2 (self-built images, no prebuilt Docker Hub images) was
  written for **runtime images**. Method (d) below pulls Hub images for
  **user apps** — that is a deliberate exception to the spirit of #2
  and needs Shuvo's call (D-SS3).

---

# 1. The Install screen (Simple view)

## 1.1 Where it sits

- **Simple view, top of the page, directly under the Engine status
  card and above "My apps".** One section, always visible. Reason: the
  user Shuvo described is a non-dev user on his phone — installing an
  app is a top-level act, not a tab buried in Advanced. Advanced view
  gets nothing new except the installed app's project files for
  inspection (the yaml/Dockerfile, read-only in v1 — see §4.5).
- A second entry point: the **Launcher view** gains an "Install app"
  tile at the end of the grid (same screen, same component). The
  Desktop view gets no Install UI — installing from inside the desktop
  would need a second screen; the dashboard is the installer.
- Nav: no new top-level view. The Install screen is a section inside
  Simple, opened by tapping its header or the Launcher tile. Deep link
  `#install` (same hash pattern as `#desktop`).

## 1.2 Layout — what the user sees (Simple view simple)

```
┌─────────────────────────────────────────────┐
│  Install app                                │
│  Get a new app into a container.            │
│  No terminal, no Muse — pick how, tap Go.   │
│                                             │
│  ┌──────────────┐  ┌──────────────┐         │
│  │ 🔗 GitHub    │  │ 📦 App name  │         │
│  │ Paste a repo │  │ e.g. vlc     │         │
│  │ link         │  │ from Debian  │         │
│  └──────────────┘  └──────────────┘         │
│  ┌──────────────┐  ┌──────────────┐         │
│  │ 📁 .deb file │  │ 🐳 Docker Hub│         │
│  │ Upload, or   │  │ e.g. nginx   │         │
│  │ paste a link │  │ image name   │         │
│  └──────────────┘  └──────────────┘         │
│                                             │
│  Popular: [Firefox] [VLC] [GIMP] [nginx]    │
│  (one tap — fills in the right method)      │
└─────────────────────────────────────────────┘
```

- Four big cards (min 48 px touch targets, same as the rest of Simple).
  Tapping one opens that method's form **in place** (no page change):
  one input field, one line of plain-words help, one **Install** button.
  The other three cards stay visible above/below so the user can switch
  methods without going back.
- **"Popular" row:** one-tap installs from a short curated list in
  `dashboard/install-catalog.json` (same file-backed pattern as
  `desktop-catalog.json`): Firefox (.deb), VLC (apt), GIMP (apt), nginx
  (Hub), htop (apt), Chrome (.deb URL). Each entry names its method, so
  a tap fills the right form and the user only confirms. The catalog is
  a file the owner can edit — no app-store account, no ratings, no
  payments (package-install plan §8).
- **While an install runs:** the Install section shows one progress
  card: the app name, the current step in plain words ("Downloading
  Chrome…", "Building the image… (this takes a few minutes)",
  "Checking it starts…"), a live log (last lines, same SSE stream as
  Live logs), and a **Cancel** button (cancels queued installs only —
  same rule as `POST /api/jobs/:id/cancel`; a running build cannot be
  half-cancelled, the button says so while running). The job queue is
  serial (one worker), so a second install waits in line and the card
  says "Waiting — 1 install ahead of you".
- **After success:** the progress card turns green — "Chrome is ready"
  — and the app appears in **My apps** below with its Open button
  (§1.3). The Install section collapses back to the four cards.
- **After failure:** the card turns red with the exact cause in plain
  words + the last log lines + two buttons: **Try again** (re-runs the
  same install) and **See full log** (Live logs). The failed install
  leaves NO tile behind (§3.5, D-SS7 asks whether the partial image is
  kept or deleted — default in this design: deleted, see §3.5).

## 1.3 How the installed app appears (all four methods, same rule)

- **My apps (Simple view):** a new card, same shape as every project
  card: name + status badge (STOPPED until first launch) + one plain
  line ("Installed from GitHub — jqlang/jq, just now") + Start / Stop /
  Restart + Logs.
- **"Open app" button** — depends on what the app IS (§3.5):
  - GUI app (opens a window): **Open screen** — switches to the Desktop
    view and shows the window in the `/xpra/` iframe. The window opens
    on the shared Xpra screen `:100`, same as Firefox.
  - Web/server app (listens on a port): **Open app** — link
    `http://<location.hostname>:<port>/`, same builder as `simple.js`
    `openAppUrl` (never 127.0.0.1).
  - CLI tool (no window, no port): **no Open button.** Instead the card
    shows **Run in terminal** — opens the Terminal desktop app with the
    tool ready (see Q-SS3; v1 fallback if that link is not built: the
    card shows "CLI tool — run it from the Terminal app" and Logs shows
    its last run output). A CLI tool must never get a fake Open button.
- **Launcher view:** a tile (icon + name + running badge), same as the
  7 catalog apps. GUI apps launch to the Desktop view; server apps open
  their URL; CLI apps show the terminal hint.
- **Desktop view:** GUI apps join `desktop-catalog.json` (the install
  writes the entry — §4.4). CLI/server apps do NOT get a desktop tile:
  a desktop tile means "tap → a window opens", and a CLI tool has no
  window.
- **Advanced view:** the app's `apps/<name>/` project appears in the
  project list with its yaml/Dockerfile inspectable (read-only in v1).
  Install metadata lives in `apps/<name>/install.json` (§4.4).

---

# 2. What the dashboard does, in general (all four methods)

Every install is the same five-step pipeline, run as **one job** of a
new type `app-install` (§5.3). The method only changes steps 1–2.

```
1. RESOLVE  — turn the user's input into a concrete plan
              (name, kind: gui|cli|server, run command, port?,
              base image, install commands). Validate everything
              HERE, before anything is downloaded or built.
              A bad input fails here, fast, with a named error —
              never after a 4-minute build.
2. FETCH    — get the bits onto the host (clone / apt-download /
              .deb download / image pull). Host-side, fixed argv.
3. GENERATE — write apps/<name>/{polymath.yaml, Dockerfile,
              start.sh?, install.json}. Pure file writes, no shell.
4. BUILD    — prun build --app (job log streams the build).
5. VERIFY   — probe the built image (dpkg -l / binary exists /
              container starts / HTTP 200 for servers), then
              REGISTER (catalog entry + install record). Only now
              does the app appear anywhere in the GUI.
```

- **Naming:** app id = slug of the source name (`github repo name`,
  `apt package name`, `.deb package name`, Hub image name), validated
  by the existing `safeAppId` (`/^[a-z0-9][a-z0-9-]*$/`). Collision
  with an existing app → 409 with the exact name and a "Reinstall"
  path (§3.5), never a silent overwrite.
- **Versioning:** image tag `polymath/apps/<name>:<n>`, n starts at 1,
  bumps on reinstall/update (decision #40's rule). Reinstall keeps the
  data volume; remove offers keep/delete data (§3.5).
- **Timeouts (§7 table):** build timeout 1800 s (30 min). neofetch's
  build took ~261 s; Chrome is bigger. A build that exceeds it fails
  with "build timed out after 30 minutes — the image was not finished".
- **Disk precheck:** before FETCH, the job checks free disk
  (`GET /api/status` disk numbers). If free < 2 GB → fail fast:
  "Not enough disk — <X> free, this install needs about <Y>".
  Estimates: apt method ~600 MB (neofetch's image was 525 MB),
  .deb method = .deb size × 3, GitHub = repo size + build deps,
  Hub = image size from the manifest (known after pull starts — so
  Hub checks disk after the manifest fetch, before the layer download).

---

# 3. The four methods

## 3a. GitHub repo URL

### What the user types

One field: a repo URL. Accepted forms: `https://github.com/<owner>/<repo>`,
`https://github.com/<owner>/<repo>.git`, `github.com/<owner>/<repo>`.
Anything else (GitLab, a file link, a branch URL, a gist) → 400:
"That is not a GitHub repo link — paste the repo's main page link."
Public repos only in v1 — a private repo fails the clone with GitHub's
auth error, and the GUI says "This repo is private — private repos are
not supported yet" (Q-SS7).

### What the dashboard does

**Step 1 — Detect (synchronous, before any install starts).**
`POST /api/install/github/detect {repo_url}` clones **depth 1, single
branch, no history** (`git clone --depth 1 --single-branch <url>`) into
a throwaway dir under `dashboard/state/install-staging/`, then reads
only the file list + the small manifest files (never executes anything).
Detection is an explicit allowlist — in this order:

| # | Signal found in the repo | Detected as | Build base | Run |
|---|---|---|---|---|
| 1 | `Dockerfile` at root | "Has its own Dockerfile" | (the repo's own FROM) | `run.command` from the Dockerfile's CMD, else asked |
| 2 | `package.json` + lockfile (`package-lock.json` / `yarn.lock` / `pnpm-lock.yaml`) | Node app | `polymath/runtime:node-22` | `npm ci` at build; `run.command` = `package.json` `start` script, else `bin` entry |
| 3 | `Cargo.toml` + `Cargo.lock` | Rust app | `polymath/runtime:rust-1.82.0` | `cargo build --release` at build; `run.command` = the `[[bin]]` binary |
| 4 | A `.deb` file in GitHub Releases (user picks the release asset — the detect reply lists them) | .deb app | base-bookworm | hands off to method (c) (§3c) |
| 5 | `*.desktop` file at root or in `desktop/` | GUI app hint | (per 1–3) | window on Xpra `:100` |

**Kind (window / terminal / web page) is decided like this:**
- A `.desktop` file present → GUI (opens a window).
- `package.json` with an `electron` dependency → GUI.
- A `start` script / server that listens on a port (a `PORT` env or a
  port number found in the manifest/README — only if the repo declares
  one) → server.
- A `bin` entry / `[[bin]]` → CLI.
- **None of the above → the detect reply says so and the Install button
  is replaced by a choice the USER makes:** "Does this app open a
  window, run in a terminal, or open a web page?" — three buttons,
  defaulting to nothing. The system never guesses the kind.

**Step 2 — Confirm screen (the honesty step).** The detect reply is
shown as a plain-words card BEFORE anything is built:

```
jq — jqlang/jq
Type: command-line tool (found: bin entry "jq")
Build: Rust? No — C + autotools (found: configure.ac)
   ⚠ I can build this, but the build needs autotools — it will take
     a few minutes and needs network in the build.
Run: jq --version
[Install]  [Cancel]
```

Wait — that example is wrong on purpose: jq's repo is C/autotools, which
is NOT in the allowlist above. The real detect reply for jqlang/jq is:

```
jq — jqlang/jq
✕ I could not tell how to build this.
  Found: configure.ac, Makefile.am (C + autotools).
  I can build: Dockerfile, Node (package.json), Rust (Cargo.toml).
  Autotools / C / Go / Python builds are not supported yet.
[Try a different method]  [Cancel]
```

That is the correct behaviour: **an undetectable repo fails at detect
time, in seconds, with the exact signals found and the exact list of
supported ones.** It never starts a build it cannot finish, and it never
invents a Dockerfile. (If Shuvo wants autotools/Go/Python added, that is
Q-SS5 — each one is a new build base + a new Dockerfile template, not a
config tweak.)

**Step 3 — Install.** `POST /api/install/github {detection_id, kind,
run_command?, port?}` enqueues the `app-install` job:
clone (same depth-1 clone, into `apps/<name>/src/` — the source ships
INSIDE the build context so the image is self-contained) → generate
Dockerfile + yaml from the template (§4.2) → `prun build --app` →
verify → register.

### Generated Dockerfile (Node example)

```dockerfile
# Installed from GitHub: https://github.com/<owner>/<repo> (<commit sha>)
# Detection: Node (package.json + package-lock.json). DO NOT hand-edit —
# reinstall regenerates this file. See apps/<name>/install.json.
FROM polymath/runtime:node-22
COPY src/ /app/
WORKDIR /app
RUN npm ci --omit=dev
```

### Failure cases (exact GUI strings)

| Cause | GUI says |
|---|---|
| Not a GitHub URL | "That is not a GitHub repo link — paste the repo's main page link." |
| Repo does not exist / 404 | "GitHub says that repo does not exist (404). Check the link." |
| Private repo | "This repo is private — private repos are not supported yet." |
| Clone too big / too slow | "The repo is too big to install (> 500 MB) / clone timed out after 5 minutes." |
| No supported build signal | "I could not tell how to build this. Found: <signals>. I can build: Dockerfile, Node, Rust." (see above) |
| No lockfile (Node/Rust) | "This Node app has no lockfile — I install from the lockfile so the build is reproducible. Ask the repo owner for one, or install from its Dockerfile." |
| Build fails | The real build error, last lines shown: "The build failed: <last log lines>. Nothing was installed." |
| Binary missing after build | "The build finished but the program '<binary>' is not in the image — the repo's build output is somewhere else. See the full log." |

### Security note (method-specific)

A repo install **runs the repo's build code** (its Dockerfile RUN lines,
its `npm install` scripts, its `build.rs`). That is the feature — it is
also arbitrary code execution as the dashboard's user, inside a
container build. The boundary that makes it acceptable: the dashboard is
tailnet-only + owner-only (gui-design §0), so only Shuvo can start one;
the build runs in BuildKit (no host access, no secrets — proxy values
are build args, masked in dry-run, never written to the image); and the
detect step shows the build base + the commands before the user confirms.
What it does NOT do: no sandboxing of the build beyond BuildKit, no
malware scan of the repo, no signature check. A malicious repo could
exfiltrate nothing (no host network credentials in the build) but could
waste build time and disk — the size/timeout limits (§7) are the guard.
If Shuvo wants a "trusted repos only" list later, that is Q-SS8.

---

## 3b. App name from apt

### What the user types

One field: a package name, e.g. `vlc`, `gimp`, `htop`. Lowercase,
letters/digits/`+`/`.`/`-` only (Debian package-name rules) — anything
else → 400 "That is not a valid package name." An optional version pin
field ("leave empty for the latest in bookworm") — v1 accepts a pin only
if it is an exact `apt-cache policy` version string; anything else is
rejected with the policy output shown.

### What the dashboard does — and the proxy-407 problem

**The problem, stated once:** apt inside a BuildKit build on the VM is
unreliable. neofetch's apt-in-build worked once (9,427 kB fetched, exit
0); jq/terminal's failed with 407 because the egress proxy credential
goes stale per-process. The design does NOT bet the install on apt
working inside the build. It uses two paths, picked by host:

- **On the VM (egress proxy present): the .deb closure path (default,
  proven by jq/terminal).** The dashboard resolves the package on the
  HOST, where the proxy credential is fresh:
  1. `apt-cache policy <pkg>` on the host (via a `container-exec`-style
     one-shot job in a probe container, or `apt-cache` on the host if
     available — build agent picks the one that exists; the route
     returns the candidate version or "not in bookworm").
  2. `apt-cache depends --recurse --no-recommends <pkg>` → the full
     Depends closure; `apt-get download` each .deb on the host into
     `apps/<name>/debs/`; SHA256-check each against bookworm's
     `Packages.gz` (same as terminal's 28-.deb closure, SHA256-verified).
  3. The generated Dockerfile is the jq pattern (§4.1): `COPY debs/ +
     dpkg -i`, **no network inside the build at all**.
  4. `--no-install-recommends` is the default (neofetch's 525 MB image
     came from Recommends pulling imagemagick/ghostscript/fonts — the
     report flags it; the install keeps images small unless the user
     opts into Recommends on the confirm screen).
- **On the laptop (direct internet, no egress proxy): direct apt in
  the build** (the neofetch pattern: `apt-get update && apt-get
  install -y --no-install-recommends <pkg>`). Firefox's Dockerfile
  proves this works on the laptop. The laptop path is simpler and
  stays.
- **Which path runs is decided by the server, not the user:** if the
  host has the egress proxy env, closure path; else direct apt. The
  job log names the path ("Resolving vlc on the host — proxy build,
  downloading 14 .debs" / "Installing vlc with apt inside the build —
  direct network"). The user never sees the word "proxy".

**"Not in bookworm" handling:** `apt-cache policy` returns no
candidate → the GUI fails fast with: "vlc is not in Debian bookworm.
Closest matches: <up to 3 from `apt-cache search <name>`, or 'no
matches'>. If it lives in another repo, link that repo (package-install
plan §4c) — not built yet." No install is attempted. (The linked-source
path §4c is still unbuilt — this design does not pretend it exists.)

### GUI vs CLI vs server — how the dashboard knows

apt cannot tell us. The confirm screen asks — one question, three
buttons, with a smart default from a tiny built-in table the server
keeps (`dashboard/apt-known.json`, seeded from the catalog: `vlc` →
GUI, `gimp` → GUI, `firefox-esr` → GUI, `htop` → CLI, `nginx` →
server port 80, `neofetch`/`jq` → CLI). Unknown package → no default,
the user picks. The pick decides the yaml (`display: xpra` + socket
mount for GUI, plain run for CLI, port mapping for server) and which
Open button appears (§1.3). A wrong pick is recoverable: the app's
Advanced config can change the kind after install (it only rewrites
the yaml + catalog entry, no rebuild).

### Failure cases

| Cause | GUI says |
|---|---|
| Not in bookworm | "…is not in Debian bookworm. Closest matches: …" (above) |
| Depends closure cannot be resolved | "vlc needs <pkg>, which is not in bookworm either. The install cannot finish." |
| Host download fails (proxy 407 on the host too) | "Could not download vlc's packages — the proxy refused (407). Try again; if it keeps failing, the proxy credential is stale." |
| dpkg fails in the build | Real dpkg error, last lines shown. "Nothing was installed." |
| Binary missing after build | "`command -v <binary>` found nothing in the image. The package may install under a different binary name — check the full log." |

---

## 3c. .deb file — upload, path, or URL (Chrome is the proof case)

### What the user types

Three ways in, one method — the form has three tabs, same Install
button:

1. **Upload:** a file picker (`.deb` only — anything else → "That is
   not a .deb file"). Max 500 MB (§7).
2. **Path on the host:** a text field, e.g.
   `/home/polymath/Downloads/google-chrome-stable_current_amd64.deb`.
   Must exist and be readable by the dashboard, else 400 with the
   exact path and "not found / not readable".
3. **URL:** a text field, `https://…/*.deb`. The server downloads it
   (host curl, follows redirects, max 500 MB, 300 s timeout). A
   non-.deb URL (wrong content-type, or a page that returns HTML)
   → "That link did not give me a .deb file (got HTML/text)."

### What the dashboard does

1. The .deb lands in `apps/<name>/debs/<file>.deb` (upload: streamed to
   disk, never buffered in RAM — §5.4; URL/path: copied/downloaded
   there). `dpkg-deb --info` reads its real package name + version +
   architecture. Architecture must be `amd64` (VM and laptop are both
   x86_64) — anything else → "This .deb is for <arch>, not amd64."
2. The generated Dockerfile is the jq pattern + a dependency fix
   (§4.1):
   ```dockerfile
   FROM polymath/runtime:base-bookworm
   COPY debs/ /tmp/debs/
   RUN dpkg -i /tmp/debs/*.deb || true
   RUN apt-get update && apt-get install -f -y --no-install-recommends \
       && apt-get clean && rm -rf /var/lib/apt/lists/* /tmp/debs
   ```
   The `|| true` on the `dpkg -i` line is deliberate: a .deb with
   unmet deps exits non-zero on the first pass, and `apt-get install
   -f` is what resolves them. If `-f` still fails, the build fails
   with the real apt error — never a silent partial install
   (package-install plan §4b).
   - On the VM the `apt-get install -f` step hits the same flaky
     proxy as §3b. So on the VM the dashboard ALSO resolves the .deb's
     Depends on the host first (same closure download as §3b) and the
     Dockerfile installs the closure with `dpkg -i`, with `apt-get -f`
     kept only as a safety net that is expected to be a no-op. On the
     laptop, direct `apt-get -f` (no closure needed).
3. Verify: `dpkg -l <pkg>` shows `ii`, `command -v <binary>` exists.
4. Register (§4.4). The .deb's package name + version are recorded in
   `install.json`, so reinstall/update re-runs the same steps.

### Chrome — the proof case (the flow MUST handle this)

Shuvo named Chrome explicitly. Chrome ships as a .deb from Google, not
from Debian. The proof install is:

- **Input:** URL `https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb`
  (or the Popular-row one-tap entry, which fills this URL in).
- **Package:** `google-chrome-stable`. Depends (bookworm): `libnss3`,
  `libnspr4`, `libatk1.0-0`, `libatk-bridge2.0-0`, `libcups2`,
  `libdrm2`, `libxkbcommon0`, `libxcomposite1`, `libxdamage1`,
  `libxrandr2`, `libgbm1`, `libasound2`, `libpango-1.0-0`, `libcairo2`
  (exact set read from the .deb at install time — the list above is
  illustrative, the installer reads `dpkg-deb --info`, never this doc).
  All are in bookworm, so the VM closure path / laptop `apt -f` path
  both resolve them.
- **Side effect to expect:** the Chrome .deb drops its own apt source
  (`/etc/apt/sources.list.d/google-chrome.list`) into the image. That
  is Google's own repo, not a user-linked source — the design keeps it
  (removing it would break Chrome's own update path inside the image,
  and the image is rebuilt on update anyway). It is recorded in
  `install.json` so reinstall re-adds it.
- **Run:** GUI app. `run.command`:
  `google-chrome-stable --no-sandbox --disable-gpu --user-data-dir=/home/polymath/.config/google-chrome`
  - `--no-sandbox`: Chrome's sandbox needs unprivileged user namespaces;
    inside a (rootless) container they are nested/unavailable, so Chrome
    refuses to start without it. Same reason Firefox's container runs
    with the sandbox off in effect. This is a container fact, not a
    security choice by the user — the install screen says so in one
    line ("Chrome runs without its own sandbox inside the container —
    the container is the sandbox").
  - `--disable-gpu`: no GPU passthrough in v1 (xpra design §1:
    `--opengl=no`).
  - `--user-data-dir` under `/home/polymath` + a named data volume
    (`apps/chrome-data`, decision #42) so the profile survives
    reinstall; `readonly_rootfs: false` (Firefox precedent).
  - `--shm-size`: Chrome is the reason `desktop-app-run` takes
    `shm_mb` — the catalog entry sets `shm_mb: 512` (Firefox precedent).
    If the proof screenshot shows a `/dev/shm` crash, the fallback is
    adding `--disable-dev-shm-usage` to the run command — the build
    agent records which one shipped, it does not silently add both.
- **Proof (VM):** Chrome container starts, its window appears in the
  `/xpra/` iframe, screenshot saved under `docs/gui-screenshots/`
  (same as the Firefox proof), showing chrome open on a real page.
  A started container is not proof — the window in the iframe is.
  (Laptop: Shuvo's eyes on the real screen, same as Firefox.)

### Failure cases

| Cause | GUI says |
|---|---|
| Not a .deb / wrong arch | "That is not a .deb file." / "This .deb is for <arch>, not amd64." |
| Upload too big | "That file is <X> — the limit is 500 MB." |
| URL gives HTML, not a .deb | "That link did not give me a .deb file (got HTML)." |
| Deps unresolvable | "Chrome needs <pkg>, which is not in bookworm and no linked source provides it. The install cannot finish." + the apt error |
| Chrome won't start (no window) | "Chrome installed but no window appeared in 60 s. Last log lines: <…>. The container is stopped — see the full log." (never "installed ✓" with no window) |

---

## 3d. Docker Hub image name

### What the user types

One field: an image name, e.g. `nginx`, `postgres`, `redis`,
`portainer/portainer-ce`. Optional tag field (default `latest` —
shown explicitly as "latest", never hidden). Optional port field
("which port does it listen on?" — prefilled from the image's
EXPOSED ports when known, else blank). A GUI checkbox: "This app
opens a window" — **unchecked by default**. Reason: a Hub image is a
server until proven otherwise; a GUI Hub image is the exception, and
the checkbox is the user proving it.

### What the dashboard does

1. Validate the ref: `[registry/]name[:tag]`, lowercase, no shell
   metacharacters, no `..`. Default registry `docker.io`, default tag
   `latest`. A ref with a digest (`@sha256:…`) is accepted and
   preferred when given (reproducible).
2. **Pull with `ctr`, never `nerdctl pull`** (broken on the VM):
   `ctr --namespace moby images pull <ref>` as a job step, streamed
   to the job log. Pull is the FETCH step — it happens on the host,
   outside any build.
3. **No Dockerfile is generated and no image is built.** The pulled
   image IS the app image. What IS generated is the project wrapper:
   `apps/<name>/polymath.yaml` with `runtime.image: <ref>` (the exact
   pulled ref, tag resolved to its digest and recorded in
   `install.json`), `run.command` = the image's default CMD (no
   override in v1 — overriding CMD is Q-SS6), ports from the user's
   port field, `sandbox` defaults, `restart: "no"`.
   - GUI checkbox checked → the yaml also gets the Xpra socket mount
     at launch time (via the existing `desktop-app-run` job, which
     already does exactly this) + a desktop-catalog entry. The image
     must contain an X11 program; if the container exits immediately
     the verify step fails with the real log (see below).
   - GUI unchecked → server/CLI app, launched via the normal
     `project-run` path.
4. Verify: container starts and stays Up for 30 s (server), or
   `HTTP 200` on the declared port if one was given, or — for GUI —
   a window appears in `/xpra/` within 60 s (checked via
   `GET /api/desktop/windows`, Tier 2 — if V2 is not available, the
   check is "container still Up after 60 s" and the GUI says the
   window check could not run). A container that exits in seconds
   fails the install with its log lines.
5. Register (§4.4). Data volume: if the image declares a VOLUME, or
   the user asked for one, a named volume `apps/<name>-data` is
   created and mounted (decision #42). No volume is invented for
   images that don't declare one.

### The decision #2 tension (say it plainly)

Decision #2 says runtime images are self-built, never pulled from
Docker Hub. Method (d) pulls Hub images for **user apps**, not runtime
images — the runtime images (`base-bookworm`, `node-22`, `rust-*`,
`xpra-1`, `dashboard:1`) are still self-built and this method never
touches them. But it IS an exception to the spirit of #2 ("no prebuilt
images from Docker Hub"), and a pulled image is opaque — we did not
build it, we cannot audit what is inside it. The design records this
as D-SS3 for Shuvo: allow Hub pulls for user apps (this design's
recommendation — it is what he asked for: "nginx / postgres"), or
restrict method (d) to a curated allowlist, or refuse it. The build
does not start until he answers. What the design does regardless:
the pulled ref + digest are recorded in `install.json`, the image is
never re-pulled silently on reinstall (the digest pins it), and
`GET /api/images` already lists it for inspection.

### Failure cases

| Cause | GUI says |
|---|---|
| Bad ref | "That is not a valid image name — use e.g. nginx or postgres:16." |
| Image not found (404) | "Docker Hub has no image called <ref> (not found). Check the spelling." |
| Pull fails (network / auth) | "Could not pull <ref>: <ctr error>. Private images are not supported yet." |
| Container exits immediately | "The image pulled, but the container exited in <N>s. Last log lines: <…>. Nothing was registered." |
| Port given but nothing listens | "The container is running but nothing answers on port <p> after 30 s." |

---

## 3.5 After install — the same rules for all four methods

- **Reinstall / update:** `POST /api/installs/:id/reinstall` re-runs
  the recorded method from `install.json` (re-resolve → rebuild →
  bump `:n`), keeps the data volume, restarts the container. Shown as
  "Update" on the app card when a newer version is known (apt: a newer
  candidate exists; Hub: a newer digest exists for the tag; GitHub:
  a newer commit exists; .deb: never — a .deb has no "newer" until the
  user uploads a new one). No auto-update in v1 (package-install plan
  §8).
- **Remove:** `POST /api/installs/:id/remove {keep_data: true|false}`
  (confirm once, naming the app + the volume). Stops the container,
  removes the container, removes the image `polymath/apps/<name>:<n>`,
  deletes `apps/<name>/` (project files + staged .debs), removes the
  catalog entry. Data volume: kept if `keep_data`, deleted if not.
  For Hub images the pulled image is removed too (it was pulled for
  this app) — unless another app uses the same image, in which case
  it is kept and the GUI says so.
- **Failed install cleanup (default, D-SS7 asks):** on failure the job
  deletes the partial image (if a build produced one) and the
  generated `apps/<name>/` folder, and writes the failure into the
  install record (`status: failed`, `error: <plain-words cause>`,
  `job_id`). Nothing half-installed appears in My apps, Launcher, or
  the Desktop catalog. The install record itself is kept (so "Try
  again" works and the failure is inspectable), and it is deletable
  from the Installs list.
- **Name collision:** installing `vlc` when `vlc` exists → 409:
  "'vlc' is already installed (version <n>, from apt). Reinstall it,
  or remove it first." The Install button becomes **Reinstall**.
- **An app with no GUI (CLI)** — see §1.3: no Open button, no desktop
  tile, "Run in terminal" instead (Q-SS3 decides the exact v1 form).

---

# 4. Generated files — the templates

## 4.1 Dockerfile templates

**apt method (VM closure path — the default on the VM):**
```dockerfile
# Installed from apt: <pkg> <version> (bookworm). Method: apt.
# .debs downloaded on the host (egress-proxy 407: apt inside the build
# cannot be trusted on the VM) and SHA256-checked against Packages.gz.
# Reinstall regenerates this file. See apps/<name>/install.json.
FROM polymath/runtime:base-bookworm
COPY debs/ /tmp/debs/
RUN dpkg -i /tmp/debs/*.deb && rm -rf /tmp/debs
```
**apt method (laptop direct path):**
```dockerfile
# Installed from apt: <pkg> <version> (bookworm). Direct apt — this host
# has direct internet, no egress proxy.
FROM polymath/runtime:base-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends <pkg> \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
```
**`.deb` method:** §3c (dpkg -i + apt-get install -f, VM closure variant
when the proxy is present).
**GitHub Node / Rust:** §3a (base = language runtime image, source in
`src/`, `npm ci` / `cargo build --release`).
**GitHub Dockerfile:** the repo's own Dockerfile, copied verbatim into
`apps/<name>/Dockerfile` — with a header comment recording the source
commit. The repo's FROM is honoured (it may be any base — that is the
repo author's choice, and the confirm screen shows the FROM line).
**Hub method:** no Dockerfile (the pulled image is the app).

Common rules for every generated Dockerfile: no proxy value in the file,
no `ENV` proxy, no secret, no credential. `USER root` → install →
`USER polymath` (the laptop Dockerfile fix — the VM prun backport is
still open, see §6). GUI apps add a writable HOME (`mkdir -p
/home/polymath && chown -R polymath:polymath /home/polymath`).

## 4.2 polymath.yaml template (all methods)

```yaml
version: 1
project: <name>
# Installed via <method> on <date>. Source: <url|package|file|image>.
# Regenerated on reinstall — hand edits are lost. See install.json.
runtime:
  language: node        # schema-required; the image pin IS the resolution
  image: polymath/apps/<name>:<n>   # Hub method: the pulled ref instead
run:
  command: "<run command>"          # GUI apps: start.sh path (exec <program>)
sandbox:
  memory_mb: 512        # GUI apps: 2048 for browsers (Firefox/Chrome precedent); 256 for tiny tools
  cpu: 1.0
  pids: 256
  network: internal-only   # GUI/server apps that need the network: full (see note below)
  readonly_rootfs: true    # GUI apps with a profile: false
  cap_drop: ["NET_RAW", "MKNOD"]
  restart: "no"
```

Network note (honest): on the VM adapter prun maps every mode to
`--network host`; on the laptop `full` maps to a bridge that does not
exist yet (Firefox's yaml notes this). Until prun's network handling is
fixed, GUI/server apps that need the network launch via the
`desktop-app-run` job (`--network host`, proven) rather than `prun run`.
The yaml records the *intended* policy; the launch path records the
*actual* one. The build agent does not paper over the difference.

## 4.3 start.sh (GUI apps only)

```sh
#!/bin/sh
# Installed app <name> — plain exec, DISPLAY comes from the launcher.
exec <program> <args>
```
No xpra/xvfb inside the app image (the §0 rewire rule, all apps).
`chmod 755` (not `+x` — terminal's file records why: the workspace
copies files in as 660, and `+x` leaves 771, which breaks `USER
polymath` reads).

## 4.4 Registration — what "installed" writes, and where

1. `apps/<name>/install.json` — the install record, source of truth
   for reinstall/update:
   `{id, method, source, source_detail, kind, image, version, installed_at,
     job_id, data_volume, port?, shm_mb?, run_command}`.
2. `dashboard/state/installs.json` — the same records, indexed for
   `GET /api/installs` (the server reads this, not the apps/ tree, so
   the list works even if a folder is deleted by hand).
3. GUI apps only: an entry appended to `dashboard/desktop-catalog.json`
   (`{id, name, program, image, container: "polymath-<id>", memory_mb,
     shm_mb?, icon}`) — icon: a generic per-kind SVG in v1
   (`desktop-icons.js` gains `app-generic`, `app-browser`,
   `app-terminal`); a per-app icon is Q-SS4. The catalog is the ONE
   place for desktop apps (desktop design §4.2) — the install writes
   it, it does not keep a second list.
4. The app becomes a project: it appears in `GET /api/projects` via
   the existing registry (`state/projects.json`) — the install route
   registers it the same way `POST /api/projects` does (name + folder
   `apps/<name>`). No new project system.

## 4.5 Advanced view

The installed app's yaml/Dockerfile are inspectable in Advanced →
Configuration (read-only in v1 — editing a generated file by hand and
having reinstall overwrite it is a data-loss trap; the UI says "This
file is generated — reinstall regenerates it"). Editing generated files
is a v2 question (Q-SS9).

---

# 5. Backend — `/api/install/*` routes

Conventions (gui-design §2.0): envelope `{ok: true, …}` /
`{ok: false, error, detail?}`; 200 ok, 400 bad input, 404 unknown,
409 blocked/conflict, 500 internal. Long work goes through the job
queue and returns `{ok: true, job}` immediately. JSON body limit
256 KB (existing `readJsonBody`). Every mutating route logs to
`state/actions.jsonl` via `logAction`. No secrets in responses, logs,
or SSE streams (proxy values masked — the `prun run --dry-run` leak is
still open, §6).

## 5.1 Routes (exact)

| Method + path | Request | Response (success) | Notes |
|---|---|---|---|
| `POST /api/install/github/detect` | `{repo_url: string}` | `{ok: true, detection: {id, owner, repo, commit, signals: string[], build: "dockerfile"\|"node"\|"rust"\|"deb"\|null, kind: "gui"\|"cli"\|"server"\|null, kind_source: "desktop-file"\|"electron"\|"bin"\|"server-port"\|"user-choice", run_command: string\|null, port: number\|null, from_line: string\|null, release_assets: [{name, size}] \| null, unsupported_reason: string\|null}}` | Synchronous. Shallow clone (depth 1) into staging, read-only scan, staging deleted on reply. 400 bad URL, 404 repo not found, 409 private repo. No job — this is fast (< 60 s) or it fails with "clone timed out". |
| `POST /api/install/github` | `{detection_id: string, kind?: "gui"\|"cli"\|"server", run_command?: string, port?: number}` | `{ok: true, job}` | Enqueues `app-install` (§5.3). `detection_id` must exist and be < 1 h old, else 409 "detection expired — detect again". `kind` defaults to the detected kind; if detection had none, `kind` is required (400 otherwise). |
| `GET /api/install/apt/search?q=` | `?q=vl` | `{ok: true, matches: [{name, version, description}]}` (max 10) | Host `apt-cache search`. Powers the "closest matches" error + a type-ahead. Read-only, fast. |
| `POST /api/install/apt` | `{package: string, version?: string, kind?: "gui"\|"cli"\|"server", recommends?: boolean}` | `{ok: true, job}` | Validates synchronously first: `apt-cache policy` must show a candidate (else 400 "not in bookworm" + matches). Then enqueues `app-install`. `recommends` defaults false. |
| `POST /api/install/deb/upload` | `multipart/form-data`, one field `file` (`.deb`) | `{ok: true, upload: {id, filename, bytes, package, version, arch}}` | NEW upload path (§5.4). Synchronous parse + `dpkg-deb --info` only; the install itself is the next call. Returns the upload id the install call references. |
| `POST /api/install/deb` | `{upload_id?: string, path?: string, url?: string, kind?: "gui"\|"cli"\|"server"}` | `{ok: true, job}` | Exactly one of `upload_id` / `path` / `url`. Validates the .deb synchronously (`dpkg-deb --info`, amd64 check) then enqueues `app-install`. |
| `POST /api/install/hub` | `{image: string, tag?: string, port?: number, gui?: boolean}` | `{ok: true, job}` | Validates the ref synchronously (400 bad ref). `gui` defaults false. Enqueues `app-install` (pull step, §5.3). |
| `GET /api/installs` | — | `{ok: true, installs: [{id, method, source, kind, image, version, status, installed_at, error?}]}` | From `state/installs.json`. |
| `GET /api/installs/:id` | — | `{ok: true, install: {...full record..., job_id}}` | 404 unknown install. |
| `POST /api/installs/:id/reinstall` | `{}` | `{ok: true, job}` | Re-runs the recorded method from `install.json`. 409 if a job for this app is already queued/running. |
| `POST /api/installs/:id/remove` | `{keep_data?: boolean}` | `{ok: true, job}` | Confirm-once in the UI. `keep_data` defaults true (data is the user's stuff; deleting it needs an explicit no). Enqueues `app-remove` (§5.3). |
| `GET /api/install/catalog` | — | `{ok: true, catalog: [{name, method, source, kind, blurb}]}` | From `dashboard/install-catalog.json`. The Popular row. |

## 5.2 What the routes do NOT do

- No route takes a shell command, a Dockerfile text blob, or a yaml
  text blob from the user. The dashboard generates all three from
  validated fields. (A "paste your own Dockerfile" box is explicitly
  out of v1 — it is an arbitrary-code box with a friendly label.)
- No route pulls an image with `nerdctl pull` (broken) — Hub pulls go
  through `ctr images pull` in the job.
- No route writes outside `apps/<name>/`, `dashboard/state/`, and
  `dashboard/desktop-catalog.json`. The generator cannot write to an
  arbitrary path — the app id is slug-validated and the base dir is
  fixed server-side.

## 5.3 Job types — `app-install` and `app-remove`

New job type **`app-install`** in the `jobCommand` switch
(`server.mjs`, next to `desktop-app-run`). How it differs from the
existing lifecycle jobs:

| | Lifecycle jobs (`project-run`, `container-stop`, …) | `app-install` |
|---|---|---|
| Command | One fixed argv (`prun run …` / `nerdctl stop …`) | **A script of steps** (resolve → fetch → generate → build → verify → register), each a fixed argv, run in order by a small step runner inside the job worker |
| Duration | Seconds | Minutes (builds took ~261 s for neofetch; Chrome bigger) — `timeout_s: 1800` on the job, and the worker must not be blocked from serving other requests while it runs (the worker is already async; the SSE stream is what the user watches) |
| Progress | Start → done/failed | **Steps**: the job object gains `steps: [{name, status}]` + `current_step`, updated as each step finishes, so the GUI can show "Building the image… (step 4 of 6)" instead of a bare spinner. The existing job shape is extended, not replaced — old jobs get `steps: []` |
| Failure | Job fails, container state unchanged | **Cleanup step runs on failure**: delete partial image + generated folder (§3.5), write the failure into the install record. A failed install never leaves a tile |
| Result | `ok` / exit code | `result` carries the install record id + the image tag, so the GUI can link straight to the new app card |
| Concurrency | Serial worker (already) | Same serial worker — installs queue behind each other. The GUI says "Waiting — 1 install ahead of you" instead of pretending to run in parallel |

New job type **`app-remove`**: steps are stop container → remove
container → remove image → delete `apps/<name>/` → remove catalog
entry → (unless `keep_data`) remove data volume → remove install
record. One step failing stops the sequence and the job fails with the
exact step named — a half-removed app is reported, not hidden.

The step runner itself is ~100 lines in `server.mjs`: an array of
`{name, argv, bin}` steps executed in order, each streaming to the
same job log, each checked for exit 0 before the next starts. No new
process model, no new queue — the existing `runWorker` + `enqueueJob`
+ SSE stream are reused. The build step is `prun build --app
--project apps/<name>` (existing primitive); the Hub pull step is
`ctr images pull` (new argv, same spawn path); the resolve/fetch
steps are host-side commands with validated args only.

## 5.4 The .deb upload path (new — nothing like it exists)

`readJsonBody` (256 KB) cannot carry a .deb, and Node stdlib has no
multipart parser. The design picks: **hand-rolled multipart/form-data
parser, streaming to disk** — ~80 lines, boundary from the
`Content-Type` header, one field `file` only, anything else in the
part rejected. Rules:

- Max 500 MB (Content-Length checked before reading a byte; over →
  413 "That file is too big — the limit is 500 MB").
- Streamed to `dashboard/state/install-staging/<upload-id>.deb` —
  never buffered whole in memory (the dashboard targets < 100 MB
  RAM; a 500 MB buffer would kill it).
- Filename from the part header is ignored for the disk name (the
  server names it `<upload-id>.deb`) — a crafted filename never
  becomes a path.
- After parse, `dpkg-deb --info` runs synchronously and the reply
  carries the real package name/version/arch — the upload call proves
  the file is a .deb before the user taps Install.
- Uploads expire: staging files older than 24 h are deleted by the
  existing prune path (or on the next upload — build agent picks one,
  records it).

Alternative considered and rejected: base64-in-JSON upload. It fits
the existing `readJsonBody` shape, but base64 inflates the file by
33% and still needs the 256 KB limit raised to ~700 MB of JSON —
worse in every way. Multipart streaming is the honest mechanism.

## 5.5 Frontend files (new / changed)

| File | Change |
|---|---|
| `dashboard/public/install.js` (NEW) | The whole Install section: four method cards, four forms, detect → confirm flow for GitHub, progress card (step list + live log via the existing SSE stream + Cancel), Popular row from `GET /api/install/catalog`, failure card with Try again / See full log. Exposes `PM.loadInstall()` on `window.PM`. No new file without a row here (gui-design §4.3 rule). |
| `dashboard/public/simple.js` | Gains the Install section container + calls `PM.loadInstall()`; My-apps cards gain the per-kind Open button (§1.3) and the "Update" button when `GET /api/installs` reports one. Nothing else changes. |
| `dashboard/public/launcher-view.js` | Gains the "Install app" tile + per-kind tile behaviour (GUI → Desktop view, server → URL, CLI → terminal hint). |
| `dashboard/public/desktop.js` | No change — installed GUI apps appear through `desktop-catalog.json`, which it already reads. |
| `dashboard/public/index.html` | One section `#view-install` inside Simple + `<script src="install.js">` in the existing load order (after `simple.js`). No other edit. |
| `dashboard/public/style.css` | Add: `.install-card`, `.install-form`, `.install-steps`, `.install-error` styles. No existing rule touched. |
| `dashboard/install-catalog.json` (NEW) | Popular row: Firefox (.deb URL), Chrome (.deb URL), VLC (apt, GUI), GIMP (apt, GUI), nginx (Hub, port 80), htop (apt, CLI). |
| `dashboard/apt-known.json` (NEW) | Kind defaults for known apt packages (§3b). Small, hand-editable. |

---

# 6. prun gap — what prun needs (honest list)

**No new `prun install` command is needed in v1.** The dashboard
orchestrates (resolve → fetch → generate → `prun build --app` →
verify → register); prun keeps owning the one primitive that matters,
`build --app`, which already exists and is proven. Adding a `prun
install` that duplicates the dashboard's orchestration would be a
second installer, not a primitive. If a CLI install is ever wanted,
that is when `prun install` earns its existence — not now.

What prun **does** need (gaps this design cannot route around — each
is a real build task, named here so the build does not discover it
mid-flight):

1. **`display` / `display_mode` support (decisions #51/#53, still
   unbuilt).** Today the dashboard launches GUI apps with a
   nerdctl-direct `desktop-app-run` job because prun cannot express
   "draw on the shared Xpra screen". The install flow reuses that
   job — it works — but every GUI app launched that way is a prun
   bypass. The clean path is prun gaining `sandbox.display` +
   runtime `display_mode` (xpra default) so `prun run` launches GUI
   apps and the dashboard stops shelling out to nerdctl for them.
   Until then, the install's launch path is the nerdctl-direct job,
   and the design says so in the yaml comment (§4.2).
2. **`--shm-size` on `prun run`.** Firefox's yaml notes prun has no
   such flag; Chrome needs it too (`shm_mb: 512`). The dashboard
   passes it today only through the nerdctl-direct job. Same fix as
   (1): a `sandbox.shm_mb` yaml key + argv.
3. **The laptop's 3 prun fixes are still not backported to the VM**
   (nerdctl.sh wrapper / cgroup-parent / `--user root`, plus the
   Dockerfile `USER root → install → USER polymath` fix — from the
   laptop install report, still open). The VM `prun build --app`
   works, but the generated Dockerfiles in §4.1 use the laptop's
   `USER` pattern, which the VM prun/tree has not absorbed. The
   build agent verifies the generated Dockerfiles build on the VM
   before claiming the flow works — a Dockerfile that builds on the
   laptop and fails on the VM is a known trap, not a surprise.
4. **`prun run --dry-run` still prints proxy values UNMASKED**
   (package-install report follow-up #3 — pre-existing, confirmed
   real). The install job log must never contain a proxy value; the
   build step uses the build path (masked), and the job log is
   scrubbed of any `http_proxy`/`https_proxy` value before it is
   stored (same `mask_proxy_values()` helper, applied to log lines).
5. **The runtime-build path (`build --runtime-only`) still lacks the
   `--add-host` proxy fix** (report follow-up #1). It does not block
   installs (installs use `build --app`, which has the fix), but a
   GitHub-method install whose base is a runtime image that is
   missing locally would trigger a runtime build and hit it. The
   install prechecks that the needed base image exists locally and
   fails fast with "base image <x> is not built yet — build it from
   Maintenance first" instead of falling into the broken path.

---

# 7. Security / safety

## 7.1 No sudo — and why (the answer Shuvo's question needs)

**The install needs no sudo, no password, and no terminal — from the
user or from the dashboard.** Proof, step by step:

- Writing `apps/<name>/` — the dashboard already writes project
  files (it edits `polymath.yaml` today) through the workspace mount.
  File writes, not system writes.
- Running builds / pulls / containers — `nerdctl` / `ctr` / `prun`
  talk to the engine socket the dashboard already uses for every
  lifecycle action. Container operations, not host operations.
- Nothing touches `/usr`, `/etc`, sysctl, systemd, or any host
  package manager. The install never installs anything **on the
  host** — everything lands inside a container image.
- The one historical sudo in this system (`net.ipv4.ip_unprivileged_port_start=0`,
  for nginx on :80) was a **one-time host setup**, already done on the
  laptop. An installed server app that wants a port < 1024 on a host
  without that sysctl fails with a named error ("port 80 needs a
  one-time host setting — see the manual"), not with a sudo prompt.
  The dashboard cannot and does not sudo to fix it.

The distinction to keep straight: installing the **runtime** (.deb
package 0.1.1-1) needs dpkg/root — once, by the owner. Installing an
**app** inside the runtime needs no privilege beyond what the
dashboard already has. If any future install step ever needed sudo,
the design would have to add a privilege boundary (a root helper, a
polkit rule, or Shuvo typing a password) — none of the four methods
does, so none is designed.

## 7.2 No arbitrary shell from the GUI

Every step is a **fixed argv** built server-side from validated
fields. The full list:

| Step | Fixed argv (user input in <…> is validated first) |
|---|---|
| GitHub clone | `git clone --depth 1 --single-branch <url>` — url must match `https://github.com/<owner>/<repo>(.git)?` |
| apt policy / depends | `apt-cache policy <pkg>`, `apt-cache depends --recurse --no-recommends <pkg>` — pkg must match Debian name rules |
| Host .deb download | `apt-get download <pkg>…` (host) / `curl -L --max-time 300 -o <file> <url>` — url must be https + end `.deb` |
| dpkg info | `dpkg-deb --info <file>` — file is a server-named path, never user text |
| Build | `prun build --app --project <folder>` — folder is `apps/<slug>`, slug-validated |
| Hub pull | `ctr --namespace moby images pull <ref>` — ref validated (§3d) |
| Launch (GUI) | the existing `desktop-app-run` argv (socket volume + `DISPLAY=:100` + memory/shm) |
| Launch (other) | `prun run --detach --project <folder>` |

No `sh -c`, no string interpolation into a shell, no user text in any
argv position that is not allowlisted. A field that fails validation
fails the request (400) with the rule named — it is never passed
through and hoped for the best.

## 7.3 Limits (all enforced server-side, all named in the GUI)

| Limit | Value | What the user sees when hit |
|---|---|---|
| .deb upload | 500 MB | "That file is <X> — the limit is 500 MB." |
| .deb URL download | 500 MB, 300 s | "That download is too big / too slow." |
| GitHub clone | 500 MB, 300 s, depth 1 | "The repo is too big to install (> 500 MB)." |
| Build | 1800 s (30 min) | "Build timed out after 30 minutes — the image was not finished." |
| Install job | 1 at a time (serial queue) | "Waiting — 1 install ahead of you." |
| Disk free (precheck) | < 2 GB free → refuse | "Not enough disk — <X> free, this install needs about <Y>." |
| App id | `^[a-z0-9][a-z0-9-]*$`, ≤ 64 chars | "That name cannot be an app id — use lowercase letters, digits, dashes." |
| JSON body | 256 KB (existing) | (unchanged — uploads go multipart, §5.4) |
| Detection reply | 1 h expiry | "Detection expired — detect again." |

## 7.4 Other safety rules

- **Tailnet-only gate stays.** Every `/api/install/*` route sits
  behind the same `100.64.0.0/10` + loopback allowlist as all other
  routes (gui-design §0). There is no login page and no new auth —
  the tailnet is the boundary. If the tailnet is down, the Install
  screen is unreachable, and that is the correct failure mode.
- **No secrets in the install.** Proxy values are build args passed by
  reference and masked in dry-run/log output (§6.4). No token, key, or
  password is ever accepted by any install route — GitHub private
  repos are refused rather than asking for a token (§3a).
- **Images are pinned.** The installed image tag records its digest
  in `install.json`; reinstall re-resolves deliberately, never
  silently. A Hub `latest` that moves upstream does not move the
  installed app until the user taps Update.
- **Disk guard:** the precheck (§2) + the prune policy (30 days, #17)
  still apply. Installs do not bypass prune; a stale installed app's
  image is not pruned while the app exists (it is in use), but its
  build cache is.
- **The dashboard cannot install the runtime.** Nothing in this design
  writes outside the repo/workspace or starts a host service. If the
  engine is down, installs fail fast with "Engine is down — start it
  from the laptop" (the same line Simple already shows).

---

# 8. Failure catalogue — every failure names its cause (summary)

The full per-method tables are in §3. The rule behind them: a failure
message has three parts — **what happened, why, what to do next** —
and the last lines of the real log. Examples: "Chrome needs libnss3,
and apt could not fetch it (proxy 407). Try again — the proxy
credential goes stale. If it keeps failing, install from a .deb file
you download on the laptop." / "I could not tell how to build this
repo. Found: configure.ac (C + autotools). I can build: Dockerfile,
Node, Rust." A message with only "failed" or only an exit code is a
defect, not a message.

---

# 9. Verification checklist (VM first — build order #45)

Run in order; every line must pass before review (#25). The VM
recovery agent is recreating the stack now; verification uses the
dashboard **test image on a test port (e.g. :8899), never production
:8888**.

1. [ ] Install screen renders in Simple view on the test dashboard
   (four cards + Popular row); Advanced/Launcher/Desktop untouched.
2. [ ] **apt method:** install `htop` (CLI) from the phone — detect
   (policy shows a candidate) → closure download on the host → build
   → verify (`command -v htop`) → card appears with no Open button.
   Then install `vlc` (GUI) the same way and confirm the kind question
   appears for an unknown package and the default appears for a known one.
3. [ ] **apt negative:** type a package not in bookworm → the "not in
   bookworm + closest matches" error in seconds, no build started.
4. [ ] **GitHub method:** detect jqlang/jq → the "could not tell how
   to build this (autotools)" reply (this is a PASS — the honest
   refusal). Then detect + install a Node repo with a lockfile
   (e.g. a tiny public one) end to end.
5. [ ] **GitHub negative:** a non-GitHub URL, a 404 repo, a private
   repo → each named error, no clone attempted / no staging left behind.
6. [ ] **.deb method:** upload a small .deb → install → verify.
   Then install by URL.
7. [ ] **Chrome proof (the headline):** install Chrome from the Google
   .deb URL → container starts → window appears in the `/xpra/`
   iframe → screenshot saved under `docs/gui-screenshots/` showing
   Chrome open on a real page. If `--disable-dev-shm-usage` was needed
   instead of/in addition to `shm_mb: 512`, record which one shipped.
8. [ ] **Hub method:** install `nginx` → `ctr` pull in the job log →
   container Up → HTTP 200 on the port → Open app link works from the
   phone (tailnet hostname, never 127.0.0.1). Then a bad image name →
   the "no image called …" error.
9. [ ] **Failure hygiene:** kill a build mid-way (or feed it a broken
   .deb) → red card with the cause + last log lines, no tile in My
   apps / Launcher / Desktop, partial image deleted, install record
   kept with `status: failed`, Try again works.
10. [ ] **Remove + reinstall:** remove an installed app with
    keep/delete data both ways; reinstall keeps the data volume.
11. [ ] **No regressions:** existing routes answer as before;
    `/xpra/` proxy still serves; Simple/Advanced/Launcher views work;
    no proxy value appears in any job log (grep the logs).
12. [ ] **Laptop check after VM pass:** same steps on the laptop, his
    eyes on the real screen for the Chrome window (the VM screenshot
    is the VM-side proof, his eyes are the real one).

---

# 10. Decisions + open questions for Shuvo

## 10.1 Decisions this design makes (recommendations — his call to change)

- **D-SS1 — Install screen lives in Simple view, top, under the Engine
  card.** Reason: installing is a top-level act for a non-dev user on
  his phone, not an Advanced tab.
- **D-SS2 — One job, five steps, `app-install` type with a `steps`
  array.** Reason: the existing job queue + SSE stream already do
  progress + logs; the install extends them instead of inventing a
  second progress system.
- **D-SS3 — Docker Hub pulls are allowed for user apps** (method d),
  as a deliberate, recorded exception to the spirit of decision #2
  (which governs runtime images). Reason: he asked for nginx/postgres
  by name. Needs his explicit word — see §3d.
- **D-SS4 — VM installs use the host-downloaded .deb closure path;
  laptop installs use direct apt in the build.** Reason: apt-in-build
  is flaky on the VM (407) and proven on the laptop; the server picks
  by host, the user never sees the word "proxy".
- **D-SS5 — GitHub detection is an allowlist (Dockerfile, Node, Rust,
  release .deb) and refuses anything else in seconds.** Reason: never
  guess, never start a build it cannot finish.
- **D-SS6 — Failed installs delete the partial image + generated
  folder and leave no tile; the install record is kept as `failed`.**
  Reason: a failed install must be invisible in the app lists and
  inspectable in the Installs list — both at once.
- **D-SS7 — Remove defaults to keeping the data volume** (delete needs
  an explicit no). Reason: data is the user's stuff; deleting it by
  default is the accident this design refuses to build.
- **D-SS8 — `.deb` upload is hand-rolled streaming multipart, max
  500 MB, never buffered in RAM.** Reason: stdlib has no multipart
  parser and the dashboard targets < 100 MB RAM; base64-in-JSON would
  be worse.
- **D-SS9 — No `prun install` in v1; the dashboard orchestrates,
  prun keeps owning `build --app`.** Reason: a second installer is not
  a primitive.
- **D-SS10 — Chrome runs with `--no-sandbox --disable-gpu`,
  profile on a named volume, `shm_mb: 512`.** Reason: container facts
  (nested user namespaces, no GPU in v1), Firefox precedent.

## 10.2 Open questions — only he can answer (do not invent his answers)

1. **Q-SS1 — Hub pulls (D-SS3):** allow Docker Hub pulls for user apps
   as designed, restrict method (d) to a curated allowlist, or refuse
   Hub pulls entirely? (The build does not start until he answers.)
   **ANSWERED 2026-12-27: ALLOW** — Hub pulls allowed as designed.
2. **Q-SS2 — Where does the Install screen live?** Simple view top
   (D-SS1), or its own top-level view next to Simple / Advanced /
   Launcher / Desktop? If he reshapes Simple, the Install screen moves
   with it.
3. **Q-SS3 — CLI apps with no window:** is "Run in terminal" (opens the
   Terminal desktop app with the tool ready) the right v1 behaviour —
   or is "no Open button, Logs shows the last run" enough, with the
   terminal link as v2?
4. **Q-SS4 — App icons:** generic per-kind icons in v1 (browser /
   terminal / server / generic), or should the install try to use the
   app's own icon (from the repo / .deb / Hub image)? A wrong icon is
   worse than a generic one — the design says generic unless he wants
   the fetch.
5. **Q-SS5 — More GitHub build systems:** autotools/C, Go, Python —
   add any of them to the detection allowlist for v1, or keep
   Dockerfile/Node/Rust only? Each one is a new build base + template,
   not a config tweak.
6. **Q-SS6 — Hub run customization:** should the Hub form let the user
   override the container's command / environment variables / extra
   volumes (e.g. `POSTGRES_PASSWORD` for postgres)? v1 says no (image
   default CMD, no env) — postgres without a password does not start,
   which makes the honest answer "postgres needs env support" unless
   he wants it in v1. (Note: env values would need the never-returned
   pattern from gui-design §2.4.)
7. **Q-SS7 — Private GitHub repos:** support them in v1 (needs a token
   the user pastes — a new secret-handling surface), or keep public-only
   as designed?
8. **Q-SS8 — Trust:** a "trusted repos only" list for GitHub installs
   (only repos he has approved can be built), or is tailnet-owner-only
   enough? The build runs arbitrary repo code — §3a names the boundary.
9. **Q-SS9 — Editing generated files:** installed apps' yaml/Dockerfile
   are read-only in v1 (reinstall regenerates them). Should Advanced
   let him edit them (with a "your edits will be lost on reinstall"
   warning), or stay read-only?
10. **Q-SS10 — Failed-install leftovers (D-SS6):** delete the partial
    image + folder on failure (this design), or keep the partial image
    for debugging (it costs disk, and a half-built image is the exact
    thing #40 says must never run)?

---

# 11. Boundaries (what this design does NOT do)

- **Not the .deb package (0.1.1-1).** That installs the runtime on a
  machine; this installs apps inside the runtime. Different thing,
  different privilege, different doc.
- **No app store.** No accounts, no payments, no ratings, no reviews.
  The Popular row is a static file, not a store.
- **No auto-update.** Update is a manual rebuild (Phase 5 of the
  package-install plan). No background updater, no version watcher.
- **No linked apt sources in v1** (package-install plan §4c) and no
  manual repo/directory install (§4d) — those paths are still unbuilt,
  and this design does not pretend they exist. A package that is not in
  bookworm fails with the "not in bookworm" error, not with a silent
  fallback.
- **No "paste your own Dockerfile" box** (§5.2) and no user-typed shell
  anywhere (§7.2).
- **No change to existing pilots** (Hub, fb-cli, gantry), to the
  dashboard's existing lifecycle routes, or to `prun`'s existing
  commands. Install is additive: new routes, one new job type, one new
  frontend file, two new JSON files.
- **No promise every repo / package / .deb / image will install.**
  Some need hardware, a kernel module, a licence, or a build system
  that is not in the allowlist. Those fail with the real error shown —
  they are not papered over.
- **No VM-screen proof for GUI apps.** The VM has no screen; the proof
  is the window in the `/xpra/` iframe (screenshot) + Shuvo's eyes on
  the laptop.
