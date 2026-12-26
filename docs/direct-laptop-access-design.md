# Direct laptop access — design

Date: 2026-12-26. Laptop: HP Pavilion g6, Mint 22.3, `polymath-void`,
Tailscale 100.89.172.2, user `polymath`. VM: `muse`, 100.116.95.51.
Status: investigation only — nothing built, nothing installed, MCP untouched.

## Chosen path: the mini server on port 8787 (already running)

Use the laptop mini server (`/home/polymath/mini-server.py`, Python stdlib,
systemd user service `mini-server.service`, active and running) as the direct
channel. It is the daemon Shuvo asked for on 2026-12-23, built 2026-12-23/25,
and it already does the job. No new daemon needs to be written or installed.

- `GET /health`, `GET /vitals` — host, uptime, load, mem, disk.
- `POST /job {"kind": ..., "payload": {...}}` — 20 fixed job kinds:
  `vitals, list_dir, read_file, write_file, search, command, processes,
  kill_process, services, service_action, git_status, git_log, git_commit,
  db_list, db_tables, db_query, logs, packages, network, cron_list,
  disk_usage`.
- The `command` kind runs guard-checked shell text
  (`cd <cwd> && <command>`, 40 s timeout, cwd = laptop home).
- It is also the Tailscale reverse-proxy edge for the phone (`/hub/`,
  `/pitch/`, `/docker/*` via the VM tunnel agent).

## Evidence (verified live 2026-12-26 ~18:55–19:00 +06)

| Channel | Result |
|---|---|
| (b) Mini server 8787 via Tailscale proxy | **WORKS.** `GET /health` → `{"ok": true, "host": "polymath-void", "uptime": "1 day, 13 hours, 12 minutes", "load": "2.33 1.64 0.87", "mem": "2.9Gi / 7.7Gi", "disk": "93% used"}`. `POST /job` `{"kind":"vitals"}` → ok. `POST /job` `{"kind":"command","payload":{"command":"echo DIRECT-JOB-OK; hostname"}}` → `DIRECT-JOB-OK / polymath-void` in 0.8 s wall-clock for the whole round trip (curl through the proxy + command run). Guard verified: `read_file` on `~/.ssh/id_rsa` → `{"ok": false, "error": "blocked: credentials/keys never go through the bridge"}`. |
| (a) SSH over Tailscale, port 22 | **sshd is up, key auth UNVERIFIED.** Laptop side (via MCP): port 22 LISTEN on 0.0.0.0, `systemctl is-active ssh` → `active`. VM side: `ssh -o BatchMode=yes -o ConnectTimeout=10` via a proxy CONNECT helper → `Connection timed out during banner exchange`, rc=255. A second probe was stopped by an unanswered tunnel-approval prompt (user confirmation timed out) and was **not retried**. Whether the VM key is in the laptop's `~/.ssh/authorized_keys` is therefore still unknown. MCP could not check it either: any `run_command` mentioning `~/.ssh` fails with `client.py run_command failed rc=1` and empty stderr. |
| (c) A new daemon | **NOT NEEDED.** The mini server already is that daemon: stdlib Python, no dependencies, systemd-managed (auto-start + restart), tailnet-only. A new daemon would duplicate it. |
| MCP (current path, for comparison) | Python stdlib server on the laptop, HTTPS 443 on the Tailscale IP only, bearer token, root `~/projects`, 1 MB file cap, 45 s client timeout. Endpoint `https://polymath-void.tailb574ad.ts.net/mcp`. Flaky: Dec 26 10:30 sync failed with `MCP request did not complete`. |

Runtimes on the laptop (via MCP): `python3 3.12.3` in PATH. `node` is
**not** in the MCP shell's PATH (dashboard :8888 and Hub :3000 are running
node processes, so node exists somewhere — likely nvm — but not on PATH).
`cargo`/`rustc` also not on PATH. A Python-stdlib daemon reuses what is
already there; the mini server already does.

## Why it beats MCP

- One plain HTTP request through the Tailscale proxy, no MCP session
  handshake (initialize → notifications/initialized → tools/call), no
  bearer-token plumbing through the connector, no 45 s client timeout
  wrapper. The `command` job above answered in 0.8 s end to end.
- Same guard model as the MCP server (fixed job kinds, credential paths
  blocked), but the `command` kind covers anything the fixed kinds do not,
  while MCP `run_command` is the only escape hatch and goes through the
  flaky session layer.
- It is already systemd-managed on the laptop; MCP's server is too, but the
  mini server has no extra moving parts on the VM side (no connector
  client, no surrogate credential flow).
- Baseline note: `docs/mcp-baseline.md` does not exist yet — the MCP
  baseline is being measured in parallel by another agent. POC should time
  `POST /job` (`vitals` + `command`) against MCP `run_command` on the same
  commands once that baseline lands.

## Security boundary (hard rules, same as MCP)

- Tailnet only. The server accepts only localhost and 100.64.0.0/10
  (`_allow` in mini-server.py); anything else gets 403. Never bind it to a
  public interface, never expose 8787 to the internet.
- **No credentials, keys, tokens, or passwords through this path — ever.**
  The `BLOCKED` regex rejects `.ssh`, `.env`, `.pem`, `.key`, `id_rsa`,
  `id_ed25519`, `credentials`, `.gnupg`, `.aws`, `.netrc`, `secret`,
  `password`, `.keyring`, `wallet` in any path, query, or command text
  (verified live above). `db_query` is read-only (one SELECT/PRAGMA/EXPLAIN,
  no semicolons). Paths stay inside the laptop home (no `..`, no absolute
  paths outside `/home/polymath`).
- Known limitation, not a secret: the mini server has **no token** — auth
  is the source-IP allowlist only. Anyone on the tailnet (Shuvo's devices
  + this VM) can call `/job`. The tailnet holds only his machines, which is
  why this was accepted on 2026-12-23. Optional hardening for later (not
  for the POC): add a bearer token like the MCP server's.
- SSH, if ever used, must be key-only (`BatchMode`, no password auth),
  and the Termux key (`id_ed25519_termux`, for the phone) must never be
  used for the laptop.

## If the laptop is offline

- `/job` fails fast (proxy CONNECT error / timeout) — the caller must
  report "laptop unreachable" and **fall back to MCP**, which is the
  still-running path. Never a silent failure, never a retry loop, never
  queue-and-hope.
- Current state worth knowing: the VM-side tunnel agent is **down**
  (`/tunnel/status`: `agent_connected: false`, last seen effectively never;
  `/docker/health`: `tunnel agent not connected — the VM side is down or
  restarting`). So `/hub/` and `/pitch/` via the phone return 503 right
  now. That affects only the reverse-proxy half of the mini server, not
  `/job` — but the POC should note it, and restarting the VM tunnel agent
  is separate work.
- Laptop disk is 93% used (64G of 73G, 5.2G free) — flag before any job
  that writes large files.

## What Shuvo must approve / what needs installing

**For the chosen path (mini server): nothing.** It is already installed,
already running as a systemd service, already reachable. The POC is
client-side only: a small VM-side helper that POSTs to
`http://100.89.172.2:8787/job` through the existing Tailscale proxy.

**For SSH as a second path (optional, not recommended for the POC):**
two things, both need his say-so, neither done here —

1. Approve the tunnel request for port 22 on 100.89.172.2 (the first
   connection to a new port needs a user approval; the attempt on
   2026-12-26 timed out unanswered).
2. Add the VM's public key to `~/.ssh/authorized_keys` on the laptop.
   VM key fingerprint (public key only):
   `SHA256:BZJlEc2PGzQxcBZrDkwYlzdXeq55LMJbFFxRYYqBQ4c`
   (ED25519, comment `hatch`, from `~/.ssh/id_ed25519.pub` on the VM).
   This has to be done by Shuvo on the laptop — neither MCP (root is
   `~/projects`) nor the mini server (`.ssh` is blocked by design) can
   write `authorized_keys`. Password auth stays off; the Termux key is
   never used for the laptop.

## Recommendation for the POC

Time `POST /job` (`vitals`, `command`, `list_dir`, `read_file`) against
the MCP baseline on identical commands. If `/job` is consistently faster
and stable, make it the default laptop path and keep MCP as the fallback
for when the laptop is offline or the mini server is down. Do not remove
the MCP path.
