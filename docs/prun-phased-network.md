# prun phased network — install with network, run isolated (FUTURE)

Status: **DEFERRED** — plan saved 2026-12-25 on Shuvo's order ("trade off ta solve korar plan ta save koree rakh future implements er jonno"). **NOT to be implemented now.** The current fix is default-host (2026-12-25, Shuvo's choice).

## The trade-off it solves

- The laptop prun default is `--network host` (2026-12-25 fix). Reason: dependency installs (`npm ci`, `cargo fetch`) need network access; a default of `none` breaks them — Shuvo caught this ("prun a default none thakle to ci modules network access pabena").
- Cost: the running service is **NOT network-isolated by default** — its container has full host network access. This weakens decision #18's sandbox ("internal-only by default").
- The VM adapter already returns host for every fixture, so the VM has the same property. On the laptop the trade-off is now explicit.

## The future fix: split install and run into two phases

prun's `run` / `test` / `build` currently do install + run in **ONE** container, so one network mode covers both phases. Split them:

### Phase 1 — install (network: host)

- A short-lived container with `--network host` runs the dependency install (`npm ci`, `cargo fetch`, `pip install`, etc.) and populates the deps volume.
- It exits when the install succeeds. If the install fails, the run never starts (fail fast, clear error).
- The deps volume is the shared state between the phases (the same volume prun already mounts for deps).

### Phase 2 — run (network: the fixture's policy)

- A separate container mounts the same deps volume (already populated) and runs the service.
- Network mode follows the fixture:
  - `network: none` / `internal-only` → `--network none` (runtime isolation restored — the service cannot reach out or be reached, except via published ports if any).
  - `network: host` → `--network host` (for projects that publish ports or need runtime network).
- No `-p` port mapping with host networking (the port IS the host port).

### What changes in prun

- `run_argv` / `service_argv` / test + build paths: split the single-container chain into an install container + a run container, sharing the deps volume.
- The install phase runs before the run phase and gates it (install failure = no run).
- The run container must NOT re-run the install (deps are already in the volume).
- Tests: unit tests for the phase split (install gets host, run gets fixture policy; install failure blocks run; deps volume shared), plus an integration test that runs a real project (e.g. Hub) through the split and confirms :3000 works AND an internal-only project cannot reach the network at runtime.
- The manifest `network` field keeps its meaning (the **run** phase policy); the install phase always uses host.

## When to implement

- When runtime network isolation matters: running untrusted / third-party projects, or when Shuvo asks for it.
- Do NOT implement just for purity — default-host is the working fix now, and the VM already behaves this way.

## Related

- Decision #18 (sandbox internal-only by default) — the phased split restores its intent.
- The 2026-12-25 prun host-network fix (default host on the laptop, `network: none` opt-in) — the current working fix this plan builds on.
- Step-7 finding: `--network none` breaks `npm ci` (registry unreachable); `--network host` works; `--network bridge` does not exist on the laptop (needs rootlesskit + slirp4netns, not bundled).
