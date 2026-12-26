# Agents — operator gear (README)

The roster for the Polymath Runtime build. One agent = one phase/job,
equipped with ALL the skills its job needs — NOT one agent per skill.

**The layers are: operator → master → workers.** The operator (the main
agent) talks to Shuvo and to the master, and stays free in runtime with
Shuvo. The master (`master.md`) runs the five workers, checks their
work, and hands the operator one verified summary. The operator no
longer checks workers directly — all checking moved to the master
(decision #12, 2026-12-24). Workers never talk to the operator or to
Shuvo; they hand back to the master only.

## Roster

| # | Agent | Phase / job | Skills (paths in the agent file) |
|---|-------|-------------|----------------------------------|
| 0 | [master.md](master.md) | Coordinator + verifier — runs the workers, verifies every claim, hands the operator one verified summary | code_change_completion_proof, agent-memory, senior-architect, tb-qa9-test-engineer, adversarial-reviewer |
| 1 | [architect.md](architect.md) | Design + plan review (7-step steps 1–3) | senior-architect, spec-driven-workflow, interview, planner, code_change_completion_proof |
| 2 | [runtime-builder.md](runtime-builder.md) | Engine + runtime images (L0/L1) | skills/docker, skills/containerd, skills/linux-sandbox, senior-backend, code_change_completion_proof |
| 3 | [runner-builder.md](runner-builder.md) | `prun` CLI + test mode (L2/L3, §12) | skills/rust-clap-cli, senior-backend, tb-qa9-test-engineer, code_change_completion_proof |
| 4 | [dashboard-builder.md](dashboard-builder.md) | Node dashboard + control plane (§11) | skills/node-dashboard, senior-backend, js-agent, code_change_completion_proof |
| 5 | [integration-reviewer.md](integration-reviewer.md) | Integration, review, analysis, test, live test | tb-qa9-test-engineer, tb-sec8-safety-engineer, senior-security, adversarial-reviewer, code_change_completion_proof, git-management-fleet |

## Phase order (run by the master)

1. **Architect** — design + plan review. Runs first, and re-runs on any
   plan correction. No build happens before the plan is reviewed.
2. **Runtime-builder** — engine + runtime images. Needs the VM stack
   restored first (`docs/vm-state.md`). Build host: VM first.
3. **Runner-builder** — `prun` + test mode. Needs Agent 2 done (test
   mode links the already-built runtime image).
4. **Dashboard-builder** — Node dashboard. Needs Agent 2 done. Does not
   depend on Agent 3 — **Agents 3 and 4 may run in parallel** once
   Agent 2 is done.
5. **Integration-reviewer** — runs **after each build step** (after 2,
   after 3, after 4), and once more as a final full pass (real-life
   test, §8 step 7). It is the last gate before anything is called done.

Never run two agents on the same files at the same time. Agents 3 and 4
touch different files, which is why they may overlap.

## How the operator runs the master

The operator spawns the master once per job with `subagent.spawn`. The
brief is `agents/master.md` plus the job: the exact goal, the phase(s)
in scope, the files in scope, the limits (e.g. "pilot project only",
"VM only", "no merges"). The master reads `AGENT.md` + `PLAN.md` +
`docs/` + `skills/README.md` + this file first, then runs the workers
itself. The operator does not spawn workers directly any more — that is
the master's job.

## How the master spawns the workers

The master spawns each worker with `subagent.spawn`. The brief is the
worker file plus the specific task:

1. Read the worker file (`agents/<name>.md`) — it is the brief.
2. Add the task: the exact job, the files in scope, the limits
   (e.g. "pilot project only", "VM only", "no merges").
3. The worker reads `AGENT.md` + `PLAN.md` + its inputs first, activates
   only its listed skills (one at a time, deactivated after), does the
   work, and hands back its report **to the master**.
4. The master verifies the evidence before anything reaches the
   operator. A spawned worker's word is not proof — its evidence is,
   and only after the master re-checks it on disk.

Workers are definitions, not running processes. They exist only while
spawned; when the work is done they hand back and stop.

## Handoff protocol

Every worker hands back to the master, in its final message:

1. **Files changed** — paths + one line each.
2. **Verification evidence** — exact commands run + outputs.
3. **What is still open / blocked** — with the reason.
4. **What I did NOT do** — scope it stayed out of.

The master then: re-checks the evidence on disk (`ls` + `wc -l` +
spot-reads, and re-runs the key check where it matters), records the
verified outcome in `docs/evidence.md` if the worker did not, and
passes the next phase's worker its predecessor's verified handoff.

The master hands the operator **one verified summary** per job (see
`master.md` for the format): what was verified (with evidence), what was
taken from worker evidence without a re-run, what is still open or
blocked, what was not done, and any gaps where a worker's claim did not
match the disk.

## Rules for all agents

- Only the operator talks to Shuvo. The master and the workers never
  message him, never ask him questions, never send him anything.
- Only the operator talks to the master. Workers hand back to the master
  only — they never report to the operator directly.
- Agents activate only their listed skills, one at a time. No skill
  stays active after the work that needed it.
- Agents never delete files permanently (trash only; real deletion only
  when Shuvo explicitly says so).
- Agents never merge to main, force-push, or dispatch CI without Shuvo's
  word.
- Agents read `AGENT.md` first, every time — it is the context memory.
- If an agent's inputs are missing or a skill file is absent, it stops
  and reports the gap instead of guessing.
- The master never decides scope or changes the plan, and never moves a
  decision in `docs/decisions.md` — only Shuvo's word does that.

## Gaps (2026-12-24)

- ~~`skills/linux-sandbox/SKILL.md` does not exist yet~~ — **closed
  2026-12-24 ~03:37**: written, 167 lines, verified on disk. The
  runtime-builder may be spawned.
- ~~`skills/node-dashboard/SKILL.md` does not exist yet~~ — **closed
  2026-12-24 ~03:37**: written, 116 lines, verified on disk. The
  dashboard-builder may be spawned.
- No gaps open at 2026-12-24 ~03:40: all 5 project skills, AGENT.md,
  the 5 worker files, the master file and this gear file are written.
  Update 2026-12-24 ~04:03 (master): step-2 plan review is DONE (all 10
  decisions decided, Made #13–#22); build authorized ~04:00 ("হ্যাঁ শুরু
  কর") and in progress. The next gate is the VM stack restore (phase 1),
  then the architect's scaffold design.
