// app.js — Polymath Runtime dashboard, shared core + Advanced views.
// Vanilla JS, no framework. Plain <script> tags, no modules, no build step.
// Shared helpers live on window.PM; simple.js / advanced.js / launcher.js
// extend it. No file reads another file's internals except through window.PM.
'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) => {
  if (n == null || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(1) + ' ' + u[i];
};
// api() throws an Error carrying .status (HTTP code) and .detail (the
// envelope's detail string, when the server sent one) so callers that
// must show a server reason verbatim (launcher 409s) can do so.
async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status;
    err.detail = data.detail || null;
    err.body = data;
    throw err;
  }
  return data;
}

// ---- shared namespace (extended by simple.js / advanced.js / launcher.js) ----
window.PM = window.PM || {};
window.PM.$ = $;
window.PM.$$ = $$;
window.PM.esc = esc;
window.PM.fmtBytes = fmtBytes;
window.PM.api = api;
// Poll a job until it leaves queued/running, then call cb(job).
// Returns a stop function. Poll interval 2 s.
window.PM.pollJob = function (jobId, cb) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const d = await api('/api/jobs/' + encodeURIComponent(jobId));
      const j = d.job || d;
      if (j.status === 'queued' || j.status === 'running') {
        setTimeout(tick, 2000);
      } else {
        cb(j);
      }
    } catch (e) {
      cb({ id: jobId, status: 'error', result: e.message });
    }
  };
  tick();
  return () => { stopped = true; };
};
// Last non-empty line of a job's log (for plain-words failure text).
window.PM.lastJobLine = async function (jobId) {
  try {
    const d = await api('/api/jobs/' + encodeURIComponent(jobId));
    const log = d.job && d.job.log ? d.job.log : (d.log || '');
    const lines = String(log).split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
  } catch { return ''; }
};
// Generic confirm-once wrapper: returns true only after the owner confirms.
window.PM.confirmOnce = function (message) { return window.confirm(message); };

// ---- mode switch (Simple | Advanced), persisted in localStorage ----
const MODE_KEY = 'polymath-ui-mode';
function currentMode() {
  // Deep-link: #desktop / #launcher / #advanced / #simple opens that view
  // directly (shareable links, screenshots). Falls back to the saved mode.
  try {
    const h = (location.hash || '').replace(/^#/, '');
    // ERROR HANDLING (polish): deep-links for error recovery — #logs
    // opens Advanced → Live logs, #install opens Simple → Install.
    if (h === 'logs') return 'advanced';
    if (h === 'install') return 'simple';
    if (h === 'desktop' || h === 'launcher' || h === 'advanced' || h === 'simple' || h === 'analytics') return h;
    const m = localStorage.getItem(MODE_KEY);
    if (m === 'advanced' || m === 'launcher' || m === 'desktop' || m === 'analytics') return m;
    // O-L1 (approved 2026-12-27): no saved choice yet — a phone opens on
    // Launcher, a wider screen on Simple. 480 px is the dashboard's own
    // phone breakpoint (style.css / theme.css @media max-width: 480px).
    // A saved mode always wins over this default.
    if (window.matchMedia && window.matchMedia('(max-width: 480px)').matches) return 'launcher';
    return 'simple';
  } catch { return 'simple'; }
}
function showMode(mode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* private mode: stay in memory */ }
  // Full-screen desktop: while the Desktop view is open the page chrome
  // (header, mode tabs, footer) is hidden by CSS on this body class,
  // so the user sees ONLY the desktop. Removed again on any other mode,
  // so Simple / Advanced / Launcher are byte-for-byte unchanged.
  document.body.classList.toggle('desktop-fullscreen', mode === 'desktop');
  $('#mode-launcher').classList.toggle('active', mode === 'launcher');
  $('#mode-simple').classList.toggle('active', mode === 'simple');
  $('#mode-advanced').classList.toggle('active', mode === 'advanced');
  $('#mode-desktop').classList.toggle('active', mode === 'desktop');
  $('#mode-analytics').classList.toggle('active', mode === 'analytics');
  $('#tabs').style.display = mode === 'advanced' ? '' : 'none';
  $$('.view').forEach((x) => x.classList.remove('active'));
  if (mode === 'simple') {
    $('#view-simple').classList.add('active');
    if (window.PM.loadSimple) window.PM.loadSimple();
  } else if (mode === 'analytics') {
    $('#view-analytics').classList.add('active');
    if (window.PM.loadAnalytics) window.PM.loadAnalytics();
  } else if (mode === 'launcher') {
    $('#view-launcher').classList.add('active');
    if (window.PM.loadLauncherView) window.PM.loadLauncherView();
  } else if (mode === 'desktop') {
    $('#view-desktop').classList.add('active');
    if (window.PM.loadDesktopView) window.PM.loadDesktopView();
  } else {
    const activeTab = $$('#tabs .tab').find((t) => t.classList.contains('active')) || $('#tabs .tab');
    $('#view-' + activeTab.dataset.view).classList.add('active');
    loadView(activeTab.dataset.view);
  }
}
window.PM.showMode = showMode;
window.PM.currentMode = currentMode;
$('#mode-launcher').addEventListener('click', () => showMode('launcher'));
$('#mode-simple').addEventListener('click', () => showMode('simple'));
$('#mode-advanced').addEventListener('click', () => showMode('advanced'));
$('#mode-desktop').addEventListener('click', () => showMode('desktop'));
$('#mode-analytics').addEventListener('click', () => showMode('analytics'));

// ---- tabs (Advanced view) ----
$$('#tabs .tab').forEach((b) => b.addEventListener('click', () => {
  $$('#tabs .tab').forEach((x) => x.classList.remove('active'));
  $$('.view').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  $('#view-' + b.dataset.view).classList.add('active');
  loadView(b.dataset.view);
}));
function loadView(v) {
  if (v === 'analysis') loadAnalysis();
  else if (v === 'config') loadConfig();
  else if (v === 'maint') loadMaint();
  else if (v === 'logs') { loadJobs(); loadEngineLog(); if (window.PM.loadLogsPanels) window.PM.loadLogsPanels(); }
  else if (v === 'issues') loadIssues();
  else if (v === 'system') { if (window.PM.loadSystem) window.PM.loadSystem(); }
}
window.PM.loadView = loadView;

// ---- engine line (header, both views) ----
async function loadEngineLine() {
  try {
    const s = await api('/api/status');
    const eng = s.engine;
    $('#engine-line').textContent = eng.nerdctl_ok
      ? `engine: containerd ${eng.containerd_running ? 'running' : 'DOWN'} · nerdctl client ${eng.client_version || '?'} / server ${eng.server_version || '?'} · ${eng.engine}`
      : 'engine: nerdctl cannot reach containerd';
    $('#engine-line').className = 'engine-line ' + (eng.nerdctl_ok && eng.containerd_running ? 'ok' : 'bad');
    return s;
  } catch (e) {
    $('#engine-line').textContent = 'engine: status unavailable — ' + e.message;
    $('#engine-line').className = 'engine-line bad';
    return null;
  }
}
window.PM.loadEngineLine = loadEngineLine;

// ---- analysis ----
async function loadAnalysis() {
  try {
    const s = await loadEngineLine();
    if (!s) throw new Error('status unavailable');
    $('#cards').innerHTML = [
      ['Images', s.images.count],
      ['Containers', s.containers.count],
      ['Volumes', s.volumes.count],
      ['Disk used', (s.disk.used_percent ?? '—') + '% · ' + fmtBytes(s.disk.avail_bytes) + ' free'],
      ['RAM available', fmtBytes(s.mem.available_bytes)],
      ['Dashboard RAM', s.dashboard_rss_mb != null ? s.dashboard_rss_mb + ' MB (target < 100)' : '—'],
    ].map(([k, v]) => `<div class="card"><div class="card-k">${esc(k)}</div><div class="card-v">${esc(v)}</div></div>`).join('');
    const pr = await api('/api/projects');
    $('#projects').innerHTML = pr.projects.length === 0
      ? '<p>No projects registered.</p>'
      : '<table><thead><tr><th>Project</th><th>Runtime</th><th>Folder</th><th>polymath.yaml</th><th>Containers</th><th>Health (curl-verified)</th><th></th></tr></thead><tbody>' +
        pr.projects.map((p) => {
          const rt = p.config && p.config.runtime ? `${esc(p.config.runtime.language || '')} ${esc(p.config.runtime.version || p.config.runtime.image || '')}` : '—';
          const h = p.health;
          const health = h ? (h.live ? `live · HTTP ${h.status} · ${h.ms} ms` : `not live · ${esc(h.error || ('HTTP ' + h.status))}`) : 'never probed';
          const sb = p.config && p.config.sandbox
            ? `${p.config.sandbox.memory_mb || 512} MB / ${p.config.sandbox.cpu || 1} CPU / declared ${esc(p.config.sandbox.network || 'internal-only')}${p.effective_network ? ' → effective ' + esc(p.effective_network) : ''} · not enforceable on VM`
            : 'defaults · not enforceable on VM';
          const runName = (p.containers && p.containers[0] && (p.containers[0].name || p.containers[0].id)) || (p.name + '-run');
          return `<tr><td>${esc(p.name)}${p.pilot ? ' · pilot ' + p.pilot : ''}</td><td>${rt}</td>` +
            `<td>${p.folder_exists ? 'yes' : 'not on this host'}</td><td>${p.polymath_yaml ? 'yes' : 'no'}${p.config_error ? ' · parse error' : ''}</td>` +
            `<td>${p.containers.map((c) => esc(c.name || c.id) + ' (' + esc(c.status || '') + ')').join('<br>') || '—'}</td>` +
            `<td>${esc(health)}<br><span class="note">${esc(sb)}</span><br><span class="stats-inline" data-stats="${esc(runName)}"></span></td>` +
            `<td><button data-probe="${esc(p.name)}" ${p.config && p.config.health && p.config.health.http ? '' : 'disabled'}>Probe health</button></td></tr>`;
        }).join('') + '</tbody></table>';
    $$('#projects [data-probe]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'probing…';
      try { await api('/api/projects/' + encodeURIComponent(b.dataset.probe) + '/health', { method: 'POST' }); }
      catch (e) { alert('probe failed: ' + e.message); }
      loadAnalysis();
    }));
    if (window.PM.renderStatsInline) window.PM.renderStatsInline();
  } catch (e) { $('#cards').innerHTML = '<p class="bad">Failed to load status: ' + esc(e.message) + '</p>'; }
}
window.PM.loadAnalysis = loadAnalysis;

// ---- configuration (raw YAML editor; structured form lives in advanced.js) ----
let cfgProject = null;
async function loadConfig() {
  try {
    const pr = await api('/api/projects');
    const sel = $('#cfg-project');
    const cur = sel.value;
    sel.innerHTML = pr.projects.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
    cfgProject = sel.value;
    await loadCfgYaml();
    const g = await api('/api/global');
    if (g.global.prune_days != null) $('#gl-prune').value = g.global.prune_days;
    if (g.global.sandbox_defaults) {
      $('#sb-memory').value = g.global.sandbox_defaults.memory_mb ?? 512;
      $('#sb-cpu').value = g.global.sandbox_defaults.cpu ?? 1;
      $('#sb-network').value = g.global.sandbox_defaults.network ?? 'internal-only';
    }
    if (window.PM.loadStructuredConfig) window.PM.loadStructuredConfig(cfgProject);
    if (window.PM.loadRegisterForm) window.PM.loadRegisterForm(pr.projects);
  } catch (e) { $('#cfg-result').textContent = 'Failed to load: ' + e.message; }
}
window.PM.loadConfig = loadConfig;
window.PM.getCfgProject = () => cfgProject;
async function loadCfgYaml() {
  if (!cfgProject) return;
  try {
    const d = await api('/api/projects/' + encodeURIComponent(cfgProject) + '/config');
    $('#cfg-yaml').value = d.yaml || '';
    $('#cfg-meta').textContent = d.exists ? 'polymath.yaml exists in the project folder.' : 'No polymath.yaml yet — save to create it (validated first).';
  } catch (e) { $('#cfg-result').textContent = 'Failed to load config: ' + e.message; }
}
$('#cfg-project').addEventListener('change', (e) => {
  cfgProject = e.target.value;
  loadCfgYaml();
  if (window.PM.loadStructuredConfig) window.PM.loadStructuredConfig(cfgProject);
});
$('#cfg-template').addEventListener('click', () => {
  $('#cfg-yaml').value = `version: 1
project: ${cfgProject || 'my-project'}

runtime:
  language: node
  version: ">=22.5.0"

install:
  command: "npm ci"

build:
  command: "npm run build"

run:
  command: "npm start"

ports:
  - container: 3000
    host: 3000

sandbox:
  memory_mb: 512
  cpu: 1.0
  pids: 256
  network: internal-only
  readonly_rootfs: true
  cap_drop: [NET_RAW, MKNOD]

health:
  http:
    path: /
    port: 3000
`;
});
$('#cfg-validate').addEventListener('click', async () => {
  // Validation happens server-side on save; this button does a dry check
  // by asking the server to validate without writing (same endpoint,
  // validate-only is not a separate route — save validates first).
  $('#cfg-result').textContent = 'Validation runs on save (server-side, before any write). Use “Validate & save”.';
});
$('#cfg-save').addEventListener('click', async () => {
  const btn = $('#cfg-save'); btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const d = await api('/api/projects/' + encodeURIComponent(cfgProject) + '/config', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: $('#cfg-yaml').value,
    });
    $('#cfg-result').textContent = 'Saved: ' + d.message;
    $('#cfg-result').className = 'result ok';
  } catch (e) {
    $('#cfg-result').textContent = 'Not saved — ' + e.message;
    $('#cfg-result').className = 'result bad';
  }
  btn.disabled = false; btn.textContent = 'Validate & save';
});
$('#sb-apply').addEventListener('click', async () => {
  // Apply sandbox overrides into the loaded YAML text, then save via the
  // same validated endpoint — one source of truth (the yaml file).
  const text = $('#cfg-yaml').value;
  const mem = Number($('#sb-memory').value);
  const cpu = Number($('#sb-cpu').value);
  const pids = Number($('#sb-pids').value);
  const net = $('#sb-network').value;
  if (!(mem > 0) || !(cpu > 0) || !(pids > 0)) { alert('memory, cpu and pids must be > 0'); return; }
  let yaml = text;
  const setField = (key, val) => {
    const re = new RegExp('^(\\s*' + key + ':).*$', 'm');
    if (re.test(yaml)) yaml = yaml.replace(re, '$1 ' + val);
    else if (/^sandbox:/m.test(yaml)) yaml = yaml.replace(/^sandbox:$/m, 'sandbox:\n  ' + key + ': ' + val);
    else yaml += '\nsandbox:\n  ' + key + ': ' + val + '\n';
  };
  setField('memory_mb', mem);
  setField('cpu', cpu);
  setField('pids', pids);
  setField('network', net);
  $('#cfg-yaml').value = yaml;
  $('#cfg-save').click();
});
$('#gl-save').addEventListener('click', async () => {
  try {
    await api('/api/global', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prune_days: Number($('#gl-prune').value) }) });
    $('#gl-result').textContent = 'Global config saved.';
    $('#gl-result').className = 'result ok';
  } catch (e) { $('#gl-result').textContent = 'Not saved — ' + e.message; $('#gl-result').className = 'result bad'; }
});

// ---- maintenance ----
async function loadMaint() {
  try {
    const vers = await api('/api/versions').catch(() => null);
    const buildable = (vers && vers.buildable) || {};
    const imgs = await api('/api/images');
    $('#images').innerHTML = imgs.items.length === 0 ? '<p>No images.</p>'
      : '<table><thead><tr><th>Repository</th><th>Tag</th><th>Size</th><th>Created</th><th></th></tr></thead><tbody>' +
        imgs.items.map((i) => {
          const ref = i.repository + ':' + i.tag;
          // Tag shape is "<language>-<version>", e.g. "node-22.24.0".
          // Until the backend reports buildable (§2.8), fall back to the
          // old rule: node only.
          const lang = (i.tag || '').split('-')[0];
          const rebuildable = i.repository === 'polymath/runtime' &&
            (Object.keys(buildable).length === 0 ? lang === 'node' : buildable[lang] === true);
          return `<tr><td>${esc(i.repository)}</td><td>${esc(i.tag)}</td><td>${esc(i.size || '—')}</td><td>${esc(i.created || '—')}</td>` +
            `<td><button data-inspect="${esc(ref)}">Inspect</button> ` +
            (i.repository === 'polymath/runtime'
              ? (rebuildable
                ? `<button data-rebuild="${esc(i.tag)}">Rebuild</button>`
                : `<button disabled title="Only node image builds are wired yet — other languages need their Dockerfile first.">Rebuild (not wired yet)</button>`) + ' '
              : '') +
            `<button data-img-remove="${esc(ref)}" class="danger">Remove</button></td></tr>`;
        }).join('') + '</tbody></table>';
    $$('#images [data-inspect]').forEach((b) => b.addEventListener('click', async () => {
      try {
        const d = await api('/api/images/' + encodeURIComponent(b.dataset.inspect) + '/inspect');
        const layers = d.inspect && d.inspect[0] ? (d.inspect[0].RootFS ? d.inspect[0].RootFS.Layers.length + ' layers' : '') : '';
        alert(b.dataset.inspect + '\n' + layers + '\n' + JSON.stringify(d.inspect ? d.inspect[0].Config || {} : {}, null, 1).slice(0, 600));
      } catch (e) { alert('inspect failed: ' + e.message); }
    }));
    $$('#images [data-rebuild]').forEach((b) => b.addEventListener('click', async () => {
      if (!window.PM.confirmOnce('Rebuild image ' + b.dataset.rebuild + ' from our Dockerfile with pinned build args?')) return;
      try { const d = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'image-build', language: 'node' }) }); alert('Build job queued: ' + d.job.id + ' — watch it in Live logs.'); }
      catch (e) { alert('failed: ' + e.message); }
    }));
    // ERROR HANDLING (polish): pull an image by name. A failed pull
    // shows the plain-words cause + Retry right here (and again on the
    // next load, from the last failed image-pull job) — never a silent
    // failure, never a raw registry error.
    const pullHost = $('#pull-form');
    if (pullHost && !pullHost.dataset.wired) {
      pullHost.dataset.wired = '1';
      pullHost.innerHTML = '<div class="pull-form"><input id="pull-ref" type="text" placeholder="image name, e.g. nginx:latest" autocomplete="off" spellcheck="false" aria-label="Image name to pull"><button id="pull-go" class="btn-big primary" type="button">Pull image</button></div><div id="pull-error"></div>';
      $('#pull-go').addEventListener('click', async () => {
        const ref = ($('#pull-ref').value || '').trim();
        const errEl = $('#pull-error');
        const btn = $('#pull-go');
        if (!ref) return;
        btn.disabled = true; btn.textContent = 'Pulling…';
        if (errEl) errEl.innerHTML = '';
        try {
          const d = await api('/api/images/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }) });
          const jobId = d.job && d.job.id;
          if (!jobId) { btn.disabled = false; btn.textContent = 'Pull image'; return; }
          window.PM.pollJob(jobId, (job) => {
            btn.disabled = false; btn.textContent = 'Pull image';
            if (job.status === 'done' || job.status === 'succeeded') { if (errEl) errEl.innerHTML = ''; loadMaint(); }
            else if (errEl && window.PM.showError) window.PM.showError(errEl, job.error || { error: 'Pull failed', reason: job.result || 'The pull did not finish.', retryable: true, action: { type: 'retry', label: 'Retry' } }, {
              retry: async () => {
                try { const r = await api('/api/jobs/' + encodeURIComponent(jobId) + '/retry', { method: 'POST' }); window.PM.pollJob(r.job.id, () => loadMaint()); }
                catch (e) { if (window.PM.showApiError) window.PM.showApiError(errEl, e); }
              },
            });
          });
        } catch (e) {
          btn.disabled = false; btn.textContent = 'Pull image';
          if (errEl && window.PM.showApiError) window.PM.showApiError(errEl, e, { retry: () => $('#pull-go').click() });
        }
      });
    }
    try {
      const jd = await api('/api/jobs');
      const lastPullFail = (jd.jobs || []).find((j) => j.type === 'image-pull' && j.status === 'failed');
      const pullErr = $('#pull-error');
      if (lastPullFail && pullErr && window.PM.showError) {
        window.PM.showError(pullErr, lastPullFail.error || { error: 'Pull failed', reason: lastPullFail.result || 'The pull did not finish.', retryable: true, action: { type: 'retry', label: 'Retry' } }, {
          retry: async () => {
            try { const r = await api('/api/jobs/' + encodeURIComponent(lastPullFail.id) + '/retry', { method: 'POST' }); window.PM.pollJob(r.job.id, () => loadMaint()); }
            catch (e) { if (window.PM.showApiError) window.PM.showApiError(pullErr, e); }
          },
        });
      }
    } catch { /* best effort — the form still works without history */ }
    const cons = await api('/api/containers');
    $('#containers').innerHTML = cons.items.length === 0 ? '<p>No containers.</p>'
      : '<table><thead><tr><th>Name</th><th>Image</th><th>Status</th><th>Ports</th><th>Stats</th><th></th></tr></thead><tbody>' +
        cons.items.map((c) => `<tr><td>${esc(c.name || c.id)}</td><td>${esc(c.image)}</td><td>${esc(c.status || '')}</td><td>${esc(c.ports || '—')}</td><td><span class="stats-inline" data-stats="${esc(c.name || c.id)}"></span></td><td>` +
          `<button data-cact="start" data-cname="${esc(c.name)}">Start</button> ` +
          `<button data-cact="stop" data-cname="${esc(c.name)}">Stop</button> ` +
          `<button data-cact="restart" data-cname="${esc(c.name)}">Restart</button> ` +
          `<button data-clogs="${esc(c.name)}">Logs</button> ` +
          `<button data-cexec="${esc(c.name)}">Exec</button> ` +
          `<button data-cact="remove" data-cname="${esc(c.name)}" class="danger">Remove</button></td></tr>`).join('') + '</tbody></table>';
    $$('#containers [data-cact]').forEach((b) => b.addEventListener('click', async () => {
      const act = b.dataset.cact;
      if ((act === 'remove' || act === 'stop') && !window.PM.confirmOnce(act + ' container ' + b.dataset.cname + '? The container is removed; its volumes are kept.')) return;
      try {
        const d = await api('/api/containers/' + encodeURIComponent(b.dataset.cname) + '/' + act, { method: 'POST' });
        alert(act + ' queued as job ' + d.job.id + ' — watch it in Live logs.');
      } catch (e) {
        // ERROR HANDLING (polish): structured error card above the tables
        // — plain words + Retry + View logs, never a bare alert.
        const box = $('#maint-error');
        if (box && window.PM.showApiError) window.PM.showApiError(box, e, {
          retry: () => b.click(),
          viewLogs: () => { if (window.PM.openContainerLogs) window.PM.openContainerLogs(b.dataset.cname); },
        });
        else alert('failed: ' + e.message);
      }
    }));
    $$('#containers [data-clogs]').forEach((b) => b.addEventListener('click', () => {
      if (window.PM.openContainerLogs) window.PM.openContainerLogs(b.dataset.clogs);
      else alert('Logs viewer not loaded.');
    }));
    const vols = await api('/api/volumes');
    $('#volumes').innerHTML = vols.items.length === 0 ? '<p>No volumes.</p>'
      : '<table><thead><tr><th>Name</th><th>Driver</th><th>Mountpoint</th><th></th></tr></thead><tbody>' +
        vols.items.map((v) => `<tr><td>${esc(v.name)}</td><td>${esc(v.driver || '')}</td><td>${esc(v.mountpoint || '')}</td><td><button data-vol-remove="${esc(v.name)}" class="danger">Remove</button></td></tr>`).join('') + '</tbody></table>';
    const nets = await api('/api/networks');
    $('#networks').innerHTML = nets.items.length === 0 ? '<p>No networks reported.</p>'
      : '<table><thead><tr><th>Name</th><th>Driver</th></tr></thead><tbody>' +
        nets.items.map((n) => `<tr><td>${esc(n.name)}</td><td>${esc(n.driver || '')}</td></tr>`).join('') + '</tbody></table>' +
        '<p class="note">VM adapter: host networking only. Bridge networks do not work in this sandbox.</p>';
    $('#versions').innerHTML = vers && vers.ok
      ? '<pre>' + esc(JSON.stringify(vers.versions, null, 2)) + '</pre>'
      : '<p class="bad">versions.yaml unreadable: ' + esc((vers && vers.error) || '') + '</p>';
    // Advanced-only wiring (Remove buttons, Exec prompt, inline Stats).
    if (window.PM.afterMaintLoad) window.PM.afterMaintLoad();
    if (window.PM.renderStatsInline) window.PM.renderStatsInline();
    if (window.PM.renderLauncher) window.PM.renderLauncher($('#launcher-maint'));
  } catch (e) { $('#images').innerHTML = '<p class="bad">Failed to load: ' + esc(e.message) + '</p>'; }
}
window.PM.loadMaint = loadMaint;
$('#vol-prune').addEventListener('click', async () => {
  if (!window.PM.confirmOnce('Prune unused volumes? Volumes unused for the prune window (default 30 days) are dropped. Source, manifests and yamls are never pruned.')) return;
  try { const d = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'volume-prune' }) }); alert('Prune job queued: ' + d.job.id); }
  catch (e) { alert('failed: ' + e.message); }
});

// ---- live logs ----
let jobSource = null;
let clogSource = null;
let engineLogSource = null;
async function loadJobs() {
  try {
    const d = await api('/api/jobs');
    $('#jobs').innerHTML = d.jobs.length === 0 ? '<p>No jobs yet.</p>'
      : '<table><thead><tr><th>ID</th><th>Type</th><th>Label</th><th>Status</th><th>Created</th><th>Exit</th><th></th></tr></thead><tbody>' +
        d.jobs.map((j) => {
          // ERROR HANDLING (polish): a failed job shows its structured
          // plain-words reason in the row, plus a Retry button.
          const failText = j.status === 'failed' && j.error
            ? '<br><span class="bad">' + esc(j.error.error) + (j.error.reason ? ' — ' + esc(j.error.reason) : '') + '</span>'
            : '';
          return `<tr><td>${esc(j.id)}</td><td>${esc(j.type)}</td><td>${esc(j.label || '')}</td><td>${esc(j.status)}${j.result ? ' · ' + esc(j.result) : ''}${failText}</td><td>${esc(j.created_at || '')}</td><td>${j.exit_code ?? '—'}</td>` +
            `<td><button data-stream="${esc(j.id)}">Stream log</button> ` +
            (j.status === 'queued' ? `<button data-cancel="${esc(j.id)}">Cancel</button>` : '') +
            (j.status === 'failed' ? `<button data-retry-job="${esc(j.id)}">Retry</button>` : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
    $$('#jobs [data-stream]').forEach((b) => b.addEventListener('click', () => streamJob(b.dataset.stream)));
    $$('#jobs [data-retry-job]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Retrying…';
      try {
        const d = await api('/api/jobs/' + encodeURIComponent(b.dataset.retryJob) + '/retry', { method: 'POST' });
        loadJobs();
        streamJob(d.job.id);
      } catch (e) { alert('retry failed: ' + (e.detail || e.message)); b.disabled = false; b.textContent = 'Retry'; }
    }));
    $$('#jobs [data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/api/jobs/' + encodeURIComponent(b.dataset.cancel) + '/cancel', { method: 'POST' }); loadJobs(); }
      catch (e) { alert('cancel failed: ' + e.message); }
    }));
    const cons = await api('/api/containers');
    const sel = $('#log-container');
    const cur = sel.value;
    sel.innerHTML = cons.items.map((c) => `<option value="${esc(c.name || c.id)}">${esc(c.name || c.id)}</option>`).join('');
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  } catch (e) { $('#jobs').innerHTML = '<p class="bad">Failed to load jobs: ' + esc(e.message) + '</p>'; }
}
window.PM.loadJobs = loadJobs;
function streamJob(id) {
  if (jobSource) jobSource.close();
  const view = $('#logview');
  view.textContent = '';
  jobSource = new EventSource('/api/jobs/' + encodeURIComponent(id) + '/stream');
  jobSource.onmessage = (ev) => {
    try { const d = JSON.parse(ev.data); view.textContent += d.line + '\n'; } catch { view.textContent += ev.data + '\n'; }
    view.scrollTop = view.scrollHeight;
  };
  jobSource.addEventListener('done', (ev) => {
    view.textContent += '\n[job finished: ' + ev.data + ']\n';
    jobSource.close(); jobSource = null;
    loadJobs();
  });
  jobSource.onerror = () => { view.textContent += '\n[stream lost — reconnecting]\n'; };
}
window.PM.streamJob = streamJob;
$('#run-probe').addEventListener('click', async () => {
  try {
    const d = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'run-probe', image: 'debian:bookworm-slim', command: ['echo', 'probe-ok'] }) });
    loadJobs();
    streamJob(d.job.id);
  } catch (e) { alert('failed: ' + e.message); }
});
$('#log-stream').addEventListener('click', () => {
  const name = $('#log-container').value;
  if (!name) return;
  if (clogSource) clogSource.close();
  const view = $('#clogview');
  view.textContent = '';
  clogSource = new EventSource('/api/containers/' + encodeURIComponent(name) + '/logs/stream');
  clogSource.onmessage = (ev) => {
    try { const d = JSON.parse(ev.data); view.textContent += d.line + '\n'; } catch { view.textContent += ev.data + '\n'; }
    view.scrollTop = view.scrollHeight;
  };
  clogSource.addEventListener('done', () => { view.textContent += '\n[log stream ended]\n'; clogSource.close(); clogSource = null; });
  clogSource.onerror = () => { view.textContent += '\n[stream lost — reconnecting]\n'; };
});
$('#log-stop').addEventListener('click', () => { if (clogSource) { clogSource.close(); clogSource = null; } });

// ---- engine log (Live logs tab) ----
async function loadEngineLog() {
  const view = $('#engine-logview');
  if (!view) return;
  try {
    const d = await api('/api/engine/log?tail=200');
    view.textContent = (d.lines || []).join('\n') || (d.note || 'No engine log lines.');
  } catch (e) {
    // Route lands with the backend pass (§2.7); until then, say so.
    view.textContent = 'Engine log not available yet: ' + e.message;
  }
}
window.PM.loadEngineLog = loadEngineLog;
$('#engine-log-load').addEventListener('click', loadEngineLog);
$('#engine-log-stream').addEventListener('click', () => {
  if (engineLogSource) engineLogSource.close();
  const view = $('#engine-logview');
  view.textContent = '';
  engineLogSource = new EventSource('/api/engine/log/stream');
  engineLogSource.onmessage = (ev) => {
    try { const d = JSON.parse(ev.data); view.textContent += d.line + '\n'; } catch { view.textContent += ev.data + '\n'; }
    view.scrollTop = view.scrollHeight;
  };
  engineLogSource.onerror = () => { view.textContent += '\n[stream lost — reconnecting]\n'; };
});
$('#engine-log-stop').addEventListener('click', () => { if (engineLogSource) { engineLogSource.close(); engineLogSource = null; } });

// ---- issues ----
async function loadIssues() {
  try {
    const d = await api('/api/issues');
    $('#issue-count').textContent = d.issues.filter((i) => i.severity === 'high').length || '';
    $('#issues').innerHTML = d.issues.length === 0 ? '<p>No issues.</p>'
      : d.issues.map((i) => `<div class="issue ${esc(i.severity)}"><strong>${esc(i.title)}</strong><br>${esc(i.detail)}</div>`).join('');
    const a = await api('/api/actions');
    $('#actions').innerHTML = a.actions.length === 0 ? '<p>No actions logged yet.</p>'
      : '<table><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead><tbody>' +
        a.actions.map((x) => `<tr><td>${esc(x.at || '')}</td><td>${esc(x.kind || '')}</td><td>${esc(JSON.stringify(x).slice(0, 200))}</td></tr>`).join('') + '</tbody></table>';
  } catch (e) { $('#issues').innerHTML = '<p class="bad">Failed to load issues: ' + esc(e.message) + '</p>'; }
}
window.PM.loadIssues = loadIssues;

// ---- init + auto-refresh (deferred to DOMContentLoaded so simple.js /
// advanced.js / launcher.js have extended window.PM first) ----
document.addEventListener('DOMContentLoaded', () => {
  showMode(currentMode());
  loadIssues();
  // ERROR HANDLING (polish): land on the recovery target for #logs /
  // #install deep-links (used by Retry / Install actions).
  if ((location.hash || '') === '#logs') {
    const tab = document.querySelector('#tabs .tab[data-view="logs"]');
    if (tab) tab.click();
  } else if ((location.hash || '') === '#install') {
    setTimeout(() => { const el = document.getElementById('view-install'); if (el) el.scrollIntoView(); }, 200);
  }
  setInterval(() => { if (currentMode() === 'advanced' && $('#view-analysis').classList.contains('active')) loadAnalysis(); }, 10000);
  setInterval(() => { if (currentMode() === 'advanced' && $('#view-logs').classList.contains('active')) loadJobs(); }, 5000);
});
