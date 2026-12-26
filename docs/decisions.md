# Decisions — made, and open

## Made (2026-12-24, voice call with Shuvo)

1. **Source-only project folders.** A project folder holds source code
   only. Runtimes, dependencies and build outputs live in Docker,
   versioned.
2. **Self-built images.** Our runtime images are built by our Dockerfiles
   from official toolchain tarballs (pinned version + checksum). No
   prebuilt language images from Docker Hub. The whole architecture stays
   under our control.
3. **Per-project sandbox.** Each project gets its own runtime, CPU/RAM/
   disk limits and network policy (none / internal-only / full egress),
   declared in `polymath.yaml`. Enforceable on the laptop (cgroup v2
   verified); recorded but not enforceable on the VM.
4. **Node.js lightweight dashboard.** Stdlib HTTP + static vanilla JS,
   target <100 MB RAM, web server on the laptop (proposed port 8888),
   tailnet-only, phone + laptop browsers. The Space dashboard stays the
   project browser; the new dashboard manages Docker.
5. **Manual control first.** Every action is a button; nothing runs
   without his tap unless the per-project watcher is opted in.
6. **Test mode.** `prun test <project>` + test file; links the main
   Docker's built runtime (read-only), throwaway container, live
   environment untouched, no system setup needed.
7. **VM-first build order (his call 03:24).** Build on the VM, confirm
   portable, then transfer to the laptop and set it up there.
8. **Plan before build (his call 03:25).** Plan complete first, then
   architecture, then build. This directory is the plan home.
9. **Take from the Space Docker:** pinned images, version-match rule,
   front-door proxy, named volumes, curl-verified live status, watcher
   design, self-healing restore, dashboard reuse. **Leave:** the VM
   sandbox workarounds (containerd/nerdctl/crun stack, host networking,
   bind-mounted build dirs, proxy-token imports).
10. **Universal / Unified (his call 03:26).** The Docker must not depend
    on a particular Linux. It carries its own runtime engine, networking
    and images, installs whatever is missing (nerdctl and the rest), and
    works the same in the sandbox, on the laptop, and on another
    computer. Installs authorized — they happen in the build phase, after
    the plan is complete ("think করে plan কর", 03:26).
11. **Agent roster + operator rule (his call 2026-12-24 ~03:30–03:33).**
    Five agents, one per phase, each built WITH all the skills its job
    needs — NOT one agent per skill. Roster: (1) Architect — designing
    + plan review; (2) Runtime builder — engine + images implementation;
    (3) Runner builder — `prun` CLI + test mode; (4) Dashboard builder
    — Node.js control plane; (5) Integration reviewer — integration,
    reference sharing, review, analysis, test, live test. Agent
    definitions live in `agents/`; the context/memory file is `AGENT.md`.
    **Operator rule:** the main agent stays free in runtime with Shuvo —
    he talks to the main agent, the main agent gives the agents their
    tasks and the agents do the work. One task per agent at a time;
    results are verified before anything is reported done.
12. **Master agent — coordinator + verifier (his call 2026-12-24
    ~03:39).** A master agent sits between the operator and the five
    phase agents, carrying the operator's full memory (user record in
    `~/MEMORY.md` + `~/memory/2026-12-24.md`, then `AGENT.md`, `PLAN.md`,
    `docs/*`, `skills/README.md`, `agents/README.md` — files win over
    any summary). The master runs the workers in phase order, verifies
    every worker claim itself (never trust a report alone — re-check on
    disk with `ls` + `wc -l` + spot-reads, re-run the key check), and
    hands the operator one verified summary. **All checking moves from
    the operator to the master** — the operator no longer checks workers
    directly, so the operator stays free in runtime with Shuvo. The
    master never talks to Shuvo (only the operator does), never decides
    scope or changes the plan, and never runs, installs or deletes
    unless instructed. Definition: `agents/master.md`; operate gear
    updated in `agents/README.md` (operator → master → workers).
13. **Runner language — Rust (decided 2026-12-24, step-2 review).**
    Shuvo confirmed the proposal — his word: "Conform". `prun` is built
    in Rust (static binary, clap CLI; matches his Rust stack). Moved
    from Open #1.
14. **Manifest file `polymath.yaml` — standard YAML, our own schema
    (decided 2026-12-24, step-2 review).** Shuvo confirmed — his words:
    "ঠিক আছে YAML confirm কর" (after asking whether the format would be
    standard YAML or our own extension format). Format is standard YAML;
    the schema (build, run, ports, services, sandbox limits) is our own
    design. No custom extension format — it would need our own parser
    and validator and would break portability. Moved from Open #1.
15. **Transfer via `docker save` tar over Tailscale (decided 2026-12-24,
    step-2 review).** Shuvo's words: "ঠিক আছে তাহলে তার তার দিয়ে কর
    আর রেজিস্ট্রিটা আপাতত স্কোপ হিসেবে রাখি রেখে দে." Built images move
    as tar files over the tailnet (`docker save` → copy → `docker load`).
    **Registry stays in scope for later** — kept as a future step, not
    built now. Moved from Open #1.
16. **Pilot order: PodConnect-Hub → fb-cli → gantry-cockpit (decided
    2026-12-24, step-2 review).** Shuvo confirmed — his words: "যদি ওকে
    ওকে." Hub first (already proven running on the old stack), then
    fb-cli, then gantry-cockpit. Moved from Open #1.
17. **Prune default 30 days — with the rebuild guarantee (decided
    2026-12-24, step-2 review).** Shuvo confirmed 30 days, with the
    condition — his words: "বিল্ড ফাইলগুলা যে ডিটেইলসটা আবার যেন
    আমাদের সিস্টেম এ থেকে যায় যাতে মানে ধর ত্রিশ দিন পরে এটা ডিলিট
    হয়ে যাওয়ার পরে আবার যদি কখনো রান হয় যেন সাথে সাথে ও এটারে
    অ্যাডাপ্ট করতে পারে বা ডাউনলোড করে ফাইলগুলা সেটিংটা করে দিতে পারে."
    Prune drops only VOLUMES unused 30 days (deps + outputs); source,
    manifests, lockfiles, `polymath.yaml` and Dockerfiles are never
    pruned. On the next run a cold project rebuilds on demand — deps
    reinstalled from the lockfile into a fresh volume, image pulled or
    rebuilt if missing. This matches PLAN.md L3 (`prun prune`, `prun
    clean`) and §5 ("cold projects rebuild on demand"); the decision
    makes the guarantee explicit. Moved from Open #1.
18. **Sandbox defaults 512 MB / 1 CPU / internal-only — with three
    override paths (decided 2026-12-24, step-2 review).** Shuvo
    confirmed — his words: "হ্যাঁ ওকে polymath YML এ আলাদা করে লেখার
    লিখলে লেখাও যাবে আবার আমাদের এই dashboard থেকে বা CLI থেকে বা এই
    যে GUI থেকে ও এটা configure করা যাবে manually." Defaults apply
    unless overridden. Overrides work three ways: (1) written in the
    project's `polymath.yaml`; (2) manually from the dashboard/GUI;
    (3) manually from the CLI (`prun`). All three write the same
    `polymath.yaml`, so there is one source of truth — the dashboard
    edit path is already in PLAN.md §11; the CLI config command is a
    small addition to the L3 command list. Moved from Open #1.
19. **Dashboard runs in a container from day one (decided 2026-12-24,
    step-2 review).** Shuvo's reasoning — his words: "Node.js হলে Node
    হইলে সহজ হইলেও এটা তো খুব একটা portable না এটা তো মানে একটু
    আমাদের dependency টা একটু কোন কিছু প্রতি ঝুঁকে গেল। Container টা
    এরকম." A host Node process depends on the host's nvm Node install
    — a host dependency, against the universal principle (Made #10).
    The dashboard runs on our own self-built node runtime image, so it
    carries its own runtime and runs the same everywhere. The engine
    starts first and launches the dashboard container; `prun` (static
    Rust binary, no runtime of its own) stays the host-side fallback
    when the engine is down. Port 8888 proposed (verified free); not
    separately confirmed — stands unless changed. Moved from Open #1.
20. **Test file: separate `polymath.test.yaml` (decided 2026-12-24,
    step-2 review).** Shuvo's words: "আলাদা আলাদা." The test file stays
    a separate file next to `polymath.yaml` — test config is a separate
    concern, and a project without tests has no test file. Moved from
    Open #1.
21. **Universal engine: containerd + nerdctl + crun on EVERY host
    (decided 2026-12-24, step-2 review).** Shuvo's words: "হুম সব
    জায়গায় একই." One engine everywhere — laptop included, no `apt
    install docker.io`. One system to maintain, same `prun`/dashboard/
    yaml on every host; only the host adapter underneath differs.
    Moved from Open #1.
22. **Engine binaries ship in the project (decided 2026-12-24,
    step-2 review).** Shuvo's words: "ঠিক আছে." nerdctl, crun and
    containerd ship under this project (e.g. `resources/runtime/`)
    and are versioned with the system — so a VM restart can never
    wipe the stack again (the 2026-12-24 03:24 check found the stack
    DOWN because containerd was system-installed and wiped). Moved
    from Open #1.
23. **Operate gear: operator runs runner + dashboard directly; master
    coordinates, verifies and reports only (decided 2026-12-24).**
    Shuvo's words: "Tui kor oder run, master ke tar nijer kaj korte
    de." The operator spawns and runs runner-builder and
    dashboard-builder directly; the master does NOT spawn them
    (duplicates otherwise). Runtime-builder stays under the master.
    Master keeps coordination + verification + reporting only; its
    next report covers runtime-builder progress (base + node-22
    images) and verification of whatever the two new agents land
    on disk.
24. **Single owner per area (decided 2026-12-24).** One live agent
    per area: runner = operator's direct Agent 3, dashboard =
    operator's direct Agent 4, runtime = master's Agent 2. A
    duplicate spawned for an area that already has a live owner is
    stopped, not run alongside.
25. **Review gate for all agents (decided 2026-12-24).** When an
    agent's work is done it goes to review — MASTER verifies on
    disk. If approved, the work is activated/launched and marked
    complete in PLAN.md. If not approved, it is NOT launched or
    marked — what failed is reported. Applies to running agents
    too; every spawn brief carries this gate from now on. (The gate
    was missing from the earlier briefs — operator's miss,
    corrected here.)
26. **No-redo rule (decided 2026-12-24).** When building the
    runtime per the plan, check what is already done — those do
    not need doing; do only what is not done. PLAN.md holds the
    complete list: match it against disk; if it matches, skip it;
    if not, do it. Nothing is redone. Applies to the
    runtime-builder pickup and to runner/dashboard.
27. **Runtime lane ON HOLD — runtime-builder closed, no replacement
    (decided 2026-12-24).** Shuvo's order ~05:06: the fresh
    runtime-builder (spawned by MASTER ~05:01 to diagnose the hung
    `nerdctl run` path) is CLOSED. Do NOT spawn a replacement, and
    do NOT spawn any new agent at all. The verified work stays on
    disk and is what gets used (base-bookworm + node-22 images,
    dashboard image, prun). The runtime lane's remaining work
    (rust-1.82.0 image) is ON HOLD until Shuvo's next instruction.
    **Lifted 2026-12-24 ~06:07** — Shuvo's words: "সব complete করে
    ফেল" / "না সব সব" / "ঠিক আছে করা" — complete everything,
    including the rust-1.82.0 image build (started by the operator
    directly, no new agent). The no-new-agent part of this decision
    still stands.
28. **Runtime check before running any agent (decided 2026-12-24).**
    Before running/spawning any agent, check at runtime
    (`subagent.list`) whether a sub-agent for that job already
    exists / is running. If it exists, do NOT spawn a duplicate —
    use the existing one. Blind spawning caused the duplicate
    runner/dashboard race (04:36) and the replacement
    runtime-builder (Agent 2). Shuvo's words: "run করার সময় ওইটা
    run time এ sub agent আছে কিনা ওইটা check করবা."
29. **Error recovery, not parking (decided 2026-12-24).** When an
    agent's work fails, do NOT park it as "cause unknown / on
    hold". Analyze why the error came and attempt to fix /
    recover it — problems are expected while building. Trigger:
    the node `--version` proof failed (exit 124, 60 s timeout,
    run/create path hangs) and MASTER reported "cause NOT
    established, diagnosis ON HOLD". Shuvo's words: "এরকম এরর
    আসলে বলবা যে যেন এরর রিকভারি."
30. **AGENT.md holds standing rules only — one-off instructions stay
    task-scoped (decided 2026-12-24).** Shuvo pushed back on writing
    the no-redo rule into AGENT.md as a general rule for all agents:
    AGENT.md is bloating with rules (394 lines, §6 alone 121) and if
    every agent writes rules there another agent would be needed to
    manage it. One-off / incident instructions (like the no-redo rule
    for this runtime-build pickup) stay scoped to the task that needs
    them; they are not standing AGENT.md rules. Shuvo's words: "এটা
    আবার এজেন্ট এজেন্ট এমডি তে এখানে লিখতেছো এটা তো একটা এক্সিডেন্ট
    না এটা আবার সব এজেন্ট যদি এটা করতে আরেকজন লাগবে." Open: whether
    the reporting/docs job needs its own dedicated agent instead —
    his ask for confirmation went unanswered; still open.
31. **Laptop network default is host, not internal-only (decided
    2026-12-25, revises #18).** On the laptop, prun defaults to
    `--network host` for run/test/build/service, matching the VM
    adapter (which returns host for every fixture). Reason: a
    default of `none` breaks dependency installs (`npm ci`, `cargo
    fetch` get no network). A project opts INTO isolation with
    explicit `network: none` in its manifest (then it is
    responsible for vendored/offline deps). Explicit `network: host`
    remains a supported declaration. Shuvo's words: "Hya, prun-e
    host network path de" and "prun a default none thakle to ci
    modules network access pabena". The proper fix for the
    trade-off (install with network, run isolated) is a phased
    install/run split — saved as a deferred plan in
    `docs/prun-phased-network.md`, NOT to be built now.
32. **prun restart config, default disabled (decided 2026-12-25).**
    prun supports configuring whether a container survives a
    reboot: `sandbox.restart` in `polymath.yaml`, values `no` /
    `always` / `unless-stopped` / `on-failure` / `on-failure:N`.
    Default is `no` (disabled) — prun passes NO `--restart` flag
    unless the project opts in. Applied in run (detached only) and
    service; never in test/build (ephemeral). The Hub fixture opts
    in with `restart: always`. The dashboard is NOT run by prun, so
    its restart-survive lives separately in its start script
    (`start-dashboard-laptop.sh`, `--restart=unless-stopped`).
    Shuvo's words: "Manually noy, docker jeno container reboot
    survive korbe kina config korte paree. By default disabled
    thakbe." and "Ha dashboard er restart survive alada kore de."

    NOTE: decisions #33–#53 were recorded in their design docs, not
    here (#33–#38 in `docs/high-performance-architecture-plan.md`,
    #39–#46 in the package-install plan, #47–#53 in
    `docs/xpra-builtin-design.md`). They are not re-listed here;
    #54 is recorded here because the Linux package design names this
    file as its home.
54. **The runtime GUI engine is the default desktop; the browser is
    remote-access only (decided 2026-12-26).** When the runtime
    starts, the desktop (taskbar + app windows on the shared Xpra
    screen) opens directly on the Linux screen as a native app
    window. The user never types a URL for local use. The browser is
    only the remote path (phone over Tailscale) or an explicit user
    choice. This extends #53 (Xpra is the default screen) from
    "which screen apps draw on" to "how the user opens the desktop
    at all". The mechanism is `polymath-desktop` → `prun desktop` →
    engine → buildkit → `prun display start` (Xpra :100) →
    dashboard :8888 → `chromium --app=http://127.0.0.1:8888/#desktop`
    (Firefox window fallback, URL fallback). The dashboard web
    server stays — it is the remote path, not removed, just not the
    default way in. Shuvo's words: "Ar ei runtime ei gui desktop
    ta open hobe. Browser a shudhu remote access ba user chaile
    access korbe. By default etaa runtime gui engine hobe."

## Open (PLAN.md §9 — Shuvo's step-2 review)

_None — all 10 review decisions decided 2026-12-24 (Made #13–#22)._

## How a decision changes

- A made decision changes only by Shuvo's word, noted here with the date.
- An open decision is answered in the plan review, then moved here with
  the date and the exact wording he used.
