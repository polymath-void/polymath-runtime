# Polymath Runtime — Laptop 20x Low-Latency Performance Plan

Date: 2026-12-28
Host: `polymath-void` — Intel Core i5-2450M (2C/4T, 800–3100 MHz, 86°C high / 100°C crit), 7.7 GiB RAM, dual SATA SSDs (`sda5` `/` 88% full / 8.3 GB free, `sdb1` `/media/polymath/USRDATA` 53% full / 57 GB free), `cgroup2fs`, `bbr` + `fq_codel`.

## 1. Verified Bottlenecks (from 5-agent audit)
1. **Background `nerdctl stats --no-stream` hang (`dashboard/lib/analytics.mjs`):**
   - Lines 209–230 spawn one `nerdctl inspect` + one `nerdctl stats --no-stream <name>` per running container.
   - Rootless `cgroup2fs` stats call hung for 26+ min (`PID 9862`), burning 40.5% CPU, hammering `containerd` (18.8% CPU), and pushing Package temp to **92°C** (thermal throttling via `[idle_inject/*]`).
   - Killing `PID 9862` dropped Package temp from **92°C → 72°C** in 10s.
2. **Kernel swap & memory pressure:**
   - Currently `vm.swappiness = 60`, `vm.vfs_cache_pressure = 100`, using a 4 GB disk `/swapfile` with no `zram`.
3. **Heavy container startup (`podconnect-hub-run`):**
   - Runs `cp -a /src/. /app/ && mkdir -p /app/.tmp && cd /app && npm ci && npm run build && npm start` (`tsx server.ts`, ~611 MB RSS) on every restart.
4. **Software H.264 Xpra encoder (`polymath-xpra`):**
   - Runs `Xvfb` at `1600x1000x24` with `--encoding=h264 --opengl=no` on a 2-core Sandy Bridge CPU.
5. **Root disk headroom (`/` at 88%):**
   - Already pruned stale containers (`pixbuf-test`, `nginx-demo`, `google-chrome-stable-install`) and unused images (5.6 GB → 8.3 GB free). Heavy `containerd` state still sits on `/`.

## 2. Implementation Plan
- **P1 — Dashboard Telemetry (`/proc` primary, zero background `nerdctl stats`)** [DONE/IN-PROGRESS]
  - Patch `dashboard/lib/analytics.mjs` to skip background `nerdctl stats --no-stream` and use `/host/proc` directly (<5 ms per tick).
- **P2 — Kernel Memory Tuning (`sysctl`)** [DONE]
  - Set `vm.swappiness = 10` and `vm.vfs_cache_pressure = 50` in `/etc/sysctl.d/99-polymath-perf.conf`.
- **P3 — `podconnect-hub-run` Startup Optimization** [OPEN]
  - Skip `npm ci` when `node_modules` matches `package-lock.json` hash; switch from `tsx server.ts` to pre-built `node dist/server.js`.
- **P4 — `polymath-xpra` Encoder Tuning** [OPEN]
  - Lower resolution to `1280x720x24` and switch from software `h264` to `webp`/`jpeg` (or stop `polymath-xpra` when no GUI app is running).
- **P5 — Storage Hygiene** [PARTIAL]
  - Keep `/` below ~80% by relocating heavy `state/containerd` snapshots to `/media/polymath/USRDATA` (57 GB free) when convenient.

## 3. Already Completed Host Fixes
- Removed 3 stale test containers + pruned unused images (`/` 92% → 88%, 8.3 GB free).
- Enabled & persisted `net.ipv4.ip_forward = 1` (`/etc/sysctl.d/99-polymath-net.conf`).
- Synced `~/bin/prun` (`0.1.1`) → `/usr/bin/prun`.
- Terminated stuck `nerdctl stats` (`PID 9862`), Package temp 92°C → 72°C.
- Verified ApexFabric (`apexctl doctor: OK (74 files checked)`).
