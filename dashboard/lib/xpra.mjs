// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import http from 'node:http';
import { XPRA_DISPLAY, XPRA_HOST, XPRA_IPC_MODE, XPRA_PORT, XPRA_SIZE } from './config.mjs';
import { errJson } from './util.mjs';


// ---- Xpra reverse proxy (stdlib only, no dependency) ----
// The HTML5 client uses relative asset paths (css/…, js/…) and its
// websocket path defaults to window.location.pathname, so stripping
// the /xpra prefix is safe: /xpra/css/x.css → /css/x.css, and the
// ws://…/xpra/ upgrade lands on Xpra's /. Hop-by-hop headers are
// never forwarded.
export const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate', 'upgrade', 'transfer-encoding']);
export function xpraTargetPath(urlPath, search) {
  const stripped = urlPath.slice('/xpra'.length);
  return (stripped || '/') + (search || '');
}
export function proxyHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out.host = `${XPRA_HOST}:${XPRA_PORT}`;
  // Xpra rejects a websocket upgrade whose Origin is not its own
  // (403 — cross-origin websocket hijack protection). The dashboard
  // is the authorized gate (tailnet/loopback only), so the proxy
  // presents Xpra's own origin, as any reverse proxy does.
  out.origin = `http://${XPRA_HOST}:${XPRA_PORT}`;
  return out;
}
export function proxyToXpra(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const proxyReq = http.request({ host: XPRA_HOST, port: XPRA_PORT, method: req.method, path: xpraTargetPath(u.pathname, u.search), headers: proxyHeaders(req.headers) }, (proxyRes) => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue;
      outHeaders[k] = v;
    }
    res.writeHead(proxyRes.statusCode, outHeaders);
    proxyRes.pipe(res);
  });
  proxyReq.setTimeout(30000, () => proxyReq.destroy(new Error('xpra proxy timeout')));
  proxyReq.on('error', (e) => {
    if (!res.headersSent) errJson(res, 502, 'xpra display unavailable', e.message);
    else { try { res.end(); } catch { /* socket gone */ } }
  });
  req.pipe(proxyReq);
}
export function proxyXpraUpgrade(req, socket, head) {
  const u = new URL(req.url, 'http://localhost');
  const headers = proxyHeaders(req.headers);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  const proxyReq = http.request({ host: XPRA_HOST, port: XPRA_PORT, method: 'GET', path: xpraTargetPath(u.pathname, u.search), headers });
  proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (const [k, v] of Object.entries(proxyRes.headers)) lines.push(`${k}: ${v}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (proxyHead && proxyHead.length) proxySocket.unshift(proxyHead);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
    const onErr = () => { try { proxySocket.destroy(); } catch { /* gone */ } try { socket.destroy(); } catch { /* gone */ } };
    proxySocket.on('error', onErr);
    socket.on('error', onErr);
  });
  proxyReq.on('response', (proxyRes) => {
    // Xpra answered HTTP, not 101 (e.g. 403 for a bad Origin) — pass
    // the real status through at once instead of hanging to timeout.
    const lines = [`HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage || ''}`.trimEnd()];
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue;
      lines.push(`${k}: ${v}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    proxyRes.pipe(socket);
  });
  proxyReq.on('error', () => { try { socket.destroy(); } catch { /* gone */ } });
  proxyReq.setTimeout(10000, () => proxyReq.destroy(new Error('xpra upgrade timeout')));
  proxyReq.end(head && head.length ? head : undefined);
}
export async function xpraStatus() {
  return new Promise((resolve) => {
    const r = http.get({ host: XPRA_HOST, port: XPRA_PORT, path: '/', timeout: 2000 }, (res) => {
      res.resume();
      resolve({ status: res.statusCode === 200 ? 'up' : 'down', url: '/xpra/', display: XPRA_DISPLAY, size: XPRA_SIZE, ipc_mode: XPRA_IPC_MODE });
    });
    r.on('timeout', () => r.destroy());
    r.on('error', () => resolve({ status: 'down', url: '/xpra/', display: XPRA_DISPLAY, size: XPRA_SIZE, ipc_mode: XPRA_IPC_MODE }));
  });
}
