// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
// Env-derived constants shared by every module. Reads process.env once.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const __dirname = path.dirname(fileURLToPath(import.meta.url)); // dashboard/lib/
export const PROJECT_HOME = process.env.POLYMATH_HOME || path.resolve(__dirname, '..', '..');
export const DASHBOARD_DIR = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(DASHBOARD_DIR, 'public');
export const STATE_DIR = process.env.DASHBOARD_STATE_DIR || path.join(DASHBOARD_DIR, 'state');
export const JOBS_DIR = path.join(STATE_DIR, 'jobs');
export const PORT = Number(process.env.PORT || 8888);
export const HOST = process.env.HOST || '0.0.0.0';
export const NERDCTL_BIN = process.env.NERDCTL_BIN || path.join(PROJECT_HOME, 'resources', 'runtime', 'bin', 'nerdctl');
export const NERDCTL_TOML = process.env.NERDCTL_TOML || path.join(PROJECT_HOME, 'engine', 'adapters', 'sandbox-vm', 'nerdctl.toml');
export const NERDCTL_NS = process.env.NERDCTL_NS || 'moby';
export const PRUN_BIN = process.env.PRUN_BIN || path.join(os.homedir(), 'bin', 'prun');
// Adapter: the sandbox-vm nerdctl.toml marks this host; anything else is
// the plain-linux (laptop) adapter. The VM adapter always runs host
// networking (decision #31); the laptop adapter maps the declared policy.
export const ADAPTER = process.env.POLYMATH_ADAPTER || (NERDCTL_TOML.includes('sandbox-vm') ? 'sandbox-vm' : 'plain-linux');
// The only scalar keys the GUI may field-edit (gui-design §2.3 = prun
// config.rs SETTABLE_KEYS, verbatim). Restart is deliberately absent
// (BLOCKED-1: not implemented in prun); display/gpu/cpuset/volumes/tmpfs
// are deliberately absent (BLOCKED-2: Phase 2 only).
export const SETTABLE_KEYS = new Set(['sandbox.memory_mb', 'sandbox.cpu', 'sandbox.pids', 'sandbox.disk_mb', 'sandbox.network', 'sandbox.readonly_rootfs', 'sandbox.cap_drop', 'runtime.language', 'runtime.version', 'runtime.image', 'run.command', 'build.command', 'install.command', 'project']);
// Launcher gate (gui-design §2.6, BLOCKED-2/3): Phase 2 (prun
// display/gpu) and Phase 3 (desktop-app fixture) have not landed.
export const LAUNCHER_DETAIL = 'Phase 2 (prun display/gpu) and Phase 3 (desktop-app fixture) have not landed';
export const WORKSPACE_PROJECTS = process.env.PROJECTS_DIR || path.resolve(PROJECT_HOME, '..'); // ~/workspace/projects
export const VERSIONS_YAML = path.join(PROJECT_HOME, 'images', 'versions.yaml');
// PATH_PREFIX_MAP="hostPrefix=containerPrefix" — in container mode the
// project folders live at a different mount point than on the host
// (e.g. /home/hatch/workspace/projects=/workspace/projects). The API
// keeps showing the canonical host path; only filesystem access is
// translated. Unset = identity (host/dev mode).
export const PATH_PREFIX_MAP = process.env.PATH_PREFIX_MAP || '';
export function hostPath(p) {
  if (!PATH_PREFIX_MAP) return p;
  const eq = PATH_PREFIX_MAP.indexOf('=');
  if (eq === -1) return p;
  const from = PATH_PREFIX_MAP.slice(0, eq);
  const to = PATH_PREFIX_MAP.slice(eq + 1);
  if (from && to && p.startsWith(from)) return to + p.slice(from.length);
  return p;
}
export const ENGINE_LOG = path.join(PROJECT_HOME, 'state', 'containerd', 'containerd.log');
export const CONTAINERD_PID = path.join(PROJECT_HOME, 'state', 'containerd', 'containerd.pid');
// Host label for /api/status: explicit env wins, else the OS hostname
// (the old hardcoded 'vm' was wrong on every host, including this VM).
export const HOST_LABEL = process.env.POLYMATH_HOST || os.hostname();
// Disk target for diskStats(): the dashboard's own filesystem. Inside the
// container /home/hatch does not exist, so df on it fails; '/' always
// exists on both host and container. Override per host if needed.
export const DISK_PATH = process.env.DASHBOARD_DISK_PATH || '/';
// Xpra display proxy (docs/xpra-builtin-design.md §3, decision #50):
// the dashboard reverse-proxies the Xpra HTML5 client so a phone on
// the tailnet opens the screen inside the dashboard — never port 10000
// directly. Xpra binds 127.0.0.1:10000 only; the dashboard container
// runs host networking, so 127.0.0.1 here IS the host's Xpra. No
// separate proxy service, no second port: /xpra/ lives in this server.
export const XPRA_HOST = process.env.XPRA_HOST || '127.0.0.1';
export const XPRA_PORT = Number(process.env.XPRA_PORT || 10000);
export const XPRA_DISPLAY = process.env.XPRA_DISPLAY || ':100';
export const XPRA_SIZE = process.env.XPRA_SIZE || '1600x1000';
// Xpra IPC mode (MIT-SHM fix, 2026-12-27): how the polymath-xpra
// container shares IPC with GUI app containers. 'shared' (default)
// starts xpra with --ipc=shareable so apps share the X server's SHM
// segment; 'private' uses --ipc=private. Read by the dashboard when
// (re)starting polymath-xpra (routes-desktop restartXpra) and reported
// by /api/display/xpra so the xpra-recreate step can confirm it.
// Anything else falls back to 'shared' — never fail boot on a typo.
export const XPRA_IPC_MODE = ['shared', 'private'].includes(process.env.XPRA_IPC_MODE)
  ? process.env.XPRA_IPC_MODE
  : 'shared';
