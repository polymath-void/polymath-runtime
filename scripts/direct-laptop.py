#!/usr/bin/env python3
"""Direct-laptop POC client — VM -> laptop mini server over Tailscale.

POSTs a `command` job to http://100.89.172.2:8787/job through the
runtime Tailscale proxy (HTTPS_PROXY host, port 3130). Prints the job
result and the round-trip time in ms.

Usage: direct-laptop.py "<shell command>" [repeat]
No credentials, keys, or tokens anywhere in this script. Tailnet only.
Read-only by default — it only runs the command you pass it.
"""
import json
import os
import sys
import time
import urllib.request

LAPTOP = "http://100.89.172.2:8787"
JOB_URL = LAPTOP + "/job"
TIMEOUT = 45  # seconds; mini server caps a command job at 40 s


def proxy_opener() -> urllib.request.OpenerDirector:
    base = os.environ.get("HTTPS_PROXY", "")
    tunnel = base.rsplit(":", 1)[0] + ":3130" if base else ""
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": tunnel, "https": tunnel}))


def run_job(command: str) -> tuple[dict, float]:
    body = json.dumps({"kind": "command",
                       "payload": {"command": command}}).encode()
    req = urllib.request.Request(
        JOB_URL, data=body,
        headers={"Content-Type": "application/json"}, method="POST")
    t0 = time.monotonic()
    try:
        with proxy_opener().open(req, timeout=TIMEOUT) as resp:
            result = json.loads(resp.read())
    except Exception as e:  # noqa: BLE001 — report, don't crash silently
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}, \
            (time.monotonic() - t0) * 1000
    return result, (time.monotonic() - t0) * 1000


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__.strip().splitlines()[-1])
        return 2
    command = sys.argv[1]
    repeat = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    for i in range(repeat):
        result, ms = run_job(command)
        out = result.get("output") or result.get("result") or ""
        if isinstance(out, dict):
            out = json.dumps(out)
        print(f"--- run {i + 1}: {ms:.0f} ms ---")
        print(str(out).rstrip() or json.dumps(result))
        if not result.get("ok", True):
            print(f"!! job failed: {result.get('error')}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
