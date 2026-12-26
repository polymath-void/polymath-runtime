# F1 Fix Report — dashboard container mounts + PRUN_BIN

Date: 2026-12-25 ~13:06 +06. Shuvo's order: "Hya, F1 fix kor."
Status: **F1 mounts FIXED and verified as far as the VM sandbox allows.** The remaining
blocker is the VM sandbox itself, not the dashboard. See §4.

## 1. What F1 was

The dashboard container could not execute its main verbs (lifecycle, prune, exec).
Root causes (from gui-build-report.md §F1):
- prun was not mounted at all; server.mjs defaults `PRUN_BIN` to `~/bin/prun`
  (`/root/bin/prun` in the container), which did not exist → lifecycle 409.
- nerdctl/prun inside the container resolve REAL host paths
  (`/home/hatch/workspace/...`, `/var/lib/nerdctl/...`) that were not mounted
  at those locations → `stat .../snapshots/1: no such file or directory`,
  `cannot stat /var/lib/nerdctl/.../resolv.conf`, volume-remove "not found".

## 2. The fix (dashboard/start-dashboard.sh, --container only)

Added to the `nerdctl run` command:
- `-v "$HOME/workspace/projects:/home/hatch/workspace/projects"` — the whole
  projects tree at its IDENTICAL host path (covers project folders, the
  polymath-docker project dir, and the containerd state under it).
- `-v /var/lib/nerdctl:/var/lib/nerdctl` — nerdctl's data root at its
  identical host path (host nerdctl creates/uses it; verified it exists).
- `-v "$HOME/bin/prun:/usr/local/bin/prun:ro"` + `-e PRUN_BIN=/usr/local/bin/prun`.
- Existing mounts/env kept (POLYMATH_HOME, PROJECTS_DIR, PATH_PREFIX_MAP,
  NERDCTL_BIN, NERDCTL_TOML) so the server's logical paths still work.

Two dead ends hit and fixed during the work (per #29, error recovery):
- Mounting prun at `/opt/engine/bin/prun` FAILED at container creation
  ("No such file or directory") because `/opt/engine` is itself a read-only
  mount — a file mount inside it cannot be created. Moved to `/usr/local/bin/prun`.
- `network: host` in the probe yaml FAILED (VM prun 0.1.0 is stale — it only
  knows `none`/`internal-only`/`full`; the `host` variant is laptop-only so
  far, BLOCKED-1). Probe yaml changed to `network: full`. (The glibc
  "weak version GLIBC_2.39 not found" line is a WARNING — prun still runs.)

## 3. Verification (all on the VM, live)

- Engine restarted (it was down after a VM restart); balloon pulled
  (Available 443 MB → 6,588 MB); containerd v2.4.4 + buildkitd up.
- Dashboard container restarted with the new mounts: health 200,
  `containerd_running: true`, `nerdctl_ok: true`, server v2.4.4.
- Scratch probe project `examples/f1-probe/` created (node, `node --version`)
  and registered via `POST /api/projects`.
- `POST /api/projects/f1-probe/run` returns **200 + a queued job — NOT 409**.
  prun IS found and runs inside the container. Jobs `my2n6r6uxsemvc`,
  `my2n7gfqa7gzev`, `my2nd1ujvrh2fq` all enqueued and executed prun.
- The jobs then fail at the NEXT step (see §4) — the 409 / path errors are gone.

## 4. Remaining blocker: the VM sandbox, not the dashboard

The probe jobs fail at nested container creation:
`failed to mount {Type:bind Source:.../state/containerd/root/.../snapshots/282 ...}
on "/tmp/initial...": operation not permitted`.

The dashboard container (even as root) cannot perform the mount() calls that
nested container creation needs — the VM sandbox blocks them. Evidence it is
the sandbox, not the dashboard:
- `--privileged` was tried and made it WORSE: the container then fails to
  start at all (`mount sysfs to sys: Operation not permitted`). Reverted.
- Same class as the known sandbox blocks: `--network none` SIOCSIFFLAGS,
  `nerdctl exec` setns blocked (F2).
- The same lifecycle works from host node (verified earlier, exit 0) and
  will work on the laptop (no sandbox restrictions there).

## 5. What this means for the review gate (#25)

- F1 (mounts + PRUN_BIN) is FIXED and verified as far as this VM allows.
- The container-hosted dashboard on THIS VM is read/config-only for
  lifecycle verbs (reads, config, env, image ops all work in-container).
  Full lifecycle via the container needs the laptop (no sandbox) or
  host-node mode (`--dev`) on the VM.
- Recommendation: mark F1 fixed; activate the container-hosted dashboard
  for monitoring/config, and verify full lifecycle on the laptop after
  transfer. Do NOT mark the GUI "fully verified" on the VM alone.
- Follow-ups (not blocking): sync VM prun with the laptop prun (BLOCKED-1:
  `host` network + `restart` missing in VM prun); the glibc weak-version
  warning (rebuild prun against bookworm glibc, or static musl, for a
  container-native binary).

---

## 6. UPDATE — THE REAL FIX (2026-12-25 ~13:42, Shuvo: "Analysis kore real fix ber kor")

The §4 "sandbox limit" conclusion was WRONG. Deep analysis (diagnostics +
web research) found the real fix is a chain of FOUR path/capability gaps, all
fixed and verified. The container-hosted dashboard NOW runs full lifecycle
on the VM.

### The analysis

- TEST 1c proved bind mounts are blocked inside a plain container on this VM
  sandbox, even as root (MOUNT_FAILED). Web research confirms the pattern:
  nested mounts fail with "operation not permitted" in restricted
  environments (LXC, OrbStack, sandboxes); the standard fixes are
  --privileged, fuse-overlayfs, native snapshotter, vfs. We already use
  native. --privileged was tried and broke container creation (sysfs mount).
- The failing mount is done by the nerdctl CLIENT inside the dashboard
  container (not by host containerd) — proven because host nerdctl works
  while container nerdctl fails at the same step, and because a thin `ctr`
  client could talk to containerd from inside a container without a mount
  error at the API level.
- nerdctl's official docs say to run it inside Docker with --privileged.
  That fails here, but the MINIMAL capability is what matters, not full
  privileged.

### The four fixes (all in start-dashboard.sh + server.mjs)

1. **F1 mounts** (already in §2): identical host paths + prun + PRUN_BIN.
2. **`--cap-add SYS_ADMIN`** (start-dashboard.sh): the minimal capability
   for mount(). Proven by direct test — a bind mount inside a container
   with it returns MOUNT_OK (without it: MOUNT_FAILED). Unlike
   --privileged, it does NOT trigger the sysfs mount that breaks creation.
3. **`/opt/polymath-runtime` symlink on the host** (`/opt/polymath-runtime`
   → `/home/hatch/workspace/projects/polymath-docker`): the containerd shim
   (on the host) tried to exec nerdctl at the container-local path
   `/opt/polymath-runtime/resources/runtime/bin/nerdctl`, which did not
   exist on the host. The symlink makes the container path resolve on the
   host too. (Host-side path shim; document it — it must survive VM restarts.)
4. **Host path for job folders** (server.mjs, the code fix): the 4 lifecycle
   job enqueues passed `hostPath(found.folder)` — the container-local path
   `/workspace/projects/...`. The shim (host) stats that path and it does
   not exist on the host. Changed to pass `found.folder` (the host path).
   The identical-path mount makes the host path valid inside the container
   too, so prun can use it on both sides. hostPath() is still used for
   server-side file reads, where the container path is correct.

### Final verification (live, 2026-12-25 ~13:42)

- Dashboard image rebuilt with the server.mjs fix (3918d2437fd1, 187s).
- `POST /api/projects/f1-probe/run` → job `my2ol2zbbpafm8`, folder now the
  HOST path `/home/hatch/workspace/projects/polymath-docker/examples/f1-probe`.
- Job: **done, exit 0** (90s). Container `f1-probe-run` created
  (1edeffc6a997), ran `node --version` → **`v22.24.0`**, Exited (0).
  Probe container removed after verification.
- The container-hosted dashboard on the VM now does FULL lifecycle.
  Review gate #25: the GUI is ready to activate as the container-hosted
  service. The §5 recommendation is superseded by this verification.
- Remaining follow-ups (not blocking): sync VM prun with laptop prun
  (BLOCKED-1: `host` network + `restart` missing in VM prun); the glibc
  weak-version warning (container-native prun build); the /opt symlink is
  host state — record it so a VM rebuild restores it.
