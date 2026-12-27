// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { BINARY_RE, INSTALL_STEPS, INSTALL_TIMEOUT_S, InstallError, REMOVE_STEPS, REMOVE_TIMEOUT_S, appFolder, aptPolicy, hasEgressProxy, loadAptKnown, loadInstalls, removeDesktopOverlay, saveInstallRecord, saveInstalls, slugify } from './install-core.mjs';
import { INSTALL_STEP_FNS } from './install-steps.mjs';
import { appendJobLog, jobLogPath, saveJobs } from './jobs.mjs';
import { detectGitHubRepo, resolveDebSource } from './install-detect.mjs';
import { exists, logAction, nowIso, writeJsonFile } from './util.mjs';
import { hostPath } from './config.mjs';
import { nerdctl } from './nerdctl.mjs';
import { projectsFile, readRegistry } from './projects.mjs';


// ---- app-remove steps (design §3.5) ----
// Containers an app can leave behind. <app>-install is the runtime
// install container: installCommit removes it, but a job killed
// between runtime-install and commit (VM restart, worker crash) or a
// swallowed rm -f leaves it stopped — and a stopped container from
// the image blocks `nerdctl rmi` ("image is in use"), which used to
// fail the whole remove. <app>-run is the project-run container for
// apps that are also registered projects.
const REMOVE_CONTAINER_NAMES = (appId) => [`${appId}-run`, `polymath-${appId}`, `${appId}-verify`, `${appId}-install`];
export async function removeStop(ctx) {
  const p = ctx.job.params;
  for (const name of REMOVE_CONTAINER_NAMES(p.appId)) {
    const r = await nerdctl(['stop', name], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `stopped ${name}\n` : `stop ${name}: not running\n`);
  }
}
export async function removeContainer(ctx) {
  const p = ctx.job.params;
  for (const name of REMOVE_CONTAINER_NAMES(p.appId)) {
    const r = await nerdctl(['rm', '-f', name], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed container ${name}\n` : `remove ${name}: not present\n`);
  }
}
// Last sweep before rmi: remove ANY container created from this image,
// whatever its name (a stray *-run container from a hand run, a
// leftover verify container, anything the name list above missed).
// Without this, `nerdctl rmi` fails "image is in use" and the remove
// job dies before delete-files / remove-record ever run.
async function removeImageContainers(ctx, image) {
  const ps = await nerdctl(['ps', '-a', '--format', '{{.Names}} {{.Image}}'], { timeout: 30000 });
  if (!ps.ok) return;
  for (const line of (ps.stdout || '').split('\n')) {
    const m = line.trim().match(/^(\S+)\s+(\S+)$/);
    if (!m || m[2] !== image) continue;
    const r = await nerdctl(['rm', '-f', m[1]], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed stray container ${m[1]} (from ${image})\n` : `note: could not remove stray container ${m[1]}: ${(r.stderr || '').trim().slice(0, 200)}\n`);
  }
}
function imageAlreadyGone(stderr) {
  return /no such image|not found|no such|unknown image|does not exist/i.test(String(stderr || ''));
}
export async function removeImage(ctx) {
  const p = ctx.job.params;
  const rec = p.record;
  if (!rec || !rec.image) { await appendJobLog(ctx.job.id, 'no image recorded — nothing to remove\n'); return; }
  await removeImageContainers(ctx, rec.image);
  if (rec.image.startsWith('polymath/apps/')) {
    const r = await nerdctl(['rmi', rec.image], { timeout: 120000 });
    // A missing image is not a failure — the goal (image gone) is
    // already true. Only a real removal error fails the job.
    if (!r.ok && imageAlreadyGone(r.stderr)) { await appendJobLog(ctx.job.id, `image ${rec.image} already gone — nothing to remove\n`); return; }
    if (!r.ok) {
      // The engine is slow under load: a client-side timeout can fire
      // AFTER the server already removed the image. One re-check
      // before failing — a second rmi either removes it, or reports
      // "no such image", which is the goal already true.
      const again = await nerdctl(['rmi', rec.image], { timeout: 120000 });
      if (again.ok) { await appendJobLog(ctx.job.id, `removed image ${rec.image} (retry)\n`); return; }
      if (imageAlreadyGone(again.stderr)) { await appendJobLog(ctx.job.id, `image ${rec.image} already gone — nothing to remove\n`); return; }
      throw new Error(`could not remove image ${rec.image}: ${((r.stderr || r.error) || '').trim().split('\n').slice(-2).join(' ')}${r.timedOut ? ' (rmi timed out — engine slow)' : ''}`);
    }
    await appendJobLog(ctx.job.id, `removed image ${rec.image}\n`);
  } else {
    // Hub image: remove only if no other installed app uses it.
    const d = await loadInstalls();
    const other = (d.installs || []).some((x) => x.id !== p.appId && x.image === rec.image && x.status === 'installed');
    if (other) { await appendJobLog(ctx.job.id, `kept image ${rec.image} — another installed app uses it\n`); return; }
    const r = await nerdctl(['rmi', rec.image], { timeout: 60000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed image ${rec.image}\n` : `note: image remove said: ${(r.stderr || '').trim().slice(0, 200)}\n`);
  }
}
export async function removeFiles(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  if (await exists(dir)) { await fsp.rm(dir, { recursive: true, force: true }); await appendJobLog(ctx.job.id, `deleted apps/${p.appId}/\n`); }
  else await appendJobLog(ctx.job.id, `apps/${p.appId}/ already gone\n`);
}
export async function removeCatalog(ctx) {
  await removeDesktopOverlay(ctx.job.params.appId);
  await appendJobLog(ctx.job.id, 'removed desktop tile (if any)\n');
}
export async function removeVolume(ctx) {
  const p = ctx.job.params;
  if (p.keepData) { await appendJobLog(ctx.job.id, `kept data volume ${p.record?.data_volume || '(none)'}\n`); return; }
  if (p.record?.data_volume) {
    const r = await nerdctl(['volume', 'rm', p.record.data_volume], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed data volume ${p.record.data_volume}\n` : `note: volume remove said: ${(r.stderr || '').trim().slice(0, 200)}\n`);
  } else await appendJobLog(ctx.job.id, 'no data volume — nothing to remove\n');
}
export async function removeRecord(ctx) {
  const p = ctx.job.params;
  const d = await loadInstalls();
  d.installs = (d.installs || []).filter((x) => x.id !== p.appId);
  await saveInstalls(d);
  const reg = await readRegistry();
  if ((reg.projects || []).some((x) => x.name === p.appId)) {
    reg.projects = reg.projects.filter((x) => x.name !== p.appId);
    await writeJsonFile(projectsFile(), reg);
  }
  await appendJobLog(ctx.job.id, `removed install record ${p.appId}\n`);
}
export const REMOVE_STEP_FNS = {
  stop: removeStop,
  'remove-container': removeContainer,
  'remove-image': removeImage,
  'delete-files': removeFiles,
  'remove-catalog': removeCatalog,
  'remove-volume': removeVolume,
  'remove-record': removeRecord,
};

// ---- failed-install cleanup (design §3.5/D-SS6) ----
export async function installCleanupOnFailure(ctx, message) {
  const p = ctx.job.params;
  const jobId = ctx.job.id;
  await appendJobLog(jobId, `cleaning up failed install of ${p.appId} (partial image + generated folder)\n`);
  // Runtime install leaves a running container behind on failure — stop
  // + remove it so it does not hold the name or the Xpra window.
  if (ctx.installContainer) {
    await nerdctl(['stop', ctx.installContainer], { timeout: 30000 }).catch(() => {});
    await nerdctl(['rm', '-f', ctx.installContainer], { timeout: 30000 }).catch(() => {});
    await appendJobLog(jobId, `removed install container ${ctx.installContainer}\n`);
  }
  if (p.image && p.image.startsWith('polymath/apps/')) {
    const r = await nerdctl(['rmi', p.image], { timeout: 60000 });
    await appendJobLog(jobId, r.ok ? `removed partial image ${p.image}\n` : `note: image remove said: ${(r.stderr || '').trim().slice(0, 200)}\n`);
  }
  const dir = hostPath(appFolder(p.appId));
  if (await exists(dir)) {
    await fsp.rm(dir, { recursive: true, force: true });
    await appendJobLog(jobId, `removed generated folder apps/${p.appId}/\n`);
  }
  const rec = {
    id: p.appId, method: p.method, source: p.source, source_detail: p.sourceDetail || null,
    kind: p.kind, image: p.image, version: p.version, digest: p.digest || null,
    installed_at: nowIso(), job_id: jobId, status: 'failed', error: message,
    data_volume: p.dataVolume || null, port: p.port || null, shm_mb: p.shmMb || null,
    run_command: p.runCommand || null,
    ...(p.debSource ? { deb_source: p.debSource } : {}),
  };
  await saveInstallRecord(rec);
  const reg = await readRegistry();
  if ((reg.projects || []).some((x) => x.name === p.appId)) {
    reg.projects = reg.projects.filter((x) => x.name !== p.appId);
    await writeJsonFile(projectsFile(), reg);
  }
  await removeDesktopOverlay(p.appId);
}

// ---- the multi-step job runner (design §5.3) ----
export async function runMultiStepJob(job) {
  const isInstall = job.type === 'app-install';
  const fns = isInstall ? INSTALL_STEP_FNS : REMOVE_STEP_FNS;
  const stepNames = job.steps.length ? job.steps.map((s) => s.name) : (isInstall ? INSTALL_STEPS : REMOVE_STEPS);
  job.steps = stepNames.map((name) => ({ name, status: 'pending' }));
  job.current_step = null;
  job.status = 'running';
  job.started_at = nowIso();
  await saveJobs();
  await appendJobLog(job.id, `[${job.started_at}] ${job.label}\n`);
  const timeoutS = job.params.timeout_s || (isInstall ? INSTALL_TIMEOUT_S : REMOVE_TIMEOUT_S);
  const ctx = { job, deadline: Date.now() + timeoutS * 1000, installId: null, image: null };
  try {
    for (let i = 0; i < stepNames.length; i++) {
      const name = stepNames[i];
      if (Date.now() > ctx.deadline) throw new Error(`install timed out after ${timeoutS}s`);
      job.current_step = name;
      job.steps[i].status = 'running';
      await saveJobs();
      await appendJobLog(job.id, `\n== step ${i + 1}/${stepNames.length}: ${name} ==\n`);
      const fn = fns[name];
      if (!fn) throw new Error(`unknown install step: ${name}`);
      await fn(ctx);
      job.steps[i].status = 'done';
      await saveJobs();
    }
    job.status = 'done';
    job.finished_at = nowIso();
    job.exit_code = 0;
    job.current_step = null;
    job.result = isInstall
      ? { install_id: ctx.installId || job.params.appId, image: ctx.image || job.params.image || null, app: job.params.appId }
      : { removed: job.params.appId };
    await appendJobLog(job.id, `[${job.finished_at}] done\n`);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const idx = job.steps.findIndex((s) => s.status === 'running');
    if (idx >= 0) job.steps[idx].status = 'failed';
    // Last log lines travel with the failure so the GUI can show the
    // real cause without a second fetch (design §8).
    let tail = '';
    try {
      const log = await fsp.readFile(jobLogPath(job.id), 'utf8');
      tail = log.split('\n').filter(Boolean).slice(-6).join('\n');
    } catch { /* log not written yet */ }
    job.status = 'failed';
    job.finished_at = nowIso();
    job.exit_code = 1;
    job.current_step = null;
    job.result = msg + (tail ? `\nLast log lines:\n${tail.slice(0, 1200)}` : '');
    await appendJobLog(job.id, `FAILED: ${msg}\n`);
    if (isInstall) {
      try { await installCleanupOnFailure(ctx, msg); } catch (ce) { await appendJobLog(job.id, `cleanup note: ${ce.message}\n`); }
    }
  }
  await saveJobs();
  await logAction({ kind: 'job.finish', job_id: job.id, type: job.type, status: job.status, exit_code: job.exit_code });
}

// ---- Hub ref validation (design §3d) ----
export function normalizeHubRef(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s || s.length > 255) return null;
  if (/[\s;|&$`"\\'<>!\n\r]/.test(s) || s.includes('..')) return null;
  let tag = 'latest', digest = null;
  const at = s.indexOf('@');
  if (at !== -1) {
    digest = s.slice(at + 1);
    s = s.slice(0, at);
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null;
  } else {
    const colon = s.lastIndexOf(':');
    const slash = s.lastIndexOf('/');
    if (colon > slash) { tag = s.slice(colon + 1); s = s.slice(0, colon); }
  }
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(s)) return null;
  if (!digest && !/^[A-Za-z0-9._-]+$/.test(tag)) return null;
  const parts = s.split('/');
  let ref;
  if (parts.length === 1) ref = `docker.io/library/${s}`;
  else if (parts.length === 2 && !/[.:]/.test(parts[0])) ref = `docker.io/${s}`;
  else ref = s;
  if (digest) ref += `@${digest}`;
  else ref += `:${tag}`;
  const appId = slugify(parts[parts.length - 1]);
  if (!appId) return null;
  return { ref, tag: digest ? null : tag, digest, appId };
}

// Rebuild install params for a reinstall from the stored record
// (design §3.5: re-resolve → rebuild → bump :n, keep the data volume).
export async function reinstallParams(rec) {
  const version = typeof rec.version === 'number' ? rec.version + 1 : 1;
  if (rec.method === 'apt') {
    const policy = await aptPolicy(rec.source);
    if (!policy.candidate || policy.candidate === '(none)') throw new InstallError(400, `${rec.source} is not in Debian bookworm any more.`);
    const known = await loadAptKnown();
    const k = known[rec.source] || {};
    return {
      appId: rec.id, method: 'apt', kind: rec.kind, port: rec.port || k.port || null,
      runCommand: rec.run_command || k.run_command || rec.source,
      package: rec.source, pkgVersion: policy.candidate, recommends: false, binary: rec.source,
      source: rec.source, sourceDetail: `${rec.source} ${policy.candidate} (bookworm)`,
      image: `polymath/apps/${rec.id}:${version}`, version, timeout_s: INSTALL_TIMEOUT_S,
      dockerTemplate: hasEgressProxy() ? 'apt-closure' : 'apt-direct',
      ...(rec.kind === 'gui' ? { program: `/usr/local/bin/start-${rec.id}.sh`, startCommand: rec.run_command || rec.source, memoryMb: 512, readonlyRootfs: false } : {}),
    };
  }
  if (rec.method === 'github') {
    const det = await detectGitHubRepo(rec.source);
    if (!det.build) throw new InstallError(400, det.unsupported_reason || 'I could not tell how to build this repo any more.');
    const params = {
      appId: rec.id, method: 'github', kind: rec.kind, port: rec.port ?? det.port ?? null,
      runCommand: rec.run_command || det.run_command || null,
      repoUrl: det.repo_url, owner: det.owner, repo: det.repo, commit: det.commit, build: det.build,
      fromLine: det.from_line, releaseAsset: (det.build === 'deb' && det.release_assets && det.release_assets[0]) || null,
      source: det.repo_url, sourceDetail: `${det.owner}/${det.repo}@${det.commit}`,
      image: `polymath/apps/${rec.id}:${version}`, version, timeout_s: INSTALL_TIMEOUT_S,
      dockerTemplate: det.build,
    };
    if (det.build === 'node' && params.runCommand && params.runCommand !== 'npm start') params.binary = params.runCommand.split(/\s+/)[0];
    else if (det.build === 'rust') params.binary = params.runCommand;
    else if (det.build === 'dockerfile' && params.runCommand) { const t = params.runCommand.trim().split(/\s+/); if (t.length === 1 && BINARY_RE.test(t[0])) params.binary = t[0]; }
    if (rec.kind === 'gui') { params.program = `/usr/local/bin/start-${rec.id}.sh`; params.startCommand = params.runCommand || rec.id; params.memoryMb = 512; params.readonlyRootfs = false; }
    return params;
  }
  if (rec.method === 'deb') {
    if (!rec.deb_source) throw new InstallError(409, 'this .deb install has no recorded source — upload the .deb again');
    const body = rec.deb_source.upload_id ? { upload_id: rec.deb_source.upload_id } : rec.deb_source.path ? { path: rec.deb_source.path } : { url: rec.deb_source.url };
    const src = await resolveDebSource(body);
    const isChrome = src.package === 'google-chrome-stable';
    const params = {
      appId: rec.id, method: 'deb', kind: rec.kind, port: rec.port || null,
      debFile: src.stagingFile, debSource: rec.deb_source, package: src.package, pkgVersion: src.version, binary: src.package,
      source: src.package, sourceDetail: `${src.package} ${src.version} (${src.filename})`,
      image: `polymath/apps/${rec.id}:${version}`, version, timeout_s: INSTALL_TIMEOUT_S, dockerTemplate: 'deb',
      // Entry point is resolved in fetch (debDesktopExec). No invented flags.
      runCommand: src.package,
    };
    // Chrome resources (memory + shm + writable rootfs) — NO named data
    // volume: a named volume mounted at /home/polymath for a USER
    // polymath container makes containerd chown the volume, and this
    // sandbox blocks chown (EPERM, even as root) — the Desktop launch
    // then fails to start. Chrome launches like every other GUI app
    // without it; profile persistence is a follow-up for when chown
    // works (e.g. the laptop). Verified 2026-12-27.
    if (isChrome) { params.memoryMb = 2048; params.shmMb = 512; params.readonlyRootfs = false; }
    if (rec.kind === 'gui') { params.program = `/usr/local/bin/start-${rec.id}.sh`; params.startCommand = params.runCommand; if (!params.memoryMb) params.memoryMb = 512; params.readonlyRootfs = false; }
    return params;
  }
  if (rec.method === 'hub') {
    return {
      appId: rec.id, method: 'hub', kind: rec.kind, port: rec.port || null,
      ref: rec.source, tag: typeof rec.version === 'string' ? rec.version : 'latest', digest: rec.digest || null,
      source: rec.source, sourceDetail: rec.source, image: rec.source, version: rec.version,
      timeout_s: INSTALL_TIMEOUT_S, dockerTemplate: null,
      ...(rec.kind === 'gui' ? { memoryMb: 512, readonlyRootfs: false } : {}),
    };
  }
  throw new InstallError(400, `cannot reinstall method ${rec.method}`);
}
