// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CTR_ADDR, CTR_BIN, execFileAsync, nerdctl, nerdctlEnv } from './nerdctl.mjs';
import { DASHBOARD_DIR, NERDCTL_BIN, NERDCTL_NS, PROJECT_HOME, STATE_DIR, hostPath } from './config.mjs';
import { invalidateDesktopCatalogCache } from './desktop.mjs';
import { diskStats } from './system.mjs';
import { exists, readJsonFile, writeJsonFile } from './util.mjs';
import { findProject } from './projects.mjs';
import { loadJobs, spawnLogged } from './jobs.mjs';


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
export const APPS_DIR = path.join(PROJECT_HOME, 'apps');
export const INSTALL_STAGING_DIR = path.join(STATE_DIR, 'install-staging');
export const INSTALLS_FILE = path.join(STATE_DIR, 'installs.json');
export const INSTALL_CATALOG_FILE = path.join(DASHBOARD_DIR, 'install-catalog.json');
export const APT_KNOWN_FILE = path.join(DASHBOARD_DIR, 'apt-known.json');
export const DESKTOP_APPS_FILE = path.join(STATE_DIR, 'desktop-apps.json');
export const INSTALL_TIMEOUT_S = 1800; // design §7: build timeout 30 min
export const REMOVE_TIMEOUT_S = 600;
export const DEB_MAX_BYTES = 500 * 1024 * 1024;
export const CLONE_MAX_BYTES = 500 * 1024 * 1024;
export const DISK_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
export const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];
export const INSTALL_STEPS = ['resolve', 'fetch', 'generate', 'build', 'verify', 'register'];
export const HUB_INSTALL_STEPS = ['resolve', 'fetch', 'generate', 'verify', 'register']; // Hub: no build, the pulled image IS the app
// .deb-to-container (generic runtime install, Shuvo's correction 2026-12-27
// ~06:23): NO per-app Dockerfile for .deb/apt apps. One generic
// app-runner image; apt installs the app at RUNTIME inside a container
// from it, the launcher detects the entry point, and the container is
// committed to a per-app image (nerdctl commit). No buildkit, no per-app
// build step. GitHub repos KEEP the Dockerfile build (the repo HAS one).
export const APP_RUNNER_IMAGE = 'polymath/runtime:app-runner-1';
export const RUNTIME_INSTALL_STEPS = ['resolve', 'fetch', 'runtime-install', 'commit', 'register'];
export const REMOVE_STEPS = ['stop', 'remove-container', 'remove-image', 'delete-files', 'remove-catalog', 'remove-volume', 'remove-record'];
export const KIND_VALUES = new Set(['gui', 'cli', 'server']);
export const DEBIAN_PKG_RE = /^[a-z0-9][a-z0-9.+_-]*$/;
export const BINARY_RE = /^[A-Za-z0-9][A-Za-z0-9._+\/-]*$/;
export const GITHUB_URL_RE = /^(?:https:\/\/)?github\.com\/([A-Za-z0-9_][A-Za-z0-9_.-]*)\/([A-Za-z0-9_][A-Za-z0-9_.-]*?)(?:\.git)?\/?$/;

export class InstallError extends Error {
  constructor(status, message, detail) { super(message); this.status = status; if (detail) this.detail = detail; }
}
export function hasEgressProxy() { return !!(process.env.http_proxy || process.env.HTTP_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY); }
export function slugify(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64); }
// Host path of an app folder (what prun jobs take — F1 rule). Server-side
// file access goes through hostPath() of the same path.
export function appFolder(appId) { return path.join(PROJECT_HOME, 'apps', appId); }
export function dataVolumeName(appId) { return `apps-${appId}-data`; }

// ---- install records (design §4.4) ----
export async function loadInstalls() {
  const data = await readJsonFile(INSTALLS_FILE, { installs: [] });
  if (!data || !Array.isArray(data.installs)) return { installs: [] };
  return data;
}
export async function saveInstalls(data) { await writeJsonFile(INSTALLS_FILE, data); }
export async function getInstall(id) { const d = await loadInstalls(); return (d.installs || []).find((x) => x.id === id) || null; }
export async function saveInstallRecord(rec) {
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
export async function loadDesktopOverlay() {
  const data = await readJsonFile(DESKTOP_APPS_FILE, { apps: [] });
  return Array.isArray(data && data.apps) ? data.apps : [];
}
export async function saveDesktopOverlay(apps) {
  await writeJsonFile(DESKTOP_APPS_FILE, { apps });
  invalidateDesktopCatalogCache();
}
export async function addDesktopOverlay(entry) {
  const apps = await loadDesktopOverlay();
  const i = apps.findIndex((a) => a.id === entry.id);
  if (i >= 0) apps[i] = entry; else apps.push(entry);
  await saveDesktopOverlay(apps);
}
export async function removeDesktopOverlay(id) {
  const apps = await loadDesktopOverlay();
  const next = apps.filter((a) => a.id !== id);
  if (next.length !== apps.length) await saveDesktopOverlay(next);
}
// ---- catalog + known-kind tables (design §3b/§5.5) ----
export const APT_KNOWN_BUILTIN = {
  vlc: { kind: 'gui' }, gimp: { kind: 'gui' }, 'firefox-esr': { kind: 'gui' },
  htop: { kind: 'cli' }, nginx: { kind: 'server', port: 80, run_command: "nginx -g 'daemon off;'" },
  neofetch: { kind: 'cli' }, jq: { kind: 'cli' },
};
export async function loadAptKnown() {
  const data = await readJsonFile(APT_KNOWN_FILE, null);
  if (data && data.known && typeof data.known === 'object') return { ...APT_KNOWN_BUILTIN, ...data.known };
  return { ...APT_KNOWN_BUILTIN };
}
export async function loadInstallCatalog() {
  const data = await readJsonFile(INSTALL_CATALOG_FILE, null);
  if (!data || !Array.isArray(data.apps)) throw new Error('install-catalog.json has no apps array');
  return data.apps;
}
export async function installJobRunning(appId) {
  const jobs = await loadJobs();
  return jobs.find((j) => (j.type === 'app-install' || j.type === 'app-remove') && j.params && j.params.appId === appId && (j.status === 'queued' || j.status === 'running')) || null;
}
export async function assertAppIdFree(appId) {
  const rec = await getInstall(appId);
  if (rec && rec.status === 'installed') throw new InstallError(409, `'${appId}' is already installed (version ${rec.version}, from ${rec.method}). Reinstall it, or remove it first.`);
  if (await exists(hostPath(appFolder(appId)))) throw new InstallError(409, `'${appId}' already exists as a project folder — remove it first or pick another name.`);
  const found = await findProject(appId);
  if (found) throw new InstallError(409, `'${appId}' is already registered as a project — remove it first or pick another name.`);
  const running = await installJobRunning(appId);
  if (running) throw new InstallError(409, `an install for '${appId}' is already ${running.status} (job ${running.id})`);
}
export async function diskPrecheck(needLabel) {
  const disk = await diskStats();
  const free = disk.avail_bytes;
  if (typeof free !== 'number') throw new Error('could not read free disk space — refusing to install blind');
  if (free < DISK_MIN_FREE_BYTES) throw new Error(`Not enough disk — ${(Math.round(free / 1e8) / 10)} GB free, this install needs about ${needLabel}. Free space or prune first.`);
}
export async function assertBaseImageBuilt(image) {
  const r = await nerdctl(['images', '-q', image], { timeout: 60000 });
  if (!r.ok || !r.stdout.trim()) throw new Error(`base image ${image} is not built yet — build it from Maintenance first`);
}

// ---- apt probe container (design §3b) ----
// The host is Ubuntu — its apt-cache would answer for noble, not
// bookworm. Resolution runs in a throwaway container from the
// bookworm base (the design's "container-exec-style one-shot job"
// option), with the proxy env passed through so apt can fetch.
export function probeArgv(script, args, mounts) {
  const a = ['run', '--rm', '--network', 'host', '--user', 'root'];
  // The probe runs apt-get update + apt-cache, which need root to write
  // /var/lib/apt/lists. The base-bookworm image defaults to USER polymath
  // (uid 1000) — without --user root the probe fails "Could not open lock
  // file /var/lib/apt/lists/lock - Permission denied" (laptop, 2026-12-27).
  // The VM's base-bookworm runs as root already (older build), so this
  // changes nothing there. The probe is a throwaway container; app
  // containers still run as polymath.
  // Laptop rootless containerd: nerdctl defaults the cgroup parent to
  // "moby" (/sys/fs/cgroup/moby), which rootless containerd cannot create
  // — probe containers fail "create /sys/fs/cgroup/moby: Permission
  // denied". Inject the app.slice parent from CGROUP_PARENT (set by
  // start-dashboard-laptop.sh), same as nerdctl() in nerdctl.mjs.
  // CGROUP_PARENT is unset on the VM, so behaviour there is unchanged.
  const parent = process.env.CGROUP_PARENT;
  if (parent) a.push('--cgroup-parent', parent);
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
export const PROXY_CHECK_LINE = 'echo "proxy-check: http_proxy=$(case "$http_proxy" in *@*) echo creds;; *) echo no-creds;; esac) HTTP_PROXY=$(case "$HTTP_PROXY" in *@*) echo creds;; *) echo no-creds;; esac)"';
// Pull the real apt error lines out of probe output for an honest error
// message: the `E:` / `Failed to fetch` / 407 lines, not a generic
// fallback. Falls back to the last non-empty lines.
export function aptErrorLines(output) {
  const lines = String(output || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => /^(E:|W: .*Failed|Failed to fetch|Err:)/.test(l) || /407/.test(l));
  const use = (err.length ? err : lines.slice(-3)).slice(0, 4);
  return use.length ? use.join(' ') : 'apt failed (no output captured — see the job log)';
}
export async function probeCapture(script, args, { timeoutMs = 600000, mounts = null } = {}) {
  return execFileAsync(NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...probeArgv(script, args, mounts)], { timeout: timeoutMs, env: nerdctlEnv });
}
export async function probeStream(jobId, script, args, { timeoutMs = 600000, mounts = null } = {}) {
  // Same env as probeCapture: without NERDCTL_TOML the nerdctl call
  // goes to the system containerd and the fetch fails with
  // "failed to resolve image: pull access denied ... insufficient_scope"
  // (2026-12-27 — the test server starts without NERDCTL_TOML in env).
  return spawnLogged(jobId, NERDCTL_BIN, ['--namespace', NERDCTL_NS, ...probeArgv(script, args, mounts)], { timeoutMs, env: nerdctlEnv });
}
export function parsePolicyCandidate(text) {
  const m = String(text || '').match(/^\s*Candidate:\s*(\S+)\s*$/m);
  return m ? m[1] : null;
}
export async function aptPolicy(pkg) {
  const r = await probeCapture('apt-get update -qq || exit 7\napt-cache policy "$1"', [pkg], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt probe timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : `apt probe failed: ${(r.stderr || r.error || '').trim().split('\n').slice(-3).join(' ')}`);
  return { candidate: parsePolicyCandidate(r.stdout), raw: r.stdout };
}
export async function aptMadison(pkg) {
  const r = await probeCapture('apt-get update -qq || exit 7\napt-cache madison "$1"', [pkg], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt probe timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : 'apt probe failed');
  return r.stdout.split('\n').map((l) => { const m = l.match(/^\s*\S+\s*\|\s*(\S+)\s*\|/); return m ? m[1] : null; }).filter(Boolean);
}
export async function aptSearch(q) {
  const script = 'apt-get update -qq || exit 7\napt-cache search --names-only "$1" | head -10 > /tmp/s.txt\nwhile IFS= read -r line; do\n  n=${line%% *}\n  d=${line#* - }\n  v=$(apt-cache policy "$n" | sed -n \'s/^  Candidate: //p\' | head -1)\n  printf \'%s\\t%s\\t%s\\n\' "$n" "$v" "$d"\ndone < /tmp/s.txt';
  const r = await probeCapture(script, [q], { timeoutMs: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'apt search timed out — the engine did not start the probe container in time (10 min). The engine is busy; try again.' : `apt search failed: ${(r.stderr || r.error || '').trim().split('\n').slice(-3).join(' ')}`);
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const [name, version, ...rest] = line.split('\t');
    return { name, version: version && version !== '(none)' ? version : null, description: rest.join('\t') || '' };
  }).filter((m) => m.name);
}
export async function dpkgDebInfo(file) {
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
export async function debDesktopExec(debPath) {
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
export const DETECTIONS = new Map();
// Join a command argv array into ONE shell string for `sh -c`.
// Elements with spaces or shell metacharacters must be quoted, or the
// shell splits them: ["nginx","-g","daemon off;"] joined with plain
// spaces runs as `nginx -g daemon off;` and nginx dies with
// `invalid option: "off"` (docker-nginx-hello-world, 2026-12-27).
export function joinShellCmd(arr) {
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
export async function baseImageDefaultCommand(ref) {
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
