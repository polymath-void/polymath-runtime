// verify-install-cdp.mjs — GUI-only install verification via real CDP clicks.
// Rebuilt 2026-12-27 after /tmp was wiped (original lost). Uses the Playwright
// Chrome binary + raw WebSocket CDP (same pattern as tools/headless-chrome/cdp-shot.mjs).
// Usage: node verify-install-cdp.mjs a|b|c|verify <appId>|start <appId>|launch <appId>
// Target: http://localhost:8896/ (VM test dashboard) by default — override
// with VERIFY_BASE, e.g. VERIFY_BASE=http://localhost:8898 node verify-install-cdp.mjs c.
// Screenshots -> docs/gui-screenshots/.
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { spawn } from 'child_process';

const BASE = process.env.VERIFY_BASE || 'http://localhost:8896';
const SHOTS = '/home/hatch/workspace/projects/polymath-docker/docs/gui-screenshots';
const CHROME = '/home/hatch/workspace/tools/headless-chrome/chrome-linux64/chrome';
mkdirSync(SHOTS, { recursive: true });
const mode = process.argv[2];
const arg = process.argv[3];
if (!mode) { console.error('usage: node verify-install-cdp.mjs a|b|c|verify <id>|start <id>|launch <id>'); process.exit(2); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- launch headless Chrome with CDP if not already up ---
async function chromeUp() {
  try { const r = await fetch('http://127.0.0.1:9222/json/version'); return r.ok; } catch { return false; }
}
if (!await chromeUp()) {
  const p = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=9222', '--window-size=1280,900', 'about:blank'],
    { detached: true, stdio: 'ignore' });
  p.unref();
  for (let i = 0; i < 30 && !await chromeUp(); i++) await sleep(1000);
  if (!await chromeUp()) { console.error('FAIL: chrome did not come up on :9222'); process.exit(1); }
}
const list = await fetch('http://127.0.0.1:9222/json/list').then(r => r.json());
let page = list.find(t => t.type === 'page');
if (!page) page = await fetch('http://127.0.0.1:9222/json/new?about:blank', { method: 'PUT' }).then(r => r.json());
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const mid = ++id; pending.set(mid, { resolve, reject });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result.value;
};
const shot = async (name) => {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  const p = `${SHOTS}/${name}.png`;
  writeFileSync(p, Buffer.from(s.data, 'base64'));
  console.log('SHOT ' + p);
  return p;
};
// Real-pointer click: scrolls the target into view, waits until it is
// visible + enabled + actually on top at its centre point (not covered
// by the sticky header or anything else), then dispatches a real mouse
// press/release at that point. The old version did a synthetic
// el.click(): for a hidden button (its form never opened)
// getBoundingClientRect() is 0x0 at (0,0), elementFromPoint(0,0) is the
// HEADER — and the synthetic click still "succeeded" on an element no
// user could ever tap, so the install silently never started (the
// verify-install-*-nojob runs: no job created, form closed in the
// screenshot). This version fails loudly instead of phantom-clicking,
// and retries while the page is still smooth-scrolling after a toggle.
const clickSel = async (sel) => {
  const deadline = Date.now() + 30000;
  let lastInfo = null;
  const measure = () => evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const top = visible ? document.elementFromPoint(cx, cy) : null;
    return { found: true, visible, disabled: !!el.disabled,
      x: cx, y: cy,
      hit: top ? (top.tagName + '.' + (top.className && top.className.toString().slice(0, 40))) : 'none',
      hitSelf: !!top && (top === el || el.contains(top)), tag: el.tagName };
  })()`);
  // A smooth scroll in flight (e.g. toggleForm's scrollIntoView after
  // opening a form) moves the target between mousePressed and
  // mouseReleased, so no click is delivered at all — the kind pick
  // silently never selects, and the server later rejects the install
  // with "kind is required". Wait until scrollX/scrollY stop changing
  // before measuring or dispatching.
  const settled = async () => {
    let last = null, stable = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      const cur = await evalJs(`window.scrollX + ',' + window.scrollY`);
      if (cur === last) { if (++stable >= 3) return true; }
      else { stable = 0; last = cur; }
      await sleep(100);
    }
    return false;
  };
  while (Date.now() < deadline) {
    const info = await measure();
    lastInfo = info;
    if (!info.found) { await sleep(1000); continue; }
    if (!info.visible) {
      // Not on screen yet — the form holding it is probably still
      // closed. Scroll it into view and wait; never click a hidden node.
      await evalJs(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'center' })`);
      await sleep(1000);
      continue;
    }
    if (info.disabled) { await sleep(1000); continue; } // wait to become enabled
    if (!info.hitSelf) {
      // Something (usually the sticky header, while the page is still
      // smooth-scrolling after a toggle opened the form) covers the
      // target — bring it to the middle of the viewport and wait for
      // the scroll to settle, then re-check before clicking.
      await evalJs(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
      await sleep(800);
      continue;
    }
    await settled();
    // Re-measure after the settle — the target may have moved with the
    // scroll. Dispatch only if it is still the top element at its centre.
    const fresh = await measure();
    lastInfo = fresh;
    if (!fresh.found || !fresh.visible || fresh.disabled || !fresh.hitSelf) continue;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fresh.x, y: fresh.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fresh.x, y: fresh.y, button: 'left', clickCount: 1 });
    console.log(`clicked ${sel} (hit=${fresh.hit})`);
    return fresh;
  }
  throw new Error(`not clickable: ${sel} (last=${JSON.stringify(lastInfo)})`);
};
// Click, then verify the click took effect (checkExpr true) — retries
// the click up to 3 times. For the kind pick: a missed click leaves no
// .active button and the server rejects the install, so verify it.
const clickSelChecked = async (sel, checkExpr, label) => {
  for (let i = 1; i <= 3; i++) {
    await clickSel(sel);
    await sleep(400);
    const ok = await evalJs(checkExpr).catch(() => false);
    if (ok) { console.log(`${label} verified (attempt ${i})`); return; }
    console.log(`${label} not set after click (attempt ${i}) — retrying`);
  }
  throw new Error(`${label} did not take effect after 3 clicks: ${sel}`);
};
const typeSel = async (sel, text) => {
  // Fail loudly if the field is not visible (its form never opened)
  // instead of typing into a hidden input the install then ignores.
  const vis = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'missing'; const r = el.getBoundingClientRect(); return (r.width > 0 && r.height > 0 && el.offsetParent !== null) ? 'ok' : 'hidden'; })()`);
  if (vis !== 'ok') throw new Error(`cannot type into ${sel}: ${vis} — the form holding it is not open`);
  await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no ' + ${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const v = await evalJs(`document.querySelector(${JSON.stringify(sel)})?.value`);
  console.log(`typed into ${sel} -> ${String(v).slice(0, 80)}`);
};
const waitFor = async (expr, timeoutMs, label) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await evalJs(expr); if (v) return v; } catch {}
    await sleep(2000);
  }
  throw new Error('timeout waiting for: ' + label);
};
const api = async (path, opts) => {
  const r = await fetch(BASE + path, opts);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`${path} -> ${r.status}: ${t.slice(0, 300)}`);
  return j;
};
async function pollJob(jobId, label) {
  console.log(`POLL job ${jobId} ${label}`);
  const t0 = Date.now();
  while (Date.now() - t0 < 30 * 60 * 1000) {
    const d = await api('/api/jobs/' + encodeURIComponent(jobId));
    const j = d.job || d;
    const steps = (j.steps || []).map(s => `${s.id}:${s.status}`).join(' ');
    console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${j.status} | ${steps}`);
    if (['done', 'succeeded', 'failed', 'error', 'cancelled'].includes(j.status)) return j;
    await sleep(10000);
  }
  throw new Error('job poll timed out after 30 min: ' + jobId);
}
async function jobsSnapshot() {
  const d = await api('/api/jobs').catch(() => ({ jobs: [] }));
  return d.jobs || d || [];
}
async function goAndPoll(appName, method, kind) {
  const before = await jobsSnapshot();
  const beforeIds = new Set(before.map(j => j.id));
  await clickSel(method === 'github' ? '#install-github-go' : method === 'apt' ? '#install-apt-go' : '#install-deb-go');
  console.log('install submitted — waiting for the job to appear');
  // The POST stays open while the server validates the package first
  // (the apt probe alone runs up to 10 min), so a 4 s snapshot would
  // falsely report "no job". Wait for a fresh job, or fail fast the
  // moment the form shows the server's rejection.
  const errSel = { github: '#install-github-error', apt: '#install-apt-error', deb: '#install-deb-error' }[method] || '#install-hub-error';
  const t0 = Date.now();
  let job = null;
  while (Date.now() - t0 < 12 * 60 * 1000) {
    const after = await jobsSnapshot();
    job = after.filter(j => !beforeIds.has(j.id))[0];
    if (job) break;
    const errText = await evalJs(`(() => { const e = document.querySelector(${JSON.stringify(errSel)}); return e && !e.hidden ? e.textContent.trim().slice(0, 300) : ''; })()`).catch(() => '');
    if (errText) {
      console.log('FAIL: no app-install job created — form error: ' + errText);
      await shot(`verify-install-${mode}-nojob`); return null;
    }
    await sleep(5000);
  }
  if (!job) {
    console.log('FAIL: no app-install job created (none appeared in 12 min)');
    await shot(`verify-install-${mode}-nojob`); return null;
  }
  await shot(`verify-install-${mode}-progress`);
  const done = await pollJob(job.id, `${mode} ${method} ${appName}`);
  console.log('JOB TERMINAL ' + JSON.stringify({ id: done.id, status: done.status, result: done.result, exit_code: done.exit_code }, null, 1));
  const inst = await api('/api/installs').catch(() => ({ installs: [] }));
  console.log('INSTALLS NOW: ' + JSON.stringify(inst.installs || []));
  await shot(`verify-install-${mode}-simple-done`);
  return done;
}
const title = await evalJs('document.title');
console.log('TITLE: ' + title);
await send('Page.navigate', { url: BASE + '/' });
await waitFor(`document.querySelector('#mode-simple')`, 30000, 'simple button');
await sleep(2000);
// The dashboard persists the last mode in localStorage — a previous run
// may have left it on Desktop (fullscreen: the header, and #mode-simple
// with it, is hidden). Force Simple so every selector below is visible
// before any click is attempted.
await evalJs(`window.PM && window.PM.showMode && window.PM.showMode('simple')`);
await sleep(1500);
// install.js wires the toggles only at the END of loadSimple() — and
// loadSimple awaits several APIs, so under containerd contention the
// toggles are dead buttons for 10 s+ after load. Clicking before then
// is the old phantom-click failure (form never opens, Install stays
// hidden, no job). Wait for the wiring: loadCatalog() runs right after
// wire() inside loadInstall, and it fills the Popular row or hides it —
// either outcome proves the toggles are live.
await waitFor(`(() => { const row = document.querySelector('#install-popular-row');
  const block = document.querySelector('#install-popular');
  return (row && row.children.length > 0) || (block && block.hidden); })()`, 180000, 'install wiring (popular row)');
console.log('install wired OK');
await clickSel('#mode-simple');
console.log('MODE: simple clicked');
await sleep(1500);

if (mode === 'a') {
  await clickSel('[data-install-toggle="github"]');
  console.log('github form open OK (try 1)');
  await typeSel('#install-github-url', 'https://github.com/Einsteinish/docker-nginx-hello-world');
  await shot('verify-install-a-github-form');
  await clickSel('#install-github-detect');
  const res = await waitFor(`(() => { const el = document.querySelector('#install-github-detect-result'); return el && el.textContent.trim().length > 10 ? el.textContent.trim().slice(0, 500) : null; })()`, 300000, 'detect result');
  console.log('DETECT RESULT: ' + res);
  await shot('verify-install-a-github-detect');
  const kindVisible = await evalJs(`!document.querySelector('#install-github-kind-pick').hidden`);
  console.log('kind-pick visible: ' + kindVisible);
  if (kindVisible) {
    await clickSelChecked('[data-kind-pick="github"] [data-kind="server"]', `document.querySelector('[data-kind-pick="github"] [data-kind="server"]').classList.contains('active')`, 'kind server picked');
    const portShown = await evalJs(`!document.querySelector('#install-github-port-wrap').hidden`);
    console.log('port wrap visible: ' + portShown);
    if (portShown) { await typeSel('#install-github-port', '80'); console.log('port value: 80'); }
  }
  const goDisabled = await evalJs(`document.querySelector('#install-github-go').disabled`);
  console.log('go disabled now: ' + goDisabled);
  const job = await goAndPoll('docker-nginx-hello-world', 'github', 'server');
  if (!job) { console.log('A RESULT: FAIL (no job)'); }
  else if (job.status === 'done' || job.status === 'succeeded') console.log('A RESULT: PASS (job succeeded)');
  else console.log('A RESULT: FAIL (job ' + job.status + ')');
} else if (mode === 'b') {
  await clickSel('[data-install-toggle="deb"]');
  console.log('deb form open OK');
  await clickSel('[data-deb-tab="path"]');
  console.log('path tab clicked');
  await typeSel('#install-deb-path', '/home/hatch/workspace/projects/polymath-docker/dashboard/state/install-staging/google-chrome-stable_current_amd64.deb');
  await clickSelChecked('[data-kind-pick="deb"] [data-kind="gui"]', `document.querySelector('[data-kind-pick="deb"] [data-kind="gui"]').classList.contains('active')`, 'kind gui picked');
  console.log('kind gui picked');
  await shot('verify-install-b-deb-form');
  const job = await goAndPoll('google-chrome-stable', 'deb', 'gui');
  if (!job) console.log('B RESULT: FAIL (no job)');
  else if (job.status === 'done' || job.status === 'succeeded') console.log('B RESULT: PASS (job succeeded)');
  else console.log('B RESULT: FAIL (job ' + job.status + ')');
} else if (mode === 'c') {
  await clickSel('[data-install-toggle="apt"]');
  console.log('apt form open OK');
  // Default 'vlc' is already installed in the repo (apps/vlc/) — the
  // server rejects a reinstall, so VERIFY_APT_PACKAGE picks a fresh
  // package for a real end-to-end run, e.g. x11-apps.
  const pkg = process.env.VERIFY_APT_PACKAGE || 'vlc';
  await typeSel('#install-apt-package', pkg);
  await clickSelChecked('[data-kind-pick="apt"] [data-kind="gui"]', `document.querySelector('[data-kind-pick="apt"] [data-kind="gui"]').classList.contains('active')`, 'kind gui picked');
  console.log('kind gui picked');
  await shot('verify-install-c-apt-form');
  const job = await goAndPoll(pkg, 'apt', 'gui');
  if (!job) console.log('C RESULT: FAIL (no job)');
  else if (job.status === 'done' || job.status === 'succeeded') console.log('C RESULT: PASS (job succeeded)');
  else console.log('C RESULT: FAIL (job ' + job.status + ')');
} else if (mode === 'verify') {
  const inst = await api('/api/installs');
  console.log('INSTALLS: ' + JSON.stringify(inst.installs || []));
  const apps = await api('/api/projects').catch(() => ({}));
  console.log('PROJECTS: ' + JSON.stringify((apps.projects || []).map(p => p.name)));
  await shot(`verify-install-verify-${arg}-simple`);
  await clickSel('#mode-launcher');
  await sleep(2000);
  await shot(`verify-install-verify-${arg}-launcher`);
  await clickSel('#mode-desktop');
  await sleep(3000);
  await shot(`verify-install-verify-${arg}-desktop`);
  console.log('VERIFY DONE for ' + arg);
} else if (mode === 'start') {
  await waitFor(`document.querySelector('[data-act="run"][data-project="${arg}"]')`, 30000, 'start button for ' + arg);
  await clickSel(`[data-act="run"][data-project="${arg}"]`);
  console.log('Start clicked for ' + arg + ', waiting 20s...');
  await sleep(20000);
  await shot(`verify-install-start-${arg}`);
  const apps = await api('/api/projects').catch(() => ({}));
  console.log('PROJECTS NOW: ' + JSON.stringify((apps.projects || []).filter(p => p.name === arg)));
  console.log('START DONE for ' + arg);
} else if (mode === 'launch') {
  await clickSel('#mode-desktop');
  await waitFor(`document.querySelector('[data-icon-app="${arg}"]')`, 60000, 'desktop icon for ' + arg);
  await sleep(2000);
  await clickSel(`[data-icon-app="${arg}"]`);
  console.log('Desktop icon clicked for ' + arg + ', waiting 20s...');
  await sleep(20000);
  await shot(`verify-install-launch-${arg}`);
  const apps = await api('/api/projects').catch(() => ({}));
  console.log('PROJECTS NOW: ' + JSON.stringify((apps.projects || []).filter(p => p.name === arg)));
  console.log('LAUNCH DONE for ' + arg);
} else {
  console.error('unknown mode: ' + mode); process.exit(2);
}
console.log('DRIVER DONE step=' + mode);
ws.close();
process.exit(0);
