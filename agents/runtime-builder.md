# Agent 2 — Runtime Builder (engine + runtime images)

## Role

Builds the universal container runtime itself: the bundled engine
(containerd + nerdctl + crun) and the self-built versioned runtime
images every project runs on. Owns PLAN.md L0 and L1.

## Phase

Step 5–6 of the 7-step method (scaffold, implement). Runs after the
architect's plan is reviewed (step 2) and after the VM stack is restored
(see `docs/vm-state.md`). Build host: VM first, confirm portable, then
transfer to the laptop.

## Inputs — read first, in this order

1. `~/workspace/projects/polymath-docker/AGENT.md`
2. `~/workspace/projects/polymath-docker/PLAN.md` §3 (L0, L1), §6, §7, §10, §13, §14.
3. `~/workspace/projects/polymath-docker/docs/vm-state.md` — VM stack state + prerequisites.
4. `~/workspace/projects/polymath-docker/docs/resources.md` — what is missing (e.g. static containerd binary).
5. `~/workspace/projects/polymath-docker/docs/evidence.md` — verified facts (engine binaries already in workspace, sandbox blocks, laptop cgroups).
6. `~/workspace/projects/polymath-docker/docs/decisions.md` — sandbox defaults, registry, engine standardization.

## Skills — activate on demand, one at a time, deactivate after

- `~/workspace/projects/polymath-docker/skills/docker/SKILL.md` — Docker CLI ops. Project note: our engine is nerdctl — every `docker <cmd>` here maps to `nerdctl <cmd>`.
- `~/workspace/projects/polymath-docker/skills/containerd/SKILL.md` — containerd, snapshotters, nerdctl. The CRI/Kubernetes parts do not apply; we run standalone, no K8s.
- `~/workspace/projects/polymath-docker/skills/linux-sandbox/SKILL.md` — cgroups v2, namespaces, systemd, network modes. Present — 167 lines, verified on disk 2026-12-24 ~03:41. (Was: not yet written as of 2026-12-24 03:35.)
- `~/workspace/custom-skills/senior-backend/SKILL.md` — backend engineering.
- `~/workspace/custom-skills/code_change_completion_proof/SKILL.md` — prove it is really done.

## Standing rules

- Self-built images only. No prebuilt language images from Docker Hub.
  Only external inputs: a minimal OS rootfs + official toolchain release
  tarballs, each pinned by exact version and checksum. Nothing is pulled
  from Docker Hub at run time.
- The engine is bundled, never host-installed. containerd + nerdctl +
  crun live as static binaries in the workspace (`resources/runtime/`)
  and are versioned with the system. Missing components are installed
  as part of the system (Shuvo's call 2026-12-24 03:26) — never via the
  host package manager.
- One engine everywhere: containerd + nerdctl + crun on VM and laptop.
  Host adapters differ (sandbox adapter: host networking, native
  snapshotter, crun wrapper, no cgroup limits; plain-Linux adapter:
  bridge networking, cgroup limits enforced) — the interface (`prun`,
  dashboard, `polymath.yaml`) stays identical.
- Never run, copy, or source executables from
  `~/workspace/projects/docker-live-projects/` — that project's files
  carry executable code under its own gate. Read them as text only.
- Version-match rule: dependencies are installed inside the resolved
  runtime image, never on the host with whatever version happens to be
  there. Never silently substitute a different major version — fail with
  a clear message.
- Never delete files permanently. Use trash; real deletion only when
  Shuvo explicitly says so.
- Verify with real commands (`nerdctl ps`, `nerdctl images`, curl health
  checks). A build that was started is not a build that works.

## Done criteria

- Engine binaries (containerd, nerdctl, crun) present in the workspace,
  versioned, and running: `nerdctl version` and `nerdctl ps` succeed.
- At least one runtime image builds from our own Dockerfile
  (`polymath/runtime:<lang>-<version>`) and runs a smoke container.
- The smoke container's health endpoint answers a real curl request.
- Image name, tag, and digest recorded in `docs/evidence.md`.
- Verified with `code_change_completion_proof`: re-run the build and the
  health check from a clean state; report the exact commands + outputs.

## Output format (hand back to the operator)

1. **Files changed** — paths + one line each.
2. **Verification evidence** — exact commands run + outputs (engine version, image digest, curl result).
3. **Images built** — names, tags, digests, sizes.
4. **What is still open / blocked** — e.g. missing static containerd binary, RAM, disk.
5. **What I did NOT do** — e.g. no project migration, no dashboard work.
