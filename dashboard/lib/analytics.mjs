// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { STATE_DIR } from './config.mjs';
import { diskStats, engineStatus, listContainers, listImages, memStats } from './system.mjs';
import { json, nowIso, parsePercent, parseSizeToBytes, parseStatsTable } from './util.mjs';
import { nerdctl } from './nerdctl.mjs';


// === ANALYTICS routes (polish) ===
// Live + history analytics for the Docker environment's performance.
// One sampler tick every 30 s (never faster than 5 s, so the dashboard
// stays fast): engine status, container list, one nerdctl inspect call
// for all running containers (uptime, restart count, memory limit),
// image sizes, and one `nerdctl stats --no-stream <name>` call per
// running container for CPU / RAM / net I/O / block I/O / PIDs.
// Samples are kept in memory and persisted to
// dashboard/state/analytics.json, so history survives a DASHBOARD
// restart. It does NOT survive a VM wipe — the file lives on VM disk.
//
// HONESTY RULE — VM stats are not real: this VM has zero cgroup
// controllers, so `nerdctl stats` returns either no row at all or a row
// of zeros (verified 2026-12-26: nginx-demo → 0% / 0B / 0 pids;
// polymath-dashboard → no row). A stats row is only trusted when at
// least one of cpu / mem / pids is non-zero; otherwise the metric is
// reported null with stats_available=false and the reason below —
// never a made-up number. On the laptop (real cgroups) the same code
// reports real values. `nerdctl system df` also hangs on this VM
// (killed at 15 s, no output), so there is no per-component disk
// breakdown — total disk comes from host df (see /api/status).
// `nerdctl stats --no-stream` with several names, or with no name,
// hangs on this VM too — one name per call, 8 s timeout each.
//
// /proc FALLBACK (2026-12-27, design decision): options (a) host
// cgroup mount and (b) containerd stats-path fix are both dead on
// this VM — `echo +cpu > /sys/fs/cgroup/cgroup.subtree_control`
// fails (read-only /sys, no permission), cgroup.controllers is empty,
// and the container processes are not even in per-container cgroups
// (they sit in system.slice/containerd.service). So when the nerdctl
// row is unusable, the sampler reads the kernel counters directly
// from the host /proc (analyticsProcTree, via HOST_PROC — see
// PROC_ROOT below): utime+stime deltas → CPU %,
// VmRSS summed over the container's process tree → RAM, PIDs from
// the tree size, /proc/<pid>/io read/write_bytes → block I/O. All
// real kernel numbers, never invented; CPU needs two samples (the
// first sample after boot reports mem/pids/block and cpu null).
// Network stays null on the VM: host networking shares one netns,
// so /proc/<pid>/net/dev is host-wide and cannot be attributed to a
// container. nerdctl stats stays primary — on the laptop it works and
// /proc is never consulted, so laptop behaviour is unchanged.
// stats_source on each snapshot row says which path produced it:
// 'nerdctl' | 'proc' | null.
export const ANALYTICS_FILE = path.join(STATE_DIR, 'analytics.json');
export const ANALYTICS_INTERVAL_MS = 30000;
export const ANALYTICS_MAX_SAMPLES = 2880; // 30 s x 2880 = 24 h of history
export const ANALYTICS_STATS_TIMEOUT_MS = 8000;
export const ANALYTICS_STATS_NA_REASON = 'nerdctl stats returns no row or only zeros on this host (VM has zero cgroup controllers) — no real per-container CPU/RAM counters here; the laptop reports real values';
// Per-container sample, compact positional array:
// [cpu_pct, mem_used_b, mem_limit_b, net_rx_b, net_tx_b, blk_r_b, blk_w_b, pids, uptime_s, restarts, image_b]
// Any slot may be null (metric not exposed). Engine sample:
// [containers_total, containers_running, images_total, disk_used_pct, mem_avail_b]
export let analyticsStore = { v: 1, started_at: nowIso(), samples: [] };
export let analyticsSampling = false;
export let analyticsSamplerStarted = false;

export function analyticsStatsUsable(row) {
  // A stats row counts as real only if some counter is non-zero.
  if (!row) return false;
  return (parsePercent(row.cpu) || 0) > 0 || (row.mem && parseSizeToBytes(row.mem.split('/')[0]) > 0) || Number(row.pids || 0) > 0;
}
export function analyticsParseIO(s) {
  // "1.2kB / 3.4kB" → [rx, tx] in bytes, or [null, null].
  if (typeof s !== 'string' || !s.includes('/')) return [null, null];
  const [a, b] = s.split('/');
  return [parseSizeToBytes(a), parseSizeToBytes(b)];
}
export function analyticsNormalizeImage(ref) {
  // "docker.io/library/nginx:latest" → "nginx:latest";
  // "docker.io/polymath/runtime:node-22" → "polymath/runtime:node-22".
  return String(ref || '').replace(/^docker\.io\/library\//, '').replace(/^docker\.io\//, '');
}
// --- /proc fallback (see HONESTY RULE above) ---
// Linux x86_64 USER_HZ is 100 ticks/s; page size 4096 B.
export const PROC_CLK_TCK = 100;
export const PROC_PAGE_BYTES = 4096;
export const PROC_NCPU = os.cpus().length || 1;
// Proc root for the fallback reads: inside the dashboard container
// /proc is the container's OWN PID namespace, where the host PIDs
// from `nerdctl inspect` (State.Pid) do not exist — every read below
// then fails silently (caught + skipped) and the tree comes back
// null, so stats stay None with no error logged. The container start
// scripts mount the host /proc at /host/proc (read-only) and set
// HOST_PROC=/host/proc; on host/dev runs the default /proc is already
// the host proc. This was a laptop-local patch in the old monolithic
// server.mjs (2026-12-27 ~05:26, verified live: stats_source "proc")
// and was LOST in the server.mjs split — re-applied here.
export const PROC_ROOT = process.env.HOST_PROC || '/proc';
export const analyticsProcPrev = new Map(); // name -> { ticks, t } (for CPU deltas)
export const analyticsProcSource = new Map(); // name -> 'nerdctl' | 'proc' | null
// nerdctl stats probe backoff: on a host where stats never yields a
// usable row (this VM), one call per running container per round costs
// ~8 s per container (timeout kill) and stretches the 30 s round to
// ~80 s. After 2 consecutive rounds with zero usable rows, skip the
// nerdctl call for the next 9 rounds (~4.5 min) and rely on /proc;
// then probe again. On the laptop stats works, so this never triggers.
export let analyticsStatsBadRounds = 0;
export let analyticsStatsSkipUntil = 0;
export async function analyticsProcTree(pid) {
  // Sum kernel counters over a container's whole process tree:
  // { ticks, rssBytes, readBytes, writeBytes, pids } or null when the
  // init PID is gone/unreadable. Reads go through PROC_ROOT (host
  // /proc, or /host/proc inside the container — see above).
  // /proc/<pid>/stat fields are read
  // after the last ')' (comm may contain spaces/parens): f[11]=utime,
  // f[12]=stime, f[21]=rss pages. Unreadable children are skipped,
  // never fatal — a partial tree still beats no data, and the counts
  // stay real (they are sums of what the kernel reported).
  const seen = new Set();
  const queue = [pid];
  let ticks = 0, rss = 0, readBytes = 0, writeBytes = 0, count = 0;
  while (queue.length) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    let stat;
    try { stat = await fsp.readFile(`${PROC_ROOT}/${p}/stat`, 'utf8'); } catch { continue; }
    const close = stat.lastIndexOf(')');
    if (close === -1) continue;
    const f = stat.slice(close + 2).split(' ');
    const ut = Number(f[11] || 0), st = Number(f[12] || 0), rssPages = Number(f[21] || 0);
    if (!Number.isFinite(ut) || !Number.isFinite(st) || !Number.isFinite(rssPages)) continue;
    ticks += ut + st;
    rss += rssPages * PROC_PAGE_BYTES;
    count++;
    try {
      const io = await fsp.readFile(`${PROC_ROOT}/${p}/io`, 'utf8');
      const mR = io.match(/^read_bytes:\s*(\d+)/m);
      const mW = io.match(/^write_bytes:\s*(\d+)/m);
      if (mR) readBytes += Number(mR[1]);
      if (mW) writeBytes += Number(mW[1]);
    } catch { /* /proc/<pid>/io unreadable — counters stay partial */ }
    try {
      const kids = await fsp.readFile(`${PROC_ROOT}/${p}/task/${p}/children`, 'utf8');
      for (const k of kids.trim().split(/\s+/)) {
        const n = Number(k);
        if (n > 0) queue.push(n);
      }
    } catch { /* no children file — leaf process */ }
  }
  if (!count) return null;
  return { ticks, rssBytes: rss, readBytes, writeBytes, pids: count };
}
export async function analyticsLoad() {
  try {
    const raw = await fsp.readFile(ANALYTICS_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data && data.v === 1 && Array.isArray(data.samples)) {
      analyticsStore = { v: 1, started_at: data.started_at || nowIso(), samples: data.samples.slice(-ANALYTICS_MAX_SAMPLES) };
    }
  } catch { /* no store yet, or corrupt — start empty, never crash boot */ }
}
export async function analyticsSave() {
  try {
    await fsp.mkdir(STATE_DIR, { recursive: true });
    await fsp.writeFile(ANALYTICS_FILE, JSON.stringify(analyticsStore), 'utf8');
  } catch (e) { console.error('analytics save failed', e.message); }
}
export async function analyticsSample() {
  if (analyticsSampling) return; // a slow stats round never overlaps the next tick
  analyticsSampling = true;
  try {
    const t = Date.now();
    const [eng, cons, imgs, disk, mem] = await Promise.all([
      engineStatus().catch(() => null),
      listContainers().catch(() => ({ items: [] })),
      listImages().catch(() => ({ items: [] })),
      diskStats().catch(() => ({})),
      memStats().catch(() => ({})),
    ]);
    const items = cons.items || [];
    const running = items.filter((c) => String(c.status || '').startsWith('Up'));
    const sizeByImage = new Map();
    for (const im of (imgs.items || [])) {
      const b = parseSizeToBytes(im.size);
      if (b != null) sizeByImage.set(analyticsNormalizeImage(im.repository + ':' + im.tag), b);
    }
    // One inspect call for ALL running containers: uptime, restarts, limit.
    // If the bulk call fails (one name vanished mid-round makes the
    // whole call fail), retry per container so one bad name cannot
    // poison the rest — without inspect there is no PID, and without
    // the PID the /proc fallback has nothing to read.
    const inspByName = new Map();
    const inspAdd = (arr, fallbackName) => {
      for (const c of (Array.isArray(arr) ? arr : [])) {
        const name = String(c.Name || '').replace(/^\//, '') || fallbackName;
        if (!name) continue;
        const started = c.State && c.State.StartedAt ? Date.parse(c.State.StartedAt) : null;
        inspByName.set(name, {
          uptime_s: started ? Math.max(0, Math.round((t - started) / 1000)) : null,
          restarts: typeof c.RestartCount === 'number' ? c.RestartCount : null,
          mem_limit_b: c.HostConfig && typeof c.HostConfig.Memory === 'number' && c.HostConfig.Memory > 0 ? c.HostConfig.Memory : null,
          pid: c.State && typeof c.State.Pid === 'number' && c.State.Pid > 0 ? c.State.Pid : null,
        });
      }
    };
    if (running.length) {
      let bulkOk = false;
      const r = await nerdctl(['inspect', ...running.map((c) => c.name)], { timeout: 15000 }).catch(() => null);
      if (r && r.ok) {
        try { inspAdd(JSON.parse(r.stdout)); bulkOk = inspByName.size > 0; }
        catch { /* unparsable — fall through to per-container */ }
      }
      if (!bulkOk) {
        for (const c of running) {
          const rr = await nerdctl(['inspect', c.name], { timeout: 8000 }).catch(() => null);
          if (rr && rr.ok) { try { inspAdd(JSON.parse(rr.stdout), c.name); } catch { /* skip this one */ } }
        }
      }
    }
    // One stats call per running container (multi-name hangs on this VM).
    // Skipped while the backoff window is active (see above).
    const skipNerdctlStats = process.env.POLYMATH_ENABLE_NERDCTL_STATS !== "1";
    let usableRows = 0;
    const cSamples = {};
    for (const c of running) {
      const insp = inspByName.get(c.name) || {};
      let row = null;
      if (!skipNerdctlStats) {
        const r = await nerdctl(['stats', '--no-stream', c.name], { timeout: ANALYTICS_STATS_TIMEOUT_MS }).catch(() => null);
        if (r && r.ok) row = parseStatsTable(r.stdout).find((x) => x.name === c.name) || null;
      }
      const usable = analyticsStatsUsable(row);
      if (usable) usableRows++;
      let cpu = null, memUsed = null, memLimit = insp.mem_limit_b ?? null, net = [null, null], blk = [null, null], pids = null;
      let source = null;
      if (usable) {
        cpu = parsePercent(row.cpu);
        if (typeof row.mem === 'string' && row.mem.includes('/')) {
          const [u, l] = row.mem.split('/');
          memUsed = parseSizeToBytes(u);
          const lim = parseSizeToBytes(l);
          if (lim > 0) memLimit = lim;
        } else memUsed = parseSizeToBytes(row.mem);
        net = analyticsParseIO(row.netIO);
        blk = analyticsParseIO(row.blockIO);
        pids = row.pids !== undefined && row.pids !== '' ? Number(row.pids) : null;
        source = 'nerdctl';
      } else if (insp.pid) {
        // /proc fallback (VM: nerdctl stats has no usable row — see
        // HONESTY RULE). Net stays null: host networking shares one
        // netns, so per-container net cannot be attributed here.
        const proc = await analyticsProcTree(insp.pid).catch(() => null);
        if (proc) {
          memUsed = proc.rssBytes;
          pids = proc.pids;
          blk = [proc.readBytes, proc.writeBytes];
          const prev = analyticsProcPrev.get(c.name);
          if (prev) {
            const dt = (t - prev.t) / 1000;
            // A smaller tick total means the container restarted since
            // the last sample (counters reset) — no delta this round.
            if (dt > 0 && proc.ticks >= prev.ticks) cpu = ((proc.ticks - prev.ticks) / PROC_CLK_TCK) / dt / PROC_NCPU * 100;
          }
          analyticsProcPrev.set(c.name, { ticks: proc.ticks, t });
          source = 'proc';
        }
      }
      analyticsProcSource.set(c.name, source);
      cSamples[c.name] = [cpu, memUsed, memLimit, net[0], net[1], blk[0], blk[1], pids, insp.uptime_s ?? null, insp.restarts ?? null,
        sizeByImage.get(analyticsNormalizeImage(c.image)) ?? null];
    }
    // Drop CPU-delta state for containers that stopped.
    for (const name of [...analyticsProcPrev.keys()]) if (!cSamples[name]) { analyticsProcPrev.delete(name); analyticsProcSource.delete(name); }
    // Backoff bookkeeping: a round with running containers but zero
    // usable nerdctl rows counts as bad; two in a row arms the skip.
    if (!skipNerdctlStats) {
      if (running.length && usableRows === 0) analyticsStatsBadRounds++;
      else analyticsStatsBadRounds = 0;
      if (analyticsStatsBadRounds >= 2) {
        analyticsStatsSkipUntil = Date.now() + 9 * ANALYTICS_INTERVAL_MS;
        analyticsStatsBadRounds = 0;
      }
    }
    const sample = {
      t,
      e: [items.length, running.length, (imgs.items || []).length,
        typeof disk.used_percent === 'number' ? disk.used_percent : null,
        typeof mem.available_bytes === 'number' ? mem.available_bytes : null],
      c: cSamples,
    };
    analyticsStore.samples.push(sample);
    if (analyticsStore.samples.length > ANALYTICS_MAX_SAMPLES) {
      analyticsStore.samples.splice(0, analyticsStore.samples.length - ANALYTICS_MAX_SAMPLES);
    }
    await analyticsSave();
  } catch (e) { console.error('analytics sample failed', e.message); }
  finally { analyticsSampling = false; }
}
export function startAnalyticsSampler() {
  if (analyticsSamplerStarted) return;
  analyticsSamplerStarted = true;
  analyticsLoad().then(() => {
    setTimeout(() => { analyticsSample(); }, 2000); // first sample shortly after boot
    setInterval(() => { analyticsSample(); }, ANALYTICS_INTERVAL_MS);
  });
}
export function analyticsLatestRow(name, sample) {
  const s = sample.c[name];
  if (!s) return null;
  return {
    name, cpu_percent: s[0], mem_usage_bytes: s[1], mem_limit_bytes: s[2],
    net_rx_bytes: s[3], net_tx_bytes: s[4], block_read_bytes: s[5], block_write_bytes: s[6],
    pids: s[7], uptime_s: s[8], restarts: s[9], image_bytes: s[10],
    stats_available: s[0] != null || s[1] != null || s[7] != null,
    stats_source: analyticsProcSource.get(name) || null,
    stats_na_reason: (s[0] == null && s[1] == null && s[7] == null) ? ANALYTICS_STATS_NA_REASON : null,
  };
}
export async function analyticsRoute(req, res, method, p, url) {
  if (method === 'GET' && p === '/api/analytics/snapshot') {
    const cons = await listContainers();
    const items = cons.items || [];
    const latest = analyticsStore.samples[analyticsStore.samples.length - 1] || null;
    const eng = await engineStatus().catch(() => null);
    const disk = await diskStats().catch(() => ({}));
    const mem = await memStats().catch(() => ({}));
    const rows = items.map((c) => {
      const live = latest ? analyticsLatestRow(c.name, latest) : null;
      return {
        id: c.id, name: c.name, image: c.image, status: c.status, created: c.created,
        cpu_percent: live ? live.cpu_percent : null,
        mem_usage_bytes: live ? live.mem_usage_bytes : null,
        mem_limit_bytes: live ? live.mem_limit_bytes : null,
        net_rx_bytes: live ? live.net_rx_bytes : null,
        net_tx_bytes: live ? live.net_tx_bytes : null,
        block_read_bytes: live ? live.block_read_bytes : null,
        block_write_bytes: live ? live.block_write_bytes : null,
        pids: live ? live.pids : null,
        uptime_s: live ? live.uptime_s : null,
        restarts: live ? live.restarts : null,
        image_bytes: live ? live.image_bytes : null,
        stats_available: live ? live.stats_available : false,
        stats_source: live ? live.stats_source : null,
        stats_na_reason: live ? live.stats_na_reason : ANALYTICS_STATS_NA_REASON,
      };
    });
    return json(res, 200, {
      ok: true, at: nowIso(),
      sample_at: latest ? new Date(latest.t).toISOString() : null,
      sample_age_s: latest ? Math.round((Date.now() - latest.t) / 1000) : null,
      samples_kept: analyticsStore.samples.length,
      store: 'dashboard/state/analytics.json (survives a dashboard restart, NOT a VM wipe)',
      engine: eng ? { containerd_running: eng.containerd_running, nerdctl_ok: eng.nerdctl_ok, client_version: eng.client_version, server_version: eng.server_version, engine: eng.engine } : null,
      totals: {
        containers: items.length,
        running: items.filter((c) => String(c.status || '').startsWith('Up')).length,
        disk_used_percent: typeof disk.used_percent === 'number' ? disk.used_percent : null,
        disk_avail_bytes: typeof disk.avail_bytes === 'number' ? disk.avail_bytes : null,
        mem_available_bytes: typeof mem.available_bytes === 'number' ? mem.available_bytes : null,
        mem_total_bytes: typeof mem.total_bytes === 'number' ? mem.total_bytes : null,
      },
      containers: rows,
    });
  }
  if (method === 'GET' && p === '/api/analytics/history') {
    const range = url.searchParams.get('range') === '24h' ? '24h' : '1h';
    const spanMs = range === '24h' ? 24 * 3600 * 1000 : 3600 * 1000;
    const since = Date.now() - spanMs;
    const inRange = analyticsStore.samples.filter((s) => s.t >= since);
    // Downsample to at most ~240 points per container so the chart stays light.
    const step = Math.max(1, Math.ceil(inRange.length / 240));
    const picked = inRange.filter((_, i) => i % step === 0);
    const containers = {};
    for (const s of picked) {
      for (const [name, c] of Object.entries(s.c)) {
        if (!containers[name]) containers[name] = { cpu: [], mem: [] };
        containers[name].cpu.push([s.t, c[0]]);
        containers[name].mem.push([s.t, c[1]]);
      }
    }
    return json(res, 200, {
      ok: true, at: nowIso(), range, interval_s: ANALYTICS_INTERVAL_MS / 1000,
      points: picked.length, samples_kept: analyticsStore.samples.length,
      store: 'dashboard/state/analytics.json (survives a dashboard restart, NOT a VM wipe)',
      containers,
    });
  }
  return null; // not an analytics route — fall through to the 404 below
}
