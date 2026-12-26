// logs.js — Logs Management (polish). Per-container viewer (live tail +
// scrollback + search + download), central aggregate across containers,
// and rotation settings. All lines come from `nerdctl logs` via the
// /api/logs/* routes — never mocked. A container with no output shows
// "no logs yet". Communicates only through window.PM.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const $$ = PM.$$;
  const esc = PM.esc;
  const api = PM.api;
  const fmtBytes = PM.fmtBytes;

  // ---- per-container viewer ----
  let pcLiveSource = null;
  let pcLoadedLines = [];
  let pcCurrent = null;

  function pcStopLive() {
    if (pcLiveSource) { pcLiveSource.close(); pcLiveSource = null; }
    const b = $('#pc-live-toggle');
    if (b) b.textContent = 'Start live tail';
  }
  function pcRender() {
    const view = $('#pc-view');
    const q = ($('#pc-search').value || '').trim().toLowerCase();
    const lines = q ? pcLoadedLines.filter((l) => l.toLowerCase().includes(q)) : pcLoadedLines;
    if (pcLoadedLines.length === 0) {
      view.textContent = 'no logs yet';
    } else if (lines.length === 0) {
      view.textContent = 'no lines match "' + $('#pc-search').value + '" in the loaded ' + pcLoadedLines.length + ' lines — clear the search or load more.';
    } else {
      view.textContent = lines.join('\n');
    }
    $('#pc-status').textContent = pcCurrent
      ? pcLoadedLines.length + ' lines loaded for ' + pcCurrent + (q ? ' · ' + lines.length + ' match the search' : '') + (pcLiveSource ? ' · LIVE' : '')
      : '';
    view.scrollTop = view.scrollHeight;
  }
  async function pcLoad() {
    const name = $('#pc-container').value;
    if (!name) return;
    pcStopLive();
    pcCurrent = name;
    const tail = $('#pc-tail').value;
    const view = $('#pc-view');
    view.textContent = 'Loading…';
    try {
      const d = await api('/api/logs/container/' + encodeURIComponent(name) + '?tail=' + encodeURIComponent(tail));
      pcLoadedLines = d.lines || [];
      pcRender();
    } catch (e) {
      view.textContent = 'Could not load logs: ' + e.message;
      $('#pc-status').textContent = '';
    }
  }
  function pcStartLive() {
    const name = $('#pc-container').value;
    if (!name) return;
    pcStopLive();
    pcCurrent = name;
    pcLoadedLines = [];
    const view = $('#pc-view');
    view.textContent = '';
    // The stream replays the last 100 lines, then follows new output —
    // that replay IS the scrollback for live mode; older lines come
    // from Load (tail) above.
    pcLiveSource = new EventSource('/api/containers/' + encodeURIComponent(name) + '/logs/stream');
    pcLiveSource.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.line === undefined) return;
        // Same nerdctl warning filter as the tail path — it is
        // nerdctl talking, not the container.
        if (/^time="[^"]*" level=warning msg="Currently, `nerdctl logs` only supports/.test(d.line)) return;
        pcLoadedLines.push(d.line);
        if (pcLoadedLines.length > 2000) pcLoadedLines = pcLoadedLines.slice(-2000);
        pcRender();
      } catch { /* ignore malformed SSE frames */ }
    };
    pcLiveSource.addEventListener('done', () => {
      view.textContent += '\n[log stream ended — container stopped or logs closed]\n';
      pcStopLive(); pcRender();
    });
    pcLiveSource.onerror = () => { view.textContent += '\n[stream lost — reconnecting]\n'; };
    $('#pc-live-toggle').textContent = 'Stop live tail';
    $('#pc-status').textContent = 'LIVE — streaming ' + name;
  }
  function pcDownload() {
    const name = $('#pc-container').value;
    if (!name) return;
    // Plain navigation: the server answers with a text/plain attachment.
    window.location.href = '/api/logs/container/' + encodeURIComponent(name) + '/download?tail=10000';
  }

  // ---- central aggregate ----
  let aggTimer = null;
  async function aggLoad() {
    const view = $('#agg-view');
    const container = $('#agg-container').value;
    const q = ($('#agg-search').value || '').trim();
    view.textContent = 'Loading…';
    try {
      const params = new URLSearchParams();
      if (container) params.set('container', container);
      if (q) params.set('q', q);
      const d = await api('/api/logs/all?' + params.toString());
      const lines = d.lines || [];
      if (lines.length === 0) {
        view.textContent = d.empty_containers && d.empty_containers.length === d.containers.length
          ? 'no logs yet — none of the containers have produced output'
          : 'no lines match' + (q ? ' "' + q + '"' : '') + (container ? ' for ' + container : '');
      } else {
        view.textContent = lines.map((l) => '[' + l.container + ']' + (l.at ? ' ' + l.at : '') + ' ' + l.line).join('\n');
      }
      $('#agg-status').textContent = lines.length + ' lines from ' + (d.containers || []).length + ' container(s)'
        + (d.truncated ? ' · truncated to the aggregate cap (' + lines.length + ' shown)' : '')
        + ((d.empty_containers || []).length ? ' · no logs yet: ' + d.empty_containers.join(', ') : '');
    } catch (e) {
      view.textContent = 'Could not load aggregate logs: ' + e.message;
      $('#agg-status').textContent = '';
    }
    view.scrollTop = view.scrollHeight;
  }
  function aggSetAuto(on) {
    if (aggTimer) { clearInterval(aggTimer); aggTimer = null; }
    if (on) aggTimer = setInterval(() => { if (!document.hidden) aggLoad(); }, 5000);
  }

  // ---- rotation ----
  async function rotLoad() {
    try {
      const cfg = await api('/api/logs/config');
      $('#rot-max-lines').value = cfg.config.max_lines_per_container;
      $('#rot-max-bytes').value = cfg.config.max_bytes_per_container;
      $('#rot-note').textContent = cfg.engine_cap + ' Cap lives in ' + cfg.config_file + '; snapshots in ' + cfg.snapshot_dir + '.';
      const st = await api('/api/logs/status');
      $('#rot-table').innerHTML = (st.containers || []).length === 0 ? '<p>No containers.</p>'
        : '<table><thead><tr><th>Container</th><th>Status</th><th>Stored snapshot</th><th>Engine log file</th></tr></thead><tbody>' +
          st.containers.map((c) => '<tr><td>' + esc(c.name) + '</td><td>' + esc(c.status || '') + '</td><td>' +
            (c.stored_snapshot ? fmtBytes(c.stored_snapshot.bytes) : '—') + '</td><td>' +
            (c.engine_log ? (c.engine_log.bytes != null ? fmtBytes(c.engine_log.bytes) : 'size unreadable (root-owned)') : '—') + '</td></tr>').join('') + '</tbody></table>';
    } catch (e) {
      $('#rot-note').textContent = 'Could not load rotation status: ' + e.message;
    }
  }
  async function rotSave() {
    const lines = Number($('#rot-max-lines').value);
    const bytes = Number($('#rot-max-bytes').value);
    try {
      const d = await api('/api/logs/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ max_lines_per_container: lines, max_bytes_per_container: bytes }) });
      $('#rot-result').textContent = 'Saved — cap is now ' + d.config.max_lines_per_container + ' lines / ' + fmtBytes(d.config.max_bytes_per_container) + ' per container (dashboard snapshots).';
      rotLoad();
    } catch (e) { $('#rot-result').textContent = 'Save failed: ' + e.message; }
  }
  async function rotPrune() {
    try {
      const d = await api('/api/logs/rotate', { method: 'POST' });
      $('#rot-result').textContent = 'Pruned ' + d.report.length + ' snapshot(s). ' + (d.note || '');
      rotLoad();
    } catch (e) { $('#rot-result').textContent = 'Prune failed: ' + e.message; }
  }

  // ---- panels ----
  async function loadLogsPanels() {
    try {
      const cons = await api('/api/containers');
      const names = (cons.items || []).map((c) => c.name || c.id).filter(Boolean);
      const sel = $('#pc-container');
      const cur = sel.value;
      sel.innerHTML = names.map((n) => '<option value="' + esc(n) + '">' + esc(n) + '</option>').join('');
      if (names.includes(cur)) sel.value = cur;
      else if (pcCurrent && names.includes(pcCurrent)) sel.value = pcCurrent;
      const agg = $('#agg-container');
      const aggCur = agg.value;
      agg.innerHTML = '<option value="">All containers</option>' + names.map((n) => '<option value="' + esc(n) + '">' + esc(n) + '</option>').join('');
      if (names.includes(aggCur)) agg.value = aggCur;
      if (pcCurrent && names.includes(pcCurrent)) { /* keep viewer on its container */ }
      else if (names.length && !pcCurrent) { pcCurrent = names[0]; }
      rotLoad();
    } catch (e) {
      $('#pc-status').textContent = 'Could not list containers: ' + e.message;
    }
  }
  PM.loadLogsPanels = loadLogsPanels;

  // Open the per-container viewer for a container (used by the
  // Maintenance Logs button and the Simple view Logs button): switch to
  // Advanced → Live logs, select the container, load its tail.
  PM.openContainerLogs = async function (name) {
    if (PM.showMode) PM.showMode('advanced');
    $$('#tabs .tab').forEach((x) => x.classList.remove('active'));
    $$('.view').forEach((x) => x.classList.remove('active'));
    const tab = $$('#tabs .tab').find((t) => t.dataset.view === 'logs');
    if (tab) tab.classList.add('active');
    $('#view-logs').classList.add('active');
    if (PM.loadView) PM.loadView('logs');
    await loadLogsPanels();
    const sel = $('#pc-container');
    if ([...sel.options].some((o) => o.value === name)) sel.value = name;
    else if (sel.options.length) { /* unknown name — keep the first */ }
    await pcLoad();
    $('#logs-viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Static wiring (elements live in index.html #view-logs).
  document.addEventListener('DOMContentLoaded', () => {
    const loadBtn = $('#pc-load');
    if (!loadBtn) return; // markup not present — panels not mounted
    loadBtn.addEventListener('click', pcLoad);
    $('#pc-container').addEventListener('change', pcLoad);
    $('#pc-tail').addEventListener('change', pcLoad);
    $('#pc-search').addEventListener('input', pcRender);
    $('#pc-live-toggle').addEventListener('click', () => { if (pcLiveSource) { pcStopLive(); pcLoad(); } else pcStartLive(); });
    $('#pc-download').addEventListener('click', pcDownload);
    $('#pc-more').addEventListener('click', () => {
      // Scrollback: step the tail up (500 → 1000 → 5000) and reload.
      const sel = $('#pc-tail');
      const order = ['100', '500', '1000', '5000'];
      const next = order[Math.min(order.indexOf(sel.value) + 1, order.length - 1)];
      sel.value = next;
      pcLoad();
    });
    $('#agg-refresh').addEventListener('click', aggLoad);
    $('#agg-search').addEventListener('input', () => { /* applied on Refresh — server-side filter */ });
    $('#agg-container').addEventListener('change', aggLoad);
    $('#agg-auto').addEventListener('change', (ev) => aggSetAuto(ev.target.checked));
    $('#rot-save').addEventListener('click', rotSave);
    $('#rot-prune').addEventListener('click', rotPrune);
  });
})();
