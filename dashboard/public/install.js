// install.js — the Install screen in the Simple view (self-service-install
// design §1, §5.5). Owns: the four method cards + forms, the GitHub
// detect → confirm flow, the Popular one-tap row, and the progress card
// (live steps + log while an app-install job runs, green on success, red
// with the real cause on failure). Exposes PM.loadInstall().
// Communicates only through window.PM. Never touches server.mjs, the
// laptop, or any other view's files. No new dependencies.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const $$ = PM.$$;
  const esc = PM.esc;
  const api = PM.api;
  const fmtBytes = PM.fmtBytes;

  // .deb upload limit (design §7.3): 500 MB, enforced in the UI before
  // any byte is uploaded, and again server-side.
  const MAX_DEB_BYTES = 500 * 1024 * 1024;
  const DEB_LIMIT_TEXT = '500 MB';

  let wired = false;
  let catalogLoaded = false;

  // The install currently in flight (or just finished), kept at module
  // level so the progress card survives a Simple-view reload / poll.
  // { jobId, appName, method, kind, status, steps, currentStep,
  //   logLines, error, submit: { endpoint, body } }
  let current = null;
  let pollTimer = null;
  let sse = null;

  // ---- small helpers ----

  function showErr(sel, msg) {
    const el = $(sel);
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
  }
  function hideErr(sel) {
    const el = $(sel);
    if (!el) return;
    el.hidden = true;
    el.textContent = '';
  }
  // Server error text, plain words: envelope error + detail when present.
  function serverErrText(e) {
    return (e.detail ? e.message + ' ' + e.detail : e.message) || 'Install failed.';
  }

  // Kind picker: three buttons, single-select, none selected by default.
  // scope is 'github' | 'apt' | 'deb'. Returns 'gui' | 'cli' | 'server' | null.
  function kindValue(scope) {
    const btn = document.querySelector('[data-kind-pick="' + scope + '"] [data-kind].active');
    return btn ? btn.dataset.kind : null;
  }
  function setKind(scope, kind) {
    $$('[data-kind-pick="' + scope + '"] [data-kind]').forEach((b) => {
      b.classList.toggle('active', b.dataset.kind === kind);
    });
    // The GitHub form only asks for a port when the app opens a web page.
    if (scope === 'github') {
      const wrap = $('#install-github-port-wrap');
      if (wrap) wrap.hidden = kind !== 'server';
    }
  }

  // Open one method's form in place; the other cards stay visible so the
  // user can switch methods without going back (design §1.2).
  function toggleForm(method) {
    const form = document.querySelector('[data-install-form="' + method + '"]');
    if (!form) return;
    form.hidden = !form.hidden;
    if (!form.hidden) form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function openForm(method) {
    const form = document.querySelector('[data-install-form="' + method + '"]');
    if (!form) return;
    form.hidden = false;
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---- progress card ----

  function stopWatching() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (sse) { try { sse.close(); } catch { /* already closed */ } sse = null; }
  }

  function stepLine(s, i, total) {
    const mark = s.status === 'done' ? 'done'
      : s.status === 'running' ? 'running…'
      : s.status === 'failed' ? 'failed'
      : 'waiting';
    return '<li class="install-step ' + esc(s.status || 'queued') + '"><span class="install-step-n">' +
      (i + 1) + '/' + total + '</span> ' + esc(s.name || ('Step ' + (i + 1))) +
      ' <span class="install-step-state">' + esc(mark) + '</span></li>';
  }

  function renderProgress() {
    const box = $('#install-progress');
    if (!box) return;
    if (!current) { box.innerHTML = ''; return; }
    const c = current;
    const steps = c.steps || [];
    const doneCount = steps.filter((s) => s.status === 'done').length;
    const head = c.status === 'succeeded' || c.status === 'done'
      ? '<strong>' + esc(c.appName) + ' is ready.</strong>'
      : (c.status === 'failed' || c.status === 'error' || c.status === 'cancelled')
        ? '<strong>' + esc(c.appName) + ' did not install.</strong>'
        : '<strong>Installing ' + esc(c.appName) + '…</strong>' +
          (c.status === 'queued' ? ' <span class="note">Waiting — another install is ahead of you.</span>' : '');
    const stepHtml = steps.length
      ? '<ol class="install-steps">' + steps.map((s, i) => stepLine(s, i, steps.length)).join('') + '</ol>' +
        '<p class="note">Step ' + doneCount + ' of ' + steps.length +
        (c.currentStep ? ' — ' + esc(c.currentStep) : '') + '</p>'
      : '<p class="note">' + esc(c.currentStep || 'Starting…') + '</p>';
    const logTail = (c.logLines || []).slice(-12).join('\n');
    const logHtml = logTail
      ? '<pre class="logview install-log">' + esc(logTail) + '</pre>'
      : '';
    let foot = '';
    if (c.status === 'running' || c.status === 'queued') {
      foot = '<div class="row">' +
        (c.status === 'queued'
          ? '<button type="button" class="btn-big" id="install-cancel">Cancel</button>'
          : '<button type="button" class="btn-big" disabled title="A running build cannot be half-cancelled.">Cancel</button>' +
            '<span class="note">A running build can\u2019t be half-cancelled — let it finish.</span>') +
        '</div>';
    } else if (c.status === 'succeeded' || c.status === 'done') {
      foot = '<p class="note">' + (c.kind === 'gui'
        ? 'Open it from the Desktop view — it is also in My apps below.'
        : c.kind === 'server'
          ? 'It is in My apps below — tap Open app once it is running.'
          : 'It is in My apps below. CLI tools have no Open button — run them from the Terminal app.') +
        '</p><div class="row"><button type="button" class="btn-big" id="install-progress-dismiss">Done</button></div>';
    } else {
      foot = '<p class="install-error">' + esc(c.error || 'The install failed. See the log for the cause.') + '</p>' +
        '<div class="row"><button type="button" class="btn-big primary" id="install-retry">Try again</button>' +
        '<button type="button" class="btn-big" id="install-full-log">See full log</button></div>';
    }
    const cls = c.status === 'succeeded' || c.status === 'done' ? 'install-progress ok'
      : (c.status === 'failed' || c.status === 'error' || c.status === 'cancelled') ? 'install-progress bad'
      : 'install-progress';
    box.innerHTML = '<div class="' + cls + '">' + head + stepHtml + logHtml + foot + '</div>';
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const cancelBtn = $('#install-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', cancelCurrent);
    const dismissBtn = $('#install-progress-dismiss');
    if (dismissBtn) dismissBtn.addEventListener('click', () => { current = null; renderProgress(); });
    const retryBtn = $('#install-retry');
    if (retryBtn) retryBtn.addEventListener('click', retryCurrent);
    const logBtn = $('#install-full-log');
    if (logBtn) logBtn.addEventListener('click', showFullLog);
    const logView = box.querySelector('.install-log');
    if (logView) logView.scrollTop = logView.scrollHeight;
  }

  async function cancelCurrent() {
    if (!current || !current.jobId) return;
    try {
      await api('/api/jobs/' + encodeURIComponent(current.jobId) + '/cancel', { method: 'POST' });
    } catch (e) {
      showErr('#install-progress .install-error', 'Could not cancel: ' + e.message);
      return;
    }
    stopWatching();
    current.status = 'cancelled';
    current.error = 'Cancelled before it started.';
    renderProgress();
  }

  async function retryCurrent() {
    if (!current || !current.submit) return;
    const s = current.submit;
    try {
      const d = await api(s.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(s.body),
      });
      startJob(d.job && d.job.id, current.appName, current.method, current.kind, s);
    } catch (e) {
      current.status = 'failed';
      current.error = serverErrText(e);
      renderProgress();
    }
  }

  function showFullLog() {
    if (!current || !current.jobId) return;
    const jobId = current.jobId;
    PM.showMode('advanced');
    const tab = document.querySelector('#tabs .tab[data-view="logs"]');
    if (tab) tab.click();
    if (PM.streamJob) PM.streamJob(jobId);
  }

  function watchJob(jobId) {
    stopWatching();
    // Live log lines over the same SSE stream as Live logs (design §1.2).
    // The SSE stream is the ONLY log source: the 2 s poll below updates
    // steps/status only. Mixing the two double-counts lines (the poll's
    // snapshot and the stream's replay overlap), so the poll never
    // touches logLines. A reconnect replay is deduped by skipping a
    // line identical to the last one already shown.
    try {
      sse = new EventSource('/api/jobs/' + encodeURIComponent(jobId) + '/stream');
      sse.onmessage = (ev) => {
        if (!current) return;
        let line;
        try {
          const d = JSON.parse(ev.data);
          line = d.line != null ? String(d.line) : String(ev.data);
        } catch { line = String(ev.data); }
        const tail = current.logLines[current.logLines.length - 1];
        if (line !== tail) current.logLines.push(line);
        if (current.logLines.length > 200) current.logLines.splice(0, current.logLines.length - 200);
        renderProgress();
      };
      sse.addEventListener('done', () => { if (sse) { sse.close(); sse = null; } });
      sse.onerror = () => { /* poll below keeps steps fresh; SSE reconnects on its own */ };
    } catch { /* SSE unavailable — the poll below still shows steps + log tail */ }
    // Steps + terminal state, every 2 s (same shape as the job object
    // the job list already shows).
    pollTimer = setInterval(async () => {
      if (!current) { stopWatching(); return; }
      try {
        const d = await api('/api/jobs/' + encodeURIComponent(jobId));
        const j = d.job || d;
        applyJobState(j);
      } catch { /* keep the last rendered state; next tick retries */ }
    }, 2000);
  }

  function applyJobState(j) {
    if (!current) return;
    if (j.steps) current.steps = j.steps;
    if (j.current_step) current.currentStep = j.current_step;
    // Steps + status only — the log comes from the SSE stream (see
    // watchJob); merging the poll's log snapshot here double-counts
    // lines the stream already delivered.
    const terminal = ['done', 'succeeded', 'failed', 'error', 'cancelled'].includes(j.status);
    current.status = j.status || current.status;
    if (terminal) {
      stopWatching();
      if (j.status === 'done' || j.status === 'succeeded') {
        current.status = 'succeeded';
        renderProgress();
        // The new app appears in My apps + Launcher WITHOUT a manual
        // refresh — re-load Simple (design §1.2).
        if (PM.loadSimple) PM.loadSimple();
      } else {
        current.status = 'failed';
        current.error = (j.result ? j.result + '. ' : '') +
          (current.logLines.length ? 'Last log line: ' + current.logLines[current.logLines.length - 1] : 'The job did not finish cleanly — see the full log.');
        renderProgress();
      }
    } else {
      renderProgress();
    }
  }

  // Begin watching a job the server just returned. `submit` is kept so
  // "Try again" can re-run the exact same install.
  function startJob(jobId, appName, method, kind, submit) {
    if (!jobId) return;
    current = {
      jobId, appName, method, kind,
      status: 'queued', steps: [], currentStep: 'Queued…',
      logLines: [], error: null, submit,
    };
    renderProgress();
    watchJob(jobId);
  }

  // Submit an install request; on success start watching its job, on a
  // fast 400 show the server's named error in the form (no job started).
  async function submitInstall(appName, method, kind, endpoint, body, errSel) {
    hideErr(errSel);
    let d;
    try {
      d = await api(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      showErr(errSel, serverErrText(e));
      return;
    }
    const jobId = d.job && d.job.id;
    if (!jobId) {
      showErr(errSel, 'The server answered but gave no job to watch — nothing was installed.');
      return;
    }
    startJob(jobId, appName, method, kind, { endpoint, body });
  }

  // ---- GitHub: detect → confirm → install ----

  let detection = null; // last detection reply, {id, owner, repo, ...}

  function renderDetection(det) {
    detection = det;
    const box = $('#install-github-detect-result');
    const goBtn = $('#install-github-go');
    const kindPick = $('#install-github-kind-pick');
    if (!box) return;
    if (det.unsupported_reason || !det.build) {
      box.innerHTML = '<div class="install-refusal"><strong>I could not tell how to build this.</strong><br>' +
        esc(det.unsupported_reason || 'No supported build signal found.') + '<br>' +
        '<span class="note">Found: ' + esc((det.signals || []).join(', ') || 'nothing recognisable') +
        '. I can build: Dockerfile, Node (package.json + lockfile), Rust (Cargo.toml).</span></div>';
      if (goBtn) goBtn.disabled = true;
      if (kindPick) kindPick.hidden = true;
      return;
    }
    const kindWord = det.kind === 'gui' ? 'Opens a window'
      : det.kind === 'cli' ? 'Command-line tool'
      : det.kind === 'server' ? 'Opens a web page' : 'Not sure yet';
    box.innerHTML = '<div class="install-confirm"><strong>' + esc(det.owner + '/' + det.repo) + '</strong><br>' +
      'Type: ' + esc(kindWord) +
      (det.kind_source ? ' <span class="note">(found: ' + esc(det.kind_source) + ')</span>' : '') + '<br>' +
      'Build: ' + esc(det.build) +
      (det.from_line ? ' <span class="note">(' + esc(det.from_line) + ')</span>' : '') + '<br>' +
      'Run: ' + esc(det.run_command || '—') +
      (det.port ? ' · port ' + esc(det.port) : '') + '</div>';
    if (det.kind) {
      setKind('github', det.kind);
      if (kindPick) kindPick.hidden = true;
      if (goBtn) goBtn.disabled = false;
    } else {
      if (kindPick) kindPick.hidden = false;
      if (goBtn) goBtn.disabled = true; // enabled once the user picks a kind
    }
  }

  async function detectGithub() {
    const url = ($('#install-github-url').value || '').trim();
    hideErr('#install-github-error');
    $('#install-github-detect-result').innerHTML = '';
    $('#install-github-go').disabled = true;
    detection = null;
    if (!/^https?:\/\/(www\.)?github\.com\/[^/\s]+\/[^/\s]+/.test(url) &&
        !/^github\.com\/[^/\s]+\/[^/\s]+/.test(url)) {
      showErr('#install-github-error', 'That is not a GitHub repo link — paste the repo\u2019s main page link.');
      return;
    }
    const btn = $('#install-github-detect');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      const d = await api('/api/install/github/detect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo_url: url }),
      });
      renderDetection(d.detection);
    } catch (e) {
      showErr('#install-github-error', serverErrText(e));
    }
    btn.disabled = false;
    btn.textContent = 'Check repo';
  }

  async function installGithub() {
    if (!detection) return;
    const kind = detection.kind || kindValue('github');
    if (!kind) {
      showErr('#install-github-error', 'Pick what kind of app this is first — window, terminal, or web page.');
      return;
    }
    const body = { detection_id: detection.id, kind };
    if (detection.run_command) body.run_command = detection.run_command;
    if (kind === 'server') {
      const port = Number($('#install-github-port').value) || detection.port || null;
      if (port) body.port = port;
    }
    await submitInstall(detection.repo, 'github', kind, '/api/install/github', body, '#install-github-error');
  }

  // ---- apt ----

  async function installApt() {
    const pkg = ($('#install-apt-package').value || '').trim();
    const version = ($('#install-apt-version').value || '').trim();
    hideErr('#install-apt-error');
    if (!/^[a-z0-9][a-z0-9+.-]*$/.test(pkg)) {
      showErr('#install-apt-error', 'That is not a valid package name — lowercase letters, digits, +, . and - only, e.g. vlc.');
      return;
    }
    const body = { package: pkg };
    if (version) body.version = version;
    const kind = kindValue('apt');
    if (kind) body.kind = kind;
    await submitInstall(pkg, 'apt', kind, '/api/install/apt', body, '#install-apt-error');
  }

  // ---- .deb ----

  function debTab(tab) {
    $$('[data-deb-tab]').forEach((b) => b.classList.toggle('active', b.dataset.debTab === tab));
    $$('[data-deb-pane]').forEach((p) => { p.hidden = p.dataset.debPane !== tab; });
    hideErr('#install-deb-error');
  }

  function fmtSize(n) { return fmtBytes(n); }

  // Client-side .deb checks, before any byte is uploaded (design §7.3):
  // must be a .deb, max 500 MB.
  function checkDebFile(file) {
    const info = $('#install-deb-file-info');
    if (!file) { if (info) info.textContent = ''; return null; }
    if (!/\.deb$/i.test(file.name)) {
      showErr('#install-deb-error', 'That is not a .deb file.');
      if (info) info.textContent = '';
      return null;
    }
    if (file.size > MAX_DEB_BYTES) {
      showErr('#install-deb-error', 'That file is ' + fmtSize(file.size) + ' — the limit is ' + DEB_LIMIT_TEXT + '.');
      if (info) info.textContent = '';
      return null;
    }
    hideErr('#install-deb-error');
    if (info) info.textContent = file.name + ' — ' + fmtSize(file.size) + ' — ready to check.';
    return file;
  }

  async function installDeb() {
    const activeTab = document.querySelector('[data-deb-tab].active');
    const tab = activeTab ? activeTab.dataset.debTab : 'upload';
    const kind = kindValue('deb');
    hideErr('#install-deb-error');
    if (tab === 'upload') {
      const input = $('#install-deb-file');
      const file = input && input.files && input.files[0];
      if (!checkDebFile(file)) return;
      const goBtn = $('#install-deb-go');
      goBtn.disabled = true;
      goBtn.textContent = 'Uploading…';
      try {
        // Multipart upload — the JSON body limit (256 KB) cannot carry a
        // .deb, so this is FormData, not api() (design §5.4).
        const fd = new FormData();
        fd.append('file', file);
        const res = await fetch('/api/install/deb/upload', { method: 'POST', body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const err = new Error(data.error || ('HTTP ' + res.status));
          err.detail = data.detail || null;
          throw err;
        }
        const up = data.upload || {};
        if (up.arch && up.arch !== 'amd64') {
          showErr('#install-deb-error', 'This .deb is for ' + up.arch + ', not amd64.');
          return;
        }
        const info = $('#install-deb-file-info');
        if (info && up.package) info.textContent = 'Found package ' + up.package + ' ' + (up.version || '') + ' (' + (up.arch || 'amd64') + ') in the file.';
        const body = { upload_id: up.id };
        if (kind) body.kind = kind;
        await submitInstall(up.package || file.name.replace(/\.deb$/i, ''), 'deb', kind, '/api/install/deb', body, '#install-deb-error');
      } catch (e) {
        showErr('#install-deb-error', serverErrText(e));
      } finally {
        goBtn.disabled = false;
        goBtn.textContent = 'Install';
      }
      return;
    }
    if (tab === 'url') {
      const url = ($('#install-deb-url').value || '').trim();
      if (!/^https:\/\/\S+\.deb(\?\S*)?$/.test(url)) {
        showErr('#install-deb-error', 'That link does not look like a .deb file — it must start with https:// and end with .deb.');
        return;
      }
      const body = { url };
      if (kind) body.kind = kind;
      const name = decodeURIComponent(url.split('/').pop().replace(/\.deb$/i, ''));
      await submitInstall(name, 'deb', kind, '/api/install/deb', body, '#install-deb-error');
      return;
    }
    // path tab
    const path = ($('#install-deb-path').value || '').trim();
    if (!path) {
      showErr('#install-deb-error', 'Type the path to the .deb file on the host first.');
      return;
    }
    const body = { path };
    if (kind) body.kind = kind;
    await submitInstall(path.split('/').pop().replace(/\.deb$/i, ''), 'deb', kind, '/api/install/deb', body, '#install-deb-error');
  }

  // ---- Docker Hub ----

  async function installHub() {
    const image = ($('#install-hub-image').value || '').trim();
    const tag = ($('#install-hub-tag').value || '').trim();
    const port = Number($('#install-hub-port').value) || null;
    const gui = !!($('#install-hub-gui') && $('#install-hub-gui').checked);
    hideErr('#install-hub-error');
    if (!/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/.test(image)) {
      showErr('#install-hub-error', 'That is not a valid image name — use e.g. nginx or postgres:16.');
      return;
    }
    const body = { image, gui };
    if (tag) body.tag = tag;
    if (port) body.port = port;
    const name = image.split('/').pop().split(':')[0].split('@')[0];
    await submitInstall(name, 'hub', gui ? 'gui' : (port ? 'server' : null), '/api/install/hub', body, '#install-hub-error');
  }

  // ---- Popular row ----

  function fillFromCatalog(entry) {
    const method = entry.method;
    if (method === 'apt') {
      openForm('apt');
      $('#install-apt-package').value = entry.source || '';
      if (entry.kind) setKind('apt', entry.kind);
    } else if (method === 'hub') {
      openForm('hub');
      const ref = entry.source || '';
      const colon = ref.lastIndexOf(':');
      $('#install-hub-image').value = colon > 0 ? ref.slice(0, colon) : ref;
      $('#install-hub-tag').value = entry.tag || (colon > 0 ? ref.slice(colon + 1) : 'latest');
      if (entry.port) $('#install-hub-port').value = entry.port;
      const guiBox = $('#install-hub-gui');
      if (guiBox) guiBox.checked = entry.kind === 'gui';
    } else if (method === 'deb') {
      openForm('deb');
      debTab('url');
      $('#install-deb-url').value = entry.source || '';
      if (entry.kind) setKind('deb', entry.kind);
    } else if (method === 'github') {
      openForm('github');
      $('#install-github-url').value = entry.source || '';
    }
  }

  async function loadCatalog() {
    if (catalogLoaded) return;
    catalogLoaded = true;
    const row = $('#install-popular-row');
    const block = $('#install-popular');
    if (!row) return;
    try {
      const d = await api('/api/install/catalog');
      const apps = (d.catalog || d.apps || []);
      if (!apps.length) { if (block) block.hidden = true; return; }
      row.innerHTML = apps.map((a, i) =>
        '<button type="button" class="btn-big" data-popular="' + i + '">' + esc(a.name) + '</button>').join('');
      row.querySelectorAll('[data-popular]').forEach((b) => {
        b.addEventListener('click', () => {
          const entry = apps[Number(b.dataset.popular)];
          if (entry) fillFromCatalog(entry);
        });
      });
      // One-line blurbs under the row, plain words.
      const blurbs = apps.map((a) => esc(a.name) + ' — ' + esc(a.blurb || a.method)).join(' · ');
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = blurbs;
      row.after(note);
    } catch {
      // No catalog route yet (backend still building) — the four method
      // cards still work; say so plainly instead of faking the row.
      if (block) block.hidden = true;
    }
  }

  // ---- wiring (once) ----

  function wire() {
    if (wired) return;
    wired = true;
    $$('[data-install-toggle]').forEach((b) => {
      b.addEventListener('click', () => toggleForm(b.dataset.installToggle));
    });
    $$('[data-kind-pick] [data-kind]').forEach((b) => {
      b.addEventListener('click', () => {
        const scope = b.closest('[data-kind-pick]').dataset.kindPick;
        setKind(scope, b.dataset.kind);
        if (scope === 'github' && detection && !detection.kind) {
          const goBtn = $('#install-github-go');
          if (goBtn) goBtn.disabled = false;
        }
      });
    });
    const detectBtn = $('#install-github-detect');
    if (detectBtn) detectBtn.addEventListener('click', detectGithub);
    const ghGo = $('#install-github-go');
    if (ghGo) ghGo.addEventListener('click', installGithub);
    const aptGo = $('#install-apt-go');
    if (aptGo) aptGo.addEventListener('click', installApt);
    $$('[data-deb-tab]').forEach((b) => {
      b.addEventListener('click', () => debTab(b.dataset.debTab));
    });
    const debFile = $('#install-deb-file');
    if (debFile) debFile.addEventListener('change', () => checkDebFile(debFile.files && debFile.files[0]));
    const debGo = $('#install-deb-go');
    if (debGo) debGo.addEventListener('click', installDeb);
    const hubGo = $('#install-hub-go');
    if (hubGo) hubGo.addEventListener('click', installHub);

    // Deep link #install (design §1.1): open Simple and scroll here.
    const goInstall = () => {
      if ((location.hash || '') === '#install') {
        if (PM.currentMode() !== 'simple') PM.showMode('simple');
        const el = $('#view-install');
        if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
      }
    };
    window.addEventListener('hashchange', goInstall);
    goInstall();
  }

  PM.loadInstall = function () {
    wire();
    loadCatalog();
    // A job in flight survives a Simple reload — show its card again.
    if (current) renderProgress();
  };
})();
