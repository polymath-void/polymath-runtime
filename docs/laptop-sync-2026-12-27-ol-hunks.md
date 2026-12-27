# O-L hunks — extracted from dashboard-ol-test/server.mjs (NOT main server.mjs)
# Source: dashboard-ol-test/server.mjs, 264099 B, mtime Dec 26 19:20 UTC (frozen, nobody edits it)
# Purpose: apply these onto MAIN dashboard/server.mjs AFTER the pivot agent is DONE.
# DO NOT apply while the pivot agent is editing main server.mjs.

## Hunk 1 — runWorker host-command case (ol-test lines 630-650)
    case 'project-test': {
      const a = ['test', '--project', p.folder];
      if (p.smoke) a.push('--smoke');
      return { bin: 'prun', argv: a };
    }
    case 'project-clean': return { bin: 'prun', argv: ['clean', '--force', '--project', p.folder] };
    case 'system-prune': return { bin: 'prun', argv: ['prune', '--days', String(p.days ?? 30), '--force'] };
    case 'container-exec': return { argv: ['exec', p.name, ...(p.command || [])], timeout_s: p.timeout_s || 30 };
    case 'host-command': {
      // O-L3: fixed argv from the HOST_COMMANDS allowlist — never
      // client-supplied. bin 'host' spawns the binary directly (no
      // nerdctl, no shell); runWorker branches on it below.
      const spec = HOST_COMMANDS[p.command];
      if (!spec) return { fail: `unknown host command: ${String(p.command)}` };
      return { bin: 'host', argv: spec.argv, timeout_s: 30 };
    }
    case 'image-remove': return { argv: ['rmi', p.ref] };
    case 'volume-remove': return { argv: ['volume', 'rm', p.name] };
    // ---- desktop apps (desktop-environment-design §4.2) ----
    // prun has NO display support in 0.1.0 (no display_mode, no
    // display: field — verified by grep), so the launch runs nerdctl

## Hunk 2 — O-L2/O-L3 comments + HOST_COMMANDS (ol-test lines 865-905)
// ---------------------------------------------------------------------------
// gui-design §2 helpers — prun, project yaml, config fields, env, stats.
// ---------------------------------------------------------------------------
async function prunAvailable() {
  try { await fsp.access(PRUN_BIN, fs.constants.X_OK); return true; } catch { return false; }
}
// O-L2 (approved 2026-12-27): GET /api/prun reports prun availability +
// version for the Launcher prun tile ({available, version, path}).
async function prunVersion() {
  return new Promise((resolve) => {
    execFile(PRUN_BIN, ['--version'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = String(stdout).match(/(\d+\.\d+\.\d+)/);
      resolve(m ? m[1] : (String(stdout).trim() || null));
    });
  });
}
// O-L3 (approved 2026-12-27): host-command job type (launcher-design
// O-L3). Runs ONE approved host CLI via argv, no shell. This allowlist
// is the whole surface: a command not listed here can never run, and no
// client-supplied args are accepted — the argv is fixed server-side per
// command. jq gets --version because bare jq would block on stdin.
const HOST_COMMANDS = {
  neofetch: { argv: ['neofetch'], label: 'neofetch' },
  jq: { argv: ['jq', '--version'], label: 'jq --version' },
};
async function findProject(name) {
  const projects = await listProjects();
  return projects.find((x) => x.name === name) || null;
}
// readJsonBody that reports a 400-able error instead of throwing into the
// outer 500 catch (existing routes keep their old behaviour).
async function readJsonBodySafe(req) {
  try { return { ok: true, body: await readJsonBody(req) }; }
  catch (e) { return { ok: false, error: e.message }; }
}
function projectsFile() { return path.join(STATE_DIR, 'projects.json'); }
async function readRegistry() { return readJsonFile(projectsFile(), { projects: [] }); }
function setNested(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;

## Hunk 3 — GET /api/prun route (ol-test lines 2630-2655)
      const [eng, disk, mem, images, containers, volumes, rss] = await Promise.all([
        engineStatus(), diskStats(), memStats(), listImages(), listContainers(), listVolumes(), dashboardMem(),
      ]);
      return json(res, 200, { ok: true, at: nowIso(), host: HOST_LABEL, engine: eng, disk, mem, images: { count: images.items.length, error: images.error || null }, containers: { count: containers.items.length, error: containers.error || null }, volumes: { count: volumes.items.length, error: volumes.error || null }, dashboard_rss_bytes: rss, dashboard_rss_mb: rss ? Math.round(rss / 104857.6) / 10 : null });
    }
    // O-L2: prun status for the Launcher prun tile.
    if (method === 'GET' && p === '/api/prun') {
      const available = await prunAvailable();
      const version = available ? await prunVersion() : null;
      return json(res, 200, { ok: true, available, version, path: available ? PRUN_BIN : null });
    }
    if (method === 'GET' && p === '/api/projects') return json(res, 200, { ok: true, projects: await listProjects() });
    if (method === 'GET' && p === '/api/images') { const r = await listImages(); return json(res, 200, { ok: true, ...r }); }
    if (method === 'GET' && p === '/api/containers') { const r = await listContainers(); return json(res, 200, { ok: true, ...r }); }
    if (method === 'GET' && p === '/api/volumes') { const r = await listVolumes(); return json(res, 200, { ok: true, ...r }); }
    if (method === 'GET' && p === '/api/networks') { const r = await listNetworks(); return json(res, 200, { ok: true, ...r }); }
    if (method === 'GET' && p === '/api/versions') { const r = await readVersions(); return json(res, 200, { ok: r.ok, versions: r.data, buildable: await imageBuildable(), error: r.error || null }); }
    if (method === 'GET' && p === '/api/issues') return json(res, 200, { ok: true, at: nowIso(), issues: await computeIssues() });
    if (method === 'GET' && p === '/api/actions') {
      try { const lines = (await fsp.readFile(path.join(STATE_DIR, 'actions.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).slice(-100).map((l) => JSON.parse(l)); return json(res, 200, { ok: true, actions: lines.reverse() }); }
      catch { return json(res, 200, { ok: true, actions: [] }); }
    }

    // ---- image inspect ----
    const imgInspect = p.match(/^\/api\/images\/(.+)\/inspect$/);
    if (method === 'GET' && imgInspect) {

## Hunk 4 — POST /api/jobs host-command handling (ol-test lines 3355-3380)
    // ---- jobs ----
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
