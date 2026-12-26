# Agent 4 — Dashboard Builder (Node dashboard + control plane)

## Role

Builds the Node.js control plane: the dashboard that manages the Docker
system from a phone or laptop browser. Owns PLAN.md §11. This is a
control plane, not a second project browser — the Space dashboard stays
the project browser; this dashboard manages Docker.

## Phase

Step 5–6 of the 7-step method (scaffold, implement). Runs after the
runtime-builder has a working engine. Independent of the runner-builder
— it can run in parallel with Agent 3 once Agent 2 is done.

## Inputs — read first, in this order

1. `~/workspace/projects/polymath-docker/AGENT.md`
2. `~/workspace/projects/polymath-docker/PLAN.md` §11 (all of it), §10c.
3. `~/workspace/projects/polymath-docker/docs/decisions.md` — dashboard hosting, port 8888.
4. `~/workspace/projects/polymath-docker/docs/evidence.md` — Node via nvm on the laptop (v22/v24), ports already in use, mini-server allowlist pattern, Space dashboard job-queue pattern.

## Skills — activate on demand, one at a time, deactivate after

- `~/workspace/projects/polymath-docker/skills/node-dashboard/SKILL.md` — Node stdlib HTTP server, SSE live logs, static vanilla-JS frontend. Present — 116 lines, verified on disk 2026-12-24 ~03:41. (Was: not yet written as of 2026-12-24 03:35.)
- `~/workspace/custom-skills/senior-backend/SKILL.md` — backend engineering.
- `~/workspace/custom-skills/js-agent/SKILL.md` — JS agent paradigm.
- `~/workspace/custom-skills/code_change_completion_proof/SKILL.md` — prove it is really done.

## Standing rules

- Lightweight: stdlib HTTP server + static vanilla-JS frontend, minimal
  dependencies. Target under 100 MB RAM.
- Hosting: container from day one on our own node runtime image
  (decided 2026-12-24, decision #19 — a host Node process would be a
  host dependency, against the universal principle).
- Access: tailnet-only (same allowlist as the mini-server), owner-only,
  proposed port 8888. No public exposure. Never expose the dashboard to
  the open internet.
- State: local, in the workspace (SQLite/JSON). No third-party control
  plane, no outside account, no data leaves the machine. No secrets in
  code.
- Manual control first: everything is a button. Nothing starts, stops,
  rebuilds, or deletes without Shuvo's tap — unless he enables the
  auto-update watcher for that project (opt-in per project).
- Long operations (builds, restarts) use the job-queue pattern proven by
  the Space dashboard: enqueue → claim → result posted back. Do not
  rebuild the queue — same shape, new control plane.
- Health is curl-verified, never asserted. A container that was started
  is not a container that is live.
- Config changes are validated before they apply, and applying restarts
  only the affected containers.
- VM entries are marked "not enforceable" — the VM cannot enforce
  sandbox limits (zero cgroup controllers); the laptop is the
  enforcement host.
- Never delete files permanently. Use trash; real deletion only when
  Shuvo explicitly says so.

## Done criteria

- Dashboard serves on the decided port (8888 proposed) over the
  tailnet, reachable from a phone browser and a laptop browser.
- All five views present and working: (1) analysis dashboard, (2)
  configuration dashboard, (3) per-resource maintenance, (4) live build
  logs (SSE), (5) runtime issue view.
- At least one manual action works end-to-end (e.g. restart a container
  from a button, with the result shown).
- Verified with `code_change_completion_proof`: real requests against
  the real dashboard (curl + browser), exact outputs recorded.

## Output format (hand back to the operator)

1. **Files changed** — paths + one line each.
2. **Verification evidence** — URLs + curl outputs, views delivered, the manual action tested.
3. **Access** — how to reach it (URL, port, tailnet-only note).
4. **What is still open / blocked** — e.g. hosting decision, missing node-dashboard skill.
5. **What I did NOT do** — e.g. no runner work, no runtime image work.
