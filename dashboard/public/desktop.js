// desktop.js — Desktop view (desktop-environment-design.md §4.1).
// The desktop shell AROUND the one shared /xpra/ iframe: taskbar,
// app menu, task manager, Linux / Windows 11 themes. It does NOT
// re-implement Xpra's window rendering — windows live inside the
// iframe (Xpra's own draggable/resizable/minimizable chrome).
// FULL-SCREEN MODE: whenever this view is open, app.js puts
// "desktop-fullscreen" on <body> and desktop.css hides ALL dashboard
// chrome (header, mode tabs, footer) — the desktop fills the whole
// viewport. The way back is the Start menu's "Dashboard" entry or the
// small "Dashboard" pill at the top-right; both call exitToDashboard().
// Communicates only through window.PM. Exposes PM.loadDesktopView().
// Tier 1 (guaranteed): launch from menu/tiles, taskbar from container
// state, task manager with Kill (container stop), themes.
// Tier 2 (only if GET /api/desktop/windows exists — V2/V3 probes):
// window titles + minimized markers, dashboard-side raise/restore/close.
// Tier 2 is never faked into Tier 1: when the windows route 404s,
// the Close button and the Window column are omitted, not invented.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const esc = PM.esc;
  const api = PM.api;

  const THEME_KEY = 'polymath-desktop-theme';
  const THEMES = ['linux', 'win11'];
  const THEME_LABELS = { linux: 'Linux', win11: 'Windows 11' };

  let pollTimer = null;
  let tmTimer = null;
  let clockTimer = null;
  let statusTimer = null; // auto-hide timer for the (non-error) status toast
  let loading = false;
  let appsCache = [];
  let windowsCache = null; // null = Tier 1 (no windows route); [] = Tier 2, none open
  let xpraCache = null;
  let menuOpen = false;
  let tmOpen = false;
  let ctxFor = null; // app id the context menu targets
  let longPressTimer = null;
  // Apps mid-launch: launchApp() adds the id here, the job callback /
  // catch removes it. renderTaskbar() applies .starting from this set,
  // so the 10 s poll re-render (which rebuilds the task entries) can
  // neither wipe the pulse mid-launch nor replay it after it ends.
  const startingApps = new Set();

  function getTheme() {
    // Deep-link: ?theme=win11 (or linux) opens with that theme, and it
    // persists (same as tapping the switch) — shareable theme links,
    // and screenshots of both themes from a fresh browser.
    try {
      const q = new URLSearchParams(location.search).get('theme');
      if (q === 'win11' || q === 'linux') { try { localStorage.setItem(THEME_KEY, q); } catch { /* private mode */ } return q; }
      const t = localStorage.getItem(THEME_KEY);
      return t === 'win11' ? 'win11' : 'linux';
    } catch { return 'linux'; }
  }
  function applyTheme(theme) {
    if (!THEMES.includes(theme)) theme = 'linux';
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* private mode */ }
    const root = $('#desktop-root');
    if (root) root.setAttribute('data-theme', theme);
    document.querySelectorAll('#view-desktop [data-theme-btn]').forEach((b) => {
      b.classList.toggle('active', b.dataset.themeBtn === theme);
    });
    const startBtn = $('#desktop-start');
    if (startBtn && PM.desktopIcons) {
      startBtn.querySelector('.desktop-start-icon').innerHTML = PM.desktopIcons.start(theme);
    }
  }
  function themeButtonsHTML() {
    return THEMES.map((t) =>
      '<button type="button" data-theme-btn="' + t + '"' +
      (getTheme() === t ? ' class="active"' : '') + '>' + THEME_LABELS[t] + '</button>').join('');
  }

  function icon(id) {
    return PM.desktopIcons ? PM.desktopIcons.app(id) : '';
  }

  // ---- data ----
  async function loadApps() {
    const d = await api('/api/desktop/apps');
    appsCache = d.apps || [];
    return appsCache;
  }
  async function loadXpra() {
    try {
      xpraCache = await api('/api/display/xpra');
    } catch (e) {
      xpraCache = { status: 'down', error: e.message };
    }
    return xpraCache;
  }
  // Tier probe: 404 (or any error) = Tier 1, no windows route.
  async function loadWindows() {
    try {
      const d = await api('/api/desktop/windows');
      windowsCache = d.windows || [];
    } catch {
      windowsCache = null;
    }
    return windowsCache;
  }
  function windowForApp(appId) {
    if (!windowsCache) return null;
    return windowsCache.find((w) => w.app === appId) || null;
  }

  // ---- render ----
  function shellHTML() {
    return '<div class="desktop-root" id="desktop-root" data-theme="' + esc(getTheme()) + '">' +
      '<div class="desktop-head"><h2>Desktop</h2>' +
      '<div class="desktop-theme-switch" role="group" aria-label="Desktop theme">' + themeButtonsHTML() + '</div></div>' +
      '<p class="desktop-xpra-line" id="desktop-xpra-line">Checking the screen…</p>' +
      // The screen layer holds the /xpra/ iframe (or the down-note);
      // the icons layer sits above it and is only shown while the
      // desktop is empty (no apps running) — see renderArea().
      '<div class="desktop-area" id="desktop-area">' +
      '<div class="desktop-screen" id="desktop-screen"></div>' +
      '<div class="desktop-icons" id="desktop-icons"></div></div>' +
      '<div class="desktop-taskbar" id="desktop-taskbar"></div>' +
      '<div class="desktop-menu" id="desktop-menu" hidden></div>' +
      '<div class="desktop-taskmgr" id="desktop-taskmgr" hidden></div>' +
      '<div class="desktop-settings" id="desktop-settings" hidden></div>' +
      '<div class="desktop-ctxmenu" id="desktop-ctxmenu" hidden></div>' +
      '<p class="desktop-xpra-line" id="desktop-status" aria-live="polite"></p>' +
      // The way back to the dashboard in full-screen mode: a small pill
      // at the top-right (the header and mode tabs are hidden). The
      // Start menu has the same "Dashboard" entry.
      '<button type="button" class="desktop-exit" id="desktop-exit" title="Back to the Polymath dashboard">Dashboard</button>' +
      '</div>';
  }

  // Leave the full-screen desktop for the dashboard (Simple view).
  // Clears the #desktop hash first, or currentMode() would keep
  // returning "desktop" from the hash and the desktop polling would
  // never stop (app.js reads the hash before the saved mode).
  function exitToDashboard() {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* keep the hash */ }
    PM.showMode('simple');
  }

  function renderArea() {
    const area = $('#desktop-area');
    const screen = $('#desktop-screen');
    if (!area || !screen) return;
    const up = xpraCache && xpraCache.status === 'up';
    const line = $('#desktop-xpra-line');
    if (line) {
      line.textContent = up
        ? 'Screen: Xpra ' + (xpraCache.display || ':100') + ' · ' + (xpraCache.size || '1600x1000') + ' — every app window lives on this one screen.'
        : 'Screen is down — apps cannot launch until the Xpra service is up. ' + (xpraCache && xpraCache.error ? '(' + xpraCache.error + ')' : '');
    }
    if (up) {
      if (!screen.querySelector('iframe')) {
        screen.innerHTML = '<iframe src="/xpra/" title="Desktop screen (Xpra)" allow="clipboard-read; clipboard-write"></iframe>';
      }
    } else {
      screen.innerHTML = '<div class="desktop-note"><p class="bad">The shared screen is down.</p>' +
        '<p>Start the <code>polymath-xpra</code> service, then reload this view. No app window is shown — a launch would fail with the real error, never a fake window.</p></div>';
    }
    // WALLPAPER: the Xpra client paints its own opaque background inside
    // the iframe and exposes no API to change it from outside (design
    // §1.3 gap 2), so the themed wallpaper is the dashboard-owned
    // .desktop-area background — and it can only be SEEN while the
    // iframe is out of the way. The honest, Tier 1 signal for "out of
    // the way" is container state: with no apps running the screen is
    // empty, so the iframe is hidden (visibility, NOT removed — the
    // Xpra client stays connected) and the wallpaper + desktop icons
    // show. The moment an app runs, the iframe comes back and its
    // windows cover the screen, as on a real desktop.
    const empty = up && !appsCache.some((a) => a.running);
    area.classList.toggle('desktop-empty', empty);
    renderDesktopIcons();
  }

  // Desktop icons: one per catalog app, shown only while the desktop is
  // empty (CSS hides this layer whenever .desktop-empty is off, so the
  // icons never sit on top of open windows). Click launches, or focuses
  // a running app — same actions as the taskbar pins.
  function renderDesktopIcons() {
    const box = $('#desktop-icons');
    if (!box) return;
    box.innerHTML = appsCache.map((a) => {
      const disabled = !a.image_built;
      const reason = disabled ? (a.image_reason || 'Image not built yet.') : (a.running ? 'Running — click to focus' : 'Click to launch');
      return '<button type="button" class="desktop-icon" data-icon-app="' + esc(a.id) + '"' +
        (disabled ? ' disabled' : '') + ' title="' + esc(a.name) + ' — ' + esc(reason) + '">' +
        '<span class="desktop-icon-glyph">' + icon(a.id) + '</span>' +
        '<span class="desktop-icon-label">' + esc(a.name) + '</span></button>';
    }).join('');
    box.querySelectorAll('[data-icon-app]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.dataset.iconApp;
        const app = appsCache.find((a) => a.id === id);
        if (!app) return;
        if (app.running) focusApp(id);
        else launchApp(id);
      });
    });
  }

  // Taskbar: one pinned icon per catalog app (like Windows 11 / a
  // Linux dock) + clock. A running app gets the accent underline +
  // tint (the .active class the old code never applied); a minimized
  // one (Tier 2 only, when the windows route reports it iconic) is
  // dimmed. Click a pin to launch it, or to focus it when it runs.
  // Right-click / long-press opens the same Close/Kill menu as before
  // — Kill for any running app, Close only when Tier 2 proves a
  // window exists. No entry is ever invented: pins come from the
  // catalog via /api/desktop/apps, running state from the server.
  function renderTaskbar() {
    const bar = $('#desktop-taskbar');
    if (!bar) return;
    const entries = appsCache.map((a) => {
      const w = windowForApp(a.id);
      const minimized = w && w.iconic;
      const cls = 'desktop-task-entry' + (a.running ? ' active' : '') + (minimized ? ' minimized' : '') + (startingApps.has(a.id) ? ' starting' : '');
      const state = !a.image_built ? (a.image_reason || 'Image not built yet.')
        : minimized ? 'minimized' : a.running ? 'Running — click to focus' : 'Click to launch';
      return '<button type="button" class="' + cls + '" data-task-app="' + esc(a.id) + '" title="' + esc(a.name) + ' — ' + esc(state) + '"' +
        (!a.image_built ? ' disabled' : '') + '>' +
        icon(a.id) + '<span class="desktop-task-label">' + esc(a.name) + '</span></button>';
    }).join('');
    bar.innerHTML =
      '<div class="desktop-taskbar-group">' +
      '<button type="button" class="desktop-start" id="desktop-start" aria-label="Start menu" title="Start — apps, theme, task manager">' +
      '<span class="desktop-start-icon">' + (PM.desktopIcons ? PM.desktopIcons.start(getTheme()) : '') + '</span></button>' +
      entries +
      '</div>' +
      '<span class="desktop-clock" id="desktop-clock" title="Date and time"></span>';
    updateClock();
    $('#desktop-start').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(); });
    bar.querySelectorAll('[data-task-app]').forEach((b) => {
      const id = b.dataset.taskApp;
      b.addEventListener('click', () => {
        const app = appsCache.find((a) => a.id === id);
        if (!app) return;
        if (app.running) focusApp(id);
        else launchApp(id);
      });
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); openCtxMenu(id, e.clientX, e.clientY); });
      b.addEventListener('pointerdown', () => {
        clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => openCtxMenu(id, null, null, b), 600);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) =>
        b.addEventListener(ev, () => clearTimeout(longPressTimer)));
    });
  }

  function updateClock() {
    const el = $('#desktop-clock');
    if (!el) return;
    const d = new Date();
    const time = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const date = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    el.innerHTML = '<span class="desktop-clock-time">' + esc(time) + '</span>' +
      '<span class="desktop-clock-date">' + esc(date) + '</span>';
  }

  function renderMenu() {
    const menu = $('#desktop-menu');
    if (!menu) return;
    // The 10 s poll re-renders the menu while it is open — keep the
    // user's search text (and filter) across that re-render instead
    // of wiping what they just typed.
    const prevSearch = menu.querySelector('.desktop-menu-search');
    const searchValue = prevSearch ? prevSearch.value : '';
    const tiles = appsCache.map((a) => {
      const disabled = !a.image_built;
      const reason = disabled ? (a.image_reason || 'Image not built yet.') : (a.running ? 'Running' : '');
      return '<button type="button" class="desktop-menu-app" data-menu-app="' + esc(a.id) + '" data-menu-name="' + esc(a.name.toLowerCase()) + '"' +
        (disabled ? ' disabled' : '') + '>' +
        '<span class="tile-icon">' + icon(a.id) + '</span>' +
        '<span class="tile-label">' + esc(a.name) + '</span>' +
        (reason ? '<span class="tile-reason">' + esc(reason) + '</span>' : '') + '</button>';
    }).join('');
    menu.innerHTML =
      '<h3>Apps</h3>' +
      '<input type="search" class="desktop-menu-search" placeholder="Search apps…" aria-label="Search apps" value="' + esc(searchValue) + '">' +
      '<div class="desktop-menu-grid">' + tiles + '</div>' +
      '<p class="desktop-menu-empty" id="desktop-menu-empty" hidden>No apps match that search.</p>' +
      '<div class="desktop-menu-row"><span>Theme:</span>' + themeButtonsHTML() + '</div>' +
      '<div class="desktop-menu-row"><button type="button" id="desktop-open-tm">Task manager</button>' +
      '<button type="button" id="desktop-open-settings">Settings</button>' +
      '<button type="button" id="desktop-open-dash">Dashboard</button>' +
      '<button type="button" id="desktop-close-menu">Close menu</button></div>';
    const applyFilter = () => {
      const q = (menu.querySelector('.desktop-menu-search').value || '').trim().toLowerCase();
      let visible = 0;
      menu.querySelectorAll('[data-menu-app]').forEach((b) => {
        const show = !q || (b.dataset.menuName || '').includes(q);
        b.style.display = show ? '' : 'none';
        if (show) visible++;
      });
      $('#desktop-menu-empty').hidden = visible !== 0;
    };
    menu.querySelector('.desktop-menu-search').addEventListener('input', applyFilter);
    if (searchValue) applyFilter();
    menu.querySelectorAll('[data-menu-app]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.dataset.menuApp;
        closeMenu();
        const app = appsCache.find((a) => a.id === id);
        if (!app) return;
        if (app.running) focusApp(id);
        else launchApp(id);
      });
    });
    menu.querySelectorAll('[data-theme-btn]').forEach((b) =>
      b.addEventListener('click', () => applyTheme(b.dataset.themeBtn)));
    $('#desktop-open-tm').addEventListener('click', () => { closeMenu(); openTaskManager(); });
    $('#desktop-open-settings').addEventListener('click', () => { closeMenu(); if (window.PM.openDesktopSettings) window.PM.openDesktopSettings(); });
    $('#desktop-open-dash').addEventListener('click', () => { closeMenu(); exitToDashboard(); });
    $('#desktop-close-menu').addEventListener('click', closeMenu);
  }

  function toggleMenu() {
    const menu = $('#desktop-menu');
    if (!menu) return;
    if (menu.hidden) {
      renderMenu();
      menu.hidden = false;
      menuOpen = true;
    } else closeMenu();
  }
  function closeMenu() {
    const menu = $('#desktop-menu');
    if (menu) menu.hidden = true;
    menuOpen = false;
  }
  function closeCtxMenu() {
    const m = $('#desktop-ctxmenu');
    if (m) m.hidden = true;
    ctxFor = null;
  }

  function openCtxMenu(appId, x, y, anchorEl) {
    const m = $('#desktop-ctxmenu');
    if (!m) return;
    const app = appsCache.find((a) => a.id === appId);
    // Pins for apps that are not running have no window to close and
    // no container to kill — no menu at all, never a dead Kill button.
    if (!app || !app.running) return;
    ctxFor = appId;
    const w = windowForApp(appId);
    let html = '';
    if (windowsCache !== null && w) {
      html += '<button type="button" data-ctx="close">Close window</button>';
    }
    html += '<button type="button" class="danger" data-ctx="kill">Kill app</button>';
    m.innerHTML = html;
    m.hidden = false;
    if (x != null && y != null) {
      const root = $('#desktop-root').getBoundingClientRect();
      m.style.left = Math.min(x - root.left, root.width - 190) + 'px';
      m.style.top = (y - root.top - 90) + 'px';
    } else if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      const root = $('#desktop-root').getBoundingClientRect();
      m.style.left = (r.left - root.left) + 'px';
      m.style.top = (r.top - root.top - 90) + 'px';
    }
    m.querySelectorAll('[data-ctx]').forEach((b) => b.addEventListener('click', () => {
      const action = b.dataset.ctx;
      closeCtxMenu();
      if (action === 'kill') killApp(appId);
      else if (action === 'close') closeWindow(appId);
    }));
  }

  // ---- actions ----
  // In full-screen mode the status line is a small floating toast at
  // the top of the desktop (the dashboard chrome it used to sit in is
  // hidden). Plain info fades after 8 s; a real error stays until the
  // next status, so a failed launch is never hidden by a timer.
  function setStatus(msg, isErr) {
    const el = $('#desktop-status');
    if (!el) return;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    el.textContent = msg || '';
    el.className = 'desktop-xpra-line' + (isErr ? ' desktop-error' : '');
    el.classList.toggle('show', !!msg);
    if (msg && !isErr) {
      statusTimer = setTimeout(() => {
        el.textContent = '';
        el.classList.remove('show');
        statusTimer = null;
      }, 8000);
    }
  }

  async function launchApp(id) {
    const app = appsCache.find((a) => a.id === id);
    setStatus('Launching ' + (app ? app.name : id) + '…');
    // Launch pulse (desktop.css .starting): show it the moment the
    // launch starts, and drop it on every exit path — already running,
    // job done, job failed, or the POST itself failing.
    startingApps.add(id);
    renderTaskbar();
    try {
      const d = await api('/api/desktop/apps/' + encodeURIComponent(id) + '/launch', { method: 'POST' });
      if (d.already_running) {
        startingApps.delete(id);
        renderTaskbar();
        setStatus((app ? app.name : id) + ' is already running.');
        focusApp(id);
        return;
      }
      const job = d.job;
      PM.pollJob(job.id, async (j) => {
        startingApps.delete(id);
        if (j.status === 'done') {
          setStatus((app ? app.name : id) + ' started — its window appears on the screen above.');
          await refresh();
          focusApp(id);
        } else {
          const line = await PM.lastJobLine(job.id);
          setStatus('Launch failed: ' + (line || j.result || j.status), true);
          await refresh();
        }
      });
    } catch (e) {
      startingApps.delete(id);
      renderTaskbar();
      setStatus('Launch failed: ' + e.message + (e.detail ? ' — ' + e.detail : ''), true);
    }
  }

  async function killApp(id) {
    const app = appsCache.find((a) => a.id === id);
    if (!PM.confirmOnce('Stop ' + (app ? app.name : id) + '? Its window closes and the container stops.')) return;
    setStatus('Stopping ' + (app ? app.name : id) + '…');
    try {
      const d = await api('/api/desktop/apps/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
      PM.pollJob(d.job.id, async (j) => {
        if (j.status === 'done') setStatus((app ? app.name : id) + ' stopped.');
        else {
          const line = await PM.lastJobLine(d.job.id);
          setStatus('Stop failed: ' + (line || j.result || j.status), true);
        }
        await refresh();
        if (tmOpen) renderTaskManager();
      });
    } catch (e) {
      setStatus('Stop failed: ' + e.message, true);
    }
  }

  // Focus = bring the Desktop view / iframe forward; Tier 2 also asks
  // the Xpra server to raise the window. Never pretends to raise a
  // window it did not raise (design §1.6): without Tier 2, click only
  // focuses the iframe and the user clicks the title bar inside it.
  async function focusApp(id) {
    const frame = document.querySelector('#desktop-area iframe');
    if (frame) frame.focus();
    const w = windowForApp(id);
    if (windowsCache !== null && w) {
      try {
        const d = await api('/api/desktop/windows/' + encodeURIComponent(w.wid) + '/raise', { method: 'POST' });
        if (d.job) {
          PM.pollJob(d.job.id, async (j) => {
            if (j.status !== 'done') {
              const line = await PM.lastJobLine(d.job.id);
              setStatus('Raise failed: ' + (line || j.result || j.status), true);
            }
            await loadWindows();
            renderTaskbar();
          });
        } else {
          await loadWindows();
          renderTaskbar();
        }
      } catch (e) {
        setStatus('Raise failed: ' + e.message, true);
      }
    } else if (windowsCache === null) {
      setStatus('Screen focused — click the window’s title bar inside the screen to raise it.');
    }
  }

  async function closeWindow(id) {
    const w = windowForApp(id);
    if (!w) return;
    try {
      const d = await api('/api/desktop/windows/' + encodeURIComponent(w.wid) + '/close', { method: 'POST' });
      if (d.job) {
        PM.pollJob(d.job.id, async (j) => {
          if (j.status === 'done') setStatus('Window close requested.');
          else {
            const line = await PM.lastJobLine(d.job.id);
            setStatus('Close failed: ' + (line || j.result || j.status), true);
          }
          await refresh();
          if (tmOpen) renderTaskManager();
        });
      } else {
        setStatus('Window close requested.');
        await refresh();
        if (tmOpen) renderTaskManager();
      }
    } catch (e) {
      setStatus('Close failed: ' + e.message, true);
    }
  }

  // ---- task manager (design §1.7) ----
  async function openTaskManager() {
    const tm = $('#desktop-taskmgr');
    if (!tm) return;
    tmOpen = true;
    tm.hidden = false;
    await renderTaskManager();
    stopTmPolling();
    tmTimer = setInterval(() => {
      if (tmOpen && PM.currentMode() === 'desktop' && !document.hidden) renderTaskManager();
    }, 5000);
  }
  function closeTaskManager() {
    const tm = $('#desktop-taskmgr');
    if (tm) tm.hidden = true;
    tmOpen = false;
    stopTmPolling();
  }
  function stopTmPolling() { if (tmTimer) { clearInterval(tmTimer); tmTimer = null; } }

  async function renderTaskManager() {
    const tm = $('#desktop-taskmgr');
    if (!tm || !tmOpen) return;
    const running = appsCache.filter((a) => a.running);
    if (!running.length) {
      tm.innerHTML = '<h3>Task manager</h3><p>No desktop apps running.</p>' +
        '<button type="button" id="desktop-tm-close">Close</button>';
    } else {
      const rows = await Promise.all(running.map(async (a) => {
        let stats = null;
        try { stats = await api('/api/containers/' + encodeURIComponent(a.container) + '/stats'); } catch { stats = null; }
        const w = windowForApp(a.id);
        return { a, stats, w };
      }));
      const winCol = windowsCache !== null;
      tm.innerHTML = '<h3>Task manager</h3>' +
        '<table><thead><tr><th>App</th><th>Container</th><th>Status</th><th>CPU %</th><th>Memory</th>' +
        (winCol ? '<th>Window</th>' : '') + '<th>Actions</th></tr></thead><tbody>' +
        rows.map(({ a, stats, w }) => {
          const cpu = stats && stats.cpu_percent != null ? stats.cpu_percent.toFixed(1) + '%' : '—';
          const mem = stats && stats.mem_usage_bytes != null
            ? PM.fmtBytes(stats.mem_usage_bytes) + (stats.mem_limit_bytes ? ' / ' + PM.fmtBytes(stats.mem_limit_bytes) : '')
            : '—';
          return '<tr><td><span class="tm-app">' + icon(a.id) + esc(a.name) + '</span></td>' +
            '<td>' + esc(a.container) + '</td><td>' + esc(a.status || '') + '</td>' +
            '<td>' + esc(cpu) + '</td><td>' + esc(mem) + '</td>' +
            (winCol ? '<td>' + (w ? esc(w.title || '') + (w.iconic ? ' (minimized)' : '') : '—') + '</td>' : '') +
            '<td>' +
            (winCol && w ? '<button type="button" data-tm-close="' + esc(a.id) + '">Close</button> ' : '') +
            '<button type="button" class="danger" data-tm-kill="' + esc(a.id) + '">Kill</button></td></tr>';
        }).join('') + '</tbody></table>' +
        '<p class="desktop-xpra-line">Desktop apps only — the Hub, engine and other project containers live in the Advanced view.</p>' +
        '<button type="button" id="desktop-tm-close">Close</button>';
    }
    $('#desktop-tm-close').addEventListener('click', closeTaskManager);
    tm.querySelectorAll('[data-tm-kill]').forEach((b) =>
      b.addEventListener('click', () => killApp(b.dataset.tmKill)));
    tm.querySelectorAll('[data-tm-close]').forEach((b) =>
      b.addEventListener('click', () => closeWindow(b.dataset.tmClose)));
  }

  // ---- view lifecycle ----
  async function refresh() {
    try {
      await Promise.all([loadXpra(), loadApps(), loadWindows()]);
    } catch (e) {
      setStatus('Failed to load: ' + e.message, true);
    }
    renderArea();
    renderTaskbar();
    if (menuOpen) renderMenu();
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (PM.currentMode() === 'desktop' && !document.hidden) refresh();
    }, 10000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (PM.currentMode() === 'desktop') { refresh(); startPolling(); }
  });
  document.addEventListener('click', (e) => {
    const menu = $('#desktop-menu');
    const ctx = $('#desktop-ctxmenu');
    if (menuOpen && menu && !menu.hidden && !menu.contains(e.target) && !e.target.closest('#desktop-start')) closeMenu();
    if (ctx && !ctx.hidden && !ctx.contains(e.target) && !e.target.closest('[data-task-app]')) closeCtxMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMenu(); closeCtxMenu(); closeTaskManager(); if (window.PM.closeDesktopSettings) window.PM.closeDesktopSettings(); }
  });

  // Shared by the Launcher view's "Desktop apps" tiles (§4.4): launch
  // the app, then the caller switches to the Desktop view, where this
  // file's status line reports the job's real outcome.
  PM.desktopLaunch = launchApp;

  PM.loadDesktopView = async function () {
    if (loading) return;
    loading = true;
    try {
      const section = $('#view-desktop');
      if (!section.querySelector('.desktop-root')) {
        section.innerHTML = shellHTML();
        section.querySelectorAll('[data-theme-btn]').forEach((b) =>
          b.addEventListener('click', () => applyTheme(b.dataset.themeBtn)));
        section.querySelector('#desktop-exit').addEventListener('click', exitToDashboard);
      }
      applyTheme(getTheme());
      await refresh();
      startPolling();
      if (clockTimer) clearInterval(clockTimer);
      clockTimer = setInterval(updateClock, 30000);
    } catch (e) {
      const section = $('#view-desktop');
      section.innerHTML = '<p class="bad">Failed to load the Desktop view: ' + esc(e.message) + '</p>';
    }
    loading = false;
  };
})();
