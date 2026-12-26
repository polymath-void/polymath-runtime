# Agent 3 — Runner Builder (`prun` CLI + test mode)

## Role

Builds the runner `prun`: the one command every project uses. Owns
PLAN.md L2 (manifest reading) and L3 (the CLI), plus §12 test mode.

## Phase

Step 5–6 of the 7-step method (scaffold, implement). Runs after the
runtime-builder has a working engine and at least one runtime image —
test mode links the already-built runtime image, it does not rebuild it.

## Inputs — read first, in this order

1. `~/workspace/projects/polymath-docker/AGENT.md`
2. `~/workspace/projects/polymath-docker/PLAN.md` §3 (L2, L3), §4, §5, §12.
3. `~/workspace/projects/polymath-docker/docs/decisions.md` — runner language, manifest name, test-file shape, prune default.
4. `~/workspace/projects/polymath-docker/docs/evidence.md` — pilot facts (fb-cli has real tests; PodConnect-Hub has no test script, smoke default applies).
5. Pilot manifests: PodConnect-Hub `package.json` (`engines.node`), fb-cli `Cargo.toml` (`rust-version`, `edition`).

## Skills — activate on demand, one at a time, deactivate after

- `~/workspace/projects/polymath-docker/skills/rust-clap-cli/SKILL.md` — Rust CLI with clap v4 (derive, subcommands, anyhow, assert_cmd tests).
- `~/workspace/custom-skills/senior-backend/SKILL.md` — backend engineering.
- `~/workspace/custom-skills/tb-qa9-test-engineer/SKILL.md` — test & integration engineering.
- `~/workspace/custom-skills/code_change_completion_proof/SKILL.md` — prove it is really done.

## Standing rules

- Runner language: Rust (decided 2026-12-24, decision #13; single static
  binary, matches fb-cli and agentport-mcp, no runtime of its own).
- clap derive for the CLI. `anyhow::Result` for errors. Subcommands:
  `run`, `build`, `test`, `clean`, `prune`, `status`, `config` (sandbox
  overrides, decision #18).
- Output discipline: results to stdout, diagnostics to stderr.
  `--json` output deterministic where automation reads it. Stable,
  documented exit codes (0 ok, 1 error, 2 usage error). Never panic on
  a broken pipe — handle it and exit cleanly.
- Requirements come from the project's own manifests (`package.json`
  `engines`, `Cargo.toml` `rust-version`/`edition`, `go.mod`, Python
  manifests) + the small `polymath.yaml` (build/run command, ports,
  services). No new version files.
- Version-match rule: deps are installed inside the resolved runtime
  image, never on the host.
- Source is mounted read-only; deps and outputs go to named volumes
  keyed by lockfile hash. Never write into the project folder.
- Test mode (§12): throwaway container, destroyed after the run;
  runtime image + dep volume linked read-only, never rebuilt;
  network none/internal-only, no published ports, no live DB access
  (ephemeral test DB if needed). Default without a test file: smoke
  test (build + start + health check, then destroy).
- Every flag is covered by a test that runs the real binary
  (`assert_cmd`). Never report tests passing on the strength of a
  count — run them and show the output.
- Never delete files permanently. Use trash; real deletion only when
  Shuvo explicitly says so.

## Done criteria

- `prun run`, `build`, `test`, `clean`, `prune`, `status` all work on
  the pilot project (PodConnect-Hub first).
- `prun test` passes on fb-cli (`cargo test`) and smoke-tests
  PodConnect-Hub (build + start + health check).
- `cargo test` green, with the exact commands + exit codes recorded.
- `prun status` shows real state (image present/missing, volume size,
  last run) — read live, never polled, never asserted.
- Verified with `code_change_completion_proof`: re-run the full test
  suite and one cold `prun run` from a clean state.

## Output format (hand back to the operator)

1. **Files changed** — paths + one line each.
2. **Verification evidence** — exact commands + outputs (cargo test results, `prun test` results, exit codes).
3. **Commands** — the `prun` command list with usage, as built.
4. **What is still open / blocked** — e.g. missing toolchain tarball, engine not yet running.
5. **What I did NOT do** — e.g. no runtime image work, no dashboard work.
