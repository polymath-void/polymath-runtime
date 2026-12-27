// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { NERDCTL_BIN, NERDCTL_NS, STATE_DIR } from './config.mjs';
import { enqueueJob } from './jobs.mjs';
import { errJson, errStructured, json, logAction, nowIso, parsePercent, parseSizeToBytes, parseStatsTable, readJsonFile, safeContainerName, safeImageRef, sseData, sseHeaders, writeJsonFile } from './util.mjs';
import { listContainers } from './system.mjs';
import { nerdctl, nerdctlEnv } from './nerdctl.mjs';
import { readJsonBodySafe } from './projects.mjs';
import { spawn } from 'node:child_process';

export async function routeOps(req, res, method, p, u) {
  const contStream = p.match(/^\/api\/containers\/([^/]+)\/logs\/stream$/);
  if (method === 'GET' && contStream) {
    const name = decodeURIComponent(contStream[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    sseHeaders(res);
    sseData(res, { line: `$ nerdctl logs -f ${name}` });
    const child = spawn(NERDCTL_BIN, ['--namespace', NERDCTL_NS, 'logs', '-f', '--tail', '100', name], { env: nerdctlEnv });
    const send = (d) => { for (const line of d.toString('utf8').split('\n')) if (line) sseData(res, { line }); };
    child.stdout.on('data', send);
    child.stderr.on('data', send);
    child.on('close', (c) => { sseData(res, { line: `[logs ended, exit ${c}]` }); res.write('event: done\ndata: {}\n\n'); res.end(); });
    req.on('close', () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    return;
  }

  // === LOGS routes (polish) ===
  // Per-container logs viewer + central aggregate + rotation.
  // Every line comes from `nerdctl logs` against the real engine —
  // never mocked, never sample text. A container with no output
  // returns an empty list and the UI says "no logs yet".
  // ROTATION — two sides, stated plainly:
  //  (a) Engine side: nerdctl's json-file driver supports
  //      --log-opt max-size=<size> --log-opt max-file=<n> at
  //      `nerdctl run` time ONLY (creation-time; not retroactive,
  //      and a running container's on-disk log is never truncated
  //      by the dashboard — it is root-owned and containerd holds
  //      it open). Verified 2026-12-26: the opts are recorded in
  //      the container's LogConfig; the run paths that create
  //      containers (prun, desktop-app-run job) do NOT pass them
  //      yet, so wiring them in is a follow-up, not done here.
  //  (b) Dashboard side: the dashboard keeps a capped snapshot copy
  //      per container in state/logs/<name>.jsonl. The cap lives in
  //      state/logs-config.json (defaults below) and is enforced by
  //      POST /api/logs/rotate and on every snapshot write.
  // Endpoints are cheap by construction: tail is capped (default
  // 500, hard max 5000 per container; aggregate 100/container,
  // 1000 total), and no endpoint reads a whole log file.
  const LOGS_DEFAULTS = { max_lines_per_container: 2000, max_bytes_per_container: 2097152, aggregate_tail_per_container: 100, aggregate_max_lines: 1000, download_max_lines: 10000 };
  const logsConfigPath = () => path.join(STATE_DIR, 'logs-config.json');
  const logsSnapDir = () => path.join(STATE_DIR, 'logs');
  const logsSnapPath = (name) => path.join(logsSnapDir(), name + '.jsonl');
  async function readLogsConfig() {
    const stored = await readJsonFile(logsConfigPath(), {});
    return { ...LOGS_DEFAULTS, ...(stored && typeof stored === 'object' ? stored : {}) };
  }
  function splitLogLines(text) {
    const lines = (text || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }
  // nerdctl prints a warning to stderr on every `logs` call
  // ("Currently, `nerdctl logs` only supports containers created
  // with `nerdctl run -d` or CRI") — that is nerdctl talking, not
  // the container, so it never reaches the UI as a log line.
  function cleanLogLines(text) {
    return splitLogLines(text).filter((l) => !/^time="[^"]*" level=warning msg="Currently, `nerdctl logs` only supports/.test(l));
  }
  // A container that exists but never ran (Created) has no log file
  // at all — `nerdctl logs` exits 1 ("failed to load logging
  // config"). That is "no logs yet", not an error: the caller gets
  // an empty list. A name that matches no container is a 404.
  async function containerExists(name) {
    const cs = await listContainers();
    return (cs.items || []).some((c) => c.name === name || c.id === name);
  }
  async function writeLogsSnapshot(name, lines, cfg) {
    // Best effort: a failed snapshot write must never fail the read.
    try {
      await fsp.mkdir(logsSnapDir(), { recursive: true });
      let kept = lines.slice(-cfg.max_lines_per_container);
      let bytes = Buffer.byteLength(kept.join('\n') + (kept.length ? '\n' : ''));
      while (kept.length > 1 && bytes > cfg.max_bytes_per_container) { kept = kept.slice(1); bytes = Buffer.byteLength(kept.join('\n') + '\n'); }
      await fsp.writeFile(logsSnapPath(name), kept.length ? kept.join('\n') + '\n' : '', 'utf8');
      return { lines: kept.length, bytes };
    } catch { return null; }
  }
  async function pruneLogsSnapshots(cfg) {
    const report = [];
    let dir;
    try { dir = await fsp.readdir(logsSnapDir()); } catch { return report; }
    const containers = await listContainers();
    const live = new Set((containers.items || []).map((c) => c.name).filter(Boolean));
    for (const file of dir) {
      if (!file.endsWith('.jsonl')) continue;
      const name = file.slice(0, -6);
      const p = path.join(logsSnapDir(), file);
      if (!live.has(name)) { await fsp.unlink(p).catch(() => {}); report.push({ container: name, action: 'removed (container gone)' }); continue; }
      try {
        const text = await fsp.readFile(p, 'utf8');
        let lines = splitLogLines(text);
        const before = { lines: lines.length, bytes: Buffer.byteLength(text) };
        lines = lines.slice(-cfg.max_lines_per_container);
        let bytes = Buffer.byteLength(lines.join('\n') + (lines.length ? '\n' : ''));
        while (lines.length > 1 && bytes > cfg.max_bytes_per_container) { lines = lines.slice(1); bytes = Buffer.byteLength(lines.join('\n') + '\n'); }
        await fsp.writeFile(p, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
        report.push({ container: name, action: 'pruned', before, after: { lines: lines.length, bytes } });
      } catch (e) { report.push({ container: name, action: 'error', error: e.message }); }
    }
    return report;
  }
  // GET /api/logs/config — the rotation cap and where it lives.
  if (method === 'GET' && p === '/api/logs/config') {
    const cfg = await readLogsConfig();
    return json(res, 200, { ok: true, config: cfg, config_file: logsConfigPath(), snapshot_dir: logsSnapDir(), engine_cap: 'creation-time only: nerdctl run --log-opt max-size=<size> --log-opt max-file=<n> (json-file driver). Not retroactive; the dashboard never truncates a live engine log file.' });
  }
  // POST /api/logs/config — set the dashboard-side cap.
  if (method === 'POST' && p === '/api/logs/config') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const b = parsed.body || {};
    const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    if (b.max_lines_per_container !== undefined && !intIn(b.max_lines_per_container, 100, 10000)) return errJson(res, 400, 'max_lines_per_container must be an integer 100-10000');
    if (b.max_bytes_per_container !== undefined && !intIn(b.max_bytes_per_container, 65536, 104857600)) return errJson(res, 400, 'max_bytes_per_container must be an integer 65536-104857600');
    if (b.aggregate_tail_per_container !== undefined && !intIn(b.aggregate_tail_per_container, 10, 200)) return errJson(res, 400, 'aggregate_tail_per_container must be an integer 10-200');
    if (b.aggregate_max_lines !== undefined && !intIn(b.aggregate_max_lines, 100, 5000)) return errJson(res, 400, 'aggregate_max_lines must be an integer 100-5000');
    if (b.download_max_lines !== undefined && !intIn(b.download_max_lines, 100, 50000)) return errJson(res, 400, 'download_max_lines must be an integer 100-50000');
    const cur = await readLogsConfig();
    const next = { ...cur, ...b };
    await writeJsonFile(logsConfigPath(), next);
    await logAction({ kind: 'logs.config', keys: Object.keys(b) });
    return json(res, 200, { ok: true, config: next });
  }
  // GET /api/logs/status — cap + per-container stored sizes + engine
  // log sizes (best effort: engine files are root-owned, so a
  // dev-mode dashboard running as a normal user cannot stat them).
  if (method === 'GET' && p === '/api/logs/status') {
    const cfg = await readLogsConfig();
    const containers = await listContainers();
    const items = [];
    for (const c of (containers.items || [])) {
      const name = c.name || c.id;
      let stored = null, engine = null;
      try { const st = await fsp.stat(logsSnapPath(name)); stored = { bytes: st.size }; } catch { stored = null; }
      try {
        const insp = await nerdctl(['inspect', name], { timeout: 10000 });
        if (insp.ok) {
          const parsed = JSON.parse(insp.stdout);
          const logPath = parsed && parsed[0] && parsed[0].LogPath;
          if (logPath) {
            try { const st = await fsp.stat(logPath); engine = { path: logPath, bytes: st.size }; }
            catch { engine = { path: logPath, bytes: null, note: 'unreadable from this dashboard (root-owned log file)' }; }
          }
        }
      } catch { /* inspect failed — leave engine null */ }
      items.push({ name, status: c.status || null, stored_snapshot: stored, engine_log: engine });
    }
    return json(res, 200, { ok: true, config: cfg, containers: items, note: 'Engine log files are capped only at container creation (--log-opt max-size/max-file). The dashboard-side cap applies to the stored snapshots in state/logs/.' });
  }
  // POST /api/logs/rotate — prune stored snapshots to the cap and
  // drop snapshots of containers that no longer exist. Engine log
  // files are NOT touched.
  if (method === 'POST' && p === '/api/logs/rotate') {
    const cfg = await readLogsConfig();
    const report = await pruneLogsSnapshots(cfg);
    await logAction({ kind: 'logs.rotate', pruned: report.length });
    return json(res, 200, { ok: true, config: cfg, report, note: 'Stored snapshots only — engine log files are never truncated by this endpoint.' });
  }
  // GET /api/logs/container/:name — tail (+ optional text search).
  // ?tail= (default 500, max 5000), ?q= (case-insensitive substring).
  const logsOne = p.match(/^\/api\/logs\/container\/([^/]+)$/);
  if (method === 'GET' && logsOne) {
    const name = decodeURIComponent(logsOne[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    const cfg = await readLogsConfig();
    const tail = Math.min(Math.max(Number(u.searchParams.get('tail') || 500) || 500, 1), 5000);
    const q = (u.searchParams.get('q') || '').trim();
    const r = await nerdctl(['logs', '--tail', String(tail), name]);
    if (!r.ok) {
      if (await containerExists(name)) return json(res, 200, { ok: true, name, source: 'nerdctl logs', tail, lines: [], total: 0, matched: 0, query: q || null, empty: true, note: 'no logs yet — container has not produced output' });
      return errJson(res, 404, 'logs failed', r.stderr.trim().slice(0, 300));
    }
    let lines = cleanLogLines(r.stdout + r.stderr);
    const total = lines.length;
    if (q) { const needle = q.toLowerCase(); lines = lines.filter((l) => l.toLowerCase().includes(needle)); }
    await writeLogsSnapshot(name, cleanLogLines(r.stdout + r.stderr), cfg);
    return json(res, 200, { ok: true, name, source: 'nerdctl logs', tail, lines, total, matched: lines.length, query: q || null, empty: total === 0 });
  }
  // GET /api/logs/container/:name/download — the tail as a file.
  const logsDl = p.match(/^\/api\/logs\/container\/([^/]+)\/download$/);
  if (method === 'GET' && logsDl) {
    const name = decodeURIComponent(logsDl[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    const cfg = await readLogsConfig();
    const tail = Math.min(Math.max(Number(u.searchParams.get('tail') || cfg.download_max_lines) || cfg.download_max_lines, 1), cfg.download_max_lines);
    const r = await nerdctl(['logs', '--tail', String(tail), name]);
    if (!r.ok) {
      if (await containerExists(name)) {
        const body = 'no logs yet\n';
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}-logs.txt"`, 'Content-Length': Buffer.byteLength(body), 'X-Logs-Empty': 'true', 'X-Logs-Lines': '0' });
        res.end(body);
        return;
      }
      return errJson(res, 404, 'logs failed', r.stderr.trim().slice(0, 300));
    }
    const text = r.stdout + r.stderr;
    const lines = cleanLogLines(text);
    const body = lines.length ? lines.join('\n') + '\n' : 'no logs yet\n';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}-logs.txt"`, 'Content-Length': Buffer.byteLength(body), 'X-Logs-Empty': lines.length === 0 ? 'true' : 'false', 'X-Logs-Lines': String(lines.length) });
    res.end(body);
    return;
  }
  // GET /api/logs/all — central aggregate across containers.
  // ?tail= per container (default from config, max 200),
  // ?container= (single-container filter), ?q= (text filter).
  // Lines carry their container name; --timestamps lets the merge
  // sort newest-last across containers.
  if (method === 'GET' && p === '/api/logs/all') {
    const cfg = await readLogsConfig();
    const tail = Math.min(Math.max(Number(u.searchParams.get('tail') || cfg.aggregate_tail_per_container) || cfg.aggregate_tail_per_container, 1), 200);
    const only = (u.searchParams.get('container') || '').trim();
    const q = (u.searchParams.get('q') || '').trim();
    if (only && !safeContainerName(only)) return errJson(res, 400, 'invalid container name');
    const containers = await listContainers();
    let names = (containers.items || []).map((c) => c.name).filter(Boolean);
    if (only) names = names.filter((n) => n === only);
    names = names.slice(0, 20);
    const needle = q ? q.toLowerCase() : null;
    const per = await Promise.all(names.map(async (name) => {
      const r = await nerdctl(['logs', '--timestamps', '--tail', String(tail), name], { timeout: 15000 });
      if (!r.ok) return { name, lines: [], error: r.stderr.trim().slice(0, 200) };
      return { name, lines: cleanLogLines(r.stdout + r.stderr) };
    }));
    const merged = [];
    for (const { name, lines } of per) {
      for (const raw of lines) {
        const m = raw.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/);
        const ts = m ? Date.parse(m[1]) : null;
        const line = m ? m[2] : raw;
        if (needle && !line.toLowerCase().includes(needle)) continue;
        merged.push({ container: name, line, at: m ? m[1] : null, _ts: Number.isFinite(ts) ? ts : 0 });
      }
    }
    merged.sort((a, b) => a._ts - b._ts);
    const truncated = merged.length > cfg.aggregate_max_lines;
    const out = merged.slice(-cfg.aggregate_max_lines).map(({ container, line, at }) => ({ container, line, at }));
    const emptyContainers = per.filter((x) => x.lines.length === 0).map((x) => x.name);
    return json(res, 200, { ok: true, source: 'nerdctl logs', containers: names, lines: out, total: merged.length, truncated, query: q || null, filter_container: only || null, empty_containers: emptyContainers });
  }
  // === end LOGS routes (polish) ===

  // ---- container stats, one-shot (gui-design §2.5) ----
  // NOTE (verified 2026-12-25, design discrepancy for the operator):
  // `nerdctl stats --no-stream --format '{{json .}}'` as written in
  // §2.5 HANGS on this VM (two runs killed at 25 s and 120 s with no
  // output) — the VM has zero cgroup controllers, so no metrics exist
  // to format. The table form returns instantly (empty here, real rows
  // on hosts where stats work). The response shape is exactly §2.5;
  // fields the engine does not report come back null, never invented.
  const contStats = p.match(/^\/api\/containers\/([^/]+)\/stats$/);
  if (method === 'GET' && contStats) {
    const name = decodeURIComponent(contStats[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    const containers = await listContainers();
    if (!(containers.items || []).some((c) => c.name === name)) return errJson(res, 404, 'unknown container', name);
    const r = await nerdctl(['stats', '--no-stream', name], { timeout: 10000 });
    const rows = r.ok ? parseStatsTable(r.stdout) : [];
    const row = rows.find((x) => x.name === name) || null;
    let memUsage = null, memLimit = null;
    if (row && typeof row.mem === 'string' && row.mem.includes('/')) {
      const [u, l] = row.mem.split('/');
      memUsage = parseSizeToBytes(u);
      memLimit = parseSizeToBytes(l);
    } else if (row) memUsage = parseSizeToBytes(row.mem);
    return json(res, 200, {
      ok: true, name,
      cpu_percent: row ? parsePercent(row.cpu) : null,
      mem_usage_bytes: memUsage, mem_limit_bytes: memLimit,
      mem_percent: row ? parsePercent(row.memPerc) : null,
      pids: row && row.pids !== undefined && row.pids !== '' ? Number(row.pids) : null,
      net_io: row ? (row.netIO || null) : null, block_io: row ? (row.blockIO || null) : null, at: nowIso(),
    });
  }
  // ---- one-shot exec, no TTY, no stdin (gui-design §2.8) ----
  const contExec = p.match(/^\/api\/containers\/([^/]+)\/exec$/);
  if (method === 'POST' && contExec) {
    const name = decodeURIComponent(contExec[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!Array.isArray(body.command) || body.command.length === 0 || body.command.some((a) => typeof a !== 'string' || a.length === 0 || a.length > 200)) return errJson(res, 400, 'command must be a non-empty argv array, each arg <= 200 chars');
    const timeout_s = body.timeout_s ?? 30;
    if (!Number.isInteger(timeout_s) || timeout_s < 1 || timeout_s > 300) return errJson(res, 400, 'timeout_s must be an integer 1-300');
    const job = await enqueueJob('container-exec', `exec ${name}: ${body.command.join(' ')}`, { name, command: body.command, timeout_s });
    return json(res, 200, { ok: true, job });
  }
  // === ERROR HANDLING (polish) === image pull as a job: a failed pull
  // gets a structured error + Retry instead of a silent nerdctl failure.
  if (method === 'POST' && p === '/api/images/pull') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errStructured(res, 400, { error: 'That request was not valid JSON', reason: parsed.error, retryable: false, action: { type: 'none' } });
    const ref = (parsed.body || {}).ref;
    if (!safeImageRef(ref)) return errStructured(res, 400, { error: 'That image name is not valid', reason: 'Image names are lowercase letters, digits, dots, dashes and slashes, with one optional :tag.', retryable: false, action: { type: 'none' } });
    const job = await enqueueJob('image-pull', `pull image ${ref}`, { ref });
    return json(res, 200, { ok: true, job });
  }
  // ---- image / volume remove, as jobs (gui-design §2.8) ----
  const imgRemove = p.match(/^\/api\/images\/(.+)\/remove$/);
  if (method === 'POST' && imgRemove) {
    const ref = decodeURIComponent(imgRemove[1]);
    if (!safeImageRef(ref)) return errJson(res, 400, 'invalid image reference');
    const job = await enqueueJob('image-remove', `remove image ${ref}`, { ref });
    return json(res, 200, { ok: true, job });
  }
  const volRemove = p.match(/^\/api\/volumes\/([^/]+)\/remove$/);
  if (method === 'POST' && volRemove) {
    const name = decodeURIComponent(volRemove[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid volume name');
    const job = await enqueueJob('volume-remove', `remove volume ${name}`, { name });
    return json(res, 200, { ok: true, job });
  }

  // ---- jobs ----
}
