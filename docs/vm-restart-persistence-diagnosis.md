# VM Restart Persistence — Diagnosis (Polymath Runtime Docker stack)

Date: 2026-12-26 ~18:40 +06. Method: read-only inspection (mounts, configs, live
state, process list). No container was started, stopped, restarted, recreated or
deleted; no restart was performed. Every "persists / wiped" claim below is backed
by mount/fstab/log evidence, or is marked **unknown — needs a restart test**.

## 1. The one-line answer

**A VM restart wipes everything outside `/home/hatch`.** The root filesystem is an
overlay whose writable upper layer lives on a tmpfs (`/run`), so on reboot the
whole upper layer evaporates: `/etc`, `/var`, `/opt`, `/usr` and `/run` all reset
to the pristine image. `/home/hatch` is the *only* user-writable persistent
place — it is a real btrfs subvolume mounted over the overlay. The engine was
already half-moved to home (containerd root/state, buildkit state, CNI plugin
*binaries*, images), which is why images survive — but **nerdctl's own state
(name-store, per-container metadata) still lives in `/var/lib/nerdctl` and the
CNI *config* still lives in `/etc/cni/net.d`**, so after every reboot containerd
remembers containers that nerdctl has forgotten, names point at dead IDs, and
the bridge network has no plugin path and no config. That split is the wipe.

## 2. The mount model (resolves the "/ vs /home" contradiction)

`df` shows `/`, `/var`, `/home`, `/opt` all as one 7.5G overlay — but `findmnt`
shows that is only the *top* layer. The real layout:

- `/` = `overlay`, `lowerdir=/sysroot`, **`upperdir=/run/hatch/overlay/upper`**,
  `workdir=/run/hatch/overlay/work`. `/run` is `tmpfs` (1.6G). **The overlay
  upper layer is RAM-backed: every write outside a persistent mount vanishes
  at reboot.** There is no `/etc/fstab` (this is a systemd-nspawn-style cell;
  mounts come from the host runtime, not fstab).
- `/home/hatch` = **`/dev/mapper/rv` btrfs, `subvol=/home/hatch`** (mounted
  *over* the overlay at the same path — `findmnt` shows both the overlay line
  and the btrfs line). This is why home survives while `/` does not.
- `/tmp` and `/var/tmp` = `tmpfs` (wiped). `/run` = `tmpfs` (wiped).
- `/var`, `/etc`, `/opt`, `/usr` = plain overlay (wiped). Partial exceptions,
  all host-runtime state, not ours: a few `/var/lib/hatch/*` paths are
  bind-mounted from the same btrfs device (`subvol=/data`), and
  `/run/hatch/resume` is btrfs-backed too. None of these is a place we may use
  for engine state.
- Boot evidence: `journalctl --list-boots` shows **only the current boot**
  (2026-12-26 12:16 UTC); `/var/log` contains only a journal dir dated this
  boot — logs do not survive either. `uptime` at 12:41 showed 25 min. Every
  timestamp under `/etc`, `/var`, `/run` is Dec 26 12:16–12:20 (this boot);
  files under `/home/hatch/workspace` carry Dec 23–26 dates (persistent).

## 3. Where each piece of the engine actually lives

All paths relative to project home `~/workspace/projects/polymath-docker/`
(`$PROJECT` below). Verified live 2026-12-26 ~18:40, all 4 services 200.

| Path | What lives there | Persists across restart | Evidence |
|---|---|---|---|
| `$PROJECT/state/containerd/root` | containerd root: image content store (445 blobs, **4.5 GB**), metadata bolt DB, native+overlayfs snapshots, task/shim records | **YES** (home/btrfs) | `findmnt /home/hatch` = btrfs; `ctr -n moby images ls` lists dashboard:1, runtime:node-22, runtime:xpra-1, nginx:latest, debian:bookworm-slim, apps/* — all present after the Dec 26 ~12:16 boot without any pull. NOTE (late-arriving `du`): `du -sh state/containerd` reports **75G** for the whole dir vs 4.5G for the content store alone — the gap is probably hardlink double-counting in the snapshotter dirs, but it is **unverified**; if real it would be a disk-space problem on home, worth one `du -sh state/containerd/root/io.containerd.snapshotter.v1.*` check. |
| `$PROJECT/state/containerd/state` | containerd state dir | **YES** (home/btrfs) | same mount; `start-engine.sh --state` |
| `$PROJECT/state/buildkit` | buildkitd root: cache.db, history.db, containerd-native worker state | **YES** (home/btrfs) | same mount; `start-buildkit.sh --root $PROJECT/state/buildkit` |
| `$PROJECT/state/cni/net.d` | *intended* persistent CNI conf dir | **YES (but EMPTY — never wired)** | dir exists, 0 bytes, dated Dec 23 22:12; nerdctl writes to `/etc/cni/net.d` instead |
| `$PROJECT/resources/runtime/cni/bin/` | CNI plugin **binaries**: bridge, host-local, portmap, firewall, tuning, loopback, etc. (from cni-plugins v1.10.0 tgz, also in home) | **YES** (home/btrfs) | `ls` shows all 16 plugins present right now |
| `$PROJECT/resources/runtime/bin/` | containerd, nerdctl, ctr, buildkitd, buildctl, crun, runc→crun-nokeyring | **YES** (home/btrfs) | binaries dated Dec 10–23, present after reboot |
| `$PROJECT/engine/adapters/sandbox-vm/` | start-engine.sh, start-buildkit.sh, nerdctl.toml, containerd-config.toml | **YES** (home/btrfs) | scripts + configs in the repo |
| `~/bin/prun` (0.1.0, 2,078,864 B) | prun runner (Rust binary) | **YES** (home/btrfs) | `file` = ELF; strings show it shells out to nerdctl ("start the bundled engine first", "nerdctl … is not answering") — prun does **not** start the engine itself |
| `/var/lib/nerdctl/1935db59/` | **nerdctl data root: `names/moby/` (name→ID files), `containers/moby/<id>/` (per-container metadata, resolv.conf, hosts), `volumes/`, `etchosts/`** | **NO — wiped** | `/var/lib/nerdctl` is `drwx------ root`, created **Dec 26 12:20** (this boot); `/var` is overlay-on-tmpfs-upper. This is the split-brain: see §5 |
| `/var/lib/containerd` | **does NOT exist** (despite `root = '/var/lib/containerd'` in nerdctl.toml — that line does not control where nerdctl keeps its state; observed state dir is `/var/lib/nerdctl/1935db59`) | n/a | `ls` → No such file or directory |
| `/etc/cni/net.d/nerdctl-bridge.conflist` | CNI bridge network config (nerdctl0, 10.4.0.0/24, plugins bridge+portmap+firewall+tuning) | **NO — wiped, then regenerated** | file dated **Dec 26 12:35** — recreated by today's recovery run; `/etc` is overlay. `state/cni/net.d` (home) is empty, so nothing restores it |
| `/opt/cni/bin` | **does NOT exist** | **NO — never exists after boot** | `ls` → No such file or directory. This path is the compiled-in default for nerdctl *and* for containerd's CRI plugin (`containerd-config.toml`: `bin_dirs = ['/opt/cni/bin']`, `conf_dir = '/etc/cni/net.d'`). Nothing ever installs plugins there |
| `/run/containerd/`, `/run/buildkit/` | sockets (`containerd.sock`, `buildkitd.sock`), shim fifos, `/run/containerd/runc` | **NO — wiped** | `/run` is tmpfs; `start-engine.sh` recreates with `mkdir -p /run/containerd` and `start-buildkit.sh` with `mkdir -p /run/buildkit` |
| `/run/hatch/overlay/upper` | the overlay upper layer itself (all of `/etc`, `/var`, `/opt` writes) | **NO — wiped by design** | mount options, §2 |
| `~/polymath-runtime/state` | **does NOT exist on the VM** — laptop-build concept only | n/a | `ls` → No such file or directory |
| `/etc/systemd/system/`, `~/.config/systemd/user/` | no polymath/containerd/nerdctl unit; no user systemd dir at all | **NO boot hook exists** | `ls` shows only stock units; `crontab` is not even installed |
| Dashboard state | dashboard source in `$PROJECT/dashboard/` (server.mjs); its runtime state dir is `/tmp/polish-design-state` in one observed invocation | source **YES**; `/tmp` state **NO** | dashboard is itself a container (see §4); server.mjs has a `restart-engine` action that runs start-engine.sh, but nothing recreates the dashboard container itself |

## 4. The 4 live containers: definition in code, or only in live state?

Images survive (content store in home, §3), so a recreate after reboot needs no
rebuild/pull. But the *container definitions* — the exact `nerdctl run` command
(name, ports, network, mounts, env) — are **not in the repo** for the 4 services:

| Container (live, 200) | Image (in content store) | Definition in code? |
|---|---|---|
| polymath-dashboard (:8888) | `docker.io/polymath/dashboard:1` | **No.** Dockerfile + server.mjs exist in `dashboard/`; no script/yaml that runs it with its name/ports. `ctr -n moby containers ls` shows ID `24e2620e…` (+ a second dashboard container `9217f6c4…`, image `dashboard:desktop-verify` — a test instance). The dashboard's own `restart-engine` action restarts containerd, not itself (chicken-and-egg). |
| nginx-demo (:80) | `docker.io/library/nginx:latest` | **No.** No polymath.yaml or start script found; only live state + the recovery agent's manual commands. (`state/nginx-root.conf` exists in home, dated Dec 26 12:29.) |
| docker-demo (:3000) | `docker.io/polymath/runtime:node-22` (via `examples/docker-demo/polymath.yaml`) | **Partly.** `examples/docker-demo/polymath.yaml` exists, but the live container's name is `docker-demo-run` (name-store) and it was started by a hand-written `nerdctl run …` (visible in `ps`: `--network host`, bind-mounts, proxy env) — not by prun from the yaml. |
| polymath-xpra (:10000, display :100) | `docker.io/polymath/runtime:xpra-1` | **Partly.** `images/xpra/start-xpra.sh` (the *in-container* entrypoint) exists; no host-side run command in the repo. Design doc `docs/xpra-builtin-design.md` §1 describes it. |
| App containers (calculator, terminal, image-viewer, pdf, editor, files, jq, neofetch, firefox) | `polymath/apps/*:1` | **Yes — `apps/*/polymath.yaml`** each. These are the only ones with a declarative definition. |

Live-state snapshot (2026-12-26 ~18:40): `ctr -n moby containers ls` shows **14**
containers; the name-store (`/var/lib/nerdctl/1935db59/names/moby/`) holds only 7
names (`docker-demo-run`, `logopt-probe2`, `nginx-demo`, `polymath-dashboard`,
`polymath-dashboard-verify`, `polymath-files`, `polymath-xpra`). Duplicates exist
(two xpra containers `88b6cf44…` + `dd2ceec5…`, two dashboard, two node-22, two
debian) — leftovers of repeated manual recreations.

## 5. The two failure modes, precisely

### (a) Why the CNI bridge plugin disappears

Three independent things are all wiped / never re-created at boot:

1. **The plugin path the defaults point at never exists.** `/opt/cni/bin` is on
   the overlay; nothing installs anything there — not at image build, not at
   engine start. It is referenced by (i) nerdctl's compiled-in default
   `cni_path`, used whenever `NERDCTL_TOML` is *not* exported, and (ii)
   containerd's CRI plugin in `containerd-config.toml`
   (`bin_dirs = ['/opt/cni/bin']`). The *persisted* copy of the plugins is at
   `$PROJECT/resources/runtime/cni/bin/bridge` and is only used when
   `NERDCTL_TOML=$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml` is set
   (that file sets `cni_path` to the project dir). Any shell that runs nerdctl
   without that env var — or any path that goes through the CRI plugin — looks
   in `/opt/cni/bin/bridge` and fails. (The recovery agent's reported error was
   exactly this path; the failing invocation itself was not captured in this
   diagnosis, so the env-var vs CRI distinction is the consistent mechanism,
   not a witnessed command line.)
2. **The network config is wiped.** `/etc/cni/net.d/nerdctl-bridge.conflist` is
   on the overlay. nerdctl regenerates it on first bridge-network use, but
   only *after* the plugin lookup succeeds — so (1) blocks regeneration.
3. **The network itself is kernel state.** The `nerdctl0` bridge interface,
   its 10.4.0.0/24 addresses and IPAM leases die with the reboot regardless of
   files. Even a perfect file restore still needs the interface re-created by
   the first bridge `run` (or an explicit `nerdctl network create`).

Net: after reboot, `nerdctl run --network bridge` cannot work until the plugin
path resolves *and* the conflist/interface are rebuilt. The current setup
rebuilds them only as a side effect of a *successful* manual run — which is
exactly what fails first.

### (b) Why the name-store gets stale ghost IDs and orphaned containers

nerdctl and containerd keep **two separate truths, on two filesystems with
different lifetimes**:

- containerd's truth (bolt metadata DB + snapshots + content) lives in
  `$PROJECT/state/containerd/root` → **survives** reboot. After reboot,
  containerd still lists all pre-reboot containers (`ctr containers ls` = 14).
- nerdctl's truth (name→ID files in `names/moby/`, per-container dirs in
  `containers/moby/<id>/` holding resolv.conf/hosts/labels, volumes) lives in
  `/var/lib/nerdctl/1935db59` → **wiped** at reboot.

Consequences, all observed today:

- **Ghost names:** a name file created *during this boot* can point at an ID
  whose containerd-side task/shim state is gone (shims live in `/run`, also
  wiped), or a name survives in the store while its container was removed by
  hand — e.g. `names/moby/polymath-files` still exists although the recovery
  agent had to `rm -f` it and `ctr containers rm` two IDs
  (`03cb59c6…`, `f7db4481…`) by hand (command visible in `ps` output).
- **Orphans in both directions:** `containers/moby/` holds ID `2bfee81d…`
  which does **not** appear in `ctr containers ls` (nerdctl remembers a
  container containerd has forgotten), while containerd lists containers
  nerdctl has no name for. Orphaned containers sit in `Created` state with
  their nerdctl-side files (resolv.conf etc.) gone, so `nerdctl start` cannot
  resume them — they must be `rm`'d and recreated.
- **Duplicate containers:** every manual recovery `run --name X` while the old
  container object still exists in containerd creates a second container
  (two xpra, two dashboard) instead of reviving the first.

## 6. Verdict — which fix route is viable

**Route (c) — both — is the only one that closes the loop. Neither half alone works.**

- **(b) State relocation to home — required, and mostly already the design.**
  The engine scripts already say "everything load-bearing lives under the
  project"; the gap is only nerdctl's data root and the CNI config. What it
  takes: (i) move nerdctl's state (`names/`, `containers/`, `volumes/`) under
  `$PROJECT/state/nerdctl` — **blocker to verify first:** the exact knob.
  `nerdctl.toml` already has a `root = '/var/lib/containerd'` line, yet the
  observed state dir is `/var/lib/nerdctl/1935db59`, so the config key that
  actually controls the data root needs one live check before anyone edits
  it (do not guess from the toml). (ii) Point the CNI config at the home dir —
  `state/cni/net.d/` already exists and is empty, i.e. someone intended this
  and never wired it. (iii) Make `start-engine.sh` also ensure the plugin path
  resolves: either symlink/copy `$PROJECT/resources/runtime/cni/bin` → a
  boot-created dir, or guarantee `NERDCTL_TOML` is exported in every shell
  that runs nerdctl (dashboard server.mjs already sets it; ad-hoc shells do
  not). (iv) Capture the 4 services' exact `run` commands in code (a
  `services/*.sh` or prun `polymath.yaml` per service) — today they exist only
  in live state and in the recovery agent's shell history, so even a perfect
  state restore cannot recreate them deterministically.
- **(a) Boot auto-restore — required too, but there is currently no boot hook
  to attach it to.** Blockers: no systemd unit can persist (`/etc` is wiped,
  no `~/.config/systemd/user/` exists, `crontab` is not installed), and the
  runtime's own crons are host-side, not VM boot triggers. So (a) cannot be
  built inside the VM alone — it needs either a host/runtime-provided boot
  hook (existence **unknown — needs asking the runtime side**) or a manual
  "run this one script after reboot" step until such a hook exists. Note the
  restore script itself is cheap to write: `start-engine.sh` +
  `start-buildkit.sh` already exist and are idempotent; what's missing is the
  container-recreate step (which, after (b), is just re-running the 4 recorded
  `run` commands — images are already in the home content store, 4.5 GB, no
  rebuild/pull needed) and something that invokes it at boot.
- **Sequencing:** do (b) first (relocate nerdctl state + CNI conf + record the
  4 run commands in code), because it also fixes the *in-boot* split-brain
  (ghost names, orphans, duplicates) that today forces hand-deletion after
  every recovery. Then attach the resulting restore script to whatever boot
  trigger the runtime offers; until then the documented manual command is one
  script, not four hand-recreations. Even with (b) done, containers can never
  be *resumed* across a reboot (processes, shims and the bridge interface die
  with the kernel) — recreate, not start, is the correct restore primitive.

## 7. Open / unknown items (do not treat as decided)

- The exact nerdctl data-root knob (see §6) — needs one live check.
- Whether the runtime offers any VM boot hook (systemd unit, boot script,
  resume hook) — **unknown**; `/run/hatch/resume` is btrfs-backed and
  persists, but it is the host runtime's resume area, not a documented hook.
- Where nerdctl/IPAM lease state for the bridge network lives after a reboot
  (`/var/lib/cni` was not inspected in this pass) — the interface is kernel
  state either way, so this does not change the verdict.
- The exact `nerdctl run` command lines that created the 4 live containers —
  not in the repo; recoverable only from the recovery agent's history / shell
  log, if kept.

## 8. The restore: one manual command (built + proven 2026-12-26)

**There is NO automatic boot restore in this VM.** No boot hook exists in
this cell (systemd-nspawn, PID 1 systemd 255.4; `/etc` wiped on reboot;
user systemd blocked — no D-Bus system-bus socket; no cron/at;
`/run/hatch/resume` is data-only; host scripts never execute user files).
Do not claim otherwise anywhere. After every VM restart, run this ONE
command by hand:

```
~/workspace/projects/polymath-docker/restore.sh
```

**What it does** (`restore.sh`, top-level, lives in home so it survives
reboot): exports `NERDCTL_TOML` + `POLYMATH_HOME` + runtime bin on PATH;
starts the engine (`start-engine.sh`) and buildkitd (`start-buildkit.sh`,
both idempotent); runs `services/restore-all.sh` — xpra → nginx →
docker-demo → dashboard (dashboard last, it rebuilds from current
`dashboard/` source, never the stale Dec 23 image); then verifies each
service answers HTTP 200 with retries up to ~5 min each, prints PASS/FAIL
per service and a one-line summary, and exits non-zero if any fails.
Safe to run twice: engine/buildkit starters no-op when running, and every
`services/*.sh` removes any same-name container before recreating it.

**Proven 2026-12-26** (log `state/restore-test.log`): simulated wipe —
containerd stopped (SIGTERM ignored, needed SIGKILL), `rm -rf
/var/lib/nerdctl /etc/cni/net.d`, home state untouched — then ONLY
`bash restore.sh`, nothing else by hand. Result: all 4 services 200
(xpra :10000, nginx :80, docker-demo :3002, dashboard :8888/api/health)
in ~44 min. All 4 images were confirmed in the home content store
(`ctr -n moby images ls`) before the wipe, so a recreate was safe.

**Port change (2026-12-27):** docker-demo moved :3000 → :3002. :3000 is
the PodConnect Hub (live-hub, Caddy :8080/hub/ → 127.0.0.1:3000) and :3001
is the Pitch frontend — the demo must not fight production for a port.
server.js reads PORT (default 3002); services/docker-demo.sh passes
`-e PORT=3002`; restore.sh verifies :3002.

**Timing:** ~45 min on a loaded box is normal, mostly the dashboard
rebuild (~1146 s build + ~658 s unpack on a box at load ~9 with other
agents running GUI apps concurrently). The script says so in its output —
it has NOT hung. `prun restore` was NOT wired: adding a subcommand needs
a Rust rebuild + re-activation of the working prun 0.1.0, and `restore.sh`
alone is the deliverable.

**The NERDCTL_TOML trap:** `NERDCTL_TOML` must be exported in every shell
that runs nerdctl. Without it, `nerdctl ps` reads the default
`/var/lib/nerdctl` and shows an EMPTY table, and a toml-less invocation
recreates `/var/lib/nerdctl` as an empty skeleton (ignore it; the
authoritative state is `state/nerdctl/`).

**Bridge networking does NOT work in this sandbox** (scratch
`nerdctl run --network bridge` hung 240 s, rc=124 — no-CAP_NET_ADMIN
netns block). All 4 services use `--network host`, so the restore never
needs a bridge. Do not claim bridge works.

**No proxy credential is hardcoded anywhere:** docker-demo passes through
whatever proxy vars are set in the calling shell (they rotate).
