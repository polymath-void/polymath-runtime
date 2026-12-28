// dashboard/lib/liquid.mjs — LiquidRuntime Scope B control plane (decisions #55-#57).
// Zero external dependencies; lightweight stdlib HTTP bridge to liquid-worker (:8797).
import http from 'node:http';
import path from 'node:path';

export const LIQUID_MODES = new Set(['off', 'advisory', 'auto']);
export const DEFAULT_LIQUID_POLICY = {
  enabled: false,
  mode: 'advisory',
  worker_url: 'http://127.0.0.1:8797',
  hot_threshold_ms: 500,
  drift_threshold: 1000,
  auto_cleave_projects: [],
  updated_at: null,
};

export function isAllowedLiquidWorkerUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  const m = host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const b = Number(m[1]);
    return b >= 64 && b <= 127;
  }
  return false;
}

export function liquidFetchJson(baseUrl, subPath, { method = 'GET', body = null, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    if (!isAllowedLiquidWorkerUrl(baseUrl)) {
      return resolve({ ok: false, status: 400, error: 'worker_url must target loopback or Tailscale CGNAT' });
    }
    let target;
    try {
      const cleanBase = String(baseUrl).replace(/\/+$/, '');
      target = new URL(cleanBase + subPath);
    } catch (e) {
      return resolve({ ok: false, status: 400, error: e.message });
    }
    const payload = body != null ? JSON.stringify(body) : null;
    const headers = { Accept: 'application/json' };
    if (payload != null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (process.env.LIQUID_AUTH_TOKEN) {
      headers.Authorization = `Bearer ${process.env.LIQUID_AUTH_TOKEN}`;
    }
    const req = http.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers,
      timeout: timeoutMs,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = raw.trim() ? JSON.parse(raw) : {}; } catch { data = { raw }; }
        const ok = resp.statusCode >= 200 && resp.statusCode < 300;
        resolve({ ok, status: resp.statusCode, data, error: ok ? null : (data && data.error) || `HTTP ${resp.statusCode}` });
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`timeout after ${timeoutMs}ms`)); });
    req.on('error', (err) => resolve({ ok: false, status: 0, data: null, error: err.message }));
    if (payload != null) req.write(payload);
    req.end();
  });
}

export function createLiquidControl({ stateDir, readJsonFile, writeJsonFile, logAction, readJsonBodySafe, json, errJson, nowIso }) {
  const policyFile = () => path.join(stateDir, 'liquid-policy.json');

  async function readLiquidPolicy() {
    const stored = await readJsonFile(policyFile(), {});
    return {
      ...DEFAULT_LIQUID_POLICY,
      ...(stored && typeof stored === 'object' ? stored : {}),
      auto_cleave_projects: Array.isArray(stored && stored.auto_cleave_projects) ? stored.auto_cleave_projects : [],
    };
  }

  async function computeLiquidIssues() {
    const issues = [];
    try {
      const lPol = await readLiquidPolicy();
      if (!lPol.enabled || lPol.mode === 'off') return issues;
      const lSt = await liquidFetchJson(lPol.worker_url, '/status', { timeoutMs: 1200 });
      if (!lSt.ok) {
        issues.push({
          severity: 'medium', kind: 'liquid-worker-down',
          title: 'LiquidRuntime worker unreachable',
          detail: `${lPol.worker_url}/status failed: ${lSt.error || 'connection failed'}. Offloaded nodes fall back to local execution.`,
        });
        return issues;
      }
      const nowSec = Date.now() / 1000;
      const events = Array.isArray(lSt.data && lSt.data.recent_events) ? lSt.data.recent_events : [];
      const recentSnaps = events.filter((e) => e.event_type === 'SNAPBACK_TO_LOCAL' && (nowSec - Number(e.created_at || 0)) <= 900);
      if (recentSnaps.length) {
        const names = [...new Set(recentSnaps.map((e) => e.node_name || String(e.node_id || '?')))].slice(0, 5).join(', ');
        issues.push({
          severity: 'medium', kind: 'liquid-snapback',
          title: `LiquidRuntime snapback (${recentSnaps.length} in 15m)`,
          detail: `Node(s) snapped back to local: ${names}. Check worker logs or health.`,
        });
      }
      const nodes = Array.isArray(lSt.data && lSt.data.nodes) ? lSt.data.nodes : [];
      const flapping = nodes.filter((n) => Number(n.cleave_count || 0) >= 3);
      if (flapping.length) {
        issues.push({
          severity: 'medium', kind: 'liquid-flapping',
          title: `LiquidRuntime cleave flapping (${flapping.length} node(s))`,
          detail: flapping.map((n) => `${n.name} (${n.cleave_count}x)`).slice(0, 5).join(', '),
        });
      }
    } catch { /* never break /api/issues */ }
    return issues;
  }

  async function liquidRoute(req, res, method, p) {
    if (method === 'GET' && p === '/api/liquid/policy') {
      const policy = await readLiquidPolicy();
      return json(res, 200, { ok: true, at: nowIso(), policy });
    }
    if (method === 'POST' && p === '/api/liquid/policy') {
      const parsed = await readJsonBodySafe(req);
      if (!parsed.ok) return errJson(res, 400, parsed.error);
      const cur = await readLiquidPolicy();
      const b = parsed.body || {};
      const next = { ...cur };
      if (b.enabled !== undefined) next.enabled = Boolean(b.enabled);
      if (b.mode !== undefined) {
        const m = String(b.mode).trim();
        if (!LIQUID_MODES.has(m)) return errJson(res, 400, `mode must be one of off, advisory, auto (got ${m})`);
        next.mode = m;
      }
      if (b.worker_url !== undefined) {
        const u = String(b.worker_url).trim();
        if (!isAllowedLiquidWorkerUrl(u)) return errJson(res, 400, 'worker_url must be http(s) on loopback or Tailscale (100.64.0.0/10)');
        next.worker_url = u.replace(/\/+$/, '');
      }
      if (b.hot_threshold_ms !== undefined) {
        const v = Number(b.hot_threshold_ms);
        if (!Number.isFinite(v) || v <= 0) return errJson(res, 400, 'hot_threshold_ms must be > 0');
        next.hot_threshold_ms = v;
      }
      if (b.drift_threshold !== undefined) {
        const v = Number(b.drift_threshold);
        if (!Number.isFinite(v) || v <= 0) return errJson(res, 400, 'drift_threshold must be > 0');
        next.drift_threshold = v;
      }
      if (b.auto_cleave_projects !== undefined) {
        if (!Array.isArray(b.auto_cleave_projects)) return errJson(res, 400, 'auto_cleave_projects must be an array');
        next.auto_cleave_projects = b.auto_cleave_projects.map((s) => String(s).trim()).filter(Boolean);
      }
      next.updated_at = nowIso();
      await writeJsonFile(policyFile(), next);
      await logAction({ kind: 'liquid.policy', enabled: next.enabled, mode: next.mode, worker_url: next.worker_url });
      return json(res, 200, { ok: true, at: nowIso(), policy: next });
    }
    if (method === 'GET' && p === '/api/liquid/status') {
      const policy = await readLiquidPolicy();
      const health = await liquidFetchJson(policy.worker_url, '/health', { timeoutMs: 1500 });
      const status = health.ok ? await liquidFetchJson(policy.worker_url, '/status', { timeoutMs: 1500 }) : null;
      return json(res, 200, {
        ok: true,
        at: nowIso(),
        policy,
        worker_reachable: health.ok,
        health: health.ok ? health.data : null,
        status: status && status.ok ? status.data : null,
        error: health.ok ? (status && !status.ok ? status.error : null) : health.error,
      });
    }
    if (method === 'GET' && p === '/api/liquid/nodes') {
      const policy = await readLiquidPolicy();
      const status = await liquidFetchJson(policy.worker_url, '/status', { timeoutMs: 1500 });
      const d = status.ok && status.data ? status.data : {};
      return json(res, 200, {
        ok: true,
        at: nowIso(),
        policy_enabled: policy.enabled,
        policy_mode: policy.mode,
        worker_reachable: status.ok,
        error: status.ok ? null : status.error,
        nodes: Array.isArray(d.nodes) ? d.nodes : [],
        loaded_nodes: Array.isArray(d.loaded_nodes) ? d.loaded_nodes : [],
        recent_events: Array.isArray(d.recent_events) ? d.recent_events : [],
      });
    }
    const mCleave = p.match(/^\/api\/liquid\/nodes\/([^/]+)\/cleave$/);
    if (method === 'POST' && mCleave) {
      const nodeId = decodeURIComponent(mCleave[1]);
      const policy = await readLiquidPolicy();
      const r = await liquidFetchJson(policy.worker_url, '/cleave', {
        method: 'POST',
        body: { node_id: nodeId, remote_url: `${policy.worker_url.replace(/\/+$/, '')}/invoke` },
        timeoutMs: 4000,
      });
      await logAction({ kind: 'liquid.cleave', node: nodeId, ok: r.ok, error: r.error || null });
      if (!r.ok) return errJson(res, r.status || 502, `liquid cleave failed: ${r.error}`);
      return json(res, 200, { ok: true, at: nowIso(), result: r.data });
    }
    const mSnap = p.match(/^\/api\/liquid\/nodes\/([^/]+)\/snapback$/);
    if (method === 'POST' && mSnap) {
      const nodeId = decodeURIComponent(mSnap[1]);
      const policy = await readLiquidPolicy();
      const r = await liquidFetchJson(policy.worker_url, '/snapback', {
        method: 'POST',
        body: { node_id: nodeId, reason: 'dashboard_manual_snapback' },
        timeoutMs: 4000,
      });
      await logAction({ kind: 'liquid.snapback', node: nodeId, ok: r.ok, error: r.error || null });
      if (!r.ok) return errJson(res, r.status || 502, `liquid snapback failed: ${r.error}`);
      return json(res, 200, { ok: true, at: nowIso(), result: r.data });
    }
    return null;
  }

  return { readLiquidPolicy, computeLiquidIssues, liquidRoute };
}
