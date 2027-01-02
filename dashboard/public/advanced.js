// advanced.js — Advanced-only structured forms: per-project structured config
// (sandbox/runtime/commands/ports/services/env), System tab, register/unregister,
// Exec prompt, per-image/per-volume Remove buttons, inline Stats. Reads
// GET /api/projects/:name/config/fields; writes via §2.3/§2.4/§2.7. Restart +
// display/GPU controls render DISABLED with the reason strings from
// docs/gui-design.md (BLOCKED-1/2/4) until the backend reports support.
// Only talks to other files through window.PM.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const $$ = PM.$$;
  const esc = PM.esc;
  const api = PM.api;

  // Reason strings — verbatim from docs/gui-design.md §3.3/§6 until the
  // backend reports restart_supported / Phase 2 fields.
  const RESTART_REASON = 'Restart policy is decided (#32) but prun does not implement it yet — no control until then.';
  const DISPLAY_REASON = 'Phase 2 — prun does not accept these keys yet.';
  const GPU_REASON = 'GPU passthrough (/dev/dri) is unprobed on this host — the toggle stays disabled until the probe passes.';
  const SAVE_NOTE = 'Saving rewrites polymath.yaml — comments and hand formatting in the file are lost.';

  function resultLine(el, ok, msg) {
    el.textContent = msg;
    el.className = 'result ' + (ok ? 'ok' : 'bad');
  }

  async function postField(project, key, value) {
    return api('/api/projects/' + encodeURIComponent(project) + '/config/field', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, value }),
    });
  }

  // Shared save-button pattern: busy label while saving, result line where
  // the user is looking (never only a toast), button restored after.
  async function busySave(btn, resEl, fn, okMsg) {
    btn.disabled = true; const old = btn.textContent; btn.textContent = 'Saving…';
    try { await fn(); resultLine(resEl, true, okMsg); }
    catch (e) { resultLine(resEl, false, 'Not saved — ' + e.message); }
    btn.disabled = false; btn.textContent = old;
  }

  PM.renderStatsInline = async function () {
    const els = $$('[data-stats]');
    const names = [...new Set(els.map((e) => e.dataset.stats))];
    for (const name of names) {
      const targets = els.filter((e) => e.dataset.stats === name);
      try {
        const d = await api('/api/containers/' + encodeURIComponent(name) + '/stats');
        const cpu = d.cpu_percent != null ? d.cpu_percent.toFixed(1) + '% CPU' : 'CPU —';
        const mem = d.mem_usage_bytes != null
          ? 'RAM ' + PM.fmtBytes(d.mem_usage_bytes) + (d.mem_limit_bytes > 0 ? ' / ' + PM.fmtBytes(d.mem_limit_bytes) : ' (no limit enforced on this host)')
          : 'RAM —';
        const pids = d.pids != null ? d.pids + ' pids' : '';
        targets.forEach((t) => { t.textContent = [cpu, mem, pids].filter(Boolean).join(' · '); });
      } catch (e) {
        targets.forEach((t) => { t.textContent = e.status === 404 ? 'stats not available yet' : 'stats unavailable'; });
      }
    }
  };

  PM.afterMaintLoad = function () {
    $$('#images [data-img-remove]').forEach((b) => b.addEventListener('click', async () => {
      const ref = b.dataset.imgRemove;
      if (!PM.confirmOnce('Remove image ' + ref + '? The image is deleted; containers using it will fail to start.')) return;
      try {
        const d = await api('/api/images/' + encodeURIComponent(ref) + '/remove', { method: 'POST' });
        alert('Image remove queued as job ' + d.job.id + ' — watch it in Live logs.');
      } catch (e) { alert('failed: ' + e.message); }
    }));
    $$('#volumes [data-vol-remove]').forEach((b) => b.addEventListener('click', async () => {
      const name = b.dataset.volRemove;
      if (!PM.confirmOnce('Remove volume ' + name + '? The volume and its data are gone.')) return;
      try {
        const d = await api('/api/volumes/' + encodeURIComponent(name) + '/remove', { method: 'POST' });
        alert('Volume remove queued as job ' + d.job.id + ' — watch it in Live logs.');
      } catch (e) { alert('failed: ' + e.message); }
    }));
    $$('#containers [data-cexec]').forEach((b) => b.addEventListener('click', async () => {
      const name = b.dataset.cexec;
      const input = window.prompt('Command to run in ' + name + ' (one-shot, no TTY — split on spaces, no shell):', 'ls /app');
      if (input == null || !input.trim()) return;
      const command = input.trim().split(/\s+/);
      try {
        const d = await api('/api/containers/' + encodeURIComponent(name) + '/exec', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command, timeout_s: 30 }),
        });
        $$('#tabs .tab').forEach((x) => x.classList.remove('active'));
        $$('.view').forEach((x) => x.classList.remove('active'));
        const tab = $('#tabs .tab[data-view="logs"]');
        tab.classList.add('active');
        $('#view-logs').classList.add('active');
        PM.loadView('logs');
        PM.streamJob(d.job.id);
      } catch (e) { alert('exec failed: ' + e.message); }
    }));
  };

  PM.loadStructuredConfig = async function (project) {
    const host = $('#structured-config');
    if (!host || !project) return;
    host.innerHTML = '<h3>Structured config — ' + esc(project) + '</h3><p class="note">Loading…</p>';
    let fields;
    try {
      const d = await api('/api/projects/' + encodeURIComponent(project) + '/config/fields');
      fields = d.fields || {};
    } catch (e) {
      const pending = e.status === 404 ? ' (backend pending — the raw YAML editor above still works).' : '.';
      host.innerHTML = '<h3>Structured config — ' + esc(project) + '</h3><p class="bad">Structured config not available: ' + esc(e.message) + pending + '</p>';
      return;
    }
    let full = null;
    try { full = await api('/api/projects/' + encodeURIComponent(project)); } catch { /* ports/services/env fall back to empty */ }
    const cfg = (full && full.config) || {};
    const f = fields;
    const eff = fields.effective_network || '';
    const declaredNet = (cfg.sandbox && cfg.sandbox.network) || f['sandbox.network'] || 'internal-only';

    host.innerHTML = `
<h3>Structured config — ${esc(project)}</h3>
<p class="note">Field-level edits to the same polymath.yaml. ${esc(SAVE_NOTE)}</p>
<h4>Sandbox</h4>
<div class="form-grid">
<label>Memory (MB) <input id="sc-memory" type="number" min="64" step="64" value="${esc(f['sandbox.memory_mb'] ?? 512)}"></label>
<label>CPU <input id="sc-cpu" type="number" min="0.1" step="0.1" value="${esc(f['sandbox.cpu'] ?? 1)}"></label>
<label>Max processes <input id="sc-pids" type="number" min="16" step="1" value="${esc(f['sandbox.pids'] ?? 256)}"></label>
<label>Disk limit MB (empty = unset) <input id="sc-disk" type="number" min="0" step="1" value="${f['sandbox.disk_mb'] != null ? esc(f['sandbox.disk_mb']) : ''}"></label>
<label>Network <select id="sc-network">${['none', 'internal-only', 'full'].map((n) => `<option value="${n}" ${n === declaredNet ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
<label>Read-only rootfs <input id="sc-ro" type="checkbox" ${f['sandbox.readonly_rootfs'] !== false ? 'checked' : ''}></label>
<label>Cap drop (comma-separated) <input id="sc-caps" type="text" value="${esc((f['sandbox.cap_drop'] || ['NET_RAW', 'MKNOD']).join(', '))}"></label>
</div>
<p class="note">Declared network: ${esc(declaredNet)}${eff ? ' → effective: ' + esc(eff) : ''}. ${eff === 'host' ? 'Ports are ignored under host networking; the container port IS the host port.' : ''}</p>
<button id="sc-save-sandbox" class="primary">Save sandbox</button>
<p id="sc-result-sandbox" class="result"></p>
<p class="note">${esc(SAVE_NOTE)}</p>
<h4>Restart policy</h4>
<label>Restart <select id="sc-restart" disabled><option>no</option><option>always</option><option>unless-stopped</option><option>on-failure</option></select></label>
<p class="disabled-note">${esc(RESTART_REASON)}</p>
<h4>Display / GPU</h4>
<div class="form-grid">
<label>Display <select id="sc-display" disabled><option value="">—</option><option value="x11">x11</option></select></label>
<label>GPU <input id="sc-gpu" type="checkbox" disabled></label>
</div>
<p class="disabled-note">${esc(DISPLAY_REASON)}</p>
<p class="disabled-note">${esc(GPU_REASON)}</p>
<h4>Runtime</h4>
<div class="form-grid">
<label>Language <select id="sc-lang">${['node', 'rust', 'python', 'go', 'jdk'].map((l) => `<option value="${l}" ${l === ((cfg.runtime && cfg.runtime.language) || f['runtime.language']) ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<label>Version <input id="sc-version" type="text" value="${esc((cfg.runtime && cfg.runtime.version) || f['runtime.version'] || '')}"></label>
<label>Image (empty = default tag) <input id="sc-image" type="text" value="${esc((cfg.runtime && cfg.runtime.image) || f['runtime.image'] || '')}"></label>
</div>
<button id="sc-save-runtime" class="primary">Save runtime</button>
<p id="sc-result-runtime" class="result"></p>
<p class="note">${esc(SAVE_NOTE)}</p>
<h4>Commands</h4>
<div class="form-grid">
<label>Run command <input id="sc-run" type="text" value="${esc((cfg.run && cfg.run.command) || f['run.command'] || '')}"></label>
<label>Build command <input id="sc-build" type="text" value="${esc((cfg.build && cfg.build.command) || f['build.command'] || '')}"></label>
<label>Install command <input id="sc-install" type="text" value="${esc((cfg.install && cfg.install.command) || f['install.command'] || '')}"></label>
</div>
<button id="sc-save-cmds" class="primary">Save commands</button>
<p id="sc-result-cmds" class="result"></p>
<p class="note">${esc(SAVE_NOTE)}</p>
<h4>Ports</h4>
<div id="sc-ports"></div>
<button id="sc-port-add">Add port row</button>
<button id="sc-save-ports" class="primary">Save ports</button>
<p id="sc-result-ports" class="result"></p>
<p class="note">${esc(SAVE_NOTE)}</p>
<h4>Services</h4>
<div id="sc-services"></div>
<button id="sc-svc-add">Add service row</button>
<button id="sc-save-services" class="primary">Save services</button>
<p id="sc-result-services" class="result"></p>
<p class="note">${esc(SAVE_NOTE)}</p>
<h4>Env (values are never shown back)</h4>
<p class="note">Values are never shown back — not even to you. Edit a value by re-adding its key.</p>
<div class="form-grid"><label>env_file path <input id="sc-envfile" type="text" value=""></label></div>
<button id="sc-save-envfile">Save env_file path</button>
<p id="sc-result-envfile" class="result"></p>
<div id="sc-envkeys"></div>
<div class="form-grid">
<label>New key <input id="sc-envkey" type="text" placeholder="KEY_NAME"></label>
<label>Value <input id="sc-envval" type="password" placeholder="value (never shown back)"></label>
</div>
<div class="row"><button id="sc-env-show" type="button">Show value</button><button id="sc-env-add" class="primary">Add / update key</button></div>
<p id="sc-result-env" class="result"></p>
<div class="row"><button id="sc-unregister" class="danger">Unregister project</button></div>
<p id="sc-result-unreg" class="result"></p>`;

    if (f.restart_supported === true) {
      const sel = $('#sc-restart');
      sel.disabled = false;
      sel.value = f.restart || 'no';
      sel.closest('div, label').parentElement.querySelector('.disabled-note').textContent = '';
    }
    if (f.display_supported === true) {
      $('#sc-display').disabled = false;
      $('#sc-gpu').disabled = false;
    }

    $('#sc-save-sandbox').addEventListener('click', () => busySave($('#sc-save-sandbox'), $('#sc-result-sandbox'), async () => {
      const disk = $('#sc-disk').value === '' ? null : Number($('#sc-disk').value);
      for (const [k, v] of [['sandbox.memory_mb', +$('#sc-memory').value], ['sandbox.cpu', +$('#sc-cpu').value], ['sandbox.pids', +$('#sc-pids').value], ['sandbox.disk_mb', disk], ['sandbox.network', $('#sc-network').value], ['sandbox.readonly_rootfs', $('#sc-ro').checked], ['sandbox.cap_drop', $('#sc-caps').value.split(',').map((s) => s.trim()).filter(Boolean)]]) await postField(project, k, v);
    }, 'Sandbox saved.'));
    $('#sc-save-runtime').addEventListener('click', () => busySave($('#sc-save-runtime'), $('#sc-result-runtime'), async () => {
      for (const [k, v] of [['runtime.language', $('#sc-lang').value], ['runtime.version', $('#sc-version').value || null], ['runtime.image', $('#sc-image').value || null]]) await postField(project, k, v);
    }, 'Runtime saved.'));
    $('#sc-save-cmds').addEventListener('click', () => busySave($('#sc-save-cmds'), $('#sc-result-cmds'), async () => {
      for (const [k, v] of [['run.command', $('#sc-run').value], ['build.command', $('#sc-build').value], ['install.command', $('#sc-install').value]]) await postField(project, k, v);
    }, 'Commands saved.'));

    const portsHost = $('#sc-ports');
    const renderPorts = (ports) => {
      portsHost.innerHTML = (ports || []).map((p, i) => `<div class="form-grid port-row" data-row="${i}">
<label>Container port <input data-p="container" type="number" min="1" max="65535" value="${esc(p.container ?? '')}"></label>
<label>Host port <input data-p="host" type="number" min="1" max="65535" value="${esc(p.host ?? p.container ?? '')}"></label>
<label>Protocol <select data-p="protocol"><option value="tcp" ${p.protocol !== 'udp' ? 'selected' : ''}>tcp</option><option value="udp" ${p.protocol === 'udp' ? 'selected' : ''}>udp</option></select></label>
<label>Publish <input data-p="publish" type="checkbox" ${p.publish !== false ? 'checked' : ''}></label>
<button type="button" data-port-del="${i}">Remove row</button></div>`).join('') || '<p class="note">No port mappings.</p>';
      $$('#sc-ports [data-port-del]').forEach((b) => b.addEventListener('click', () => {
        b.closest('.port-row').remove();
      }));
    };
    renderPorts((cfg.ports || []).slice());
    $('#sc-port-add').addEventListener('click', () => {
      const div = document.createElement('div');
      div.className = 'form-grid port-row';
      div.innerHTML = `<label>Container port <input data-p="container" type="number" min="1" max="65535" value="3000"></label><label>Host port <input data-p="host" type="number" min="1" max="65535" value="3000"></label><label>Protocol <select data-p="protocol"><option value="tcp" selected>tcp</option><option value="udp">udp</option></select></label><label>Publish <input data-p="publish" type="checkbox" checked></label><button type="button">Remove row</button>`;
      div.querySelector('button').addEventListener('click', () => div.remove());
      portsHost.appendChild(div);
    });
    $('#sc-save-ports').addEventListener('click', () => busySave($('#sc-save-ports'), $('#sc-result-ports'), async () => {
      const ports = $$('#sc-ports .port-row').map((row) => {
        const get = (k) => row.querySelector(`[data-p="${k}"]`);
        return { container: Number(get('container').value), host: Number(get('host').value), protocol: get('protocol').value, publish: get('publish').checked };
      });
      await api('/api/projects/' + encodeURIComponent(project) + '/config/ports', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ports }),
      });
    }, 'Ports saved.'));

    const svcHost = $('#sc-services');
    const renderServices = (services) => {
      svcHost.innerHTML = (services || []).map((s, i) => `<div class="form-grid svc-row" data-row="${i}">
<label>Name <input data-s="name" type="text" value="${esc(s.name || '')}"></label>
<label>Image <input data-s="image" type="text" value="${esc(s.image || '')}"></label>
<label>Volumes (comma-separated) <input data-s="volumes" type="text" value="${esc((s.volumes || []).join(', '))}"></label>
<label>env_file <input data-s="env_file" type="text" value="${esc(s.env_file || '')}"></label>
<button type="button" data-svc-del="${i}">Remove row</button></div>`).join('') || '<p class="note">No services. Services start with prun run alongside the main container; there is no separate start/stop per service.</p>';
      $$('#sc-services [data-svc-del]').forEach((b) => b.addEventListener('click', () => b.closest('.svc-row').remove()));
    };
    renderServices((cfg.services || []).slice());
    $('#sc-svc-add').addEventListener('click', () => {
      const div = document.createElement('div');
      div.className = 'form-grid svc-row';
      div.innerHTML = `<label>Name <input data-s="name" type="text"></label><label>Image <input data-s="image" type="text"></label><label>Volumes (comma-separated) <input data-s="volumes" type="text"></label><label>env_file <input data-s="env_file" type="text"></label><button type="button">Remove row</button>`;
      div.querySelector('button').addEventListener('click', () => div.remove());
      svcHost.appendChild(div);
    });
    $('#sc-save-services').addEventListener('click', () => busySave($('#sc-save-services'), $('#sc-result-services'), async () => {
      const services = $$('#sc-services .svc-row').map((row) => {
        const get = (k) => row.querySelector(`[data-s="${k}"]`);
        const svc = { name: get('name').value.trim(), image: get('image').value.trim() };
        const vols = get('volumes').value.split(',').map((s) => s.trim()).filter(Boolean);
        if (vols.length) svc.volumes = vols;
        if (get('env_file').value.trim()) svc.env_file = get('env_file').value.trim();
        return svc;
      });
      await api('/api/projects/' + encodeURIComponent(project) + '/config/services', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ services }),
      });
    }, 'Services saved.'));

    const loadEnv = async () => {
      try {
        const d = await api('/api/projects/' + encodeURIComponent(project) + '/env');
        $('#sc-envfile').value = d.env_file || '';
        const keys = d.keys || [];
        $('#sc-envkeys').innerHTML = keys.length === 0
          ? '<p class="note">No env keys in this file.</p>'
          : keys.map((k) => `<div class="row"><code>${esc(k)}</code> <button data-env-del="${esc(k)}" class="danger">Remove key</button></div>`).join('') +
            ((d.services || []).map((s) => `<p class="note">Service ${esc(s.name)}: ${esc(s.env_file || 'no env_file')} — keys: ${esc((s.keys || []).join(', ') || 'none')}</p>`).join(''));
        $$('#sc-envkeys [data-env-del]').forEach((b) => b.addEventListener('click', async () => {
          if (!PM.confirmOnce('Remove env key ' + b.dataset.envDel + ' from the env file?')) return;
          try {
            await api('/api/projects/' + encodeURIComponent(project) + '/env/key/' + encodeURIComponent(b.dataset.envDel), { method: 'DELETE' });
            loadEnv();
          } catch (e) { resultLine($('#sc-result-env'), false, 'Not removed — ' + e.message); }
        }));
      } catch (e) {
        $('#sc-envkeys').innerHTML = '<p class="note">Env info not available yet: ' + esc(e.message) + '</p>';
      }
    };
    loadEnv();
    $('#sc-save-envfile').addEventListener('click', async () => {
      try {
        await api('/api/projects/' + encodeURIComponent(project) + '/env/file', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: $('#sc-envfile').value.trim() || null }),
        });
        resultLine($('#sc-result-envfile'), true, 'env_file saved.');
        loadEnv();
      } catch (e) { resultLine($('#sc-result-envfile'), false, 'Not saved — ' + e.message); }
    });
    $('#sc-env-show').addEventListener('click', () => {
      const inp = $('#sc-envval');
      inp.type = inp.type === 'password' ? 'text' : 'password';
      $('#sc-env-show').textContent = inp.type === 'password' ? 'Show value' : 'Hide value';
    });
    $('#sc-env-add').addEventListener('click', async () => {
      const key = $('#sc-envkey').value.trim();
      const value = $('#sc-envval').value;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) { resultLine($('#sc-result-env'), false, 'Key must match [A-Za-z_][A-Za-z0-9_]*.'); return; }
      try {
        await api('/api/projects/' + encodeURIComponent(project) + '/env/key', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }),
        });
        resultLine($('#sc-result-env'), true, 'Key ' + key + ' saved (value never shown back).');
        $('#sc-envkey').value = '';
        $('#sc-envval').value = '';
        loadEnv();
      } catch (e) { resultLine($('#sc-result-env'), false, 'Not saved — ' + e.message); }
    });

    $('#sc-unregister').addEventListener('click', async () => {
      if (!PM.confirmOnce('Unregister project ' + project + '? This removes it from the registry only — the folder, yaml, containers and volumes are NOT deleted.')) return;
      try {
        await api('/api/projects/' + encodeURIComponent(project), { method: 'DELETE' });
        resultLine($('#sc-result-unreg'), true, 'Unregistered ' + project + '.');
        PM.loadConfig();
      } catch (e) { resultLine($('#sc-result-unreg'), false, 'Not unregistered — ' + (e.detail || e.message)); }
    });
  };

  PM.loadRegisterForm = function (projects) {
    const host = $('#register-form');
    if (!host) return;
    host.innerHTML = `
<h3>Register a project</h3>
<div class="form-grid">
<label>Name <input id="rg-name" type="text" placeholder="my-project"></label>
<label>Folder (absolute path on this host) <input id="rg-folder" type="text" placeholder="/home/polymath/projects/my-project"></label>
<label>Pilot number (optional) <input id="rg-pilot" type="number" min="1" step="1"></label>
</div>
<button id="rg-save" class="primary">Register project</button>
<p id="rg-result" class="result"></p>`;
    $('#rg-save').addEventListener('click', async () => {
      const btn = $('#rg-save'); btn.disabled = true; btn.textContent = 'Registering…';
      try {
        const body = { name: $('#rg-name').value.trim(), folder: $('#rg-folder').value.trim() };
        const pilot = $('#rg-pilot').value === '' ? null : Number($('#rg-pilot').value);
        body.pilot = pilot;
        const d = await api('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        resultLine($('#rg-result'), true, 'Registered ' + (d.project && d.project.name) + '.');
        PM.loadConfig();
      } catch (e) { resultLine($('#rg-result'), false, 'Not registered — ' + e.message); }
      btn.disabled = false; btn.textContent = 'Register project';
    });
  };

  PM.loadSystem = async function () {
    const host = $('#system-content');
    if (!host) return;
    host.innerHTML = '<p class="note">Loading…</p>';
    let g;
    try {
      const d = await api('/api/global');
      g = d.global || {};
    } catch (e) {
      host.innerHTML = '<p class="bad">Failed to load global config: ' + esc(e.message) + '</p>';
      return;
    }
    let status = null;
    try { status = await api('/api/status'); } catch { /* read-only extras are best-effort */ }
    const eng = g.engine || {};
    const stor = g.storage || {};
    const dash = g.dashboard || {};
    const sb = g.sandbox_defaults || {};
    const proxy = g.proxy || {};
    host.innerHTML = `
<h3>Engine (read-only)</h3>
<div class="cards">
<div class="card"><div class="card-k">nerdctl binary</div><div class="card-v">${esc(eng.nerdctl_bin || '—')}</div></div>
<div class="card"><div class="card-k">Namespace</div><div class="card-v">${esc(eng.namespace || '—')}</div></div>
<div class="card"><div class="card-k">Adapter</div><div class="card-v">${esc(eng.adapter || '—')}</div></div>
<div class="card"><div class="card-k">Engine versions</div><div class="card-v">${status ? esc('client ' + (status.engine.client_version || '?') + ' / server ' + (status.engine.server_version || '?')) : '—'}</div></div>
</div>
<h3>Storage (read-only)</h3>
<div class="cards">
<div class="card"><div class="card-k">Projects dir</div><div class="card-v">${esc(stor.projects_dir || '—')}</div></div>
<div class="card"><div class="card-k">State dir</div><div class="card-v">${esc(stor.state_dir || '—')}</div></div>
<div class="card"><div class="card-k">Polymath home</div><div class="card-v">${esc(stor.polymath_home || '—')}</div></div>
</div>
<h3>Dashboard (read-only)</h3>
<div class="cards">
<div class="card"><div class="card-k">Listen</div><div class="card-v">${esc(dash.host || '—')}:${esc(dash.port ?? '—')}</div></div>
<div class="card"><div class="card-k">RAM (live)</div><div class="card-v">${status && status.dashboard_rss_mb != null ? status.dashboard_rss_mb + ' MB (target < 100)' : esc(dash.rss_bytes != null ? PM.fmtBytes(dash.rss_bytes) : '—')}</div></div>
</div>
<h3>Sandbox defaults (editable)</h3>
<p class="note">Defaults applied when a project omits a sandbox key (decision #18).</p>
<div class="form-grid">
<label>Memory (MB) <input id="sys-memory" type="number" min="64" step="64" value="${esc(sb.memory_mb ?? 512)}"></label>
<label>CPU <input id="sys-cpu" type="number" min="0.1" step="0.1" value="${esc(sb.cpu ?? 1)}"></label>
<label>Max processes <input id="sys-pids" type="number" min="16" step="1" value="${esc(sb.pids ?? 256)}"></label>
<label>Disk limit MB (empty = unset) <input id="sys-disk" type="number" min="0" step="1" value="${sb.disk_mb != null ? esc(sb.disk_mb) : ''}"></label>
<label>Network <select id="sys-network">${['none', 'internal-only', 'full'].map((n) => `<option value="${n}" ${n === (sb.network || 'internal-only') ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
<label>Read-only rootfs <input id="sys-ro" type="checkbox" ${sb.readonly_rootfs !== false ? 'checked' : ''}></label>
<label>Cap drop (comma-separated) <input id="sys-caps" type="text" value="${esc((sb.cap_drop || ['NET_RAW', 'MKNOD']).join(', '))}"></label>
</div>
<button id="sys-save-sandbox" class="primary">Save sandbox defaults</button>
<p id="sys-result-sandbox" class="result"></p>
<h3>Prune policy (editable)</h3>
<div class="form-grid"><label>Prune unused volumes after (days, 0 = never) <input id="sys-prune" type="number" min="0" step="1" value="${esc(g.prune_days ?? 30)}"></label></div>
<div class="row"><button id="sys-save-prune" class="primary">Save prune policy</button><button id="sys-prune-now" class="danger">Prune now</button></div>
<p class="note">Prune drops only volumes unused N days; source, manifests and yamls are never pruned.</p>
<p id="sys-result-prune" class="result"></p>
<h3>Registry (read-only)</h3>
<p>Image transfer: tar over tailnet (no registry — future scope #15).</p>
<h3>Proxy (editable, record-only)</h3>
<div class="form-grid">
<label>http_proxy <input id="sys-http-proxy" type="text" value="${esc(proxy.http_proxy || '')}"></label>
<label>https_proxy <input id="sys-https-proxy" type="text" value="${esc(proxy.https_proxy || '')}"></label>
<label>no_proxy <input id="sys-no-proxy" type="text" value="${esc(proxy.no_proxy || '')}"></label>
</div>
<p class="note">Applies on engine + dashboard restart — restart the engine and dashboard to pick it up. Start scripts do not read this yet.</p>
<button id="sys-save-proxy" class="primary">Save proxy</button>
<p id="sys-result-proxy" class="result"></p>
<h3>Logging level (editable)</h3>
<label>Log level <select id="sys-loglevel">${['info', 'debug', 'error'].map((l) => `<option value="${l}" ${l === (g.log_level || 'info') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<p class="note">Applies on dashboard restart.</p>
<button id="sys-save-loglevel" class="primary">Save log level</button>
<p id="sys-result-loglevel" class="result"></p>
<h3>LiquidRuntime offload (opt-in, decision #56)</h3>
<p class="note">Warm pooled worker container for hot AST offload. Manual-control-first: stays off/advisory unless explicitly opted in.</p>
<div id="sys-liquid-panel"><p class="note">Loading LiquidRuntime status…</p></div>`;

    const saveGlobal = async (patch) => api('/api/global', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    const loadLiquidPanel = async () => {
      const box = $('#sys-liquid-panel');
      if (!box) return;
      try {
        const d = await api('/api/liquid/status');
        const pol = d.policy || {};
        const nodes = (d.status && Array.isArray(d.status.nodes)) ? d.status.nodes : [];
        const loaded = (d.status && Array.isArray(d.status.loaded_nodes)) ? d.status.loaded_nodes : [];
        const badge = d.worker_reachable
          ? `<span class="ok">Worker UP</span> (${loaded.length} loaded, uptime ${esc(d.health && d.health.uptime_s != null ? d.health.uptime_s + 's' : '—')})`
          : `<span class="bad">Worker unreachable</span> (${esc(d.error || 'stopped')})`;
        const rowsHtml = nodes.length
          ? `<table><thead><tr><th>Node</th><th>Heat</th><th>Drift</th><th>State</th><th>Action</th></tr></thead><tbody>` +
            nodes.map((n) => `<tr><td>${esc(n.name)}</td><td>${esc(n.heat_index)}</td><td>${esc(n.drift)}</td><td>${n.is_remote ? 'remote' : 'local'}</td><td>` +
              (n.is_remote
                ? `<button data-liq-snap="${esc(n.name)}">Snapback</button>`
                : `<button data-liq-cleave="${esc(n.name)}">Cleave</button>`) +
              `</td></tr>`).join('') + `</tbody></table>`
          : `<p class="note">No tracked AST nodes in worker DB yet.</p>`;
        box.innerHTML = `<p>${badge}</p>
<div class="form-grid">
<label>Enabled <input id="liq-enabled" type="checkbox" ${pol.enabled ? 'checked' : ''}></label>
<label>Mode <select id="liq-mode">${['off', 'advisory', 'auto'].map((m) => `<option value="${m}" ${m === (pol.mode || 'advisory') ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
<label>Worker URL <input id="liq-url" type="text" value="${esc(pol.worker_url || 'http://127.0.0.1:8797')}"></label>
<label>Hot threshold (ms) <input id="liq-hot" type="number" min="1" step="50" value="${esc(pol.hot_threshold_ms ?? 500)}"></label>
<label>Drift threshold <input id="liq-drift" type="number" min="1" step="100" value="${esc(pol.drift_threshold ?? 1000)}"></label>
</div>
<div class="row"><button id="liq-save" class="primary">Save liquid policy</button><button id="liq-refresh">Refresh</button></div>
<p id="liq-result" class="result"></p>
${rowsHtml}`;
        $('#liq-save').addEventListener('click', () => busySave($('#liq-save'), $('#liq-result'), async () => {
          await api('/api/liquid/policy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled: $('#liq-enabled').checked,
              mode: $('#liq-mode').value,
              worker_url: $('#liq-url').value.trim(),
              hot_threshold_ms: Number($('#liq-hot').value),
              drift_threshold: Number($('#liq-drift').value),
            }),
          });
          await loadLiquidPanel();
        }, 'Liquid policy saved.'));
        $('#liq-refresh').addEventListener('click', () => loadLiquidPanel());
        $$('#sys-liquid-panel [data-liq-cleave]').forEach((b) => b.addEventListener('click', async () => {
          const id = b.dataset.liqCleave;
          try {
            await api('/api/liquid/nodes/' + encodeURIComponent(id) + '/cleave', { method: 'POST' });
            await loadLiquidPanel();
          } catch (e) { resultLine($('#liq-result'), false, 'Cleave failed: ' + e.message); }
        }));
        $$('#sys-liquid-panel [data-liq-snap]').forEach((b) => b.addEventListener('click', async () => {
          const id = b.dataset.liqSnap;
          try {
            await api('/api/liquid/nodes/' + encodeURIComponent(id) + '/snapback', { method: 'POST' });
            await loadLiquidPanel();
          } catch (e) { resultLine($('#liq-result'), false, 'Snapback failed: ' + e.message); }
        }));
      } catch (e) {
        box.innerHTML = `<p class="result bad">Could not load LiquidRuntime status: ${esc(e.message)}</p>`;
      }
    };
    loadLiquidPanel();
    $('#sys-save-sandbox').addEventListener('click', () => busySave($('#sys-save-sandbox'), $('#sys-result-sandbox'), async () => {
      const disk = $('#sys-disk').value === '' ? null : Number($('#sys-disk').value);
      await saveGlobal({ sandbox_defaults: {
        memory_mb: Number($('#sys-memory').value), cpu: Number($('#sys-cpu').value), pids: Number($('#sys-pids').value),
        disk_mb: disk, network: $('#sys-network').value, readonly_rootfs: $('#sys-ro').checked,
        cap_drop: $('#sys-caps').value.split(',').map((s) => s.trim()).filter(Boolean),
      } });
    }, 'Sandbox defaults saved.'));
    $('#sys-save-prune').addEventListener('click', () => busySave($('#sys-save-prune'), $('#sys-result-prune'),
      () => saveGlobal({ prune_days: Number($('#sys-prune').value) }), 'Prune policy saved.'));
    $('#sys-prune-now').addEventListener('click', async () => {
      const days = Number($('#sys-prune').value);
      if (!PM.confirmOnce('Prune now? Volumes unused for ' + days + ' day(s) are dropped. Source, manifests and yamls are never pruned.')) return;
      try {
        const d = await api('/api/system/prune', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days }) });
        resultLine($('#sys-result-prune'), true, 'Prune job queued: ' + d.job.id + ' — watch it in Live logs.');
      } catch (e) { resultLine($('#sys-result-prune'), false, 'Not queued — ' + e.message); }
    });
    $('#sys-save-proxy').addEventListener('click', () => busySave($('#sys-save-proxy'), $('#sys-result-proxy'), () => saveGlobal({ proxy: {
      http_proxy: $('#sys-http-proxy').value.trim() || null,
      https_proxy: $('#sys-https-proxy').value.trim() || null,
      no_proxy: $('#sys-no-proxy').value.trim() || null,
    } }), 'Proxy saved. Applies on engine + dashboard restart — restart the engine and dashboard to pick it up.'));
    $('#sys-save-loglevel').addEventListener('click', () => busySave($('#sys-save-loglevel'), $('#sys-result-loglevel'),
      () => saveGlobal({ log_level: $('#sys-loglevel').value }), 'Log level saved. Applies on dashboard restart.'));
  };
})();
