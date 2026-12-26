# Sources — where each fact came from

## Live checks (tool output, this session 2026-12-24)

| Fact | Source | Time (+06) |
|---|---|---|
| MCP alive, /health 200, 15 tools | laptop-terminal MCP `run_command` (uptime) | 02:54 |
| Docker not on laptop; docker.io 29.1.3 in apt; download.docker.com 200 | laptop-terminal MCP `run_command` | ~02:55 |
| Universal image sizes (Docker Hub) | `browser.search` / Hub data, compressed sizes | ~02:59 |
| Laptop disk breakdown (`du`) | laptop-terminal MCP `run_command` | ~03:04 |
| Cleanup verified (`df` before/after) | laptop-terminal MCP `run_command` + `ls` | ~03:10 |
| Space Docker files | `muse.read` of `docker-live-projects/` compose.yaml, PLAN.md, README.md | 03:15 |
| Laptop cgroup controllers | laptop-terminal MCP `run_command` (`/sys/fs/cgroup/cgroup.controllers`) | 03:18 |
| Laptop Node via nvm (v22/v24) + ports | laptop-terminal MCP `run_command` (`node --version`, `ss -tlnp`) | 03:19 |
| Dashboard Space actions | `artifact.list_actions` on `project-docker-dashboard` | 03:19 |
| fb-cli tests; Hub scripts (no test script) | VM `exec` (grep `#[test]`) + laptop MCP (`package.json`) | 03:21 |
| Docker not on laptop (re-check); x86_64; 17 GB free | laptop-terminal MCP `run_command` | 03:22 |
| VM stack DOWN (nerdctl missing, containerd inactive, hub/pitch 000) | VM `exec` readiness check | 03:24 |
| Bundled engine binaries in workspace (nerdctl, crun, wrappers, scripts) | VM `exec` plain `ls` + `file` (nothing run) | 03:26 |

## Files read (plain viewing, no execution)

- `~/workspace/projects/docker-live-projects/compose.yaml`
- `~/workspace/projects/docker-live-projects/PLAN.md` (lines 1–240)
- `~/workspace/projects/docker-live-projects/README.md` (lines 1–60)
- `~/workspace/projects/polymath-runtime/PLAN.md` (moved here, 2026-12-24 03:25)

## Standing records (earlier sessions, cited not re-verified today)

- Tailscale tailnet + IPs, SSH to phone Termux — `~/MEMORY.md`,
  `~/memory/topics/vm-laptop.md` (verified 2026-12-22).
- VM balloon RAM pull + watchdog, swap verdict — `~/AGENTS.md`,
  `~/workspace/tools/swap-verdict.md` (2026-12-23).
- Friends digest, fb-cli, Thought Station, podcast, void-launcher —
  `~/MEMORY.md` and `~/memory/topics/*.md`.
- Docker Hub image sizes were read from Hub data, not guessed.

## Rules for adding sources

- A fact enters `evidence.md` only with a check behind it (command output,
  file read, fetched page). "I think" is not a source.
- If a check contradicts an older note, the newer check wins and the old
  note is corrected in place, with the date.
- Raw command output goes in `evidence/` with a dated filename.
