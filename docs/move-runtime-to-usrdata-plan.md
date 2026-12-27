# Move Plan: Polymath Runtime → USRDATA/Polymath

**Date:** 2026-12-27 ~05:07 +06 (Shuvo's order: "Okay tui move er plan kor")
**Goal:** Free space on laptop root `/` (3.5G free, 96% full) by moving the runtime's bulk to USRDATA (60G free), so the runtime has headroom for builds.
**Sequencing:** This move starts AFTER the VM→laptop sync coordinator finishes AND Shuvo live-tests the new dashboard. Do not start it while the transfer verification is still running.

## 1. The hard constraint (verified live, 2026-12-27 ~05:05)

USRDATA (`/dev/sdb1`, SATA internal disk, auto-mounted via fstab `nofail`) is **vfat (FAT32)** — confirmed by `df -T` and by two failures on 2026-12-24 (MOVE1/MOVE2 logs):
- **4 GB max file size** — the 5.7 GB Qwen 14B model failed to copy ("File too large").
- **No symlinks, no Unix sockets, no special files** — a char device failed ("Operation not permitted"); `images/base/rootfs/` contains symlinks (verified live).

**Consequence: the containerd state (19G) CANNOT move to USRDATA.** It needs symlinks, Unix sockets and permissions, which vfat cannot provide. It must stay on a Linux filesystem (ext4).

What else is ext4 on the laptop:
- `/` (sda5, ext4, 73G, 3.5G free) — current location.
- `/media/polymath/workspace` (sda2, ext4, 44G, 9.5G free) — 19G containerd store does NOT fit here without pruning first.

## 2. What moves, what stays

**Moves to `/media/polymath/USRDATA/Polymath/` (regular files only — verified: no file > 4GB, no symlinks, no special files in these dirs):**

| Dir | Size | Note |
|---|---|---|
| dashboard | 24M | Source. Running container uses the built image, so moving the source does not affect the running dashboard until the next rebuild. |
| apps | 380M | Re-verify no symlinks/special files at move time (the live check found symlinks only under images/base/rootfs, but confirm per-dir before copying). |
| resources | 681M | |
| packaging | 154M | |
| prun | 97M | Source. The installed `prun` binary (`/usr/bin/prun`, `~/bin/prun`) is separate and is NOT moved. |
| repos, docs, skills, examples | ~5M | |

Total movable: ~1.3–2G freed on `/`.

**Stays on `/` (ext4):**
- `state/containerd` (19G) — cannot go on vfat. This is the bulk of the runtime.
- `state/buildkit` (1.6M), `state/cni` (4K) — tiny, stay with containerd.
- `images/base/rootfs/` — contains symlinks, cannot go on vfat. (The rest of `images/` moves only if it passes the per-dir check; if any part fails the check, it stays.)
- `~/models/qwen2.5-coder-14b-instruct-q2_k.gguf` (5.7G) — already proven it cannot go on vfat (> 4GB). Not part of this move.

## 3. Phases

### Phase 0 — Verify + inventory (no changes, ~10 min)
- Confirm USRDATA is mounted and has ~60G free (`df -h /media/polymath/USRDATA`).
- Confirm the sync coordinator has finished and the new dashboard is live on the laptop (`:8888` → 200, Settings/Analytics/O-L1/O-L2/O-L3 verified).
- Confirm the source is backed up BEFORE any move: the VM repo (`~/workspace/projects/polymath-docker`) and GitHub (`polymath-void/polymath-runtime`, `vm` branch) must have the same source. The laptop copy must never be the only copy — if the VM/GitHub copy is behind, sync the laptop's local changes back first. This is what makes the move safe: even if USRDATA fails, the code is recoverable from the VM/GitHub.
- Take the containerd image inventory (`nerdctl --namespace moby images`): which images are running vs unused. This decides what the prune can remove.
- Per-dir pre-move check for each movable dir: no file > 4GB, no symlinks, no special files (`find <dir> -type f -size +4G`, `-type l`, `! -type f ! -type d ! -type l`). Any dir that fails the check stays on `/`.
- Record `/` free space before (baseline: 3.5G).

### Phase 1 — Prune containerd (on `/`, ~10 min)
- Remove unused images and build cache only. Keep every image that is running (dashboard, xpra, Hub, all app images) and the base images they are built from.
- Use `nerdctl system prune` / explicit `nerdctl rmi` of unused images (from the Phase 0 inventory — never prune blind).
- Verify the stack still runs after the prune (`:8888`, `:3000`, xpra).
- Measure `/` free space after. This is the biggest single win available on `/` (the "safe prune possible" noted earlier).

### Phase 2 — Move the static parts as a git repo (~20 min)
The laptop's `~/polymath-runtime` is NOT a git repo (no `.git` dir — verified live 2026-12-27 ~05:19). A plain `cp -r` would leave USRDATA with an untracked copy and no sync. So the move sets up a proper git repo on USRDATA instead:
1. Clone `polymath-runtime` from GitHub to `/media/polymath/USRDATA/Polymath` (this creates the `.git` dir and the baseline). Use the branch the laptop is running (the sync used commit `c021237` for server.mjs — confirm the branch before cloning).
2. Set `core.fileMode=false` in the new repo (`git -C /media/polymath/USRDATA/Polymath config core.fileMode false`) — vfat cannot store the Unix executable bit, so without this git reports every file as modified.
3. For each movable dir, in this order (smallest risk first): `repos/docs` → `dashboard` → `prun` → `packaging` → `resources` → `apps` → `images` (minus `base/rootfs`). Per dir, the MOVE2/MOVE3 pattern (proven Dec 24), but overlaying onto the clone so laptop-local modifications are preserved (not lost to a fresh clone):
   1. `rsync -a ~/polymath-runtime/<dir>/ /media/polymath/USRDATA/Polymath/<dir>/` (laptop wins — local modifications are kept).
   2. Verify: file count + total size match, sha256 spot-check a few files.
   3. Only then: `rm -rf ~/polymath-runtime/<dir>` and `ln -s /media/polymath/USRDATA/Polymath/<dir> ~/polymath-runtime/<dir>`.
   4. Confirm the symlink resolves and the content is readable.
4. After all dirs: `git -C /media/polymath/USRDATA/Polymath status --short` must show ONLY the real laptop-local modifications (a short list), not every file. If it shows every file as modified, the `core.fileMode=false` step was missed or the overlay went wrong — stop and fix it before proceeding.
5. If any step fails, stop that dir's move and leave the original in place. Do not force it.
- Git operations (pull, push, status, commit) are done in `/media/polymath/USRDATA/Polymath`. The laptop reads the source through the symlinks. The non-repo dirs (`state/`, `images/`) stay as real dirs on `/` and are not part of the repo.

### Phase 3 — Verify the stack (~10 min)
- Dashboard `:8888` → 200, Settings panel, Analytics, O-L1/O-L2/O-L3 (same checks as the transfer verification).
- xpra `:100`, Hub `:3000`, `prun --version`.
- Confirm a dashboard rebuild still works from the symlinked source (build the image again or verify the Dockerfile COPY resolves through the symlink). If the build cannot follow the symlink, the dashboard source move is reverted (copy back from USRDATA).
- Measure `/` free space after. Record the before/after.

### Phase 4 — Reassess
- If `/` is now comfortable (prune + ~2G moved), the move is done. Monitor.
- If `/` is still tight, the next options (each needs Shuvo's call, none is automatic):
  - Move the containerd state to `/media/polymath/workspace` (sda2, ext4) — only if it fits after the prune, and only with a full stop/move/restart of the stack.
  - Deeper prune (remove old base images / build cache more aggressively).
  - Accept the current layout and watch disk usage.

## 4. Rollback

- Each moved dir is COPIED to USRDATA and verified BEFORE the original is removed. The USRDATA copy is the backup. To roll back one dir: delete the symlink and `cp -r` the dir back from USRDATA to `~/polymath-runtime/`.
- The containerd state is never moved, so the running containers are unaffected by the static moves.
- The dashboard image has a rollback tag (`polymath/dashboard:pre-sync-20261227`) from the transfer.
- If the stack breaks after a move, restore that dir from USRDATA first, then re-check. Do not delete the USRDATA copy until the stack has been verified healthy.

## 5. What NOT to do

- Do NOT reformat USRDATA (would destroy 61G: Downloads, models, firmware, phone-backups).
- Do NOT put the containerd state on vfat (no sockets/symlinks — containerd will fail).
- Do NOT move `images/base/rootfs/` to vfat (has symlinks).
- Do NOT move the 14B model (5.7G > 4GB limit, already proven).
- Do NOT move while the sync coordinator is still verifying the transfer.
- Do NOT prune blind (always from the Phase 0 image inventory; never remove a running image).

## 6. Estimates

- Total ~30–45 min (Phase 0 ~10, Phase 1 ~10, Phase 2 ~15, Phase 3 ~10).
- Expected: prune (unknown until inventoried — likely several GB) + ~1.3–2G from the static move.
- The 19G containerd store stays on `/`. This plan does NOT give the runtime 60G of headroom for images — it frees `/` by pruning and by moving the static ~2G. Full relocation of the image store to USRDATA is impossible on vfat; it would need a reformat (destructive, not approved) or a different disk.
