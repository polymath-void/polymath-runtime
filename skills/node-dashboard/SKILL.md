---
name: node-dashboard
description: Build and run the polymath-runtime control-plane dashboard — Node.js stdlib HTTP server (no framework), static vanilla-JS frontend, SSE live build logs, tailnet-only binding, owner-only, under 100 MB RAM. Manual control first: nothing runs without the owner's tap.
---

# Node Dashboard — the control plane for polymath-runtime

Use this skill when building, running or changing the dashboard that manages the Docker system: the HTTP server, the frontend, live logs, configuration editing, per-resource maintenance, or the job queue. The dashboard manages Docker — it is NOT the Space dashboard (that stays the project browser; cards link to apps, this dashboard controls the runtime).

## Verified facts this skill rests on

- Node.js is on the laptop via nvm: v22.23.4 and v24.24.0 (verified 2026-12-24). No Node install is needed for a host run.
- Node is NOT on PATH in non-interactive shells — `.bashrc` loads nvm. Any script, cron job or systemd unit that starts the dashboard must source nvm first (see "Starting it" below) or use the absolute node path.
- Proposed port: 8888. Already in use on the laptop: 8787 and 8443 (mini-server), 3000/3001 (Hub/Pitch), 8000/8080 (Pitch backend/Caddy). Do not bind 8888 without checking it is free first.
- Access is tailnet-only, owner-only. The mini-server allowlist pattern is `100.64.0.0/10` (the Tailscale CGNAT range). The laptop is `polymath-void` 100.89.172.2, the VM is `muse` 100.116.95.51, the phone Termux is 100.94.146.41:8022 — all on the same tailnet (recorded 2026-12-22). No public exposure, ever.
- Target: under 100 MB RAM. The dashboard itself costs ~50–100 MB on the 2-core laptop (PLAN.md §11d).
- Hosting: host process first (simplest — needs no Docker to start it); containerised on our own node runtime image later.
- State is local, in the workspace (SQLite/JSON). No third-party control plane, no outside account, no data leaves the machine.

## Stack — stdlib only, on purpose

- HTTP server: Node.js `node:http` (stdlib). No Express, no Fastify, no framework. The server is small enough that a framework would cost more than it saves, and every dependency is a supply-chain risk.
- Frontend: static HTML + vanilla JavaScript, served by the same server. No build step, no bundler, no framework. The page must work in a phone browser over the tailnet.
- Live logs: Server-Sent Events (`text/event-stream`). One GET per stream, server pushes lines as they arrive. No WebSocket — SSE is enough for one-way logs and survives the tailnet proxy.
- Data: SQLite or JSON files in the workspace. Start with JSON files; move to SQLite only when a query needs it.
- Long operations (builds, restarts, image pulls) run through the job-queue pattern proven by the Space dashboard: `enqueuejob` → a loop claims the job (`claimjobs`) → result posted back (`completejob` / `canceljob`) → live state via `getstate` / `heartbeat`. Adopt the same shape; do not rebuild the queue.

## Starting it

```bash
# non-interactive shells do NOT have node on PATH — load nvm first
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm use 22
node --version   # must print v22.23.4 (or v24.24.0 with `nvm use 24`)
node server.js
```

- Bind to the tailnet address (or 0.0.0.0 behind the allowlist check) and port 8888. Never bind a public interface, never expose the port beyond the tailnet.
- Check the port first: `ss -tlnp | grep 8888` must be empty before starting; if it is taken, stop and report — do not silently pick another port.
- A systemd user unit is the way to keep it running on the laptop (see the linux-sandbox skill for the unit shape; `MemoryMax=100M`, `CPUQuota=50%`, `TasksMax=128`). On the VM, units are wiped on restart — the restore routine must recreate it from the workspace.

## The five views

1. **Analysis dashboard** — the whole Docker system at a glance: every project, its runtime version, container state, live CPU/RAM/disk per project (Docker API + cgroup stats), image and volume sizes, health (curl-verified, never asserted), disk trend, and an issues list.
2. **Configuration dashboard** — edit `polymath.yaml` per project (runtime version, limits, network policy, ports, services) and global config (registry, defaults, prune policy). Every change is validated before it applies; applying restarts only the affected containers.
3. **Per-resource maintenance** — one config screen per resource type: images (rebuild, prune), volumes (prune, resize), networks, containers (start, stop, restart, logs), runtime versions (add a version → build its image).
4. **Live build logs** — streaming logs of image builds and container logs over SSE, per project, while they run.
5. **Runtime issue view** — what is inside a runtime (image layers, installed toolchain versions, outdated versions), failed health checks, OOM kills, disk pressure. If something is kept in the runtime, its problem shows here.

## Manual control first

- Everything is a button. Nothing starts, stops, rebuilds or deletes without the owner's tap.
- The only exception is the auto-update watcher, and only when the owner enables it for that project (opt-in per project). A watcher that is off must never act.
- Destructive actions (delete a volume, prune images, stop a live project) need a confirm step in the UI — the button asks once, then acts. Never a one-click delete.
- Every action is logged (who, what, when, result) in the local state, so the owner can see what the dashboard did.

## Live logs over SSE

```js
// server — Node.js stdlib only
const http = require('node:http');

function sendLog(res, line) {
  res.write(`data: ${JSON.stringify({ line })}\n\n`);
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/logs/')) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    // stream lines as they arrive; send a final `done` event, then end
    sendLog(res, 'build started');
  }
});

server.listen(8888);
```

- The client is an `EventSource` in vanilla JS. On `done`, close the stream and show the result. On error, show "stream lost — reconnecting" and reconnect; never spin in a tight retry loop.
- One stream per build/log view. Close the stream when the user leaves the view — an idle stream is a leak.
- Log lines are append-only; the dashboard never edits history. A failed build keeps its full log.

## Health is curl-verified, never asserted

- A project is "live" only if its health endpoint answers a real request. Starting a container does not make it live.
- `prun status` and the dashboard both follow this rule (adopted from the old Space Docker dashboard).
- A failed health check appears in the runtime issue view with the time, the URL checked, and the exact error — not a bare red dot.

## VM entries — mark what cannot be enforced

- The VM cannot enforce cgroup limits (zero controllers) and cannot do `docker exec`-style debugging (`setns` is blocked). The dashboard must mark every VM entry "not enforceable" — same rule as the linux-sandbox skill.
- Live log streaming needs the daemon reachable. Laptop: direct. VM: via the existing mini-server/tunnel pattern, state only.
- The dashboard manages Docker; it does not replace the Space dashboard. Link the two: a Space card opens the app; the dashboard opens the control view for the same project.

## Security rules

- Tailnet-only binding + `100.64.0.0/10` allowlist check on every request (same pattern as the mini-server). A request from outside the tailnet gets a 403, nothing else.
- Owner-only: no login page, no accounts — the tailnet is the boundary. If the tailnet is down, the dashboard is unreachable, and that is the correct failure mode.
- Never serve the workspace as static files. Only the dashboard's own frontend directory is served; every other path is an API route or a 404.
- Never put secrets in URLs, logs or SSE streams. Secrets are mounted at run time only, never baked into images and never shown in the dashboard.
- Validate every `polymath.yaml` edit server-side before applying it. A bad edit must be rejected with the exact validation error, never half-applied.

## Verification checklist (before claiming the dashboard works)

- [ ] `node --version` prints v22.23.4 or v24.24.0 after sourcing nvm in a non-interactive shell.
- [ ] Port 8888 is free before start and listening after start (`ss -tlnp | grep 8888`).
- [ ] The dashboard opens from the laptop browser and from the phone browser over the tailnet.
- [ ] A request from outside `100.64.0.0/10` gets a 403.
- [ ] All five views render; live logs stream over SSE and show a real build line-by-line.
- [ ] A button tap (e.g. stop a test container) acts once, logs the action, and the UI shows the result.
- [ ] `prun status` and the dashboard agree on which projects are live (both curl-verified).
- [ ] RAM stays under 100 MB while idle and while streaming one log view.
