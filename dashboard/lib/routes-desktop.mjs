// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import http from 'node:http';
import path from 'node:path';
import { LAUNCHER_DETAIL, PROJECT_HOME, STATE_DIR, XPRA_IPC_MODE } from './config.mjs';
import { XPRA_WINDOW_ACTIONS, desktopAppState, doDesktopLaunch, loadDesktopCatalog, safeAppId, xpraInfoWindows } from './desktop.mjs';
import { analyticsRoute } from './analytics.mjs';
import { enqueueJob } from './jobs.mjs';
import { errJson, json, nowIso, readJsonFile, writeJsonFile } from './util.mjs';
import { listContainers, listImages } from './system.mjs';
import { nerdctl } from './nerdctl.mjs';
import { readJsonBodySafe } from './projects.mjs';
import { xpraStatus } from './xpra.mjs';

export async function routeDesktop(req, res, method, p, u) {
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
    // XPRA_IPC_MODE (config, default 'shared'): 'shared' starts xpra
    // with --ipc=shareable (MIT-SHM fix — GUI apps share the X
    // server's SHM segment); 'private' uses --ipc=private. Both the
    // plain run and the crun-nokeyring retry carry the same flag.
    const ipcArgs = XPRA_IPC_MODE === 'shared' ? ['--ipc', 'shareable'] : ['--ipc', 'private'];
    const baseArgs = ['run', '-d', '--name', 'polymath-xpra', '--network', 'host', ...ipcArgs, '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '--memory', '512m', 'polymath/runtime:xpra-1', 'bash', '-c', cmd];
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
      run = await nerdctl(['run', '-d', '--name', 'polymath-xpra', '--network', 'host', '--runtime', wrapper, ...ipcArgs, '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '--memory', '512m', 'polymath/runtime:xpra-1', 'bash', '-c', cmd], { timeout: 60000 });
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
}
