# Laptop adapter — Polymath Runtime engine on Shuvo's laptop

Host: Linux Mint 22.3, 4 CPU, 7.7 GiB RAM, user `polymath` (uid 1000).
The engine (containerd 2.4.4 + nerdctl 2.4.4 + crun 1.32 + CNI 1.10.0 +
buildkit v0.35.2) is the same bundled engine as the VM (decision #21);
only this adapter differs (PLAN.md §13d, §14a).

## How it runs (rootless, no sudo)

- `extract-engine.sh` — one-time install of the binaries into
  `resources/runtime/{bin,cni/bin}` from the verified tarballs.
  `runc` is a symlink to **`crun-laptop`** (a thin wrapper that only
  rewrites the devpts mount gid 5 -> 0 in the OCI spec — see below),
  which execs plain crun. The VM's `crun-nokeyring` wrapper is
  sandbox-only and does NOT apply here.
- `start-engine.sh` — starts containerd **inside a user namespace**
  with a MULTI-ID mapping (`unshare --user --map-user=0
  --map-users=1:100000:65535 --map-group=0
  --map-groups=1:100000:65535 --mount --fork`, inner 0 -> outer 1000,
  inner 1..65535 -> subuids 100000..) via newuidmap/newgidmap
  (`uidmap` package; /etc/subuid + /etc/subgid hold
  `polymath:100000:65536`). A single-id mapping (`unshare -Urm`) is
  NOT enough: image layers carry system uids/gids (0:42 shadow, 0:50
  staff, 1000:1000 polymath home) and lchown to an unmapped id fails
  with EINVAL (found 2026-12-25 01:45, base image build). Probes
  2026-12-24 verified: userns works, overlayfs mount inside a userns
  works, cgroup v2 controllers (cpu, memory, io, pids, ...) are live.
  The upstream `containerd-rootless-setuptool.sh` (shipped in the
  nerdctl tarball) is NOT used. Containers run as the mapped user;
  container uid 1000 maps to outer uid 101000 (files written by a
  container as polymath appear on the host as 101000 — standard
  rootless tradeoff).
- The socket lives at the standard rootless location
  (`$XDG_RUNTIME_DIR/containerd-rootless/containerd.sock`, i.e.
  `/run/user/1000/containerd-rootless/containerd.sock`) — nerdctl
  running as a non-root user is in rootless mode and looks for the
  daemon ONLY there; it ignores `--address`/`CONTAINERD_ADDRESS`
  otherwise (verified 2026-12-25). The runtime dir is tmpfs; the socket
  is recreated at every start. The pidfile/log/config stay in the state
  dir. Addresses are BARE paths (no `unix://` prefix — ctr, same client
  library, stats the raw address string and fails on it).
- `start-buildkit.sh` — buildkitd runs INSIDE containerd's user+mount
  namespaces via `nsenter -t <containerd-pid> -U -m` (NOT in its own
  unshare). The worker mounts the image snapshot (overlay) in ITS
  mount ns to serve as the RUN-step container's rootfs; mounts are
  per-namespace, so in a SEPARATE mount ns the shim/containerd sees
  only the underlying EMPTY directory and every RUN step failed with
  "executable file `/bin/sh` not found" (found 2026-12-25 ~02:06).
  Sharing containerd's mount ns makes the worker's overlay mounts
  visible to the shim. Containerd worker, snapshotter overlayfs, OCI
  worker off. The PIDFILE holds buildkitd's own pid (nsenter execs it).
  `nerdctl.sh` also exports
  `BUILDKIT_HOST="unix://$PROJECT/state/buildkit/buildkitd.sock"`
  (only `nerdctl build` reads it; `buildkit_host` is NOT a valid
  nerdctl.toml 2.4.4 field — strict mode rejects it).
- `stop-engine.sh` / `stop-buildkit.sh` — stop by pidfile. Stop running
  containers first; killing containerd with live containers orphans them.

## What differs from the VM adapter

| | VM (sandbox-vm) | Laptop (this adapter) |
|---|---|---|
| containerd user | root | polymath in a userns (`unshare -Urm`) |
| snapshotter | native (no mounts allowed) | overlayfs (probe passed) |
| OCI runtime | crun-nokeyring wrapper | crun-laptop wrapper (devpts gid only) -> plain crun |
| cgroup limits | recorded, NOT enforced | enforced (controllers live; containers need `--cgroup-parent` under the session cgroup — see below) |
| socket | /run/containerd/containerd.sock | /run/containerd/containerd.sock inside the daemon mount ns (bind of the state dir); nerdctl finds it via `child_pid` + `/proc/<pid>/root` |
| network | host (sandbox blocks bridges) | host for v1 (see below) |

## Rootless quirks found on the laptop (2026-12-25)

- **nerdctl rootless nsenter**: nerdctl outside a userns is in rootless
  mode and nsenters the daemon's net ns for ps/images/pull/info — EPERM
  for a non-root user. Fix: `nerdctl.sh` runs nerdctl inside a userns
  (via `enter-userns.sh`), where it is uid 0 and skips the nsenter.
- **Socket location**: nerdctl (rootless) ignores `--address` /
  `CONTAINERD_ADDRESS` and looks only at the rootless socket; it also
  reads `child_pid` to find the daemon. Fix: socket at the standard
  rootless path via the bind-mount in `enter-userns.sh`, plus
  `child_pid` written by `start-engine.sh`. Addresses are BARE paths
  (no `unix://` — ctr stats the raw string and fails on it).
- **DNS in the userns**: `enter-userns.sh` over-mounts /run with a
  tmpfs, which hides `/run/systemd/resolve/` and dangles
  /etc/resolv.conf. Fix: the script saves resolv.conf first and
  restores it onto the tmpfs.
- **Cgroup parent**: the daemon cannot create `/sys/fs/cgroup/moby`
  (top level is root-owned). Containers must pass `--cgroup-parent`
  under the session cgroup (which the user owns). prun must set this
  for every run (see the prun build step); the session cgroup path is
  dynamic (it is the MCP service's cgroup), so prun should derive it
  from `/proc/self/cgroup` at run time, not hardcode it.
- **devpts gid**: containerd's OCI spec mounts devpts with `gid=5`
  (tty), unmapped in a single-id userns -> EINVAL. Fix: `crun-laptop`
  rewrites gid 5 -> 0 in the bundle config.json on create/run. NOTE:
  under the multi-id mapping (2026-12-25 ~01:48) gid 5 IS mappable,
  so this workaround may now be unnecessary — not yet removed/tested;
  test before removing.
- **OCI hooks need /etc/cni**: nerdctl's createRuntime hook mkdirs
  /etc/cni (the default CNI conf dir) and fails "permission denied"
  (the hook runs as polymath-in-userns). `cni_conf_dir` is NOT a valid
  nerdctl.toml 2.4.4 field (strict mode rejects it). Fix (sudo,
  one-time, 2026-12-25 01:21): `mkdir -p /etc/cni/net.d &&
  chown -R polymath:polymath /etc/cni`. v1 is host networking — the
  dir only needs to exist for the hook.
- **buildkitd needs a userns + must share containerd's mount ns**:
  run as a plain non-root user it refuses ("rootless mode requires to
  be executed as the mapped root in a user namespace"). It also needs
  a MULTI-ID mapping (single-id `unshare -Urm` fails lchown on layer
  uids/gids, 2026-12-25 01:45). Fix: `start-buildkit.sh` runs it via
  `nsenter -t <containerd-pid> -U -m` into containerd's user+mount
  namespaces (see above — the mount-ns sharing is what makes RUN
  steps work). Its --containerd-worker-addr is the STATE-dir socket
  ($PROJECT/state/containerd/containerd.sock, bare) — the runtime-dir
  path holds only child_pid, not the socket.

## Rootfs (step 4) + images (step 5) — COMPLETE 2026-12-25
- **debootstrap is NOT installed on the laptop** (earlier probe was
  wrong; `dpkg -l` + `apt-cache policy` confirm Installed: none).
  Do NOT assume it is there.
- **fakeroot IS installed and works** (`fakeroot sh -c id` -> uid 0).
  The VM's G9 approach is reproduced WITHOUT debootstrap: download the
  92 .debs from deb.debian.org (exact versions in
  images/base/packages.txt, sha256-verified), extract each with
  `dpkg-deb -x` under fakeroot, merge the usrmerge dirs (recursive
  merge_dir — a flat merge falsely aborts on shared subdirs), run the
  Debian config steps in a userns chroot (ldconfig,
  update-ca-certificates, passwd/group from base-passwd masters,
  polymath user uid 1000), tar under fakeroot. **rootfs.tar BUILT
  2026-12-25 ~01:42: 130,211,840 bytes, sha256
  `cdde34517acb9c996c38ef58acac84bee3f1b32d8067553b343cc0336d916289`.**
  Two build bugs fixed: (1) the usrmerge flat-conflict false positive;
  (2) a missing /etc/ca-certificates.conf left 0 CA certs (the conf
  is now generated in the build; 142 added -> 285 entries).
  The laptop base is PROPER (gen-dpkg-db.py generates a full
  /var/lib/dpkg/status + info/*.list: `dpkg -l` lists 92 packages,
  vs 0 on the VM's broken base) and adds
  /etc/apt/sources.list.d/debian.sources (DEB822, bookworm +
  bookworm-updates + bookworm-security) — a deliberate divergence
  from the VM base, flagged for MASTER review.
- **Images built + verified 2026-12-25 ~01:52–02:15** (probe container
  each, --network host --cgroup-parent <session cgroup>, USER
  polymath): base-bookworm a3c1b090f950 (dpkg -l = 92, CA certs 285,
  debian_version 12.15); node-22 + node-22.24.0 39c68be6035f
  (node v22.24.0, npm 10.9.9); rust-1.82.0 305a29a60133 (cargo/rustc
  1.82.0, gcc 12.2.0); rust-1.99.1 008afca75031 (cargo/rustc 1.99.1,
  gcc 12.2.0). **Rust uses images/rust/Dockerfile.laptop (apt-based
  gcc), NOT the VM's vendored gcc-debs Dockerfile** — the 50 vendored
  .debs (56 MB) were not in the transfer package and cannot move via
  MCP; apt works because the laptop base has a proper dpkg status +
  apt sources (proven: apt reaches deb.debian.org from build
  containers). A divergence from the VM, flagged for MASTER review.
  All run as uid 1000 successfully.

- **Bridge networking**: needs rootlesskit + slirp4netns, NOT in the
  bundled engine. v1 is host networking only. Adding a bridge is a
  separate decision (fetch + bundle the two extra binaries).
- **Subuid/subgid**: `/etc/subuid` + `/etc/subgid` hold
  `polymath:100000:65536` (the old "EMPTY" note was stale — corrected
  2026-12-25 ~01:48). The multi-id mapping uses them (newuidmap/
  newgidmap via the `uidmap` package, installed via sudo apt
  2026-12-25 ~01:48). The PROPER fix for the devpts gid is now in
  place (gid 5 is mappable under multi-id); `crun-laptop` (gid 5 -> 0
  rewrite) is kept until it is tested whether it can be removed.
- **Disk space: only 4.9 GB free on / (94% used) as of 2026-12-25
  ~02:15** (containerd root 9.1G, images/ 1.1G). Check free space
  before building the dashboard + Hub; prune unneeded snapshots/
  images if needed (do NOT delete the toolchain tarballs or
  rootfs.tar without a decision).
- **prun socket + cgroup parent**: prun must be told the laptop socket
  (`$XDG_RUNTIME_DIR/containerd-rootless/containerd.sock` for the
  daemon's own view; nerdctl goes through `nerdctl.sh`) AND must pass
  `--cgroup-parent` under the session cgroup for every run (derived
  from `/proc/self/cgroup` at run time — the session path is dynamic).
  See the prun build step; do not hardcode the VM path or the session
  path.

## Layout (same shape as sandbox-vm)

```
engine/adapters/laptop/
  extract-engine.sh      one-time binary install (idempotent)
  start-engine.sh        containerd in a multi-id userns + env.sh +
                         config gen (also writes child_pid)
  stop-engine.sh
  start-buildkit.sh      buildkitd via nsenter into containerd's
                         user+mount namespaces (shared mount ns is
                         what makes RUN steps work)
  stop-buildkit.sh
  enter-userns.sh        mount-ns setup: /run tmpfs + bind state dir
                         to /run/containerd + restore DNS
  nerdctl.sh             run nerdctl inside a userns (avoids the
                         rootless nsenter EPERM); prun must use this
  crun-laptop            crun wrapper: devpts gid 5 -> 0 only
  containerd-config.toml TEMPLATE (__POLYMATH_STATE__ / __POLYMATH_CNI__
                         placeholders; start-engine.sh generates the
                         effective config into state/containerd/)
  nerdctl.toml           namespace moby, overlayfs, cgroupfs
  README.md              this file
```
