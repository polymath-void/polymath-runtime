// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DASHBOARD_DIR, STATE_DIR } from './config.mjs';
import { enqueueJob } from './jobs.mjs';
import { listContainers, listImages } from './system.mjs';
import { nerdctl } from './nerdctl.mjs';
import { readJsonFile } from './util.mjs';
import { xpraStatus } from './xpra.mjs';


// ---- desktop app catalog (desktop-environment-design §3/§4.2) ----
// The ONE catalog source: dashboard/desktop-catalog.json (shipped in
// the image by the Dockerfile COPY). The server reads it; the client
// never invents an app. A missing/unreadable catalog fails the route
// with the real error — never a faked empty list.
export const DESKTOP_CATALOG_FILE = path.join(DASHBOARD_DIR, 'desktop-catalog.json');
export let desktopCatalogCache = null;
export function invalidateDesktopCatalogCache() { desktopCatalogCache = null; }
export async function loadDesktopCatalog() {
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
export function safeAppId(s) { return typeof s === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(s); }
// Catalog joined with live state: container running? image built?
// An app whose image is not built is reported, never faked launchable.
export async function desktopAppState() {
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
export const XPRA_WINDOW_ACTIONS = { close: 'close', restore: 'map', raise: 'focus' };
export const XPRA_CLASS_TO_APP = {
  'firefox-esr': 'firefox', xterm: 'terminal', thunar: 'files',
  mousepad: 'editor', 'gnome-calculator': 'calculator',
  ristretto: 'image-viewer', evince: 'pdf',
};
export function parseXpraInfo(text) {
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
export async function xpraInfoWindows() {
  const r = await nerdctl(['exec', 'polymath-xpra', 'xpra', 'info', ':100'], { timeout: 20000 });
  if (!r.ok) {
    throw new Error(r.stderr.trim().split('\n').filter(Boolean).pop() || r.error || 'xpra info failed');
  }
  return parseXpraInfo(r.stdout);
}
export async function doDesktopLaunch(id) {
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
