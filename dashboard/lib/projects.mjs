// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { ADAPTER, ENGINE_LOG, HOST, NERDCTL_BIN, NERDCTL_NS, PORT, PROJECT_HOME, STATE_DIR, WORKSPACE_PROJECTS, hostPath } from './config.mjs';
import { dashboardMem, diskStats, engineStatus, listContainers, listNetworks, readVersions } from './system.mjs';
import { dumpYaml, parseYaml, validatePolymathYaml } from './yaml.mjs';
import { exists, nowIso, readJsonBody, readJsonFile, writeJsonFile } from './util.mjs';

export async function findProject(name) {
  const projects = await listProjects();
  return projects.find((x) => x.name === name) || null;
}
// readJsonBody that reports a 400-able error instead of throwing into the
// outer 500 catch (existing routes keep their old behaviour).
export async function readJsonBodySafe(req) {
  try { return { ok: true, body: await readJsonBody(req) }; }
  catch (e) { return { ok: false, error: e.message }; }
}
export function projectsFile() { return path.join(STATE_DIR, 'projects.json'); }
export async function readRegistry() { return readJsonFile(projectsFile(), { projects: [] }); }
export function setNested(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] === null || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}
// Load a project's polymath.yaml. Returns {cfg, yamlPath} or {error}.
export async function loadProjectYaml(found) {
  const yamlPath = path.join(hostPath(found.folder), 'polymath.yaml');
  if (!found.polymath_yaml) return { error: 'no polymath.yaml for this project' };
  try {
    const cfg = parseYaml(await fsp.readFile(yamlPath, 'utf8'));
    return { cfg, yamlPath };
  } catch (e) { return { error: 'YAML parse error: ' + e.message }; }
}
// Validate-first write (same rule as the full-YAML route): returns an
// error string, or null on success. Writes nothing on any error.
export async function saveProjectYaml(yamlPath, cfg) {
  const errs = validatePolymathYaml(cfg);
  if (errs.length) return errs.join('; ');
  await fsp.writeFile(yamlPath, dumpYaml(cfg) + '\n', 'utf8');
  return null;
}
// The 14 settable keys with current values; defaults filled from §1.
export function configFields(cfg) {
  const sb = (cfg && cfg.sandbox) || {};
  const rt = (cfg && cfg.runtime) || {};
  return {
    'sandbox.memory_mb': sb.memory_mb ?? 512,
    'sandbox.cpu': sb.cpu ?? 1.0,
    'sandbox.pids': sb.pids ?? 256,
    'sandbox.disk_mb': sb.disk_mb ?? null,
    'sandbox.network': sb.network ?? 'internal-only',
    'sandbox.readonly_rootfs': sb.readonly_rootfs ?? true,
    'sandbox.cap_drop': sb.cap_drop ?? ['NET_RAW', 'MKNOD'],
    'runtime.language': rt.language ?? null,
    'runtime.version': rt.version ?? null,
    'runtime.image': rt.image ?? null,
    'run.command': (cfg.run && cfg.run.command) ?? null,
    'build.command': (cfg.build && cfg.build.command) ?? null,
    'install.command': (cfg.install && cfg.install.command) ?? null,
    'project': (cfg && cfg.project) ?? null,
  };
}
// Effective network (gui-design §2.5, decision #31): VM adapter → always
// host; laptop adapter maps the declared policy. Bridge availability on
// the laptop is checked against the live network list.
export async function effectiveNetwork(project, declared) {
  if (ADAPTER === 'sandbox-vm') return 'host';
  const d = declared || 'internal-only';
  if (d === 'none') return 'none';
  if (d === 'internal-only') return `polymath-${project}-internal`;
  if (d === 'full') {
    const nets = await listNetworks();
    const hasBridge = (nets.items || []).some((n) => n.name === 'bridge' || n.driver === 'bridge');
    return hasBridge ? 'bridge' : 'full (bridge unavailable on this host)';
  }
  return d;
}
// --- env files (gui-design §2.4): keys only, values never leave the disk.
export function envFilePath(project, cfg) {
  if (!cfg || !cfg.env_file) return null;
  const p = cfg.env_file;
  return path.isAbsolute(p) ? p : path.join(hostPath(project.folder), p);
}
export function parseEnvKeys(text) {
  const keys = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !keys.includes(k)) keys.push(k);
  }
  return keys;
}
export async function envFileInfo(filePath) {
  if (!filePath) return { exists: false, line_count: null, keys: [] };
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { exists: true, line_count: lines.length, keys: parseEnvKeys(text) };
  } catch { return { exists: false, line_count: null, keys: [] }; }
}
// --- image builds (gui-design §2.8): buildable iff the Dockerfile exists
// under images/<lang>/ AND versions.yaml pins version + sha256.
export const BUILDABLE_LANGS = ['node', 'rust', 'python', 'go', 'jdk'];
export async function imageBuildable() {
  const ver = await readVersions();
  const out = {};
  for (const lang of BUILDABLE_LANGS) {
    const hasDockerfile = await exists(path.join(PROJECT_HOME, 'images', lang, 'Dockerfile'));
    const v = ver.data && ver.data[lang];
    out[lang] = hasDockerfile && !!v && typeof v.version === 'string' && typeof v.sha256 === 'string';
  }
  return out;
}
// --- global config (gui-design §2.7): stored values over defaults.
export const GLOBAL_DEFAULTS = {
  prune_days: 30,
  sandbox_defaults: { memory_mb: 512, cpu: 1.0, pids: 256, disk_mb: null, network: 'internal-only', readonly_rootfs: true, cap_drop: ['NET_RAW', 'MKNOD'] },
  registry: null,
  proxy: { http_proxy: null, https_proxy: null, no_proxy: null },
  log_level: 'info',
};
export async function readGlobalMerged() {
  const stored = await readJsonFile(path.join(STATE_DIR, 'global.json'), {});
  return {
    ...GLOBAL_DEFAULTS,
    ...stored,
    sandbox_defaults: { ...GLOBAL_DEFAULTS.sandbox_defaults, ...(stored.sandbox_defaults || {}) },
    proxy: { ...GLOBAL_DEFAULTS.proxy, ...(stored.proxy || {}) },
  };
}
export async function globalWithDisplay() {
  const g = await readGlobalMerged();
  return {
    ...g,
    engine: { nerdctl_bin: NERDCTL_BIN, namespace: NERDCTL_NS, adapter: ADAPTER },
    storage: { projects_dir: WORKSPACE_PROJECTS, state_dir: STATE_DIR, polymath_home: PROJECT_HOME },
    dashboard: { port: PORT, host: HOST, rss_bytes: await dashboardMem() },
  };
}
export async function listProjects() {
  const reg = await readJsonFile(path.join(STATE_DIR, 'projects.json'), { projects: [] });
  const containers = await listContainers();
  const byImage = new Map();
  const out = [];
  for (const p of (reg.projects || [])) {
    const folderExists = await exists(hostPath(p.folder));
    const yamlPath = path.join(hostPath(p.folder), 'polymath.yaml');
    const yamlExists = folderExists && await exists(yamlPath);
    let cfg = null, cfgError = null;
    if (yamlExists) {
      try { cfg = parseYaml(await fsp.readFile(yamlPath, 'utf8')); } catch (e) { cfgError = e.message; }
    }
    const related = (containers.items || []).filter((c) => (c.name || '').includes(p.name) || (c.image || '').includes(p.name));
    out.push({ name: p.name, pilot: p.pilot || null, folder: p.folder, folder_exists: folderExists, polymath_yaml: yamlExists, config: cfg, config_error: cfgError, containers: related, health: (await readJsonFile(path.join(STATE_DIR, 'health.json'), {}))[p.name] || null });
  }
  return out;
}
export async function probeHealth(project) {
  // curl-verified only: a project is live iff its health endpoint answers.
  const projects = await listProjects();
  const p = projects.find((x) => x.name === project);
  if (!p) return { ok: false, error: 'unknown project' };
  if (!p.config || !p.config.health || !p.config.health.http) return { ok: false, error: 'no health.http declared in polymath.yaml' };
  const h = p.config.health.http;
  const port = h.port || (p.config.ports && p.config.ports[0] && p.config.ports[0].host) || 3000;
  const url = `http://127.0.0.1:${port}${h.path || '/'}`;
  const timeoutMs = ((p.config.health.timeout_s || 5) * 1000);
  const started = Date.now();
  let rec = { project, url, at: nowIso(), status: null, ms: null, live: false, error: null };
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(url, { signal: ctl.signal, redirect: 'manual' });
    clearTimeout(t);
    rec.status = res.status; rec.ms = Date.now() - started; rec.live = res.status >= 200 && res.status < 400;
    if (!rec.live) rec.error = `HTTP ${res.status}`;
  } catch (e) { rec.ms = Date.now() - started; rec.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : e.message; }
  const all = await readJsonFile(path.join(STATE_DIR, 'health.json'), {});
  all[project] = rec;
  await writeJsonFile(path.join(STATE_DIR, 'health.json'), all);
  return { ok: true, ...rec };
}
export async function computeIssues() {
  const issues = [];
  const eng = await engineStatus();
  if (!eng.containerd_running) issues.push({ severity: 'high', kind: 'engine-down', title: 'containerd is not running', detail: 'Engine down — start it from engine/adapters/sandbox-vm/start-engine.sh before any container action.' });
  if (!eng.nerdctl_ok) issues.push({ severity: 'high', kind: 'nerdctl-down', title: 'nerdctl cannot reach containerd', detail: 'nerdctl version failed. Check the engine state.' });
  const disk = await diskStats();
  if (disk.used_percent !== undefined && disk.used_percent >= 85) issues.push({ severity: 'high', kind: 'disk-pressure', title: `Disk ${disk.used_percent}% used`, detail: `${disk.target}: ${Math.round((disk.used_bytes || 0) / 1e9)} GB used, ${Math.round((disk.avail_bytes || 0) / 1e9)} GB free. Prune volumes/images or free space.` });
  else if (disk.used_percent !== undefined && disk.used_percent >= 75) issues.push({ severity: 'medium', kind: 'disk-pressure', title: `Disk ${disk.used_percent}% used`, detail: 'Watch disk trend; prune unused volumes before it reaches 85%.' });
  const containers = await listContainers();
  for (const c of (containers.items || [])) {
    if (/Exited \([1-9]/.test(c.status || '')) issues.push({ severity: 'medium', kind: 'container-failed', title: `Container ${c.name || c.id} exited non-zero`, detail: `${c.status} — image ${c.image}. Check its logs.` });
  }
  const ver = await readVersions();
  if (!ver.ok) issues.push({ severity: 'medium', kind: 'versions-missing', title: 'images/versions.yaml unreadable', detail: ver.error });
  else {
    if (!ver.data.node) issues.push({ severity: 'low', kind: 'runtime-unpinned', title: 'No Node runtime pinned in versions.yaml', detail: 'Add a node version before building the node image.' });
    if (!ver.data.base || !ver.data.base.rootfs_tar_sha256) issues.push({ severity: 'low', kind: 'rootfs-unpinned', title: 'Base rootfs digest not recorded', detail: 'G9 must be closed (rootfs_tar_sha256) before runtime images build.' });
  }
  // OOM evidence in the engine log (last 200 lines only — cheap, no full scan).
  // Only real kill events count: the log also contains the CRI config dump
  // (restrictOOMScoreAdj) and "failed to watch oom events" (the VM has no
  // cgroup memory controller, so watching is unavailable — that is a
  // platform note, not a kill). Those must NOT raise a high issue.
  try {
    const log = await fsp.readFile(ENGINE_LOG, 'utf8');
    const lines = log.split('\n').slice(-200);
    const kills = lines.filter((l) => /oom[- ]kill|out of memory/i.test(l) && !/failed to watch oom events|restrict_oom|restrictOOMScoreAdj/i.test(l));
    if (kills.length) issues.push({ severity: 'high', kind: 'oom', title: `${kills.length} OOM kill event(s) in the engine log`, detail: kills.slice(-3).join(' | ').slice(0, 500) });
    else if (lines.some((l) => /failed to watch oom events/i.test(l))) issues.push({ severity: 'info', kind: 'oom-watch-unavailable', title: 'OOM event watching unavailable on this host', detail: 'containerd cannot watch memory.events — the VM has no cgroup memory controller. OOM kills cannot be detected here; the laptop can.' });
  } catch { /* engine log absent — engine down, already reported */ }
  issues.push({ severity: 'info', kind: 'vm-not-enforceable', title: 'VM cannot enforce sandbox limits', detail: 'Zero cgroup controllers on this host. Limits in polymath.yaml are recorded, not enforced. The laptop is the enforcement host.' });
  return issues;
}
