// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { JOBS_DIR, PUBLIC_DIR, STATE_DIR, WORKSPACE_PROJECTS } from './config.mjs';


// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
export const nowIso = () => new Date().toISOString();
export const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};
export const errJson = (res, code, message, detail) => json(res, code, { ok: false, error: message, ...(detail ? { detail } : {}) });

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
export const errStructured = (res, http, o) => json(res, http, {
  ok: false,
  error: o.error || 'Something went wrong',
  reason: o.reason || '',
  retryable: o.retryable !== undefined ? !!o.retryable : true,
  action: o.action || { type: 'none' },
  ...(o.detail ? { detail: String(o.detail).slice(0, 300) } : {}),
  ...(o.container ? { container: o.container } : {}),
});
export function classifyNerdctl(text) {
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
export function classifyJobFailure(job, logText) {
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
// === END ERROR HANDLING (polish) ===
export const readJsonBody = (req, limit = 262144) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch (e) { reject(new Error('invalid JSON: ' + e.message)); }
  });
  req.on('error', reject);
});
export const readTextBody = (req, limit = 262144) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
export const safeName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.\-/]*$/.test(s);
export const safeContainerName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s);
export const safeImageRef = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/.test(s) && !s.includes('..');

export async function ensureState() {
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
export async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }
export async function readJsonFile(p, fallback) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return fallback; }
}
export async function writeJsonFile(p, obj) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, JSON.stringify(obj, null, 2), 'utf8');
}
export async function logAction(action) {
  const line = JSON.stringify({ at: nowIso(), who: 'owner', ...action }) + '\n';
  await fsp.appendFile(path.join(STATE_DIR, 'actions.jsonl'), line, 'utf8').catch(() => {});
}

// ---------------------------------------------------------------------------
// Access control — tailnet-only + loopback. No login page, no accounts:
// the tailnet is the boundary (node-dashboard skill). Loopback is local
// only (operator curl checks + in-container health checks). Everything
// else gets a 403 and nothing else.
// ---------------------------------------------------------------------------
export function ipToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) { const v = Number(p); if (!/^\d+$/.test(p) || v < 0 || v > 255) return null; n = (n * 256) + v; }
  return n >>> 0;
}
export function isAllowedRemote(remote) {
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
// HTTP routing
// ---------------------------------------------------------------------------
export const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json' };
export async function serveStatic(req, res, urlPath) {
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
export function sseHeaders(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
}
export const sseData = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
// --- nerdctl stats parsing: "12.34%", "1.234MiB / 512MiB".
export function parsePercent(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)%$/);
  return m ? Number(m[1]) : null;
}
export function parseSizeToBytes(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)\s*([KMGT]?i?B)?$/i);
  if (!m) return null;
  const mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
  return Math.round(Number(m[1]) * (mult[(m[2] || 'B').toUpperCase()] ?? 1));
}
// nerdctl stats table: CONTAINER ID, NAME, CPU %, MEM USAGE / LIMIT,
// MEM %, NET I/O, BLOCK I/O, PIDS — columns separated by 2+ spaces
// (values use single spaces only, e.g. "1.2MiB / 512MiB").
export function parseStatsTable(text) {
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
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
