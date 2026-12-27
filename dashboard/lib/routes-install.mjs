// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import path from 'node:path';
import { BINARY_RE, DEBIAN_PKG_RE, DETECTIONS, HUB_INSTALL_STEPS, INSTALL_STEPS, INSTALL_TIMEOUT_S, InstallError, KIND_VALUES, REMOVE_STEPS, REMOVE_TIMEOUT_S, RUNTIME_INSTALL_STEPS, aptMadison, aptPolicy, aptSearch, assertAppIdFree, getInstall, hasEgressProxy, installJobRunning, loadAptKnown, loadInstallCatalog, loadInstalls, slugify } from './install-core.mjs';
import { detectGitHubRepo, readMultipartDeb, resolveDebSource } from './install-detect.mjs';
import { enqueueJob } from './jobs.mjs';
import { errJson, json, logAction } from './util.mjs';
import { normalizeHubRef, reinstallParams } from './install-remove.mjs';
import { readJsonBodySafe } from './projects.mjs';
import { safeAppId } from './desktop.mjs';

export async function routeInstall(req, res, method, p, u) {
  if (method === 'POST' && p === '/api/install/github/detect') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    try {
      const detection = await detectGitHubRepo(String(parsed.body.repo_url || ''));
      await logAction({ kind: 'install.detect', repo: detection.repo_url, build: detection.build });
      return json(res, 200, { ok: true, detection });
    } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message, e.detail);
      return errJson(res, 500, 'detection failed', e.message);
    }
  }
  if (method === 'POST' && p === '/api/install/github') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    const det = DETECTIONS.get(String(body.detection_id || ''));
    if (!det || Date.now() > det.expires_at) return errJson(res, 409, 'detection expired — detect again');
    if (!det.build) return errJson(res, 400, det.unsupported_reason || 'I could not tell how to build this repo.');
    const kind = body.kind || det.kind;
    if (!kind || !KIND_VALUES.has(kind)) return errJson(res, 400, 'kind is required — does this app open a window, run in a terminal, or open a web page?');
    const appId = slugify(det.repo);
    if (!safeAppId(appId)) return errJson(res, 400, 'That name cannot be an app id — use lowercase letters, digits, dashes.');
    try { await assertAppIdFree(appId); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message);
      return errJson(res, 500, e.message);
    }
    if (body.port !== undefined && body.port !== null && (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535)) return errJson(res, 400, 'port must be 1-65535');
    const runCommand = body.run_command || det.run_command || null;
    const params = {
      appId, method: 'github', kind, port: body.port ?? det.port ?? null, runCommand,
      entrypoint: det.entrypoint || null,
      repoUrl: det.repo_url, owner: det.owner, repo: det.repo, commit: det.commit, build: det.build,
      fromLine: det.from_line, releaseAsset: (det.build === 'deb' && det.release_assets && det.release_assets[0]) || null,
      source: det.repo_url, sourceDetail: `${det.owner}/${det.repo}@${det.commit}`,
      image: `polymath/apps/${appId}:1`, version: 1, timeout_s: INSTALL_TIMEOUT_S, dockerTemplate: det.build,
    };
    if (det.build === 'node' && runCommand && runCommand !== 'npm start') params.binary = runCommand.split(/\s+/)[0];
    else if (det.build === 'rust') params.binary = runCommand;
    else if (det.build === 'dockerfile' && runCommand) { const t = runCommand.trim().split(/\s+/); if (t.length === 1 && BINARY_RE.test(t[0])) params.binary = t[0]; }
    if (kind === 'gui') {
      params.program = `/usr/local/bin/start-${appId}.sh`;
      params.startCommand = runCommand || det.repo;
      params.memoryMb = 512;
      params.readonlyRootfs = false;
    }
    const job = await enqueueJob('app-install', `install ${appId} from GitHub ${det.owner}/${det.repo}`, params, { steps: INSTALL_STEPS });
    await logAction({ kind: 'install.github', app: appId, repo: det.repo_url, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  if (method === 'GET' && p === '/api/install/apt/search') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q || q.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9 .+_-]*$/.test(q)) return errJson(res, 400, 'q must be a package name fragment (letters, digits, space, . + _ -)');
    try {
      const matches = await aptSearch(q);
      return json(res, 200, { ok: true, matches });
    } catch (e) {
      return errJson(res, 503, 'apt search failed', e.message);
    }
  }
  if (method === 'POST' && p === '/api/install/apt') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    const pkg = String(body.package || '').trim();
    if (!DEBIAN_PKG_RE.test(pkg)) return errJson(res, 400, 'That is not a valid package name.');
    let version = body.version ?? null;
    if (version !== null && (typeof version !== 'string' || !version.trim())) return errJson(res, 400, 'version must be a string');
    const appId = pkg;
    try { await assertAppIdFree(appId); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message);
      return errJson(res, 500, e.message);
    }
    // Synchronous validation FIRST (design §5.1): a package that is
    // not in bookworm fails here with the closest matches — before
    // the kind question is ever asked.
    let policy;
    try { policy = await aptPolicy(pkg); } catch (e) { return errJson(res, 503, e.message); }
    if (!policy.candidate || policy.candidate === '(none)') {
      let matches = [];
      try { matches = (await aptSearch(pkg)).map((m) => m.name); } catch { /* search is best-effort here */ }
      return errJson(res, 400, `${pkg} is not in Debian bookworm.${matches.length ? ' Closest matches: ' + matches.slice(0, 3).join(', ') + '.' : ' No close matches.'} If it lives in another repo, link that repo — not built yet.`);
    }
    const known = await loadAptKnown();
    const kind = body.kind || known[pkg]?.kind || null;
    if (!kind || !KIND_VALUES.has(kind)) return errJson(res, 400, 'kind is required — does this app open a window, run in a terminal, or open a web page?');
    const port = body.port ?? known[pkg]?.port ?? null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return errJson(res, 400, 'port must be 1-65535');
    if (version) {
      let available = [];
      try { available = await aptMadison(pkg); } catch (e) { return errJson(res, 503, e.message); }
      if (!available.includes(version)) return errJson(res, 400, `version ${version} is not available for ${pkg}`, `available: ${available.slice(0, 5).join(', ')}`);
    } else version = policy.candidate;
    const runCommand = known[pkg]?.run_command || pkg;
    const params = {
      appId, method: 'apt', kind, port, runCommand,
      package: pkg, pkgVersion: version, recommends: body.recommends === true, binary: pkg,
      source: pkg, sourceDetail: `${pkg} ${version} (bookworm)`,
      image: `polymath/apps/${appId}:1`, version: 1, timeout_s: INSTALL_TIMEOUT_S,
      dockerTemplate: hasEgressProxy() ? 'apt-closure' : 'apt-direct',
    };
    if (kind === 'gui') {
      params.program = `/usr/local/bin/start-${appId}.sh`;
      params.startCommand = runCommand;
      params.memoryMb = 512;
      params.readonlyRootfs = false;
    }
    const job = await enqueueJob('app-install', `install ${appId} from apt (${pkg} ${version})`, params, { steps: kind === 'gui' ? RUNTIME_INSTALL_STEPS : INSTALL_STEPS });
    await logAction({ kind: 'install.apt', app: appId, package: pkg, version, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  if (method === 'POST' && p === '/api/install/deb/upload') {
    try {
      const up = await readMultipartDeb(req);
      await logAction({ kind: 'install.deb.upload', upload_id: up.id, package: up.package, version: up.version });
      return json(res, 200, { ok: true, upload: up });
    } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message, e.detail);
      return errJson(res, 500, 'upload failed', e.message);
    }
  }
  if (method === 'POST' && p === '/api/install/deb') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    let src;
    try { src = await resolveDebSource(body); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message, e.detail);
      return errJson(res, 500, e.message);
    }
    const isChrome = src.package === 'google-chrome-stable';
    const kind = body.kind || (isChrome ? 'gui' : null);
    if (!kind || !KIND_VALUES.has(kind)) return errJson(res, 400, 'kind is required — does this app open a window, run in a terminal, or open a web page?');
    const port = body.port ?? null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return errJson(res, 400, 'port must be 1-65535');
    const appId = slugify(src.package);
    if (!safeAppId(appId)) return errJson(res, 400, 'That name cannot be an app id — use lowercase letters, digits, dashes.');
    try { await assertAppIdFree(appId); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message);
      return errJson(res, 500, e.message);
    }
    const debSource = src.sourceKind === 'upload' ? { upload_id: path.basename(src.stagingFile, '.deb') } : src.sourceKind === 'path' ? { path: body.path } : { url: body.url };
    const params = {
      appId, method: 'deb', kind, port, debFile: src.stagingFile, debSource,
      package: src.package, pkgVersion: src.version, binary: src.package,
      source: src.package, sourceDetail: `${src.package} ${src.version} (${src.filename})`,
      image: `polymath/apps/${appId}:1`, version: 1, timeout_s: INSTALL_TIMEOUT_S, dockerTemplate: 'deb',
      // Entry point is resolved in fetch (debDesktopExec: the package's
      // own .desktop Exec, else the binary). No invented flags here.
      runCommand: src.package,
    };
    if (isChrome) { params.memoryMb = 2048; params.shmMb = 512; params.readonlyRootfs = false; } // no dataVolume — see fetchDeb (chown blocked in sandbox)
    if (kind === 'gui') {
      params.program = `/usr/local/bin/start-${appId}.sh`;
      params.startCommand = params.runCommand;
      if (!params.memoryMb) params.memoryMb = 512;
      params.readonlyRootfs = false;
    }
    const job = await enqueueJob('app-install', `install ${appId} from .deb (${src.package} ${src.version})`, params, { steps: kind === 'gui' ? RUNTIME_INSTALL_STEPS : INSTALL_STEPS });
    await logAction({ kind: 'install.deb', app: appId, package: src.package, version: src.version, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  if (method === 'POST' && p === '/api/install/hub') {
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const body = parsed.body || {};
    const norm = normalizeHubRef(String(body.image || ''));
    if (!norm) return errJson(res, 400, 'That is not a valid image name — use e.g. nginx or postgres:16.');
    const appId = norm.appId;
    if (!safeAppId(appId)) return errJson(res, 400, 'That name cannot be an app id — use lowercase letters, digits, dashes.');
    const gui = body.gui === true;
    let kind = gui ? 'gui' : null;
    const port = body.port ?? null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return errJson(res, 400, 'port must be 1-65535');
    if (!kind) kind = port ? 'server' : 'cli';
    try { await assertAppIdFree(appId); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message);
      return errJson(res, 500, e.message);
    }
    const params = {
      appId, method: 'hub', kind, port, ref: norm.ref, tag: norm.tag, digest: norm.digest || null,
      source: norm.ref, sourceDetail: norm.ref, image: norm.ref,
      version: norm.tag || norm.digest || 'latest', timeout_s: INSTALL_TIMEOUT_S, dockerTemplate: null,
    };
    if (kind === 'gui') { params.memoryMb = 512; params.readonlyRootfs = false; }
    const job = await enqueueJob('app-install', `install ${appId} from Docker Hub (${norm.ref})`, params, { steps: HUB_INSTALL_STEPS });
    await logAction({ kind: 'install.hub', app: appId, image: norm.ref, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  if (method === 'GET' && p === '/api/installs') {
    const d = await loadInstalls();
    return json(res, 200, {
      ok: true,
      installs: (d.installs || []).map((r) => ({
        id: r.id, method: r.method, source: r.source, kind: r.kind, image: r.image,
        version: r.version, status: r.status, installed_at: r.installed_at,
        ...(r.error ? { error: r.error } : {}),
      })),
    });
  }
  const installOne = p.match(/^\/api\/installs\/([^/]+)$/);
  if (method === 'GET' && installOne) {
    const rec = await getInstall(decodeURIComponent(installOne[1]));
    if (!rec) return errJson(res, 404, 'unknown install', installOne[1]);
    return json(res, 200, { ok: true, install: rec });
  }
  const installReinstall = p.match(/^\/api\/installs\/([^/]+)\/reinstall$/);
  if (method === 'POST' && installReinstall) {
    const id = decodeURIComponent(installReinstall[1]);
    const rec = await getInstall(id);
    if (!rec) return errJson(res, 404, 'unknown install', id);
    if (rec.status !== 'installed' && rec.status !== 'failed') return errJson(res, 409, `cannot reinstall — this install is ${rec.status}${rec.error ? ': ' + rec.error : ''}`);
    const running = await installJobRunning(id);
    if (running) return errJson(res, 409, `a job for '${id}' is already ${running.status} (job ${running.id})`);
    let params;
    try { params = await reinstallParams(rec); } catch (e) {
      if (e instanceof InstallError) return errJson(res, e.status, e.message, e.detail);
      return errJson(res, 500, e.message);
    }
    const steps = rec.method === 'hub' ? HUB_INSTALL_STEPS : INSTALL_STEPS;
    const job = await enqueueJob('app-install', `reinstall ${id} via ${rec.method}`, params, { steps });
    await logAction({ kind: 'install.reinstall', app: id, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  const installRemove = p.match(/^\/api\/installs\/([^/]+)\/remove$/);
  if (method === 'POST' && installRemove) {
    const id = decodeURIComponent(installRemove[1]);
    const rec = await getInstall(id);
    if (!rec) return errJson(res, 404, 'unknown install', id);
    const running = await installJobRunning(id);
    if (running) return errJson(res, 409, `a job for '${id}' is already ${running.status} (job ${running.id})`);
    const parsed = await readJsonBodySafe(req);
    if (!parsed.ok) return errJson(res, 400, parsed.error);
    const keepData = parsed.body.keep_data !== false; // D-SS7: keep the data volume unless explicitly told not to
    const job = await enqueueJob('app-remove', `remove ${id}`, { appId: id, record: rec, keepData, timeout_s: REMOVE_TIMEOUT_S }, { steps: REMOVE_STEPS });
    await logAction({ kind: 'install.remove', app: id, keep_data: keepData, job_id: job.id });
    return json(res, 200, { ok: true, job });
  }
  if (method === 'GET' && p === '/api/install/catalog') {
    try {
      const apps = await loadInstallCatalog();
      return json(res, 200, { ok: true, catalog: apps });
    } catch (e) {
      return errJson(res, 503, 'install catalog unreadable', e.message);
    }
  }
}
