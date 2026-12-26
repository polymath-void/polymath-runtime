// launcher.js — Launcher widget, used by BOTH views (Simple §3.2.3 and
// Advanced → Maintenance, same widget). Owns: GET /api/launcher/apps list,
// Launch button + "window opens on the laptop" messaging, job-finish →
// "I saw the window" button → POST /api/launcher/:project/seen, and the
// pre-Phase 2/3 honest "not ready yet" state. If the API 409s, the widget
// shows the 409 detail string VERBATIM — it never invents its own reason.
// Only talks to other files through window.PM.
'use strict';

(function () {
  const PM = window.PM;
  const esc = PM.esc;
  const api = PM.api;

  // Pre-Phase 2/3 honest state — never an empty list, never a dead button.
  const NOT_READY = 'Desktop apps are not ready yet — Phase 2/3 hasn\u2019t landed.';
  let renderToken = 0;

  // Renders into mount (a .launcher div in Simple and/or Maintenance).
  // Safe to call on every view load; a newer call cancels an older render.
  PM.renderLauncher = async function (mount) {
    if (!mount) return;
    const token = ++renderToken;
    mount.innerHTML = '<p class="note">Checking desktop apps…</p>';
    let data;
    try {
      data = await api('/api/launcher/apps');
    } catch (e) {
      if (token !== renderToken) return;
      if (e.status === 409) {
        // Gated by design (§2.6): show the server's reason verbatim.
        mount.innerHTML = '<p>' + esc(e.detail || e.message) + '</p>';
      } else if (e.status === 404) {
        mount.innerHTML = '<p>' + esc(NOT_READY) + ' <span class="note">(launcher API not available yet — backend pending).</span></p>';
      } else {
        mount.innerHTML = '<p>' + esc(NOT_READY) + ' <span class="note">(' + esc(e.message) + ')</span></p>';
      }
      return;
    }
    if (token !== renderToken) return;
    const apps = (data && data.apps) || [];
    if (apps.length === 0) {
      mount.innerHTML = '<p>' + esc(NOT_READY) + '</p>';
      return;
    }
    mount.innerHTML = apps.map((a) => {
      const name = a.project || a.name;
      if (a.launchable) {
        return `<div class="launcher-app" data-launcher="${esc(name)}">
          <span class="launcher-app-icon" aria-hidden="true">${esc(String(name).replace(/[^a-z0-9]/gi, '').slice(0, 2) || 'P')}</span>
          <span class="app-name">${esc(name)}</span>
          <button class="btn-big primary" data-launch="${esc(name)}">Launch</button>
          <p class="launcher-msg" data-msg="${esc(name)}" hidden></p>
          <button class="btn-big" data-seen="${esc(name)}" hidden>I saw the window</button>
        </div>`;
      }
      return `<div class="launcher-app" data-launcher="${esc(name)}">
        <span class="launcher-app-icon" aria-hidden="true">${esc(String(name).replace(/[^a-z0-9]/gi, '').slice(0, 2) || 'P')}</span>
        <span class="app-name">${esc(name)}</span>
        <p class="note">${esc(a.reason || NOT_READY)}</p>
      </div>`;
    }).join('');
    mount.querySelectorAll('[data-launch]').forEach((b) => b.addEventListener('click', () => launchApp(b, mount)));
  };

  async function launchApp(btn, mount) {
    const name = btn.dataset.launch;
    const appEl = mount.querySelector(`[data-launcher="${CSS.escape(name)}"]`);
    const msgEl = appEl.querySelector('[data-msg]');
    const seenBtn = appEl.querySelector('[data-seen]');
    btn.disabled = true; btn.textContent = 'Launching…';
    msgEl.hidden = false;
    msgEl.textContent = 'Launching… the window opens on the laptop screen, not here.';
    seenBtn.hidden = true;
    let jobId = null;
    try {
      const d = await api('/api/launcher/' + encodeURIComponent(name) + '/run', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      jobId = d.job && d.job.id;
      if (d.window && d.window.opens_on) msgEl.textContent = 'Launching… the window opens on the ' + d.window.opens_on + ', not here.';
    } catch (e) {
      // ERROR HANDLING (polish): structured error card with Retry —
      // never a bare 409 detail string.
      if (PM.showApiError) PM.showApiError(msgEl, e, { retry: () => launchApp(btn, mount) });
      else msgEl.textContent = e.detail || e.message;
      btn.disabled = false; btn.textContent = 'Launch';
      return;
    }
    if (!jobId) {
      msgEl.textContent = 'Launched — check the laptop screen.';
      seenBtn.hidden = false;
      wireSeen(seenBtn, name, msgEl, null);
      btn.disabled = false; btn.textContent = 'Launch';
      return;
    }
    PM.pollJob(jobId, async (job) => {
      if (job.status === 'done' || job.status === 'succeeded') {
        msgEl.textContent = 'Launched — check the laptop screen. If the window is there, tap below.';
        seenBtn.hidden = false;
        wireSeen(seenBtn, name, msgEl, jobId);
      } else if (PM.showError) {
        // ERROR HANDLING (polish): structured job failure + Retry.
        PM.showError(msgEl, job.error || { error: 'Launch did not finish cleanly', reason: (await PM.lastJobLine(jobId)) || 'See Live logs.', retryable: true, action: { type: 'retry', label: 'Retry' } }, { retry: () => launchApp(btn, mount) });
      } else {
        const last = await PM.lastJobLine(jobId);
        msgEl.textContent = 'Launch did not finish cleanly' + (last ? ' — last log line: ' + last : ' — see Live logs.');
      }
      btn.disabled = false; btn.textContent = 'Launch';
    });
  }

  function wireSeen(btn, name, msgEl, jobId) {
    btn.onclick = async () => {
      btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const d = await api('/api/launcher/' + encodeURIComponent(name) + '/seen', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seen: true }),
        });
        msgEl.textContent = 'Noted — window seen at ' + (d.seen_at || 'just now') + '.';
        btn.hidden = true;
      } catch (e) {
        msgEl.textContent = e.detail || e.message;
        btn.disabled = false; btn.textContent = 'I saw the window';
      }
    };
  }
})();
