// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { APP_RUNNER_IMAGE, CLONE_MAX_BYTES, DEB_MAX_BYTES, INSTALL_STAGING_DIR, INSTALL_TIMEOUT_S, addDesktopOverlay, appFolder, aptErrorLines, assertBaseImageBuilt, diskPrecheck, dpkgDebInfo, joinShellCmd, saveInstallRecord } from './install-core.mjs';
import { CTR_ADDR, CTR_BIN, execFileAsync, nerdctl } from './nerdctl.mjs';
import { NERDCTL_NS, PRUN_BIN, hostPath } from './config.mjs';
import { appendJobLog, newJobId, spawnLogged } from './jobs.mjs';
import { genInstallDockerfile, genInstallYaml } from './install-detect.mjs';
import { listContainers } from './system.mjs';
import { nowIso, sleep, writeJsonFile } from './util.mjs';
import { projectsFile, readRegistry } from './projects.mjs';
import { xpraInfoWindows } from './desktop.mjs';


// ---- verify helpers (design §3/§5.3) ----
export async function waitHttp200(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await execFileAsync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--noproxy', '*', '--max-time', '5', `http://127.0.0.1:${port}/`], { timeout: 10000 });
    if (r.ok && /^(2|3)\d\d$/.test(r.stdout.trim())) return true;
    await sleep(2000);
  }
  return false;
}
export async function waitNewXpraWindow(beforeWids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const wins = await xpraInfoWindows();
      if (wins.some((w) => !beforeWids.has(String(w.wid)))) return true;
    } catch { /* xpra went away mid-check — keep waiting */ }
    await sleep(5000);
  }
  return false;
}
export async function containerUp(name) {
  const c = await listContainers();
  const found = (c.items || []).find((x) => x.name === name);
  return !!found && /^Up\b/.test(found.status || '');
}
export async function verifyCli(ctx) {
  const p = ctx.job.params;
  const image = p.image;
  if (p.binary) {
    const r = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'command -v "$1" >/dev/null || exit 1', 'sh', p.binary], { timeout: 180000 });
    if (!r.ok) throw new Error(`The build finished but the program '${p.binary}' is not in the image — the build output is somewhere else. See the full log.`);
    await appendJobLog(ctx.job.id, `verify: ${p.binary} found in ${image}\n`);
  } else if (p.dockerTemplate === 'node') {
    const r = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'test -f /app/package.json'], { timeout: 180000 });
    if (!r.ok) throw new Error('The build finished but /app/package.json is not in the image. See the full log.');
    await appendJobLog(ctx.job.id, 'verify: /app/package.json present in the image\n');
  } else {
    // No known binary (e.g. a repo Dockerfile with a multi-word CMD):
    // run the image's default command briefly — exit 0, or still
    // running at the deadline, counts as a pass.
    const r = await nerdctl(['run', '--rm', '--network', 'host', image], { timeout: 180000 });
    if (!r.ok && r.error && /timed out/i.test(r.error)) { await appendJobLog(ctx.job.id, 'verify: image default command still running after 30 s — counts as a pass\n'); return; }
    if (!r.ok) throw new Error(`The built image exits immediately: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
    await appendJobLog(ctx.job.id, 'verify: image default command exited 0\n');
  }
  if (p.package) {
    const r2 = await nerdctl(['run', '--rm', '--network', 'host', image, 'sh', '-c', 'dpkg-query -W "$1" >/dev/null 2>&1', 'sh', p.package], { timeout: 180000 });
    if (!r2.ok) throw new Error(`dpkg says package '${p.package}' is not installed in the image.`);
    await appendJobLog(ctx.job.id, `verify: dpkg shows ${p.package} installed\n`);
  }
}
export async function verifyServer(ctx) {
  const p = ctx.job.params;
  const name = `${p.appId}-verify`;
  await nerdctl(['rm', '-f', name], { timeout: 30000 });
  const runArgs = ['run', '-d', '--name', name, '--network', 'host', p.image];
  if (p.runCommand) runArgs.push('sh', '-c', p.runCommand);
  const r = await nerdctl(runArgs, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the verify container in time (10 min). The engine is busy; try again.' : `The container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  try {
    // Fail fast if the container exits right away (e.g. it ran `true`
    // and exited in 1 s) — do not wait out the HTTP timeout first.
    await sleep(3000);
    if (!await containerUp(name)) {
      const log = await nerdctl(['logs', '--tail', '20', name], { timeout: 30000 });
      throw new Error(`The container exited right after starting — see the last log lines: ${(log.stdout || log.stderr || '').trim().split('\n').slice(-5).join(' ') || '(no log output)'}`);
    }
    if (p.port) {
      const ok = await waitHttp200(p.port, 30000);
      if (!ok) throw new Error(`The container is running but nothing answers on port ${p.port} after 30 s.`);
      // The HTTP 200 alone proves nothing: the host may already answer
      // on that port (host nginx on :80 gave a FALSE POSITIVE for
      // docker-nginx-hello-world while its container had already exited,
      // 2026-12-27). The container itself must still be Up.
      if (!await containerUp(name)) throw new Error(`The container exited after starting — the HTTP 200 on port ${p.port} did not come from this app (something else on this host already answers on that port). See the container log.`);
      await appendJobLog(ctx.job.id, `verify: HTTP 200 on port ${p.port} from a running container\n`);
    } else {
      await sleep(15000);
      if (!await containerUp(name)) throw new Error('The container exited after starting — see the container log.');
      await appendJobLog(ctx.job.id, 'verify: container still Up after 15 s\n');
    }
  } finally {
    const rm = await nerdctl(['rm', '-f', name], { timeout: 60000 });
    if (!rm.ok) await appendJobLog(ctx.job.id, `verify: warning — could not remove verify container ${name} (leftover blocks image removal; remove will clean it)\n`);
  }
}
// ---- Xpra window list via a probe container (no nerdctl exec) ----
// `nerdctl exec` into the xpra container is broken on the VM ("OCI
// runtime exec failed"), so xpraInfoWindows() throws and verifyGui used
// to pass GUI installs on container-Up alone — a false positive (vlc,
// 2026-12-27: the container stayed Up headless with no window). This
// probe runs xwininfo from a throwaway container that shares the Xpra
// socket volume — `nerdctl run` works where `nerdctl exec` does not.
// Image: polymath/probe-xwininfo:1 (probe-xwininfo/Dockerfile).
export const PROBE_XWININFO_IMAGE = 'polymath/probe-xwininfo:1';
export function parseXwininfoTree(text) {
  const wins = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(0x[0-9a-f]+)\s+"([^"]*)"/);
    if (m) wins.push({ wid: m[1], title: m[2] });
  }
  return wins;
}
export async function xpraWindowsViaProbe() {
  const r = await nerdctl(['run', '--rm', '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', PROBE_XWININFO_IMAGE, 'xwininfo', '-root', '-tree'], { timeout: 600000 });
  if (!r.ok) {
    const detail = (r.stderr || r.error || '').trim().split('\n').slice(-2).join(' ');
    throw new Error(`xwininfo probe failed: ${detail || 'probe container did not run'} (image ${PROBE_XWININFO_IMAGE} built? see probe-xwininfo/README.md)`);
  }
  return parseXwininfoTree(r.stdout);
}
// Wait for a NEW window (one whose id is not in beforeWids) by running
// ONE detached probe container that polls xwininfo itself — a probe per
// poll would pay the VM's slow container-create cost every 5 s. The
// probe exits 0 the moment a new window appears, 1 on timeout.
export async function waitNewXpraWindowViaProbe(beforeWids, timeoutMs) {
  const before = [...beforeWids].join(' ');
  const name = `probe-wait-${Date.now().toString(36)}`;
  const secs = Math.max(5, Math.floor(timeoutMs / 1000));
  const script = 'before="$BEFORE_WIDS"; end=$(( $(date +%s) + TIMEOUT_S )); while [ $(date +%s) -lt $end ]; do for id in $(xwininfo -root -tree 2>/dev/null | grep -oE "0x[0-9a-f]+" | sort -u); do case " $before " in *" $id "*) ;; *) echo "NEW $id"; exit 0;; esac; done; sleep 2; done; exit 1';
  const r = await nerdctl(['run', '-d', '--name', name, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '-e', `BEFORE_WIDS=${before}`, '-e', `TIMEOUT_S=${secs}`, PROBE_XWININFO_IMAGE, 'sh', '-c', script], { timeout: 600000 });
  if (!r.ok) throw new Error(`window-wait probe would not start: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  try {
    const w = await nerdctl(['wait', name], { timeout: timeoutMs + 300000 });
    const code = parseInt(String(w.stdout || '').trim(), 10);
    return w.ok && code === 0;
  } finally {
    await nerdctl(['rm', '-f', name], { timeout: 30000 }).catch(() => {});
  }
}
export async function verifyGui(ctx) {
  const p = ctx.job.params;
  const container = `polymath-${p.appId}`;
  await nerdctl(['rm', '-f', container], { timeout: 30000 });
  // Window list, exec first (fast where it works — the laptop), probe
  // second (works on the VM where exec is broken). If NEITHER works the
  // window cannot be proven and the install FAILS — a GUI install must
  // never pass on container-Up alone (vlc false positive, 2026-12-27).
  let before = null, winMethod = null;
  try { before = new Set((await xpraInfoWindows()).map((w) => String(w.wid))); winMethod = 'exec'; }
  catch {
    try { before = new Set((await xpraWindowsViaProbe()).map((w) => String(w.wid))); winMethod = 'probe'; }
    catch (e) { throw new Error(`${p.appId} installed but the Xpra window list is unavailable (${e.message}) — the window cannot be proven, so the install cannot be verified.`); }
  }
  const args = ['run', '-d', '--name', container, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '--memory', `${p.memoryMb || 512}m`];
  if (p.shmMb) args.push('--shm-size', `${p.shmMb}m`);
  args.push(p.image, 'sh', '-c', p.program || p.runCommand);
  const r = await nerdctl(args, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the GUI verify container in time (10 min). The engine is busy; try again.' : `The GUI container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  try {
    const seen = winMethod === 'probe'
      ? await waitNewXpraWindowViaProbe(before, 120000)
      : await waitNewXpraWindow(before, 60000);
    if (!seen) throw new Error(`${p.appId} installed but no window appeared on the Xpra screen in ${winMethod === 'probe' ? 120 : 60} s. The container is stopped — see the full log.`);
    await appendJobLog(ctx.job.id, `verify: window appeared on the Xpra screen (${winMethod})\n`);
  } finally {
    await nerdctl(['stop', container], { timeout: 30000 });
  }
}

// ---- app-install steps (design §2/§5.3) ----
export async function installResolve(ctx) {
  const p = ctx.job.params;
  await diskPrecheck('about 600 MB');
  if (p.method !== 'hub') {
    const base = p.method === 'github'
      ? (p.build === 'node' ? 'polymath/runtime:node-22' : p.build === 'rust' ? 'polymath/runtime:rust-1.82.0' : 'polymath/runtime:base-bookworm')
      : 'polymath/runtime:base-bookworm';
    await assertBaseImageBuilt(base);
    await appendJobLog(ctx.job.id, `resolve: ${p.appId} via ${p.method} (${p.kind}) — base ${base} present\n`);
  } else {
    await appendJobLog(ctx.job.id, `resolve: ${p.appId} via hub (${p.kind}) — pull ${p.ref}\n`);
  }
}
export async function fetchApt(ctx) {
  const p = ctx.job.params;
  // .deb-to-container (generic runtime install): NO closure download, NO
  // probe, NO per-app Dockerfile. apt installs the package at RUNTIME
  // inside a container from the generic app-runner image, where it
  // resolves dependencies from the Debian repos exactly like normal
  // Linux. The launcher detects the entry point from the installed
  // .desktop file at runtime. This step just records the package.
  const spec = p.pkgVersion ? `${p.package}=${p.pkgVersion}` : p.package;
  ctx.runtimeSpec = spec;
  await appendJobLog(ctx.job.id, `fetch: ${spec} will install at runtime in the generic app-runner container (apt resolves deps from the repos)\n`);
}
export async function fetchDeb(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  await fsp.mkdir(path.join(dir, 'debs'), { recursive: true });
  const mainName = path.basename(p.debFile);
  await fsp.copyFile(p.debFile, path.join(dir, 'debs', mainName));
  await fsp.chmod(path.join(dir, 'debs', mainName), 0o644).catch(() => {});
  // .deb-to-container: the .deb is staged here and mounted into the
  // generic app-runner container at runtime-install time. NO probe, NO
  // dependency-closure download, NO per-app Dockerfile — apt installs
  // the .deb inside the container and resolves deps from the repos.
  // The launcher detects the entry point from the installed .desktop
  // file at runtime. The staged copy is now inside the project — drop
  // the staging file.
  await fsp.unlink(p.debFile).catch(() => {});
  ctx.runtimeDeb = path.join(dir, 'debs', mainName);
  ctx.runtimeDebName = mainName;
  // Package name (for the record + the launcher's dpkg lookup).
  try {
    const info = await dpkgDebInfo(ctx.runtimeDeb);
    if (info && info.package) p.package = info.package;
  } catch { /* keep the route's package name */ }
  await appendJobLog(ctx.job.id, `fetch: staged ${mainName} — apt will install it at runtime in the generic app-runner container\n`);
}
export async function fetchGithub(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  if (p.build === 'deb') {
    // Release-asset .deb: no clone needed — download the asset and
    // continue exactly as the .deb method.
    const asset = p.releaseAsset;
    if (!asset || !asset.url) throw new Error('no release .deb asset was recorded for this repo — detect again');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
    const stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    const dl = await execFileAsync('curl', ['-L', '--max-time', '300', '--max-filesize', String(DEB_MAX_BYTES), '-o', stagingFile, asset.url], { timeout: 320000, maxBuffer: 4 * 1024 * 1024 });
    if (!dl.ok) throw new Error(`Could not download the release .deb ${asset.name}: ${(dl.stderr || dl.error || '').trim().split('\n').slice(-2).join(' ')}`);
    const info = await dpkgDebInfo(stagingFile);
    if (!info.ok || !info.package) throw new Error(`The release asset ${asset.name} is not a valid .deb file.`);
    if (info.arch !== 'amd64') throw new Error(`This .deb is for ${info.arch}, not amd64.`);
    p.debFile = stagingFile;
    p.package = info.package;
    p.pkgVersion = info.version;
    p.binary = info.package;
    await appendJobLog(ctx.job.id, `fetch: release .deb ${asset.name} (${info.package} ${info.version}) downloaded\n`);
    return fetchDeb(ctx);
  }
  await fsp.mkdir(dir, { recursive: true });
  const dest = p.build === 'dockerfile' ? dir : path.join(dir, 'src');
  const clone = await execFileAsync('git', ['clone', '--depth', '1', '--single-branch', p.repoUrl, dest], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  if (!clone.ok) throw new Error(`Could not clone ${p.repoUrl}: ${(clone.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  const du = await execFileAsync('du', ['-sb', dest], { timeout: 60000 });
  const bytes = Number((du.stdout || '').split(/\s+/)[0]);
  if (bytes > CLONE_MAX_BYTES) throw new Error('The repo is too big to install (> 500 MB).');
  await appendJobLog(ctx.job.id, `fetch: cloned ${p.repoUrl} (${Math.round(bytes / 1024)} KB, depth 1)\n`);
}
export async function fetchHub(ctx) {
  const p = ctx.job.params;
  const r = await spawnLogged(ctx.job.id, CTR_BIN, ['--address', CTR_ADDR, '--namespace', NERDCTL_NS, 'images', 'pull', p.ref], { timeoutMs: 900000 });
  if (r.code !== 0) {
    if (r.timedOut) throw new Error(`Could not pull ${p.ref}: pull timed out after 15 minutes.`);
    throw new Error(`Could not pull ${p.ref}: ctr pull failed (see the log above). Private images are not supported yet.`);
  }
  const insp = await nerdctl(['inspect', p.ref], { timeout: 60000 });
  let cfg = null;
  if (insp.ok) {
    try {
      const arr = JSON.parse(insp.stdout);
      const first = Array.isArray(arr) ? arr[0] : arr;
      if (first) {
        if (first.RepoDigests && first.RepoDigests[0]) p.digest = first.RepoDigests[0];
        else if (first.Id) p.digest = first.Id;
        cfg = first.Config || null;
      }
    } catch { /* inspect shape drift — the pull itself is the proof */ }
  }
  const cmd = cfg && Array.isArray(cfg.Cmd) ? cfg.Cmd : [];
  const entry = cfg && Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint : [];
  if (!cmd.length && !entry.length) throw new Error(`Docker Hub has the image, but it has no default command — nothing to run.`);
  if (!p.runCommand && cmd.length) p.runCommand = joinShellCmd(cmd);
  // Entrypoint-only image: genInstallYaml needs the entrypoint or it
  // fails fast (no more silent `true` fallback) — record it here.
  if (!p.entrypoint && entry.length) p.entrypoint = joinShellCmd(entry);
  if (p.kind === 'gui') {
    // The desktop launch passes ONE argv element as the program, so a
    // Hub GUI app needs a single-word default program (design §3d).
    if (cmd.length === 1 && !entry.length) p.program = cmd[0];
    else if (entry.length === 1 && !cmd.length) p.program = entry[0];
    else throw new Error('This image\'s default command has arguments — Hub GUI apps need a single program to launch. Use the GitHub or .deb method for this app instead.');
  }
  await appendJobLog(ctx.job.id, `fetch: pulled ${p.ref}${p.digest ? ' (' + String(p.digest).slice(0, 19) + '…)' : ''}\n`);
}
export async function installFetch(ctx) {
  const m = ctx.job.params.method;
  // Reinstall regenerates the folder from scratch (the data volume is
  // a nerdctl volume — untouched by this). Fresh installs have no
  // folder yet (assertAppIdFree checked).
  await fsp.rm(hostPath(appFolder(ctx.job.params.appId)), { recursive: true, force: true });
  if (m === 'apt') return fetchApt(ctx);
  if (m === 'deb') return fetchDeb(ctx);
  if (m === 'github') return fetchGithub(ctx);
  if (m === 'hub') return fetchHub(ctx);
  throw new Error(`unknown install method: ${m}`);
}
export async function installGenerate(ctx) {
  const p = ctx.job.params;
  const dir = hostPath(appFolder(p.appId));
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'polymath.yaml'), genInstallYaml(p), 'utf8');
  let note = `wrote apps/${p.appId}/polymath.yaml`;
  if (p.method !== 'hub') {
    const dockerfile = await genInstallDockerfile(p, dir);
    await fsp.writeFile(path.join(dir, 'Dockerfile'), dockerfile, 'utf8');
    note += ' + Dockerfile';
  }
  if (p.kind === 'gui' && p.method !== 'hub') {
    // ONE standard desktop session for every GUI app (unified contract):
    // DISPLAY + the X11 socket come from the launcher (desktop-app-run);
    // a D-Bus session bus is part of a normal desktop session, so start
    // one here (dbus is in the standard GUI runtime set) and export its
    // address, then exec the package's own entry point. No per-app flags.
    // If dbus-daemon is absent the app still runs, just without a bus.
    const startSh = `#!/bin/sh\n# Installed GUI app ${p.appId} — standard desktop session (DISPLAY +\n# X11 socket from the launcher; D-Bus session bus started here).\nif command -v dbus-daemon >/dev/null 2>&1; then\n  _addr=$(dbus-daemon --session --fork --print-address 2>/dev/null)\n  if [ -n "$_addr" ]; then DBUS_SESSION_BUS_ADDRESS="$_addr"; export DBUS_SESSION_BUS_ADDRESS; fi\n  unset _addr\nfi\nexec ${p.startCommand || p.runCommand}\n`;
    await fsp.writeFile(path.join(dir, 'start.sh'), startSh, 'utf8');
    await fsp.chmod(path.join(dir, 'start.sh'), 0o755).catch(() => {});
    note += ' + start.sh';
  }
  await appendJobLog(ctx.job.id, note + '\n');
}
export async function installBuild(ctx) {
  const p = ctx.job.params;
  const remaining = Math.max(60, Math.floor((ctx.deadline - Date.now()) / 1000));
  const r = await spawnLogged(ctx.job.id, PRUN_BIN, ['build', '--app', '--project', appFolder(p.appId)], { timeoutMs: Math.min(remaining, INSTALL_TIMEOUT_S) * 1000 });
  if (r.code !== 0) {
    if (r.timedOut) throw new Error(`Build timed out after ${INSTALL_TIMEOUT_S / 60} minutes — the image was not finished.`);
    throw new Error('The build failed — see the last log lines above. Nothing was installed.');
  }
  await appendJobLog(ctx.job.id, `build: ${p.image} built\n`);
}
// ---- .deb-to-container runtime install (generic app-runner) ----
// No per-app Dockerfile: apt installs the app at RUNTIME inside a
// container from the generic app-runner image, the launcher detects the
// entry point from the installed .desktop file, and the container is
// committed to a per-app image. The window is verified on the SAME
// container that installed the app (it is already running it).
export async function installRuntime(ctx) {
  const p = ctx.job.params;
  const container = `${p.appId}-install`;
  await nerdctl(['rm', '-f', container], { timeout: 30000 }).catch(() => {});
  // Window list FIRST (before the app starts), exec where it works
  // (laptop), probe where exec is broken (VM). If NEITHER works the
  // window cannot be proven and the install FAILS.
  let before = null, winMethod = null;
  try { before = new Set((await xpraInfoWindows()).map((w) => String(w.wid))); winMethod = 'exec'; }
  catch {
    try { before = new Set((await xpraWindowsViaProbe()).map((w) => String(w.wid))); winMethod = 'probe'; }
    catch (e) { throw new Error(`${p.appId} installed but the Xpra window list is unavailable (${e.message}) — the window cannot be proven, so the install cannot be verified.`); }
  }
  // Start the generic container; the launcher installs + runs the app.
  // NO proxy -e flags: apt reaches the repos via the cell's direct /
  // transparent egress (proven APT-OK with no proxy env, 2026-12-27).
  // Passing the dashboard's stale startup credential caused the 407.
  const args = ['run', '-d', '--name', container, '--network', 'host', '-v', 'polymath-xpra-sockets:/tmp/.X11-unix', '-e', 'DISPLAY=:100', '--memory', `${p.memoryMb || 512}m`];
  if (p.shmMb) args.push('--shm-size', `${p.shmMb}m`);
  if (p.method === 'deb') {
    const staging = path.dirname(ctx.runtimeDeb);
    args.push('-v', `${staging}:/mnt`);
    args.push(APP_RUNNER_IMAGE, 'polymath-app-run', 'install-deb', `/mnt/${ctx.runtimeDebName}`);
  } else {
    args.push(APP_RUNNER_IMAGE, 'polymath-app-run', 'install-apt', ctx.runtimeSpec);
  }
  const r = await nerdctl(args, { timeout: 600000 });
  if (!r.ok) throw new Error(r.timedOut ? 'The engine did not start the runtime-install container in time (10 min). The engine is busy; try again.' : `The runtime-install container would not start: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  ctx.installContainer = container;
  // Wait for the launcher to print ENTRYPOINT= (after apt installs).
  // Poll the container log; if the container exits, report the REAL
  // apt output (never a generic fallback).
  const deadline = Date.now() + 600000;
  let entrypoint = null, logText = '';
  while (Date.now() < deadline) {
    const lr = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    logText = (lr && lr.stdout) || '';
    const m = logText.match(/^ENTRYPOINT=(.+)$/m);
    if (m) { entrypoint = m[1].trim(); break; }
    const running = await nerdctl(['ps', '--format', '{{.Names}}'], { timeout: 30000 }).catch(() => null);
    const names = (running && running.stdout || '').split('\n').map((x) => x.trim());
    if (!names.includes(container)) {
      await appendJobLog(ctx.job.id, logText);
      throw new Error(`Runtime install failed — apt error: ${aptErrorLines(logText)}`);
    }
    await sleep(5000);
  }
  if (!entrypoint) {
    const lr = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    await appendJobLog(ctx.job.id, (lr && lr.stdout) || logText);
    throw new Error(`Runtime install timed out after 10 minutes — the launcher never reported an entry point. Last apt output: ${aptErrorLines((lr && lr.stdout) || logText)}`);
  }
  ctx.entrypoint = entrypoint;
  await appendJobLog(ctx.job.id, `runtime-install: entry point (from .desktop, at runtime) ${entrypoint}\n`);
  // The app is now running in the install container — prove the window.
  const seen = winMethod === 'probe'
    ? await waitNewXpraWindowViaProbe(before, 120000)
    : await waitNewXpraWindow(before, 60000);
  if (!seen) throw new Error(`${p.appId} installed but no window appeared on the Xpra screen in ${winMethod === 'probe' ? 120 : 60} s. The container is stopped — see the full log.`);
  await appendJobLog(ctx.job.id, `runtime-install: window appeared on the Xpra screen (${winMethod})\n`);
  // The window must belong to a RUNNING app: if the install container
  // already exited (e.g. the entry point was a shell variable
  // assignment, so sh exited 0 at once — vlc, 2026-12-27), the window
  // was transient / not the app's, and the install must FAIL.
  const stillRunning = await nerdctl(['ps', '--format', '{{.Names}}'], { timeout: 30000 }).catch(() => null);
  const runningNames = (stillRunning && stillRunning.stdout || '').split('\n').map((x) => x.trim());
  if (!runningNames.includes(container)) {
    const lr2 = await nerdctl(['logs', container], { timeout: 30000 }).catch(() => null);
    throw new Error(`${p.appId} installed but the app container exited right after the window appeared (entry point ${entrypoint} did not keep the app running). Container log tail: ${((lr2 && lr2.stdout) || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300)}`);
  }
}

export async function installCommit(ctx) {
  const p = ctx.job.params;
  const container = ctx.installContainer || `${p.appId}-install`;
  // Stop BEFORE commit: nerdctl commit pauses a running container, and
  // pause fails in this VM sandbox ("cannot pause the container without
  // a cgroup" — vlc, 2026-12-27). A stopped container commits from its
  // filesystem with no pause needed. The app already proved its window.
  await nerdctl(['stop', container], { timeout: 60000 }).catch(() => {});
  const r = await nerdctl(['commit', container, p.image], { timeout: 600000 });
  if (!r.ok) throw new Error(`Could not commit the installed container to ${p.image}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  await appendJobLog(ctx.job.id, `commit: ${p.image} created from the installed container (launches are instant from here)\n`);
  await nerdctl(['rm', '-f', container], { timeout: 30000 }).catch(() => {});
}

export async function installVerify(ctx) {
  const p = ctx.job.params;
  if (p.kind === 'server') return verifyServer(ctx);
  if (p.kind === 'gui') return verifyGui(ctx);
  return verifyCli(ctx);
}
export async function installRegister(ctx) {
  const p = ctx.job.params;
  // .deb-to-container runtime install: the entry point was detected at
  // runtime by the launcher (ctx.entrypoint). The container command is
  // the launcher in run mode (standard GUI session + drop to polymath);
  // the record keeps the bare entry point for display.
  if (ctx.entrypoint) {
    p.runCommand = ctx.entrypoint;
    p.program = `polymath-app-run run ${ctx.entrypoint}`;
    const dir = hostPath(appFolder(p.appId));
    await fsp.mkdir(dir, { recursive: true });
    const yamlRun = p.runCommand;
    p.runCommand = p.program;
    await fsp.writeFile(path.join(dir, 'polymath.yaml'), genInstallYaml(p), 'utf8');
    p.runCommand = yamlRun;
    await appendJobLog(ctx.job.id, `wrote apps/${p.appId}/polymath.yaml (run: ${p.program})\n`);
  }
  const rec = {
    id: p.appId, method: p.method, source: p.source, source_detail: p.sourceDetail || null,
    kind: p.kind, image: p.image, version: p.version, digest: p.digest || null,
    installed_at: nowIso(), job_id: ctx.job.id, status: 'installed',
    data_volume: p.dataVolume || null, port: p.port || null, shm_mb: p.shmMb || null,
    run_command: p.runCommand || null,
    ...(p.debSource ? { deb_source: p.debSource } : {}),
  };
  if (p.dataVolume) {
    const vr = await nerdctl(['volume', 'create', p.dataVolume], { timeout: 30000 });
    await appendJobLog(ctx.job.id, vr.ok ? `data volume ${p.dataVolume} ready\n` : `note: volume create said: ${(vr.stderr || '').trim().slice(0, 200)}\n`);
  }
  await saveInstallRecord(rec);
  ctx.installId = rec.id;
  ctx.image = rec.image;
  const reg = await readRegistry();
  if (!(reg.projects || []).some((x) => x.name === p.appId)) {
    reg.projects = [...(reg.projects || []), { name: p.appId, folder: appFolder(p.appId), pilot: null }];
    await writeJsonFile(projectsFile(), reg);
  }
  if (p.kind === 'gui') {
    await addDesktopOverlay({
      id: p.appId, name: p.displayName || p.appId, program: p.program || p.runCommand,
      image: p.image, container: `polymath-${p.appId}`, memory_mb: p.memoryMb || 512,
      ...(p.shmMb ? { shm_mb: p.shmMb } : {}),
      ...(p.dataVolume ? { data_volume: p.dataVolume } : {}),
      icon: p.icon || 'app-generic',
    });
  }
  await appendJobLog(ctx.job.id, `registered ${p.appId} (${p.image}) — appears in My apps${p.kind === 'gui' ? ' + Launcher + Desktop' : ''}\n`);
}
export const INSTALL_STEP_FNS = {
  resolve: installResolve,
  fetch: installFetch,
  generate: installGenerate,
  build: installBuild,
  verify: installVerify,
  'runtime-install': installRuntime,
  commit: installCommit,
  register: installRegister,
};
