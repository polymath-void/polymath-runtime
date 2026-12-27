// server.mjs — Polymath Runtime dashboard (control plane).
// Node.js stdlib HTTP only. No dependencies, no framework.
// PLAN.md §11, decisions #4/#5/#18/#19. Container from day one (#19);
// this file is developed/tested with host node, but must never depend
// on a host Node install at run time — see dashboard/Dockerfile.
// Stdlib only: node:http, node:fs, node:child_process, node:path, node:url.
// State lives in dashboard/state/ (workspace, survives VM restarts).
// NEVER: dockerd/docker.io, Docker Hub pulls at run time, anything from
// docker-live-projects. Engine access is ONLY via the bundled nerdctl.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_HOME = process.env.POLYMATH_HOME || path.resolve(__dirname, '..');
const DASHBOARD_DIR = __dirname;
const PUBLIC_DIR = path.join(DASHBOARD_DIR, 'public');
const STATE_DIR = process.env.DASHBOARD_STATE_DIR || path.join(DASHBOARD_DIR, 'state');
const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const PORT = Number(process.env.PORT || 8888);
const HOST = process.env.HOST || '0.0.0.0';
const NERDCTL_BIN = process.env.NERDCTL_BIN || path.join(PROJECT_HOME, 'resources', 'runtime', 'bin', 'nerdctl');
const NERDCTL_TOML = process.env.NERDCTL_TOML || path.join(PROJECT_HOME, 'engine', 'adapters', 'sandbox-vm', 'nerdctl.toml');
const NERDCTL_NS = process.env.NERDCTL_NS || 'moby';
const PRUN_BIN = process.env.PRUN_BIN || path.join(os.homedir(), 'bin', 'prun');
// Adapter: the sandbox-vm nerdctl.toml marks this host; anything else is
// the plain-linux (laptop) adapter. The VM adapter always runs host
// networking (decision #31); the laptop adapter maps the declared policy.
const ADAPTER = process.env.POLYMATH_ADAPTER || (NERDCTL_TOML.includes('sandbox-vm') ? 'sandbox-vm' : 'plain-linux');
// The only scalar keys the GUI may field-edit (gui-design §2.3 = prun
// config.rs SETTABLE_KEYS, verbatim). Restart is deliberately absent
// (BLOCKED-1: not implemented in prun); display/gpu/cpuset/volumes/tmpfs
// are deliberately absent (BLOCKED-2: Phase 2 only).
const SETTABLE_KEYS = new Set(['sandbox.memory_mb', 'sandbox.cpu', 'sandbox.pids', 'sandbox.disk_mb', 'sandbox.network', 'sandbox.readonly_rootfs', 'sandbox.cap_drop', 'runtime.language', 'runtime.version', 'runtime.image', 'run.command', 'build.command', 'install.command', 'project']);
// Launcher gate (gui-design §2.6, BLOCKED-2/3): Phase 2 (prun
// display/gpu) and Phase 3 (desktop-app fixture) have not landed.
const LAUNCHER_DETAIL = 'Phase 2 (prun display/gpu) and Phase 3 (desktop-app fixture) have not landed';
const WORKSPACE_PROJECTS = process.env.PROJECTS_DIR || path.resolve(PROJECT_HOME, '..'); // ~/workspace/projects
const VERSIONS_YAML = path.join(PROJECT_HOME, 'images', 'versions.yaml');
// PATH_PREFIX_MAP="hostPrefix=containerPrefix" — in container mode the
// project folders live at a different mount point than on the host
// (e.g. /home/hatch/workspace/projects=/workspace/projects). The API
// keeps showing the canonical host path; only filesystem access is
// translated. Unset = identity (host/dev mode).
const PATH_PREFIX_MAP = process.env.PATH_PREFIX_MAP || '';
function hostPath(p) {
  if (!PATH_PREFIX_MAP) return p;
  const eq = PATH_PREFIX_MAP.indexOf('=');
  if (eq === -1) return p;
  const from = PATH_PREFIX_MAP.slice(0, eq);
  const to = PATH_PREFIX_MAP.slice(eq + 1);
  if (from && to && p.startsWith(from)) return to + p.slice(from.length);
  return p;
}
const ENGINE_LOG = path.join(PROJECT_HOME, 'state', 'containerd', 'containerd.log');
const CONTAINERD_PID = path.join(PROJECT_HOME, 'state', 'containerd', 'containerd.pid');
// Host label for /api/status: explicit env wins, else the OS hostname
// (the old hardcoded 'vm' was wrong on every host, including this VM).
const HOST_LABEL = process.env.POLYMATH_HOST || os.hostname();
// Disk target for diskStats(): the dashboard's own filesystem. Inside the
// container /home/hatch does not exist, so df on it fails; '/' always
// exists on both host and container. Override per host if needed.
const DISK_PATH = process.env.DASHBOARD_DISK_PATH || '/';
// Xpra display proxy (docs/xpra-builtin-design.md §3, decision #50):
// the dashboard reverse-proxies the Xpra HTML5 client so a phone on
// the tailnet opens the screen inside the dashboard — never port 10000
// directly. Xpra binds 127.0.0.1:10000 only; the dashboard container
// runs host networking, so 127.0.0.1 here IS the host's Xpra. No
// separate proxy service, no second port: /xpra/ lives in this server.
const XPRA_HOST = process.env.XPRA_HOST || '127.0.0.1';
const XPRA_PORT = Number(process.env.XPRA_PORT || 10000);
const XPRA_DISPLAY = process.env.XPRA_DISPLAY || ':100';
const XPRA_SIZE = process.env.XPRA_SIZE || '1600x1000';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const nowIso = () => new Date().toISOString();
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};
const errJson = (res, code, message, detail) => json(res, code, { ok: false, error: message, ...(detail ? { detail } : {}) });

// === ERROR HANDLING (polish) ===
// Structured API errors (2026-12-26 polish): every failure the GUI shows
// carries { ok:false, error, reason, retryable, action }:
//   error     — short human headline, never a raw status/code
//   reason    — plain-words cause, safe to show the owner
//   retryable — true when tapping Retry may succeed
//   action    — recovery action for the GUI: { type, label, ... }
//               retry | view-logs | restart-engine | install | none
// Raw nerdctl/prun stderr is never the headline: classifyNerdctl() maps
// the common failures to plain words; the raw line survives only in
// `detail` (truncated) for the log view. Jobs store their structured
// failure as job.error (see runWorker).
const errStructured = (res, http, o) => json(res, http, {
  ok: false,
  error: o.error || 'Something went wrong',
  reason: o.reason || '',
  retryable: o.retryable !== undefined ? !!o.retryable : true,
  action: o.action || { type: 'none' },
  ...(o.detail ? { detail: String(o.detail).slice(0, 300) } : {}),
  ...(o.container ? { container: o.container } : {}),
});
function classifyNerdctl(text) {
  const t = String(text || '');
  const lastLine = () => {
    const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1].slice(0, 300) : 'no detail from the engine';
  };
  const img = (t.match(/image\s+["']?([a-z0-9][a-z0-9._/:@-]*)["']?/i) || [])[1] || null;
  if (/cannot connect|connection refused|failed to dial|no such file or directory.*\.sock|transport: error while dialing|context deadline exceeded/i.test(t)) {
    return { error: 'Engine is down', reason: 'The dashboard cannot reach containerd — the engine is not running.', retryable: false, action: { type: 'restart-engine', label: 'Restart engine' }, detail: lastLine() };
  }
  if (/no such image|image .* not found|manifest unknown|failed to resolve reference|not found:.*image|pull access denied|not present locally/i.test(t)) {
    return { error: 'Image not found', reason: (img ? `The image "${img}" is not on this host and could not be pulled. ` : 'The image is not on this host and could not be pulled. ') + 'Check the name, or build the image first.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
  }
  if (/is already in use|already exists/i.test(t)) {
    return { error: 'Already exists', reason: 'Something with that name already exists — nothing was started.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/is already running|already started/i.test(t)) {
    return { error: 'Already running', reason: 'That container is already running — there is nothing to start.', retryable: false, action: { type: 'view-logs', label: 'View logs' }, detail: lastLine() };
  }
  if (/no such container|no such volume|container .* not found|not found/i.test(t)) {
    return { error: 'Not found', reason: 'That container no longer exists — it may have been removed.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/unauthorized|authentication required|access denied/i.test(t)) {
    return { error: 'Registry refused the pull', reason: 'The image registry asked for a login the dashboard does not have. Pulls here are anonymous-only.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/no space left on device/i.test(t)) {
    return { error: 'Disk full', reason: 'The disk ran out of space mid-operation. Free some space, then retry.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
  }
  if (/exited with code|exit status \d+|exit code \d+/i.test(t)) {
    const code = (t.match(/code (\d+)/i) || t.match(/exit status (\d+)/i) || [])[1];
    return { error: 'It stopped right away', reason: `The container started, then exited${code ? ' (code ' + code + ')' : ''}. The reason is in its logs.`, retryable: true, action: { type: 'view-logs', label: 'View logs' }, detail: lastLine() };
  }
  return { error: 'Something went wrong', reason: lastLine(), retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
}
// Structured failure for a finished job, from its type + log tail.
function classifyJobFailure(job, logText) {
  const log = String(logText || '');
  const lines = log.split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-5).join(' | ').slice(0, 300);
  if (job.exit_code === 124 || /timeout after \d+s/.test(log)) {
    return { error: 'Timed out', reason: 'The job ran past its time limit and was stopped. Try again, or check the logs for where it stuck.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
  }
  // An unusable polymath.yaml fails the build before anything runs —
  // name the file problem, not the build step.
  if (/no polymath\.yaml|invalid polymath\.yaml|missing field/i.test(log)) {
    const line = lines.filter((l) => /polymath\.yaml|missing field/i.test(l)).pop() || tail;
    return { error: 'Build failed', reason: `The project's polymath.yaml is not usable: ${line.slice(0, 200)}`, retryable: false, action: { type: 'none' }, detail: tail };
  }
  if (job.type === 'image-build' || job.type === 'project-build') {
    const step = lines.filter((l) => /error|failed|invalid/i.test(l)).pop();
    return { error: 'Build failed', reason: step ? `The build stopped here: ${step.slice(0, 200)}` : 'The build did not finish — see the job log for the failing step.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
  }
  if (job.type === 'image-pull') return classifyNerdctl(log);
  const c = classifyNerdctl(log);
  if (c.error !== 'Something went wrong') return { ...c, detail: tail };
  return { error: 'Did not finish', reason: tail || (job.result || 'The job did not finish cleanly.'), retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
}
// Restart the engine from the GUI: start-engine.sh is idempotent
// (no-op when containerd is already up), then wait for nerdctl to
// answer. Returns { ok, engine } or { ok:false, reason, detail }.
async function engineRestart() {
  const script = path.join(PROJECT_HOME, 'engine', 'adapters', 'sandbox-vm', 'start-engine.sh');
  const out = await new Promise((resolve) => {
    const child = spawn('bash', [script], { env: { ...process.env, PATH: `${path.join(PROJECT_HOME, 'resources', 'runtime', 'bin')}:${process.env.PATH || ''}` }, timeout: 45000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: stderr + e.message }));
    child.on('close', (c) => resolve({ code: c ?? 1, stdout, stderr }));
  });
  for (let i = 0; i < 30; i++) {
    const eng = await engineStatus();
    if (eng.containerd_running && eng.nerdctl_ok) return { ok: true, engine: eng };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, reason: 'The engine script ran but containerd did not answer within 30 s.', detail: (out.stderr || out.stdout || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300) };
}
// === END ERROR HANDLING (polish) ===
const readJsonBody = (req, limit = 262144) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch (e) { reject(new Error('invalid JSON: ' + e.message)); }
  });
  req.on('error', reject);
});
const readTextBody = (req, limit = 262144) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
const safeName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.\-/]*$/.test(s);
const safeContainerName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s);
const safeImageRef = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/.test(s) && !s.includes('..');

async function ensureState() {
  await fsp.mkdir(JOBS_DIR, { recursive: true });
  const jobsFile = path.join(STATE_DIR, 'jobs.json');
  if (!await exists(jobsFile)) await fsp.writeFile(jobsFile, '[]', 'utf8');
  const projFile = path.join(STATE_DIR, 'projects.json');
  if (!await exists(projFile)) {
    const seed = {
      projects: [
        { name: 'podconnect-hub', folder: path.join(WORKSPACE_PROJECTS, 'docker-live-projects', 'repos', 'podconnect-hub'), pilot: 1 },
        { name: 'fb-cli', folder: path.join(WORKSPACE_PROJECTS, 'fb-cli'), pilot: 2 },
        { name: 'gantry-cockpit', folder: path.join(WORKSPACE_PROJECTS, 'gantry-cockpit'), pilot: 3 },
      ],
    };
    await fsp.writeFile(projFile, JSON.stringify(seed, null, 2), 'utf8');
  }
  const globalFile = path.join(STATE_DIR, 'global.json');
  if (!await exists(globalFile)) {
    await fsp.writeFile(globalFile, JSON.stringify({
      prune_days: 30,
      sandbox_defaults: { memory_mb: 512, cpu: 1.0, pids: 256, network: 'internal-only' },
      registry: null,
      updated_at: nowIso(),
    }, null, 2), 'utf8');
  }
}
async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }
async function readJsonFile(p, fallback) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return fallback; }
}
async function writeJsonFile(p, obj) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, JSON.stringify(obj, null, 2), 'utf8');
}
async function logAction(action) {
  const line = JSON.stringify({ at: nowIso(), who: 'owner', ...action }) + '\n';
  await fsp.appendFile(path.join(STATE_DIR, 'actions.jsonl'), line, 'utf8').catch(() => {});
}

// ---------------------------------------------------------------------------
// Access control — tailnet-only + loopback. No login page, no accounts:
// the tailnet is the boundary (node-dashboard skill). Loopback is local
// only (operator curl checks + in-container health checks). Everything
// else gets a 403 and nothing else.
// ---------------------------------------------------------------------------
function ipToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) { const v = Number(p); if (!/^\d+$/.test(p) || v < 0 || v > 255) return null; n = (n * 256) + v; }
  return n >>> 0;
}
function isAllowedRemote(remote) {
  if (!remote) return false;
  let ip = remote;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4-mapped IPv6
  if (ip === '::1' || ip === '127.0.0.1') return true;
  const n = ipToInt(ip);
  if (n === null) return false;
  if (n >= 0x7f000000 && n <= 0x7fffffff) return true; // 127.0.0.0/8 loopback
  if (n >= 0x64400000 && n <= 0x647fffff) return true; // 100.64.0.0/10 tailnet (CGNAT)
  return false;
}

// ---------------------------------------------------------------------------
// Minimal strict YAML subset — exactly the polymath.yaml §3 schema.
// Supports: maps (2-space indent), lists of scalars / lists of maps,
// inline [a, b] lists, quoted/plain scalars, # comments, --- marker.
// Unknown keys are an ERROR (fail closed — PLAN §3).
// ---------------------------------------------------------------------------
function stripYamlComment(line) {
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) { if (line[i - 1] !== '\\') inD = !inD; }
    else if (c === '#' && !inS && !inD && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) return line.slice(0, i).trimEnd();
  }
  return line;
}
function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null') return null;
  if (s === 'true' || s === 'True') return true;
  if (s === 'false' || s === 'False') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => parseYamlScalar(x.trim()));
  }
  return s;
}
function yamlIndent(line) { const m = line.match(/^ */); return m ? m[0].length : 0; }
function parseYaml(text) {
  const lines = text.split('\n').map((l) => stripYamlComment(l)).filter((l) => l.trim() !== '' && l.trim() !== '---');
  let pos = 0;
  function parseBlock(indent) {
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (yamlIndent(first) < indent) return null;
    if (first.trim().startsWith('- ') || first.trim() === '-') return parseList(indent);
    return parseMap(indent);
  }
  function parseMap(indent) {
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      const ind = yamlIndent(line);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`bad indent at line: ${line.trim()}`);
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) break;
      const colon = trimmed.indexOf(':');
      if (colon === -1) throw new Error(`expected key: value, got: ${trimmed}`);
      const key = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      pos++;
      if (rest !== '') { obj[key] = parseYamlScalar(rest); continue; }
      // nested block or empty value
      if (pos < lines.length && yamlIndent(lines[pos]) > indent) obj[key] = parseBlock(yamlIndent(lines[pos]));
      else obj[key] = null;
    }
    return obj;
  }
  function parseList(indent) {
    const arr = [];
    while (pos < lines.length) {
      const line = lines[pos];
      const ind = yamlIndent(line);
      if (ind < indent) break;
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) break;
      const after = trimmed.slice(2);
      const itemIndent = ind + 2;
      if (after === '') {
        pos++;
        arr.push(pos < lines.length && yamlIndent(lines[pos]) >= itemIndent ? parseBlock(yamlIndent(lines[pos])) : null);
        continue;
      }
      const colon = after.indexOf(':');
      if (colon !== -1 && !after.startsWith('"') && !after.startsWith("'") && !after.startsWith('[')) {
        // inline map start: "- key: value" then continuation lines at itemIndent
        const obj = {};
        const key = after.slice(0, colon).trim();
        const rest = after.slice(colon + 1).trim();
        obj[key] = rest !== '' ? parseYamlScalar(rest) : null;
        pos++;
        while (pos < lines.length) {
          const l2 = lines[pos];
          const i2 = yamlIndent(l2);
          if (i2 < itemIndent || l2.trim().startsWith('- ')) break;
          const t2 = l2.trim();
          const c2 = t2.indexOf(':');
          if (c2 === -1) throw new Error(`expected key: value, got: ${t2}`);
          const k2 = t2.slice(0, c2).trim();
          const r2 = t2.slice(c2 + 1).trim();
          pos++;
          if (r2 !== '') { obj[k2] = parseYamlScalar(r2); continue; }
          obj[k2] = (pos < lines.length && yamlIndent(lines[pos]) > i2) ? parseBlock(yamlIndent(lines[pos])) : null;
        }
        arr.push(obj);
        continue;
      }
      arr.push(parseYamlScalar(after));
      pos++;
    }
    return arr;
  }
  const out = parseBlock(0);
  if (pos < lines.length) throw new Error(`trailing content: ${lines[pos].trim()}`);
  return out === null ? {} : out;
}
function yamlScalarOut(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '' || /[:#\[\]{}&*!|>'"%@`,]/.test(s) || /^\s|\s$/.test(s) || s === 'true' || s === 'false' || s === 'null' || /^-?\d+(\.\d+)?$/.test(s)) return JSON.stringify(s);
  return s;
}
function dumpYaml(obj, indent = 0) {
  const pad = ' '.repeat(indent);
  const lines = [];
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item !== null && typeof item === 'object') {
        const sub = dumpYaml(item, indent + 2).split('\n');
        lines.push(pad + '- ' + sub[0].trimStart());
        lines.push(...sub.slice(1));
      } else {
        lines.push(pad + '- ' + yamlScalarOut(item));
      }
    }
    return lines.join('\n');
  }
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object') {
      if (Array.isArray(v) && v.length === 0) { lines.push(pad + k + ': []'); continue; }
      lines.push(pad + k + ':');
      lines.push(dumpYaml(v, indent + 2));
    } else {
      lines.push(pad + k + ': ' + yamlScalarOut(v));
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// polymath.yaml validation (scaffold-design §3 schema, decision #14/#18).
// Returns an array of error strings; empty = valid.
// ---------------------------------------------------------------------------
const TOP_KEYS = new Set(['version', 'project', 'runtime', 'install', 'build', 'run', 'ports', 'services', 'sandbox', 'health', 'env_file']);
const LANGUAGES = new Set(['node', 'rust', 'python', 'go', 'jdk']);
const NETWORKS = new Set(['none', 'internal-only', 'full']);
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function validatePolymathYaml(cfg) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['top level must be a mapping'];
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) errs.push(`unknown top-level key: ${k}`);
  if (cfg.version !== 1) errs.push('version must be 1');
  if (cfg.project !== undefined && (typeof cfg.project !== 'string' || !cfg.project.trim())) errs.push('project must be a non-empty string');
  if (!cfg.runtime || typeof cfg.runtime !== 'object') errs.push('runtime block is required');
  else {
    if (!LANGUAGES.has(cfg.runtime.language)) errs.push(`runtime.language must be one of ${[...LANGUAGES].join(', ')}`);
    if (cfg.runtime.version !== undefined && typeof cfg.runtime.version !== 'string') errs.push('runtime.version must be a string');
    if (cfg.runtime.image !== undefined && typeof cfg.runtime.image !== 'string') errs.push('runtime.image must be a string');
  }
  for (const blk of ['install', 'build', 'run']) {
    if (cfg[blk] !== undefined) {
      if (typeof cfg[blk] !== 'object' || cfg[blk] === null) errs.push(`${blk} must be a mapping`);
      else if (cfg[blk].command !== undefined && typeof cfg[blk].command !== 'string') errs.push(`${blk}.command must be a string`);
    }
  }
  if (cfg.ports !== undefined) {
    if (!Array.isArray(cfg.ports)) errs.push('ports must be a list');
    else cfg.ports.forEach((p, i) => {
      if (!p || typeof p !== 'object') { errs.push(`ports[${i}] must be a mapping`); return; }
      if (!isInt(p.container) || p.container < 1 || p.container > 65535) errs.push(`ports[${i}].container must be 1-65535`);
      if (!isInt(p.host) || p.host < 1 || p.host > 65535) errs.push(`ports[${i}].host must be 1-65535`);
      if (p.protocol !== undefined && p.protocol !== 'tcp' && p.protocol !== 'udp') errs.push(`ports[${i}].protocol must be tcp or udp`);
      if (p.publish !== undefined && typeof p.publish !== 'boolean') errs.push(`ports[${i}].publish must be true/false`);
    });
  }
  if (cfg.services !== undefined) {
    if (!Array.isArray(cfg.services)) errs.push('services must be a list');
    else cfg.services.forEach((s, i) => {
      if (!s || typeof s !== 'object') { errs.push(`services[${i}] must be a mapping`); return; }
      if (typeof s.name !== 'string' || !s.name.trim()) errs.push(`services[${i}].name is required`);
      if (typeof s.image !== 'string' || !s.image.trim()) errs.push(`services[${i}].image is required`);
      if (s.volumes !== undefined && !Array.isArray(s.volumes)) errs.push(`services[${i}].volumes must be a list`);
    });
  }
  if (cfg.sandbox !== undefined) {
    const sb = cfg.sandbox;
    if (typeof sb !== 'object' || sb === null) errs.push('sandbox must be a mapping');
    else {
      if (sb.memory_mb !== undefined && (!isInt(sb.memory_mb) || sb.memory_mb <= 0)) errs.push('sandbox.memory_mb must be an integer > 0');
      if (sb.cpu !== undefined && (typeof sb.cpu !== 'number' || sb.cpu <= 0)) errs.push('sandbox.cpu must be a number > 0');
      if (sb.pids !== undefined && (!isInt(sb.pids) || sb.pids <= 0)) errs.push('sandbox.pids must be an integer > 0');
      if (sb.disk_mb !== undefined && sb.disk_mb !== null && (!isInt(sb.disk_mb) || sb.disk_mb <= 0)) errs.push('sandbox.disk_mb must be an integer > 0 or null');
      if (sb.network !== undefined && !NETWORKS.has(sb.network)) errs.push(`sandbox.network must be one of ${[...NETWORKS].join(', ')}`);
      if (sb.readonly_rootfs !== undefined && typeof sb.readonly_rootfs !== 'boolean') errs.push('sandbox.readonly_rootfs must be true/false');
      if (sb.cap_drop !== undefined && (!Array.isArray(sb.cap_drop) || sb.cap_drop.some((c) => typeof c !== 'string'))) errs.push('sandbox.cap_drop must be a list of strings');
    }
  }
  if (cfg.health !== undefined) {
    const h = cfg.health;
    if (typeof h !== 'object' || h === null) errs.push('health must be a mapping');
    else {
      if (h.http !== undefined && h.http !== null) {
        if (typeof h.http !== 'object') errs.push('health.http must be a mapping or null');
        else {
          if (h.http.path !== undefined && (typeof h.http.path !== 'string' || !h.http.path.startsWith('/'))) errs.push('health.http.path must start with /');
          if (h.http.port !== undefined && (!isInt(h.http.port) || h.http.port < 1 || h.http.port > 65535)) errs.push('health.http.port must be 1-65535');
        }
      }
      if (h.interval_s !== undefined && (!isInt(h.interval_s) || h.interval_s <= 0)) errs.push('health.interval_s must be an integer > 0');
      if (h.timeout_s !== undefined && (!isInt(h.timeout_s) || h.timeout_s <= 0)) errs.push('health.timeout_s must be an integer > 0');
    }
  }
  if (cfg.env_file !== undefined && typeof cfg.env_file !== 'string') errs.push('env_file must be a string');
  return errs;
}

// ---------------------------------------------------------------------------
// Engine access — bundled nerdctl only (decision #21). No dockerd, no
// Docker Hub at run time. NERDCTL_TOML is required: without it nerdctl
// looks for CNI plugins in /opt/cni/bin and fails (verified 2026-12-24).
// ---------------------------------------------------------------------------
const nerdctlEnv = { ...process.env, NERDCTL_TOML };
function nerdctl(args, { timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...args], { env: nerdctlEnv, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : null, timedOut: !!err && !!err.killed });
    });
  });
}
// nerdctl --format '{{json .}}' prints one JSON object per line; older
// output may be a JSON array. Accept both; never trust a table parse.
function parseJsonLines(text) {
  const out = [];
  const t = (text || '').trim();
  if (!t) return out;
  if (t.startsWith('[')) { try { const a = JSON.parse(t); if (Array.isArray(a)) return a; } catch { /* fall through */ } }
  for (const line of t.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* skip non-JSON lines */ }
  }
  return out;
}
async function nerdctlJson(args) {
  const r = await nerdctl([...args, '--format', '{{json .}}']);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || r.error || 'nerdctl failed', items: [] };
  return { ok: true, items: parseJsonLines(r.stdout) };
}

// ---------------------------------------------------------------------------
// Job queue — the Space dashboard shape (enqueue → claim → result),
// new control plane. One in-process worker, sequential. Jobs persist in
// state/jobs.json; output streams to state/jobs/<id>.log (SSE reads it).
// ---------------------------------------------------------------------------
let jobsCache = null;
let workerBusy = false;
function jobsPath() { return path.join(STATE_DIR, 'jobs.json'); }
async function loadJobs() {
  if (jobsCache) return jobsCache;
  jobsCache = await readJsonFile(jobsPath(), []);
  if (!Array.isArray(jobsCache)) jobsCache = [];
  // Old jobs predate the steps array (self-service install, design
  // §5.3) — normalize so every job carries the same shape.
  for (const j of jobsCache) {
    if (!Array.isArray(j.steps)) j.steps = [];
    if (!('current_step' in j)) j.current_step = null;
  }
  return jobsCache;
}
async function saveJobs() { await writeJsonFile(jobsPath(), jobsCache); }
function newJobId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
async function enqueueJob(type, label, params, opts = {}) {
  const jobs = await loadJobs();
  const job = { id: newJobId(), type, label, params: params || {}, status: 'queued', created_at: nowIso(), started_at: null, finished_at: null, exit_code: null, result: null, steps: Array.isArray(opts.steps) ? opts.steps.map((name) => ({ name, status: 'pending' })) : [], current_step: null };
  jobs.unshift(job);
  if (jobs.length > 200) jobs.length = 200;
  await saveJobs();
  await logAction({ kind: 'job.enqueue', job_id: job.id, type, label });
  setImmediate(runWorker);
  return job;
}
// Job log scrubbing (self-service-install-design §6.4): proxy values
// are build args passed by reference and must never land in a stored
// log. Scrubbed here so EVERY job log write is covered, not just
// install jobs. The values come from this process's env; a value that
// is absent has nothing to scrub.
const SECRET_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
function maskSecrets(text) {
  let out = String(text ?? '');
  for (const k of SECRET_ENV_KEYS) {
    const v = process.env[k];
    if (v && v.length >= 8) out = out.split(v).join('***');
  }
  // credentials embedded in any URL (user:pass@host)
  out = out.replace(/:\/\/[^\s/:@]+:[^\s/@]+@/g, '://***@');
  return out;
}
function jobLogPath(id) { return path.join(JOBS_DIR, id + '.log'); }
async function appendJobLog(id, text) {
  await fsp.mkdir(JOBS_DIR, { recursive: true });
  await fsp.appendFile(jobLogPath(id), maskSecrets(text), 'utf8').catch(() => {});
}
// Job command builders. All args go through spawn argv (no shell), and
// names/images are validated before enqueue. Nothing destructive runs
// without the UI confirm step (enforced in the frontend).
function jobCommand(job) {
  const p = job.params;
  switch (job.type) {
    case 'run-probe': {
      // throwaway container, host networking on the VM adapter
      const cmd = Array.isArray(p.command) ? p.command : ['echo', 'probe-ok'];
      return { argv: ['run', '--rm', '--network', 'host', p.image, ...cmd], label: `run ${p.image} ${cmd.join(' ')}` };
    }
    case 'container-start': return { argv: ['start', p.name] };
    case 'container-stop': return { argv: ['stop', p.name] };
    case 'container-restart': return { argv: ['restart', p.name] };
    case 'container-remove': return { argv: ['rm', '-f', p.name] };
    case 'image-prune': return { argv: ['image', 'prune', '-f'] };
    case 'image-pull': return { argv: ['pull', p.ref] }; // ERROR HANDLING (polish): pull as a job so a failed pull gets a structured error + Retry.
    case 'volume-prune': return { argv: ['volume', 'prune', '-f'] };
    case 'image-build': {
      // Runtime image build from our own Dockerfile + pinned build args.
      // args come from images/versions.yaml via the API layer, never free text.
      const a = ['build', '-t', p.tag, '-f', p.dockerfile];
      for (const [k, v] of Object.entries(p.build_args || {})) a.push('--build-arg', `${k}=${v}`);
      a.push(p.context);
      return { argv: a };
    }
    // ---- gui-design §2.2/§2.7/§2.8: project lifecycle via prun, system
    // prune, one-shot exec, image/volume remove. prun jobs run the prun
    // binary (PRUN_BIN); everything else runs nerdctl as before. A spec
    // may carry `fail` (fail the job without spawning, e.g. a missing
    // container) and `timeout_s` (SIGKILL past the deadline).
    case 'project-run': {
      const a = ['run', '--detach', '--project', p.folder];
      if (p.no_build) a.push('--no-build');
      if (p.env_file) a.push('--env-file', p.env_file);
      for (const port of (p.ports || [])) a.push('--port', `${port.host}:${port.container}`);
      return { bin: 'prun', argv: a };
    }
    case 'project-stop': {
      if (p.missing) return { fail: `container ${p.container} not found` };
      return { argv: ['stop', p.container] };
    }
    case 'project-restart': {
      if (p.missing) return { fail: `container ${p.container} not found` };
      return { argv: ['restart', p.container] };
    }
    case 'project-build': return { bin: 'prun', argv: ['build', '--project', p.folder] };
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
    // directly with the exact argv xpra-builtin-design §4 specifies
    // for a display:xpra app: shared socket volume + DISPLAY=:100,
    // host networking (VM adapter rule, decision #31). The job log
    // shows the real command; nothing here claims to be prun.
    case 'desktop-app-run': {
      const a = ['run', '-d', '--name', p.name, '--network', 'host',
        '-v', 'polymath-xpra-sockets:/tmp/.X11-unix',
        '-e', 'DISPLAY=:100',
        '--memory', `${p.memory_mb || 256}m`];
      if (p.shm_mb) a.push('--shm-size', `${p.shm_mb}m`);
      // Named data volume for installed GUI apps (design §3c: the
      // Chrome profile survives reinstall). Auto-created by nerdctl
      // on first run if it does not exist yet.
      if (p.volume) {
        if (!safeContainerName(p.volume)) return { fail: `invalid volume name: ${p.volume}` };
        a.push('-v', `${p.volume}:/home/polymath`);
      }
      // Program is a SHELL command string (may contain args/quotes) —
      // run it via sh -c so the shell parses it. Passing it as one argv
      // element makes the OCI runtime look for a literal file with that
      // whole name (spaces included) and fail.
      a.push(p.image, 'sh', '-c', p.program);
      return { argv: a };
    }
    default: return null;
  }
}
async function runWorker() {
  if (workerBusy) return;
  const jobs = await loadJobs();
  const next = [...jobs].reverse().find((j) => j.status === 'queued');
  if (!next) return;
  workerBusy = true;
  // Multi-step jobs (self-service install, design §5.3) run a script of
  // steps, not one fixed argv — they branch here, before jobCommand.
  // runMultiStepJob is a hoisted function declaration (defined below).
  if (next.type === 'app-install' || next.type === 'app-remove') {
    try { await runMultiStepJob(next); } catch (e) { console.error('install worker error', next.id, e); }
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  const spec = jobCommand(next);
  next.status = 'running';
  next.started_at = nowIso();
  await saveJobs();
  await appendJobLog(next.id, `[${next.started_at}] ${next.label || next.type}\n`);
  if (!spec) {
    next.status = 'failed'; next.finished_at = nowIso(); next.exit_code = 2; next.result = 'unknown job type: ' + next.type;
    next.error = { error: 'Unknown job', reason: 'Unknown job type: ' + next.type, retryable: false, action: { type: 'none' } }; // ERROR HANDLING (polish)
    await appendJobLog(next.id, `error: unknown job type ${next.type}\n`);
    await saveJobs();
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  if (spec.fail) {
    // Fail without spawning (prechecked by the route, e.g. a container
    // that does not exist). The job is the record of the attempt.
    next.status = 'failed'; next.finished_at = nowIso(); next.exit_code = 1; next.result = spec.fail;
    next.error = classifyNerdctl(spec.fail); // ERROR HANDLING (polish)
    await appendJobLog(next.id, `error: ${spec.fail}\n`);
    await saveJobs();
    await logAction({ kind: 'job.finish', job_id: next.id, type: next.type, status: next.status, exit_code: 1 });
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  // O-L3: host commands spawn the binary directly — no nerdctl, no
  // namespace args, plain process env.
  const isPrun = spec.bin === 'prun';
  const isHost = spec.bin === 'host';
  const bin = isHost ? spec.argv[0] : isPrun ? PRUN_BIN : NERDCTL_BIN;
  const binArgs = isHost ? spec.argv.slice(1) : isPrun ? spec.argv : ['--namespace', NERDCTL_NS, ...spec.argv];
  const binEnv = isHost ? { ...process.env } : isPrun ? { ...process.env } : nerdctlEnv;
  const binLabel = isHost ? spec.argv[0] : isPrun ? 'prun' : 'nerdctl';
  await appendJobLog(next.id, `$ ${isHost ? spec.argv.join(' ') : (isPrun ? 'prun ' : `nerdctl --namespace ${NERDCTL_NS} `) + spec.argv.join(' ')}\n`);
  // ERROR HANDLING (polish): accumulate the child's output in memory as
  // well as the log file — the log appends are fire-and-forget, so the
  // file may not have flushed when the child closes and we classify.
  let childOut = '';
  const code = await new Promise((resolve) => {
    const child = spawn(bin, binArgs, { env: binEnv });
    let timer = null, timedOut = false;
    if (spec.timeout_s) {
      timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* already gone */ } }, spec.timeout_s * 1000);
    }
    child.stdout.on('data', (d) => { childOut += d.toString('utf8'); appendJobLog(next.id, d.toString('utf8')); });
    child.stderr.on('data', (d) => { childOut += d.toString('utf8'); appendJobLog(next.id, d.toString('utf8')); });
    child.on('error', (e) => { if (timer) clearTimeout(timer); childOut += `spawn error: ${e.message}\n`; appendJobLog(next.id, `spawn error: ${e.message}\n`); resolve(1); });
    child.on('close', (c) => {
      if (timer) clearTimeout(timer);
      if (timedOut) { childOut += `timeout after ${spec.timeout_s}s — killed\n`; appendJobLog(next.id, `timeout after ${spec.timeout_s}s — killed\n`); resolve(124); }
      else resolve(c ?? 1);
    });
  });
  next.status = code === 0 ? 'done' : 'failed';
  next.finished_at = nowIso();
  next.exit_code = code;
  next.result = code === 0 ? 'ok' : (code === 124 ? `timeout after ${spec.timeout_s}s` : `${binLabel} exited ${code}`);
  if (code !== 0) {
    // ERROR HANDLING (polish): structured failure on the job record, so
    // every view can show plain words + Retry instead of raw stderr.
    // Classify from the in-memory output (the log file may lag); fall
    // back to the file when the child produced no output at all.
    let logText = childOut;
    if (!logText) {
      try { logText = await fsp.readFile(jobLogPath(next.id), 'utf8'); } catch { /* no log yet */ }
    }
    next.error = classifyJobFailure(next, logText);
  } else next.error = null;
  await appendJobLog(next.id, `[${next.finished_at}] ${next.result}\n`);
  await saveJobs();
  await logAction({ kind: 'job.finish', job_id: next.id, type: next.type, status: next.status, exit_code: code });
  workerBusy = false;
  setImmediate(runWorker);
}

// ---------------------------------------------------------------------------
// Live state — engine, images, containers, volumes, disk, RAM.
// ---------------------------------------------------------------------------
async function engineStatus() {
  // PID check is only a HINT, never the verdict: process.kill(pid, 0)
  // throws EPERM when the dashboard runs as a different uid than
  // containerd (container user, laptop userns — verified: `su nobody`
  // kill(10321, 0) throws EPERM while containerd is up), and ESRCH when
  // the PID namespace differs or the PID file is stale after a restart.
  // The old catch-all turned both into containerd_running:false. A live
  // PID could also be reused by another process, so confirm via /proc
  // cmdline that the process really is containerd.
  let pidAlive = false;
  try {
    const pid = (await fsp.readFile(CONTAINERD_PID, 'utf8')).trim();
    if (/^\d+$/.test(pid)) {
      process.kill(Number(pid), 0);
      const cmdline = await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      pidAlive = cmdline.includes('containerd');
    }
  } catch { pidAlive = false; }
  const v = await nerdctl(['version']);
  let serverVersion = null, clientVersion = null;
  if (v.ok) {
    const mS = v.stdout.match(/Server:[\s\S]*?Version:\s*(\S+)/);
    const mC = v.stdout.match(/Client:[\s\S]*?Version:\s*(\S+)/);
    if (mS) serverVersion = mS[1];
    if (mC) clientVersion = mC[1];
  }
  // Primary signal: nerdctl actually talked to the containerd server
  // (server_version present, or a Server: section at all if the output
  // format drifts). The PID hint only counts when nerdctl cannot prove
  // the server is up; it can never override a live server answer, and a
  // failed nerdctl + dead PID still reports down.
  const serverUp = serverVersion !== null || (v.ok && /^Server:/m.test(v.stdout));
  return { containerd_running: serverUp ? true : pidAlive, pid_alive: pidAlive, nerdctl_ok: v.ok, client_version: clientVersion, server_version: serverVersion, engine: 'containerd + nerdctl + crun (bundled, decision #21)', enforce_limits: false, enforce_note: 'VM: zero cgroup controllers — limits recorded, not enforced (laptop is the enforcement host)' };
}
async function diskStats() {
  return new Promise((resolve) => {
    execFile('df', ['-B1', '--output=size,used,avail,pcent,target', DISK_PATH], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve({ error: err.message });
      const lines = stdout.trim().split('\n');
      if (lines.length < 2) return resolve({ error: 'df parse failed' });
      const [size, used, avail, pcent, target] = lines[1].trim().split(/\s+/);
      resolve({ size_bytes: Number(size), used_bytes: Number(used), avail_bytes: Number(avail), used_percent: Number(String(pcent).replace('%', '')), target });
    });
  });
}
async function memStats() {
  try {
    const txt = await fsp.readFile('/proc/meminfo', 'utf8');
    const get = (k) => { const m = txt.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Number(m[1]) * 1024 : null; };
    return { total_bytes: get('MemTotal'), available_bytes: get('MemAvailable'), free_bytes: get('MemFree') };
  } catch (e) { return { error: e.message }; }
}
async function dashboardMem() {
  try {
    const txt = await fsp.readFile('/proc/self/status', 'utf8');
    const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}
async function listImages() {
  const r = await nerdctlJson(['images']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  // nerdctl lists one row per platform for multi-arch images; the
  // non-amd64 rows report 0B. Dedupe by repo:tag, keeping linux/amd64.
  const byKey = new Map();
  for (const i of r.items) {
    const item = { repository: i.Repository, tag: i.Tag, id: i.ImageID || i.ID, size: i.Size, created: i.CreatedAt || i.Created, digest: i.Digest || null, platform: i.Platform || null };
    const key = item.repository + ':' + item.tag;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, item); continue; }
    if (item.platform === 'linux/amd64' && prev.platform !== 'linux/amd64') byKey.set(key, item);
  }
  return { ok: true, items: [...byKey.values()] };
}
async function listContainers() {
  const r = await nerdctlJson(['ps', '-a']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((c) => ({ id: c.ID, name: (c.Names || c.Name || '').trim() || String(c.ID || '').slice(0, 12), image: c.Image, command: c.Command, status: c.Status, ports: c.Ports, created: c.CreatedAt || c.Created })) };
}
async function listVolumes() {
  const r = await nerdctlJson(['volume', 'ls']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((v) => ({ name: v.Name, driver: v.Driver, mountpoint: v.Mountpoint, size: v.Size || null })) };
}
async function listNetworks() {
  const r = await nerdctlJson(['network', 'ls']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((n) => ({ id: n.ID, name: n.Name, driver: n.Driver, scope: n.Scope })) };
}
async function readVersions() {
  try {
    const text = await fsp.readFile(VERSIONS_YAML, 'utf8');
    const parsed = parseYaml(text);
    return { ok: true, raw: text, data: parsed };
  } catch (e) { return { ok: false, error: e.message, raw: '', data: {} }; }
}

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
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] === null || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}
// Load a project's polymath.yaml. Returns {cfg, yamlPath} or {error}.
async function loadProjectYaml(found) {
  const yamlPath = path.join(hostPath(found.folder), 'polymath.yaml');
  if (!found.polymath_yaml) return { error: 'no polymath.yaml for this project' };
  try {
    const cfg = parseYaml(await fsp.readFile(yamlPath, 'utf8'));
    return { cfg, yamlPath };
  } catch (e) { return { error: 'YAML parse error: ' + e.message }; }
}
// Validate-first write (same rule as the full-YAML route): returns an
// error string, or null on success. Writes nothing on any error.
async function saveProjectYaml(yamlPath, cfg) {
  const errs = validatePolymathYaml(cfg);
  if (errs.length) return errs.join('; ');
  await fsp.writeFile(yamlPath, dumpYaml(cfg) + '\n', 'utf8');
  return null;
}
// The 14 settable keys with current values; defaults filled from §1.
function configFields(cfg) {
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
async function effectiveNetwork(project, declared) {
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
function envFilePath(project, cfg) {
  if (!cfg || !cfg.env_file) return null;
  const p = cfg.env_file;
  return path.isAbsolute(p) ? p : path.join(hostPath(project.folder), p);
}
function parseEnvKeys(text) {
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
async function envFileInfo(filePath) {
  if (!filePath) return { exists: false, line_count: null, keys: [] };
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { exists: true, line_count: lines.length, keys: parseEnvKeys(text) };
  } catch { return { exists: false, line_count: null, keys: [] }; }
}
// --- nerdctl stats parsing: "12.34%", "1.234MiB / 512MiB".
function parsePercent(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)%$/);
  return m ? Number(m[1]) : null;
}
function parseSizeToBytes(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)\s*([KMGT]?i?B)?$/i);
  if (!m) return null;
  const mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
  return Math.round(Number(m[1]) * (mult[(m[2] || 'B').toUpperCase()] ?? 1));
}
// nerdctl stats table: CONTAINER ID, NAME, CPU %, MEM USAGE / LIMIT,
// MEM %, NET I/O, BLOCK I/O, PIDS — columns separated by 2+ spaces
// (values use single spaces only, e.g. "1.2MiB / 512MiB").
function parseStatsTable(text) {
  const lines = (text || '').split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return [];
  const rows = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length < 8) continue;
    rows.push({ id: cols[0], name: cols[1], cpu: cols[2], mem: cols[3], memPerc: cols[4], netIO: cols[5], blockIO: cols[6], pids: cols[7] });
  }
  return rows;
}
// --- image builds (gui-design §2.8): buildable iff the Dockerfile exists
// under images/<lang>/ AND versions.yaml pins version + sha256.
const BUILDABLE_LANGS = ['node', 'rust', 'python', 'go', 'jdk'];
async function imageBuildable() {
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
const GLOBAL_DEFAULTS = {
  prune_days: 30,
  sandbox_defaults: { memory_mb: 512, cpu: 1.0, pids: 256, disk_mb: null, network: 'internal-only', readonly_rootfs: true, cap_drop: ['NET_RAW', 'MKNOD'] },
  registry: null,
  proxy: { http_proxy: null, https_proxy: null, no_proxy: null },
  log_level: 'info',
};
async function readGlobalMerged() {
  const stored = await readJsonFile(path.join(STATE_DIR, 'global.json'), {});
  return {
    ...GLOBAL_DEFAULTS,
    ...stored,
    sandbox_defaults: { ...GLOBAL_DEFAULTS.sandbox_defaults, ...(stored.sandbox_defaults || {}) },
    proxy: { ...GLOBAL_DEFAULTS.proxy, ...(stored.proxy || {}) },
  };
}
async function globalWithDisplay() {
  const g = await readGlobalMerged();
  return {
    ...g,
    engine: { nerdctl_bin: NERDCTL_BIN, namespace: NERDCTL_NS, adapter: ADAPTER },
    storage: { projects_dir: WORKSPACE_PROJECTS, state_dir: STATE_DIR, polymath_home: PROJECT_HOME },
    dashboard: { port: PORT, host: HOST, rss_bytes: await dashboardMem() },
  };
}
async function listProjects() {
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
async function probeHealth(project) {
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
async function computeIssues() {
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

// ---------------------------------------------------------------------------
// HTTP routing
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json' };
async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (rel.includes('..') || path.isAbsolute(rel)) return errJson(res, 400, 'bad path');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) return errJson(res, 400, 'bad path');
  try {
    const data = await fsp.readFile(file);
    const ext = path.extname(file);
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': data.length };
    if (ext === '.html') headers['Cache-Control'] = 'no-store';
    else if (ext === '.js' || ext === '.css') headers['Cache-Control'] = 'public, max-age=3600';
    res.writeHead(200, headers);
    res.end(data);
  } catch { errJson(res, 404, 'not found'); }
}
function sseHeaders(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
}
const sseData = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

// ---- Xpra reverse proxy (stdlib only, no dependency) ----
// The HTML5 client uses relative asset paths (css/…, js/…) and its
// websocket path defaults to window.location.pathname, so stripping
// the /xpra prefix is safe: /xpra/css/x.css → /css/x.css, and the
// ws://…/xpra/ upgrade lands on Xpra's /. Hop-by-hop headers are
// never forwarded.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate', 'upgrade', 'transfer-encoding']);
function xpraTargetPath(urlPath, search) {
  const stripped = urlPath.slice('/xpra'.length);
  return (stripped || '/') + (search || '');
}
function proxyHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out.host = `${XPRA_HOST}:${XPRA_PORT}`;
  // Xpra rejects a websocket upgrade whose Origin is not its own
  // (403 — cross-origin websocket hijack protection). The dashboard
  // is the authorized gate (tailnet/loopback only), so the proxy
  // presents Xpra's own origin, as any reverse proxy does.
  out.origin = `http://${XPRA_HOST}:${XPRA_PORT}`;
  return out;
}
function proxyToXpra(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const proxyReq = http.request({ host: XPRA_HOST, port: XPRA_PORT, method: req.method, path: xpraTargetPath(u.pathname, u.search), headers: proxyHeaders(req.headers) }, (proxyRes) => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue;
      outHeaders[k] = v;
    }
    res.writeHead(proxyRes.statusCode, outHeaders);
    proxyRes.pipe(res);
  });
  proxyReq.setTimeout(30000, () => proxyReq.destroy(new Error('xpra proxy timeout')));
  proxyReq.on('error', (e) => {
    if (!res.headersSent) errJson(res, 502, 'xpra display unavailable', e.message);
    else { try { res.end(); } catch { /* socket gone */ } }
  });
  req.pipe(proxyReq);
}
function proxyXpraUpgrade(req, socket, head) {
  const u = new URL(req.url, 'http://localhost');
  const headers = proxyHeaders(req.headers);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  const proxyReq = http.request({ host: XPRA_HOST, port: XPRA_PORT, method: 'GET', path: xpraTargetPath(u.pathname, u.search), headers });
  proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (const [k, v] of Object.entries(proxyRes.headers)) lines.push(`${k}: ${v}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (proxyHead && proxyHead.length) proxySocket.unshift(proxyHead);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
    const onErr = () => { try { proxySocket.destroy(); } catch { /* gone */ } try { socket.destroy(); } catch { /* gone */ } };
    proxySocket.on('error', onErr);
    socket.on('error', onErr);
  });
  proxyReq.on('response', (proxyRes) => {
    // Xpra answered HTTP, not 101 (e.g. 403 for a bad Origin) — pass
    // the real status through at once instead of hanging to timeout.
    const lines = [`HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage || ''}`.trimEnd()];
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue;
      lines.push(`${k}: ${v}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    proxyRes.pipe(socket);
  });
  proxyReq.on('error', () => { try { socket.destroy(); } catch { /* gone */ } });
  proxyReq.setTimeout(10000, () => proxyReq.destroy(new Error('xpra upgrade timeout')));
  proxyReq.end(head && head.length ? head : undefined);
}
async function xpraStatus() {
  return new Promise((resolve) => {
    const r = http.get({ host: XPRA_HOST, port: XPRA_PORT, path: '/', timeout: 2000 }, (res) => {
      res.resume();
      resolve({ status: res.statusCode === 200 ? 'up' : 'down', url: '/xpra/', display: XPRA_DISPLAY, size: XPRA_SIZE });
    });
    r.on('timeout', () => r.destroy());
    r.on('error', () => resolve({ status: 'down', url: '/xpra/', display: XPRA_DISPLAY, size: XPRA_SIZE }));
  });
}

// ---- desktop app catalog (desktop-environment-design §3/§4.2) ----
// The ONE catalog source: dashboard/desktop-catalog.json (shipped in
// the image by the Dockerfile COPY). The server reads it; the client
// never invents an app. A missing/unreadable catalog fails the route
// with the real error — never a faked empty list.
const DESKTOP_CATALOG_FILE = path.join(DASHBOARD_DIR, 'desktop-catalog.json');
let desktopCatalogCache = null;
async function loadDesktopCatalog() {
  if (desktopCatalogCache) return desktopCatalogCache;
  const raw = await fsp.readFile(DESKTOP_CATALOG_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.apps)) throw new Error('desktop-catalog.json has no apps array');
  // Installed GUI apps (self-service install, design §4.4) live in
  // state/desktop-apps.json, NOT in the shipped catalog file: in
  // container mode the shipped file is COPY'd into the image and a
  // write there would not survive a container restart. The overlay is
  // merged here, so every reader sees one catalog. The shipped file
  // is never modified by an install.
  try {
    const overlay = await readJsonFile(path.join(STATE_DIR, 'desktop-apps.json'), { apps: [] });
    if (overlay && Array.isArray(overlay.apps)) parsed.apps = [...parsed.apps, ...overlay.apps];
  } catch { /* overlay absent — shipped catalog only */ }
  // Dedupe by id (first wins): the catalog is shared with the agent
  // that builds the apps, and parallel writes can double an entry.
  const seenIds = new Set();
  parsed.apps = parsed.apps.filter((a) => {
    if (!a.id || seenIds.has(a.id)) return false;
    seenIds.add(a.id);
    return true;
  });
  for (const a of parsed.apps) {
    if (!a.id || !a.name || !a.image || !a.program || !Number.isInteger(a.memory_mb)) {
      throw new Error(`desktop-catalog.json: app ${a.id || '?'} needs id, name, image, program, memory_mb`);
    }
  }
  desktopCatalogCache = parsed;
  return parsed;
}
function safeAppId(s) { return typeof s === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(s); }
// Catalog joined with live state: container running? image built?
// An app whose image is not built is reported, never faked launchable.
async function desktopAppState() {
  const catalog = await loadDesktopCatalog();
  const [containers, images] = await Promise.all([listContainers(), listImages()]);
  const byName = new Map((containers.items || []).map((c) => [c.name, c]));
  const builtImages = new Set((images.items || []).map((i) => `${i.repository}:${i.tag}`));
  return catalog.apps.map((a) => {
    const container = `polymath-${a.id}`;
    const c = byName.get(container);
    const running = !!c && /^Up\b/.test(c.status || '');
    const imageBuilt = builtImages.has(a.image);
    return {
      id: a.id, name: a.name, icon: a.icon || a.id,
      container, image: a.image, program: a.program, memory_mb: a.memory_mb,
      running, status: c ? (c.status || null) : null,
      image_built: imageBuilt,
      image_reason: imageBuilt ? null : 'Image not built — run prun build --app.',
    };
  });
}
// ---- Xpra windows, Tier 2 (desktop-environment-design §1.8) ----
// V2 PROVEN on the live laptop session (2026-12-26 ~12:50): `xpra info
// :100` lists windows as `windows.<wid>.<field>=<value>` with title,
// iconic (minimized), focused, geometry, class-instance.
// V3 PROVEN the same way (`xpra control :100 help` lists the commands;
// focus/unmap/map exercised live on wid 4194306: "gave focus to window
// 0x400002", "unmapped window 0x400002", "mapped window 4194306", and
// a bogus wid returns server error 127 "window ... does not exist"):
//   raise   -> xpra control :100 focus <wid>
//   restore -> xpra control :100 map <wid>   (re-show a hidden window)
//   close   -> xpra control :100 close <wid>
// The window actions go through the existing container-exec job
// (same as every other container action); the GET route parses
// `xpra info` synchronously because it answers a read.
const XPRA_WINDOW_ACTIONS = { close: 'close', restore: 'map', raise: 'focus' };
const XPRA_CLASS_TO_APP = {
  'firefox-esr': 'firefox', xterm: 'terminal', thunar: 'files',
  mousepad: 'editor', 'gnome-calculator': 'calculator',
  ristretto: 'image-viewer', evince: 'pdf',
};
function parseXpraInfo(text) {
  const byWid = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^windows\.(\d+)\.([^=]+)=(.*)$/);
    if (!m) continue;
    const [, wid, field, raw] = m;
    const cur = byWid.get(wid) || { wid };
    if (field === 'title') cur.title = raw;
    else if (field === 'iconic') cur.iconic = raw.trim() === 'True';
    else if (field === 'focused') cur.focused = raw.trim() === 'True';
    else if (field === 'maximized') cur.maximized = raw.trim() === 'True';
    else if (field === 'geometry') {
      const g = raw.trim().match(/^\((-?\d+),\s*(-?\d+),\s*(\d+),\s*(\d+)\)$/);
      if (g) { cur.x = Number(g[1]); cur.y = Number(g[2]); cur.w = Number(g[3]); cur.h = Number(g[4]); }
    } else if (field === 'class-instance') {
      // "'Navigator', 'firefox-esr'" — the second element is the program.
      const parts = raw.split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
      cur.class = parts[parts.length - 1] || null;
    }
    byWid.set(wid, cur);
  }
  return [...byWid.values()].map((w) => ({
    wid: w.wid,
    title: w.title || '',
    app: (w.class && XPRA_CLASS_TO_APP[w.class]) || null,
    iconic: !!w.iconic,
    focused: !!w.focused,
    maximized: !!w.maximized,
    x: w.x ?? null, y: w.y ?? null, w: w.w ?? null, h: w.h ?? null,
    class: w.class || null,
  }));
}
async function xpraInfoWindows() {
  const r = await nerdctl(['exec', 'polymath-xpra', 'xpra', 'info', ':100'], { timeout: 20000 });
  if (!r.ok) {
    throw new Error(r.stderr.trim().split('\n').filter(Boolean).pop() || r.error || 'xpra info failed');
  }
  return parseXpraInfo(r.stdout);
}
async function doDesktopLaunch(id) {
  const catalog = await loadDesktopCatalog();
  const app = catalog.apps.find((a) => a.id === id);
  if (!app) return { http: 404, body: { ok: false, error: 'unknown desktop app', detail: id } };
  const apps = await desktopAppState();
  const state = apps.find((a) => a.id === id);
  if (!state.image_built) {
    return { http: 409, body: { ok: false, error: 'image not built — run prun build --app', detail: state.image } };
  }
  const xpra = await xpraStatus();
  if (xpra.status !== 'up') {
    return { http: 503, body: { ok: false, error: 'Xpra screen is down — start polymath-xpra first', detail: `GET /api/display/xpra reports ${xpra.status}` } };
  }
  const containers = await listContainers();
  const existing = (containers.items || []).find((c) => c.name === state.container);
  if (existing && /^Up\b/.test(existing.status || '')) {
    return { http: 200, body: { ok: true, already_running: true, container: state.container } };
  }
  if (existing) {
    // A stopped/created same-named container would make `nerdctl run
    // --name` fail; remove it first (the name is ours, polymath-<id>).
    const rm = await nerdctl(['rm', state.container]);
    if (!rm.ok) return { http: 500, body: { ok: false, error: `could not remove stopped container ${state.container}`, detail: rm.stderr.trim().slice(0, 300) } };
  }
  const job = await enqueueJob('desktop-app-run', `run desktop app ${id}`, {
    name: state.container, image: state.image, program: state.program,
    memory_mb: state.memory_mb, shm_mb: app.shm_mb || null,
    volume: app.data_volume || null,
  });
  return { http: 200, body: { ok: true, job, container: state.container } };
}

// ---------------------------------------------------------------------------
// Self-service app install (self-service-install-design.md).
// Backend only: /api/install/* routes + app-install / app-remove jobs.
// The dashboard orchestrates (resolve → fetch → generate → build →
// verify → register); prun owns the one primitive that matters,
// `build --app` — there is no `prun install` in v1 (design D-SS9).
// VM only: the .deb closure path runs when the egress proxy env is
// present; direct apt in the build runs when it is not (laptop).
// No route takes a shell command, a Dockerfile blob, or a yaml blob —
// every step is a fixed argv built server-side from validated fields.
// ---------------------------------------------------------------------------
const APPS_DIR = path.join(PROJECT_HOME, 'apps');
const INSTALL_STAGING_DIR = path.join(STATE_DIR, 'install-staging');
const INSTALLS_FILE = path.join(STATE_DIR, 'installs.json');
const INSTALL_CATALOG_FILE = path.join(DASHBOARD_DIR, 'install-catalog.json');
const APT_KNOWN_FILE = path.join(DASHBOARD_DIR, 'apt-known.json');
const DESKTOP_APPS_FILE = path.join(STATE_DIR, 'desktop-apps.json');
const CTR_BIN = path.join(PROJECT_HOME, 'resources', 'runtime', 'bin', 'ctr');
// containerd socket for `ctr` (which takes --address; nerdctl instead
// reads it from NERDCTL_TOML). Without --address, ctr dials the DEFAULT
// socket — on this VM that is the SYSTEM containerd (PodPitch's), not
// ours: pulls land in the wrong store and overlayfs extract fails in
// the sandbox (2026-12-27). Read the address from nerdctl.toml so VM
// and laptop stay correct.
function containerdAddress() {
  try {
    const m = fs.readFileSync(NERDCTL_TOML, 'utf8').match(/^\s*address\s*=\s*"([^"]+)"/m);
    if (m) return m[1];
  } catch { /* fall through to the default socket */ }
  return '/run/containerd/containerd.sock';
}
const CTR_ADDR = containerdAddress();
const INSTALL_TIMEOUT_S = 1800; // design §7: build timeout 30 min
const REMOVE_TIMEOUT_S = 600;
const DEB_MAX_BYTES = 500 * 1024 * 1024;
const CLONE_MAX_BYTES = 500 * 1024 * 1024;
const DISK_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];
const INSTALL_STEPS = ['resolve', 'fetch', 'generate', 'build', 'verify', 'register'];
const HUB_INSTALL_STEPS = ['resolve', 'fetch', 'generate', 'verify', 'register']; // Hub: no build, the pulled image IS the app
// .deb-to-container (generic runtime install, Shuvo's correction 2026-12-27
// ~06:23): NO per-app Dockerfile for .deb/apt apps. One generic
// app-runner image; apt installs the app at RUNTIME inside a container
// from it, the launcher detects the entry point, and the container is
// committed to a per-app image (nerdctl commit). No buildkit, no per-app
// build step. GitHub repos KEEP the Dockerfile build (the repo HAS one).
const APP_RUNNER_IMAGE = 'polymath/runtime:app-runner-1';
const RUNTIME_INSTALL_STEPS = ['resolve', 'fetch', 'runtime-install', 'commit', 'register'];
const REMOVE_STEPS = ['stop', 'remove-container', 'remove-image', 'delete-files', 'remove-catalog', 'remove-volume', 'remove-record'];
const KIND_VALUES = new Set(['gui', 'cli', 'server']);
const DEBIAN_PKG_RE = /^[a-z0-9][a-z0-9.+_-]*$/;
const BINARY_RE = /^[A-Za-z0-9][A-Za-z0-9._+\/-]*$/;
const GITHUB_URL_RE = /^(?:https:\/\/)?github\.com\/([A-Za-z0-9_][A-Za-z0-9_.-]*)\/([A-Za-z0-9_][A-Za-z0-9_.-]*?)(?:\.git)?\/?$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class InstallError extends Error {
  constructor(status, message, detail) { super(message); this.status = status; if (detail) this.detail = detail; }
}
function hasEgressProxy() { return !!(process.env.http_proxy || process.env.HTTP_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY); }
function slugify(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64); }
// Host path of an app folder (what prun jobs take — F1 rule). Server-side
// file access goes through hostPath() of the same path.
function appFolder(appId) { return path.join(PROJECT_HOME, 'apps', appId); }
function dataVolumeName(appId) { return `apps-${appId}-data`; }
function execFileAsync(bin, argv, { timeout = 60000, maxBuffer = 16 * 1024 * 1024, env } = {}) {
  return new Promise((resolve) => {
    execFile(bin, argv, { timeout, maxBuffer, killSignal: 'SIGKILL', env: env || process.env }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : null, timedOut: !!err && !!err.killed });
    });
  });
}
// Spawn with live streaming into the job log. Returns {code, timedOut}.
// The child is killed (SIGKILL) past timeoutMs.
async function spawnLogged(jobId, bin, argv, { env, timeoutMs } = {}) {
  const shown = [bin.split('/').pop(), ...argv].join(' ');
  await appendJobLog(jobId, `$ ${shown}\n`);
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { env: env || process.env });
    let timer = null, timedOut = false;
    // Accumulate output (capped) so callers can quote the REAL error in
    // the thrown message — a generic fallback ("not in bookworm") cost
    // hours by misdiagnosing a proxy 407 (Chrome fetch, 2026-12-27).
    let output = '';
    const feed = (d) => {
      const s = d.toString('utf8');
      appendJobLog(jobId, s);
      output += s;
      if (output.length > 8192) output = output.slice(-8192);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => { if (timer) clearTimeout(timer); appendJobLog(jobId, `spawn error: ${e.message}\n`); resolve({ code: 1, timedOut: false, spawnError: e.message, output }); });
    child.on('close', (c) => {
      if (timer) clearTimeout(timer);
      if (timedOut) { appendJobLog(jobId, `timeout after ${Math.round(timeoutMs / 1000)}s — killed\n`); resolve({ code: 124, timedOut: true, output }); }
      else resolve({ code: c ?? 1, timedOut: false, output });
    });
  });
}

// ---- install records (design §4.4) ----
async function loadInstalls() {
  const data = await readJsonFile(INSTALLS_FILE, { installs: [] });
  if (!data || !Array.isArray(data.installs)) return { installs: [] };
  return data;
}
async function saveInstalls(data) { await writeJsonFile(INSTALLS_FILE, data); }
async function getInstall(id) { const d = await loadInstalls(); return (d.installs || []).find((x) => x.id === id) || null; }
async function saveInstallRecord(rec) {
  const d = await loadInstalls();
  const i = d.installs.findIndex((x) => x.id === rec.id);
  if (i >= 0) d.installs[i] = rec; else d.installs.unshift(rec);
  await saveInstalls(d);
  // install.json next to the generated files — only while the folder
  // exists (a failed install's folder is deleted by cleanup).
  const dir = hostPath(appFolder(rec.id));
  if (await exists(dir)) await fsp.writeFile(path.join(dir, 'install.json'), JSON.stringify(rec, null, 2), 'utf8').catch(() => {});
  return rec;
}
// ---- desktop overlay (design §4.4, see loadDesktopCatalog) ----
async function loadDesktopOverlay() {
  const data = await readJsonFile(DESKTOP_APPS_FILE, { apps: [] });
  return Array.isArray(data && data.apps) ? data.apps : [];
}
async function saveDesktopOverlay(apps) {
  await writeJsonFile(DESKTOP_APPS_FILE, { apps });
  desktopCatalogCache = null;
}
async function addDesktopOverlay(entry) {
  const apps = await loadDesktopOverlay();
  const i = apps.findIndex((a) => a.id === entry.id);
  if (i >= 0) apps[i] = entry; else apps.push(entry);
  await saveDesktopOverlay(apps);
}
async function removeDesktopOverlay(id) {
  const apps = await loadDesktopOverlay();
  const next = apps.filter((a) => a.id !== id);
  if (next.length !== apps.length) await saveDesktopOverlay(next);
}
// ---- catalog + known-kind tables (design §3b/§5.5) ----
const APT_KNOWN_BUILTIN = {
  vlc: { kind: 'gui' }, gimp: { kind: 'gui' }, 'firefox-esr': { kind: 'gui' },
  htop: { kind: 'cli' }, nginx: { kind: 'server', port: 80, run_command: "nginx -g 'daemon off;'" },
  neofetch: { kind: 'cli' }, jq: { kind: 'cli' },
};
async function loadAptKnown() {
  const data = await readJsonFile(APT_KNOWN_FILE, null);
  if (data && data.known && typeof data.known === 'object') return { ...APT_KNOWN_BUILTIN, ...data.known };
  return { ...APT_KNOWN_BUILTIN };
}
async function loadInstallCatalog() {
  const data = await readJsonFile(INSTALL_CATALOG_FILE, null);
  if (!data || !Array.isArray(data.apps)) throw new Error('install-catalog.json has no apps array');
  return data.apps;
}
async function installJobRunning(appId) {
  const jobs = await loadJobs();
  return jobs.find((j) => (j.type === 'app-install' || j.type === 'app-remove') && j.params && j.params.appId === appId && (j.status === 'queued' || j.status === 'running')) || null;
}
async function assertAppIdFree(appId) {
  const rec = await getInstall(appId);
  if (rec && rec.status === 'installed') throw new InstallError(409, `'${appId}' is already installed (version ${rec.version}, from ${rec.method}). Reinstall it, or remove it first.`);
  if (await exists(hostPath(appFolder(appId)))) throw new InstallError(409, `'${appId}' already exists as a project folder — remove it first or pick another name.`);
  const found = await findProject(appId);
  if (found) throw new InstallError(409, `'${appId}' is already registered as a project — remove it first or pick another name.`);
  const running = await installJobRunning(appId);
  if (running) throw new InstallError(409, `an install for '${appId}' is already ${running.status} (job ${running.id})`);
}
async function diskPrecheck(needLabel) {
  const disk = await diskStats();
  const free = disk.avail_bytes;
  if (typeof free !== 'number') throw new Error('could not read free disk space — refusing to install blind');
  if (free < DISK_MIN_FREE_BYTES) throw new Error(`Not enough disk — ${(Math.round(free / 1e8) / 10)} GB free, this install needs about ${needLabel}. Free space or prune first.`);
}
async function assertBaseImageBuilt(image) {
  const r = await nerdctl(['images', '-q', image], { timeout: 60000 });
  if (!r.ok || !r.stdout.trim()) throw new Error(`base image ${image} is not built yet — build it from Maintenance first`);
}

// ---- apt probe container (design §3b) ----
// The host is Ubuntu — its apt-cache would answer for noble, not
// bookworm. Resolution runs in a throwaway container from the
// bookworm base (the design's "container-exec-style one-shot job"
// option), with the proxy env passed through so apt can fetch.
function probeArgv(script, args, mounts) {
  const a = ['run', '--rm', '--network', 'host'];
  // NO proxy -e flags here (2026-12-27): the cell auto-injects a FRESH
  // egress-proxy credential into every container at creation, and an
  // explicit -e overrides it with the dashboard's own credential — which
  // is stale minutes after the dashboard starts (the password rotates),
  // so apt inside the probe gets 407 Proxy Authentication Required while
  // host apt/curl work fine. With no -e, the cell injects a fresh
  // credential and apt-get update succeeds. (On the laptop there is no
  // egress proxy, so nothing is lost there either.)
  for (const [hostDir, contDir] of (mounts || [])) a.push('-v', `${hostDir}:${contDir}`);
  a.push('polymath/runtime:base-bookworm', 'sh', '-c', script, 'sh', ...(args || []));
  return a;
}
// Diagnostic, printed INSIDE the fetch container: does the container
// actually have a credentialed proxy? (The Chrome 407 was a stale/missing
// credential — the dashboard's startup env goes stale as credentials
// rotate, so never assume the chain works; the container's env is the
// truth.) Checks BOTH cases — the cell may inject either. The password
// is never printed — only whether '@' (user:pass@) is present.
const PROXY_CHECK_LINE = 'echo "proxy-check: http_proxy=$(case "$http_proxy" in *@*) echo creds;; *) echo no-creds;; esac) HTTP_PROXY=$(case "$HTTP_PROXY" in *@*) echo creds;; *) echo no-creds;; esac)"';
// Pull the real apt error lines out of probe output for an honest error
// message: the `E:` / `Failed to fetch` / 407 lines, not a generic
// fallback. Falls back to the last non-empty lines.
function aptErrorLines(output) {
  const lines = String(output || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => /^(E:|W: .*Failed|Failed to fetch|Err:)/.test(l) || /407/.test(l));
  const use = (err.length ? err : lines.slice(-3)).slice(0, 4);
  return use.length ? use.join(' ') : 'apt failed (no output captured — see the job log)';
}
async function probeCapture(script, args, { timeoutMs = 600000, mounts = null } = {}) {
  return execFileAsync(NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...probeArgv(script, args, mounts)], { timeout: timeoutMs, env: nerdctlEnv });
}
async function probeStream(jobId, script, args, { timeoutMs = 600000, mounts = null } = {}) {
  // Same env as probeCapture: without NERDCTL_TOML the nerdctl call
  // goes to the system containerd and the fetch fails with
  // "failed to resolve image: pull access denied ... insufficient_scope"
  // (2026-12-27 — the test server starts without NERDCTL_TOML in env).
  return spawnLogged(jobId, NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...probeArgv(script, args, mounts)], { timeoutMs, env: nerdctlEnv });
}
function parsePolicyCandidate(text) {
  const m = String(text || '').match(/^\s*Candidate:\s*(\S+)\s*$/m);
  return m ? m[1] : null;
}
async function aptPolicy(pkg) {
  const r = await probeCapture('apt-get update -qq || exit 7\napt-cache policy "$1"', [pkg], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt probe timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : `apt probe failed: ${(r.stderr || r.error || '').trim().split('\n').slice(-3).join(' ')}`);
  return { candidate: parsePolicyCandidate(r.stdout), raw: r.stdout };
}
async function aptMadison(pkg) {
  const r = await probeCapture('apt-get update -qq || exit 7\napt-cache madison "$1"', [pkg], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt probe timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : 'apt probe failed');
  return r.stdout.split('\n').map((l) => { const m = l.match(/^\s*\S+\s*\|\s*(\S+)\s*\|/); return m ? m[1] : null; }).filter(Boolean);
}
async function aptSearch(q) {
  const script = 'apt-get update -qq || exit 7\napt-cache search --names-only "$1" | head -10 > /tmp/s.txt\nwhile IFS= read -r line; do\n  n=${line%% *}\n  d=${line#* - }\n  v=$(apt-cache policy "$n" | sed -n \'s/^  Candidate: //p\' | head -1)\n  printf \'%s\\t%s\\t%s\\n\' "$n" "$v" "$d"\ndone < /tmp/s.txt';
  const r = await probeCapture(script, [q], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt search timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : `apt search failed: ${(r.stderr || r.error || '').trim().split('\n').slice(-3).join(' ')}`);
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const [name, version, ...rest] = line.split('\t');
    return { name, version: version && version !== '(none)' ? version : null, description: rest.join('\t') || '' };
  }).filter((m) => m.name);
}
async function dpkgDebInfo(file) {
  const r = await execFileAsync('dpkg-deb', ['--info', file], { timeout: 30000 });
  if (!r.ok) return { ok: false, error: (r.stderr || r.error || 'dpkg-deb failed').trim().split('\n').slice(-2).join(' ') };
  const get = (k) => { const m = r.stdout.match(new RegExp('^\\s*' + k + ':\\s*(.+)$', 'm')); return m ? m[1].trim() : null; };
  return { ok: true, package: get('Package'), version: get('Version'), arch: get('Architecture'), depends: get('Depends'), description: get('Description') };
}

// UNIFIED ENTRY POINT (one rule for every packaged app): the entry point
// is the package's own declared entry point — the .desktop file's Exec
// line, with % field codes stripped. Never invented by us. Returns null
// when the package ships no .desktop file (caller falls back to the
// binary name). Host dpkg-deb reads any .deb, no container needed.
async function debDesktopExec(debPath) {
  const r = await execFileAsync('sh', ['-c', 'dpkg-deb --fsys-tarfile "$1" | tar -xO ./usr/share/applications/*.desktop 2>/dev/null | head -60', 'sh', debPath], { timeout: 30000 });
  if (!r.ok || !r.stdout) return null;
  const m = r.stdout.match(/^Exec\s*=\s*(.+)$/m);
  if (!m) return null;
  const exec = m[1].trim().replace(/\s*%[a-zA-Z]\s*/g, ' ').trim();
  return exec || null;
}

// ---- GitHub detect (design §3a) ----
// Synchronous, before any install starts. Depth-1 clone into staging,
// read-only scan, staging deleted on reply. Never executes repo code.
const DETECTIONS = new Map();
// Join a command argv array into ONE shell string for `sh -c`.
// Elements with spaces or shell metacharacters must be quoted, or the
// shell splits them: ["nginx","-g","daemon off;"] joined with plain
// spaces runs as `nginx -g daemon off;` and nginx dies with
// `invalid option: "off"` (docker-nginx-hello-world, 2026-12-27).
function joinShellCmd(arr) {
  return (arr || []).map((x) => {
    const s = String(x);
    return /[\s"'$`\\!#&*();<>|]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s;
  }).join(' ');
}
// Default command of a base image, from its stored config — the same
// inspect pattern fetchHub uses. Returns { present, cmd, entrypoint }:
// present=false when the image is not in the local store and could not
// be pulled. If the base image is not on this host, it is pulled first
// (a public base image — the build would pull it anyway; `ctr` is the
// working pull path on the VM, nerdctl pull is broken). Without this the
// Dockerfile's missing CMD/ENTRYPOINT cannot be resolved at all.
async function baseImageDefaultCommand(ref) {
  let insp = await nerdctl(['inspect', ref], { timeout: 60000 });
  if (!insp.ok) {
    const pull = await execFileAsync(CTR_BIN, ['--address', CTR_ADDR, '--namespace', NERDCTL_NS, 'images', 'pull', ref], { timeout: 600000 });
    if (!pull.ok) return { present: false, cmd: null, entrypoint: null };
    insp = await nerdctl(['inspect', ref], { timeout: 60000 });
    if (!insp.ok) return { present: false, cmd: null, entrypoint: null };
  }
  try {
    const arr = JSON.parse(insp.stdout);
    const first = Array.isArray(arr) ? arr[0] : arr;
    const cfg = (first && first.Config) || null;
    const cmd = cfg && Array.isArray(cfg.Cmd) && cfg.Cmd.length ? joinShellCmd(cfg.Cmd) : null;
    const entry = cfg && Array.isArray(cfg.Entrypoint) && cfg.Entrypoint.length ? joinShellCmd(cfg.Entrypoint) : null;
    return { present: true, cmd, entrypoint: entry };
  } catch { return { present: true, cmd: null, entrypoint: null }; }
}
async function detectGitHubRepo(repoUrl) {
  const m = String(repoUrl || '').trim().match(GITHUB_URL_RE);
  if (!m) throw new InstallError(400, "That is not a GitHub repo link — paste the repo's main page link.");
  const [, owner, repo] = m;
  const url = `https://github.com/${owner}/${repo}`;
  const stage = path.join(INSTALL_STAGING_DIR, 'detect-' + newJobId());
  const repoDir = path.join(stage, 'repo');
  await fsp.mkdir(stage, { recursive: true });
  try {
    const clone = await execFileAsync('git', ['clone', '--depth', '1', '--single-branch', url, repoDir], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
    if (!clone.ok) {
      const errText = clone.stderr || clone.error || '';
      if (/Repository not found/i.test(errText)) throw new InstallError(404, 'GitHub says that repo does not exist (404). Check the link.');
      if (/Authentication failed|private|permission denied|Could not read Username|terminal prompts disabled/i.test(errText)) throw new InstallError(409, 'This repo is private — private repos are not supported yet.');
      if (clone.timedOut) throw new InstallError(400, 'The clone timed out after 5 minutes — the repo is too big or GitHub is slow.');
      throw new InstallError(400, 'Could not clone the repo: ' + errText.trim().split('\n').slice(-2).join(' '));
    }
    const du = await execFileAsync('du', ['-sb', repoDir], { timeout: 60000 });
    const bytes = Number((du.stdout || '').split(/\s+/)[0]);
    if (bytes > CLONE_MAX_BYTES) throw new InstallError(400, 'The repo is too big to install (> 500 MB).');
    const entries = await fsp.readdir(repoDir);
    const has = (n) => entries.includes(n);
    const readText = async (p) => fsp.readFile(p, 'utf8').catch(() => null);
    let pkgJson = null;
    if (has('package.json')) { try { pkgJson = JSON.parse(await readText(path.join(repoDir, 'package.json')) || ''); } catch { pkgJson = null; } }
    const cargoToml = has('Cargo.toml') ? await readText(path.join(repoDir, 'Cargo.toml')) : null;
    const dockerfile = has('Dockerfile') ? await readText(path.join(repoDir, 'Dockerfile')) : null;
    const desktopFiles = entries.filter((e) => e.endsWith('.desktop'));
    if (!desktopFiles.length && has('desktop')) {
      try { const d = await fsp.readdir(path.join(repoDir, 'desktop')); desktopFiles.push(...d.filter((e) => e.endsWith('.desktop')).map((e) => 'desktop/' + e)); } catch { /* no desktop dir */ }
    }
    let desktopExec = null;
    if (desktopFiles.length) {
      const txt = await readText(path.join(repoDir, desktopFiles[0]));
      const em = txt ? txt.match(/^Exec\s*=\s*(.+)$/m) : null;
      if (em) desktopExec = em[1].trim().replace(/\s*%[a-zA-Z]\s*/g, ' ').trim();
    }
    const signals = [];
    if (dockerfile) signals.push('Dockerfile');
    if (pkgJson) {
      const lock = has('package-lock.json') ? 'package-lock.json' : has('yarn.lock') ? 'yarn.lock' : has('pnpm-lock.yaml') ? 'pnpm-lock.yaml' : null;
      signals.push(lock ? `package.json + ${lock}` : 'package.json (no lockfile)');
    }
    if (cargoToml) signals.push(has('Cargo.lock') ? 'Cargo.toml + Cargo.lock' : 'Cargo.toml (no lockfile)');
    for (const [file, label] of [['configure.ac', 'C + autotools'], ['Makefile.am', 'C + autotools'], ['CMakeLists.txt', 'C + CMake'], ['go.mod', 'Go'], ['requirements.txt', 'Python'], ['pyproject.toml', 'Python'], ['setup.py', 'Python']]) {
      if (has(file)) signals.push(`${file} (${label})`);
    }
    // Release .deb assets (unauthenticated GitHub API, 60 req/hr —
    // a rate-limit failure just means no assets are listed).
    let releaseAssets = null;
    try {
      const r = await execFileAsync('curl', ['-s', '--max-time', '20', `https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`], { timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
      if (r.ok) {
        const rels = JSON.parse(r.stdout);
        const assets = [];
        for (const rel of (Array.isArray(rels) ? rels : [])) {
          for (const a of (rel.assets || [])) {
            if (a.name && a.name.endsWith('.deb')) assets.push({ name: a.name, size: a.size, url: a.browser_download_url });
          }
        }
        releaseAssets = assets.slice(0, 10);
      }
    } catch { releaseAssets = null; }
    const lockfile = has('package-lock.json') || has('yarn.lock') || has('pnpm-lock.yaml');
    let build = null, kind = null, kindSource = 'user-choice', runCommand = null, entrypoint = null, port = null, fromLine = null, unsupportedReason = null;
    if (dockerfile) {
      build = 'dockerfile';
      const fromM = dockerfile.match(/^FROM\s+(\S+)/m); fromLine = fromM ? fromM[1] : null;
      const exposeM = dockerfile.match(/^EXPOSE\s+(\d+)/m); if (exposeM) port = Number(exposeM[1]);
      const cmds = [...dockerfile.matchAll(/^CMD\s+(.+)$/gm)];
      if (cmds.length) {
        const last = cmds[cmds.length - 1][1].trim();
        try { const arr = JSON.parse(last); runCommand = Array.isArray(arr) ? joinShellCmd(arr) : last; } catch { runCommand = last; }
      }
      // ENTRYPOINT is the run command when there is no CMD (e.g.
      // http-party/http-server uses ENTRYPOINT ["node", "./bin/http-server"]
      // and no CMD). It is kept separate from runCommand on purpose:
      // verify runs the image default when runCommand is null (the
      // ENTRYPOINT then runs naturally), while the generated polymath.yaml
      // needs a run.command for prun's validation — see genInstallYaml.
      const entries = [...dockerfile.matchAll(/^ENTRYPOINT\s+(.+)$/gm)];
      if (entries.length) {
        const last = entries[entries.length - 1][1].trim();
        try { const arr = JSON.parse(last); entrypoint = Array.isArray(arr) ? joinShellCmd(arr) : last; } catch { entrypoint = last; }
      }
      // No CMD and no ENTRYPOINT in the repo Dockerfile (e.g.
      // Einsteinish/docker-nginx-hello-world is just FROM nginx + COPY):
      // the built image inherits the BASE image's default command, so
      // resolve it from the base image's config. Without this the
      // generator wrote run.command "true" and the container ran `true`
      // and exited in 1 s while nginx never started (2026-12-27).
      if (!runCommand && !entrypoint && fromLine && !fromLine.startsWith('-')) {
        const baseCfg = await baseImageDefaultCommand(fromLine);
        if (baseCfg.cmd) runCommand = baseCfg.cmd;
        else if (baseCfg.entrypoint) entrypoint = baseCfg.entrypoint;
        else if (baseCfg.present) unsupportedReason = `This Dockerfile has no CMD or ENTRYPOINT, and its base image (${fromLine}) has no default command either — I can't tell what the app runs. Add a CMD to the Dockerfile.`;
        else unsupportedReason = `This Dockerfile has no CMD or ENTRYPOINT, and its base image (${fromLine}) is not on this host, so I can't tell what the app runs. Add a CMD to the Dockerfile, or pull the base image first.`;
      }
    } else if (pkgJson) {
      if (!lockfile) unsupportedReason = 'This Node app has no lockfile — I install from the lockfile so the build is reproducible. Ask the repo owner for one, or install from its Dockerfile.';
      else build = 'node';
    } else if (cargoToml) {
      if (!has('Cargo.lock')) unsupportedReason = 'This Rust app has no lockfile — I install from the lockfile so the build is reproducible. Ask the repo owner for one, or install from its Dockerfile.';
      else build = 'rust';
    } else if (releaseAssets && releaseAssets.length) {
      build = 'deb';
    }
    if (!build && !unsupportedReason) {
      const found = signals.length ? signals.join(', ') : 'no recognizable build files';
      unsupportedReason = `I could not tell how to build this. Found: ${found}. I can build: Dockerfile, Node (package.json), Rust (Cargo.toml).`;
    }
    if (desktopFiles.length) { kind = 'gui'; kindSource = 'desktop-file'; }
    else if (pkgJson && (pkgJson.dependencies?.electron || pkgJson.devDependencies?.electron)) { kind = 'gui'; kindSource = 'electron'; }
    else if (build === 'dockerfile' && port) { kind = 'server'; kindSource = 'server-port'; }
    else if (pkgJson && (pkgJson.dependencies?.express || pkgJson.dependencies?.fastify || pkgJson.dependencies?.koa || pkgJson.dependencies?.next || pkgJson.dependencies?.['@nestjs/core'])) { kind = 'server'; kindSource = 'server-port'; }
    else if (pkgJson && pkgJson.bin) { kind = 'cli'; kindSource = 'bin'; }
    else if (cargoToml) { kind = 'cli'; kindSource = 'bin'; }
    if (build === 'node' && pkgJson) {
      if (pkgJson.scripts?.start) runCommand = 'npm start';
      else if (pkgJson.bin) runCommand = typeof pkgJson.bin === 'string' ? pkgJson.bin : Object.keys(pkgJson.bin)[0];
    }
    if (build === 'rust' && cargoToml) {
      const binM = cargoToml.match(/\[\[bin\]\]\s*\n\s*name\s*=\s*"([^"]+)"/);
      const pkgM = cargoToml.match(/\[package\][\s\S]*?name\s*=\s*"([^"]+)"/);
      const bin = (binM && binM[1]) || (pkgM && pkgM[1]) || repo;
      runCommand = `/app/target/release/${bin}`;
    }
    if (desktopExec) runCommand = desktopExec;
    const commit = (await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { timeout: 15000 })).stdout.trim();
    const id = newJobId();
    const detection = { id, owner, repo, repo_url: url, commit, signals, build, kind, kind_source: kindSource, run_command: runCommand, entrypoint, port, from_line: fromLine, release_assets: releaseAssets, unsupported_reason: unsupportedReason };
    DETECTIONS.set(id, { ...detection, expires_at: Date.now() + 3600 * 1000 });
    return detection;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- .deb upload (design §5.4) ----
// Hand-rolled streaming multipart/form-data parser: one field `file`
// only, max 500 MB, streamed to disk, never buffered in RAM. The
// filename from the part header is ignored for the disk name.
async function readMultipartDeb(req) {
  const ct = req.headers['content-type'] || '';
  const m = ct.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) throw new InstallError(400, 'upload must be multipart/form-data with a file field');
  const boundary = (m[1] || m[2]).trim();
  const len = Number(req.headers['content-length'] || 0);
  if (len > DEB_MAX_BYTES) throw new InstallError(413, 'That file is too big — the limit is 500 MB.');
  await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
  // Uploads expire after 24 h — prune on the next upload.
  try {
    const now = Date.now();
    for (const f of await fsp.readdir(INSTALL_STAGING_DIR)) {
      if (!f.endsWith('.deb')) continue;
      const st = await fsp.stat(path.join(INSTALL_STAGING_DIR, f)).catch(() => null);
      if (st && now - st.mtimeMs > 24 * 3600 * 1000) await fsp.unlink(path.join(INSTALL_STAGING_DIR, f)).catch(() => {});
    }
  } catch { /* pruning is best-effort */ }
  const id = newJobId();
  const tmpFile = path.join(INSTALL_STAGING_DIR, id + '.deb');
  const out = fs.createWriteStream(tmpFile);
  const bnd = Buffer.from('--' + boundary);
  const needle = Buffer.concat([Buffer.from('\r\n'), bnd]);
  let state = 'preamble';
  let buf = Buffer.alloc(0);
  let filename = null;
  let fileBytes = 0;
  const writeChunk = (data) => new Promise((resolve, reject) => out.write(data, (e) => (e ? reject(e) : resolve())));
  try {
    for await (const chunk of req) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (state === 'preamble') {
          const i = buf.indexOf(bnd);
          if (i === -1) { buf = buf.subarray(Math.max(0, buf.length - bnd.length)); break; }
          buf = buf.subarray(i + bnd.length);
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; break; }
          if (buf[0] === 0x0d && buf[1] === 0x0a) { buf = buf.subarray(2); state = 'headers'; continue; }
          break;
        }
        if (state === 'headers') {
          const i = buf.indexOf('\r\n\r\n');
          if (i === -1) break;
          const head = buf.subarray(0, i).toString('utf8');
          buf = buf.subarray(i + 4);
          const disp = head.match(/Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i);
          if (!disp || disp[1] !== 'file') throw new InstallError(400, 'upload must carry one field named "file"');
          filename = disp[2] || '';
          if (!filename.toLowerCase().endsWith('.deb')) throw new InstallError(400, 'That is not a .deb file.');
          state = 'file';
          continue;
        }
        if (state === 'file') {
          const i = buf.indexOf(needle);
          if (i !== -1) {
            if (i > 0) { await writeChunk(buf.subarray(0, i)); fileBytes += i; }
            buf = buf.subarray(i + needle.length);
            state = 'after-file';
            continue;
          }
          const keep = needle.length + 4;
          if (buf.length > keep) {
            const w = buf.subarray(0, buf.length - keep);
            await writeChunk(w); fileBytes += w.length;
            buf = buf.subarray(buf.length - keep);
          }
          if (fileBytes > DEB_MAX_BYTES) throw new InstallError(413, 'That file is too big — the limit is 500 MB.');
          break;
        }
        if (state === 'after-file') {
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; break; }
          throw new InstallError(400, 'upload must carry exactly one file field');
        }
        break;
      }
      if (state === 'done') break;
    }
  } catch (e) {
    try { req.destroy(); } catch { /* socket gone */ }
    await new Promise((r) => out.end(r)).catch(() => {});
    await fsp.unlink(tmpFile).catch(() => {});
    throw e;
  }
  await new Promise((r) => out.end(r));
  if (state !== 'done' && state !== 'after-file') { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'incomplete upload — the file did not arrive'); }
  if (!filename) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'upload must carry one field named "file"'); }
  if (fileBytes === 0) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'That file is empty.'); }
  if (fileBytes > DEB_MAX_BYTES) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(413, `That file is ${Math.round(fileBytes / 1048576)} MB — the limit is 500 MB.`); }
  const info = await dpkgDebInfo(tmpFile);
  if (!info.ok || !info.package) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'That is not a .deb file.', info.error || undefined); }
  if (info.arch !== 'amd64') { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, `This .deb is for ${info.arch}, not amd64.`); }
  return { id, filename, bytes: fileBytes, package: info.package, version: info.version, arch: info.arch };
}
// Resolve a .deb install source (upload / host path / URL) to a staged
// file + its real package identity, synchronously, before any job.
async function resolveDebSource(body) {
  const keys = ['upload_id', 'path', 'url'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '');
  if (keys.length !== 1) throw new InstallError(400, 'give exactly one of upload_id, path or url');
  await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
  let stagingFile, filename, sourceKind;
  if (body.upload_id) {
    if (typeof body.upload_id !== 'string' || !/^[a-z0-9]+$/.test(body.upload_id)) throw new InstallError(400, 'invalid upload_id');
    stagingFile = path.join(INSTALL_STAGING_DIR, body.upload_id + '.deb');
    if (!await exists(stagingFile)) throw new InstallError(400, 'that upload is gone (uploads expire after 24 h) — upload the .deb again');
    filename = body.upload_id + '.deb';
    sourceKind = 'upload';
  } else if (body.path) {
    if (typeof body.path !== 'string' || !body.path.startsWith('/')) throw new InstallError(400, 'path must be an absolute path on the host');
    if (!await exists(body.path)) throw new InstallError(400, `not found: ${body.path}`);
    try { await fsp.access(body.path, fs.constants.R_OK); } catch { throw new InstallError(400, `not readable: ${body.path}`); }
    stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    await fsp.copyFile(body.path, stagingFile);
    filename = path.basename(body.path);
    sourceKind = 'path';
  } else {
    const url = String(body.url);
    let u;
    try { u = new URL(url); } catch { throw new InstallError(400, 'That is not a valid URL.'); }
    if (u.protocol !== 'https:') throw new InstallError(400, 'The .deb URL must be https.');
    if (!u.pathname.toLowerCase().endsWith('.deb')) throw new InstallError(400, 'That link did not give me a .deb file (the URL does not end in .deb).');
    stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    const dl = await execFileAsync('curl', ['-L', '--max-time', '300', '--max-filesize', String(DEB_MAX_BYTES), '-o', stagingFile, url], { timeout: 320000, maxBuffer: 4 * 1024 * 1024 });
    if (!dl.ok) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, `Could not download that .deb: ${(dl.stderr || dl.error || '').trim().split('\n').slice(-2).join(' ')}`); }
    const st = await fsp.stat(stagingFile).catch(() => null);
    if (!st || st.size === 0) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That link did not give me a .deb file (empty download).'); }
    if (st.size > DEB_MAX_BYTES) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(413, 'That download is too big — the limit is 500 MB.'); }
    filename = path.basename(u.pathname);
    sourceKind = 'url';
  }
  // Magic bytes first: a .deb starts with "!<arch>\n" — an HTML error
  // page fails here before dpkg-deb ever runs.
  const fh = await fsp.open(stagingFile, 'r').catch(() => null);
  let head = '';
  if (fh) { const b = Buffer.alloc(8); await fh.read(b, 0, 8, 0).catch(() => {}); await fh.close().catch(() => {}); head = b.toString('latin1'); }
  if (head !== '!<arch>\n') { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That link did not give me a .deb file (got HTML/text).'); }
  const info = await dpkgDebInfo(stagingFile);
  if (!info.ok || !info.package) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That is not a .deb file.', info.error || undefined); }
  if (info.arch !== 'amd64') { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, `This .deb is for ${info.arch}, not amd64.`); }
  return { stagingFile, filename, sourceKind, package: info.package, version: info.version, arch: info.arch, depends: info.depends };
}

// ---- generated files (design §4) ----
function genInstallYaml(p) {
  const lines = [];
  lines.push('version: 1');
  lines.push(`project: ${p.appId}`);
  lines.push(`# Installed via ${p.method} on ${nowIso().slice(0, 10)}. Source: ${p.source}.`);
  lines.push('# Regenerated on reinstall — hand edits are lost. See install.json.');
  lines.push('runtime:');
  lines.push('  # Schema requires a language; the image pin IS the resolution.');
  lines.push('  language: node');
  lines.push(`  image: ${p.image}`);
  // prun REQUIRES a run.command in polymath.yaml — omitting `run:` fails
  // the build with "missing field `run`" (seen on http-party/http-server,
  // 2026-12-26). When the repo gives no run command (Dockerfile with
  // ENTRYPOINT but no CMD), the image's ENTRYPOINT is the run command.
  // If neither exists, FAIL FAST here — writing `true` (the old fallback)
  // made the container run `true` and exit in 1 s while the real app
  // never started (docker-nginx-hello-world, 2026-12-27). Detect is
  // supposed to resolve the base image's default command first; reaching
  // here with nothing means detect missed it, and a silent `true` would
  // install a dead app.
  const runCmd = p.runCommand || p.entrypoint;
  if (!runCmd) throw new Error(`No run command for ${p.appId} — the source gives no CMD/ENTRYPOINT and no default could be determined. Add a CMD to the Dockerfile or pick a runnable command.`);
  lines.push('run:');
  lines.push(`  command: ${JSON.stringify(runCmd)}`);
  if (p.port) {
    lines.push('ports:');
    lines.push(`  - container: ${p.port}`);
    lines.push(`    host: ${p.port}`);
    lines.push('    protocol: tcp');
    lines.push('    publish: true');
  }
  lines.push('sandbox:');
  lines.push(`  memory_mb: ${p.memoryMb || 512}`);
  lines.push('  cpu: 1.0');
  lines.push('  pids: 256');
  // Intended policy; the launch path records the actual one (design
  // §4.2 network note — on the VM adapter prun maps every mode to host).
  lines.push(`  network: ${p.kind === 'cli' ? 'internal-only' : 'full'}`);
  // Installed apps need a writable rootfs to actually run: nginx needs
  // /var/cache/nginx + /var/log/nginx, GUI apps need ~/.config. prun's
  // --read-only only gives a writable /tmp tmpfs, so readonly_rootfs:
  // true makes Start fail (nginx emerg: mkdir /var/cache/nginx failed,
  // read-only file system) while the install's own verify — which runs
  // without the sandbox — passes. Desktop launch already uses false for
  // gui/Chrome (Firefox precedent, design §4). Default false for installs.
  lines.push(`  readonly_rootfs: ${p.readonlyRootfs === true ? 'true' : 'false'}`);
  lines.push('  cap_drop: ["NET_RAW", "MKNOD"]');
  lines.push('  # Quoted: unquoted `no` is boolean false in YAML 1.1 parsers.');
  lines.push('  restart: "no"');
  return lines.join('\n') + '\n';
}
async function genInstallDockerfile(p, dir) {
  const head = (lines) => lines.join('\n') + '\n';
  let body = '';
  if (p.dockerTemplate === 'apt-closure') {
    body = head([
      `# Installed from apt: ${p.package} ${p.pkgVersion} (bookworm). Method: apt.`,
      '# UNIFIED INSTALL PROCEDURE (one for every app): apt installs the',
      '# downloaded .debs and resolves their dependencies itself, in',
      '# dependency order. Never bare `dpkg -i` for resolution — it does',
      '# not resolve deps, so ordering breaks (Chrome: systemd pre-depends',
      '# on libssl3 unpacked-but-unconfigured). The closure was downloaded',
      '# on the host by the fetch probe; apt here only installs local files.',
      `# Reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:base-bookworm',
      'COPY debs/ /tmp/debs/',
      'RUN apt-get install -y --no-install-recommends /tmp/debs/*.deb && rm -rf /tmp/debs && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'apt-direct') {
    body = head([
      `# Installed from apt: ${p.package} ${p.pkgVersion} (bookworm). Direct apt — this host`,
      '# has direct internet, no egress proxy.',
      'FROM polymath/runtime:base-bookworm',
      `RUN apt-get update && apt-get install -y --no-install-recommends ${p.package} \\`,
      '    && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'deb') {
    // ONE template for VM and laptop (unified install procedure): apt
    // installs the .deb + its downloaded Depends closure and resolves
    // them in dependency order. No bare `dpkg -i`, no `|| true` + `-f`
    // safety net — that pair hid ordering failures instead of fixing
    // them (Chrome, 2026-12-27). The closure was downloaded on the
    // host by the fetch probe (VM) or resolves from the repos directly
    // (laptop, direct network).
    body = head([
      `# Installed from .deb: ${p.package} ${p.pkgVersion}. Method: deb.`,
      '# UNIFIED INSTALL PROCEDURE (one for every app): apt installs the',
      '# local .debs and resolves dependencies itself, in order.',
      `# Reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:base-bookworm',
      'COPY debs/ /tmp/debs/',
      'RUN apt-get install -y --no-install-recommends /tmp/debs/*.deb && rm -rf /tmp/debs && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'node') {
    body = head([
      `# Installed from GitHub: ${p.repoUrl} (${p.commit})`,
      '# Detection: Node (package.json + lockfile). DO NOT hand-edit —',
      `# reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:node-22',
      'COPY src/ /app/',
      'WORKDIR /app',
      'RUN npm ci --omit=dev',
      'ENV PATH="/app/node_modules/.bin:${PATH}"',
    ]);
  } else if (p.dockerTemplate === 'rust') {
    body = head([
      `# Installed from GitHub: ${p.repoUrl} (${p.commit})`,
      '# Detection: Rust (Cargo.toml + Cargo.lock). DO NOT hand-edit —',
      `# reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:rust-1.82.0',
      'COPY src/ /app/',
      'WORKDIR /app',
      'RUN cargo build --release',
    ]);
  } else if (p.dockerTemplate === 'dockerfile') {
    // The repo's own Dockerfile, copied verbatim with a header comment
    // recording the source commit. (A comment line before a `# syntax=`
    // directive disables it — which is what this sandbox wants anyway:
    // the gateway-frontend container fails here, see dashboard/Dockerfile.)
    const repoDf = await fsp.readFile(path.join(dir, 'Dockerfile'), 'utf8');
    body = `# Installed from GitHub: ${p.repoUrl} (${p.commit})\n# Detection: repo's own Dockerfile, copied verbatim. DO NOT hand-edit —\n# reinstall regenerates this file. See apps/${p.appId}/install.json.\n${repoDf}`;
  } else {
    throw new Error(`no Dockerfile template for method ${p.method}`);
  }
  if (p.kind === 'gui' && p.method !== 'hub') {
    body += head([
      '# GUI app: writable HOME + polymath user (the VM base has no such user;',
      '# the laptop base does — create if missing). No xpra/xvfb in this image.',
      'RUN (id polymath 2>/dev/null || useradd -m -s /bin/bash polymath) && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath',
      `COPY start.sh /usr/local/bin/start-${p.appId}.sh`,
      `RUN chmod 755 /usr/local/bin/start-${p.appId}.sh`,
      'USER polymath',
    ]);
  }
  return body;
}

// ---- verify helpers (design §3/§5.3) ----
async function waitHttp200(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await execFileAsync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--noproxy', '*', '--max-time', '5', `http://127.0.0.1:${port}/`], { timeout: 10000 });
    if (r.ok && /^(2|3)\d\d$/.test(r.stdout.trim())) return true;
    await sleep(2000);
  }
  return false;
}
async function waitNewXpraWindow(beforeWids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const wins = await xpraInfoWindows();
      if (wins.some((w) => !beforeWids.has(String(w.wid)))) return true;
    } catch { /* xpra went away mid-check — keep waiting */ }
    await sleep(5000);
  }
  return false;
}
async function containerUp(name) {
  const c = await listContainers();
  const found = (c.items || []).find((x) => x.name === name);
  return !!found && /^Up\b/.test(found.status || '');
}
async function verifyCli(ctx) {
  const p = ctx.job.params;
  const image = p.image;
  if (p.binary) {
    const r = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'command -v "$1" >/dev/null || exit 1', 'sh', p.binary], { timeout: 180000 });
    if (!r.ok) throw new Error(`The build finished but the program '${p.binary}' is not in the image — the build output is somewhere else. See the full log.`);
    await appendJobLog(ctx.job.id, `verify: ${p.binary} found in ${image}\n`);
  } else if (p.dockerTemplate === 'node') {
    const r = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'test -f /app/package.json'], { timeout: 180000 });
    if (!r.ok) throw new Error('The build finished but /app/package.json is not in the image. See the full log.');
    await appendJobLog(ctx.job.id, 'verify: /app/package.json present in the image\n');
  } else {
    // No known binary (e.g. a repo Dockerfile with a multi-word CMD):
    // run the image's default command briefly — exit 0, or still
    // running at the deadline, counts as a pass.
    const r = await nerdctl(['run', '--rm', '--network', 'host', image], { timeout: 180000 });
    if (!r.ok && r.error && /timed out/i.test(r.error)) { await appendJobLog(ctx.job.id, 'verify: image default command still running after 30 s — counts as a pass\n'); return; }
    if (!r.ok) throw new Error(`The built image exits immediately: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
    await appendJobLog(ctx.job.id, 'verify: image default command exited 0\n');
  }
  if (p.package) {
    const r2 = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'dpkg-query -W "$1" >/dev/null 2>&1', 'sh', p.package], { timeout: 180000 });
    if (!r2.ok) throw new Error(`dpkg says package '${p.package}' is not installed in the image.`);
    await appendJobLog(ctx.job.id, `verify: dpkg shows ${p.package} installed\n`);
  }
}
async function verifyServer(ctx) {
  const p = ctx.job.params;
  const name = `${p.appId}-verify`;
  await nerdctl(['rm', '-f', name], { timeout: 30000 });
  const runArgs = ['run', '-d', '--name', name, '--network', 'host', p.image];
  if (p.runCommand) runArgs.push('sh', '-c', p.runCommand);
  const r = await nerdctl(runArgs, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the verify container in time (10 min). The engine is busy; try again.' : `The container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  try {
    // Fail fast if the container exits right away (e.g. it ran `true`
    // and exited in 1 s) — do not wait out the HTTP timeout first.
    await sleep(3000);
    if (!await containerUp(name)) {
      const log = await nerdctl(['logs', '--tail', '20', name], { timeout: 30000 });
      throw new Error(`The container exited right after starting — see the last log lines: ${(log.stdout || log.stderr || '').trim().split('\n').slice(-5).join(' ') || '(no log output)'}`);
    }
    if (p.port) {
      const ok = await waitHttp200(p.port, 30000);
      if (!ok) throw new Error(`The container is running but nothing answers on port ${p.port} after 30 s.`);
      // The HTTP 200 alone proves nothing: the host may already answer
      // on that port (host nginx on :80 gave a FALSE POSITIVE for
      // docker-nginx-hello-world while its container had already exited,
      // 2026-12-27). The container itself must still be Up.
      if (!await containerUp(name)) throw new Error(`The container exited after starting — the HTTP 200 on port ${p.port} did not come from this app (something else on this host already answers on that port). See the container log.`);
      await appendJobLog(ctx.job.id, `verify: HTTP 200 on port ${p.port} from a running container\n`);
    } else {
      await sleep(15000);
      if (!await containerUp(name)) throw new Error('The container exited after starting — see the container log.');
      await appendJobLog(ctx.job.id, 'verify: container still Up after 15 s\n');
    }
  } finally {
    const rm = await nerdctl(['rm', '-f', name], { timeout: 60000 });
    if (!rm.ok) await appendJobLog(ctx.job.id, `verify: warning — could not remove verify container ${name} (leftover blocks image removal; remove will clean it)\n`);
  }
}
// ---- Xpra window list via a probe container (no nerdctl exec) ----
// `nerdctl exec` into the xpra container is broken on the VM ("OCI
// runtime exec failed"), so xpraInfoWindows() throws and verifyGui used
// to pass GUI installs on container-Up alone — a false positive (vlc,
// 2026-12-27: the container stayed Up headless with no window). This
// probe runs xwininfo from a throwaway container that shares the Xpra
// socket volume — `nerdctl run` works where `nerdctl exec` does not.
// Image: polymath/probe-xwininfo:1 (probe-xwininfo/Dockerfile).
const PROBE_XWININFO_IMAGE = 'polymath/probe-xwininfo:1';
function parseXwininfoTree(text) {
  const wins = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(0x[0-9a-f]+)\s+"([^"]*)"/);
    if (m) wins.push({ wid: m[1], title: m[2] });
  }
  return wins;
}
async function xpraWindowsViaProbe() {
  const r = await nerdctl(['run', '--rm', '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', PROBE_XWININFO_IMAGE, 'xwininfo', '-root', '-tree'], { timeout: 600000 });
  if (!r.ok) {
    const detail = (r.stderr || r.error || '').trim().split('\n').slice(-2).join(' ');
    throw new Error(`xwininfo probe failed: ${detail || 'probe container did not run'} (image ${PROBE_XWININFO_IMAGE} built? see probe-xwininfo/README.md)`);
  }
  return parseXwininfoTree(r.stdout);
}
// Wait for a NEW window (one whose id is not in beforeWids) by running
// ONE detached probe container that polls xwininfo itself — a probe per
// poll would pay the VM's slow container-create cost every 5 s. The
// probe exits 0 the moment a new window appears, 1 on timeout.
async function waitNewXpraWindowViaProbe(beforeWids, timeoutMs) {
  const before = [...beforeWids].join(' ');
  const name = `probe-wait-${Date.now().toString(36)}`;
  const secs = Math.max(5, Math.floor(timeoutMs / 1000));
  const script = 'before="$BEFORE_WIDS"; end=$(( $(date +%s) + TIMEOUT_S )); while [ $(date +%s) -lt $end ]; do for id in $(xwininfo -root -tree 2>/dev/null | grep -oE "0x[0-9a-f]+" | sort -u); do case " $before " in *" $id "*) ;; *) echo "NEW $id"; exit 0;; esac; done; sleep 2; done; exit 1';
  const r = await nerdctl(['run', '-d', '--name', name, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '-e', `BEFORE_WIDS=${before}`, '-e', `TIMEOUT_S=${secs}`, PROBE_XWININFO_IMAGE, 'sh', '-c', script], { timeout: 600000 });
  if (!r.ok) throw new Error(`window-wait probe would not start: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  try {
    const w = await nerdctl(['wait', name], { timeout: timeoutMs + 300000 });
    const code = parseInt(String(w.stdout || '').trim(), 10);
    return w.ok && code === 0;
  } finally {
    await nerdctl(['rm', '-f', name], { timeout: 30000 }).catch(() => {});
  }
}
async function verifyGui(ctx) {
  const p = ctx.job.params;
  const container = `polymath-${p.appId}`;
  await nerdctl(['rm', '-f', container], { timeout: 30000 });
  // Window list, exec first (fast where it works — the laptop), probe
  // second (works on the VM where exec is broken). If NEITHER works the
  // window cannot be proven and the install FAILS — a GUI install must
  // never pass on container-Up alone (vlc false positive, 2026-12-27).
  let before = null, winMethod = null;
  try { before = new Set((await xpraInfoWindows()).map((w) => String(w.wid))); winMethod = 'exec'; }
  catch {
    try { before = new Set((await xpraWindowsViaProbe()).map((w) => String(w.wid))); winMethod = 'probe'; }
    catch (e) { throw new Error(`${p.appId} installed but the Xpra window list is unavailable (${e.message}) — the window cannot be proven, so the install cannot be verified.`); }
  }
  const args = ['run', '-d', '--name', container, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '--memory', `${p.memoryMb || 512}m`];
  if (p.shmMb) args.push('--shm-size', `${p.shmMb}m`);
  args.push(p.image, 'sh', '-c', p.program || p.runCommand);
  const r = await nerdctl(args, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the GUI verify container in time (10 min). The engine is busy; try again.' : `The GUI container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  try {
    const seen = winMethod === 'probe'
      ? await waitNewXpraWindowViaProbe(before, 120000)
      : await waitNewXpraWindow(before, 60000);
    if (!seen) throw new Error(`${p.appId} installed but no window appeared on the Xpra screen in ${winMethod === 'probe' ? 120 : 60} s. The container is stopped — see the full log.`);
    await appendJobLog(ctx.job.id, `verify: window appeared on the Xpra screen (${winMethod})\n`);
  } finally {
    await nerdctl(['stop', container], { timeout: 30000 });
  }
}

// ---- app-install steps (design §2/§5.3) ----
async function installResolve(ctx) {
  const p = ctx.job.params;
  await diskPrecheck('about 600 MB');
  if (p.method !== 'hub') {
    const base = p.method === 'github'
      ? (p.build === 'node' ? 'polymath/runtime:node-22' : p.build === 'rust' ? 'polymath/runtime:rust-1.82.0' : 'polymath/runtime:base-bookworm')
      : 'polymath/runtime:base-bookworm';
    await assertBaseImageBuilt(base);
    await appendJobLog(ctx.job.id, `resolve: ${p.appId} via ${p.method} (${p.kind}) — base ${base} present\n`);
  } else {
    await appendJobLog(ctx.job.id, `resolve: ${p.appId} via hub (${p.kind}) — pull ${p.ref}\n`);
  }
}
async function fetchApt(ctx) {
  const p = ctx.job.params;
  // .deb-to-container (generic runtime install): NO closure download, NO
  // probe, NO per-app Dockerfile. apt installs the package at RUNTIME
  // inside a container from the generic app-runner image, where it
  // resolves dependencies from the Debian repos exactly like normal
  // Linux. The launcher detects the entry point from the installed
  // .desktop file at runtime. This step just records the package.
  const spec = p.pkgVersion ? `${p.package}=${p.pkgVersion}` : p.package;
  ctx.runtimeSpec = spec;
  await appendJobLog(ctx.job.id, `fetch: ${spec} will install at runtime in the generic app-runner container (apt resolves deps from the repos)\n`);
}
async function fetchDeb(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  await fsp.mkdir(path.join(dir, 'debs'), { recursive: true });
  const mainName = path.basename(p.debFile);
  await fsp.copyFile(p.debFile, path.join(dir, 'debs', mainName));
  await fsp.chmod(path.join(dir, 'debs', mainName), 0o644).catch(() => {});
  // .deb-to-container: the .deb is staged here and mounted into the
  // generic app-runner container at runtime-install time. NO probe, NO
  // dependency-closure download, NO per-app Dockerfile — apt installs
  // the .deb inside the container and resolves deps from the repos.
  // The launcher detects the entry point from the installed .desktop
  // file at runtime. The staged copy is now inside the project — drop
  // the staging file.
  await fsp.unlink(p.debFile).catch(() => {});
  ctx.runtimeDeb = path.join(dir, 'debs', mainName);
  ctx.runtimeDebName = mainName;
  // Package name (for the record + the launcher's dpkg lookup).
  try {
    const info = await dpkgDebInfo(ctx.runtimeDeb);
    if (info && info.package) p.package = info.package;
  } catch { /* keep the route's package name */ }
  await appendJobLog(ctx.job.id, `fetch: staged ${mainName} — apt will install it at runtime in the generic app-runner container\n`);
}
async function fetchGithub(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  if (p.build === 'deb') {
    // Release-asset .deb: no clone needed — download the asset and
    // continue exactly as the .deb method.
    const asset = p.releaseAsset;
    if (!asset || !asset.url) throw new Error('no release .deb asset was recorded for this repo — detect again');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
    const stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    const dl = await execFileAsync('curl', ['-L', '--max-time', '300', '--max-filesize', String(DEB_MAX_BYTES), '-o', stagingFile, asset.url], { timeout: 320000, maxBuffer: 4 * 1024 * 1024 });
    if (!dl.ok) throw new Error(`Could not download the release .deb ${asset.name}: ${(dl.stderr || dl.error || '').trim().split('\n').slice(-2).join(' ')}`);
    const info = await dpkgDebInfo(stagingFile);
    if (!info.ok || !info.package) throw new Error(`The release asset ${asset.name} is not a valid .deb file.`);
    if (info.arch !== 'amd64') throw new Error(`This .deb is for ${info.arch}, not amd64.`);
    p.debFile = stagingFile;
    p.package = info.package;
    p.pkgVersion = info.version;
    p.binary = info.package;
    await appendJobLog(ctx.job.id, `fetch: release .deb ${asset.name} (${info.package} ${info.version}) downloaded\n`);
    return fetchDeb(ctx);
  }
  await fsp.mkdir(dir, { recursive: true });
  const dest = p.build === 'dockerfile' ? dir : path.join(dir, 'src');
  const clone = await execFileAsync('git', ['clone', '--depth', '1', '--single-branch', p.repoUrl, dest], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  if (!clone.ok) throw new Error(`Could not clone ${p.repoUrl}: ${(clone.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  const du = await execFileAsync('du', ['-sb', dest], { timeout: 60000 });
  const bytes = Number((du.stdout || '').split(/\s+/)[0]);
  if (bytes > CLONE_MAX_BYTES) throw new Error('The repo is too big to install (> 500 MB).');
  await appendJobLog(ctx.job.id, `fetch: cloned ${p.repoUrl} (${Math.round(bytes / 1024)} KB, depth 1)\n`);
}
async function fetchHub(ctx) {
  const p = ctx.job.params;
  const r = await spawnLogged(ctx.job.id, CTR_BIN, ['--address', CTR_ADDR, '--namespace', NERDCTL_NS, 'images', 'pull', p.ref], { timeoutMs: 900000 });
  if (r.code !== 0) {
    if (r.timedOut) throw new Error(`Could not pull ${p.ref}: pull timed out after 15 minutes.`);
    throw new Error(`Could not pull ${p.ref}: ctr pull failed (see the log above). Private images are not supported yet.`);
  }
  const insp = await nerdctl(['inspect', p.ref], { timeout: 60000 });
  let cfg = null;
  if (insp.ok) {
    try {
      const arr = JSON.parse(insp.stdout);
      const first = Array.isArray(arr) ? arr[0] : arr;
      if (first) {
        if (first.RepoDigests && first.RepoDigests[0]) p.digest = first.RepoDigests[0];
        else if (first.Id) p.digest = first.Id;
        cfg = first.Config || null;
      }
    } catch { /* inspect shape drift — the pull itself is the proof */ }
  }
  const cmd = cfg && Array.isArray(cfg.Cmd) ? cfg.Cmd : [];
  const entry = cfg && Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint : [];
  if (!cmd.length && !entry.length) throw new Error(`Docker Hub has the image, but it has no default command — nothing to run.`);
  if (!p.runCommand && cmd.length) p.runCommand = joinShellCmd(cmd);
  // Entrypoint-only image: genInstallYaml needs the entrypoint or it
  // fails fast (no more silent `true` fallback) — record it here.
  if (!p.entrypoint && entry.length) p.entrypoint = joinShellCmd(entry);
  if (p.kind === 'gui') {
    // The desktop launch passes ONE argv element as the program, so a
    // Hub GUI app needs a single-word default program (design §3d).
    if (cmd.length === 1 && !entry.length) p.program = cmd[0];
    else if (entry.length === 1 && !cmd.length) p.program = entry[0];
    else throw new Error('This image\'s default command has arguments — Hub GUI apps need a single program to launch. Use the GitHub or .deb method for this app instead.');
  }
  await appendJobLog(ctx.job.id, `fetch: pulled ${p.ref}${p.digest ? ' (' + String(p.digest).slice(0, 19) + '…)' : ''}\n`);
}
async function installFetch(ctx) {
  const m = ctx.job.params.method;
  // Reinstall regenerates the folder from scratch (the data volume is
  // a nerdctl volume — untouched by this). Fresh installs have no
  // folder yet (assertAppIdFree checked).
  await fsp.rm(hostPath(appFolder(ctx.job.params.appId)), { recursive: true, force: true });
  if (m === 'apt') return fetchApt(ctx);
  if (m === 'deb') return fetchDeb(ctx);
  if (m === 'github') return fetchGithub(ctx);
  if (m === 'hub') return fetchHub(ctx);
  throw new Error(`unknown install method: ${m}`);
}
async function installGenerate(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'polymath.yaml'), genInstallYaml(p), 'utf8');
  let note = `wrote apps/${p.appId}/polymath.yaml`;
  if (p.method !== 'hub') {
    const dockerfile = await genInstallDockerfile(p, dir);
    await fsp.writeFile(path.join(dir, 'Dockerfile'), dockerfile, 'utf8');
    note += ' + Dockerfile';
  }
  if (p.kind === 'gui' && p.method !== 'hub') {
    // ONE standard desktop session for every GUI app (unified contract):
    // DISPLAY + the X11 socket come from the launcher (desktop-app-run);
    // a D-Bus session bus is part of a normal desktop session, so start
    // one here (dbus is in the standard GUI runtime set) and export its
    // address, then exec the package's own entry point. No per-app flags.
    // If dbus-daemon is absent the app still runs, just without a bus.
    const startSh = `#!/bin/sh\n# Installed GUI app ${p.appId} — standard desktop session (DISPLAY +\n# X11 socket from the launcher; D-Bus session bus started here).\nif command -v dbus-daemon >/dev/null 2>&1; then\n  _addr=$(dbus-daemon --session --fork --print-address 2>/dev/null)\n  if [ -n "$_addr" ]; then DBUS_SESSION_BUS_ADDRESS="$_addr"; export DBUS_SESSION_BUS_ADDRESS; fi\n  unset _addr\nfi\nexec ${p.startCommand || p.runCommand}\n`;
    await fsp.writeFile(path.join(dir, 'start.sh'), startSh, 'utf8');
    await fsp.chmod(path.join(dir, 'start.sh'), 0o755).catch(() => {});
    note += ' + start.sh';
  }
  await appendJobLog(ctx.job.id, note + '\n');
}
async function installBuild(ctx) {
  const p = ctx.job.params;
  const remaining = Math.max(60, Math.floor((ctx.deadline - Date.now()) / 1000));
  const r = await spawnLogged(ctx.job.id, PRUN_BIN, ['build', '--app', '--project', appFolder(p.appId)], { timeoutMs: Math.min(remaining, INSTALL_TIMEOUT_S) * 1000 });
  if (r.code !== 0) {
    if (r.timedOut) throw new Error(`Build timed out after ${INSTALL_TIMEOUT_S / 60} minutes — the image was not finished.`);
    throw new Error('The build failed — see the last log lines above. Nothing was installed.');
  }
  await appendJobLog(ctx.job.id, `build: ${p.image} built\n`);
}
// ---- .deb-to-container runtime install (generic app-runner) ----
// No per-app Dockerfile: apt installs the app at RUNTIME inside a
// container from the generic app-runner image, the launcher detects the
// entry point from the installed .desktop file, and the container is
// committed to a per-app image. The window is verified on the SAME
// container that installed the app (it is already running it).
async function installRuntime(ctx) {
  const p = ctx.job.params;
  const container = `${p.appId}-install`;
  await nerdctl(['rm', '-f', container], { timeout: 30000 }).catch(() => {});
  // Window list FIRST (before the app starts), exec where it works
  // (laptop), probe where exec is broken (VM). If NEITHER works the
  // window cannot be proven and the install FAILS.
  let before = null, winMethod = null;
  try { before = new Set((await xpraInfoWindows()).map((w) => String(w.wid))); winMethod = 'exec'; }
  catch {
    try { before = new Set((await xpraWindowsViaProbe()).map((w) => String(w.wid))); winMethod = 'probe'; }
    catch (e) { throw new Error(`${p.appId} installed but the Xpra window list is unavailable (${e.message}) — the window cannot be proven, so the install cannot be verified.`); }
  }
  // Start the generic container; the launcher installs + runs the app.
  // NO proxy -e flags: apt reaches the repos via the cell's direct /
  // transparent egress (proven APT-OK with no proxy env, 2026-12-27).
  // Passing the dashboard's stale startup credential caused the 407.
  const args = ['run', '-d', '--name', container, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '--memory', `${p.memoryMb || 512}m`];
  if (p.shmMb) args.push('--shm-size', `${p.shmMb}m`);
  if (p.method === 'deb') {
    const staging = path.dirname(ctx.runtimeDeb);
    args.push('-v', `${staging}:/mnt`);
    args.push(APP_RUNNER_IMAGE, 'polymath-app-run', 'install-deb', `/mnt/${ctx.runtimeDebName}`);
  } else {
    args.push(APP_RUNNER_IMAGE, 'polymath-app-run', 'install-apt', ctx.runtimeSpec);
  }
  const r = await nerdctl(args, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the runtime-install container in time (10 min). The engine is busy; try again.' : `The runtime-install container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  ctx.installContainer = container;
  // Wait for the launcher to print ENTRYPOINT= (after apt installs).
  // Poll the container log; if the container exits, report the REAL
  // apt output (never a generic fallback).
  const deadline = Date.now() + 600000;
  let entrypoint = null, logText = '';
  while (Date.now() < deadline) {
    const lr = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    logText = (lr && lr.stdout) || '';
    const m = logText.match(/^ENTRYPOINT=(.+)$/m);
    if (m) { entrypoint = m[1].trim(); break; }
    const running = await nerdctl(['ps', '--format', '{{.Names}}'], { timeout: 30000 }).catch(() => null);
    const names = (running && running.stdout || '').split('\n').map((x) => x.trim());
    if (!names.includes(container)) {
      await appendJobLog(ctx.job.id, logText);
      throw new Error(`Runtime install failed — apt error: ${aptErrorLines(logText)}`);
    }
    await sleep(5000);
  }
  if (!entrypoint) {
    const lr = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    await appendJobLog(ctx.job.id, (lr && lr.stdout) || logText);
    throw new Error(`Runtime install timed out after 10 minutes — the launcher never reported an entry point. Last apt output: ${aptErrorLines((lr && lr.stdout) || logText)}`);
  }
  ctx.entrypoint = entrypoint;
  await appendJobLog(ctx.job.id, `runtime-install: entry point (from .desktop, at runtime) ${entrypoint}\n`);
  // The app is now running in the install container — prove the window.
  const seen = winMethod === 'probe'
    ? await waitNewXpraWindowViaProbe(before, 120000)
    : await waitNewXpraWindow(before, 60000);
  if (!seen) throw new Error(`${p.appId} installed but no window appeared on the Xpra screen in ${winMethod === 'probe' ? 120 : 60} s. The container is stopped — see the full log.`);
  await appendJobLog(ctx.job.id, `runtime-install: window appeared on the Xpra screen (${winMethod})\n`);
  // The window must belong to a RUNNING app: if the install container
  // already exited (e.g. the entry point was a shell variable
  // assignment, so sh exited 0 at once — vlc, 2026-12-27), the window
  // was transient / not the app's, and the install must FAIL.
  const stillRunning = await nerdctl(['ps', '--format', '{{.Names}}'], { timeout: 30000 }).catch(() => null);
  const runningNames = (stillRunning && stillRunning.stdout || '').split('\n').map((x) => x.trim());
  if (!runningNames.includes(container)) {
    const lr2 = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    throw new Error(`${p.appId} installed but the app container exited right after the window appeared (entry point ${entrypoint} did not keep the app running). Container log tail: ${((lr2 && lr2.stdout) || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300)}`);
  }
}

async function installCommit(ctx) {
  const p = ctx.job.params;
  const container = ctx.installContainer || `${p.appId}-install`;
  // Stop BEFORE commit: nerdctl commit pauses a running container, and
  // pause fails in this VM sandbox ("cannot pause the container without
  // a cgroup" — vlc, 2026-12-27). A stopped container commits from its
  // filesystem with no pause needed. The app already proved its window.
  await nerdctl(['stop', container], { timeout: 60000 }).catch(() => {});
  const r = await nerdctl(['commit', container, p.image], { timeout: 600000 });
  if (!r.ok) throw new Error(`Could not commit the installed container to ${p.image}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  await appendJobLog(ctx.job.id, `commit: ${p.image} created from the installed container (launches are instant from here)\n`);
  await nerdctl(['rm', '-f', container], { timeout: 30000 }).catch(() => {});
}

async function installVerify(ctx) {
  const p = ctx.job.params;
  if (p.kind === 'server') return verifyServer(ctx);
  if (p.kind === 'gui') return verifyGui(ctx);
  return verifyCli(ctx);
}
async function installRegister(ctx) {
  const p = ctx.job.params;
  // .deb-to-container runtime install: the entry point was detected at
  // runtime by the launcher (ctx.entrypoint). The container command is
  // the launcher in run mode (standard GUI session + drop to polymath);
  // the record keeps the bare entry point for display.
  if (ctx.entrypoint) {
    p.runCommand = ctx.entrypoint;
    p.program = `polymath-app-run run ${ctx.entrypoint}`;
    const dir = hostPath(appFolder(p.appId));
    await fsp.mkdir(dir, { recursive: true });
    const yamlRun = p.runCommand;
    p.runCommand = p.program;
    await fsp.writeFile(path.join(dir, 'polymath.yaml'), genInstallYaml(p), 'utf8');
    p.runCommand = yamlRun;
    await appendJobLog(ctx.job.id, `wrote apps/${p.appId}/polymath.yaml (run: ${p.program})\n`);
  }
  const rec = {
    id: p.appId, method: p.method, source: p.source, source_detail: p.sourceDetail || null,
    kind: p.kind, image: p.image, version: p.version, digest: p.digest || null,
    installed_at: nowIso(), job_id: ctx.job.id, status: 'installed',
    data_volume: p.dataVolume || null, port: p.port || null, shm_mb: p.shmMb || null,
    run_command: p.runCommand || null,
    ...(p.debSource ? { deb_source: p.debSource } : {}),
  };
  if (p.dataVolume) {
    const vr = await nerdctl(['volume', 'create', p.dataVolume], { timeout: 30000 });
    await appendJobLog(ctx.job.id, vr.ok ? `data volume ${p.dataVolume} ready\n` : `note: volume create said: ${(vr.stderr || '').trim().slice(0, 200)}\n`);
  }
  await saveInstallRecord(rec);
  ctx.installId = rec.id;
  ctx.image = rec.image;
  const reg = await readRegistry();
  if (!(reg.projects || []).some((x) => x.name === p.appId)) {
    reg.projects = [...(reg.projects || []), { name: p.appId, folder: appFolder(p.appId), pilot: null }];
    await writeJsonFile(projectsFile(), reg);
  }
  if (p.kind === 'gui') {
    await addDesktopOverlay({
      id: p.appId, name: p.displayName || p.appId, program: p.program || p.runCommand,
      image: p.image, container: `polymath-${p.appId}`, memory_mb: p.memoryMb || 512,
      ...(p.shmMb ? { shm_mb: p.shmMb } : {}),
      ...(p.dataVolume ? { data_volume: p.dataVolume } : {}),
      icon: p.icon || 'app-generic',
    });
  }
  await appendJobLog(ctx.job.id, `registered ${p.appId} (${p.image}) — appears in My apps${p.kind === 'gui' ? ' + Launcher + Desktop' : ''}\n`);
}
const INSTALL_STEP_FNS = {
  resolve: installResolve,
  fetch: installFetch,
  generate: installGenerate,
  build: installBuild,
  verify: installVerify,
  'runtime-install': installRuntime,
  commit: installCommit,
  register: installRegister,
};

// ---- app-remove steps (design §3.5) ----
async function removeStop(ctx) {
  const p = ctx.job.params;
  for (const name of [`${p.appId}-run`, `polymath-${p.appId}`, `${p.appId}-verify`]) {
    const r = await nerdctl(['stop', name], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `stopped ${name}\n` : `stop ${name}: not running\n`);
  }
}
async function removeContainer(ctx) {
  const p = ctx.job.params;
  for (const name of [`${p.appId}-run`, `polymath-${p.appId}`, `${p.appId}-verify`]) {
    const r = await nerdctl(['rm', '-f', name], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed container ${name}\n` : `remove ${name}: not present\n`);
  }
}
async function removeImage(ctx) {
  const p = ctx.job.params;
  const rec = p.record;
  if (!rec || !rec.image) { await appendJobLog(ctx.job.id, 'no image recorded — nothing to remove\n'); return; }
  if (rec.image.startsWith('polymath/apps/')) {
    const r = await nerdctl(['rmi', rec.image], { timeout: 60000 });
    if (!r.ok) throw new Error(`could not remove image ${rec.image}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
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
async function removeFiles(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  if (await exists(dir)) { await fsp.rm(dir, { recursive: true, force: true }); await appendJobLog(ctx.job.id, `deleted apps/${p.appId}/\n`); }
  else await appendJobLog(ctx.job.id, `apps/${p.appId}/ already gone\n`);
}
async function removeCatalog(ctx) {
  await removeDesktopOverlay(ctx.job.params.appId);
  await appendJobLog(ctx.job.id, 'removed desktop tile (if any)\n');
}
async function removeVolume(ctx) {
  const p = ctx.job.params;
  if (p.keepData) { await appendJobLog(ctx.job.id, `kept data volume ${p.record?.data_volume || '(none)'}\n`); return; }
  if (p.record?.data_volume) {
    const r = await nerdctl(['volume', 'rm', p.record.data_volume], { timeout: 30000 });
    await appendJobLog(ctx.job.id, r.ok ? `removed data volume ${p.record.data_volume}\n` : `note: volume remove said: ${(r.stderr || '').trim().slice(0, 200)}\n`);
  } else await appendJobLog(ctx.job.id, 'no data volume — nothing to remove\n');
}
async function removeRecord(ctx) {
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
const REMOVE_STEP_FNS = {
  stop: removeStop,
  'remove-container': removeContainer,
  'remove-image': removeImage,
  'delete-files': removeFiles,
  'remove-catalog': removeCatalog,
  'remove-volume': removeVolume,
  'remove-record': removeRecord,
};

// ---- failed-install cleanup (design §3.5/D-SS6) ----
async function installCleanupOnFailure(ctx, message) {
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
async function runMultiStepJob(job) {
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
function normalizeHubRef(input) {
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
async function reinstallParams(rec) {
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

async function handle(req, res) {
  const remote = req.socket.remoteAddress || '';
  if (!isAllowedRemote(remote)) {
    await logAction({ kind: 'access.denied', remote, path: req.url });
    return errJson(res, 403, 'forbidden: tailnet or loopback only');
  }
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const method = req.method;

  try {
    // ---- Xpra display proxy (xpra-builtin-design §3/#50) ----
    // /xpra/ lives INSIDE this server — the dashboard forwards HTTP
    // (and the websocket upgrade, below) to the Xpra HTML5 client.
    // /xpra without the slash redirects so relative asset paths
    // resolve under /xpra/ instead of /.
    if (p === '/xpra') {
      res.writeHead(302, { Location: '/xpra/' + (u.search || '') });
      return res.end();
    }
    if (p.startsWith('/xpra/')) return proxyToXpra(req, res);

    // ---- static frontend (generalized, gui-design §4.2) ----
    if (method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);

    // ---- health (curl check target) ----
    if (method === 'GET' && p === '/api/health') return json(res, 200, { ok: true, service: 'polymath-dashboard', at: nowIso(), port: PORT });

    // ---- Xpra display status (xpra-builtin-design §3 link contract) ----
    if (method === 'GET' && p === '/api/display/xpra') return json(res, 200, { ok: true, ...(await xpraStatus()) });

    // ---- status / analysis ----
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
    if (method === 'GET' && p === '/api/desktop/apps') {
      try {
        const apps = await desktopAppState();
        return json(res, 200, { ok: true, apps });
      } catch (e) {
        return errJson(res, 503, 'desktop catalog unreadable', e.message);
      }
    }
    const deskLaunch = p.match(/^\/api\/desktop\/apps\/([^/]+)\/launch$/);
    if (method === 'POST' && deskLaunch) {
      const id = decodeURIComponent(deskLaunch[1]);
      if (!safeAppId(id)) return errJson(res, 400, 'invalid app id');
      try {
        const r = await doDesktopLaunch(id);
        return r.http === 200 ? json(res, 200, r.body) : errJson(res, r.http, r.body.error, r.body.detail);
      } catch (e) {
        return errJson(res, 503, 'desktop catalog unreadable', e.message);
      }
    }
    const deskStop = p.match(/^\/api\/desktop\/apps\/([^/]+)\/stop$/);
    if (method === 'POST' && deskStop) {
      const id = decodeURIComponent(deskStop[1]);
      if (!safeAppId(id)) return errJson(res, 400, 'invalid app id');
      try {
        const apps = await desktopAppState();
        const state = apps.find((a) => a.id === id);
        if (!state) return errJson(res, 404, 'unknown desktop app', id);
        const containers = await listContainers();
        const exists = (containers.items || []).some((c) => c.name === state.container);
        if (!exists) return errJson(res, 404, 'container not running', state.container);
        const job = await enqueueJob('container-stop', `stop desktop app ${id}`, { name: state.container });
        return json(res, 200, { ok: true, job, container: state.container });
      } catch (e) {
        return errJson(res, 503, 'desktop catalog unreadable', e.message);
      }
    }
    // ---- Xpra windows, Tier 2 (V2/V3 proven, see helpers above) ----
    if (method === 'GET' && p === '/api/desktop/windows') {
      try {
        const windows = await xpraInfoWindows();
        return json(res, 200, { ok: true, windows });
      } catch (e) {
        return errJson(res, 503, 'xpra window list unavailable', e.message);
      }
    }
    const winAction = p.match(/^\/api\/desktop\/windows\/(\d+)\/(close|restore|raise)$/);
    if (method === 'POST' && winAction) {
      const wid = winAction[1];
      const action = winAction[2];
      try {
        const windows = await xpraInfoWindows();
        if (!windows.some((w) => w.wid === wid)) {
          return errJson(res, 404, 'unknown window', wid);
        }
        const job = await enqueueJob('container-exec', `xpra control :100 ${XPRA_WINDOW_ACTIONS[action]} ${wid}`,
          { name: 'polymath-xpra', command: ['xpra', 'control', ':100', XPRA_WINDOW_ACTIONS[action], wid], timeout_s: 30 });
        return json(res, 200, { ok: true, job, wid, action });
      } catch (e) {
        return errJson(res, 503, 'xpra window action unavailable', e.message);
      }
    }

    // === DESKTOP SETTINGS (2026-12-27, desktop settings agent) ===
    // Fonts + display/scaling/resolution for the Desktop view.
    // Persistence: state/desktop-settings.json (the test instance's
    // own STATE_DIR, so production state is untouched) — survives a
    // dashboard restart. Nothing here touches desktop.css, app.js,
    // any app image, or the laptop.
    //
    // HONEST LIMITS (verified, see GET /api/desktop/settings notes):
    // - Font family/size style the dashboard SHELL (taskbar, menu,
    //   panels). App WINDOWS render fonts from their own image:
    //   DejaVu in Terminal/Xpra, Liberation in Firefox/Files/Editor/
    //   Calculator/Image Viewer/PDF, nothing in the base image. Only
    //   those families are offered — anything else would fall back
    //   silently. Antialiasing/hinting are NOT offered: X11 apps
    //   render via fontconfig inside their image, and the browser
    //   shell exposes no such toggle — a setting that changes
    //   nothing visible would be fake.
    // - Resolution: the Xvfb screen size is fixed when the Xpra
    //   server starts (--xvfb="-screen 0 WxHx24"). There is no live
    //   resize in `xpra control` (the command list comes from
    //   `xpra control :100 help` at request time — if a resize
    //   command ever appears, the route uses it). So a resolution
    //   change is saved and either (a) applied by RESTARTING
    //   polymath-xpra with the new -screen size (explicit tap only
    //   — it closes every open app window, the X server dies), or
    //   (b) left pending for the next xpra start. Never faked live.
    // - DPI (--dpi, man: apps read it at startup, 10–500) is also
    //   start-time only: saved, applied by the same restart.
    // - Scaling % is a BROWSER-ONLY zoom of the whole screen
    //   (CSS transform on the iframe layer). The Xpra session is
    //   unchanged; the setting says so.
    // - Taskbar is FIXED at the bottom for both themes (design D2,
    //   Shuvo's call 2026-12-27, Q5). There is NO taskbar-position
    //   option — top/left are not offered.
    // - The terminal auto-launches when the Desktop view opens (Q3,
    //   Shuvo's call 2026-12-27): setting autoLaunchTerminal,
    //   default ON, wired in settings.js (PM.loadDesktopView wrap).
    // - Wallpaper is the dashboard-owned .desktop-area background:
    //   visible only while no apps run (the iframe hides then,
    //   desktop.js renderArea). It never themes inside the iframe.
    const DESKTOP_SETTINGS_FILE = () => path.join(STATE_DIR, 'desktop-settings.json');
    const DESKTOP_SETTINGS_DEFAULTS = {
      fontFamily: 'system', fontSize: 16, theme: 'linux', wallpaper: 'theme',
      resolution: '1600x1000', scaling: 100, dpi: 96, autoLaunchTerminal: true,
    };
    // Font stacks actually present in the app images (verified from
    // the .deb manifests on disk, 2026-12-27): fonts-dejavu-core in
    // Terminal + Xpra; fonts-liberation in Firefox/Files/Editor/
    // Calculator/Image Viewer/PDF (PDF also has URW Base35). The
    // base image has NO fonts at all. No Noto/Inter/Ubuntu anywhere.
    const DESKTOP_FONT_FAMILIES = {
      system: { label: 'System', stack: 'system-ui, "Segoe UI", Roboto, sans-serif', source: 'Browser default — the dashboard shell font (same as the themes ship).' },
      'dejavu-sans': { label: 'DejaVu Sans', stack: '"DejaVu Sans", system-ui, sans-serif', source: 'fonts-dejavu-core — in the Terminal and Xpra images.' },
      'liberation-sans': { label: 'Liberation Sans', stack: '"Liberation Sans", system-ui, sans-serif', source: 'fonts-liberation — in the Firefox, Files, Text Editor, Calculator, Image Viewer and PDF images.' },
      'dejavu-mono': { label: 'DejaVu Sans Mono', stack: '"DejaVu Sans Mono", ui-monospace, monospace', source: 'fonts-dejavu-core — Terminal + Xpra images. Monospace, best for the terminal look.' },
      'liberation-mono': { label: 'Liberation Mono', stack: '"Liberation Mono", ui-monospace, monospace', source: 'fonts-liberation — Firefox/Files/Editor/Calculator/Image Viewer/PDF images.' },
    };
    const DESKTOP_FONT_SIZES = [12, 14, 16, 18, 20];
    const DESKTOP_RESOLUTIONS = ['1280x800', '1600x1000', '1920x1080'];
    const DESKTOP_SCALINGS = [75, 100, 125, 150, 200];
    const DESKTOP_DPIS = [96, 120, 144, 192];
    const DESKTOP_WALLPAPERS = {
      theme: { label: 'Theme default', css: '' },
      midnight: { label: 'Midnight', css: 'radial-gradient(1100px 700px at 78% 18%, rgba(30, 64, 175, 0.5), transparent 60%), radial-gradient(900px 700px at 12% 88%, rgba(88, 28, 135, 0.4), transparent 60%), radial-gradient(ellipse at center, #0f172a 0%, #0b1120 70%)' },
      sunset: { label: 'Sunset', css: 'radial-gradient(1100px 700px at 78% 18%, rgba(234, 88, 12, 0.45), transparent 60%), radial-gradient(900px 700px at 12% 88%, rgba(190, 24, 93, 0.35), transparent 60%), linear-gradient(160deg, #431407, #1c0a00 70%)' },
    };
    const DESKTOP_TASKBAR_NOTE = 'Taskbar is fixed at the bottom for both themes (design D2, Shuvo’s call 2026-12-27, Q5).';
    function sanitizeDesktopSettings(input) {
      const s = { ...DESKTOP_SETTINGS_DEFAULTS, ...(input && typeof input === 'object' ? input : {}) };
      if (!DESKTOP_FONT_FAMILIES[s.fontFamily]) s.fontFamily = DESKTOP_SETTINGS_DEFAULTS.fontFamily;
      const size = Number(s.fontSize);
      s.fontSize = DESKTOP_FONT_SIZES.includes(size) ? size : DESKTOP_SETTINGS_DEFAULTS.fontSize;
      if (s.theme !== 'win11') s.theme = 'linux';
      if (!DESKTOP_WALLPAPERS[s.wallpaper]) s.wallpaper = 'theme';
      if (!DESKTOP_RESOLUTIONS.includes(s.resolution)) s.resolution = DESKTOP_SETTINGS_DEFAULTS.resolution;
      const sc = Number(s.scaling);
      s.scaling = DESKTOP_SCALINGS.includes(sc) ? sc : DESKTOP_SETTINGS_DEFAULTS.scaling;
      const dpi = Number(s.dpi);
      s.dpi = DESKTOP_DPIS.includes(dpi) ? dpi : DESKTOP_SETTINGS_DEFAULTS.dpi;
      // Terminal auto-launch (Q3): default ON; only an explicit
      // false turns it off. Unknown/truthy values mean ON.
      s.autoLaunchTerminal = s.autoLaunchTerminal !== false;
      delete s.taskbarPosition; // Q5: fixed bottom — never stored.
      return s;
    }
    async function loadDesktopSettings() {
      return sanitizeDesktopSettings(await readJsonFile(DESKTOP_SETTINGS_FILE(), {}));
    }
    async function saveDesktopSettings(next) {
      const s = sanitizeDesktopSettings(next);
      await writeJsonFile(DESKTOP_SETTINGS_FILE(), { ...s, updated_at: nowIso() });
      return s;
    }
    function desktopSettingsOptions() {
      return {
        fonts: Object.entries(DESKTOP_FONT_FAMILIES).map(([id, f]) => ({ id, ...f })),
        fontSizes: DESKTOP_FONT_SIZES,
        resolutions: DESKTOP_RESOLUTIONS,
        scalings: DESKTOP_SCALINGS,
        dpis: DESKTOP_DPIS,
        wallpapers: Object.entries(DESKTOP_WALLPAPERS).map(([id, w]) => ({ id, label: w.label, css: w.css })),
      };
    }
    // Best-effort live Xpra screen size from `xpra info :100`.
    // Returns "WxH" or null (never invented: no match = unknown).
    async function xpraLiveSize() {
      try {
        const r = await nerdctl(['exec', 'polymath-xpra', 'xpra', 'info', ':100'], { timeout: 20000 });
        if (!r.ok) return null;
        for (const line of String(r.stdout || '').split('\n')) {
          if (!/display|screen|desktop|resolution|size/i.test(line)) continue;
          const m = line.match(/(\d{3,4})x(\d{3,4})/);
          if (m) return `${m[1]}x${m[2]}`;
        }
        return null;
      } catch { return null; }
    }
    // Live `xpra control` command list (xpra 7: from `help`).
    async function xpraControlHelp() {
      const r = await nerdctl(['exec', 'polymath-xpra', 'xpra', 'control', ':100', 'help'], { timeout: 20000 });
      return r.ok ? (r.stdout || '') : '';
    }
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Restart polymath-xpra with a new screen size + DPI. The start
    // command is start-xpra.sh verbatim (read, not modified) with the
    // -screen size and --dpi swapped in. Image is checked BEFORE the
    // old container is stopped, so a missing image never kills a
    // running session. WARNING: the X server dies, so every open app
    // window closes with it — callers must confirm first.
    async function restartXpra(resolution, dpi) {
      const [w, h] = String(resolution).split('x').map(Number);
      if (!w || !h) throw new Error(`bad resolution ${resolution}`);
      const images = await listImages();
      const have = (images.items || []).some((i) => `${i.repository}:${i.tag}` === 'polymath/runtime:xpra-1');
      if (!have) throw new Error('xpra image polymath/runtime:xpra-1 is not built on this host — cannot restart the screen');
      const stop = await nerdctl(['stop', 'polymath-xpra'], { timeout: 30000 });
      if (!stop.ok && !/no such container/i.test(stop.stderr || '')) {
        throw new Error(`could not stop polymath-xpra: ${(stop.stderr || stop.error || '').trim().slice(0, 300)}`);
      }
      await nerdctl(['rm', '-f', 'polymath-xpra'], { timeout: 30000 }).catch(() => {});
      const cmd = `export HOME=/home/polymath; mkdir -p "$HOME/.xpra-runtime"; chmod 700 "$HOME/.xpra-runtime"; export XDG_RUNTIME_DIR="$HOME/.xpra-runtime"; exec xpra start :100 --daemon=no --bind-tcp=127.0.0.1:10000 --html=on --xvfb="Xvfb -screen 0 ${w}x${h}x24 -ac" --dpi=${dpi} --encoding=h264 --opengl=no --pulseaudio=no --notifications=no --mdns=no`;
      const baseArgs = ['run', '-d', '--name', 'polymath-xpra', '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '--memory', '512m', 'polymath/runtime:xpra-1', 'bash', '-c', cmd];
      let run = await nerdctl(baseArgs, { timeout: 60000 });
      if (!run.ok && /keyring/i.test(run.stderr || '')) {
        // VM quirk (verified 2026-12-27): this VM's /run/containerd
        // socket is owned by the system containerd, whose shim finds
        // /usr/bin/runc — and keyctl(2) is EPERM in this sandbox, so
        // a plain run dies on the session keyring. The repo's
        // crun-nokeyring wrapper is the proven fix (same one the
        // live-pitch stack uses). Retry ONLY on that exact failure:
        // on the laptop the plain run works and stays the path.
        const wrapper = path.join(PROJECT_HOME, 'resources', 'runtime', 'bin', 'crun-nokeyring');
        // The failed plain run can leave a created-but-never-started
        // container holding the name — remove it before retrying.
        await nerdctl(['rm', '-f', 'polymath-xpra'], { timeout: 30000 }).catch(() => {});
        run = await nerdctl(['run', '-d', '--name', 'polymath-xpra', '--network', 'host', '--runtime', wrapper, '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '--memory', '512m', 'polymath/runtime:xpra-1', 'bash', '-c', cmd], { timeout: 60000 });
      }
      if (!run.ok) throw new Error(`could not start polymath-xpra at ${resolution}: ${(run.stderr || run.error || '').trim().slice(0, 300)}`);
      for (let i = 0; i < 15; i++) {
        await sleep(2000);
        if ((await xpraStatus()).status === 'up') return true;
      }
      throw new Error('polymath-xpra restarted but /api/display/xpra still reports down after 30 s');
    }
    if (method === 'GET' && p === '/api/desktop/settings') {
      try {
        const settings = await loadDesktopSettings();
        const xpra = await xpraStatus();
        const liveSize = xpra.status === 'up' ? await xpraLiveSize() : null;
        return json(res, 200, {
          ok: true, settings, options: desktopSettingsOptions(),
          xpra: { status: xpra.status, configured_size: xpra.size || null, live_size: liveSize },
          notes: [
            'Font family + size style the dashboard shell only (taskbar, Start menu, panels). App windows use the font from their own image: DejaVu in Terminal, Liberation in Firefox/Files/Text Editor/Calculator/Image Viewer/PDF.',
            'Antialiasing/hinting are not offered: X11 apps render via fontconfig inside their image and the browser shell exposes no such toggle.',
            'Resolution and DPI are Xpra start-time settings (Xvfb -screen size, --dpi). No live resize exists in xpra control — changing them restarts polymath-xpra, which closes every open app window.',
            'Scaling % is a browser-only zoom of the screen (CSS transform). The Xpra session is unchanged.',
            DESKTOP_TASKBAR_NOTE,
            'Terminal auto-launches when the Desktop view opens (Q3, default ON — switch it off in Settings).',
            'Wallpaper shows only while no apps run (the /xpra/ iframe hides then); it never themes inside app windows.',
          ],
        });
      } catch (e) {
        return errJson(res, 503, 'desktop settings unreadable', e.message);
      }
    }
    if (method === 'POST' && p === '/api/desktop/settings') {
      try {
        const parsed = await readJsonBodySafe(req);
        if (!parsed.ok) return errJson(res, 400, 'invalid JSON body', parsed.error);
        const cur = await loadDesktopSettings();
        const saved = await saveDesktopSettings({ ...cur, ...(parsed.body || {}) });
        return json(res, 200, { ok: true, settings: saved, options: desktopSettingsOptions() });
      } catch (e) {
        return errJson(res, 503, 'desktop settings not saved', e.message);
      }
    }
    const resMatch = p.match(/^\/api\/desktop\/display\/resolution$/);
    if (method === 'POST' && resMatch) {
      try {
        const parsed = await readJsonBodySafe(req);
        if (!parsed.ok) return errJson(res, 400, 'invalid JSON body', parsed.error);
        const body = parsed.body || {};
        if (!DESKTOP_RESOLUTIONS.includes(body.resolution)) {
          return errJson(res, 400, 'unknown resolution', `${body.resolution} — offered: ${DESKTOP_RESOLUTIONS.join(', ')}`);
        }
        const cur = await loadDesktopSettings();
        const saved = await saveDesktopSettings({ ...cur, resolution: body.resolution });
        const xpra = await xpraStatus();
        if (xpra.status !== 'up') {
          return json(res, 200, { ok: true, settings: saved, applied: 'pending', reason: 'Xpra is down — saved; applies when polymath-xpra next starts with this size.' });
        }
        if (body.apply === 'restart') {
          await restartXpra(body.resolution, saved.dpi);
          const liveSize = await xpraLiveSize();
          return json(res, 200, { ok: true, settings: saved, applied: 'restarted', live_size: liveSize, note: 'polymath-xpra restarted — every open app window closed with the old X server.' });
        }
        // Live attempt: only if `xpra control help` lists a resize
        // command. xpra 7 does not — so this normally falls through
        // to pending, with the exact reason, never a fake live claim.
        const help = await xpraControlHelp();
        const liveCmd = (help.split('\n').map((l) => l.trim()).find((l) => /^(resize|desktop-size|randr|set.*resolution)/i.test(l)) || '').split(/\s+/)[0] || null;
        if (liveCmd) {
          const r = await nerdctl(['exec', 'polymath-xpra', 'xpra', 'control', ':100', liveCmd, body.resolution], { timeout: 30000 });
          if (r.ok) {
            const liveSize = await xpraLiveSize();
            if (liveSize === body.resolution) {
              return json(res, 200, { ok: true, settings: saved, applied: 'live', live_size: liveSize, via: `xpra control :100 ${liveCmd}` });
            }
          }
          return json(res, 200, { ok: true, settings: saved, applied: 'pending', reason: `live command ${liveCmd} ran but the session still reports ${await xpraLiveSize() || 'unknown'} — saved; restart applies it.`, detail: (r.stderr || r.error || '').trim().slice(0, 300) });
        }
        return json(res, 200, { ok: true, settings: saved, applied: 'pending', reason: 'No live resize command in `xpra control :100 help` (xpra 7): the Xvfb screen size is fixed at server start. Saved — tap "Restart screen" to apply now, or it applies on the next xpra start.' });
      } catch (e) {
        return errJson(res, 503, 'resolution change failed', e.message);
      }
    }
    const scaleMatch = p.match(/^\/api\/desktop\/display\/scaling$/);
    if (method === 'POST' && scaleMatch) {
      try {
        const parsed = await readJsonBodySafe(req);
        if (!parsed.ok) return errJson(res, 400, 'invalid JSON body', parsed.error);
        const body = parsed.body || {};
        const cur = await loadDesktopSettings();
        const next = { ...cur };
        if (body.scaling !== undefined) {
          if (!DESKTOP_SCALINGS.includes(Number(body.scaling))) return errJson(res, 400, 'unknown scaling', `${body.scaling} — offered: ${DESKTOP_SCALINGS.join(', ')}`);
          next.scaling = Number(body.scaling);
        }
        if (body.dpi !== undefined) {
          if (!DESKTOP_DPIS.includes(Number(body.dpi))) return errJson(res, 400, 'unknown dpi', `${body.dpi} — offered: ${DESKTOP_DPIS.join(', ')}`);
          next.dpi = Number(body.dpi);
        }
        const saved = await saveDesktopSettings(next);
        if (body.dpi !== undefined && body.apply === 'restart') {
          const xpra = await xpraStatus();
          if (xpra.status !== 'up') {
            return json(res, 200, { ok: true, settings: saved, applied: 'pending', reason: 'Xpra is down — DPI saved; applies when polymath-xpra next starts.' });
          }
          await restartXpra(saved.resolution, saved.dpi);
          return json(res, 200, { ok: true, settings: saved, applied: 'restarted', note: 'polymath-xpra restarted with the new DPI — every open app window closed with the old X server.' });
        }
        return json(res, 200, {
          ok: true, settings: saved,
          applied: 'browser',
          note: 'Scaling % is a browser-only zoom (CSS transform on the screen layer) — the Xpra session is unchanged. DPI is start-time only (--dpi, man: apps read it at startup): saved, applies on the next xpra restart.',
        });
      } catch (e) {
        return errJson(res, 503, 'scaling change failed', e.message);
      }
    }

    // ---- app launcher (gui-design §2.6) — UN-GATED for desktop apps.
    // The 409 gate is removed ONLY for the catalog apps (same catalog,
    // same launch path as /api/desktop/apps/<id>/launch); non-catalog
    // ids keep the existing gate until their own phase lands.
    // The link contract (xpra-builtin-design §3): each GUI app carries
    // "display": "xpra" and "xpra_url": "/xpra/".
    if (method === 'GET' && p === '/api/launcher/apps') {
      try {
        const apps = await desktopAppState();
        return json(res, 200, {
          ok: true,
          apps: apps.map((a) => ({ ...a, display: 'xpra', xpra_url: '/xpra/' })),
        });
      } catch (e) {
        return errJson(res, 503, 'desktop catalog unreadable', e.message);
      }
    }
    const launchRun = p.match(/^\/api\/launcher\/([^/]+)\/run$/);
    if (method === 'POST' && launchRun) {
      const id = decodeURIComponent(launchRun[1]);
      if (!safeAppId(id)) return errJson(res, 400, 'invalid app id');
      try {
        const catalog = await loadDesktopCatalog();
        if (!catalog.apps.some((a) => a.id === id)) {
          return errJson(res, 409, 'desktop-app support not built yet', LAUNCHER_DETAIL);
        }
        const r = await doDesktopLaunch(id);
        return r.http === 200 ? json(res, 200, r.body) : errJson(res, r.http, r.body.error, r.body.detail);
      } catch (e) {
        return errJson(res, 503, 'desktop catalog unreadable', e.message);
      }
    }
    const launchSeen = p.match(/^\/api\/launcher\/([^/]+)\/seen$/);
    if (method === 'POST' && launchSeen) return errJson(res, 409, 'desktop-app support not built yet', LAUNCHER_DETAIL);

    // === ANALYTICS routes (polish) — dispatch, implementation above ===
    if (p.startsWith('/api/analytics')) {
      const r = await analyticsRoute(req, res, method, p, u);
      if (r !== null) return r;
    }

    // ---- self-service app install (design §5.1) ----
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

    return errJson(res, 404, 'not found');
  } catch (e) {
    console.error('handler error', p, e);
    return errJson(res, 500, 'internal error', e.message);
  }
}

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
// from /proc (analyticsProcTree): utime+stime deltas → CPU %,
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
const ANALYTICS_FILE = path.join(STATE_DIR, 'analytics.json');
const ANALYTICS_INTERVAL_MS = 30000;
const ANALYTICS_MAX_SAMPLES = 2880; // 30 s x 2880 = 24 h of history
const ANALYTICS_STATS_TIMEOUT_MS = 8000;
const ANALYTICS_STATS_NA_REASON = 'nerdctl stats returns no row or only zeros on this host (VM has zero cgroup controllers) — no real per-container CPU/RAM counters here; the laptop reports real values';
// Per-container sample, compact positional array:
// [cpu_pct, mem_used_b, mem_limit_b, net_rx_b, net_tx_b, blk_r_b, blk_w_b, pids, uptime_s, restarts, image_b]
// Any slot may be null (metric not exposed). Engine sample:
// [containers_total, containers_running, images_total, disk_used_pct, mem_avail_b]
let analyticsStore = { v: 1, started_at: nowIso(), samples: [] };
let analyticsSampling = false;
let analyticsSamplerStarted = false;

function analyticsStatsUsable(row) {
  // A stats row counts as real only if some counter is non-zero.
  if (!row) return false;
  return (parsePercent(row.cpu) || 0) > 0 || (row.mem && parseSizeToBytes(row.mem.split('/')[0]) > 0) || Number(row.pids || 0) > 0;
}
function analyticsParseIO(s) {
  // "1.2kB / 3.4kB" → [rx, tx] in bytes, or [null, null].
  if (typeof s !== 'string' || !s.includes('/')) return [null, null];
  const [a, b] = s.split('/');
  return [parseSizeToBytes(a), parseSizeToBytes(b)];
}
function analyticsNormalizeImage(ref) {
  // "docker.io/library/nginx:latest" → "nginx:latest";
  // "docker.io/polymath/runtime:node-22" → "polymath/runtime:node-22".
  return String(ref || '').replace(/^docker\.io\/library\//, '').replace(/^docker\.io\//, '');
}
// --- /proc fallback (see HONESTY RULE above) ---
// Linux x86_64 USER_HZ is 100 ticks/s; page size 4096 B.
const PROC_CLK_TCK = 100;
const PROC_PAGE_BYTES = 4096;
const PROC_NCPU = os.cpus().length || 1;
const analyticsProcPrev = new Map(); // name -> { ticks, t } (for CPU deltas)
const analyticsProcSource = new Map(); // name -> 'nerdctl' | 'proc' | null
// nerdctl stats probe backoff: on a host where stats never yields a
// usable row (this VM), one call per running container per round costs
// ~8 s per container (timeout kill) and stretches the 30 s round to
// ~80 s. After 2 consecutive rounds with zero usable rows, skip the
// nerdctl call for the next 9 rounds (~4.5 min) and rely on /proc;
// then probe again. On the laptop stats works, so this never triggers.
let analyticsStatsBadRounds = 0;
let analyticsStatsSkipUntil = 0;
async function analyticsProcTree(pid) {
  // Sum kernel counters over a container's whole process tree:
  // { ticks, rssBytes, readBytes, writeBytes, pids } or null when the
  // init PID is gone/unreadable. /proc/<pid>/stat fields are read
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
    try { stat = await fsp.readFile(`/proc/${p}/stat`, 'utf8'); } catch { continue; }
    const close = stat.lastIndexOf(')');
    if (close === -1) continue;
    const f = stat.slice(close + 2).split(' ');
    const ut = Number(f[11] || 0), st = Number(f[12] || 0), rssPages = Number(f[21] || 0);
    if (!Number.isFinite(ut) || !Number.isFinite(st) || !Number.isFinite(rssPages)) continue;
    ticks += ut + st;
    rss += rssPages * PROC_PAGE_BYTES;
    count++;
    try {
      const io = await fsp.readFile(`/proc/${p}/io`, 'utf8');
      const mR = io.match(/^read_bytes:\s*(\d+)/m);
      const mW = io.match(/^write_bytes:\s*(\d+)/m);
      if (mR) readBytes += Number(mR[1]);
      if (mW) writeBytes += Number(mW[1]);
    } catch { /* /proc/<pid>/io unreadable — counters stay partial */ }
    try {
      const kids = await fsp.readFile(`/proc/${p}/task/${p}/children`, 'utf8');
      for (const k of kids.trim().split(/\s+/)) {
        const n = Number(k);
        if (n > 0) queue.push(n);
      }
    } catch { /* no children file — leaf process */ }
  }
  if (!count) return null;
  return { ticks, rssBytes: rss, readBytes, writeBytes, pids: count };
}
async function analyticsLoad() {
  try {
    const raw = await fsp.readFile(ANALYTICS_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data && data.v === 1 && Array.isArray(data.samples)) {
      analyticsStore = { v: 1, started_at: data.started_at || nowIso(), samples: data.samples.slice(-ANALYTICS_MAX_SAMPLES) };
    }
  } catch { /* no store yet, or corrupt — start empty, never crash boot */ }
}
async function analyticsSave() {
  try {
    await fsp.mkdir(STATE_DIR, { recursive: true });
    await fsp.writeFile(ANALYTICS_FILE, JSON.stringify(analyticsStore), 'utf8');
  } catch (e) { console.error('analytics save failed', e.message); }
}
async function analyticsSample() {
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
    const skipNerdctlStats = Date.now() < analyticsStatsSkipUntil;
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
function startAnalyticsSampler() {
  if (analyticsSamplerStarted) return;
  analyticsSamplerStarted = true;
  analyticsLoad().then(() => {
    setTimeout(() => { analyticsSample(); }, 2000); // first sample shortly after boot
    setInterval(() => { analyticsSample(); }, ANALYTICS_INTERVAL_MS);
  });
}
function analyticsLatestRow(name, sample) {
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
async function analyticsRoute(req, res, method, p, url) {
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
startAnalyticsSampler();
// === END ANALYTICS (polish) ===

const server = http.createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); try { errJson(res, 500, 'internal error', e.message); } catch { /* socket gone */ } }); });
// Xpra websocket upgrade: the HTML5 client connects back to the same
// /xpra/ path it loaded from (window.location.pathname). Same
// tailnet/loopback gate as handle(); anything else is not a websocket
// here and the socket is dropped.
server.on('upgrade', (req, socket, head) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
  if (u.pathname !== '/xpra' && !u.pathname.startsWith('/xpra/')) { socket.destroy(); return; }
  if (!isAllowedRemote(req.socket.remoteAddress || '')) { socket.destroy(); return; }
  proxyXpraUpgrade(req, socket, head);
});

await ensureState();
server.listen(PORT, HOST, () => {
  console.log(`polymath-dashboard listening on ${HOST}:${PORT} (home=${PROJECT_HOME})`);
});
