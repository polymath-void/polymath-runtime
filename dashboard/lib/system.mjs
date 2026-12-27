// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CONTAINERD_PID, DISK_PATH, PROJECT_HOME, PRUN_BIN, VERSIONS_YAML } from './config.mjs';
import { nerdctl, nerdctlJson } from './nerdctl.mjs';
import { parseYaml } from './yaml.mjs';
import { spawn, execFile } from 'node:child_process';

// Restart the engine from the GUI: start-engine.sh is idempotent
// (no-op when containerd is already up), then wait for nerdctl to
// answer. Returns { ok, engine } or { ok:false, reason, detail }.
export async function engineRestart() {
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

// ---------------------------------------------------------------------------
// Live state — engine, images, containers, volumes, disk, RAM.
// ---------------------------------------------------------------------------
export async function engineStatus() {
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
export async function diskStats() {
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
export async function memStats() {
  try {
    const txt = await fsp.readFile('/proc/meminfo', 'utf8');
    const get = (k) => { const m = txt.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Number(m[1]) * 1024 : null; };
    return { total_bytes: get('MemTotal'), available_bytes: get('MemAvailable'), free_bytes: get('MemFree') };
  } catch (e) { return { error: e.message }; }
}
export async function dashboardMem() {
  try {
    const txt = await fsp.readFile('/proc/self/status', 'utf8');
    const m = txt.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) * 1024 : null;
  } catch { return null; }
}
export async function listImages() {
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
export async function listContainers() {
  const r = await nerdctlJson(['ps', '-a']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((c) => ({ id: c.ID, name: (c.Names || c.Name || '').trim() || String(c.ID || '').slice(0, 12), image: c.Image, command: c.Command, status: c.Status, ports: c.Ports, created: c.CreatedAt || c.Created })) };
}
export async function listVolumes() {
  const r = await nerdctlJson(['volume', 'ls']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((v) => ({ name: v.Name, driver: v.Driver, mountpoint: v.Mountpoint, size: v.Size || null })) };
}
export async function listNetworks() {
  const r = await nerdctlJson(['network', 'ls']);
  if (!r.ok) return { ok: false, error: r.error, items: [] };
  return { ok: true, items: r.items.map((n) => ({ id: n.ID, name: n.Name, driver: n.Driver, scope: n.Scope })) };
}
export async function readVersions() {
  try {
    const text = await fsp.readFile(VERSIONS_YAML, 'utf8');
    const parsed = parseYaml(text);
    return { ok: true, raw: text, data: parsed };
  } catch (e) { return { ok: false, error: e.message, raw: '', data: {} }; }
}

// ---------------------------------------------------------------------------
// gui-design §2 helpers — prun, project yaml, config fields, env, stats.
// ---------------------------------------------------------------------------
export async function prunAvailable() {
  try { await fsp.access(PRUN_BIN, fs.constants.X_OK); return true; } catch { return false; }
}
// O-L2 (approved 2026-12-27): GET /api/prun reports prun availability +
// version for the Launcher prun tile ({available, version, path}).
export async function prunVersion() {
  return new Promise((resolve) => {
    execFile(PRUN_BIN, ['--version'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const m = String(stdout).match(/(\d+\.\d+\.\d+)/);
      resolve(m ? m[1] : (String(stdout).trim() || null));
    });
  });
}
