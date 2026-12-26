// simple.js — Simple view only (the default view). Owns: app cards with the
// Start/Stop/Restart button state machine, Logs one-tap view, Open-app link
// builder (location.hostname + port — never 127.0.0.1), Resources numbers,
// Problems (high issues only), Running-jobs list, 10 s poll while visible +
// pause on visibilitychange. Never touches the YAML editor or Advanced tabs.
// Communicates only through window.PM.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const $$ = PM.$$;
  const esc = PM.esc;
  const api = PM.api;
  const fmtBytes = PM.fmtBytes;

  let pollTimer = null;
  let loading = false;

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

  function firstPort(p) {
    const ports = (p.config && p.config.ports) || [];
    const pub = ports.find((x) => x.publish !== false) || ports[0];
    return pub ? (pub.host || pub.container) : null;
  }

  function runContainerName(p) {
    const c = (p.containers || [])[0];
    return (c && (c.name || c.id)) || (p.name + '-run');
  }

  function openAppUrl(p) {
    const port = firstPort(p);
    if (!port) return null;
    // The phone reaches the laptop over the tailnet; 127.0.0.1 would
    // point at the phone itself — never use it in a link.
    return 'http://' + location.hostname + ':' + port + '/';
  }

  async function loadSimple() {
    if (loading) return;
    loading = true;
    try {
      const status = await PM.loadEngineLine();
      const eng = status && status.engine;
      const engOk = !!(eng && eng.nerdctl_ok && eng.containerd_running);
      $('#simple-engine').innerHTML = engOk
        ? '<strong>Engine: running</strong> <span class="note">nerdctl ' + esc(eng.client_version || '?') + ' / ' + esc(eng.server_version || '?') + '</span>'
        // ERROR HANDLING (polish): the banner at the top of the page has
        // the Restart engine button — this card no longer claims the
        // page cannot start it.
        : '<strong>Engine: DOWN — nothing will start</strong> <span class="note">Use the Restart engine button in the red banner at the top of the page.</span>';
      $('#simple-engine').className = 'engine-card ' + (engOk ? 'ok' : 'bad');

      const issues = await api('/api/issues').catch(() => ({ issues: [] }));
      const high = (issues.issues || []).filter((i) => i.severity === 'high');

      const pr = await api('/api/projects');
      const projects = pr.projects || [];

      // ERROR HANDLING (polish): last failed job per project, for the
      // persistent error card (Retry + View logs) on the app card. The
      // card survives reloads until a later job succeeds.
      const allJobs = await api('/api/jobs').catch(() => ({ jobs: [] }));
      const lastFail = {};
      for (const j of (allJobs.jobs || [])) {
        if (j.status !== 'failed') continue;
        const pname = (j.params && j.params.project) || null;
        if (pname && !lastFail[pname]) lastFail[pname] = j;
      }

      // Install records (GET /api/installs) tell us what kind each app
      // is — gui / cli / server — so the card shows the right Open
      // control (design §1.3). Absent route / no record: existing
      // behaviour, nothing faked.
      const inst = await api('/api/installs').catch(() => ({ installs: [] }));
      const installKind = {};
      (inst.installs || []).forEach((x) => { if (x.id) installKind[x.id] = x.kind; });

      $('#simple-apps').innerHTML = projects.length === 0
        ? '<p>No apps registered yet. Register one in Advanced → Configuration.</p>'
        : projects.map((p) => {
          const st = projectState(p, high);
          const running = st.badge === 'LIVE' || st.badge === 'RUNNING';
          const port = firstPort(p);
          const live = p.health && p.health.live;
          const kind = installKind[p.name] || null;
          // CLI tools get NO Open button, ever (design §1.3) — even if
          // a port is declared. GUI apps get "Open screen" (Desktop
          // view, /xpra/) once running; servers keep the Open app link.
          const openUrl = (live && kind !== 'cli') ? openAppUrl(p) : null;
          const openScreen = kind === 'gui' && running;
          return `<div class="app-card is-${st.cls}" data-project="${esc(p.name)}">
            <div class="app-card-head"><span class="app-icon" aria-hidden="true">${esc(p.name.replace(/[^a-z0-9]/gi, '').slice(0, 2) || 'P')}</span><span class="app-name">${esc(p.name)}</span>
            <span class="status-badge ${st.cls}">${st.badge}</span></div>
            <p class="app-line">${esc(st.line)}</p>
            <div class="app-buttons">
              <button class="btn-big primary" data-act="run" data-project="${esc(p.name)}" ${running ? 'disabled' : ''}>Start</button>
              <button class="btn-big" data-act="stop" data-project="${esc(p.name)}" ${running ? '' : 'disabled'}>Stop</button>
              <button class="btn-big" data-act="restart" data-project="${esc(p.name)}" ${running ? '' : 'disabled'}>Restart</button>
            </div>
            <p class="app-error" data-error="${esc(p.name)}" hidden></p>
            <div data-errbox="${esc(p.name)}"></div>
            <div class="row">
              <button class="btn-big" data-logs="${esc(p.name)}">Logs</button>
              ${openUrl ? `<a class="btn-big btn-link" href="${esc(openUrl)}" target="_blank" rel="noopener">Open app</a>` : ''}
              ${openScreen ? `<button class="btn-big" data-openscreen="${esc(p.name)}">Open screen</button>` : ''}
            </div>
            ${kind === 'cli' ? '<p class="note">CLI tool — no Open button. Run it from the Terminal app.</p>' : ''}
            ${kind === 'gui' && !running ? '<p class="note">Start it, then Open screen appears.</p>' : ''}
            ${port && !live && kind !== 'cli' ? '<p class="note">Port ' + esc(port) + ' — Open app appears once the health probe is live.</p>' : ''}
          </div>`;
        }).join('');
      wireAppButtons();

      // ERROR HANDLING (polish): render the persistent failure card on
      // each app whose last job failed — plain words + Retry + View logs.
      for (const p of projects) {
        const fail = lastFail[p.name];
        if (!fail) continue;
        const box = document.querySelector('[data-errbox="' + CSS.escape(p.name) + '"]');
        if (!box) continue;
        const shape = fail.error || { error: 'Did not finish', reason: fail.result || 'The job did not finish cleanly.', retryable: true, action: { type: 'retry', label: 'Retry' } };
        PM.showError(box, shape, {
          retry: async () => {
            try {
              const d = await api('/api/jobs/' + encodeURIComponent(fail.id) + '/retry', { method: 'POST' });
              box.hidden = true;
              PM.pollJob(d.job.id, () => loadSimple());
            } catch (e) { PM.showApiError(box, e, { viewLogs: () => showLogs(p.name) }); }
          },
          viewLogs: () => showLogs(p.name),
        });
      }

      // Resources — three glanceable numbers, no charts.
      if (status) {
        $('#simple-resources').innerHTML = [
          ['Disk', (status.disk.used_percent ?? '—') + '% used · ' + fmtBytes(status.disk.avail_bytes) + ' free'],
          ['RAM available', fmtBytes(status.mem.available_bytes)],
          ['Dashboard RAM', status.dashboard_rss_mb != null ? status.dashboard_rss_mb + ' MB (target < 100)' : '—'],
        ].map(([k, v]) => `<div class="card"><div class="card-k">${esc(k)}</div><div class="card-v">${esc(v)}</div></div>`).join('');
      }

      // Problems — high severity only, in plain words.
      $('#simple-problems').innerHTML = high.length === 0
        ? '<p>No problems.</p>'
        : high.map((i) => `<div class="issue high"><strong>${esc(i.title)}</strong><br>${esc(i.detail)}</div>`).join('') +
          '<p class="note">Medium and low issues live in Advanced → Issues.</p>';

      // Running jobs only — finished jobs live in Advanced → Live logs.
      const running = (allJobs.jobs || []).filter((j) => j.status === 'queued' || j.status === 'running');
      $('#simple-jobs').innerHTML = running.length === 0
        ? '<p>No jobs running.</p>'
        : running.map((j) => `<div class="card"><div class="card-k">${esc(j.type)} · ${esc(j.status)}</div><div class="card-v">${esc(j.label || j.id)}</div></div>`).join('');

      if (PM.renderLauncher) PM.renderLauncher($('#launcher-simple'));
      if (PM.loadInstall) PM.loadInstall();
    } catch (e) {
      $('#simple-apps').innerHTML = '<p class="bad">Failed to load: ' + esc(e.message) + '</p>';
    }
    loading = false;
  }

  // Start/Stop/Restart state machine: disable the tapped button while its
  // job runs, poll the job, then re-load the card. A failed job shows the
  // last log line on the card in plain words — never a bare "failed".
  function wireAppButtons() {
    $$('#simple-apps [data-act]').forEach((b) => b.addEventListener('click', async () => {
      const name = b.dataset.project;
      const act = b.dataset.act; // run | stop | restart
      const verb = act === 'run' ? 'Starting' : act === 'stop' ? 'Stopping' : 'Restarting';
      const card = b.closest('.app-card');
      const errEl = card.querySelector('[data-error]');
      errEl.hidden = true; errEl.textContent = '';
      const original = b.textContent;
      b.disabled = true; b.textContent = verb + '…';
      card.querySelectorAll('[data-act]').forEach((x) => { if (x !== b) x.disabled = true; });
      let jobId = null;
      try {
        const d = await api('/api/projects/' + encodeURIComponent(name) + '/' + act, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        jobId = d.job && d.job.id;
      } catch (e) {
        // ERROR HANDLING (polish): structured error card on the card
        // itself — Retry re-taps the same action, Install opens the
        // Install screen when the app is not registered. No reload here:
        // it would wipe the card before the owner can read it (the 10 s
        // poll refreshes the card state anyway).
        if (PM.showApiError) PM.showApiError(errEl, e, { retry: () => b.click(), viewLogs: () => showLogs(name) });
        else { errEl.textContent = e.detail || e.message; errEl.hidden = false; }
        b.disabled = false; b.textContent = original;
        card.querySelectorAll('[data-act]').forEach((x) => { x.disabled = false; });
        return;
      }
      if (!jobId) { b.disabled = false; b.textContent = original; loadSimple(); return; }
      PM.pollJob(jobId, async (job) => {
        // ERROR HANDLING (polish): a failed job reloads the card, and the
        // persistent failure card (from /api/jobs, rendered in loadSimple)
        // shows the plain-words reason + Retry + View logs.
        loadSimple();
      });
    }));
    $$('#simple-apps [data-logs]').forEach((b) => b.addEventListener('click', () => showLogs(b.dataset.logs)));
    // GUI apps: "Open screen" switches to the Desktop view, where the
    // window lives on the shared Xpra screen (design §1.3).
    $$('#simple-apps [data-openscreen]').forEach((b) => b.addEventListener('click', () => PM.showMode('desktop')));
  }

  // Logs one-tap view: opens the per-container logs viewer (Live logs
  // tab) for the project's run container — live tail, scrollback,
  // search and download live there.
  async function showLogs(projectName) {
    try {
      const pr = await api('/api/projects');
      const p = (pr.projects || []).find((x) => x.name === projectName);
      const cname = p ? runContainerName(p) : projectName + '-run';
      if (PM.openContainerLogs) PM.openContainerLogs(cname);
    } catch (e) {
      alert('Could not open logs: ' + e.message);
    }
  }
  $('#simple-logclose').addEventListener('click', () => { $('#simple-logpanel').hidden = true; });

  // 10 s poll while Simple is visible; pause when the tab is hidden.
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (PM.currentMode() === 'simple' && !document.hidden) loadSimple();
    }, 10000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (PM.currentMode() === 'simple') { loadSimple(); startPolling(); }
  });

  PM.loadSimple = function () { loadSimple(); startPolling(); };
})();
