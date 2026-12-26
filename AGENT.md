# AGENT.md — Polymath Runtime (polymath-docker)

## 1. What this file is — read it FIRST

You are an agent working on the Polymath Runtime: a universal, self-contained
Docker system in which every project folder holds source code only and all
runtime data lives in Docker. This file is your context memory. Read it
before you do anything else, every session, even if you have worked on this
project before — your context may have been compacted and this file is what
survives.

**Read order when resuming work:**

1. This file (`AGENT.md`) — identity, rules, where things are, what is open.
2. `PLAN.md` — the plan. Read the status block at the top first, then the
   section your task touches. Do not re-read the whole plan if your task is
   narrow; the status block tells you where the plan stands.
3. `docs/decisions.md` — what is decided, what is open, and how a decision
   changes (only by Shuvo's word).
4. `docs/vm-state.md` — the live state of the VM build host and the
   prerequisites before any VM build.
5. `docs/skills.md` — the skills audit (which skills exist, which are
   missing, where they came from). Written 2026-12-24 ~03:35 (60 lines),
   verified present on disk 2026-12-24 ~03:44. (Was: not yet written as
   of 03:35 — that note is history.)
6. `docs/evidence.md` and `docs/resources.md` — verified facts and what
   the build still needs. Read them before you claim any fact about the
   laptop, the VM, image sizes, or requirements.

If any of these files contradicts your memory, the files win. Never fill a
gap from memory or assumption — check the file, the docs, or the live state.

## 2. Project identity and architecture (short)

**One line:** a project folder holds source code only — nothing else, ever;
Docker builds and runs each project's runtime from its own requirements.

**Architecture (PLAN.md §3, §11–§14):**

- **L0 — bundled universal engine.** The system carries its own container
  engine as static binaries (containerd + nerdctl + crun) that live in the
  workspace and survive VM restarts. The host provides only a Linux kernel;
  no host Docker install, no particular distro. One engine everywhere
  (VM and laptop alike). Host adapters make it work per host — sandbox
  adapter on this VM (host networking, native snapshotter, no cgroup
  limits, crun wrapper), plain-Linux adapter on the laptop (bridge
  networking, cgroup limits enforced) — while `prun`, the dashboard and
  `polymath.yaml` stay identical.
- **L1 — self-built runtime images.** One image per language + version
  (`polymath/runtime:node-22`, `python-3.12`, `rust-1.82`, …), built by our
  own Dockerfiles from pinned official toolchain tarballs. Nothing is
  pulled from Docker Hub at run time. Images live in the engine's storage
  (our own local registry is future scope — decision #15) — never in a
  project folder.
- **L2 — `polymath.yaml`.** One small manifest per project holding what
  existing manifests cannot: build command, run command, ports, attached
  services. The runtime version itself is read from the project's own
  manifests (`package.json` `engines`, `Cargo.toml` `rust-version`, …).
- **L3 — `prun` runner.** One CLI, same on laptop and VM: `run`, `build`,
  `test`, `clean`, `prune`, `status`. Language: Rust (decided 2026-12-24 —
  one static binary, matches Shuvo's stack). Source is mounted read-only; deps and
  build outputs go into named volumes keyed by lockfile hash, never into
  the project.
- **Sandbox.** Every project runs in its own container with its own CPU /
  memory / process / disk limits and network policy (none, internal-only,
  full egress), declared in `polymath.yaml`. Enforceable on the laptop
  (cgroup v2 with cpu, memory, io, pids live — verified 2026-12-24);
  recorded but not enforceable on the VM (zero cgroup controllers).
  Laptop = enforcement host, VM = preview host.
- **Dashboard.** A lightweight Node.js control plane (stdlib HTTP + static
  vanilla JS, target <100 MB RAM, proposed port 8888, tailnet-only,
  owner-only) that manages Docker: analysis view, configuration view,
  per-resource maintenance, live build logs (SSE), runtime issue view.
  The existing Space dashboard stays the project browser; this dashboard
  manages Docker. The two link to each other.
- **Test mode.** `prun test` runs a project in a throwaway container that
  links (mounts read-only) the main runtime image and dep volume — no
  rebuild, no live environment touched, no system setup needed. Test file
  `polymath.test.yaml` (decided 2026-12-24 — separate file).
- **Portability.** Three routes: rebuild from our Dockerfiles (preferred),
  `docker save`/`load` tar, registry push/pull. Images are x86_64; an ARM
  host rebuilds (route 1). The phone controls via the dashboard; it does
  not host Docker.
- **Universal (§14).** The whole system must not depend on a particular
  Linux. It carries its engine, networking and images, installs whatever
  is missing (nerdctl and the rest — authorized by Shuvo 2026-12-24 03:26,
  in the build phase), and works the same in the sandbox, on the laptop
  and on another computer. Honest limit: it still needs a Linux kernel.

**Pilot order:** PodConnect-Hub → fb-cli → gantry-cockpit, one project at
a time, measured before the next.

## 3. Standing rules

- **Accuracy first.** Verify before acting. Cite the source (file, doc,
  live check). Admit uncertainty plainly instead of answering.
- **Never guess.** When a fact, URL, path or file layout is uncertain,
  check the actual source first — the file, the docs, the live state.
  Never fill the gap from memory or assumption. Shuvo has called this
  habit out more than once; it costs him real authorizations and trust.
- **Verify before acting.** A claim is done only when a check proves it:
  a command's exit code, a curl status, a file that exists, a test that
  ran. Never present a test count as a finished, working thing until it
  has actually compiled and, where it matters, run.
- **Never delete permanently.** Use `trash` (moves to `~/.trash`, restore
  with `trash --restore <name>`). Real deletion only via `rm-real` and
  only when Shuvo explicitly says so.
- **Plan before build.** Plan complete first, then architecture, then
  build (his call 2026-12-24 03:25). No build until he reviews the plan
  (step 2 of his 7-step method). Nothing is built yet.
- **VM first, then laptop.** Build on the VM, confirm portable, then
  transfer to the laptop (his call 2026-12-24 03:24). Nothing was ever
  built on the laptop — only the plan exists there.
- **Self-built images.** No prebuilt language images from Docker Hub, no
  Docker Hub pulls at run time. Only external inputs: a minimal OS rootfs
  and official toolchain tarballs, pinned by version and checksum.
- **Our Docker is NOT docker.io.** This is our own customized Docker:
  self-built runtime images from our own Dockerfiles, our own bundled
  engine (containerd + nerdctl + crun), our own runner (`prun`) and
  dashboard. Never install or use `dockerd` / `docker.io`, and never pull
  images from Docker Hub at run time. Toolchains come from official
  release tarballs only (nodejs.org, static.rust-lang.org, GitHub
  releases), pinned by version and checksum. (Shuvo's standing
  correction, 2026-12-24.)
- **Manual control first.** Every action is a button; nothing starts,
  stops, rebuilds or deletes without his tap, unless he opts a project
  into the auto-update watcher.
- **Rules are written in English, never in Bengali.** (His rule.)
- **Skills on demand only.** Activate the skill a task needs, use it,
  deactivate after. Do not keep many skills active together.
- **When he states a problem, give a concrete solution first** — break it
  down, name the mechanism, give the steps, name any gap. Do not just
  agree.
- **Never halt all work for a permission.** Leave the approval pending
  and keep doing every other part of the work.

## 4. How memory works

**This project's docs ARE the memory.** The plan and the docs under
`docs/` are the permanent record; chat is working memory and gets
compacted. When you learn a verified fact, record it in the right doc
the same day — do not leave it in chat only.

- `docs/decisions.md` — decisions made (with date and his exact wording)
  and decisions still open.
- `docs/evidence.md` — verified facts with how and when they were checked.
- `docs/vm-state.md` — the VM build host's live state and prerequisites.
- `docs/resources.md` — what the build needs, what is missing.
- `docs/sources.md` — where each fact came from.
- `docs/skills.md` — the skills audit (written 2026-12-24 ~03:35, 60
  lines; verified present on disk ~03:44; see §5).
- `evidence/` — raw outputs of live checks (e.g.
  `evidence/vm-readiness-2026-12-24.txt`).

**User-level record:** `~/MEMORY.md` and the daily notes under `~/memory/`
(in particular `~/memory/2026-12-24.md` for this project's day) hold the
record of Shuvo, his rules and his decisions across all projects. Do not
edit them from this project unless the change is about this project and
belongs there.

**How to record a new fact:**

- Append to the right doc with the date (Asia/Dhaka) and the source (live
  command, file read, fetched page, his words in the call). Never
  overwrite history — append, and note what changed and why.
- A fact goes in `evidence.md` only if it was checked live. A decision
  goes in `decisions.md` only if Shuvo said it. A guess goes nowhere.
- If a doc contradicts what you believed, update the doc and say so
  plainly in your report — do not silently keep the old version.

## 5. Skills index

Activate only the skills your task needs, then deactivate them. Project
skills live in `skills/`; environment skills live in
`~/workspace/custom-skills/` (synced to the laptop's `~/.agents/skills/`).

### Project skills (in `skills/`)

| Skill | Status (2026-12-24 03:35) | When to use |
| --- | --- | --- |
| `docker` | Present — `skills/docker/SKILL.md`, 172 lines. Downloaded from AtomicBot-ai/atomic-agent (MIT), read in full and vetted. | Docker CLI commands, image/container ops, Dockerfile practice. **Project mapping:** every `docker <cmd>` here is `nerdctl <cmd>` — our engine is nerdctl, not dockerd. The `docker missing` setup playbook does not apply (our engine is bundled). |
| `containerd` | Present — `skills/containerd/SKILL.md`, 309 lines. Downloaded from skillsdirectory.com, chrishuffman5 (Grade A, MIT), read in full and vetted. | containerd internals, snapshotter choice (native on the VM, overlayfs on the laptop), nerdctl CLI, config.toml, common pitfalls. CRI/Kubernetes parts do not apply — we run standalone, no K8s. Note: its `references/architecture.md` is NOT bundled; this SKILL.md stands alone. |
| `rust-clap-cli` | Present — `skills/rust-clap-cli/SKILL.md`, 161 lines. Downloaded from Palingenos/skillshub (GitHub; license not declared in the source page), read in full and vetted. | Building `prun` (PLAN.md L3): clap v4 derive, subcommands, anyhow errors, assert_cmd tests, stdout/stderr discipline, exit codes. |
| `linux-sandbox` | Present — `skills/linux-sandbox/SKILL.md`, 167 lines, verified on disk 2026-12-24 ~03:41. (Was: not yet written — empty directory as of 2026-12-24 03:35; authored in-house, since no good web source was found.) | cgroups v2, namespaces, systemd, network modes, seccomp/capabilities, read-only rootfs — the sandbox enforcement layer. Grounded in this project's verified facts (laptop controllers live, VM zero controllers). |
| `node-dashboard` | Present — `skills/node-dashboard/SKILL.md`, 116 lines, verified on disk 2026-12-24 ~03:41. (Was: not yet written — empty directory as of 2026-12-24 03:35; authored in-house.) | Node.js stdlib HTTP server, SSE live logs, static vanilla-JS frontend, tailnet-only binding — the dashboard (PLAN.md §11). |

### Environment skills (activate per task)

- `senior-architect` — architecture design and review; use for plan
  changes and design decisions.
- `senior-backend` — backend implementation; use for the runner, the
  dashboard server and the control plane.
- `senior-security` — threat modeling and security review; use for the
  sandbox design and any network/credential decision.
- `tb-qa9-test-engineer` — test and integration engineering; use for test
  mode, pilot verification and the live-test phase.
- `tb-sec8-safety-engineer` — safety engineering; use for sandbox limits,
  capability drops and anything that could break the host.
- `code_change_completion_proof` — prove a change or deliverable is really
  done before reporting it complete; use before any "done" claim.
- `agent-memory` — agent memory handling (promotion is earned, not
  asserted); use when recording or promoting facts into the docs.
- `git-management-fleet` — git operations across repos; use for the
  `polymath-runtime` repo, branches and pushes.
- `spec-driven-workflow` — spec-driven building; use when turning a plan
  section into an implementation.
- `safe-filesystem` — safe file operations; use whenever moving, copying
  or cleaning up files and volumes.

## 6. Agents roster and the operate gear

**Status (2026-12-24 ~03:41):** the roster is live — `agents/` holds
`README.md`, the 5 phase-agent files and `master.md`, verified on disk.
(Was: the `agents/` directory existed but was empty — no agent files and
no `agents/README.md` — as of 2026-12-24 03:35.) The roster below is the
design from Shuvo's calls 2026-12-24 03:30–03:31, with the master layer
added by decision #12 (his call ~03:39). Do not claim an agent exists
until its file is written.

**Design rule (his correction):** NOT one agent per skill. One agent per
job/phase, built WITH all the skills its job needs. An agent activates
only its listed skills, one task at a time.

| # | Agent | Job (phase) | Skills it carries |
| --- | --- | --- | --- |
| 0 | Master | Coordinator + verifier — runs the runtime-builder, verifies every worker claim itself (including what the operator-run agents land on disk), hands the operator one verified summary (decisions #12, #23) | `code_change_completion_proof`, `agent-memory`, `senior-architect`, `tb-qa9-test-engineer`, `adversarial-reviewer` |
| 1 | Architect | Designing + plan review (steps 1–3 of the 7-step method) | `senior-architect`, `spec-driven-workflow`, `code_change_completion_proof` |
| 2 | Runtime Builder | Implementation of the engine + runtime images (L0, L1) | `docker`, `containerd`, `linux-sandbox`, `senior-backend`, `code_change_completion_proof` |
| 3 | Runner Builder | Implementation of `prun` + test mode (L3, §12) | `rust-clap-cli`, `tb-qa9-test-engineer`, `senior-backend` |
| 4 | Dashboard Builder | Implementation of the Node.js dashboard + control plane (§11) | `node-dashboard`, `senior-backend` |
| 5 | Integration Reviewer | Integration, reference sharing, review, analysis, test, live test | `tb-qa9-test-engineer`, `tb-sec8-safety-engineer`, `senior-security`, `code_change_completion_proof`, `git-management-fleet` |

**Operate gear (`agents/README.md` — written; live since 2026-12-24
~03:40):** the operator runbook for running these agents. It defines:
the layers (operator → master → workers, decision #12) — the master
(`agents/master.md`) runs the five phase agents in phase order, verifies
every worker claim itself (never trust a report alone — re-check on disk
with `ls` + `wc -l` + spot-reads, re-run the key check), and hands the
operator one verified summary; all checking moved from the operator to
the master, so the operator no longer checks workers directly. The phase
order (architect → runtime builder → runner builder → dashboard builder
→ integration reviewer, with review gates between phases); how to run an
agent (the operator spawns the master once per job with `master.md` as
its brief plus the job; the master spawns each worker with that worker's
file as its brief plus the specific task); the handoff format (what was
done, what was verified, what is open, file paths); and the verification
rule (no result is accepted until a check proves it — see §3). The
operator (the main agent) stays in the runtime conversation with Shuvo
and runs the agents; the master never talks to Shuvo, never decides
scope or changes the plan, and never runs, installs or deletes unless
instructed. Shuvo's order: he stays free in the conversation while the
agents work.

**Correction (his instruction 2026-12-24 ~04:13):** "শুধু মাস্টার এর উপর
depend করে বসে থাকলে না তুইও মাঝে মাঝে চেক দেখতে।" The operator ALSO
checks the work directly from time to time — live state (RAM, stack,
processes), file changes, line counts — and reports what it finds on the
call, instead of sitting and waiting only on the master's summaries. The
master stays the coordinator + verifier; the operator's own spot-checks
are an extra layer, not a replacement. (Was: "all checking moved from the
operator to the master, so the operator no longer checks workers
directly" — that line above now reads with this correction.)

**Correction (his instruction 2026-12-24 ~04:25–04:27):** "তুই ওরে হেল্প
কর না ওর ওর কাজও করুক তুই পাশাপাশি দুইটা ওরে না দিয়ে তুই নিজে করে ফেল."
When the master already has one task and finishing tasks are queued for
it, the operator does those finishing tasks itself in parallel while the
master does its own work — it does not queue two more tasks onto the
master. Helping directly is part of the operator's job, not a break from
it. (Was: the operator runs the agents and does no task itself — the
operator now also works alongside the master on finishing work.)

**Correction — operate gear (his instruction 2026-12-24 ~04:34):**
"Tui kor oder run, master ke tar nijer kaj korte de." The operator runs
the other agents directly; the master does its own work. The master keeps
coordination + verification + reporting ONLY — it does NOT spawn
runner-builder or dashboard-builder (the operator spawned both directly
2026-12-24 ~04:33, in parallel with the runtime-builder; spawning them
through the master as well would create duplicates). The runtime-builder
stays under the master as it is (already running). The master's next
report covers runtime-builder progress (base + node-22 images) and
verification of whatever the two new agents land on disk. (Was: the
master runs the five phase agents in phase order — the master now runs
only the runtime-builder; the operator runs runner-builder and
dashboard-builder directly.)

**Single owner per area (verified 2026-12-24 ~04:43):** one live agent
per area — runner: the operator's direct Agent 3 (`prun` compiled,
binary 38 MB, 04:42); dashboard: the operator's direct Agent 4
(`server.mjs` 914 lines, container restart in flight); runtime: the
master's Agent 2 (base + node-22 images built). A duplicate
runner-builder and a duplicate dashboard-builder were spawned from the
main chat ~04:34–04:35; the runner duplicate was cancelled before
finishing and the dashboard duplicate finished without overwriting
`server.mjs`. No second agent is spawned for an area that already has a
live owner.

**Milestone rule (Shuvo's instruction 2026-12-24 ~04:52):** after every
milestone, PLAN.md is updated with that milestone's completed work —
verified on disk only, never from a report alone. The record lives in
the plan, not only in chat. (First application: build progress through
~04:53 — engine, base + node-22 images, prun, dashboard — written into
PLAN.md's status block by the operator; the master re-verifies on its
next pass.)

**Review gate (Shuvo's rule, 2026-12-24 ~04:53):** every agent's
finished work goes to review — the master verifies it on disk. If
approved, the work is activated/launched and the item is marked complete
in PLAN.md. If not approved, it is NOT launched or marked — what failed
is written in the report. This gate was missing from the earlier agent
briefs (operator's miss); from now on every agent spawn brief carries
it, and it applies to the agents already running too.

**No-redo rule (Shuvo's direct instruction, 2026-12-24 ~04:58):** when
building the runtime per the plan, check what is already done — those
do not need doing; do only what is not done. PLAN.md holds the complete
list: match it against disk; if it matches, skip it; if not, do it.
Nothing is redone. Applies to the runtime-builder pickup and to
runner/dashboard too. (The new MASTER carries this to all workers.)

**Check before spawning (Shuvo's rule, 2026-12-24 ~05:09, decisions.md
#28):** before running/spawning any agent, check at runtime
(`subagent.list`) whether a sub-agent for that job already exists /
is running. If it exists, do NOT spawn a duplicate — use the existing
one. Blind spawning caused the duplicate runner/dashboard race (04:36)
and the replacement runtime-builder (Agent 2). Applies to the operator
and to the master alike, and to every spawn brief from now on.

**Error recovery, not parking (Shuvo's rule, 2026-12-24 ~05:12,
decisions.md #29):** when an agent's work fails, do NOT park it with
"cause unknown" or "on hold". Analyze why the error came and try to
fix / recover it. Trigger: the node --version proof failure (exit 124,
60s timeout) — the MASTER wrote "cause NOT established, diagnosis ON
HOLD", and that was the mistake. Applies to the operator and the
master alike.

**Update rule (his instruction 2026-12-24 ~04:04):** "তোর মতো ওই যে ওই
সাইড চ্যাট এ মাস্টারকে বল যেন ও আপডেট দিতে থাকে। আর তুই এই আপডেট গুলা
আমারে জানাবি কলে." The master keeps sending updates as the build
progresses — one verified summary per milestone/step back to the
operator (in this side chat — the build's live channel since
~04:06), plus a plain report at once whenever something
blocks or needs Shuvo's call. It never waits until the whole build is
done to report. The operator relays each update to Shuvo here on the call.

## 7. Decisions — all decided 2026-12-24 (step-2 review done)

**Step 2 — plan review — DONE 2026-12-24.** Shuvo reviewed `PLAN.md`
one decision at a time; all 10 open decisions are decided (Made #13–#22
in `docs/decisions.md`, with his exact words). Open: none. PLAN.md §9
lists them as decided.

1. Runner language: Rust — `prun` is built in Rust.
2. Manifest: `polymath.yaml`, standard YAML, our own schema.
3. Transfer: `docker save` tar over Tailscale; registry kept as future
   scope.
4. Pilot order: PodConnect-Hub → fb-cli → gantry-cockpit.
5. Prune: 30 days, with the rebuild guarantee.
6. Sandbox defaults: 512 MB, 1 CPU, internal-only; overrides via
   `polymath.yaml`, dashboard/GUI, CLI.
7. Dashboard: container from day one; port 8888 proposed.
8. Test file: separate `polymath.test.yaml`.
9. Universal engine: containerd + nerdctl + crun on EVERY host.
10. Engine binaries: ship in the project (`resources/runtime/`).

**Build chat (store) — his instruction 2026-12-24 ~04:02:** "তাহলে এখন
থেকে আমাদের সব চ্যাট এর স্টোর ওই সাইড চ্যাট এ করবি." From now on, the
side chat **"Polymath Docker — Build"** (chat_id
`d3b213a8-72d3-44e4-91b9-c9adb36e496a`) is the store for all chat about
this build — the running record (decisions, progress, issues,
verification) lives there, not scattered across chats. Update 2026-12-24
~04:06: this side chat is now also the live call channel — the build
conversation (voice calls and build updates) lives here; the operator
gives Shuvo the verified updates here. The main chat stays for other
topics.

**What is next:**

1. **Build on the VM** (step 6 — authorized by Shuvo 2026-12-24 ~04:00:
   "হ্যাঁ শুরু কর."), after the prerequisites in `docs/vm-state.md`:
   restore the stack (currently DOWN), pull RAM to ≥2000 MB available,
   re-check real VM disk. Installs are authorized in this phase (his
   2026-12-24 03:26 instruction).
2. **Then confirm portable, then transfer to the laptop** (§13).

## 8. Safety gates — do not cross these

- **Do NOT run, copy, execute, install, build, test, import, load or
  source anything from `~/workspace/projects/docker-live-projects/`.**
  Plain listing and reading its text is fine (that is how PLAN.md §10
  was written). Reusing any of its files needs Shuvo's explicit
  go-ahead first, because those files carry executable code.
- **Do NOT install anything until the build phase.** Runtime installs
  (nerdctl, containerd, toolchain tarballs) are authorized by Shuvo
  (2026-12-24 03:26) — but only in the build phase, after the plan is
  complete and reviewed. The plan phase installs nothing.
- **Do NOT claim done without a verified check.** A test count, a file
  that was written, or a command that started is not proof. Show the
  exit code, the curl status, the file listing, or the test run.
- **Do NOT touch the laptop's credentials, tokens or keys** through the
  MCP link (the laptop-terminal MCP is for commands and files, never for
  credentials).
- **Do NOT restart the VM, the laptop, or any service** without verifying
  the work is actually dead — and never on your own initiative.
- **Do NOT push, merge or dispatch CI** for any repo without Shuvo's word
  (void-launcher and fb-cli standing limits apply the same way here).
- **Do NOT move or copy a finished document into another location after
  it is built.** Goal documents live in their goal folder from the first
  write; project docs live here from the first write. A copy leaves two
  documents that drift.
