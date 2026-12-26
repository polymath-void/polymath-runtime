# Skills — Polymath Docker

Skills the build agents activate, on demand only (Shuvo's rule: find the
skill the task needs, activate it, use it, deactivate after — never keep
many active together). This directory holds only the skills that were
missing from the environment. Skills that already exist in
`~/workspace/custom-skills/` are listed below **by reference only** —
they are NOT copied here.

## Project skills (in this directory)

| Skill | Origin | What it is for | Activate when |
| --- | --- | --- | --- |
| `docker` | Downloaded — AtomicBot-ai/atomic-agent, `starter-skills/docker`, MIT | Container ops via the Docker CLI (run/build/stop/logs/inspect, Compose), reads-vs-writes discipline, bind-mount portability warning | Running, building or inspecting containers. **Note:** every `docker <cmd>` in this skill maps to `nerdctl <cmd>` in this project — our engine is containerd + nerdctl, not dockerd. The skill's "docker missing" playbook does not apply (our engine is bundled). |
| `containerd` | Downloaded — skillsdirectory.com, containerd skill by chrishuffman5 (Grade A), MIT | containerd engine: CRI, snapshotters, content store, namespaces, NRI, Sandbox API, Transfer Service, nerdctl CLI, 2.x breaking changes, pitfalls | Setting up or configuring the engine, choosing a snapshotter (native on the VM, overlayfs on the laptop), debugging runtime behaviour. The CRI/Kubernetes parts do not apply here — we run standalone, no K8s. |
| `rust-clap-cli` | Downloaded — Palingenos/skillshub, `skills/skillshub-team/gap-fillers/rust-clap-cli/SKILL.md`, license not declared in the source page | Building Rust CLIs with clap v4 derive (Parser/Subcommand/Args/ValueEnum), anyhow errors, assert_cmd tests, shell completions | Building `prun` (PLAN.md L3). |
| `linux-sandbox` | Authored in-house | cgroups v2, Linux namespaces, systemd units, network modes (host vs bridge), capabilities/seccomp, read-only rootfs — grounded in this project's verified facts (laptop: all cgroup controllers live; VM: zero controllers) | Defining or enforcing per-project sandbox limits and network policy (PLAN.md Sandbox). |
| `node-dashboard` | Authored in-house | Node.js stdlib HTTP server, server-sent events for live logs, static vanilla-JS frontend, tailnet-only binding, owner-only access | Building the Node.js control-plane dashboard (PLAN.md §11). |

File status at time of writing (2026-12-24 ~03:35): `docker/SKILL.md`,
`containerd/SKILL.md` and `rust-clap-cli/SKILL.md` are on disk (verified).
`linux-sandbox/` and `node-dashboard/` directories exist; their SKILL.md
files were being authored by a parallel agent — check the directory before
relying on them.

Update 2026-12-24 ~03:44 (master): both SKILL.md files are now on disk and verified — `linux-sandbox` 167 lines, `node-dashboard` 116 lines. The ~03:35 status above is history.

## Environment skills — by reference only (do NOT copy)

These already live in `~/workspace/custom-skills/` (VM: 96 dirs; laptop:
95 — same set except one dir; see `docs/skills.md`). Activate the one
the task needs, then deactivate it.

| Task | Skill |
| --- | --- |
| Architecture design, plan review | `senior-architect`, `spec-driven-workflow`, `interview`, `planner` |
| Implementation (general coding) | `senior-backend`, `karpathy-coder`, `zero-hallucination-coder`, `agy-hybrid-coder`, `code-reviewer` |
| Testing, QA, test mode | `tb-qa9-test-engineer`, `grade-iterate`, `focused-fix` |
| Security / sandbox review | `senior-security`, `tb-sec8-safety-engineer`, `security-guidance` |
| Proving something is really done | `code_change_completion_proof`, `adversarial-reviewer`, `pr-review-expert` |
| Storage, volumes | `tb-store6-storage-vault` |
| Git, branches, worktrees | `git-management-fleet`, `git-worktree-manager` |
| Laptop link, MCP, terminal | `agentport-mcp`, `mcp-server-builder`, `terminal-browser`, `vm-resources` |
| Agent context / memory | `agent-memory`, `handoff`, `session-handoff` |
| JS / Node work | `js-agent` |
| Rust work (existing) | `true-motion-rs` |
| Performance, dependencies, secrets | `performance-profiler`, `dependency-auditor`, `env-secrets-manager`, `env-sentinel` |
| Safe filesystem operations | `safe-filesystem` |
| Writing or fixing a skill | `write-a-skill`, `find-skills`, `skill-doctor` |
| Documents | `documents` (system skill) |

## How the agents use these

Each agent in `agents/` lists exactly the skills its job needs — one agent
per phase, built WITH all the skills for that phase (not one agent per
skill). See `AGENT.md` for the context/memory file and `agents/README.md`
for the operator setup.
