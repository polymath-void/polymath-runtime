// Split from dashboard/server.mjs (2026-12-27) — see server.mjs header.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CLONE_MAX_BYTES, DEB_MAX_BYTES, DETECTIONS, GITHUB_URL_RE, INSTALL_STAGING_DIR, InstallError, baseImageDefaultCommand, dpkgDebInfo, joinShellCmd } from './install-core.mjs';
import { execFileAsync } from './nerdctl.mjs';
import { exists, nowIso } from './util.mjs';
import { newJobId } from './jobs.mjs';

export async function detectGitHubRepo(repoUrl) {
  const m = String(repoUrl || '').trim().match(GITHUB_URL_RE);
  if (!m) throw new InstallError(400, "That is not a GitHub repo link — paste the repo's main page link.");
  const [, owner, repo] = m;
  const url = `https://github.com/${owner}/${repo}`;
  const stage = path.join(INSTALL_STAGING_DIR, 'detect-' + newJobId());
  const repoDir = path.join(stage, 'repo');
  await fsp.mkdir(stage, { recursive: true });
  try {
    const clone = await execFileAsync('git', ['clone', '--depth', '1', '--single-branch', url, repoDir], { timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
    if (!clone.ok) {
      const errText = clone.stderr || clone.error || '';
      if (/Repository not found/i.test(errText)) throw new InstallError(404, 'GitHub says that repo does not exist (404). Check the link.');
      if (/Authentication failed|private|permission denied|Could not read Username|terminal prompts disabled/i.test(errText)) throw new InstallError(409, 'This repo is private — private repos are not supported yet.');
      if (clone.timedOut) throw new InstallError(400, 'The clone timed out after 5 minutes — the repo is too big or GitHub is slow.');
      throw new InstallError(400, 'Could not clone the repo: ' + errText.trim().split('\n').slice(-2).join(' '));
    }
    const du = await execFileAsync('du', ['-sb', repoDir], { timeout: 60000 });
    const bytes = Number((du.stdout || '').split(/\s+/)[0]);
    if (bytes > CLONE_MAX_BYTES) throw new InstallError(400, 'The repo is too big to install (> 500 MB).');
    const entries = await fsp.readdir(repoDir);
    const has = (n) => entries.includes(n);
    const readText = async (p) => fsp.readFile(p, 'utf8').catch(() => null);
    let pkgJson = null;
    if (has('package.json')) { try { pkgJson = JSON.parse(await readText(path.join(repoDir, 'package.json')) || ''); } catch { pkgJson = null; } }
    const cargoToml = has('Cargo.toml') ? await readText(path.join(repoDir, 'Cargo.toml')) : null;
    const dockerfile = has('Dockerfile') ? await readText(path.join(repoDir, 'Dockerfile')) : null;
    const desktopFiles = entries.filter((e) => e.endsWith('.desktop'));
    if (!desktopFiles.length && has('desktop')) {
      try { const d = await fsp.readdir(path.join(repoDir, 'desktop')); desktopFiles.push(...d.filter((e) => e.endsWith('.desktop')).map((e) => 'desktop/' + e)); } catch { /* no desktop dir */ }
    }
    let desktopExec = null;
    if (desktopFiles.length) {
      const txt = await readText(path.join(repoDir, desktopFiles[0]));
      const em = txt ? txt.match(/^Exec\s*=\s*(.+)$/m) : null;
      if (em) desktopExec = em[1].trim().replace(/\s*%[a-zA-Z]\s*/g, ' ').trim();
    }
    const signals = [];
    if (dockerfile) signals.push('Dockerfile');
    if (pkgJson) {
      const lock = has('package-lock.json') ? 'package-lock.json' : has('yarn.lock') ? 'yarn.lock' : has('pnpm-lock.yaml') ? 'pnpm-lock.yaml' : null;
      signals.push(lock ? `package.json + ${lock}` : 'package.json (no lockfile)');
    }
    if (cargoToml) signals.push(has('Cargo.lock') ? 'Cargo.toml + Cargo.lock' : 'Cargo.toml (no lockfile)');
    for (const [file, label] of [['configure.ac', 'C + autotools'], ['Makefile.am', 'C + autotools'], ['CMakeLists.txt', 'C + CMake'], ['go.mod', 'Go'], ['requirements.txt', 'Python'], ['pyproject.toml', 'Python'], ['setup.py', 'Python']]) {
      if (has(file)) signals.push(`${file} (${label})`);
    }
    // Release .deb assets (unauthenticated GitHub API, 60 req/hr —
    // a rate-limit failure just means no assets are listed).
    let releaseAssets = null;
    try {
      const r = await execFileAsync('curl', ['-s', '--max-time', '20', `https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`], { timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
      if (r.ok) {
        const rels = JSON.parse(r.stdout);
        const assets = [];
        for (const rel of (Array.isArray(rels) ? rels : [])) {
          for (const a of (rel.assets || [])) {
            if (a.name && a.name.endsWith('.deb')) assets.push({ name: a.name, size: a.size, url: a.browser_download_url });
          }
        }
        releaseAssets = assets.slice(0, 10);
      }
    } catch { releaseAssets = null; }
    const lockfile = has('package-lock.json') || has('yarn.lock') || has('pnpm-lock.yaml');
    let build = null, kind = null, kindSource = 'user-choice', runCommand = null, entrypoint = null, port = null, fromLine = null, unsupportedReason = null;
    if (dockerfile) {
      build = 'dockerfile';
      const fromM = dockerfile.match(/^FROM\s+(\S+)/m); fromLine = fromM ? fromM[1] : null;
      const exposeM = dockerfile.match(/^EXPOSE\s+(\d+)/m); if (exposeM) port = Number(exposeM[1]);
      const cmds = [...dockerfile.matchAll(/^CMD\s+(.+)$/gm)];
      if (cmds.length) {
        const last = cmds[cmds.length - 1][1].trim();
        try { const arr = JSON.parse(last); runCommand = Array.isArray(arr) ? joinShellCmd(arr) : last; } catch { runCommand = last; }
      }
      // ENTRYPOINT is the run command when there is no CMD (e.g.
      // http-party/http-server uses ENTRYPOINT ["node", "./bin/http-server"]
      // and no CMD). It is kept separate from runCommand on purpose:
      // verify runs the image default when runCommand is null (the
      // ENTRYPOINT then runs naturally), while the generated polymath.yaml
      // needs a run.command for prun's validation — see genInstallYaml.
      const entries = [...dockerfile.matchAll(/^ENTRYPOINT\s+(.+)$/gm)];
      if (entries.length) {
        const last = entries[entries.length - 1][1].trim();
        try { const arr = JSON.parse(last); entrypoint = Array.isArray(arr) ? joinShellCmd(arr) : last; } catch { entrypoint = last; }
      }
      // No CMD and no ENTRYPOINT in the repo Dockerfile (e.g.
      // Einsteinish/docker-nginx-hello-world is just FROM nginx + COPY):
      // the built image inherits the BASE image's default command, so
      // resolve it from the base image's config. Without this the
      // generator wrote run.command "true" and the container ran `true`
      // and exited in 1 s while nginx never started (2026-12-27).
      if (!runCommand && !entrypoint && fromLine && !fromLine.startsWith('-')) {
        const baseCfg = await baseImageDefaultCommand(fromLine);
        if (baseCfg.cmd) runCommand = baseCfg.cmd;
        else if (baseCfg.entrypoint) entrypoint = baseCfg.entrypoint;
        else if (baseCfg.present) unsupportedReason = `This Dockerfile has no CMD or ENTRYPOINT, and its base image (${fromLine}) has no default command either — I can't tell what the app runs. Add a CMD to the Dockerfile.`;
        else unsupportedReason = `This Dockerfile has no CMD or ENTRYPOINT, and its base image (${fromLine}) is not on this host, so I can't tell what the app runs. Add a CMD to the Dockerfile, or pull the base image first.`;
      }
    } else if (pkgJson) {
      if (!lockfile) unsupportedReason = 'This Node app has no lockfile — I install from the lockfile so the build is reproducible. Ask the repo owner for one, or install from its Dockerfile.';
      else build = 'node';
    } else if (cargoToml) {
      if (!has('Cargo.lock')) unsupportedReason = 'This Rust app has no lockfile — I install from the lockfile so the build is reproducible. Ask the repo owner for one, or install from its Dockerfile.';
      else build = 'rust';
    } else if (releaseAssets && releaseAssets.length) {
      build = 'deb';
    }
    if (!build && !unsupportedReason) {
      const found = signals.length ? signals.join(', ') : 'no recognizable build files';
      unsupportedReason = `I could not tell how to build this. Found: ${found}. I can build: Dockerfile, Node (package.json), Rust (Cargo.toml).`;
    }
    if (desktopFiles.length) { kind = 'gui'; kindSource = 'desktop-file'; }
    else if (pkgJson && (pkgJson.dependencies?.electron || pkgJson.devDependencies?.electron)) { kind = 'gui'; kindSource = 'electron'; }
    else if (build === 'dockerfile' && port) { kind = 'server'; kindSource = 'server-port'; }
    else if (pkgJson && (pkgJson.dependencies?.express || pkgJson.dependencies?.fastify || pkgJson.dependencies?.koa || pkgJson.dependencies?.next || pkgJson.dependencies?.['@nestjs/core'])) { kind = 'server'; kindSource = 'server-port'; }
    else if (pkgJson && pkgJson.bin) { kind = 'cli'; kindSource = 'bin'; }
    else if (cargoToml) { kind = 'cli'; kindSource = 'bin'; }
    if (build === 'node' && pkgJson) {
      if (pkgJson.scripts?.start) runCommand = 'npm start';
      else if (pkgJson.bin) runCommand = typeof pkgJson.bin === 'string' ? pkgJson.bin : Object.keys(pkgJson.bin)[0];
    }
    if (build === 'rust' && cargoToml) {
      const binM = cargoToml.match(/\[\[bin\]\]\s*\n\s*name\s*=\s*"([^"]+)"/);
      const pkgM = cargoToml.match(/\[package\][\s\S]*?name\s*=\s*"([^"]+)"/);
      const bin = (binM && binM[1]) || (pkgM && pkgM[1]) || repo;
      runCommand = `/app/target/release/${bin}`;
    }
    if (desktopExec) runCommand = desktopExec;
    const commit = (await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { timeout: 15000 })).stdout.trim();
    const id = newJobId();
    const detection = { id, owner, repo, repo_url: url, commit, signals, build, kind, kind_source: kindSource, run_command: runCommand, entrypoint, port, from_line: fromLine, release_assets: releaseAssets, unsupported_reason: unsupportedReason };
    DETECTIONS.set(id, { ...detection, expires_at: Date.now() + 3600 * 1000 });
    return detection;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- .deb upload (design §5.4) ----
// Hand-rolled streaming multipart/form-data parser: one field `file`
// only, max 500 MB, streamed to disk, never buffered in RAM. The
// filename from the part header is ignored for the disk name.
export async function readMultipartDeb(req) {
  const ct = req.headers['content-type'] || '';
  const m = ct.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) throw new InstallError(400, 'upload must be multipart/form-data with a file field');
  const boundary = (m[1] || m[2]).trim();
  const len = Number(req.headers['content-length'] || 0);
  if (len > DEB_MAX_BYTES) throw new InstallError(413, 'That file is too big — the limit is 500 MB.');
  await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
  // Uploads expire after 24 h — prune on the next upload.
  try {
    const now = Date.now();
    for (const f of await fsp.readdir(INSTALL_STAGING_DIR)) {
      if (!f.endsWith('.deb')) continue;
      const st = await fsp.stat(path.join(INSTALL_STAGING_DIR, f)).catch(() => null);
      if (st && now - st.mtimeMs > 24 * 3600 * 1000) await fsp.unlink(path.join(INSTALL_STAGING_DIR, f)).catch(() => {});
    }
  } catch { /* pruning is best-effort */ }
  const id = newJobId();
  const tmpFile = path.join(INSTALL_STAGING_DIR, id + '.deb');
  const out = fs.createWriteStream(tmpFile);
  const bnd = Buffer.from('--' + boundary);
  const needle = Buffer.concat([Buffer.from('\r\n'), bnd]);
  let state = 'preamble';
  let buf = Buffer.alloc(0);
  let filename = null;
  let fileBytes = 0;
  const writeChunk = (data) => new Promise((resolve, reject) => out.write(data, (e) => (e ? reject(e) : resolve())));
  try {
    for await (const chunk of req) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (state === 'preamble') {
          const i = buf.indexOf(bnd);
          if (i === -1) { buf = buf.subarray(Math.max(0, buf.length - bnd.length)); break; }
          buf = buf.subarray(i + bnd.length);
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; break; }
          if (buf[0] === 0x0d && buf[1] === 0x0a) { buf = buf.subarray(2); state = 'headers'; continue; }
          break;
        }
        if (state === 'headers') {
          const i = buf.indexOf('\r\n\r\n');
          if (i === -1) break;
          const head = buf.subarray(0, i).toString('utf8');
          buf = buf.subarray(i + 4);
          const disp = head.match(/Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i);
          if (!disp || disp[1] !== 'file') throw new InstallError(400, 'upload must carry one field named "file"');
          filename = disp[2] || '';
          if (!filename.toLowerCase().endsWith('.deb')) throw new InstallError(400, 'That is not a .deb file.');
          state = 'file';
          continue;
        }
        if (state === 'file') {
          const i = buf.indexOf(needle);
          if (i !== -1) {
            if (i > 0) { await writeChunk(buf.subarray(0, i)); fileBytes += i; }
            buf = buf.subarray(i + needle.length);
            state = 'after-file';
            continue;
          }
          const keep = needle.length + 4;
          if (buf.length > keep) {
            const w = buf.subarray(0, buf.length - keep);
            await writeChunk(w); fileBytes += w.length;
            buf = buf.subarray(buf.length - keep);
          }
          if (fileBytes > DEB_MAX_BYTES) throw new InstallError(413, 'That file is too big — the limit is 500 MB.');
          break;
        }
        if (state === 'after-file') {
          if (buf.length < 2) break;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; break; }
          throw new InstallError(400, 'upload must carry exactly one file field');
        }
        break;
      }
      if (state === 'done') break;
    }
  } catch (e) {
    try { req.destroy(); } catch { /* socket gone */ }
    await new Promise((r) => out.end(r)).catch(() => {});
    await fsp.unlink(tmpFile).catch(() => {});
    throw e;
  }
  await new Promise((r) => out.end(r));
  if (state !== 'done' && state !== 'after-file') { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'incomplete upload — the file did not arrive'); }
  if (!filename) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'upload must carry one field named "file"'); }
  if (fileBytes === 0) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'That file is empty.'); }
  if (fileBytes > DEB_MAX_BYTES) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(413, `That file is ${Math.round(fileBytes / 1048576)} MB — the limit is 500 MB.`); }
  const info = await dpkgDebInfo(tmpFile);
  if (!info.ok || !info.package) { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, 'That is not a .deb file.', info.error || undefined); }
  if (info.arch !== 'amd64') { await fsp.unlink(tmpFile).catch(() => {}); throw new InstallError(400, `This .deb is for ${info.arch}, not amd64.`); }
  return { id, filename, bytes: fileBytes, package: info.package, version: info.version, arch: info.arch };
}
// Resolve a .deb install source (upload / host path / URL) to a staged
// file + its real package identity, synchronously, before any job.
export async function resolveDebSource(body) {
  const keys = ['upload_id', 'path', 'url'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '');
  if (keys.length !== 1) throw new InstallError(400, 'give exactly one of upload_id, path or url');
  await fsp.mkdir(INSTALL_STAGING_DIR, { recursive: true });
  let stagingFile, filename, sourceKind;
  if (body.upload_id) {
    if (typeof body.upload_id !== 'string' || !/^[a-z0-9]+$/.test(body.upload_id)) throw new InstallError(400, 'invalid upload_id');
    stagingFile = path.join(INSTALL_STAGING_DIR, body.upload_id + '.deb');
    if (!await exists(stagingFile)) throw new InstallError(400, 'that upload is gone (uploads expire after 24 h) — upload the .deb again');
    filename = body.upload_id + '.deb';
    sourceKind = 'upload';
  } else if (body.path) {
    if (typeof body.path !== 'string' || !body.path.startsWith('/')) throw new InstallError(400, 'path must be an absolute path on the host');
    if (!await exists(body.path)) throw new InstallError(400, `not found: ${body.path}`);
    try { await fsp.access(body.path, fs.constants.R_OK); } catch { throw new InstallError(400, `not readable: ${body.path}`); }
    stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    await fsp.copyFile(body.path, stagingFile);
    filename = path.basename(body.path);
    sourceKind = 'path';
  } else {
    const url = String(body.url);
    let u;
    try { u = new URL(url); } catch { throw new InstallError(400, 'That is not a valid URL.'); }
    if (u.protocol !== 'https:') throw new InstallError(400, 'The .deb URL must be https.');
    if (!u.pathname.toLowerCase().endsWith('.deb')) throw new InstallError(400, 'That link did not give me a .deb file (the URL does not end in .deb).');
    stagingFile = path.join(INSTALL_STAGING_DIR, newJobId() + '.deb');
    const dl = await execFileAsync('curl', ['-L', '--max-time', '300', '--max-filesize', String(DEB_MAX_BYTES), '-o', stagingFile, url], { timeout: 320000, maxBuffer: 4 * 1024 * 1024 });
    if (!dl.ok) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, `Could not download that .deb: ${(dl.stderr || dl.error || '').trim().split('\n').slice(-2).join(' ')}`); }
    const st = await fsp.stat(stagingFile).catch(() => null);
    if (!st || st.size === 0) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That link did not give me a .deb file (empty download).'); }
    if (st.size > DEB_MAX_BYTES) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(413, 'That download is too big — the limit is 500 MB.'); }
    filename = path.basename(u.pathname);
    sourceKind = 'url';
  }
  // Magic bytes first: a .deb starts with "!<arch>\n" — an HTML error
  // page fails here before dpkg-deb ever runs.
  const fh = await fsp.open(stagingFile, 'r').catch(() => null);
  let head = '';
  if (fh) { const b = Buffer.alloc(8); await fh.read(b, 0, 8, 0).catch(() => {}); await fh.close().catch(() => {}); head = b.toString('latin1'); }
  if (head !== '!<arch>\n') { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That link did not give me a .deb file (got HTML/text).'); }
  const info = await dpkgDebInfo(stagingFile);
  if (!info.ok || !info.package) { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, 'That is not a .deb file.', info.error || undefined); }
  if (info.arch !== 'amd64') { await fsp.unlink(stagingFile).catch(() => {}); throw new InstallError(400, `This .deb is for ${info.arch}, not amd64.`); }
  return { stagingFile, filename, sourceKind, package: info.package, version: info.version, arch: info.arch, depends: info.depends };
}

// ---- generated files (design §4) ----
export function genInstallYaml(p) {
  const lines = [];
  lines.push('version: 1');
  lines.push(`project: ${p.appId}`);
  lines.push(`# Installed via ${p.method} on ${nowIso().slice(0, 10)}. Source: ${p.source}.`);
  lines.push('# Regenerated on reinstall — hand edits are lost. See install.json.');
  lines.push('runtime:');
  lines.push('  # Schema requires a language; the image pin IS the resolution.');
  lines.push('  language: node');
  lines.push(`  image: ${p.image}`);
  // prun REQUIRES a run.command in polymath.yaml — omitting `run:` fails
  // the build with "missing field `run`" (seen on http-party/http-server,
  // 2026-12-26). When the repo gives no run command (Dockerfile with
  // ENTRYPOINT but no CMD), the image's ENTRYPOINT is the run command.
  // If neither exists, FAIL FAST here — writing `true` (the old fallback)
  // made the container run `true` and exit in 1 s while the real app
  // never started (docker-nginx-hello-world, 2026-12-27). Detect is
  // supposed to resolve the base image's default command first; reaching
  // here with nothing means detect missed it, and a silent `true` would
  // install a dead app.
  const runCmd = p.runCommand || p.entrypoint;
  if (!runCmd) throw new Error(`No run command for ${p.appId} — the source gives no CMD/ENTRYPOINT and no default could be determined. Add a CMD to the Dockerfile or pick a runnable command.`);
  lines.push('run:');
  lines.push(`  command: ${JSON.stringify(runCmd)}`);
  if (p.port) {
    lines.push('ports:');
    lines.push(`  - container: ${p.port}`);
    lines.push(`    host: ${p.port}`);
    lines.push('    protocol: tcp');
    lines.push('    publish: true');
  }
  lines.push('sandbox:');
  lines.push(`  memory_mb: ${p.memoryMb || 512}`);
  lines.push('  cpu: 1.0');
  lines.push('  pids: 256');
  // Intended policy; the launch path records the actual one (design
  // §4.2 network note — on the VM adapter prun maps every mode to host).
  lines.push(`  network: ${p.kind === 'cli' ? 'internal-only' : 'full'}`);
  // Installed apps need a writable rootfs to actually run: nginx needs
  // /var/cache/nginx + /var/log/nginx, GUI apps need ~/.config. prun's
  // --read-only only gives a writable /tmp tmpfs, so readonly_rootfs:
  // true makes Start fail (nginx emerg: mkdir /var/cache/nginx failed,
  // read-only file system) while the install's own verify — which runs
  // without the sandbox — passes. Desktop launch already uses false for
  // gui/Chrome (Firefox precedent, design §4). Default false for installs.
  lines.push(`  readonly_rootfs: ${p.readonlyRootfs === true ? 'true' : 'false'}`);
  lines.push('  cap_drop: ["NET_RAW", "MKNOD"]');
  lines.push('  # Quoted: unquoted `no` is boolean false in YAML 1.1 parsers.');
  lines.push('  restart: "no"');
  return lines.join('\n') + '\n';
}
export async function genInstallDockerfile(p, dir) {
  const head = (lines) => lines.join('\n') + '\n';
  let body = '';
  if (p.dockerTemplate === 'apt-closure') {
    body = head([
      `# Installed from apt: ${p.package} ${p.pkgVersion} (bookworm). Method: apt.`,
      '# UNIFIED INSTALL PROCEDURE (one for every app): apt installs the',
      '# downloaded .debs and resolves their dependencies itself, in',
      '# dependency order. Never bare `dpkg -i` for resolution — it does',
      '# not resolve deps, so ordering breaks (Chrome: systemd pre-depends',
      '# on libssl3 unpacked-but-unconfigured). The closure was downloaded',
      '# on the host by the fetch probe; apt here only installs local files.',
      `# Reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:base-bookworm',
      'USER root',
      'COPY debs/ /tmp/debs/',
      'RUN apt-get install -y --no-install-recommends /tmp/debs/*.deb && rm -rf /tmp/debs && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'apt-direct') {
    body = head([
      `# Installed from apt: ${p.package} ${p.pkgVersion} (bookworm). Direct apt — this host`,
      '# has direct internet, no egress proxy.',
      'FROM polymath/runtime:base-bookworm',
      'USER root',
      `RUN apt-get update && apt-get install -y --no-install-recommends ${p.package} \\`,
      '    && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'deb') {
    // ONE template for VM and laptop (unified install procedure): apt
    // installs the .deb + its downloaded Depends closure and resolves
    // them in dependency order. No bare `dpkg -i`, no `|| true` + `-f`
    // safety net — that pair hid ordering failures instead of fixing
    // them (Chrome, 2026-12-27). The closure was downloaded on the
    // host by the fetch probe (VM) or resolves from the repos directly
    // (laptop, direct network).
    body = head([
      `# Installed from .deb: ${p.package} ${p.pkgVersion}. Method: deb.`,
      '# UNIFIED INSTALL PROCEDURE (one for every app): apt installs the',
      '# local .debs and resolves dependencies itself, in order.',
      `# Reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:base-bookworm',
      'USER root',
      'COPY debs/ /tmp/debs/',
      'RUN apt-get install -y --no-install-recommends /tmp/debs/*.deb && rm -rf /tmp/debs && apt-get clean && rm -rf /var/lib/apt/lists/*',
    ]);
  } else if (p.dockerTemplate === 'node') {
    body = head([
      `# Installed from GitHub: ${p.repoUrl} (${p.commit})`,
      '# Detection: Node (package.json + lockfile). DO NOT hand-edit —',
      `# reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:node-22',
      'COPY src/ /app/',
      'WORKDIR /app',
      'RUN npm ci --omit=dev',
      'ENV PATH="/app/node_modules/.bin:${PATH}"',
    ]);
  } else if (p.dockerTemplate === 'rust') {
    body = head([
      `# Installed from GitHub: ${p.repoUrl} (${p.commit})`,
      '# Detection: Rust (Cargo.toml + Cargo.lock). DO NOT hand-edit —',
      `# reinstall regenerates this file. See apps/${p.appId}/install.json.`,
      'FROM polymath/runtime:rust-1.82.0',
      'COPY src/ /app/',
      'WORKDIR /app',
      'RUN cargo build --release',
    ]);
  } else if (p.dockerTemplate === 'dockerfile') {
    // The repo's own Dockerfile, copied verbatim with a header comment
    // recording the source commit. (A comment line before a `# syntax=`
    // directive disables it — which is what this sandbox wants anyway:
    // the gateway-frontend container fails here, see dashboard/Dockerfile.)
    const repoDf = await fsp.readFile(path.join(dir, 'Dockerfile'), 'utf8');
    body = `# Installed from GitHub: ${p.repoUrl} (${p.commit})\n# Detection: repo's own Dockerfile, copied verbatim. DO NOT hand-edit —\n# reinstall regenerates this file. See apps/${p.appId}/install.json.\n${repoDf}`;
  } else {
    throw new Error(`no Dockerfile template for method ${p.method}`);
  }
  if (p.kind === 'gui' && p.method !== 'hub') {
    body += head([
      '# GUI app: writable HOME + polymath user (the VM base has no such user;',
      '# the laptop base does — create if missing). No xpra/xvfb in this image.',
      '# USER root: useradd + chown need root (the base image defaults to',
      '# USER polymath on the laptop). The section ends with USER polymath.',
      'USER root',
      'RUN (id polymath 2>/dev/null || useradd -m -s /bin/bash polymath) && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath',
      `COPY start.sh /usr/local/bin/start-${p.appId}.sh`,
      `RUN chmod 755 /usr/local/bin/start-${p.appId}.sh`,
      'USER polymath',
    ]);
  }
  return body;
}
