// server.mjs — Polymath Runtime dashboard (control plane).
// Node.js stdlib HTTP only. No dependencies, no framework.
// PLAN.md §11, decisions #4/#5/#18/#19. Container from day one (#19);
// this file is developed/tested with host node, but must never depend
// on a host Node install at run time — see dashboard/Dockerfile.
// Stdlib only: node:http, node:fs, node:child_process, node:path, node:url.
// State lives in dashboard/state/ (workspace, survives VM restarts).
// NEVER: dockerd/docker.io, Docker Hub pulls at run time, anything from
// docker-live-projects. Engine access is ONLY via the bundled nerdctl.
//
// SPLIT (2026-12-27, architecture review ADR-004): this file was a
// 4,880-line god-file. It is now wiring only — the request handler
// dispatches to sub-routers in dashboard/lib/, and every domain lives
// in its own focused module (each < 600 lines):
//   lib/config.mjs         env-derived constants (incl. XPRA_IPC_MODE)
//   lib/util.mjs           small helpers + http/json/error helpers
//   lib/yaml.mjs           minimal YAML parse/dump + polymath.yaml validation
//   lib/nerdctl.mjs        nerdctl wrapper + exec/spawn helpers
//   lib/jobs.mjs           job queue + worker (multi-step runner injected)
//   lib/system.mjs         engine status, images/containers/volumes, prun
//   lib/projects.mjs       project registry + polymath.yaml + health/issues
//   lib/xpra.mjs           Xpra reverse proxy + display status
//   lib/desktop.mjs        desktop catalog, app state, Xpra windows, launch
//   lib/install-core.mjs   install constants, records, apt/deb probes
//   lib/install-detect.mjs GitHub detection, .deb upload, YAML/Dockerfile gen
//   lib/install-steps.mjs  install step fns (resolve/fetch/build/verify/...)
//   lib/install-remove.mjs remove steps, failure cleanup, multi-step runner
//   lib/analytics.mjs      30 s sampler + /api/analytics routes
//   lib/routes-core.mjs    status/projects/images/containers/config routes
//   lib/routes-ops.mjs     container logs stream + /api/logs/* + exec/stats
//   lib/routes-jobs.mjs    jobs, global settings, engine restart/prune/log
//   lib/routes-desktop.mjs desktop apps/windows/settings + launcher
//   lib/routes-install.mjs self-service install + /api/installs/*
//   lib/routes-liquid.mjs  LiquidRuntime /api/liquid/* control plane
// The split is mechanical (blocks moved verbatim, imports computed);
// behaviour is unchanged — see tests/dashboard.test.mjs.

import http from 'node:http';
import { HOST, PORT, PROJECT_HOME } from './lib/config.mjs';
import { ensureState, errJson, isAllowedRemote, json, logAction, nowIso, serveStatic } from './lib/util.mjs';
import { proxyToXpra, proxyXpraUpgrade, xpraStatus } from './lib/xpra.mjs';
import { routeCore } from './lib/routes-core.mjs';
import { routeOps } from './lib/routes-ops.mjs';
import { routeJobs } from './lib/routes-jobs.mjs';
import { routeDesktop } from './lib/routes-desktop.mjs';
import { routeInstall } from './lib/routes-install.mjs';
import { routeLiquid } from './lib/routes-liquid.mjs';
import { registerMultiStepRunner } from './lib/jobs.mjs';
import { runMultiStepJob } from './lib/install-remove.mjs';
import { startAnalyticsSampler } from './lib/analytics.mjs';

// Multi-step jobs (app-install / app-remove) run in install-remove.mjs.
// jobs.mjs must not import it (install-remove imports jobs), so the
// runner is injected here, at boot, before the server listens.
registerMultiStepRunner(runMultiStepJob);

async function handle(req, res) {
  const remote = req.socket.remoteAddress || '';
  if (!isAllowedRemote(remote)) {
    await logAction({ kind: 'access.denied', remote, path: req.url });
    return errJson(res, 403, 'forbidden: tailnet or loopback only');
  }
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const method = req.method;

  try {
    // ---- Xpra display proxy (xpra-builtin-design §3/#50) ----
    // /xpra/ lives INSIDE this server — the dashboard forwards HTTP
    // (and the websocket upgrade, below) to the Xpra HTML5 client.
    // /xpra without the slash redirects so relative asset paths
    // resolve under /xpra/ instead of /.
    if (p === '/xpra') {
      res.writeHead(302, { Location: '/xpra/' + (u.search || '') });
      return res.end();
    }
    if (p.startsWith('/xpra/')) return proxyToXpra(req, res);

    // ---- static frontend (generalized, gui-design §4.2) ----
    if (method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);

    // ---- health (curl check target) ----
    if (method === 'GET' && p === '/api/health') return json(res, 200, { ok: true, service: 'polymath-dashboard', at: nowIso(), port: PORT });

    // ---- Xpra display status (xpra-builtin-design §3 link contract) ----
    if (method === 'GET' && p === '/api/display/xpra') return json(res, 200, { ok: true, ...(await xpraStatus()) });

    // ---- sub-routers (dashboard/lib/routes-*.mjs) ----
    // Each router responds and returns, or falls through untouched.
    // A response is detected by res.headersSent — that covers both
    // ended JSON responses and open SSE streams (container/job log
    // streams send headers and keep the socket open; no later router
    // matches their path, but the check stops the fall-through to
    // the 404 below, which would otherwise writeHead on sent headers).
    await routeCore(req, res, method, p, u);
    if (res.headersSent) return;
    await routeOps(req, res, method, p, u);
    if (res.headersSent) return;
    await routeJobs(req, res, method, p, u);
    if (res.headersSent) return;
    await routeDesktop(req, res, method, p, u);
    if (res.headersSent) return;
    await routeInstall(req, res, method, p, u);
    if (res.headersSent) return;
    await routeLiquid(req, res, method, p, u);
    if (res.headersSent) return;

    return errJson(res, 404, 'not found');
  } catch (e) {
    console.error('handler error', p, e);
    return errJson(res, 500, 'internal error', e.message);
  }
}

const server = http.createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); try { errJson(res, 500, 'internal error', e.message); } catch { /* socket gone */ } }); });
// Xpra websocket upgrade: the HTML5 client connects back to the same
// /xpra/ path it loaded from (window.location.pathname). Same
// tailnet/loopback gate as handle(); anything else is not a websocket
// here and the socket is dropped.
server.on('upgrade', (req, socket, head) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
  if (u.pathname !== '/xpra' && !u.pathname.startsWith('/xpra/')) { socket.destroy(); return; }
  if (!isAllowedRemote(req.socket.remoteAddress || '')) { socket.destroy(); return; }
  proxyXpraUpgrade(req, socket, head);
});

startAnalyticsSampler();
await ensureState();
server.listen(PORT, HOST, () => {
  console.log(`polymath-dashboard listening on ${HOST}:${PORT} (home=${PROJECT_HOME})`);
});
