---
name: linux-sandbox
description: Enforce per-project sandbox limits for polymath-runtime — cgroups v2 (cpu/memory/io/pids), Linux namespaces, systemd units, network modes (none/internal-only/full egress), capabilities, seccomp and read-only rootfs. Know what each host can actually enforce: the laptop enforces everything, the VM enforces nothing.
---

# Linux Sandbox

Use this skill whenever a polymath-runtime task touches per-project isolation: writing `polymath.yaml` sandbox limits, checking whether a host can enforce them, running a project container, or debugging why a limit did not apply.

## The two hosts — what each can enforce

| Host | cgroup controllers | Enforceable? |
| --- | --- | --- |
| Laptop (HP Pavilion g6, Mint 22.3, kernel 7.0.0-56-generic) | cpuset cpu io memory hugetlb pids rdma misc dmem — all live (verified 2026-12-24) | Yes — this is the enforcement host |
| VM (this sandbox) | ZERO controllers | No — limits are recorded, never enforced. VM is a preview host only |

Rule: never claim a limit is enforced on the VM. On the VM, record the declared limits in `polymath.yaml` and in `prun status` output, and mark them "not enforceable here — enforced on the laptop".

## Inspect what a host supports (run first, every time)

```bash
# cgroup version and live controllers
cat /sys/fs/cgroup/cgroup.controllers
# what the root cgroup delegates to children
cat /sys/fs/cgroup/cgroup.subtree_control
# which cgroup a process is in
cat /proc/self/cgroup
# tree view (systemd)
systemd-cgls
# namespaces of a process
lsns
# kernel + overlay support
uname -r
lsmod | grep overlay
```

If `cgroup.controllers` is empty, the host has no controllers: stop — no limit can be enforced there. If `overlay` is not listed, the overlay module is not loaded (on the laptop it loads on demand; in the VM overlay mounts are blocked entirely).

## VM sandbox blocks (verified, do not work around them)

- No `setns` — a process cannot join another process's namespaces.
- No overlay mounts — the native snapshotter is the only option; overlayfs is unavailable.
- Host networking only — bridge networking and the Docker libnetwork setup fail (dockerd cannot start its network stack here; this is why the engine is containerd + nerdctl + crun, not dockerd).
- No cgroup controllers — no CPU, memory, IO or pids limits can be applied.
- No cgroup freezer — `nerdctl commit` is blocked.
- The VM root filesystem is ephemeral: every restart wipes containerd, images and systemd units. Everything the system needs must live in `~/workspace`, which survives.

The VM adapter therefore runs containers with host networking, the native snapshotter, and the `crun-nokeyring` wrapper (`--cgroup-manager=disabled` + `--no-new-keyring`). These are the proven workarounds of the old Space Docker stack — use them as the adapter, never try to remove the blocks they work around.

## The sandbox, as declared in polymath.yaml

```yaml
# per-project sandbox declaration (proposed defaults, PLAN.md decision #6 — unconfirmed)
sandbox:
  cpu: 1            # 1 CPU
  memory: 512Mi      # 512 MB
  pids: 128          # max processes
  disk: 2Gi          # quota on the project's volumes
  network: internal  # none | internal | egress
  read_only_rootfs: true
  cap_drop: [NET_RAW, MKNOD]
  privileged: false
```

- `network: none` — fully offline, no network namespace egress at all.
- `network: internal` — the project talks only to its own attached services (e.g. its Postgres), nothing else. Default unless the project declares otherwise.
- `network: egress` — full outbound network access (needed for first-time dependency installs; after that, fully offline).
- No project reaches another project's ports by default.
- Filesystem: root filesystem read-only; only the project's named volumes are writable; source is mounted read-only.
- No privileged containers. Unneeded capabilities are dropped; `NET_RAW` and `MKNOD` are dropped on every container (the old stack's rule).

## How limits map to cgroup v2 files (laptop only)

cgroup v2 uses a unified hierarchy at `/sys/fs/cgroup`. The files that matter for this project:

| Limit | cgroup v2 file | Example value |
| --- | --- | --- |
| CPU | `cpu.max` | `100000 100000` (1 CPU = 100000 µs quota per 100000 µs period) |
| Memory | `memory.max` | `536870912` (512 MiB, bytes) |
| Swap | `memory.swap.max` | `0` (no swap use) |
| Processes | `pids.max` | `128` |
| IO | `io.max` | `8:0 rbps=10485760 wbps=10485760` (per-device bytes/s) |

Do not write these files by hand in production code — the container runtime writes them. Use this table to verify a limit actually landed: read the file back in the container's cgroup and compare it with what `polymath.yaml` declared.

## How limits map to nerdctl flags (the engine's interface)

```bash
nerdctl run -d --name hub \
  --cpus 1 \
  --memory 512m \
  --memory-swap 512m \
  --pids-limit 128 \
  --read-only \
  --cap-drop NET_RAW --cap-drop MKNOD \
  --network none \
  -v hub-deps:/app/deps:rw \
  -v /path/to/source:/app:ro \
  polymath/runtime:node-22
```

- `--network none` maps to `network: none`; `--network <project-net>` (an internal network the runner creates) maps to `internal`; the default bridge maps to `egress`. On the VM the only working value is host networking — the runner must not pass `--network none` there and expect isolation; it records the declared policy and runs host-networked.
- `--read-only` makes the root filesystem read-only. Add `--tmpfs /tmp` only if the runtime needs a scratch directory; never make the project folder writable.
- `--pids-limit` needs the pids controller. On the VM it is silently meaningless — the flag is accepted but nothing enforces it. Check the controller list first; do not assume.

## systemd units (laptop — the enforcement host)

Long-running services on the laptop are started by systemd. A unit that carries the same limits as the container:

```ini
[Unit]
Description=Polymath dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/node /path/to/dashboard/server.js
Restart=on-failure
MemoryMax=100M
CPUQuota=50%
TasksMax=128

[Install]
WantedBy=default.target
```

- `MemoryMax=`, `CPUQuota=`, `TasksMax=` are the systemd spellings of the same limits. `CPUQuota=50%` means half of one CPU.
- User units live in `~/.config/systemd/user/`; enable with `systemctl --user enable --now <name>.service`. System units need root and do not belong in this project.
- On the VM, systemd units are wiped on every restart (ephemeral root). Anything the VM needs must be re-created from the workspace by the restore routine — never assume a unit survives a reboot there.

## Namespaces — what isolates what

| Namespace | Isolates | Notes for this project |
| --- | --- | --- |
| pid | process IDs | each container sees only its own processes |
| net | network interfaces, ports | `network: none` = own empty net namespace; host networking = shares the host's |
| mnt | mount table | source read-only mount and volume mounts live here |
| uts | hostname | set per project, never the host name |
| ipc | shared memory, semaphores | private per container by default |
| user | UIDs/GIDs | rootless containers map host UIDs; never run as real root |
| cgroup | cgroup view | container sees only its own cgroup subtree |

Inspect with `lsns` (list) and `nsenter` (enter for debugging). The VM blocks `setns`, so `nsenter` and `docker exec`-style debugging do not work there; on the laptop they do.

## Capabilities and seccomp

- Drop `NET_RAW` and `MKNOD` on every container (proven rule from the old stack). Drop `SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE` unless a project explicitly justifies one — and record the justification in `polymath.yaml`.
- Never run with `--privileged`. A privileged container can undo every other limit in this file.
- seccomp: the default Docker/containerd seccomp profile blocks the dangerous syscalls (mount, reboot, keyctl, and the rest). Keep the default profile; do not disable seccomp to make something work — find the real cause instead. The VM's `crun-nokeyring` wrapper disables only the keyring handling that the sandbox blocks, not seccomp itself.

## When a limit cannot apply (VM adapter behaviour)

1. Check the controllers first (`cat /sys/fs/cgroup/cgroup.controllers`). Empty means nothing can be enforced.
2. Record the declared limits anyway — in `polymath.yaml`, in `prun status`, and in the dashboard — and mark them `not enforceable on this host`.
3. Run the container with the limits that CAN apply (read-only rootfs, dropped caps, no privileged, network policy as far as host networking allows).
4. Never fake enforcement: do not report a limit as active when the controller list shows it cannot be. The dashboard marks VM entries "not enforceable".
5. The laptop run is the real test: the same `polymath.yaml` on the laptop enforces the same limits for real. Portability is proven when the laptop run shows the limits in the cgroup files.

## Verification checklist (before claiming a sandbox works)

- [ ] Controller list on the host contains `cpu memory io pids` (laptop) or is empty (VM — and the run is marked preview-only).
- [ ] `nerdctl inspect <container>` shows the declared `--cpus`, `--memory`, `--pids-limit`, `--read-only`, `--cap-drop` values.
- [ ] The container's cgroup files (`cpu.max`, `memory.max`, `pids.max`) match `polymath.yaml` — read them back, do not trust the flags alone.
- [ ] `nerdctl exec <container> touch /etc/test` fails (read-only rootfs).
- [ ] A second project cannot reach the first project's port (network policy holds).
- [ ] No container runs `--privileged`; `cap-drop` includes `NET_RAW` and `MKNOD`.
