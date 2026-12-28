// dashboard/tests/dashboard.test.mjs — zero-dep Node 22 unit test suite for dashboard/lib/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { parseYaml, dumpYaml, validatePolymathYaml } from '../lib/yaml.mjs';
import { setNested, configFields, parseEnvKeys } from '../lib/projects.mjs';
import { isAllowedRemote, parsePercent, parseSizeToBytes, parseStatsTable, classifyNerdctl } from '../lib/util.mjs';
import { maskSecrets } from '../lib/jobs.mjs';
import { isAllowedLiquidWorkerUrl, createLiquidControl } from '../lib/liquid.mjs';
import { xpraTargetPath } from '../lib/xpra.mjs';
import { parseXpraInfo } from '../lib/desktop.mjs';

test('yaml: parse, validate (including network: host), and roundtrip dump', () => {
  const src = [
    'version: 1',
    'project: liquid-runtime',
    'runtime:',
    '  language: python',
    '  version: ">=3.11"',
    'run:',
    '  command: "python3 -m src_py worker"',
    'ports:',
    '  - container: 8797',
    '    host: 8797',
    'sandbox:',
    '  memory_mb: 256',
    '  cpu: 1.0',
    '  network: host',
    '  readonly_rootfs: true',
  ].join('\n');
  const parsed = parseYaml(src);
  assert.deepEqual(validatePolymathYaml(parsed), []);
  assert.equal(parsed.sandbox.network, 'host');
  assert.equal(configFields(parsed)['sandbox.network'], 'host');
  const reparsed = parseYaml(dumpYaml(parsed));
  assert.deepEqual(reparsed.ports, [{ container: 8797, host: 8797 }]);
});

test('yaml: rejects unknown top-level keys and bad network values', () => {
  const errs = validatePolymathYaml({ version: 1, runtime: { language: 'node' }, bogus: true, sandbox: { network: 'wide-open' } });
  assert.ok(errs.some((e) => e.includes('unknown top-level key: bogus')));
  assert.ok(errs.some((e) => e.includes('sandbox.network')));
});

test('yaml: setNested and parseEnvKeys', () => {
  const obj = {};
  setNested(obj, 'sandbox.memory_mb', 512);
  assert.equal(obj.sandbox.memory_mb, 512);
  assert.deepEqual(parseEnvKeys('# comment\nFOO=secret\nBAR=123\nFOO=dup\n'), ['FOO', 'BAR']);
});

test('net-util: allowlist allows loopback + tailnet and rejects public/LAN IPs', () => {
  assert.equal(isAllowedRemote('127.0.0.1'), true);
  assert.equal(isAllowedRemote('::ffff:127.0.0.1'), true);
  assert.equal(isAllowedRemote('::1'), true);
  assert.equal(isAllowedRemote('100.89.172.2'), true);
  assert.equal(isAllowedRemote('::ffff:100.116.95.51'), true);
  assert.equal(isAllowedRemote('192.168.1.10'), false);
  assert.equal(isAllowedRemote('8.8.8.8'), false);
  assert.equal(isAllowedRemote(''), false);
});

test('net-util: maskSecrets scrubs URL credentials and proxy env values', () => {
  const masked = maskSecrets('curl http://user:topsecret@proxy.local:8080', { http_proxy: 'http://secret-token-value' });
  assert.ok(!masked.includes('topsecret'));
  assert.ok(masked.includes('://***@'));
});

test('net-util: stats parsing & nerdctl classification', () => {
  assert.equal(parsePercent('12.5%'), 12.5);
  assert.equal(parseSizeToBytes('256MiB'), 256 * 1024 * 1024);
  const rows = parseStatsTable(
    'CONTAINER ID  NAME  CPU %  MEM USAGE / LIMIT  MEM %  NET I/O  BLOCK I/O  PIDS\n' +
    'abc123  liquid-runtime-run  1.25%  18MiB / 256MiB  7.0%  1kB / 2kB  0B / 0B  4\n'
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'liquid-runtime-run');
  assert.equal(classifyNerdctl('dial unix /run/containerd/containerd.sock: connection refused').error, 'Engine is down');
  assert.equal(classifyNerdctl('no space left on device').error, 'Disk full');
});

test('liquid: SSRF allowlist and policy defaults', async () => {
  assert.equal(isAllowedLiquidWorkerUrl('http://127.0.0.1:8797'), true);
  assert.equal(isAllowedLiquidWorkerUrl('http://100.89.172.2:8797'), true);
  assert.equal(isAllowedLiquidWorkerUrl('http://8.8.8.8:8797'), false);
  assert.equal(isAllowedLiquidWorkerUrl('file:///etc/passwd'), false);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-dash-test-'));
  try {
    const lc = createLiquidControl({
      stateDir: tmp,
      readJsonFile: async (p, fb) => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return fb; } },
      writeJsonFile: async (p, obj) => fs.writeFile(p, JSON.stringify(obj), 'utf8'),
      logAction: async () => {},
      readJsonBodySafe: async () => ({ ok: true, body: {} }),
      json: () => {},
      errJson: () => {},
      nowIso: () => '2026-12-27T00:00:00.000Z',
    });
    const pol = await lc.readLiquidPolicy();
    assert.equal(pol.enabled, false);
    assert.equal(pol.mode, 'advisory');
    assert.deepEqual(await lc.computeLiquidIssues(), []);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('xpra: target path stripping and info window parsing', () => {
  assert.equal(xpraTargetPath('/xpra/css/client.css', '?v=1'), '/css/client.css?v=1');
  assert.equal(xpraTargetPath('/xpra', ''), '/');
  const wins = parseXpraInfo(
    "windows.7.title=Mozilla Firefox\n" +
    "windows.7.focused=True\n" +
    "windows.7.geometry=(10, 20, 1200, 800)\n" +
    "windows.7.class-instance='Navigator', 'firefox-esr'\n"
  );
  assert.equal(wins.length, 1);
  assert.equal(wins[0].app, 'firefox');
  assert.equal(wins[0].w, 1200);
});
