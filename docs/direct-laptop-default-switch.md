# Direct laptop = default, MCP = fallback — switch record

**Date:** 2026-12-26 ~23:05–23:30 +06. **Approved by Shuvo:** "Jegulo baki
oigulo koree felo" (~23:03), after the POC proved 7–8× faster.
**Track 2 coordinator note:** the brief said to fan out to scoped
sub-agents; at depth 2/2 spawning is unavailable, so the work was done
directly in this track. No PLAN.md change (per constraint).

## What changed

| File | Change |
|---|---|
| `~/workspace/scripts/laptop_transport.py` (NEW) | Shared transport: direct-first via the **safe client** (`~/workspace/projects/direct-laptop/direct_laptop.py` — safety filter + audit log + token header), MCP fallback. One wrapper + one fallback, no rewrite. |
| `~/workspace/scripts/laptop.py` | `run` / `list` / `read` / `write` try direct first, fall back to MCP on transport failure. `status` (manage_task) stays MCP — no direct equivalent. `--bg` stays MCP. Outputs are translated back to the exact MCP shapes (`Exit code: N`, `[dir]` tree, `N: ` numbered read, `write_file … OK`). |
| `~/workspace/scripts/sync_thought_station.py` | `mcp_run_command` tries direct first, MCP fallback. `read_file` / `write_file` stay MCP (see scope note). |
| `~/workspace/scripts/sync_memory_skills.py` | Same `mcp_run_command` switch. `read_file` / `write_file` stay MCP. |
| `~/workspace/projects/direct-laptop/` | Canonical safe client (moved here ~23:14 by a parallel track). The old `polymath-docker/scripts/direct-laptop.py` is now a shim to it. This track rewired onto the safe client — no job bypasses the filter or the audit log. |

## How default + fallback work

- Direct path = mini server `POST /job` via the safe client. Every job
  is filtered by `safety.py` (credential paths, destructive shell
  patterns, unknown kinds, non-read-only `db_query`) and audit-logged
  to `direct-laptop/audit/audit.jsonl` (token never logged).
- Fallback triggers ONLY on a transport failure (direct unreachable,
  timeout, bad response, missing exit marker). A non-zero laptop exit
  code is the command's result, not a fallback.
- **A safety block is a hard failure, never a fallback** — falling back
  to MCP on a blocked job would bypass the filter. `SafetyBlocked`
  propagates and the caller reports it.
- Every fallback logs one stderr line:
  `[transport] direct failed for run '…': DirectError: …; falling back to MCP`
  Direct successes are silent unless `DIRECT_LAPTOP_VERBOSE=1`.
- Exit codes: the mini server's `command` job returns no exit code, so
  the transport appends `; echo __DIRECT_EXIT:$?` and parses the marker
  at the END of the stream (see bug note below).
- Escape hatches (env): `DIRECT_LAPTOP_DISABLE=1` (MCP only),
  `DIRECT_LAPTOP_JOB_URL` (override, fallback test),
  `DIRECT_LAPTOP_VERBOSE=1` (log every direct call + ms).

## Scope note — what did NOT switch, and why

- Sync `read_file` / `write_file` stay MCP. The mini server cannot
  serve their exact interfaces: its `read_file` is `head -c 200000`
  with no pagination and no `N: ` line numbers (the memory-skills pull
  path parses those), and its `write_file` takes base64 with no parent
  auto-create and no `append` mode (the Thought Station binary push
  relies on both). Switching those would be a rewrite of the pull/push
  paths, not a transport swap — left for a separate decision.
- The syncs' wall-clock win is still real: every `run_command`
  (manifest build, chunk prep/fetch, decode+verify, cleanup) now goes
  direct at ~0.8 s instead of ~5.7 s; file ops stay MCP.

## Verification (all live, 2026-12-26 ~23:17–23:28)

### 1. The 4 POC commands through the new default (`laptop.py run`, 3 runs each)

Direct-call ms from the audit log (the transport's own measurement,
no Python startup in it); wall ms = full `laptop.py run` process.

| Command | Direct runs (ms) | Direct median | Old MCP median | Wall median |
|---|---|---|---|---|
| `echo hello` | 863, 776, 803 | **803** | 5,766 | 1,307 |
| `cat ~/polymath-runtime/dashboard/server.mjs \| head -1` | 782, 781, 779 | **781** | 5,904 | 1,111 |
| `/home/polymath/bin/nerdctl ps --format '{{.Names}}'` | 1065, 893, 896 | **896** | 5,679 | 1,478 |
| `ls ~/polymath-runtime/apps/` | 812, 791, 785 | **791** | 5,721 | 1,214 |

Overall direct median 797 ms (12 calls) — **~7× faster than MCP**.
Outputs verified identical to the POC baseline. MCP baseline
re-measured live through the same CLI (`DIRECT_LAPTOP_DISABLE=1`):
7,799 ms wall for `echo hello`.

### 2. Forced-failure fallback — YES

`DIRECT_LAPTOP_JOB_URL=http://127.0.0.1:9/job` (dead port):
`[transport] direct failed for run 'echo FALLBACK-PROBE': DirectError: mini server error: {"ok": false, "error": "URLError: <urlopen error [Errno 111] Connection refused>"}; falling back to MCP` — then MCP completed, `Exit code: 0 / FALLBACK-PROBE`, 7,535 ms wall.

### 3. Safety blocks — hard fail, NO MCP fallback — YES

| Job | Result |
|---|---|
| `laptop.py run "rm -rf /"` | rc=1, `!! blocked by safety filter: rm -rf on an absolute path` |
| `laptop.py run "sudo apt update"` | rc=1, `!! blocked by safety filter: sudo (needs the laptop owner's password)` |
| `laptop.py read ~/.ssh/id_rsa` | rc=1, `!! blocked by safety filter: credential/secret path fragment: '.ssh'` |

All three are in `audit/audit.jsonl` with `ok: false` + the exact
`blocked_reason`, and no fallback line appears for any of them.

### 4. list / read / write parity — YES

`list` and `read` outputs via direct are byte-identical to MCP
(`diff` clean). `write` via direct: `write_file
direct-laptop-probe.txt: OK (14 chars)`, content verified on the
laptop with `cat`, probe file removed after.

### 5. Sync cron dry-runs — PASS (read-only, nothing moved, nothing sent)

- **Memory/skills** (`sync_memory_skills.py --dry-run`, 7.5 s):
  laptop manifest built through the new path (`[transport] direct
  command: 971 ms`, `977 ms`), sha unchanged, 690 saved entries
  reused. Plan: 7 files to laptop, 0 to VM, 0 conflicts. No fallback
  lines. `DRY RUN: no files were changed, manifest untouched.`
- **Thought Station** (read-only driver: `vm_walk` + `laptop_manifest`
  + `compute_plan`, no pushes): VM 725 files, laptop 4,132 files,
  6 to laptop, 719 in sync, 3,407 laptop-only (kept), 0 errors.
  After the marker fix below: 41 s, 145 direct calls, **0 fallback
  lines**. First run (before the fix) completed too, via fallback —
  see bug note.

## Bug found by verification, fixed in this track

**No-trailing-newline outputs lost the exit marker.** The transport
parsed the marker as "last line starts with `__DIRECT_EXIT:`", but a
command whose output has no trailing newline (e.g. `cat` of an 11 KB
base64 chunk) joins the marker onto its last line, so the parse
failed and every chunk fetch fell back to MCP (first TS dry-run:
~158 s, ~145 fallbacks — still correct, just slow). Fix: match the
marker at the END of the stream with a regex and strip it, which
reconstructs the exact original output either way. Verified with an
11,000-byte no-newline probe file: `wc -c` returns exactly 11000 via
direct, and the TS dry-run dropped from ~158 s to 41 s with 0
fallbacks. (Side note found the same way: the mini server drops
stderr whenever stdout is non-empty — a `cat` of a missing file
shows an empty stdout with the real exit code, not the error text.
Pre-existing server behaviour, not changed here; the exit code is
still reported, so nothing is silent.)

## Token hardening — VM side done, laptop step pending

- **VM side DONE:** strong random token (43 chars, `secrets.token_urlsafe(32)`)
  generated 2026-12-26 ~23:06, stored at `~/.config/direct-laptop/token`
  (mode 0600, outside any repo). The safe client sends it as
  `Authorization: Bearer <token>` on every job (verified: the client
  loads it; the server accepts the header today). The token appears in
  NO file under `~/workspace/projects/direct-laptop/`,
  `~/workspace/projects/polymath-docker/` (tracked files), or
  `~/workspace/scripts/`, and NOT in `audit/audit.jsonl` (checked
  programmatically; only first-4 `0mMI` is ever written down).
- **Laptop step PENDING — needs Shuvo on the laptop.** The mini server
  still enforces only the tailnet IP allowlist; it ignores the header.
  No sudo is needed (user service). Exact steps:

  1. Copy the token value from the VM file
     `~/.config/direct-laptop/token` — Shuvo reads it himself from
     his own VM terminal — into `~/.config/mini-server-token` on the
     laptop, then `chmod 600 ~/.config/mini-server-token`. Never send
     the token through MCP, the bridge, the sync, email, or chat.
  2. Apply this patch to `~/mini-server.py` (three spots):
     ```python
     # near the top, after TAILNET / HOME:
     def _load_token() -> str | None:
         try:
             with open(os.path.expanduser("~/.config/mini-server-token"),
                       encoding="utf-8") as f:
                 return f.read().strip() or None
         except OSError:
             return None

     MINI_SERVER_TOKEN = _load_token()
     ```
     ```python
     # in Handler, next to _allow:
     def _authorized(self) -> bool:
         if not MINI_SERVER_TOKEN:
             return True  # no token installed yet; allowlist only
         import hmac
         return hmac.compare_digest(
             self.headers.get("Authorization") or "",
             "Bearer " + MINI_SERVER_TOKEN)
     ```
     ```python
     # in do_POST, right after the _allow() 403 check:
     if self.path == "/job" and not self._authorized():
         self._json(401, {"ok": False, "error": "bad or missing bearer token"})
         return
     ```
     Only `/job` requires the token — `/tunnel/*` is untouched (the
     tunnel agent does not send it) and `/health` stays open.
  3. `systemctl --user restart mini-server`, then
     `systemctl --user status mini-server` and
     `curl localhost:8787/health` to confirm it is up.
  4. Verify enforcement: a `/job` call without the header must get
     401, while VM calls (which already send the header) keep working.
     Rollback if anything breaks: delete `~/.config/mini-server-token`
     and restart — the server falls back to allowlist-only.

## Separate known issue (NOT this track)

The VM-side tunnel agent is down (`agent_connected: false`), so the
phone's `/hub/` / `/pitch/` URLs return 503. Flagged, not fixed here
— it blocks only the reverse-proxy half of the mini server, not `/job`.
