// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ENGINE_LOG, PROJECT_HOME, STATE_DIR } from './config.mjs';
import { HOST_COMMANDS, enqueueJob, jobLogPath, loadJobs, saveJobs } from './jobs.mjs';
import { NETWORKS } from './yaml.mjs';
import { engineRestart, readVersions } from './system.mjs';
import { errJson, errStructured, json, logAction, nowIso, readJsonBody, readJsonFile, safeImageRef, sseData, sseHeaders, writeJsonFile } from './util.mjs';
import { globalWithDisplay, readGlobalMerged, readJsonBodySafe } from './projects.mjs';

export async function routeJobs(req, res, method, p, u) {
  if (method === 'GET' && p === '/api/jobs') {
    const jobs = await loadJobs();
    return json(res, 200, { ok: true, jobs });
  }
  if (method === 'POST' && p === '/api/jobs') {
    const body = await readJsonBody(req);
    const allowed = { 'run-probe': 1, 'image-prune': 1, 'volume-prune': 1, 'image-build': 1, 'host-command': 1 };
    if (!allowed[body.type]) return errJson(res, 400, 'unknown job type', String(body.type));
    // O-L3: host-command — command must be in the HOST_COMMANDS
    // allowlist; the argv is fixed server-side, never client-supplied.
    if (body.type === 'host-command') {
      if (!HOST_COMMANDS[body.command]) return errJson(res, 400, 'unknown host command', String(body.command));
      const job = await enqueueJob('host-command', HOST_COMMANDS[body.command].label, { command: body.command });
      return json(res, 200, { ok: true, job });
    }
    if (body.type === 'run-probe') {
      if (!safeImageRef(body.image)) return errJson(res, 400, 'invalid image');
      const cmd = Array.isArray(body.command) ? body.command : ['echo', 'probe-ok'];
      if (cmd.some((a) => typeof a !== 'string' || a.length > 200)) return errJson(res, 400, 'invalid command args');
      const job = await enqueueJob('run-probe', `run ${body.image} ${cmd.join(' ')}`, { image: body.image, command: cmd });
      return json(res, 200, { ok: true, job });
    }
    if (body.type === 'image-build') {
      // Build args come from versions.yaml only — never free text from the client.
      // A language is accepted iff its Dockerfile exists under
      // images/<lang>/ AND versions.yaml pins its version + sha256
      // (gui-design §2.8; the buildable map on GET /api/versions).
      const ver = await readVersions();
      if (!ver.ok) return errJson(res, 400, 'versions.yaml unreadable', ver.error);
      const lang = body.language;
      const BUILD_ARGS = { node: ['NODE_VERSION', 'NODE_SHA256'], rust: ['RUST_VERSION', 'RUST_SHA256'] };
      if (!BUILD_ARGS[lang]) return errJson(res, 400, `image builds for ${String(lang)} are not wired yet (no Dockerfile under images/${String(lang)}/ or version not pinned in versions.yaml)`);
      const rec = ver.data[lang];
      if (!rec || !rec.version || !rec.sha256) return errJson(res, 400, `${lang} version not pinned in versions.yaml`);
      const tag = `polymath/runtime:${lang}-${rec.line || String(rec.version).split('.')[0]}`;
      const buildArgs = {};
      buildArgs[BUILD_ARGS[lang][0]] = rec.version;
      buildArgs[BUILD_ARGS[lang][1]] = rec.sha256;
      const job = await enqueueJob('image-build', `build ${tag}`, {
        tag, dockerfile: path.join(PROJECT_HOME, 'images', lang, 'Dockerfile'),
        context: path.join(PROJECT_HOME, 'images', lang),
        build_args: buildArgs,
      });
      return json(res, 200, { ok: true, job });
    }
    const label = body.type === 'image-prune' ? 'prune dangling images' : 'prune unused volumes';
    const job = await enqueueJob(body.type, label, {});
    return json(res, 200, { ok: true, job });
  }
  const jobOne = p.match(/^\/api\/jobs\/([^/]+)$/);
  if (method === 'GET' && jobOne) {
    const jobs = await loadJobs();
    const job = jobs.find((j) => j.id === jobOne[1]);
    if (!job) return errJson(res, 404, 'unknown job');
    let log = '';
    try { log = await fsp.readFile(jobLogPath(job.id), 'utf8'); } catch { /* no log yet */ }
    return json(res, 200, { ok: true, job, log });
  }
  const jobCancel = p.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
  if (method === 'POST' && jobCancel) {
    const jobs = await loadJobs();
    const job = jobs.find((j) => j.id === jobCancel[1]);
    if (!job) return errJson(res, 404, 'unknown job');
    if (job.status !== 'queued') return errJson(res, 400, 'only queued jobs can be cancelled', job.status);
    job.status = 'cancelled'; job.finished_at = nowIso(); job.result = 'cancelled by owner';
    await saveJobs();
    await logAction({ kind: 'job.cancel', job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  // === ERROR HANDLING (polish) === retry a finished job: re-enqueue
  // the exact same type + params (the job already existed, so the
  // type is trusted). A queued/running job cannot be retried yet.
  const jobRetry = p.match(/^\/api\/jobs\/([^/]+)\/retry$/);
  if (method === 'POST' && jobRetry) {
    const jobs = await loadJobs();
    const job = jobs.find((j) => j.id === jobRetry[1]);
    if (!job) return errStructured(res, 404, { error: 'Job not found', reason: 'That job is no longer in the list.', retryable: false, action: { type: 'none' } });
    if (job.status === 'queued' || job.status === 'running') return errStructured(res, 409, { error: 'Job is still running', reason: 'Wait for it to finish before retrying.', retryable: false, action: { type: 'none' } });
    const retry = await enqueueJob(job.type, job.label, job.params);
    return json(res, 200, { ok: true, job: retry });
  }
  const jobStream = p.match(/^\/api\/jobs\/([^/]+)\/stream$/);
  if (method === 'GET' && jobStream) {
    const jobs = await loadJobs();
    const job = jobs.find((j) => j.id === jobStream[1]);
    if (!job) return errJson(res, 404, 'unknown job');
    sseHeaders(res);
    let offset = 0;
    const timer = setInterval(async () => {
      try {
        const buf = await fsp.readFile(jobLogPath(job.id));
        if (buf.length > offset) {
          const chunk = buf.subarray(offset).toString('utf8');
          offset = buf.length;
          for (const line of chunk.split('\n')) if (line) sseData(res, { line });
        }
        const fresh = (await loadJobs()).find((j) => j.id === job.id);
        if (fresh && (fresh.status === 'done' || fresh.status === 'failed' || fresh.status === 'cancelled')) {
          clearInterval(timer);
          res.write('event: done\ndata: ' + JSON.stringify({ status: fresh.status, exit_code: fresh.exit_code }) + '\n\n');
          res.end();
        }
      } catch { /* log not written yet — keep polling */ }
    }, 400);
    req.on('close', () => clearInterval(timer));
    return;
  }

  // ---- global config (gui-design §2.7, extended) ----
  if (method === 'GET' && p === '/api/global') {
    return json(res, 200, { ok: true, global: await globalWithDisplay() });
  }
  if (method === 'POST' && p === '/api/global') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (body.prune_days !== undefined && (!Number.isInteger(body.prune_days) || body.prune_days < 0)) return errJson(res, 400, 'prune_days must be an integer >= 0');
    if (body.sandbox_defaults !== undefined) {
      const sb = body.sandbox_defaults;
      if (typeof sb !== 'object' || sb === null || Array.isArray(sb)) return errJson(res, 400, 'sandbox_defaults must be a mapping');
      if (sb.memory_mb !== undefined && (!Number.isInteger(sb.memory_mb) || sb.memory_mb <= 0)) return errJson(res, 400, 'sandbox_defaults.memory_mb must be an integer > 0');
      if (sb.cpu !== undefined && (typeof sb.cpu !== 'number' || sb.cpu <= 0)) return errJson(res, 400, 'sandbox_defaults.cpu must be a number > 0');
      if (sb.pids !== undefined && (!Number.isInteger(sb.pids) || sb.pids <= 0)) return errJson(res, 400, 'sandbox_defaults.pids must be an integer > 0');
      if (sb.disk_mb !== undefined && sb.disk_mb !== null && (!Number.isInteger(sb.disk_mb) || sb.disk_mb <= 0)) return errJson(res, 400, 'sandbox_defaults.disk_mb must be an integer > 0 or null');
      if (sb.network !== undefined && !NETWORKS.has(sb.network)) return errJson(res, 400, 'sandbox_defaults.network must be none, internal-only or full');
      if (sb.readonly_rootfs !== undefined && typeof sb.readonly_rootfs !== 'boolean') return errJson(res, 400, 'sandbox_defaults.readonly_rootfs must be true/false');
      if (sb.cap_drop !== undefined && (!Array.isArray(sb.cap_drop) || sb.cap_drop.some((c) => typeof c !== 'string'))) return errJson(res, 400, 'sandbox_defaults.cap_drop must be a list of strings');
    }
    if (body.registry !== undefined && body.registry !== null) return errJson(res, 400, 'registry is future scope, not configurable yet');
    if (body.proxy !== undefined) {
      const px = body.proxy;
      if (typeof px !== 'object' || px === null || Array.isArray(px)) return errJson(res, 400, 'proxy must be a mapping');
      for (const k of ['http_proxy', 'https_proxy', 'no_proxy']) {
        if (px[k] !== undefined && px[k] !== null && typeof px[k] !== 'string') return errJson(res, 400, `proxy.${k} must be a string or null`);
        if (typeof px[k] === 'string' && /:\/\/[^/]*:[^/]*@/.test(px[k])) return errJson(res, 400, 'proxy URL must not contain credentials');
      }
    }
    if (body.log_level !== undefined && !['info', 'debug', 'error'].includes(body.log_level)) return errJson(res, 400, 'log_level must be info, debug or error');
    for (const k of ['engine', 'storage', 'dashboard']) {
      if (body[k] !== undefined) return errJson(res, 400, `${k} is display-only, not configurable`);
    }
    const cur = await readJsonFile(path.join(STATE_DIR, 'global.json'), {});
    const next = { ...cur, ...body, updated_at: nowIso() };
    // Partial updates merge into the nested maps instead of replacing them.
    if (body.sandbox_defaults !== undefined) next.sandbox_defaults = { ...(cur.sandbox_defaults || {}), ...body.sandbox_defaults };
    if (body.proxy !== undefined) next.proxy = { ...(cur.proxy || {}), ...body.proxy };
    await writeJsonFile(path.join(STATE_DIR, 'global.json'), next);
    await logAction({ kind: 'global.write', keys: Object.keys(body) });
    const out = { ok: true, global: await globalWithDisplay() };
    const notes = [];
    if (body.proxy !== undefined) notes.push('proxy applies on restart — restart the engine and dashboard to pick it up; start scripts do not read this yet');
    if (body.log_level !== undefined) notes.push('log_level applies on dashboard restart');
    if (notes.length) out.note = notes.join('; ');
    return json(res, 200, out);
  }
  // === ERROR HANDLING (polish) === restart the engine from the GUI
  // (the engine-down banner's button). start-engine.sh is idempotent;
  // the route waits until nerdctl answers, then reports the live state.
  if (method === 'POST' && p === '/api/engine/restart') {
    const r = await engineRestart();
    if (r.ok) return json(res, 200, { ok: true, message: 'Engine restarted', engine: r.engine });
    return errStructured(res, 503, { error: 'Engine did not come back', reason: r.reason, retryable: true, action: { type: 'restart-engine', label: 'Try again' }, detail: r.detail });
  }
  // ---- system prune (gui-design §2.7) ----
  if (method === 'POST' && p === '/api/system/prune') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    let days;
    if (body.days !== undefined) {
      if (!Number.isInteger(body.days) || body.days < 0) return errJson(res, 400, 'days must be an integer >= 0');
      days = body.days;
    } else {
      const g = await readGlobalMerged();
      days = g.prune_days ?? 30;
    }
    const job = await enqueueJob('system-prune', `prune volumes unused ${days} days`, { days });
    return json(res, 200, { ok: true, job });
  }
  // ---- engine log (gui-design §2.7) ----
  if (method === 'GET' && p === '/api/engine/log') {
    const tail = Math.min(Number(u.searchParams.get('tail') || 200), 1000);
    try {
      const text = await fsp.readFile(ENGINE_LOG, 'utf8');
      const lines = text.split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      return json(res, 200, { ok: true, path: ENGINE_LOG, lines: lines.slice(-tail) });
    } catch {
      return json(res, 200, { ok: true, path: ENGINE_LOG, lines: [], note: 'engine log not present — engine down or not started yet' });
    }
  }
  if (method === 'GET' && p === '/api/engine/log/stream') {
    sseHeaders(res);
    let offset = 0;
    let started = false;
    const timer = setInterval(async () => {
      try {
        const buf = await fsp.readFile(ENGINE_LOG);
        if (!started) { started = true; offset = buf.length; }
        if (buf.length > offset) {
          const chunk = buf.subarray(offset).toString('utf8');
          offset = buf.length;
          for (const line of chunk.split('\n')) if (line) sseData(res, { line });
        }
      } catch {
        if (!started) {
          started = true;
          sseData(res, { line: 'engine log not present' });
          clearInterval(timer);
          res.end();
        }
        // File vanished mid-stream — keep polling; the client closes.
      }
    }, 500);
    req.on('close', () => clearInterval(timer));
    return;
  }
  // ---- desktop apps (desktop-environment-design §4.2) ----
  // GET /api/desktop/apps — catalog joined with live container +
  // image state. POST launch/stop go through the job queue.
}
