# Linux Package Design — Polymath Runtime (.deb)

Status: DESIGN ONLY — nothing built, nothing installed. Review gate #25 applies.
Date: 2026-12-26. Author: design agent (VM repo read only, laptop untouched).
Home: `~/workspace/projects/polymath-docker/` (this doc lives in `docs/`).

## 0. The rule this package is built to — Decision #54 (DECIDED, Shuvo's word 2026-12-26)

> "Ar ei runtime ei gui desktop ta open hobe. Browser a shudhu remote access
> ba user chaile access korbe. By default etaa runtime gui engine hobe."

**#54 — The runtime GUI engine is the default desktop; the browser is
remote-access only.** When the runtime starts, the desktop (taskbar + app
windows on the shared Xpra screen) opens directly on the Linux screen as a
native app window. The user never types a URL for local use. The browser is
only the remote path (phone over Tailscale) or an explicit user choice.
This extends #53 (Xpra is the default screen) from "which screen apps draw
on" to "how the user opens the desktop at all". Record #54 in
`docs/decisions.md` at build time — this doc is the first place it is written.

Consequence for the package: the .deb installs the runtime AND its GUI
desktop engine, and its default entry point opens the desktop window. The
dashboard web server (:8888) stays — it is the remote path, not removed,
just not the default way in.

## 1. Package name, version, architecture

- **File:** `polymath-runtime_0.1.1-1_amd64.deb`
- **Name:** `polymath-runtime` (one package: engine + prun + dashboard + Xpra
  screen + desktop launcher — one runtime, one package).
- **Version 0.1.1 — why not 0.1.0:** `0.1.0` is already ambiguous. The VM
  `~/bin/prun` is 2,078,864 bytes and the laptop `~/bin/prun` is 2,077,512
  bytes, and both answer `--version` → `0.1.0` (verified: VM binary Dec 25
  14:40; laptop size from `docs/laptop-install-report.md`). They are
  different binaries: the laptop one carries 3 fixes the VM source does
  not have (see §6). A package calling itself 0.1.0 would be a third
  binary wearing the same version. **0.1.1 = 0.1.0 + the merged laptop
  fixes + the new `prun desktop` command (§5).** `prun/Cargo.toml` and
  `dashboard/package.json` are both bumped to 0.1.1 as a pre-build step.
- **Debian revision `-1`:** first packaging of 0.1.1.
- **Architecture `amd64` only.** VM and laptop are both x86_64 (verified).
  ARM needs a rebuild from the Dockerfiles (PLAN.md §13 route 1) — a
  separate package, not this one.
- **Target host:** Linux Mint 22.3 (Ubuntu 24.04 base), user `polymath`.
  The VM's `sandbox-vm` adapter is NOT shipped (see §2).

## 2. File layout — what goes where

Split principle: **read-only program files live in `/usr/lib/polymath-runtime`
(root-owned); per-user state stays in the user's home** (existing
`~/polymath-runtime/state`, `~/polymath-runtime/dashboard/state` — see §6).
Two env vars carry the split: `POLYMATH_HOME=/usr/lib/polymath-runtime`
(program files) and `POLYMATH_STATE_DIR=$HOME/polymath-runtime/state`
(state). The adapter scripts need a small change to honour
`POLYMATH_STATE_DIR` (pre-build item §8, item 2).

### 2a. Shipped files (source path in repo → .deb path, size verified on disk)

| .deb path | Repo source | Size | Notes |
|---|---|---|---|
| `/usr/bin/prun` | `prun/` (built, release) | ~2.1 MB | Rust, `strip=true`. Built from the MERGED tree (§6). |
| `/usr/bin/polymath-desktop` | NEW, 3-line shim (this design) | <1 KB | `exec /usr/bin/prun desktop "$@"`. |
| `/usr/lib/polymath-runtime/resources/runtime/bin/containerd` | `resources/runtime/bin/containerd` | 44,716,320 | containerd 2.4.4, dynamic, libc only. |
| `…/bin/ctr` | `resources/runtime/bin/ctr` | 26,876,868 | Same client lib as containerd. |
| `…/bin/nerdctl` | `resources/runtime/bin/nerdctl` | 32,678,050 | 2.4.4, static Go. |
| `…/bin/crun` | `resources/runtime/bin/crun` | 3,859,080 | 1.32, static. |
| `…/bin/containerd-shim-runc-v2` | `resources/runtime/bin/containerd-shim-runc-v2` | 8,491,168 | |
| `…/bin/buildkitd` | `resources/runtime/bin/buildkitd` | 81,702,958 | v0.35.2, static. |
| `…/bin/buildctl` | `resources/runtime/bin/buildctl` | 35,122,772 | |
| `…/bin/buildkit-runc` | `resources/runtime/bin/buildkit-runc` | 14,209,296 | |
| `…/bin/buildkit-cni-{bridge,firewall,host-local,loopback}` | `resources/runtime/bin/buildkit-cni-*` | ~4–6 MB each | |
| `…/bin/containerd-rootless.sh`, `containerd-rootless-setuptool.sh` | `resources/runtime/bin/…` | 9,555 / 23,390 | Shipped for reference; the laptop adapter does NOT use the setuptool (see `engine/adapters/laptop/README.md`). |
| `…/bin/runc` → `crun-laptop` | NEW symlink (this design) | — | Shim resolves OCI runtime `runc` via PATH. Points at the laptop wrapper, NOT plain crun (see §2b). |
| `…/resources/runtime/cni/bin/*` (19 plugins) | `resources/runtime/cni/bin/` | 139,170,435 total | CNI 1.10.0. v1 is host networking, but the dir is the configured `bin_dirs` — ship all, drop none. |
| `…/engine/adapters/laptop/{start,stop}-engine.sh`, `{start,stop}-buildkit.sh`, `extract-engine.sh`, `nerdctl.sh`, `enter-userns.sh`, `crun-laptop`, `nerdctl.toml`, `containerd-config.toml`, `README.md` | `engine/adapters/laptop/` | ~40 KB total | The whole laptop adapter. `nerdctl.toml` MUST be re-templated at build time: it hard-codes `cni_path = "/home/polymath/polymath-runtime/…"` — the .deb ships it as `/usr/lib/polymath-runtime/resources/runtime/cni/bin` (pre-build item §8, item 3). `extract-engine.sh` ships for reference only — binaries are pre-extracted in the .deb, it never runs at install. |
| `…/dashboard/server.mjs` | `dashboard/server.mjs` | 110,671 (1,765 lines) | Includes the `/xpra/` reverse proxy (verified present, lines ~975–1054) and `GET /api/display/xpra`. |
| `…/dashboard/public/{index.html,app.js,simple.js,advanced.js,launcher.js,launcher-view.js,desktop.js,desktop-icons.js,desktop.css,style.css}` | `dashboard/public/` | ~140 KB total | `desktop.js` renders the one `/xpra/` iframe + taskbar shell; `app.js` deep-links `#desktop` / `#launcher` / `#advanced` / `#simple`. |
| `…/dashboard/{Dockerfile,package.json,desktop-catalog.json}` | `dashboard/` | 1,851 / 272 / 1,656 | Dashboard image builds from these post-install. |
| `…/dashboard/start-dashboard.sh` | LAPTOP copy — NOT in repo | ~6 KB | The repo's `start-dashboard.sh` is sandbox-vm-only. The laptop's `start-dashboard-laptop.sh` must be brought into the repo first (pre-build item §8, item 4). |
| `…/images/versions.yaml` | `images/versions.yaml` | ~4 KB | The ONLY place versions/checksums are written. `prun` reads it via `find_home()`. |
| `…/images/{base,node,rust,xpra}/Dockerfile*` + `images/base/packages.txt` + `images/xpra/{xpra.gpg,xpra.sources,start-xpra.sh}` | `images/` | ~15 KB text | Build inputs for post-install image builds. `xpra.gpg` sha256 `21e1bcc0…` (per versions.yaml). |
| `…/apps/<name>/{polymath.yaml,Dockerfile,start.sh}` (terminal, firefox, files, editor, calculator, image-viewer, pdf, jq, neofetch) | `apps/` | KBs of text | Build inputs only — see excluded .debs below. |
| `/usr/lib/systemd/user/polymath-runtime.service` | NEW (this design, §5) | <1 KB | User unit, DISABLED by default. |
| `/usr/share/applications/polymath-desktop.desktop` | NEW (this design, §5) | <1 KB | `Exec=/usr/bin/polymath-desktop`. Icon: reuse the existing dashboard icon — the build must copy it from the laptop's current `~/.local/share/applications/polymath-dashboard.desktop` setup; if no icon file is found, ship with no `Icon=` line (generic icon), do not invent one. |

**Installed size ≈ 410 MB** (267,728,173 bytes engine `bin/` set +
139,170,435 bytes CNI plugins + ~2.5 MB everything else). **.deb file
≈ 150–190 MB (xz) — an estimate; the real number comes from `dpkg-deb -I`
at build time, do not quote it as fact until then.**

### 2b. What is deliberately EXCLUDED and why

- **All built images** (`polymath/runtime:base-bookworm`, `node-22`,
  `rust-*`, `xpra-1`, `dashboard:1`, `polymath/apps/*`, `nginx:latest`) —
  images live in the engine's state, never in the package. They are built
  (`prun build`) or pulled after install (§5). Shipping them would add
  gigabytes and they are arch/host-specific.
- **The 2.0 GB of image tarballs** (`docker save` output) — transfer
  artifacts, not install artifacts. Shuvo already chose Road 2 (rebuild
  on the laptop, no tarballs) for the laptop install.
- **The toolchain tarballs** (`resources/runtime/*.tar.gz`, 222 MB:
  containerd 36.4 MB, nerdctl 12.2 MB, CNI 79.3 MB, buildkit 94.7 MB) —
  the .deb ships the EXTRACTED binaries; the tarballs stay in the repo
  as the build input. `extract-engine.sh` therefore never runs at install.
- **`images/base/rootfs.tar` (113,070,080 bytes) and
  `images/base/rootfs-assembled/`** — the base rootfs is rebuilt on the
  install host from `images/base/packages.txt` (92 .debs, fakeroot method —
  debootstrap is NOT on the laptop and is NOT needed). Costs 10–20 min
  on first image build; saves 113 MB in the package and keeps the rootfs
  reproducible from its package list.
- **`images/xpra/debs/` (126 MB vendored .debs)** and **`apps/*/debs/`**
  (the ~380 MB under `apps/` is almost all vendored .debs: calculator,
  editor, files, image-viewer, pdf ~69–99 MB each) — vendored .debs are
  build-host inputs. Post-install builds fetch them the same way the
  laptop builds did (apt or host-downloaded .deb + `COPY` + `dpkg -i`).
  Only the text files (`Dockerfile`, `polymath.yaml`, `start.sh`) ship.
- **`resources/runtime/bin/containerd-stress` (24,092,972)** — a load-test
  tool, not part of the runtime. **`buildkit-qemu-*` (~65 MB total)** —
  multi-arch emulation; v1 is amd64-only. **`crun-nokeyring`** — VM
  sandbox-only wrapper, never on the laptop. **`engine/adapters/sandbox-vm/`**
  — VM-only adapter; a VM build of this .deb would need it added back.
- **`prun/target/` (656 MB)** — build output, never shipped.
  **`images/probe/`** — probe-only history. **`dashboard/state/`** —
  user state, created at runtime, never shipped.
- **No VM egress proxy anywhere.** The laptop has direct internet; the
  VM's proxy env must NOT appear in any shipped file (the `--add-host`
  proxy fix in prun is VM-build-only code and must not fire on the laptop).

## 3. Depends — the real runtime dependencies only (verified, not guessed)

Verified with `file` + `ldd` on the repo binaries (2026-12-26):
`containerd` and `ctr` are dynamically linked and need **only `libc.so.6`**;
`nerdctl`, `crun`, `buildkitd`, `buildctl` are **statically linked** (no
deps); `prun` needs `libc.so.6` + `libgcc_s.so.1`; `crun-laptop` embeds a
`python3` heredoc; `nerdctl.sh` / `start-engine.sh` need `newuidmap` /
`newgidmap` (multi-id userns mapping — single-id `unshare -Urm` is NOT
enough, see `engine/adapters/laptop/README.md`).

```text
Depends: libc6, libgcc-s1, uidmap, python3
Recommends: chromium
Suggests: fakeroot
```

- **Depends — hard, all four:** `libc6` (containerd/ctr/prun),
  `libgcc-s1` (prun), `uidmap` (newuidmap/newgidmap — without it the
  engine cannot start at all), `python3` (crun-laptop devpts gid rewrite).
  `bash`, `coreutils`, `util-linux` (`unshare`, `nsenter`, `mount`),
  `tar`, `sed`, `grep` are Priority: required base-system packages on
  Debian/Mint and are NOT listed, per Debian policy.
- **Recommends — `chromium`:** the desktop app-window (§5) needs a
  Chromium-based browser for `--app` mode. Mint ships Firefox by
  default, and Firefox has no `--app` mode. Without Chromium the runtime
  still works fully (remote access + plain browser window fallback), so
  this is Recommends, not Depends — but a default install pulls it, and
  without it the default desktop experience degrades (§7).
- **Suggests — `fakeroot`:** only needed if the user rebuilds the base
  rootfs from `images/base/packages.txt`. Nothing else.
- **Explicitly NOT dependencies:** `docker.io` (decision #21 — our engine
  is NOT docker.io; the package neither installs nor requires it),
  `nodejs` (decision #19 — the dashboard runs in a container, host Node
  is never needed), `cargo`/`rustc` (only to rebuild prun),
  `iptables` / `fuse-overlayfs` / `libseccomp2` (v1 is host networking;
  overlayfs mounts directly in the userns — probe passed 2026-12-24;
  crun is static), `debootstrap` (NOT installed on the laptop, NOT used),
  `rootlesskit` / `slirp4netns` (bridge networking is a separate future
  decision, not v1).
- **No `Conflicts:` in v1.** Co-existence with an installed `docker.io`
  is untested — stated here, not papered over with a conflicts line.

## 4. Maintainer scripts — exactly what they do

`postinst` runs as root (dpkg). It determines the install user as
`$SUDO_USER`, else the first user with uid >= 1000 (on the laptop: `polymath`).

**postinst (configure) DOES:**
1. `mkdir -p /etc/cni/net.d && chown -R $USER:$USER /etc/cni` — the
   nerdctl createRuntime OCI hook mkdirs `/etc/cni` and fails
   "permission denied" without this (found 2026-12-25; one-time sudo
   setup on the laptop, now done by the package, idempotent).
2. Append `$USER:100000:65536` to `/etc/subuid` and `/etc/subgid` if no
   line for `$USER` exists — append only, never rewrite the files.
3. Write `/etc/sysctl.d/99-polymath-runtime.conf` with
   `net.ipv4.ip_unprivileged_port_start=0` and apply it (`sysctl -p`) —
   rootless cannot bind :80 otherwise (proven by the nginx :80 block,
   fixed on the laptop 2026-12-26; the package makes it idempotent).
4. Install the user unit file to `/usr/lib/systemd/user/` (disabled —
   see §5) and the `.desktop` file to `/usr/share/applications/`.
5. If `~/bin/prun` exists for the install user, print a warning to
   stderr: it shadows `/usr/bin/prun` on PATH (via `~/.profile`) and
   dpkg cannot remove it — the user must move it aside for the packaged
   prun to be the one that runs. Do NOT delete or move it.
6. Print the first-run instructions: `polymath-desktop` (opens the
   desktop) and `prun --version`.

**postinst does NOT:** touch `~/polymath-runtime` in any way; touch any
container, image, volume, or app; start the engine (and never as root —
the engine is rootless, user-level, by design); enable any systemd unit;
overwrite or delete the user's `~/.local/share/applications/*.desktop`;
write any proxy env; phone home or download anything.

**prerm (remove) DOES:** best-effort `runuser -u $USER -- systemctl --user
stop polymath-runtime` (ignores failure — a missing user session must not
fail the removal) and prints a warning if the engine is running that
removal orphans running containers until the engine is restarted. It does
NOT abort the removal and does NOT stop containers itself.

**postrm (purge) DOES:** remove `/usr/lib/polymath-runtime`,
`/usr/bin/prun`, `/usr/bin/polymath-desktop`,
`/usr/share/applications/polymath-desktop.desktop`, the user unit file.
It does NOT touch `$HOME` anything, `/etc/subuid`, `/etc/subgid`,
`/etc/cni`, or the sysctl drop-in (system state the user may rely on;
manual removal commands are printed by `postrm purge`).

## 5. How the engine + desktop start after install

### 5a. The engine — user service, manual by default

New file `/usr/lib/systemd/user/polymath-runtime.service`:

```ini
[Unit]
Description=Polymath Runtime engine (rootless containerd + buildkitd)
After=network-online.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/lib/polymath-runtime/engine/adapters/laptop/start-engine.sh
ExecStart=/usr/lib/polymath-runtime/engine/adapters/laptop/start-buildkit.sh
ExecStop=/usr/lib/polymath-runtime/engine/adapters/laptop/stop-buildkit.sh
ExecStop=/usr/lib/polymath-runtime/engine/adapters/laptop/stop-engine.sh
[Install]
WantedBy=default.target
```

- It is a **user unit** (`systemctl --user`), never a system service —
  the engine runs rootless as the user in a userns (decision #21 + the
  laptop adapter). There is deliberately no system service.
- **Installed DISABLED.** Manual control first (decision #5) and restart
  default `no` (decision #32): nothing starts on boot unless the user
  opts in with `systemctl --user enable polymath-runtime`.
- Boot start needs one more user decision: `loginctl enable-linger $USER`
  (needs sudo/polkit) so the user service survives logout. The package
  does not run it.
- `start-engine.sh` is idempotent (no-op if containerd answers) and
  daemonizes with `nohup` + `disown`, which is why the unit is
  `Type=oneshot` + `RemainAfterExit=yes` — the script exits after the
  daemon is up. The socket lives at
  `~/polymath-runtime/state/containerd/containerd.sock`
  (`POLYMATH_STATE_DIR`); `child_pid` is written to
  `$XDG_RUNTIME_DIR/containerd-rootless/child_pid` as today.
- **The unit starts the engine only.** It does NOT start Xpra or the
  dashboard — those are the desktop launcher's job (§5b). `systemctl
  --user start polymath-runtime` alone gives you an engine, not a desktop.

### 5b. The desktop — `prun desktop` + `polymath-desktop`, exact mechanism

**The window is a Chromium app window around the dashboard's Desktop view.
There is no native GTK/Qt shell — the desktop shell IS the dashboard page
(`desktop.js`: taskbar + app launcher around one `/xpra/` iframe), and the
"native window" is Chromium's chromeless `--app` window holding it.** That
is stated plainly because it is the mechanism, not a placeholder.

New `prun` subcommand `prun desktop` (does not exist today — `cli.rs`
has only run/build/test/clean/prune/status/config; pre-build item §8.1).
`/usr/bin/polymath-desktop` is a shim that execs it. The `.desktop` file
(`Name=Polymath Desktop`, `Categories=System;`, `Terminal=false`) execs
`/usr/bin/polymath-desktop`, so the desktop opens from the Mint app menu,
from the terminal, or from `prun desktop` — one implementation, three
entry points. Chain, in order, each step verified before the next:

1. **Engine:** `…/engine/adapters/laptop/start-engine.sh` (idempotent),
   then wait ≤30 s for `nerdctl version` to print a `Server:` section
   (plain exit 0 is a false positive — proven 2026-12-25).
2. **BuildKit:** `…/engine/adapters/laptop/start-buildkit.sh`.
3. **Xpra screen (NEW `prun display start`, pre-build item §8.1):**
   ensure image `polymath/runtime:xpra-1` exists (build it first with
   `prun build` from `images/xpra/` if missing), then ensure container
   `polymath-xpra` is Up: display `:100`, `--bind-tcp=127.0.0.1:10000`,
   `--html=on`, Xvfb pinned `1600x1000x24`, `--restart unless-stopped`,
   `-v polymath-xpra-sockets:/tmp/.X11-unix`. Poll
   `GET http://127.0.0.1:10000/` for 200. **If Xpra fails, print the
   real error and exit non-zero — never open a window on a dead screen.**
4. **Dashboard:** ensure container `polymath-dashboard` is Up on :8888
   (via the laptop start script, §8 item 4; image `polymath/dashboard:1`
   built first if missing). Poll `/api/health` → 200, then
   `/api/display/xpra` → `status: up` (≤30 s).
5. **Window:** `chromium --app=http://127.0.0.1:8888/#desktop`
   (the `#desktop` deep-link opens the Desktop view directly —
   verified in `dashboard/public/app.js:76–82`). If Chromium is absent,
   fall back to `firefox --new-window http://127.0.0.1:8888/#desktop`
   with a printed note that it is a normal browser window, not the app
   window; if neither exists, print the URL and exit 2.
6. **Apps on the screen:** GUI apps launch onto the shared screen with
   `display: xpra` (default, decision #53) — prun emits
   `-v polymath-xpra-sockets:/tmp/.X11-unix -e DISPLAY=:100`. The
   dashboard Settings switch ("In-GUI screen (Xpra)" vs "Host screen
   (X11)") changes `display_mode` for subsequently launched apps.

**Remote path (unchanged):** phone over Tailscale opens the dashboard
(`http://100.89.172.2:8888/#desktop`) in the phone browser — same Desktop
view, same `/xpra/` iframe. Xpra stays bound to `127.0.0.1:10000` only;
the dashboard `/xpra/` proxy is the only way in from the tailnet, and
nothing new is exposed.

## 6. Upgrade path — reinstalling over the existing laptop setup

The laptop today has `~/bin/prun` (2,077,512 bytes, 0.1.0),
`~/bin/nerdctl` (wrapper to the adapter),
`~/.local/share/applications/polymath-dashboard.desktop`,
`POLYMATH_HOME="$HOME/polymath-runtime"` in `~/.profile`, 5 containers Up
(dashboard, Hub :3000, nginx :80, Xpra, Firefox), and images on disk.
The package installs ALONGSIDE this — it must not wipe it, and the design
says where that is impossible.

- **Preserved (never touched by dpkg):** `~/polymath-runtime/` in full —
  `state/` (containerd root/state, sockets, pidfiles, logs), all images,
  all containers, all volumes, `dashboard/state/`, `apps/` on the laptop,
  `~/.profile`, `~/bin/*`, the user's `.desktop` file. Images and
  containers are engine state; the package owns no file under `$HOME`.
- **Replaced:** everything under `/usr/lib/polymath-runtime` (binaries,
  dashboard JS, adapters, configs) — a reinstall overwrites it wholesale.
  `/usr/bin/prun` and `/usr/bin/polymath-desktop` are overwritten.
- **The `~/bin/prun` problem (stated plainly):** `~/.profile` puts `~/bin`
  before `/usr/bin` on PATH, so after install the OLD laptop prun still
  wins every invocation until the user moves `~/bin/prun` aside (the
  package only warns, §4). Until then the packaged prun is dormant — the
  install is safe but not yet live. Same for `~/bin/nerdctl`.
- **The `POLYMATH_HOME` problem (stated plainly):** the laptop's
  `~/.profile` sets `POLYMATH_HOME=$HOME/polymath-runtime`, and prun's
  `find_home()` checks `$POLYMATH_HOME` FIRST. So even after `~/bin/prun`
  is moved aside, the packaged prun would keep resolving the OLD tree.
  Resolution: prun gains a compiled-in system fallback —
  `/usr/lib/polymath-runtime` is tried AFTER `$POLYMATH_HOME`
  (pre-build item §8.1) — and `polymath-desktop` sets
  `POLYMATH_HOME=/usr/lib/polymath-runtime` + `POLYMATH_STATE_DIR` for
  its own children only. The user's old tree keeps working untouched
  until they choose to switch; the package never rewrites `~/.profile`.
- **First run after install:** `polymath-desktop` builds any missing
  image on demand (base-bookworm → node-22 → xpra-1 → dashboard:1 →
  apps). Cold build on the laptop is 10–20 min for the base image and
  needs direct internet. Nothing is downloaded at install time.
- **Which prun the package builds from:** NEITHER binary as-is. The
  build starts from the VM repo tree (`prun/src/*.rs`, 4,645 lines) and
  merges the 3 laptop-only fixes first (review gate #25): (1)
  `nerdctl.sh` wrapper as first nerdctl candidate (laptop adapter);
  (2) `--cgroup-parent` injection for `run` (in `nerdctl.sh`, under the
  session cgroup — the VM source has no `cgroup-parent` anywhere, grep
  verified 2026-12-26); (3) `--user root` in `run_argv` + `service_argv`
  (laptop). The laptop fixes live today only in the laptop's source
  copies (`engine.rs.bak-pre-wrapper`, `nerdctl.sh.bak-pre-cgroup` backups
  on the laptop) and its 2,077,512-byte binary — they were never committed
  to the repo (`docs/laptop-install-report.md`, "Divergences needing a
  decision"). The merge is a pre-build step; the .deb is NOT built from
  the diverged tree. If the merge is refused, there is no honest version
  to ship — say so, do not silently pick the VM tree (its prun cannot
  build/run on the laptop: `nsenter` EPERM + cgroup `Permission denied`,
  proven 2026-12-25).

## 7. Honest limits — what the package CANNOT do

1. **It cannot ship the built images.** First start builds them
   (10–20 min cold, network required). There is no offline first run.
2. **It cannot auto-start anything on boot by itself.** The user unit is
   disabled by default; boot start needs the user's `systemctl --user
   enable` + `loginctl enable-linger`. No silent autostart.
3. **It cannot fix a missing Xpra binary in an old image.** An
   already-built image that lacks (or mis-ships) Xpra needs
   `prun build --app` / image rebuild after the fix — the .deb only
   replaces program files, never image contents.
4. **It cannot guarantee the Xpra-first ordering yet.** The ordering in
   §5b depends on two things that exist only as design today: the
   `prun display` command and the Firefox rewire (see §8). Until they
   land, `polymath-desktop` must fail loudly, not open a dead window.
5. **The "native window" is a Chromium app window, not a native shell.**
   Without Chromium installed it degrades to a normal Firefox window
   (or just a printed URL). There is no Electron/Tauri wrapper in this
   design.
6. **It cannot make the laptop faster, and it cannot fix the old Firefox
   image by itself** (§8 item 5 — the rewire is a separate change to a
   proven app, under its own review).
7. **amd64 only; one user per install.** A second user on the same
   machine gets their own state dir but shares the engine binaries; the
   subuid/sysctl setup in postinst is written for the installing user.
8. **It cannot remove the old `~/bin/prun` / `POLYMATH_HOME` shadowing**
   (§6) — only the user can, by moving the file and editing `~/.profile`.

**Single biggest risk:** the Firefox self-hosted Xpra conflict. Verified
on disk 2026-12-26: `apps/firefox/start.sh` still runs its OWN Xpra server
(`xpra start :100 --start-child=firefox-esr --bind-tcp=100.89.172.2:10000`)
and `apps/firefox/Dockerfile` installs `xpra xpra-html5 xvfb` INSIDE the
Firefox image — the exact opposite of the shared-session design (#47–#49:
one `polymath-xpra` service, socket mount, `DISPLAY=:100`). Two Xpra
servers would fight over display `:100` and port 10000, and each app's
window would live in a different HTML5 client — no single desktop. The
desktop-environment design (§0) already flagged this gap. Until Firefox is
rewired to a plain `exec firefox-esr` with `DISPLAY=:100` from prun, the
package's desktop start path cannot be trusted end to end, whatever the
.deb itself contains.

## 8. Pre-build checklist — what must land BEFORE the .deb is built

None of these is packaging work; all are source work under review gate #25.
The .deb build does not start until they are done (VM first, then laptop
test-install, per build order #7/#45).

1. **Merge the 3 laptop prun fixes into the repo + add `prun desktop` and
   `prun display start|stop|status`** (`cli.rs`/`engine.rs`/`main.rs`),
   bump `prun/Cargo.toml` to 0.1.1, add the `/usr/lib/polymath-runtime`
   fallback to `find_home()` (after `$POLYMATH_HOME`). Tests: prun suite
   re-run (was 53 passed on the laptop).
2. **Adapter state split:** `start-engine.sh` / `start-buildkit.sh` /
   `nerdctl.sh` honour `POLYMATH_STATE_DIR` (default `$PROJECT/state`),
   so program files can live in `/usr/lib` while state stays in
   `~/polymath-runtime/state`. `polymath-desktop` sets both vars.
3. **Re-template `nerdctl.toml`:** `cni_path` must point at the packaged
   path, not the hard-coded `/home/polymath/polymath-runtime/…`.
4. **Bring the laptop `start-dashboard-laptop.sh` into the repo** (the
   repo copy is sandbox-vm-only) and verify the dashboard container
   starts from `/usr/lib` paths with state mounted from the user's home.
5. **Firefox rewire** (own review — it touches the one proven GUI app):
   strip `xpra xpra-html5 xvfb` from `apps/firefox/Dockerfile`, replace
   `start.sh` with plain `exec firefox-esr`, let prun start
   `polymath-xpra` first; re-prove the Firefox window in the shared
   session (`xpra info :100` shows the window; screenshot saved).
6. **Fetch the desktop icon** from the laptop's current
   `polymath-dashboard.desktop` setup for
   `/usr/share/applications/polymath-desktop.desktop`.
7. **Record decision #54 in `docs/decisions.md`** (this doc is its first
   writing) and update `PLAN.md` status block with the package milestone.
