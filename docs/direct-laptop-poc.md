# Direct-laptop POC — mini server vs MCP, live timing

**Measured:** 2026-12-26 ~19:10–19:12 +06, from the VM.
Direct client: `scripts/direct-laptop.py` — a ~55-line Python stdlib script
that POSTs a `command` job to `http://100.89.172.2:8787/job` through the
runtime Tailscale proxy (`HTTPS_PROXY` host, port 3130 — see
`/opt/hatch/connectors/tailscale/CONNECTOR.md`). No credentials, keys, or
tokens in the script. Tailnet only. Same 4 commands, 3 runs each, as the
MCP baseline in `docs/mcp-baseline.md` (measured 2026-12-26 ~18:56, 12 calls,
0 failures). All four commands used the `command` job kind, so the
comparison is against MCP `run_command` on identical shell text.

## Results

| Command | MCP median | Direct run 1 | Direct run 2 | Direct run 3 | Direct median | Speedup |
|---|---|---|---|---|---|---|
| `echo hello` | 5,766 ms | 726 ms | 721 ms | 727 ms | **726 ms** | **7.9×** |
| `cat ~/polymath-runtime/dashboard/server.mjs \| head -1` | 5,904 ms | 731 ms | 730 ms | 724 ms | **730 ms** | **8.1×** |
| `/home/polymath/bin/nerdctl ps --format '{{.Names}}'` | 5,679 ms | 797 ms | 790 ms | 814 ms | **797 ms** | **7.1×** |
| `ls ~/polymath-runtime/apps/` | 5,721 ms | 747 ms | 727 ms | 727 ms | **727 ms** | **7.9×** |

**Totals: 12 direct calls, 0 failures, 0 timeouts. Range 721–814 ms
(whole run: ~9.3 s for all 12, vs ~69 s for the 12 MCP calls).**
Outputs verified real each time and identical to the baseline
(`hello`; server.mjs first line `// server.mjs — Polymath Runtime
dashboard (control plane).`; the same 6 running containers;
the same 10 apps).

## Verdict

The direct path is measurably and consistently faster — about **7–8×**
on every command, ~0.7–0.8 s per call instead of ~5.7–5.9 s. The gap is
the round-trip, not the workload: direct latency is nearly flat too
(echo 726 ms vs nerdctl ps 797 ms), but at a far lower floor, because
one plain HTTP POST replaces the MCP session handshake and connector
plumbing. The design doc's earlier 0.8 s `command`-job round trip
(2026-12-26 ~18:55) reproduces exactly here.

That said, speed is not the whole story. The MCP baseline was also
0/12 failures in this window, so this POC proves a latency win, not a
reliability win — the MCP flakiness in the failure history (Dec 19–26:
403s, "MCP request did not complete", WiFi drops) is a longer-timescale
problem this 2-minute test cannot settle. The direct path has its own
known weakness, carried over from the design doc: the mini server has
**no token** — auth is the tailnet source-IP allowlist only, so any
machine on Shuvo's tailnet can call `/job`. And the VM-side tunnel agent
is still down (`agent_connected: false`), so the phone `/hub/` and
`/pitch/` URLs still return 503 — that blocks the reverse-proxy half of
the mini server, not `/job`, and it did not block this POC at all.

## What needs Shuvo's approval before this becomes the default

1. **Make direct the default laptop path, keep MCP as fallback.**
   Nothing in this POC changes any default — `laptop.py` and every cron
   and sync still use MCP. Switching the default means the fallback rule
   (direct fails fast → MCP) has to be written into the caller, not just
   assumed.
2. **Optional hardening: add a bearer token to the mini server** like
   the MCP server's, so `/job` is not open to every tailnet machine.
   Not required for the POC, but it is the one security gap the design
   doc flags.
3. **The tunnel agent being down is separate work** — restarting it is
   not part of this POC and was not attempted.

## Flakiness / failures hit

None on the direct path in this run. `GET /health` answered in 1.3 s
wall-clock on the first try (curl startup included); all 12 `/job`
calls succeeded on the first attempt with no retries, no 503s, no
timeouts, no tunnel-approval prompts (the 100.89.172.2 address was
already approved from the design-doc probes).
