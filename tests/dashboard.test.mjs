// tests/dashboard.test.mjs — smoke test for the split dashboard.
// Starts server.mjs (the split code) on a scratch port with a scratch
// state dir and checks every sub-router answers. No production state,
// no production port, no containers are created.
// Run: node --test tests/dashboard.test.mjs   (from the repo root)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8896;
const BASE = `http://127.0.0.1:${PORT}`;
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'polymath-dashboard-test-'));

let child = null;

async function get(p, timeoutMs = 10000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(BASE + p, { signal: c.signal });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON (static) */ }
    return { status: r.status, body, text };
  } finally {
    clearTimeout(t);
  }
}

before(async () => {
  child = spawn('node', ['server.mjs'], {
    cwd: path.join(ROOT, 'dashboard'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DASHBOARD_STATE_DIR: STATE,
      POLYMATH_HOME: ROOT,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[test-dash] ${d}`));
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const r = await get('/api/health', 2000);
      if (r.status === 200) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('test dashboard did not come up in 30 s');
    await new Promise((r) => setTimeout(r, 500));
  }
});

after(() => {
  if (child) child.kill('SIGKILL');
  fs.rmSync(STATE, { recursive: true, force: true });
});

test('health', async () => {
  const r = await get('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.service, 'polymath-dashboard');
  assert.equal(r.body.port, PORT);
});

test('xpra status reports XPRA_IPC_MODE default', async () => {
  const r = await get('/api/display/xpra');
  assert.equal(r.status, 200);
  assert.equal(r.body.ipc_mode, 'shared');
});

test('status (routes-core + system)', async () => {
  const r = await get('/api/status');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.ok(r.body.engine);
});

test('projects (routes-core + projects)', async () => {
  const r = await get('/api/projects');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.projects));
});

test('installs (routes-install + install-core)', async () => {
  const r = await get('/api/installs');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.installs));
});

test('jobs (routes-jobs)', async () => {
  const r = await get('/api/jobs');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.jobs));
});

test('desktop apps (routes-desktop)', async () => {
  const r = await get('/api/desktop/apps');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.apps));
});

test('analytics snapshot', async () => {
  const r = await get('/api/analytics/snapshot');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
});

test('static frontend', async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.text, /Polymath/i);
});

test('unknown route is 404, not a crash', async () => {
  const r = await get('/api/no-such-route');
  assert.equal(r.status, 404);
});
