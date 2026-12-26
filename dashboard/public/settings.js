// settings.js — Desktop Settings panel (desktop settings agent,
// 2026-12-27). Font + display/scaling/resolution + theme/wallpaper/
// taskbar for the Desktop view. Talks only to the new routes:
//   GET/POST /api/desktop/settings
//   POST /api/desktop/display/resolution
//   POST /api/desktop/display/scaling
// Applies through window.PM only. The theme choice reuses the
// desktop's own storage key (polymath-desktop-theme) and data-theme
// attribute — the same switch desktop.js already owns; this panel
// just reaches it. Font family is an inline --d-font on
// #desktop-root (beats the theme block, no desktop.css edit).
// Font size is the <html> font-size while the Desktop view is open
// (desktop.css sizes are rem-based, so this is the only way to scale
// them without touching desktop.css) — restored on leaving the view.
// Scaling % is a browser-only CSS zoom of the screen layer; the
// Xpra session is unchanged and the panel says so.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const esc = PM.esc;
  const api = PM.api;

  const THEME_KEY = 'polymath-desktop-theme';
  let cache = null; // last GET /api/desktop/settings
  let panelOpen = false;
  let rootFontApplied = false;

  function root() { return $('#desktop-root'); }
  function panel() { return $('#desktop-settings'); }

  async function load() {
    cache = await api('/api/desktop/settings');
    return cache;
  }
  async function save(patch) {
    const d = await api('/api/desktop/settings', { method: 'POST', body: JSON.stringify({ ...(cache ? cache.settings : {}), ...patch }) });
    cache = { ...cache, settings: d.settings, options: d.options || (cache && cache.options) };
    applyAll();
    return d;
  }

  // ---- apply (shell only — never touches the Xpra iframe's DOM) ----
  function applyFont() {
    const r = root();
    if (!r || !cache) return;
    const f = (cache.options.fonts || []).find((x) => x.id === cache.settings.fontFamily);
    if (f) r.style.setProperty('--d-font', f.stack);
  }
  function applyRootFontSize() {
    if (!cache) return;
    if (PM.currentMode() === 'desktop') {
      document.documentElement.style.fontSize = cache.settings.fontSize + 'px';
      rootFontApplied = true;
    }
  }
  function restoreRootFontSize() {
    if (rootFontApplied) {
      document.documentElement.style.fontSize = '';
      rootFontApplied = false;
    }
  }
  function applyTheme() {
    const r = root();
    if (!r || !cache) return;
    const t = cache.settings.theme === 'win11' ? 'win11' : 'linux';
    try { localStorage.setItem(THEME_KEY, t); } catch { /* private mode */ }
    r.setAttribute('data-theme', t);
    document.querySelectorAll('#view-desktop [data-theme-btn]').forEach((b) =>
      b.classList.toggle('active', b.dataset.themeBtn === t));
    const startBtn = $('#desktop-start');
    if (startBtn && PM.desktopIcons) {
      startBtn.querySelector('.desktop-start-icon').innerHTML = PM.desktopIcons.start(t);
    }
  }
  function applyWallpaper() {
    const r = root();
    if (!r || !cache) return;
    const w = (cache.options.wallpapers || []).find((x) => x.id === cache.settings.wallpaper);
    if (w && w.css) r.style.setProperty('--d-bg-image', w.css);
    else r.style.removeProperty('--d-bg-image');
  }
  // Scaling % = browser-only zoom of the screen layer: shrink the
  // iframe box, scale it back up. 100% = no transform at all.
  function applyScaling() {
    const frame = document.querySelector('#desktop-area iframe');
    if (!frame || !cache) return;
    const s = Number(cache.settings.scaling || 100) / 100;
    if (s === 1) {
      frame.style.width = ''; frame.style.height = '';
      frame.style.transform = ''; frame.style.transformOrigin = '';
      return;
    }
    frame.style.width = (100 / s) + '%';
    frame.style.height = (100 / s) + '%';
    frame.style.transform = 'scale(' + s + ')';
    frame.style.transformOrigin = 'top left';
  }
  function applyAll() {
    applyFont(); applyTheme(); applyWallpaper(); applyScaling();
    applyRootFontSize();
  }

  // ---- panel ----
  function opt(id, value, label, selected) {
    return '<option value="' + esc(id) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
  }
  function renderPanel() {
    const p = panel();
    if (!p || !cache) return;
    const s = cache.settings;
    const o = cache.options;
    const xpra = cache.xpra || {};
    p.innerHTML =
      '<h3>Desktop settings</h3>' +
      '<p class="desktop-settings-note">Saved in dashboard state — they survive a dashboard restart. ' +
      'Font + theme + wallpaper + taskbar style this dashboard shell. App windows use the font from their own app image.</p>' +
      '<h4>Font</h4>' +
      '<div class="desktop-settings-row"><label for="ds-font">Font family</label>' +
      '<select id="ds-font">' + o.fonts.map((f) => opt(f.id, f.id, f.label + (f.id === s.fontFamily ? '' : ''), f.id === s.fontFamily)).join('') + '</select></div>' +
      '<p class="desktop-settings-note" id="ds-font-source"></p>' +
      '<div class="desktop-settings-row"><label for="ds-fontsize">Font size</label>' +
      '<select id="ds-fontsize">' + o.fontSizes.map((n) => opt(String(n), String(n), n + ' px', n === s.fontSize)).join('') + '</select></div>' +
      '<p class="desktop-settings-note">Shell text only (taskbar, menu, panels). Antialiasing/hinting are not offered — X11 apps render via fontconfig inside their image and the browser exposes no such toggle.</p>' +
      '<h4>Display</h4>' +
      '<div class="desktop-settings-row"><label for="ds-res">Resolution</label>' +
      '<select id="ds-res">' + o.resolutions.map((r) => opt(r, r, r, r === s.resolution)).join('') + '</select>' +
      '<button type="button" id="ds-res-apply">Apply</button>' +
      '<button type="button" class="danger" id="ds-res-restart" title="Restarts polymath-xpra — closes every open app window">Restart screen to apply</button></div>' +
      '<p class="desktop-settings-note">Xpra screen now: ' + esc(xpra.status === 'up' ? (xpra.live_size || xpra.configured_size || 'unknown') : 'down') +
      ' · wanted: ' + esc(s.resolution) + '. The Xvfb screen size is fixed at server start — no live resize exists in xpra control, so applying restarts the screen and closes open app windows.</p>' +
      '<div class="desktop-settings-row"><label for="ds-scale">Screen zoom</label>' +
      '<select id="ds-scale">' + o.scalings.map((n) => opt(String(n), String(n), n + '%', n === s.scaling)).join('') + '</select>' +
      '<button type="button" id="ds-scale-apply">Apply</button></div>' +
      '<p class="desktop-settings-note">Browser-only zoom of the whole screen (this browser, this view). The Xpra session is unchanged.</p>' +
      '<div class="desktop-settings-row"><label for="ds-dpi">DPI (HiDPI)</label>' +
      '<select id="ds-dpi">' + o.dpis.map((n) => opt(String(n), String(n), String(n), n === s.dpi)).join('') + '</select>' +
      '<button type="button" class="danger" id="ds-dpi-restart" title="Restarts polymath-xpra — closes every open app window">Restart screen to apply</button></div>' +
      '<p class="desktop-settings-note">DPI is an Xpra start-time setting (--dpi; apps read it at startup). Saved now, applied by a screen restart.</p>' +
      '<h4>Theme, wallpaper, terminal</h4>' +
      '<div class="desktop-settings-row"><label>Theme</label>' +
      '<button type="button" data-ds-theme="linux"' + (s.theme === 'linux' ? ' class="active"' : '') + '>Linux</button>' +
      '<button type="button" data-ds-theme="win11"' + (s.theme === 'win11' ? ' class="active"' : '') + '>Windows 11</button></div>' +
      '<p class="desktop-settings-note">Linux is the default (Q1). Taskbar stays at the bottom in both themes (Q5).</p>' +
      '<div class="desktop-settings-row"><label for="ds-wall">Wallpaper</label>' +
      '<select id="ds-wall">' + o.wallpapers.map((w) => opt(w.id, w.id, w.label, w.id === s.wallpaper)).join('') + '</select></div>' +
      '<p class="desktop-settings-note">Wallpaper shows only while no apps run (the screen hides then). It never themes inside app windows.</p>' +
      '<div class="desktop-settings-row"><label>Terminal on open</label>' +
      '<button type="button" id="ds-autoterm"' + (s.autoLaunchTerminal !== false ? ' class="active"' : '') + '>' + (s.autoLaunchTerminal !== false ? 'On — terminal opens with the desktop' : 'Off') + '</button></div>' +
      '<p class="desktop-settings-note">Q3: the terminal (xterm) opens when the Desktop view opens. Turn it off to open the desktop empty.</p>' +
      '<p class="desktop-settings-status" id="ds-status" aria-live="polite"></p>' +
      '<div class="desktop-settings-actions">' +
      '<button type="button" id="ds-reset">Reset to defaults</button>' +
      '<button type="button" id="ds-close">Close</button></div>';
    const setStatus = (msg, bad) => {
      const el = $('#ds-status');
      if (el) { el.textContent = msg || ''; el.classList.toggle('bad', !!bad); }
    };
    const showFontSource = () => {
      const f = o.fonts.find((x) => x.id === $('#ds-font').value);
      const el = $('#ds-font-source');
      if (el) el.textContent = f ? f.source : '';
    };
    showFontSource();
    $('#ds-font').addEventListener('change', async (e) => {
      await save({ fontFamily: e.target.value }); showFontSource();
      setStatus('Font saved — shell text now uses ' + (o.fonts.find((x) => x.id === e.target.value) || {}).label + '.');
    });
    $('#ds-fontsize').addEventListener('change', async (e) => {
      await save({ fontSize: Number(e.target.value) });
      setStatus('Font size saved (' + e.target.value + ' px).');
    });
    p.querySelectorAll('[data-ds-theme]').forEach((b) => b.addEventListener('click', async () => {
      await save({ theme: b.dataset.dsTheme });
      renderPanel();
      setStatus('Theme saved: ' + (b.dataset.dsTheme === 'win11' ? 'Windows 11' : 'Linux') + '.');
    }));
    $('#ds-wall').addEventListener('change', async (e) => {
      await save({ wallpaper: e.target.value });
      setStatus('Wallpaper saved. Close all apps to see it (it shows only on the empty desktop).');
    });
    $('#ds-autoterm').addEventListener('click', async () => {
      const next = !(cache.settings.autoLaunchTerminal !== false);
      await save({ autoLaunchTerminal: next });
      renderPanel();
      setStatus(next ? 'Terminal will open with the desktop.' : 'Terminal will not auto-open.');
    });
    $('#ds-res-apply').addEventListener('click', async () => {
      const res = $('#ds-res').value;
      setStatus('Applying ' + res + '…');
      try {
        const d = await api('/api/desktop/display/resolution', { method: 'POST', body: JSON.stringify({ resolution: res }) });
        cache.settings = d.settings;
        if (d.applied === 'live') setStatus('Resolution is now ' + d.live_size + ' (live, via ' + d.via + ').');
        else setStatus('Saved as ' + res + ' — not live yet. ' + (d.reason || ''), true);
      } catch (e) { setStatus('Failed: ' + e.message, true); }
    });
    $('#ds-res-restart').addEventListener('click', async () => {
      const res = $('#ds-res').value;
      if (!PM.confirmOnce('Restart the screen at ' + res + '? Every open app window closes.')) return;
      setStatus('Restarting the screen at ' + res + '…');
      try {
        const d = await api('/api/desktop/display/resolution', { method: 'POST', body: JSON.stringify({ resolution: res, apply: 'restart' }) });
        cache.settings = d.settings;
        setStatus('Screen restarted at ' + res + (d.live_size ? ' (session reports ' + d.live_size + ')' : '') + '. Open apps closed with the old screen.');
        await load(); renderPanel();
      } catch (e) { setStatus('Restart failed: ' + e.message, true); }
    });
    $('#ds-scale-apply').addEventListener('click', async () => {
      const sc = Number($('#ds-scale').value);
      try {
        const d = await api('/api/desktop/display/scaling', { method: 'POST', body: JSON.stringify({ scaling: sc }) });
        cache.settings = d.settings; applyScaling();
        setStatus('Screen zoom ' + sc + '% — browser-only, the Xpra session is unchanged.');
      } catch (e) { setStatus('Failed: ' + e.message, true); }
    });
    $('#ds-dpi-restart').addEventListener('click', async () => {
      const dpi = Number($('#ds-dpi').value);
      if (!PM.confirmOnce('Restart the screen at DPI ' + dpi + '? Every open app window closes.')) return;
      setStatus('Restarting the screen at DPI ' + dpi + '…');
      try {
        const d = await api('/api/desktop/display/scaling', { method: 'POST', body: JSON.stringify({ dpi, apply: 'restart' }) });
        cache.settings = d.settings;
        setStatus('Screen restarted at DPI ' + dpi + '. Open apps closed with the old screen.');
        await load(); renderPanel();
      } catch (e) { setStatus('Restart failed: ' + e.message, true); }
    });
    $('#ds-reset').addEventListener('click', async () => {
      const d = await api('/api/desktop/settings', { method: 'POST', body: JSON.stringify({ fontFamily: 'system', fontSize: 16, theme: 'linux', wallpaper: 'theme', resolution: '1600x1000', scaling: 100, dpi: 96, autoLaunchTerminal: true }) });
      cache.settings = d.settings; applyAll(); renderPanel();
      setStatus('Defaults restored.');
    });
    $('#ds-close').addEventListener('click', closePanel);
  }

  async function openPanel() {
    const p = panel();
    if (!p) return;
    panelOpen = true;
    p.hidden = false;
    try {
      await load();
      applyAll();
      renderPanel();
    } catch (e) {
      p.innerHTML = '<h3>Desktop settings</h3><p class="desktop-settings-status bad">Failed to load settings: ' + esc(e.message) + '</p>' +
        '<div class="desktop-settings-actions"><button type="button" id="ds-close">Close</button></div>';
      $('#ds-close').addEventListener('click', closePanel);
    }
  }
  function closePanel() {
    const p = panel();
    if (p) p.hidden = true;
    panelOpen = false;
  }

  // Q3 (Shuvo 2026-12-27): the terminal opens when the Desktop view
  // opens, unless the setting is off. Only when the screen is up and
  // the terminal is not already running — launching twice never
  // starts a second copy, and a down screen fails silently here
  // (desktop.js already shows the real error on a manual launch).
  async function autoLaunchTerminal() {
    if (!cache || cache.settings.autoLaunchTerminal === false) return;
    if (!cache.xpra || cache.xpra.status !== 'up') return;
    try {
      const d = await api('/api/desktop/apps');
      const t = (d.apps || []).find((a) => a.id === 'terminal');
      if (t && t.image_built && !t.running && PM.desktopLaunch) PM.desktopLaunch('terminal');
    } catch { /* screen or catalog down — manual launch still works */ }
  }

  // Apply saved settings whenever the Desktop view loads (even if
  // the panel is never opened), and restore the page font-size when
  // leaving the view. Wraps, never replaces, PM's own functions.
  const _loadDesktopView = PM.loadDesktopView;
  PM.loadDesktopView = async function () {
    await _loadDesktopView();
    try { await load(); applyAll(); if (panelOpen) renderPanel(); } catch { /* settings down — desktop still works */ }
    autoLaunchTerminal();
  };
  const _showMode = PM.showMode;
  PM.showMode = function (mode) {
    if (mode !== 'desktop') restoreRootFontSize();
    const r = _showMode(mode);
    if (mode === 'desktop') applyRootFontSize();
    return r;
  };
  // Re-apply the zoom after the desktop re-renders its screen layer
  // (desktop.js rebuilds the iframe when the Xpra state changes, and
  // a fresh iframe has no inline zoom). Cheap poll while on desktop.
  setInterval(() => {
    if (PM.currentMode() === 'desktop' && cache && Number(cache.settings.scaling) !== 100) applyScaling();
  }, 5000);

  PM.openDesktopSettings = openPanel;
  PM.closeDesktopSettings = closePanel;
  PM.desktopSettingsOpen = () => panelOpen;
})();
