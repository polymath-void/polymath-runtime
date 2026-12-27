// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fs from 'node:fs';
import path from 'node:path';
import { NERDCTL_BIN, NERDCTL_NS, NERDCTL_TOML, PROJECT_HOME } from './config.mjs';
import { execFile } from 'node:child_process';


// ---------------------------------------------------------------------------
// Engine access — bundled nerdctl only (decision #21). No dockerd, no
// Docker Hub at run time. NERDCTL_TOML is required: without it nerdctl
// looks for CNI plugins in /opt/cni/bin and fails (verified 2026-12-24).
// ---------------------------------------------------------------------------
export const nerdctlEnv = { ...process.env, NERDCTL_TOML };
export function nerdctl(args, { timeout = 15000 } = {}) {
  // Nested `run` from inside the dashboard container: rootless containerd
  // cannot create /sys/fs/cgroup/moby (the nerdctl default parent) —
  // "Permission denied" (install verify step, 2026-12-27). Mirror the
  // laptop nerdctl.sh wrapper: inject --cgroup-parent from CGROUP_PARENT
  // when the caller did not already pass one. CGROUP_PARENT is set by
  // start-dashboard-laptop.sh (the app.slice path, under the user's
  // delegated cgroup, which rootless containerd CAN create). On the VM
  // CGROUP_PARENT is unset, so behaviour there is unchanged.
  let finalArgs = args;
  const parent = process.env.CGROUP_PARENT;
  if (parent && args.includes('run') && !args.some((a) => a === '--cgroup-parent' || a.startsWith('--cgroup-parent='))) {
    const idx = args.indexOf('run');
    finalArgs = [...args.slice(0, idx + 1), '--cgroup-parent', parent, ...args.slice(idx + 1)];
  }
  return new Promise((resolve) => {
    execFile(NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...finalArgs], { env: nerdctlEnv, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : null, timedOut: !!err && !!err.killed });
    });
  });
}
// nerdctl --format '{{json .}}' prints one JSON object per line; older
// output may be a JSON array. Accept both; never trust a table parse.
export function parseJsonLines(text) {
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
export async function nerdctlJson(args) {
  const r = await nerdctl([...args, '--format', '{{json .}}']);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || r.error || 'nerdctl failed', items: [] };
  return { ok: true, items: parseJsonLines(r.stdout) };
}
// containerd socket for `ctr` (which takes --address; nerdctl instead
// reads it from NERDCTL_TOML). Without --address, ctr dials the DEFAULT
// socket — on this VM that is the SYSTEM containerd (PodPitch's), not
// ours: pulls land in the wrong store and overlayfs extract fails in
// the sandbox (2026-12-27). Read the address from nerdctl.toml so VM
// and laptop stay correct.
export function containerdAddress() {
  try {
    const m = fs.readFileSync(NERDCTL_TOML, 'utf8').match(/^\s*address\s*=\s*"([^"]+)"/m);
    if (m) return m[1];
  } catch { /* fall through to the default socket */ }
  return '/run/containerd/containerd.sock';
}
export const CTR_ADDR = containerdAddress();
export const CTR_BIN = path.join(PROJECT_HOME, 'resources', 'runtime', 'bin', 'ctr');
export function execFileAsync(bin, argv, { timeout = 60000, maxBuffer = 16 * 1024 * 1024, env } = {}) {
  return new Promise((resolve) => {
    execFile(bin, argv, { timeout, maxBuffer, killSignal: 'SIGKILL', env: env || process.env }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : null, timedOut: !!err && !!err.killed });
    });
  });
}
