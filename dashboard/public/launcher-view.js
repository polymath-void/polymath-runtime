// launcher-view.js — Launcher view (phone home-screen tile grid).
// Owns: tile definitions (launcher-design §3), grid render into
// #view-launcher, badge fetching (§2), tap routing (mode/tab switch +
// openAppUrl-style links). Exposes PM.loadLauncherView() only.
// Must NOT define PM.renderLauncher (that is the launcher.js widget).
// Communicates only through window.PM.
// O-L2 (approved 2026-12-27): the prun tile reads GET /api/prun and is
// live when prun is available, disabled with its §3 reason when not.
// O-L3 (approved 2026-12-27): neofetch / jq tiles run via the
// host-command job type — tap enqueues the job, the output shows in
// Advanced → Live logs. No route is faked, no data invented.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const esc = PM.esc;
  const api = PM.api;

  let pollTimer = null;
  let loading = false;

  // ---- badge + open-url logic, same rules as simple.js ----
  function firstPort(p) {
    const ports = (p.config && p.config.ports) || [];
    const pub = ports.find((x) => x.publish !== false) || ports[0];
    return pub ? (pub.host || pub.container) : null;
  }

  // Badge + plain-words line for a project, from /api/projects data and
  // the high-issues list (container-failed kind marks ERROR).
  function projectState(p, highIssues) {
    const containers = p.containers || [];
    const up = containers.some((c) => /^Up\b/i.test(c.status || ''));
    const exited = containers.filter((c) => /^Exited/i.test(c.status || ''));
    const failedIssue = (highIssues || []).some(
      (i) => i.kind === 'container-failed' && (i.detail || '').includes(p.name));
    if (failedIssue && exited.length) return { badge: 'ERROR', cls: 'error', line: 'Stopped — last run exited, see Logs.' };
    if (p.health && p.health.live) return { badge: 'LIVE', cls: 'live', line: 'Running — answering on port ' + (firstPort(p) || '—') + '.' };
    if (up) return { badge: 'RUNNING', cls: 'running', line: 'Running — health not live yet, or no health check declared.' };
    if (exited.length) {
      const code = (exited[0].status.match(/\((\d+)\)/) || [])[1];
      return { badge: 'STOPPED', cls: 'stopped', line: 'Stopped — last run exited' + (code ? ' ' + code : '') + ', see Logs.' };
    }
    return { badge: 'STOPPED', cls: 'stopped', line: 'Stopped — nothing running.' };
  }

  function openAppUrl(p) {
    const port = firstPort(p);
    if (!port) return null;
    // The phone reaches the laptop over the tailnet; 127.0.0.1 would
    // point at the phone itself — never use it in a link.
    return 'http://' + location.hostname + ':' + port + '/';
  }

  function openUrl(url) {
    if (url) window.open(url, '_blank', 'noopener');
  }

  // O-L3: run a CLI app via the host-command job type, then show the
  // job + its real output in Advanced → Live logs.
  async function runCli(cmd) {
    try {
      await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'host-command', command: cmd }) });
    } catch (e) {
      window.alert('Could not start ' + cmd + ': ' + e.message);
      return;
    }
    goAdvanced('logs', null);
  }

  // ---- tap routing: tool tile -> Advanced tab + section ----
  function goAdvanced(tabView, sectionId) {
    PM.showMode('advanced');
    const tab = document.querySelector('#tabs .tab[data-view="' + tabView + '"]');
    if (tab) tab.click();
    if (sectionId) {
      const el = document.getElementById(sectionId);
      if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    }
  }

  // ---- icons: inline SVG (24 px, currentColor, stroke style) or a
  // two-letter text mark. Text/SVG only — no emoji anywhere. ----
  const ICONS = {
    containers: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="8" width="13" height="10" rx="1"/><rect x="8" y="3" width="13" height="10" rx="1"/></svg>',
    images: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="M3 13l9 5 9-5"/></svg>',
    volumes: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
    networks: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="5" cy="12" r="2.5"/><circle cx="19" cy="5" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M7.2 10.8 16.8 6.2M7.2 13.2l9.6 4.6"/></svg>',
    engine: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/></svg>',
    logs: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none"/></svg>',
    hub: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="12" cy="4" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M12 9V6M10.5 14 6.5 16.5M13.5 14l4 2.5"/></svg>',
    nginx: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="16" height="6" rx="1"/><rect x="4" y="14" width="16" height="6" rx="1"/><path d="M8 7h.01M8 17h.01"/></svg>',
    dashboard: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>',
  };
  function mark(text) { return '<span class="tile-mark" aria-hidden="true">' + esc(text) + '</span>'; }

  function tileHtml(t) {
    const icon = t.icon ? ICONS[t.icon] : mark(t.mark);
    const badge = t.badgeHtml
      ? '<span class="tile-badge">' + t.badgeHtml + '</span>'
      : '';
    const sub = t.sub ? '<span class="tile-sub">' + esc(t.sub) + '</span>' : '';
    const reason = t.disabled
      ? '<span class="tile-reason">' + esc(t.reason) + '</span>'
      : '';
    return '<button type="button" class="tile tile--' + esc(t.id) + '" data-tile="' + esc(t.id) + '"' +
      (t.disabled ? ' disabled' : '') + '>' +
      '<span class="tile-icon">' + icon + '</span>' +
      '<span class="tile-label">' + esc(t.label) + '</span>' +
      badge + sub + reason + '</button>';
  }

  async function loadLauncher() {
    if (loading) return;
    loading = true;
    try {
      // One /api/status + one /api/projects (+ /api/jobs for the Logs
      // badge, /api/networks for the Networks count, /api/issues for
      // the project badges, /api/global for the Dashboard port) per load.
      const [status, pr, jobs, nets, issues, globalCfg, desktopApps, installs, prunInfo] = await Promise.all([
        api('/api/status'),
        api('/api/projects'),
        api('/api/jobs').catch(() => ({ jobs: [] })),
        api('/api/networks').catch(() => ({ items: null })),
        api('/api/issues').catch(() => ({ issues: [] })),
        api('/api/global').catch(() => null),
        api('/api/desktop/apps').catch(() => null),
        api('/api/installs').catch(() => null),
        api('/api/prun').catch(() => null),
      ]);
      const high = (issues.issues || []).filter((i) => i.severity === 'high');
      const projects = pr.projects || [];
      const findProject = (name) => projects.find((p) => p.name === name);
      const runningJobs = (jobs.jobs || []).filter((j) => j.status === 'queued' || j.status === 'running').length;
      const eng = status.engine || {};
      const engOk = !!(eng.nerdctl_ok && eng.containerd_running);
      const netCount = nets.items ? nets.items.length : null;

      const countLine = (n) => (n == null ? '—' : String(n));

      // ---- Docker tools (§3.1) ----
      const tools = [
        { id: 'containers', label: 'Containers', icon: 'containers',
          badgeHtml: esc(countLine(status.containers && status.containers.count)),
          sub: 'containers', onTap: () => goAdvanced('maint', 'containers') },
        { id: 'images', label: 'Images', icon: 'images',
          badgeHtml: esc(countLine(status.images && status.images.count)),
          sub: 'images', onTap: () => goAdvanced('maint', 'images') },
        { id: 'volumes', label: 'Volumes', icon: 'volumes',
          badgeHtml: esc(countLine(status.volumes && status.volumes.count)),
          sub: 'volumes', onTap: () => goAdvanced('maint', 'volumes') },
        { id: 'networks', label: 'Networks', icon: 'networks',
          badgeHtml: esc(countLine(netCount)),
          sub: 'networks', onTap: () => goAdvanced('maint', 'networks') },
        { id: 'engine', label: 'Engine', icon: 'engine',
          badgeHtml: '<span class="status-badge ' + (engOk ? 'live' : 'error') + '">' +
            (engOk ? 'Running' : 'DOWN') + '</span>',
          sub: 'nerdctl ' + (eng.client_version || '?') + ' / ' + (eng.server_version || '?'),
          onTap: () => goAdvanced('logs', 'engine-logview') },
        { id: 'logs', label: 'Logs', icon: 'logs',
          badgeHtml: esc(runningJobs ? runningJobs + ' running' : '—'),
          sub: 'jobs', onTap: () => goAdvanced('logs', null) },
        { id: 'prun', label: 'prun', mark: '>_',
          // O-L2: live when GET /api/prun says available — badge shows
          // the real version, tap opens Advanced → Maintenance (project
          // actions run through prun there). Otherwise the §3.1 reason.
          ...(prunInfo && prunInfo.available
            ? { badgeHtml: esc('v' + (prunInfo.version || '?')), sub: 'Runtime runner',
                onTap: () => goAdvanced('maint', null) }
            : { disabled: true,
                reason: 'No prun status route yet — backend must add GET /api/prun first.' }) },
      ];

      // ---- Installed apps (§3.2) ----
      const appTile = (id, icon, label, projectName) => {
        const p = findProject(projectName);
        if (!p) {
          // ERROR HANDLING (polish): "app not found" is a tappable tile,
          // not a dead one — tap opens the Install screen.
          return { id, label, icon,
            badgeHtml: '<span class="status-badge stopped">Not installed</span>',
            sub: 'Tap to install',
            onTap: () => { if (PM.goInstall) PM.goInstall(); } };
        }
        const st = projectState(p, high);
        const port = firstPort(p);
        const live = !!(p.health && p.health.live);
        return { id, label, icon,
          badgeHtml: '<span class="status-badge ' + st.cls + '">' + st.badge + '</span>',
          sub: port ? 'Port ' + port : 'No port published',
          onTap: () => {
            if (live) openUrl(openAppUrl(p));
            // Not live: go to Simple view, where the card has Start/Stop.
            else PM.showMode('simple');
          } };
      };
      const dashPort = (globalCfg && globalCfg.global && globalCfg.global.dashboard &&
        globalCfg.global.dashboard.port) || location.port || '';
      const apps = [
        appTile('hub', 'hub', 'Hub', 'podconnect-hub'),
        appTile('nginx', 'nginx', 'nginx', 'nginx-demo'),
        { id: 'dashboard', label: 'Dashboard', icon: 'dashboard',
          badgeHtml: 'This page',
          sub: dashPort ? 'Port ' + dashPort : '',
          onTap: () => openUrl('http://' + location.hostname + ':' + (dashPort || location.port) + '/') },
        { id: 'neofetch', label: 'neofetch', mark: 'nf',
          // O-L3: live — tap runs the host command, output in Live logs.
          badgeHtml: 'CLI tool', sub: 'Tap to run',
          onTap: () => runCli('neofetch') },
        { id: 'jq', label: 'jq', mark: 'jq',
          // O-L3: live — tap runs `jq --version`, output in Live logs.
          badgeHtml: 'CLI tool', sub: 'Tap to run',
          onTap: () => runCli('jq') },
      ];

      // ---- Self-service installs (self-service-install-design §1.3) ----
      // Every installed app gets a tile here; tap behaviour depends on
      // kind: GUI → Desktop view (window on the Xpra screen) when
      // running, else Simple (Start it first); server → its URL when
      // live, else Simple; CLI → Simple, where the card says to run it
      // from the Terminal app. A failed install never gets a tile —
      // only installs with a registered project appear.
      const installedList = (installs && installs.installs) || [];
      installedList.forEach((rec) => {
        const p = findProject(rec.id);
        if (!p) return;
        const st = projectState(p, high);
        const live = !!(p.health && p.health.live);
        const running = st.badge === 'LIVE' || st.badge === 'RUNNING';
        apps.push({
          id: 'install-' + rec.id, label: rec.id,
          mark: rec.id.replace(/[^a-z0-9]/gi, '').slice(0, 2) || 'ap',
          badgeHtml: '<span class="status-badge ' + st.cls + '">' + st.badge + '</span>',
          sub: rec.kind === 'cli' ? 'CLI tool'
            : rec.kind === 'gui' ? 'Window app'
            : (firstPort(p) ? 'Port ' + firstPort(p) : 'Web app'),
          onTap: () => {
            if (rec.kind === 'gui') { if (running) PM.showMode('desktop'); else PM.showMode('simple'); }
            else if (rec.kind === 'server') { if (live) openUrl(openAppUrl(p)); else PM.showMode('simple'); }
            else PM.showMode('simple');
          },
        });
      });
      // "Install app" tile at the end of the grid (design §1.1) — the
      // same Install screen in the Simple view.
      apps.push({
        id: 'install-app', label: 'Install app', mark: '+',
        sub: 'Get a new app',
        onTap: () => {
          try { history.replaceState(null, '', '#install'); } catch { /* no history: still switch */ }
          PM.showMode('simple');
          setTimeout(() => {
            const el = document.getElementById('view-install');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 150);
        },
      });

      $('#launcher-grid-tools').innerHTML = tools.map(tileHtml).join('');
      $('#launcher-grid-apps').innerHTML = apps.map(tileHtml).join('');

      // ---- Desktop apps (desktop-environment-design §4.4) ----
      // Tiles from GET /api/desktop/apps (the ONE catalog source).
      // Tap launches and switches to the Desktop view; unbuilt images
      // render disabled with the reason — never faked as launchable.
      let desktopMount = document.getElementById('launcher-grid-desktop');
      if (!desktopMount) {
        const h = document.createElement('h2');
        h.textContent = 'Desktop apps';
        desktopMount = document.createElement('div');
        desktopMount.id = 'launcher-grid-desktop';
        desktopMount.className = 'tile-grid';
        $('#view-launcher').appendChild(h);
        $('#view-launcher').appendChild(desktopMount);
      }
      const desktopList = (desktopApps && desktopApps.apps) || [];
      if (!desktopApps) {
        desktopMount.innerHTML = '<p class="bad">Desktop apps unavailable: ' + esc('GET /api/desktop/apps failed') + '</p>';
      } else {
        const dIcon = (a) => (PM.desktopIcons ? PM.desktopIcons.app(a.icon) : mark(a.name.slice(0, 2)));
        desktopMount.innerHTML = desktopList.map((a) => {
          const disabled = !a.image_built;
          const reason = disabled ? (a.image_reason || 'Image not built — run prun build --app.') : null;
          const badge = a.running
            ? '<span class="tile-badge"><span class="status-badge running">RUNNING</span></span>'
            : (a.image_built ? '<span class="tile-badge">Ready</span>' : '');
          return '<button type="button" class="tile tile--desktop" data-desktop-app="' + esc(a.id) + '"' +
            (disabled ? ' disabled' : '') + '>' +
            '<span class="tile-icon">' + dIcon(a) + '</span>' +
            '<span class="tile-label">' + esc(a.name) + '</span>' +
            badge +
            (reason ? '<span class="tile-reason">' + esc(reason) + '</span>' : '') + '</button>';
        }).join('');
        desktopMount.querySelectorAll('[data-desktop-app]').forEach((b) => {
          b.addEventListener('click', () => {
            const id = b.dataset.desktopApp;
            const app = desktopList.find((x) => x.id === id);
            if (!app || !app.image_built) return;
            if (app.running) { PM.showMode('desktop'); return; }
            // Launch via the Desktop view's own launcher (it polls the
            // job and reports the real outcome in the Desktop status
            // line), then switch there so the window is seen appearing.
            if (PM.desktopLaunch) PM.desktopLaunch(id);
            PM.showMode('desktop');
          });
        });
      }

      const handlers = {};
      tools.concat(apps).forEach((t) => { if (t.onTap) handlers[t.id] = t.onTap; });
      document.querySelectorAll('#view-launcher [data-tile]').forEach((b) => {
        b.addEventListener('click', () => {
          const fn = handlers[b.dataset.tile];
          if (fn) fn();
        });
      });
    } catch (e) {
      const msg = '<p class="bad">Failed to load: ' + esc(e.message) + '</p>';
      $('#launcher-grid-tools').innerHTML = msg;
      $('#launcher-grid-apps').innerHTML = msg;
    }
    loading = false;
  }

  // 10 s poll while Launcher is visible; pause when the tab is hidden —
  // same pattern as simple.js.
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (PM.currentMode() === 'launcher' && !document.hidden) loadLauncher();
    }, 10000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (PM.currentMode() === 'launcher') { loadLauncher(); startPolling(); }
  });

  PM.loadLauncherView = function () { loadLauncher(); startPolling(); };
})();
