# Resources — what the build needs, and what is missing

## Already have (verified)

- **Laptop:** Node via nvm (v22/v24); Python (mini-server runs on it);
  17 GB free disk; cgroup v2 with all controllers; Tailscale + SSH :22;
  MCP link alive (15 tools).
- **VM:** Tailscale on his tailnet (100.116.95.51); balloon-pull tool
  (`~/workspace/tools/balloon-pull.py`) + watchdog service; the old Space
  Docker project (`docker-live-projects/`) with its tools, images
  (when the stack is restored) and documented workarounds.
- **Bundled engine binaries (verified 03:26, plain listing):**
  `docker-live-projects/tools/nerdctl` 32.6 MB (ELF 64-bit, statically
  linked Go), `nerdctl.tar.gz` 12.2 MB, `crun` 3.8 MB (ELF 64-bit,
  statically linked), `crun-nokeyring` + `runc-nokeyring` wrappers,
  `containerd-rootless.sh` + `containerd-rootless-setuptool.sh`,
  `docker-env-rebuild.sh`, `ensure.sh`, `oci-pull.py`, `egress-shim.py`,
  `tunnel-agent.py`, `docker-mini-server.py`. These live in
  `~/workspace`, so they survive VM restarts — the bundled-runtime
  pattern already exists; the new system adopts it as the standard.
- **Code:** fb-cli, PodConnect-Hub, gantry-cockpit and the other repos on
  GitHub (polymath-void / polymath-main); the pilot projects' manifests
  already declare their runtime requirements.
- **Access:** no new account needed. Self-built images, our own local
  registry — no Docker Hub account, no paid service.

## Missing — must exist before the VM build

1. **VM Docker stack restored.** Currently DOWN (nerdctl missing,
   containerd inactive, config missing — see `docs/vm-state.md`).
   Restore by fetching fresh static containerd + nerdctl + crun into
   `resources/runtime/` and starting the bundled engine (decisions
   #21/#22). Do NOT run `tools/ensure.sh` or copy binaries from
   `docker-live-projects/` — the safety gate (AGENT.md §8) forbids it
   without Shuvo's explicit go-ahead, which has not been given. Do not
   start the build on a dead stack.
2. **VM RAM pulled up.** Only 232 MB available at the 03:24 check.
   Run the balloon pull before any image build (target ≥ 2000 MB).
3. **Disk headroom on the VM for images.** Runtime images ~2.5–4 GB on
   disk; verify free space at build time (the 03:24 `df` output was the
   exec sandbox's overlay view, not a VM disk measurement — re-check
   with the real VM paths).
4. **Toolchain release tarballs** (Node, Python, Rust, Go, JDK) — pinned
   versions + checksums, from their official sources. Not downloaded yet;
   the build phase fetches them through the egress proxy (fresh token
   per shell, same rule as the old stack's image pulls).
5. **containerd binary in the workspace.** nerdctl and crun are already
   there as static binaries, but containerd was installed system-wide —
   which is why the restart wiped it. The build phase fetches a static
   containerd into the workspace next to them, so the engine is fully
   self-contained (see PLAN.md §14b).

## Missing — must exist before the laptop transfer

5. **Bundled engine on the laptop.** Update 2026-12-24 ~04:03 (master):
   superseded by decision #21 — the laptop gets the same containerd +
   nerdctl + crun engine, NO `apt install docker.io`. Not set up yet;
   the portability proof tests it. (Old note: `docker.io` 29.1.3 in apt,
   not installed, verified 03:22 — that path is history.)
6. **Transfer path VM → laptop.** Decided 2026-12-24 (decision #15):
   `docker save` tar over Tailscale (scp to 100.89.172.2, SSH :22
   listening), `docker load` on the laptop. Registry kept as future
   scope, not built now. Not tested yet — the portability proof tests it.
7. **Laptop disk headroom** for the transferred images (~4 GB) — 17 GB
   free now, re-check at transfer time.

## Not needed

- Docker Hub account, ghcr.io, paid registry, Render, ngrok, any
  third-party control plane (no Portainer — we build our own dashboard).
- New credentials or tokens. Nothing secret moves in this project.
