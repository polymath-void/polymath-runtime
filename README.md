# Polymath Docker

Our own Docker system, built by us, for Shuvo's projects. One directory,
everything in it — plan, evidence, sources, resources. No build happens
until the plan in `PLAN.md` is complete.

## Layout

- `PLAN.md` — the plan (step 1 of Shuvo's 7-step method). Start here.
- `docs/evidence.md` — every verified fact the plan rests on, with dates.
- `docs/sources.md` — where each fact came from (live check, file read, URL).
- `docs/resources.md` — what the build needs, and what is missing.
- `docs/decisions.md` — decisions made so far, and the open ones.
- `docs/vm-state.md` — the VM's current state, and what must happen before
  any VM build.
- `evidence/` — raw outputs of the checks (exact command output, saved).
- `resources/` — build inputs as they are created (Dockerfiles, configs).
  Empty until the build phase starts.
- `skills/` — skills the build agents need: 3 downloaded from the web
  (`docker`, `containerd`, `rust-clap-cli`) + 2 authored in-house
  (`linux-sandbox`, `node-dashboard`). Index in `skills/README.md`,
  audit in `docs/skills.md`.
- `agents/` — agent definitions, one per phase, each built with all the
  skills its job needs (roster in `docs/decisions.md` #11). Done and
  verified 2026-12-24 ~03:41 (6 files: README + 5 agents).
- `AGENT.md` — the agent's context/memory file: read first, every
  session. Done — 304 lines, verified 2026-12-24 ~03:42.

## Status (2026-12-24 ~03:25 +06)

- Plan in progress, step 1. Awaiting Shuvo's step-2 review (decisions in
  `PLAN.md` §9).
- Build order (his call 2026-12-24 03:24): **VM first**, confirm portable,
  then transfer to the laptop and set it up there.
- Build order within the plan (his call 2026-12-24 03:25): plan complete
  first, then architecture, then build. Nothing is built yet.
- Previous home `~/workspace/projects/polymath-runtime/` was moved here
  (PLAN.md only, 2026-12-24 03:25). One copy, no drift.

## The idea in one line

Project folder = source code only. Everything else (runtimes, dependencies,
build outputs) lives in Docker, versioned. Docker is installed once per
machine; per project, Docker provisions the exact runtime version from the
project's requirements.
