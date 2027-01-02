// dashboard/lib/net-util.mjs — pure network allowlist, error classification,
// secret masking, and nerdctl stats parsing helpers (zero dependencies).

export function ipToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!/^\d+$/.test(p) || v < 0 || v > 255) return null;
    n = (n * 256) + v;
  }
  return n >>> 0;
}

export function isAllowedRemote(remote) {
  if (!remote) return false;
  let ip = remote;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1' || ip === '127.0.0.1') return true;
  const n = ipToInt(ip);
  if (n === null) return false;
  if (n >= 0x7f000000 && n <= 0x7fffffff) return true; // 127.0.0.0/8 loopback
  if (n >= 0x64400000 && n <= 0x647fffff) return true; // 100.64.0.0/10 tailnet
  return false;
}

const SECRET_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
export function maskSecrets(text, env = process.env) {
  let out = String(text ?? '');
  for (const k of SECRET_ENV_KEYS) {
    const v = env[k];
    if (v && v.length >= 8) out = out.split(v).join('***');
  }
  out = out.replace(/:\/\/[^\s/:@]+:[^\s/@]+@/g, '://***@');
  return out;
}

export function parsePercent(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)%$/);
  return m ? Number(m[1]) : null;
}

export function parseSizeToBytes(s) {
  if (s === null || s === undefined) return null;
  const m = String(s).trim().match(/^([\d.]+)\s*([KMGT]?i?B)?$/i);
  if (!m) return null;
  const mult = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
  return Math.round(Number(m[1]) * (mult[(m[2] || 'B').toUpperCase()] ?? 1));
}

export function parseStatsTable(text) {
  const lines = (text || '').split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return [];
  const rows = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length < 8) continue;
    rows.push({
      id: cols[0], name: cols[1], cpu: cols[2], mem: cols[3],
      memPerc: cols[4], netIO: cols[5], blockIO: cols[6], pids: cols[7],
    });
  }
  return rows;
}

export function classifyNerdctl(text) {
  const t = String(text || '');
  const lastLine = () => {
    const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1].slice(0, 300) : 'no detail from the engine';
  };
  const img = (t.match(/image\s+["']?([a-z0-9][a-z0-9._/:@-]*)["']?/i) || [])[1] || null;
  if (/cannot connect|connection refused|failed to dial|no such file or directory.*\.sock|transport: error while dialing|context deadline exceeded/i.test(t)) {
    return { error: 'Engine is down', reason: 'The dashboard cannot reach containerd — the engine is not running.', retryable: false, action: { type: 'restart-engine', label: 'Restart engine' }, detail: lastLine() };
  }
  if (/no such image|image .* not found|manifest unknown|failed to resolve reference|not found:.*image|pull access denied|not present locally/i.test(t)) {
    return { error: 'Image not found', reason: (img ? `The image "${img}" is not on this host and could not be pulled. ` : 'The image is not on this host and could not be pulled. ') + 'Check the name, or build the image first.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
  }
  if (/is already in use|already exists/i.test(t)) {
    return { error: 'Already exists', reason: 'Something with that name already exists — nothing was started.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/is already running|already started/i.test(t)) {
    return { error: 'Already running', reason: 'That container is already running — there is nothing to start.', retryable: false, action: { type: 'view-logs', label: 'View logs' }, detail: lastLine() };
  }
  if (/no such container|no such volume|container .* not found|not found/i.test(t)) {
    return { error: 'Not found', reason: 'That container no longer exists — it may have been removed.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/unauthorized|authentication required|access denied/i.test(t)) {
    return { error: 'Registry refused the pull', reason: 'The image registry asked for a login the dashboard does not have. Pulls here are anonymous-only.', retryable: false, action: { type: 'none' }, detail: lastLine() };
  }
  if (/no space left on device/i.test(t)) {
    return { error: 'Disk full', reason: 'The disk ran out of space mid-operation. Free some space, then retry.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
  }
  if (/exited with code|exit status \d+|exit code \d+/i.test(t)) {
    const code = (t.match(/code (\d+)/i) || t.match(/exit status (\d+)/i) || [])[1];
    return { error: 'It stopped right away', reason: `The container started, then exited${code ? ' (code ' + code + ')' : ''}. The reason is in its logs.`, retryable: true, action: { type: 'view-logs', label: 'View logs' }, detail: lastLine() };
  }
  return { error: 'Something went wrong', reason: lastLine(), retryable: true, action: { type: 'retry', label: 'Retry' }, detail: lastLine() };
}

export function classifyJobFailure(job, logText) {
  const log = String(logText || '');
  const lines = log.split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-5).join(' | ').slice(0, 300);
  if (job.exit_code === 124 || /timeout after \d+s/.test(log)) {
    return { error: 'Timed out', reason: 'The job ran past its time limit and was stopped. Try again, or check the logs for where it stuck.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
  }
  if (/no polymath\.yaml|invalid polymath\.yaml|missing field/i.test(log)) {
    const line = lines.filter((l) => /polymath\.yaml|missing field/i.test(l)).pop() || tail;
    return { error: 'Build failed', reason: `The project's polymath.yaml is not usable: ${line.slice(0, 200)}`, retryable: false, action: { type: 'none' }, detail: tail };
  }
  if (job.type === 'image-build' || job.type === 'project-build') {
    const step = lines.filter((l) => /error|failed|invalid/i.test(l)).pop();
    return { error: 'Build failed', reason: step ? `The build stopped here: ${step.slice(0, 200)}` : 'The build did not finish — see the job log for the failing step.', retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
  }
  if (job.type === 'image-pull') return classifyNerdctl(log);
  const c = classifyNerdctl(log);
  if (c.error !== 'Something went wrong') return { ...c, detail: tail };
  return { error: 'Did not finish', reason: tail || (job.result || 'The job did not finish cleanly.'), retryable: true, action: { type: 'retry', label: 'Retry' }, detail: tail };
}
