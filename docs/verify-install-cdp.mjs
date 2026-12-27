// verify-install-cdp.mjs — GUI-only install verification via real CDP clicks.
// Rebuilt 2026-12-27 after /tmp was wiped (original lost). Uses the Playwright
// Chrome binary + raw WebSocket CDP (same pattern as tools/headless-chrome/cdp-shot.mjs).
// Usage: node verify-install-cdp.mjs a|b|c|verify <appId>|start <appId>|launch <appId>
// Target: http://localhost:8896/ (VM test dashboard). Screenshots -> docs/gui-screenshots/.
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { spawn } from 'child_process';

const BASE = 'http://localhost:8896';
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
const clickSel = async (sel, tries = 3) => {
  for (let i = 1; i <= tries; i++) {
    const info = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { tag: el.tagName, cls: el.className && el.className.toString().slice(0, 40), top: top ? (top.tagName + '.' + (top.className && top.className.toString().slice(0, 30))) : 'none', disabled: !!el.disabled, hidden: el.offsetParent === null && el.tagName !== 'BODY' }; })()`);
    if (!info) { await sleep(1500); continue; }
    if (info.disabled) return { disabled: true, ...info };
    await evalJs(`document.querySelector(${JSON.stringify(sel)}).click()`);
    console.log(`clicked ${sel} (top=${info.top})`);
    return info;
  }
  throw new Error('not found: ' + sel);
};
const typeSel = async (sel, text) => {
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
  console.log('install job started OK (try 1)');
  await sleep(4000);
  const after = await jobsSnapshot();
  const fresh = after.filter(j => !beforeIds.has(j.id));
  const job = fresh[0];
  if (!job) {
    const errText = await evalJs(`(() => { const e = document.querySelector('#install-github-error, #install-apt-error, #install-deb-error, #install-hub-error'); return e && !e.hidden ? e.textContent.trim().slice(0, 300) : ''; })()`).catch(() => '');
    console.log('FAIL: no app-install job created' + (errText ? ' — form error: ' + errText : ''));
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
    await clickSel('[data-kind-pick="github"] [data-kind="server"]');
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
  await clickSel('[data-kind-pick="deb"] [data-kind="gui"]');
  console.log('kind gui picked');
  await shot('verify-install-b-deb-form');
  const job = await goAndPoll('google-chrome-stable', 'deb', 'gui');
  if (!job) console.log('B RESULT: FAIL (no job)');
  else if (job.status === 'done' || job.status === 'succeeded') console.log('B RESULT: PASS (job succeeded)');
  else console.log('B RESULT: FAIL (job ' + job.status + ')');
} else if (mode === 'c') {
  await clickSel('[data-install-toggle="apt"]');
  console.log('apt form open OK');
  await typeSel('#install-apt-package', 'vlc');
  await clickSel('[data-kind-pick="apt"] [data-kind="gui"]');
  console.log('kind gui picked');
  await shot('verify-install-c-apt-form');
  const job = await goAndPoll('vlc', 'apt', 'gui');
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
