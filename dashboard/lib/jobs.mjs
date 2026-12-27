// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { JOBS_DIR, NERDCTL_BIN, NERDCTL_NS, PRUN_BIN, STATE_DIR } from './config.mjs';
import { classifyJobFailure, classifyNerdctl, logAction, nowIso, readJsonFile, safeContainerName, writeJsonFile } from './util.mjs';
import { nerdctlEnv } from './nerdctl.mjs';
import { spawn } from 'node:child_process';


// ---------------------------------------------------------------------------
// Job queue — the Space dashboard shape (enqueue → claim → result),
// new control plane. One in-process worker, sequential. Jobs persist in
// state/jobs.json; output streams to state/jobs/<id>.log (SSE reads it).
// ---------------------------------------------------------------------------
export let jobsCache = null;
export let workerBusy = false;

// Multi-step jobs (app-install / app-remove) run in install-remove.mjs.
// jobs.mjs must not import it (install-remove imports jobs) — the
// runner is registered by server.mjs at boot instead.
let multiStepRunner = null;
export function registerMultiStepRunner(fn) { multiStepRunner = fn; }
export function jobsPath() { return path.join(STATE_DIR, 'jobs.json'); }
export async function loadJobs() {
  if (jobsCache) return jobsCache;
  jobsCache = await readJsonFile(jobsPath(), []);
  if (!Array.isArray(jobsCache)) jobsCache = [];
  // Old jobs predate the steps array (self-service install, design
  // §5.3) — normalize so every job carries the same shape.
  for (const j of jobsCache) {
    if (!Array.isArray(j.steps)) j.steps = [];
    if (!('current_step' in j)) j.current_step = null;
  }
  return jobsCache;
}
export async function saveJobs() { await writeJsonFile(jobsPath(), jobsCache); }
export function newJobId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
export async function enqueueJob(type, label, params, opts = {}) {
  const jobs = await loadJobs();
  const job = { id: newJobId(), type, label, params: params || {}, status: 'queued', created_at: nowIso(), started_at: null, finished_at: null, exit_code: null, result: null, steps: Array.isArray(opts.steps) ? opts.steps.map((name) => ({ name, status: 'pending' })) : [], current_step: null };
  jobs.unshift(job);
  if (jobs.length > 200) jobs.length = 200;
  await saveJobs();
  await logAction({ kind: 'job.enqueue', job_id: job.id, type, label });
  setImmediate(runWorker);
  return job;
}
// Job log scrubbing (self-service-install-design §6.4): proxy values
// are build args passed by reference and must never land in a stored
// log. Scrubbed here so EVERY job log write is covered, not just
// install jobs. The values come from this process's env; a value that
// is absent has nothing to scrub.
export const SECRET_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
export function maskSecrets(text) {
  let out = String(text ?? '');
  for (const k of SECRET_ENV_KEYS) {
    const v = process.env[k];
    if (v && v.length >= 8) out = out.split(v).join('***');
  }
  // credentials embedded in any URL (user:pass@host)
  out = out.replace(/:\/\/[^\s/:@]+:[^\s/@]+@/g, '://***@');
  return out;
}
export function jobLogPath(id) { return path.join(JOBS_DIR, id + '.log'); }
export async function appendJobLog(id, text) {
  await fsp.mkdir(JOBS_DIR, { recursive: true });
  await fsp.appendFile(jobLogPath(id), maskSecrets(text), 'utf8').catch(() => {});
}
// Job command builders. All args go through spawn argv (no shell), and
// names/images are validated before enqueue. Nothing destructive runs
// without the UI confirm step (enforced in the frontend).
export function jobCommand(job) {
  const p = job.params;
  switch (job.type) {
    case 'run-probe': {
      // throwaway container, host networking on the VM adapter
      const cmd = Array.isArray(p.command) ? p.command : ['echo', 'probe-ok'];
      return { argv: ['run', '--rm', '--network', 'host', p.image, ...cmd], label: `run ${p.image} ${cmd.join(' ')}` };
    }
    case 'container-start': return { argv: ['start', p.name] };
    case 'container-stop': return { argv: ['stop', p.name] };
    case 'container-restart': return { argv: ['restart', p.name] };
    case 'container-remove': return { argv: ['rm', '-f', p.name] };
    case 'image-prune': return { argv: ['image', 'prune', '-f'] };
    case 'image-pull': return { argv: ['pull', p.ref] }; // ERROR HANDLING (polish): pull as a job so a failed pull gets a structured error + Retry.
    case 'volume-prune': return { argv: ['volume', 'prune', '-f'] };
    case 'image-build': {
      // Runtime image build from our own Dockerfile + pinned build args.
      // args come from images/versions.yaml via the API layer, never free text.
      const a = ['build', '-t', p.tag, '-f', p.dockerfile];
      for (const [k, v] of Object.entries(p.build_args || {})) a.push('--build-arg', `${k}=${v}`);
      a.push(p.context);
      return { argv: a };
    }
    // ---- gui-design §2.2/§2.7/§2.8: project lifecycle via prun, system
    // prune, one-shot exec, image/volume remove. prun jobs run the prun
    // binary (PRUN_BIN); everything else runs nerdctl as before. A spec
    // may carry `fail` (fail the job without spawning, e.g. a missing
    // container) and `timeout_s` (SIGKILL past the deadline).
    case 'project-run': {
      const a = ['run', '--detach', '--project', p.folder];
      if (p.no_build) a.push('--no-build');
      if (p.env_file) a.push('--env-file', p.env_file);
      for (const port of (p.ports || [])) a.push('--port', `${port.host}:${port.container}`);
      return { bin: 'prun', argv: a };
    }
    case 'project-stop': {
      if (p.missing) return { fail: `container ${p.container} not found` };
      return { argv: ['stop', p.container] };
    }
    case 'project-restart': {
      if (p.missing) return { fail: `container ${p.container} not found` };
      return { argv: ['restart', p.container] };
    }
    case 'project-build': return { bin: 'prun', argv: ['build', '--project', p.folder] };
    case 'project-test': {
      const a = ['test', '--project', p.folder];
      if (p.smoke) a.push('--smoke');
      return { bin: 'prun', argv: a };
    }
    case 'project-clean': return { bin: 'prun', argv: ['clean', '--force', '--project', p.folder] };
    case 'system-prune': return { bin: 'prun', argv: ['prune', '--days', String(p.days ?? 30), '--force'] };
    case 'container-exec': return { argv: ['exec', p.name, ...(p.command || [])], timeout_s: p.timeout_s || 30 };
    case 'host-command': {
      // O-L3: fixed argv from the HOST_COMMANDS allowlist — never
      // client-supplied. bin 'host' spawns the binary directly (no
      // nerdctl, no shell); runWorker branches on it below.
      const spec = HOST_COMMANDS[p.command];
      if (!spec) return { fail: `unknown host command: ${String(p.command)}` };
      return { bin: 'host', argv: spec.argv, timeout_s: 30 };
    }
    case 'image-remove': return { argv: ['rmi', p.ref] };
    case 'volume-remove': return { argv: ['volume', 'rm', p.name] };
    // ---- desktop apps (desktop-environment-design §4.2) ----
    // prun has NO display support in 0.1.0 (no display_mode, no
    // display: field — verified by grep), so the launch runs nerdctl
    // directly with the exact argv xpra-builtin-design §4 specifies
    // for a display:xpra app: shared socket volume + DISPLAY=:100,
    // host networking (VM adapter rule, decision #31). The job log
    // shows the real command; nothing here claims to be prun.
    case 'desktop-app-run': {
      const a = ['run', '-d', '--name', p.name, '--network', 'host',
        '-v', 'polymath-xpra-sockets:/tmp/.X11-unix',
        '-e', 'DISPLAY=:100',
        '--memory', `${p.memory_mb || 256}m`];
      if (p.shm_mb) a.push('--shm-size', `${p.shm_mb}m`);
      // Named data volume for installed GUI apps (design §3c: the
      // Chrome profile survives reinstall). Auto-created by nerdctl
      // on first run if it does not exist yet.
      if (p.volume) {
        if (!safeContainerName(p.volume)) return { fail: `invalid volume name: ${p.volume}` };
        a.push('-v', `${p.volume}:/home/polymath`);
      }
      // Program is a SHELL command string (may contain args/quotes) —
      // run it via sh -c so the shell parses it. Passing it as one argv
      // element makes the OCI runtime look for a literal file with that
      // whole name (spaces included) and fail.
      a.push(p.image, 'sh', '-c', p.program);
      return { argv: a };
    }
    default: return null;
  }
}
export async function runWorker() {
  if (workerBusy) return;
  const jobs = await loadJobs();
  const next = [...jobs].reverse().find((j) => j.status === 'queued');
  if (!next) return;
  workerBusy = true;
  // Multi-step jobs (self-service install, design §5.3) run a script of
  // steps, not one fixed argv — they branch here, before jobCommand.
  // runMultiStepJob is a hoisted function declaration (defined below).
  if (next.type === 'app-install' || next.type === 'app-remove') {
    if (!multiStepRunner) throw new Error('multi-step runner not registered');
    try { await multiStepRunner(next); } catch (e) { console.error('install worker error', next.id, e); }
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  const spec = jobCommand(next);
  next.status = 'running';
  next.started_at = nowIso();
  await saveJobs();
  await appendJobLog(next.id, `[${next.started_at}] ${next.label || next.type}\n`);
  if (!spec) {
    next.status = 'failed'; next.finished_at = nowIso(); next.exit_code = 2; next.result = 'unknown job type: ' + next.type;
    next.error = { error: 'Unknown job', reason: 'Unknown job type: ' + next.type, retryable: false, action: { type: 'none' } }; // ERROR HANDLING (polish)
    await appendJobLog(next.id, `error: unknown job type ${next.type}\n`);
    await saveJobs();
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  if (spec.fail) {
    // Fail without spawning (prechecked by the route, e.g. a container
    // that does not exist). The job is the record of the attempt.
    next.status = 'failed'; next.finished_at = nowIso(); next.exit_code = 1; next.result = spec.fail;
    next.error = classifyNerdctl(spec.fail); // ERROR HANDLING (polish)
    await appendJobLog(next.id, `error: ${spec.fail}\n`);
    await saveJobs();
    await logAction({ kind: 'job.finish', job_id: next.id, type: next.type, status: next.status, exit_code: 1 });
    workerBusy = false;
    setImmediate(runWorker);
    return;
  }
  // O-L3: host commands spawn the binary directly — no nerdctl, no
  // namespace args, plain process env.
  const isPrun = spec.bin === 'prun';
  const isHost = spec.bin === 'host';
  const bin = isHost ? spec.argv[0] : isPrun ? PRUN_BIN : NERDCTL_BIN;
  // Laptop rootless containerd: nerdctl defaults the cgroup parent to
  // "moby" (/sys/fs/cgroup/moby), which rootless containerd cannot create
  // — container runs (e.g. run-probe jobs) fail "create /sys/fs/cgroup/moby:
  // Permission denied". Inject the app.slice parent from CGROUP_PARENT
  // (set by start-dashboard-laptop.sh), same as nerdctl() in nerdctl.mjs.
  // CGROUP_PARENT is unset on the VM, so behaviour there is unchanged.
  let nerdctlArgs = ['--namespace', NERDCTL_NS, ...spec.argv];
  const cgroupParent = process.env.CGROUP_PARENT;
  if (!isHost && !isPrun && cgroupParent && spec.argv[0] === 'run' && !spec.argv.includes('--cgroup-parent')) {
    nerdctlArgs = ['--namespace', NERDCTL_NS, 'run', '--cgroup-parent', cgroupParent, ...spec.argv.slice(1)];
  }
  const binArgs = isHost ? spec.argv.slice(1) : isPrun ? spec.argv : nerdctlArgs;
  const binEnv = isHost ? { ...process.env } : isPrun ? { ...process.env } : nerdctlEnv;
  const binLabel = isHost ? spec.argv[0] : isPrun ? 'prun' : 'nerdctl';
  await appendJobLog(next.id, `$ ${isHost ? spec.argv.join(' ') : (isPrun ? 'prun ' : `nerdctl --namespace ${NERDCTL_NS} `) + spec.argv.join(' ')}\n`);
  // ERROR HANDLING (polish): accumulate the child's output in memory as
  // well as the log file — the log appends are fire-and-forget, so the
  // file may not have flushed when the child closes and we classify.
  let childOut = '';
  const code = await new Promise((resolve) => {
    const child = spawn(bin, binArgs, { env: binEnv });
    let timer = null, timedOut = false;
    if (spec.timeout_s) {
      timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* already gone */ } }, spec.timeout_s * 1000);
    }
    child.stdout.on('data', (d) => { childOut += d.toString('utf8'); appendJobLog(next.id, d.toString('utf8')); });
    child.stderr.on('data', (d) => { childOut += d.toString('utf8'); appendJobLog(next.id, d.toString('utf8')); });
    child.on('error', (e) => { if (timer) clearTimeout(timer); childOut += `spawn error: ${e.message}\n`; appendJobLog(next.id, `spawn error: ${e.message}\n`); resolve(1); });
    child.on('close', (c) => {
      if (timer) clearTimeout(timer);
      if (timedOut) { childOut += `timeout after ${spec.timeout_s}s — killed\n`; appendJobLog(next.id, `timeout after ${spec.timeout_s}s — killed\n`); resolve(124); }
      else resolve(c ?? 1);
    });
  });
  next.status = code === 0 ? 'done' : 'failed';
  next.finished_at = nowIso();
  next.exit_code = code;
  next.result = code === 0 ? 'ok' : (code === 124 ? `timeout after ${spec.timeout_s}s` : `${binLabel} exited ${code}`);
  if (code !== 0) {
    // ERROR HANDLING (polish): structured failure on the job record, so
    // every view can show plain words + Retry instead of raw stderr.
    // Classify from the in-memory output (the log file may lag); fall
    // back to the file when the child produced no output at all.
    let logText = childOut;
    if (!logText) {
      try { logText = await fsp.readFile(jobLogPath(next.id), 'utf8'); } catch { /* no log yet */ }
    }
    next.error = classifyJobFailure(next, logText);
  } else next.error = null;
  await appendJobLog(next.id, `[${next.finished_at}] ${next.result}\n`);
  await saveJobs();
  await logAction({ kind: 'job.finish', job_id: next.id, type: next.type, status: next.status, exit_code: code });
  workerBusy = false;
  setImmediate(runWorker);
}
// O-L3 (approved 2026-12-27): host-command job type (launcher-design
// O-L3). Runs ONE approved host CLI via argv, no shell. This allowlist
// is the whole surface: a command not listed here can never run, and no
// client-supplied args are accepted — the argv is fixed server-side per
// command. jq gets --version because bare jq would block on stdin.
export const HOST_COMMANDS = {
  neofetch: { argv: ['neofetch'], label: 'neofetch' },
  jq: { argv: ['jq', '--version'], label: 'jq --version' },
};
// Spawn with live streaming into the job log. Returns {code, timedOut}.
// The child is killed (SIGKILL) past timeoutMs.
export async function spawnLogged(jobId, bin, argv, { env, timeoutMs } = {}) {
  const shown = [bin.split('/').pop(), ...argv].join(' ');
  await appendJobLog(jobId, `$ ${shown}\n`);
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { env: env || process.env });
    let timer = null, timedOut = false;
    // Accumulate output (capped) so callers can quote the REAL error in
    // the thrown message — a generic fallback ("not in bookworm") cost
    // hours by misdiagnosing a proxy 407 (Chrome fetch, 2026-12-27).
    let output = '';
    const feed = (d) => {
      const s = d.toString('utf8');
      appendJobLog(jobId, s);
      output += s;
      if (output.length > 8192) output = output.slice(-8192);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => { if (timer) clearTimeout(timer); appendJobLog(jobId, `spawn error: ${e.message}\n`); resolve({ code: 1, timedOut: false, spawnError: e.message, output }); });
    child.on('close', (c) => {
      if (timer) clearTimeout(timer);
      if (timedOut) { appendJobLog(jobId, `timeout after ${Math.round(timeoutMs / 1000)}s — killed\n`); resolve({ code: 124, timedOut: true, output }); }
      else resolve({ code: c ?? 1, timedOut: false, output });
    });
  });
}
