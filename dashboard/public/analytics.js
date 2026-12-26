// analytics.js — Analytics view: live + history for the Docker
// environment's performance. Vanilla JS, no chart library: two small
// canvas line charts (CPU %, RAM) + a per-container table + engine
// cards. All numbers come from /api/analytics/* (real nerdctl /
// containerd data). Metrics the engine does not expose on this host
// show as "n/a — engine does not expose it", never an invented number.
// Only talks to other files through window.PM.
'use strict';

(function () {
  const PM = window.PM;
  const $ = PM.$;
  const $$ = PM.$$;
  const esc = PM.esc;
  const api = PM.api;

  const NA_STATS = 'n/a — engine does not expose it';
  let range = '1h';
  let selectedContainer = null;
  let snapshotTimer = null;
  let historyTimer = null;
  let lastHistory = null;

  function fmtUptime(s) {
    if (s == null) return '—';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + sec + 's';
    return sec + 's';
  }
  function fmtTime(t) {
    const d = new Date(t);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  // Tiny canvas line chart. points: [[t, value|null], ...]. Nulls break
  // the line (gaps, not zeros). Returns false when there is nothing to draw.
  function drawChart(canvas, points, opts) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width = canvas.clientWidth * (window.devicePixelRatio || 1);
    const H = canvas.height = 220 * (window.devicePixelRatio || 1);
    ctx.clearRect(0, 0, W, H);
    const vals = points.map((p) => p[1]).filter((v) => v != null);
    const padL = 64 * (window.devicePixelRatio || 1);
    const padR = 12 * (window.devicePixelRatio || 1);
    const padT = 12 * (window.devicePixelRatio || 1);
    const padB = 24 * (window.devicePixelRatio || 1);
    ctx.font = `${11 * (window.devicePixelRatio || 1)}px sans-serif`;
    if (!points.length || !vals.length) {
      ctx.fillStyle = '#9aa5ad';
      ctx.fillText('No data in this range yet — samples land every 30 s.', padL, H / 2);
      return false;
    }
    let min = Math.min(...vals);
    let max = Math.max(...vals);
    if (max === min) { max = min + 1; min = Math.max(0, min - 1); }
    const t0 = points[0][0];
    const t1 = points[points.length - 1][0] || t0 + 1;
    const x = (t) => padL + ((t - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
    const y = (v) => padT + (1 - (v - min) / (max - min)) * (H - padT - padB);
    // Gridlines + y labels (3 ticks).
    ctx.strokeStyle = '#2c343c';
    ctx.fillStyle = '#9aa5ad';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 2; i++) {
      const v = min + ((max - min) * i) / 2;
      const yy = y(v);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
      ctx.fillText(opts.fmt(v), 4, yy + 4);
    }
    // X labels: first / middle / last.
    ctx.fillText(fmtTime(t0), padL, H - 6);
    ctx.fillText(fmtTime((t0 + t1) / 2), (W - padL - padR) / 2 + padL - 16, H - 6);
    ctx.fillText(fmtTime(t1), W - padR - 34, H - 6);
    // Line.
    ctx.strokeStyle = opts.color;
    ctx.lineWidth = 2 * (window.devicePixelRatio || 1);
    ctx.beginPath();
    let pen = false;
    for (const [t, v] of points) {
      if (v == null) { pen = false; continue; }
      if (!pen) { ctx.moveTo(x(t), y(v)); pen = true; }
      else ctx.lineTo(x(t), y(v));
    }
    ctx.stroke();
    return true;
  }

  function cell(v, fmt) {
    if (v == null) return '<span class="note">' + NA_STATS + '</span>';
    return esc(fmt ? fmt(v) : String(v));
  }

  async function loadSnapshot() {
    try {
      const d = await api('/api/analytics/snapshot');
      const t = d.totals || {};
      $('#analytics-engine').innerHTML = [
        ['Engine', d.engine && d.engine.nerdctl_ok ? 'containerd ' + (d.engine.containerd_running ? 'running' : 'DOWN') + ' · nerdctl ' + (d.engine.server_version || '?') : 'engine down'],
        ['Containers', (t.running ?? '—') + ' running / ' + (t.containers ?? '—') + ' total'],
        ['Disk used', t.disk_used_percent != null ? t.disk_used_percent + '% · ' + PM.fmtBytes(t.disk_avail_bytes) + ' free' : '—'],
        ['Host RAM available', t.mem_available_bytes != null ? PM.fmtBytes(t.mem_available_bytes) + ' / ' + PM.fmtBytes(t.mem_total_bytes) : '—'],
        ['Last sample', d.sample_at ? new Date(d.sample_at).toLocaleTimeString() + ' (' + (d.sample_age_s ?? '?') + ' s ago)' : 'no sample yet'],
        ['Samples kept', (d.samples_kept ?? 0) + ' (1 per 30 s, max 24 h)'],
      ].map(([k, v]) => `<div class="card"><div class="card-k">${esc(k)}</div><div class="card-v">${esc(v)}</div></div>`).join('');
      const rows = d.containers || [];
      if (!selectedContainer || !rows.some((c) => c.name === selectedContainer)) {
        selectedContainer = (rows.find((c) => String(c.status || '').startsWith('Up')) || rows[0] || {}).name || null;
      }
      const sel = $('#analytics-container');
      const cur = sel.value;
      sel.innerHTML = rows.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}${String(c.status || '').startsWith('Up') ? '' : ' (' + esc(c.status || 'not running') + ')'}</option>`).join('');
      if ([...sel.options].some((o) => o.value === (cur || selectedContainer))) sel.value = cur || selectedContainer;
      selectedContainer = sel.value || selectedContainer;
      $('#analytics-table').innerHTML = rows.length === 0 ? '<p>No containers.</p>'
        : '<table><thead><tr><th>Container</th><th>CPU %</th><th>RAM used / limit</th><th>Uptime</th><th>Restarts</th><th>Image size</th><th>Network I/O (rx / tx)</th><th>Block I/O (r / w)</th><th>PIDs</th></tr></thead><tbody>' +
          rows.map((c) => {
            const running = String(c.status || '').startsWith('Up');
            const net = (c.net_rx_bytes == null && c.net_tx_bytes == null) ? '<span class="note">' + NA_STATS + '</span>'
              : esc(PM.fmtBytes(c.net_rx_bytes)) + ' / ' + esc(PM.fmtBytes(c.net_tx_bytes));
            const blk = (c.block_read_bytes == null && c.block_write_bytes == null) ? '<span class="note">' + NA_STATS + '</span>'
              : esc(PM.fmtBytes(c.block_read_bytes)) + ' / ' + esc(PM.fmtBytes(c.block_write_bytes));
            return `<tr><td>${esc(c.name)}<br><span class="note">${esc(c.image || '')} · ${esc(c.status || '')}</span></td>` +
              `<td>${cell(c.cpu_percent, (v) => v.toFixed(1) + '%')}</td>` +
              `<td>${c.mem_usage_bytes == null ? '<span class="note">' + NA_STATS + '</span>'
                : esc(PM.fmtBytes(c.mem_usage_bytes)) + (c.mem_limit_bytes ? ' / ' + esc(PM.fmtBytes(c.mem_limit_bytes)) : ' (no limit)')}</td>` +
              `<td>${running ? esc(fmtUptime(c.uptime_s)) : '—'}</td>` +
              `<td>${c.restarts == null ? '—' : esc(c.restarts)}</td>` +
              `<td>${c.image_bytes == null ? '—' : esc(PM.fmtBytes(c.image_bytes))}</td>` +
              `<td>${net}</td><td>${blk}</td>` +
              `<td>${cell(c.pids)}</td></tr>`;
          }).join('') + '</tbody></table>' +
          '<p class="note">CPU, RAM, block I/O and PIDs come from <code>nerdctl stats</code> where the engine exposes them (laptop), ' +
          'or from the kernel <code>/proc</code> counters on this VM, where the engine exposes nothing (zero cgroup controllers) — ' +
          'CPU % is the tick delta over the sample interval, RAM is the summed RSS of the container\u2019s process tree. ' +
          'Network I/O stays \u201cn/a\u201d on this VM: host networking shares one network namespace, so per-container traffic cannot be separated. ' +
          'Uptime, restart count and image size are real on every host.</p>';
      return d;
    } catch (e) {
      $('#analytics-engine').innerHTML = '<p class="bad">Failed to load analytics: ' + esc(e.message) + '</p>';
      return null;
    }
  }

  async function loadHistory() {
    try {
      const d = await api('/api/analytics/history?range=' + range);
      lastHistory = d;
      const series = (d.containers && selectedContainer && d.containers[selectedContainer]) || null;
      const cpuPts = series ? series.cpu : [];
      const memPts = series ? series.mem : [];
      const cpuOk = drawChart($('#analytics-chart-cpu'), cpuPts, { color: '#4da3ff', fmt: (v) => v.toFixed(1) + '%' });
      const memOk = drawChart($('#analytics-chart-mem'), memPts, { color: '#3fb68b', fmt: (v) => PM.fmtBytes(v) });
      $('#analytics-chart-note').textContent = !series
        ? 'Pick a container to chart it.'
        : (!cpuOk && !memOk)
          ? 'No CPU/RAM history for ' + selectedContainer + ' in this range — the engine reported no counters for that sample (on this VM the /proc fallback needs two samples before CPU % appears). Uptime / restarts / image size above are still real.'
          : 'Showing ' + d.points + ' samples (' + range + ', 1 sample per 30 s). Gaps mean the container was not running or the engine reported no counters for that sample.';
    } catch (e) {
      $('#analytics-chart-note').textContent = 'History failed to load: ' + e.message;
    }
  }

  async function loadAnalytics() {
    await loadSnapshot();
    await loadHistory();
    if (snapshotTimer) clearInterval(snapshotTimer);
    if (historyTimer) clearInterval(historyTimer);
    // Snapshot every 10 s, history every 30 s — only while this view is open.
    snapshotTimer = setInterval(() => { if (PM.currentMode() === 'analytics') loadSnapshot(); }, 10000);
    historyTimer = setInterval(() => { if (PM.currentMode() === 'analytics') loadHistory(); }, 30000);
  }
  PM.loadAnalytics = loadAnalytics;

  document.addEventListener('DOMContentLoaded', () => {
    const rangeBtns = $$('#analytics-range button');
    rangeBtns.forEach((b) => b.addEventListener('click', () => {
      rangeBtns.forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      range = b.dataset.range;
      loadHistory();
    }));
    const sel = $('#analytics-container');
    if (sel) sel.addEventListener('change', () => { selectedContainer = sel.value; loadHistory(); });
  });
})();
