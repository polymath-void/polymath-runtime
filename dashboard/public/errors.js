// errors.js — shared error display (ERROR HANDLING polish, 2026-12-26).
// One helper for every view: a structured API error becomes a plain-words
// card with a recovery action. Never a raw status, never a silent failure.
// Shape (server: dashboard/server.mjs, "ERROR HANDLING (polish)"):
///   { ok:false, error, reason, retryable, action:{ type, label, ... } }
// Action types: retry | view-logs | restart-engine | install | none.
// The engine-down banner lives here too: visible on every view while the
// engine is down, with a Restart engine button that really restarts it.
// Communicates only through window.PM. Loaded before app.js.
'use strict';

(function () {
  // errors.js loads BEFORE app.js, so window.PM may not exist yet and
  // PM.api/PM.esc are not defined at load time. Create the namespace
  // if needed and resolve helpers lazily inside each function.
  window.PM = window.PM || {};
  const PM = window.PM;
  const api = (...args) => PM.api(...args);

  // Normalize anything throwable into the structured shape.
  PM.errShape = function (e) {
    const b = (e && e.body) || {};
    return {
      error: b.error || (e && e.message) || 'Something went wrong',
      reason: b.reason || b.detail || '',
      retryable: b.retryable !== undefined ? !!b.retryable : true,
      action: b.action || null,
      status: (e && e.status) || null,
      detail: b.detail || null,
      container: b.container || null,
    };
  };

  // Default recovery: open the Install screen (Simple view, #view-install).
  // The self-service install flow lives there (install.js); the button
  // opens it and scrolls to it — it does not pretend to install anything.
  PM.goInstall = function () {
    try { history.replaceState(null, '', '#install'); } catch { /* no history */ }
    if (PM.showMode) PM.showMode('simple');
    setTimeout(() => {
      const el = document.getElementById('view-install');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  };

  // Default recovery: restart the engine via the server route, then
  // re-check the banner + engine line + Simple view. Returns true when
  // the engine answered afterwards.
  PM.restartEngine = async function () {
    try {
      await api('/api/engine/restart', { method: 'POST' });
    } catch (e) {
      return false;
    }
    if (PM.checkEngineBanner) await PM.checkEngineBanner();
    if (PM.loadEngineLine) PM.loadEngineLine();
    if (PM.currentMode && PM.currentMode() === 'simple' && PM.loadSimple) PM.loadSimple();
    return true;
  };

  // Build the error card element.
  // opts: { retry: fn, viewLogs: fn, install: fn, restartEngine: fn }
  // A button is rendered only when its handler exists (or the default
  // for that action type exists): no dead buttons, ever.
  PM.errBox = function (shape, opts) {
    opts = opts || {};
    const box = document.createElement('div');
    box.className = 'err-box';
    box.setAttribute('role', 'alert');
    const title = document.createElement('strong');
    title.className = 'err-title';
    title.textContent = '! ' + (shape.error || 'Something went wrong');
    box.appendChild(title);
    if (shape.reason) {
      const p = document.createElement('p');
      p.className = 'err-reason';
      p.textContent = shape.reason;
      box.appendChild(p);
    }
    if (shape.detail && shape.detail !== shape.reason) {
      const d = document.createElement('p');
      d.className = 'err-detail';
      d.textContent = shape.detail;
      box.appendChild(d);
    }
    const actions = document.createElement('div');
    actions.className = 'err-actions';
    let any = false;
    const addBtn = (label, fn, primary) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn-big' + (primary ? ' primary' : '');
      b.textContent = label;
      b.addEventListener('click', fn);
      actions.appendChild(b);
      any = true;
    };
    const act = shape.action || {};
    if (shape.retryable && typeof opts.retry === 'function') addBtn('Retry', opts.retry, true);
    if (act.type === 'restart-engine') {
      addBtn(act.label || 'Restart engine', opts.restartEngine || (async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = 'Restarting…';
        const ok = await PM.restartEngine();
        if (!ok) {
          btn.disabled = false; btn.textContent = act.label || 'Restart engine';
          const p = box.querySelector('.err-reason');
          if (p) p.textContent = 'The restart did not bring the engine back — check the engine log, then try again.';
        }
      }), true);
    }
    if (act.type === 'install') addBtn(act.label || 'Install app', opts.install || PM.goInstall, true);
    if (typeof opts.viewLogs === 'function') {
      addBtn('View logs', opts.viewLogs, false);
    } else if (act.type === 'view-logs' && shape.container && PM.openContainerLogs) {
      addBtn(act.label || 'View logs', () => PM.openContainerLogs(shape.container), false);
    }
    if (any) box.appendChild(actions);
    return box;
  };

  // Render a structured error into el (any container element).
  PM.showError = function (el, shape, opts) {
    if (!el) return;
    el.innerHTML = '';
    el.appendChild(PM.errBox(shape, opts));
    el.hidden = false;
  };

  // Render a thrown api() error into el.
  PM.showApiError = function (el, e, opts) {
    PM.showError(el, PM.errShape(e), opts);
  };

  // ---- engine-down banner (every view) ----
  // Visible whenever /api/status says the engine is down (or unreachable).
  // The Restart engine button POSTs /api/engine/restart and re-checks;
  // "View engine log" opens Advanced → Live logs at the engine log.
  PM.checkEngineBanner = async function () {
    const banner = document.getElementById('engine-banner');
    if (!banner) return;
    let down = false;
    let note = '';
    try {
      const s = await api('/api/status');
      const eng = s.engine || {};
      down = !(eng.nerdctl_ok && eng.containerd_running);
      if (down) note = eng.nerdctl_ok ? 'containerd is not running.' : 'nerdctl cannot reach containerd.';
    } catch (e) {
      down = true;
      note = 'The dashboard cannot reach the engine status endpoint.';
    }
    if (!down) { banner.hidden = true; banner.innerHTML = ''; return; }
    banner.hidden = false;
    banner.className = 'engine-banner';
    banner.innerHTML = '';
    const strong = document.createElement('strong');
    strong.textContent = 'Engine is down. ';
    const txt = document.createElement('span');
    txt.textContent = note + ' Nothing can start until it is back.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-big primary';
    btn.textContent = 'Restart engine';
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Restarting…';
      const ok = await PM.restartEngine();
      if (!ok) {
        btn.disabled = false; btn.textContent = 'Restart engine';
        txt.textContent = 'The restart did not bring the engine back — check the engine log, then try again.';
      }
    });
    const logBtn = document.createElement('button');
    logBtn.type = 'button';
    logBtn.className = 'btn-big';
    logBtn.textContent = 'View engine log';
    logBtn.addEventListener('click', () => {
      if (PM.showMode) PM.showMode('advanced');
      const tab = document.querySelector('#tabs .tab[data-view="logs"]');
      if (tab) tab.click();
      setTimeout(() => {
        const el = document.getElementById('engine-logview');
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 150);
    });
    banner.append(strong, txt, btn, logBtn);
  };

  let bannerTimer = null;
  PM.initEngineBanner = function () {
    if (bannerTimer) return;
    PM.checkEngineBanner();
    bannerTimer = setInterval(() => { if (!document.hidden) PM.checkEngineBanner(); }, 15000);
  };

  document.addEventListener('DOMContentLoaded', () => { PM.initEngineBanner(); });
})();
