# MCP Baseline — laptop-terminal MCP, live measurement

**Measured:** 2026-12-26 ~18:56–18:57 +06 (12:56–12:57 UTC), from the VM via
`python3 ~/workspace/scripts/laptop.py run '<command>'`.
Each call timed with `date +%s%N` around the call; per-call cap 150 s
(laptop.py itself caps at 120 s). Read-only; nothing changed on the laptop.
Laptop: HP Pavilion g6, `polymath`, 100.89.172.2. No retries were needed.

## Results

| Command | Run 1 | Run 2 | Run 3 | Median | Failures |
|---|---|---|---|---|---|
| `echo hello` | 9,330 ms | 5,015 ms | 5,766 ms | **5,766 ms** | 0/3 |
| `cat ~/polymath-runtime/dashboard/server.mjs \| head -1` | 5,383 ms | 6,293 ms | 5,904 ms | **5,904 ms** | 0/3 |
| `/home/polymath/bin/nerdctl ps --format '{{.Names}}'` | 5,018 ms | 5,679 ms | 6,029 ms | **5,679 ms** | 0/3 |
| `ls ~/polymath-runtime/apps/` | 5,800 ms | 5,721 ms | 4,664 ms | **5,721 ms** | 0/3 |

**Totals: 12 calls, 0 failures, 0 timeouts, 0 "MCP request did not complete".**
Range across all runs: 4,664–9,330 ms. Outputs verified real each time
(`hello`; server.mjs first line; 6 running containers:
polymath-terminal, polymath-dashboard, polymath-firefox, polymath-xpra,
nginx-demo, podconnect-hub-run; 10 apps listed).

## Reading

Latency is flat (~5–6 s) regardless of the command — a trivial `echo`
costs the same as `nerdctl ps`. The cost is the MCP round-trip itself
(relayed Tailscale + MCP handshake), not the workload. For comparison,
the Dec 23 WiFi fix brought MCP `/health` from 2.75 s to 1.97 s, and
the laptop-side gateway ping from 170–754 ms / 25% loss to 3.95 ms / 0% loss —
yet a full `run_command` round-trip still takes ~5–6 s. A direct channel
would need to beat ~5.7 s median per call to be worth it on latency alone;
the bigger win is reliability (see history).

## Failure history (from `~/memory/topics/vm-laptop.md`, not re-measured)

- **Dec 19:** MCP 403 on every operation while health stayed 200 (auth-layer
  fault, separate from network drops); cleared Dec 20 evening by service restart.
- **Dec 20 17:16:** auto-sync failed, laptop manifest "MCP request did not
  complete"; manual sync 20:18–20:21 clean after the evening recovery.
- **Dec 22 17:16:** auto-sync failed (laptop unreachable); manual sync that
  evening succeeded (16 files, 0 conflicts).
- **Dec 23 ~15:33:** root cause diagnosed — laptop WiFi (USB dongle,
  TP-Link "Bombing Zone", TKIP cipher) dropped; laptop off 15:39–16:15.
  Fix applied ~16:45 (WiFi power save off, BSSID locked). 17:16 auto-sync clean.
- **Dec 24 17:16:** auto-sync failed, laptop manifest "MCP request did not
  complete" (exit 1); same failure hit the 18:30 Thought Station sync.
  Link back ~20:19, dropped again 21:38–21:40 during the PC build,
  back by 00:47 Dec 25.
- **Dec 25:** link stayed up all day; 17:16 sync clean (18 pushed, 1 pulled).
- **Dec 26 morning:** 403 twice; 10:30 Thought Station sync failed
  ("MCP request did not complete"); link usable again by ~12:15.

Pattern: the MCP itself recovers on boot; the drops are the laptop's
WiFi / the machine going away, not the MCP server. `laptop.py` keeps no
log file of its own — history above comes from the memory topic file.
