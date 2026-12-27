// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HOST_LABEL, PRUN_BIN, SETTABLE_KEYS, STATE_DIR, hostPath } from './config.mjs';
import { computeIssues, configFields, effectiveNetwork, envFileInfo, envFilePath, findProject, imageBuildable, listProjects, loadProjectYaml, probeHealth, projectsFile, readJsonBodySafe, readRegistry, saveProjectYaml, setNested } from './projects.mjs';
import { dashboardMem, diskStats, engineStatus, listContainers, listImages, listNetworks, listVolumes, memStats, prunAvailable, prunVersion, readVersions } from './system.mjs';
import { dumpYaml, isInt, parseYaml, validatePolymathYaml } from './yaml.mjs';
import { enqueueJob } from './jobs.mjs';
import { errJson, errStructured, json, logAction, nowIso, readTextBody, safeContainerName, safeImageRef, safeName, writeJsonFile } from './util.mjs';
import { nerdctl } from './nerdctl.mjs';

export async function routeCore(req, res, method, p, u) {
  if (method === 'GET' && p === '/api/status') {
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
    const ref = decodeURIComponent(imgInspect[1]);
    if (!safeImageRef(ref)) return errJson(res, 400, 'invalid image reference');
    const r = await nerdctl(['inspect', ref]);
    if (!r.ok) return errJson(res, 404, 'inspect failed', r.stderr.trim().slice(0, 300));
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* raw */ }
    return json(res, 200, { ok: true, inspect: parsed, raw: parsed ? null : r.stdout.slice(0, 4000) });
  }

  // ---- project detail / config / health probe ----
  const projMatch = p.match(/^\/api\/projects\/([^/]+)$/);
  if (method === 'GET' && projMatch) {
    const name = decodeURIComponent(projMatch[1]);
    const projects = await listProjects();
    const found = projects.find((x) => x.name === name);
    // ERROR HANDLING (polish): "app not found" carries an Install action.
    if (!found) return errStructured(res, 404, { error: 'App not found', reason: `"${name}" is not registered on this dashboard.`, retryable: false, action: { type: 'install', label: 'Install app' } });
    return json(res, 200, { ok: true, project: found });
  }
  const cfgMatch = p.match(/^\/api\/projects\/([^/]+)\/config$/);
  if (cfgMatch) {
    const name = decodeURIComponent(cfgMatch[1]);
    const projects = await listProjects();
    const found = projects.find((x) => x.name === name);
    if (!found) return errJson(res, 404, 'unknown project');
    if (method === 'GET') {
      const yamlPath = path.join(hostPath(found.folder), 'polymath.yaml');
      const text = found.polymath_yaml ? await fsp.readFile(yamlPath, 'utf8') : '';
      return json(res, 200, { ok: true, project: name, exists: found.polymath_yaml, yaml: text });
    }
    if (method === 'POST') {
      // Validate first, write only if valid. Never half-applied.
      const text = await readTextBody(req);
      let cfg;
      try { cfg = parseYaml(text); } catch (e) { return errJson(res, 400, 'YAML parse error', e.message); }
      const errs = validatePolymathYaml(cfg);
      if (errs.length) return errJson(res, 400, 'validation failed', errs.join('; '));
      if (!found.folder_exists) return errJson(res, 400, 'project folder is not on this host', found.folder);
      await fsp.mkdir(hostPath(found.folder), { recursive: true });
      await fsp.writeFile(path.join(hostPath(found.folder), 'polymath.yaml'), dumpYaml(cfg) + '\n', 'utf8');
      await logAction({ kind: 'config.write', project: name, keys: Object.keys(cfg) });
      return json(res, 200, { ok: true, project: name, message: 'polymath.yaml validated and written' });
    }
  }
  // ---- structured config (gui-design §2.3): the 14 settable keys only.
  // Validate first, write nothing on any error. Saving rewrites the
  // yaml — comments and hand formatting are lost (same as the
  // full-YAML save and prun config set).
  const cfgField = p.match(/^\/api\/projects\/([^/]+)\/config\/field$/);
  if (method === 'POST' && cfgField) {
    const name = decodeURIComponent(cfgField[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!SETTABLE_KEYS.has(body.key)) return errJson(res, 400, 'unknown or read-only config key', String(body.key));
    if (!('value' in body)) return errJson(res, 400, 'value is required');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    setNested(loaded.cfg, body.key, body.value);
    const writeErr = await saveProjectYaml(loaded.yamlPath, loaded.cfg);
    if (writeErr) return errJson(res, 400, writeErr);
    await logAction({ kind: 'config.field', project: name, key: body.key });
    return json(res, 200, { ok: true, project: name, key: body.key, value: body.value });
  }
  const cfgFields = p.match(/^\/api\/projects\/([^/]+)\/config\/fields$/);
  if (method === 'GET' && cfgFields) {
    const name = decodeURIComponent(cfgFields[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    const fields = configFields(loaded.cfg);
    const declared = fields['sandbox.network'];
    return json(res, 200, {
      ok: true, project: name, fields,
      effective_network: await effectiveNetwork(name, declared),
      restart: null, restart_supported: false,
    });
  }
  const cfgPorts = p.match(/^\/api\/projects\/([^/]+)\/config\/ports$/);
  if (method === 'POST' && cfgPorts) {
    const name = decodeURIComponent(cfgPorts[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!Array.isArray(body.ports)) return errJson(res, 400, 'ports must be a list');
    const ports = [];
    for (const [i, prt] of body.ports.entries()) {
      if (!prt || typeof prt !== 'object') return errJson(res, 400, `ports[${i}] must be a mapping`);
      ports.push({
        container: prt.container,
        host: prt.host ?? prt.container,
        protocol: prt.protocol ?? 'tcp',
        publish: prt.publish ?? true,
      });
    }
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    loaded.cfg.ports = ports;
    const writeErr = await saveProjectYaml(loaded.yamlPath, loaded.cfg);
    if (writeErr) return errJson(res, 400, writeErr);
    await logAction({ kind: 'config.ports', project: name, count: ports.length });
    return json(res, 200, { ok: true, project: name, ports });
  }
  const cfgServices = p.match(/^\/api\/projects\/([^/]+)\/config\/services$/);
  if (method === 'POST' && cfgServices) {
    const name = decodeURIComponent(cfgServices[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!Array.isArray(body.services)) return errJson(res, 400, 'services must be a list');
    for (const [i, s] of body.services.entries()) {
      if (!s || typeof s !== 'object') return errJson(res, 400, `services[${i}] must be a mapping`);
      if (typeof s.name !== 'string' || !s.name.trim()) return errJson(res, 400, `services[${i}].name is required`);
      if (typeof s.image !== 'string' || !s.image.trim()) return errJson(res, 400, `services[${i}].image is required`);
      if (s.volumes !== undefined && (!Array.isArray(s.volumes) || s.volumes.some((v) => typeof v !== 'string'))) return errJson(res, 400, `services[${i}].volumes must be a list of strings`);
      if (s.env_file !== undefined && typeof s.env_file !== 'string') return errJson(res, 400, `services[${i}].env_file must be a string`);
    }
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    loaded.cfg.services = body.services.map((s) => {
      const out = { name: s.name, image: s.image };
      if (s.volumes !== undefined) out.volumes = s.volumes;
      if (s.env_file !== undefined) out.env_file = s.env_file;
      return out;
    });
    const writeErr = await saveProjectYaml(loaded.yamlPath, loaded.cfg);
    if (writeErr) return errJson(res, 400, writeErr);
    await logAction({ kind: 'config.services', project: name, count: loaded.cfg.services.length });
    return json(res, 200, { ok: true, project: name, services: loaded.cfg.services });
  }
  // ---- env vars (gui-design §2.4): VALUES ARE NEVER RETURNED by any
  // route. Keys only; values cross the wire into the file, never back.
  const envGet = p.match(/^\/api\/projects\/([^/]+)\/env$/);
  if (method === 'GET' && envGet) {
    const name = decodeURIComponent(envGet[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    const cfg = loaded.cfg;
    const main = await envFileInfo(envFilePath(found, cfg));
    const services = [];
    for (const s of (cfg.services || [])) {
      const info = await envFileInfo(s.env_file ? (path.isAbsolute(s.env_file) ? s.env_file : path.join(hostPath(found.folder), s.env_file)) : null);
      services.push({ name: s.name, env_file: s.env_file ?? null, exists: info.exists, keys: info.keys });
    }
    return json(res, 200, { ok: true, project: name, env_file: cfg.env_file ?? null, env_file_exists: main.exists, line_count: main.line_count, keys: main.keys, services });
  }
  const envFileSet = p.match(/^\/api\/projects\/([^/]+)\/env\/file$/);
  if (method === 'POST' && envFileSet) {
    const name = decodeURIComponent(envFileSet[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!('path' in body)) return errJson(res, 400, 'path is required');
    if (body.path !== null && (typeof body.path !== 'string' || !body.path.trim())) return errJson(res, 400, 'path must be a non-empty string or null');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    if (body.path === null) delete loaded.cfg.env_file;
    else loaded.cfg.env_file = body.path;
    const writeErr = await saveProjectYaml(loaded.yamlPath, loaded.cfg);
    if (writeErr) return errJson(res, 400, writeErr);
    await logAction({ kind: 'env.file.set', project: name, env_file: body.path });
    return json(res, 200, { ok: true, project: name, env_file: body.path });
  }
  const envKeySet = p.match(/^\/api\/projects\/([^/]+)\/env\/key$/);
  if (method === 'POST' && envKeySet) {
    const name = decodeURIComponent(envKeySet[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (typeof body.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(body.key)) return errJson(res, 400, 'key must match /^[A-Za-z_][A-Za-z0-9_]*$/');
    if (typeof body.value !== 'string' || /[\r\n]/.test(body.value)) return errJson(res, 400, 'value must be a string without newlines');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    const fp = envFilePath(found, loaded.cfg);
    if (!fp) return errJson(res, 409, 'no env_file configured — set one first');
    let text = '';
    try { text = await fsp.readFile(fp, 'utf8'); } catch { /* missing file — created below */ }
    const lines = text === '' ? [] : text.split('\n');
    let replaced = false;
    const out = [];
    for (const line of lines) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
      if (m && m[1] === body.key) { if (!replaced) { out.push(`${body.key}=${body.value}`); replaced = true; } continue; }
      out.push(line);
    }
    if (!replaced) out.push(`${body.key}=${body.value}`);
    while (out.length && out[out.length - 1] === '') out.pop();
    await fsp.mkdir(path.dirname(fp), { recursive: true });
    await fsp.writeFile(fp, out.join('\n') + (out.length ? '\n' : ''), 'utf8');
    await logAction({ kind: 'env.key.set', project: name, key: body.key });
    return json(res, 200, { ok: true, project: name, key: body.key, updated: true });
  }
  const envKeyDel = p.match(/^\/api\/projects\/([^/]+)\/env\/key\/([^/]+)$/);
  if (method === 'DELETE' && envKeyDel) {
    const name = decodeURIComponent(envKeyDel[1]);
    const key = decodeURIComponent(envKeyDel[2]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return errJson(res, 400, 'key must match /^[A-Za-z_][A-Za-z0-9_]*$/');
    const loaded = await loadProjectYaml(found);
    if (loaded.error) return errJson(res, 400, loaded.error);
    const fp = envFilePath(found, loaded.cfg);
    if (!fp) return json(res, 200, { ok: true, project: name, key, removed: false });
    let text = '';
    try { text = await fsp.readFile(fp, 'utf8'); } catch { return json(res, 200, { ok: true, project: name, key, removed: false }); }
    const kept = [];
    let removed = false;
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
      if (m && m[1] === key) { removed = true; continue; }
      kept.push(line);
    }
    if (removed) {
      while (kept.length && kept[kept.length - 1] === '') kept.pop();
      await fsp.writeFile(fp, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8');
      await logAction({ kind: 'env.key.remove', project: name, key });
    }
    return json(res, 200, { ok: true, project: name, key, removed });
  }
  const healthMatch = p.match(/^\/api\/projects\/([^/]+)\/health$/);
  if (method === 'POST' && healthMatch) {
    const name = decodeURIComponent(healthMatch[1]);
    const rec = await probeHealth(name);
    if (!rec.ok) return errJson(res, 400, rec.error);
    return json(res, 200, { ok: true, ...rec });
  }

  // ---- project lifecycle via prun, as jobs (gui-design §2.2) ----
  // NOTE (F1 real fix, 2026-12-25): jobs pass `found.folder` — the HOST
  // path — NOT hostPath(found.folder). The containerd shim (on the host)
  // stats the folder when creating the nested container, so a
  // container-local path (/workspace/projects/...) fails there ("No such
  // file or directory"). The host path works on BOTH sides because
  // start-dashboard.sh mounts the projects dir at its identical host
  // path inside the container. hostPath() is still used for server-side
  // file reads (yaml, env) where the container path is correct.
  const projRun = p.match(/^\/api\/projects\/([^/]+)\/run$/);
  if (method === 'POST' && projRun) {
    const name = decodeURIComponent(projRun[1]);
    const found = await findProject(name);
    // ERROR HANDLING (polish): "app not found" carries an Install action.
    if (!found) return errStructured(res, 404, { error: 'App not found', reason: `"${name}" is not registered on this dashboard.`, retryable: false, action: { type: 'install', label: 'Install app' } });
    if (!await prunAvailable()) return errJson(res, 409, 'prun not available on this host', PRUN_BIN);
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (body.no_build !== undefined && typeof body.no_build !== 'boolean') return errJson(res, 400, 'no_build must be true/false');
    if (body.env_file !== undefined && typeof body.env_file !== 'string') return errJson(res, 400, 'env_file must be a string');
    const ports = [];
    if (body.ports !== undefined) {
      if (!Array.isArray(body.ports)) return errJson(res, 400, 'ports must be a list');
      for (const [i, prt] of body.ports.entries()) {
        if (!prt || typeof prt !== 'object' || !isInt(prt.host) || prt.host < 1 || prt.host > 65535 || !isInt(prt.container) || prt.container < 1 || prt.container > 65535) return errJson(res, 400, `ports[${i}] needs host and container, each 1-65535`);
        ports.push({ host: prt.host, container: prt.container });
      }
    }
    const job = await enqueueJob('project-run', `run project ${name}`, { project: name, folder: found.folder, no_build: !!body.no_build, env_file: body.env_file || null, ports });
    return json(res, 200, { ok: true, job, container_name: `${name}-run` });
  }
  const projStop = p.match(/^\/api\/projects\/([^/]+)\/stop$/);
  if (method === 'POST' && projStop) {
    const name = decodeURIComponent(projStop[1]);
    const found = await findProject(name);
    // ERROR HANDLING (polish): "app not found" carries an Install action.
    if (!found) return errStructured(res, 404, { error: 'App not found', reason: `"${name}" is not registered on this dashboard.`, retryable: false, action: { type: 'install', label: 'Install app' } });
    const containers = await listContainers();
    const exists = (containers.items || []).some((c) => c.name === `${name}-run`);
    const job = await enqueueJob('project-stop', `stop project ${name}`, { project: name, container: `${name}-run`, missing: !exists });
    return json(res, 200, { ok: true, job, container_name: `${name}-run` });
  }
  const projRestart = p.match(/^\/api\/projects\/([^/]+)\/restart$/);
  if (method === 'POST' && projRestart) {
    const name = decodeURIComponent(projRestart[1]);
    const found = await findProject(name);
    // ERROR HANDLING (polish): "app not found" carries an Install action.
    if (!found) return errStructured(res, 404, { error: 'App not found', reason: `"${name}" is not registered on this dashboard.`, retryable: false, action: { type: 'install', label: 'Install app' } });
    const containers = await listContainers();
    const exists = (containers.items || []).some((c) => c.name === `${name}-run`);
    const job = await enqueueJob('project-restart', `restart project ${name}`, { project: name, container: `${name}-run`, missing: !exists });
    return json(res, 200, { ok: true, job, container_name: `${name}-run` });
  }
  const projBuild = p.match(/^\/api\/projects\/([^/]+)\/build$/);
  if (method === 'POST' && projBuild) {
    const name = decodeURIComponent(projBuild[1]);
    const found = await findProject(name);
    // ERROR HANDLING (polish): "app not found" carries an Install action.
    if (!found) return errStructured(res, 404, { error: 'App not found', reason: `"${name}" is not registered on this dashboard.`, retryable: false, action: { type: 'install', label: 'Install app' } });
    if (!await prunAvailable()) return errJson(res, 409, 'prun not available on this host', PRUN_BIN);
    const job = await enqueueJob('project-build', `build project ${name}`, { project: name, folder: found.folder });
    return json(res, 200, { ok: true, job });
  }
  const projTest = p.match(/^\/api\/projects\/([^/]+)\/test$/);
  if (method === 'POST' && projTest) {
    const name = decodeURIComponent(projTest[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    if (!await prunAvailable()) return errJson(res, 409, 'prun not available on this host', PRUN_BIN);
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (body.smoke !== undefined && typeof body.smoke !== 'boolean') return errJson(res, 400, 'smoke must be true/false');
    const job = await enqueueJob('project-test', `test project ${name}`, { project: name, folder: found.folder, smoke: !!body.smoke });
    return json(res, 200, { ok: true, job });
  }
  const projClean = p.match(/^\/api\/projects\/([^/]+)\/clean$/);
  if (method === 'POST' && projClean) {
    const name = decodeURIComponent(projClean[1]);
    const found = await findProject(name);
    if (!found) return errJson(res, 404, 'unknown project');
    if (!await prunAvailable()) return errJson(res, 409, 'prun not available on this host', PRUN_BIN);
    const job = await enqueueJob('project-clean', `clean project ${name}`, { project: name, folder: found.folder });
    return json(res, 200, { ok: true, job });
  }
  // ---- project register / unregister (gui-design §2.2) ----
  if (method === 'POST' && p === '/api/projects') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    if (!safeName(body.name)) return errJson(res, 400, 'invalid project name');
    if (typeof body.folder !== 'string' || !path.isAbsolute(body.folder)) return errJson(res, 400, 'folder must be an absolute path');
    if (!await exists(hostPath(body.folder))) return errJson(res, 400, 'folder does not exist on this host', body.folder);
    const reg = await readRegistry();
    if ((reg.projects || []).some((x) => x.name === body.name)) return errJson(res, 400, 'project already registered', body.name);
    const entry = { name: body.name, folder: body.folder, pilot: body.pilot ?? null };
    reg.projects = [...(reg.projects || []), entry];
    await writeJsonFile(projectsFile(), reg);
    await logAction({ kind: 'project.register', project: body.name, folder: body.folder });
    return json(res, 200, { ok: true, project: entry });
  }
  const projDelete = p.match(/^\/api\/projects\/([^/]+)$/);
  if (method === 'DELETE' && projDelete) {
    const name = decodeURIComponent(projDelete[1]);
    const reg = await readRegistry();
    if (!(reg.projects || []).some((x) => x.name === name)) return errJson(res, 404, 'unknown project');
    const containers = await listContainers();
    const running = (containers.items || []).filter((c) => ((c.name || '').includes(name) || (c.image || '').includes(name)) && /^Up\b/.test(c.status || ''));
    if (running.length) return errJson(res, 409, 'project has running containers — stop them first', running.map((c) => c.name || c.id).join(', '));
    reg.projects = (reg.projects || []).filter((x) => x.name !== name);
    await writeJsonFile(projectsFile(), reg);
    await logAction({ kind: 'project.unregister', project: name });
    return json(res, 200, { ok: true, removed: name });
  }

  // ---- container actions (all go through the job queue) ----
  // === ERROR HANDLING (polish) === pre-checks: starting/stopping/
  // restarting/removing a container that is not there (or already in
  // the target state) answers at once with a structured error instead
  // of a job that fails later with raw nerdctl text.
  const contAction = p.match(/^\/api\/containers\/([^/]+)\/(start|stop|restart|remove)$/);
  if (method === 'POST' && contAction) {
    const name = decodeURIComponent(contAction[1]);
    const action = contAction[2];
    if (!safeContainerName(name)) return errStructured(res, 400, { error: 'That container name is not valid', reason: 'Container names use letters, digits, dots, dashes and underscores.', retryable: false, action: { type: 'none' } });
    const known = await listContainers();
    if (known.ok) {
      const cur = (known.items || []).find((c) => c.name === name);
      if (!cur) return errStructured(res, 404, { error: 'Container not found', reason: `No container called "${name}" — it may have been removed.`, retryable: false, action: { type: 'none' } });
      const up = /^Up\b/.test(cur.status || '');
      if (action === 'start' && up) return errStructured(res, 409, { error: 'Already running', reason: `"${name}" is already running — there is nothing to start.`, retryable: false, action: { type: 'view-logs', label: 'View logs' }, container: name });
      if (action === 'stop' && !up) return errStructured(res, 409, { error: 'Already stopped', reason: `"${name}" is not running — there is nothing to stop.`, retryable: false, action: { type: 'view-logs', label: 'View logs' }, container: name });
    }
    const type = action === 'remove' ? 'container-remove' : `container-${action}`;
    const job = await enqueueJob(type, `${action} container ${name}`, { name });
    return json(res, 200, { ok: true, job });
  }
  const contLogs = p.match(/^\/api\/containers\/([^/]+)\/logs$/);
  if (method === 'GET' && contLogs) {
    const name = decodeURIComponent(contLogs[1]);
    if (!safeContainerName(name)) return errJson(res, 400, 'invalid container name');
    const tail = Math.min(Number(u.searchParams.get('tail') || 200), 1000);
    const r = await nerdctl(['logs', '--tail', String(tail), name]);
    if (!r.ok) return errJson(res, 404, 'logs failed', r.stderr.trim().slice(0, 300));
    return json(res, 200, { ok: true, name, logs: r.stdout });
  }
}
