# Skills audit — what the build needs, what exists, what was fetched

Audit done 2026-12-24 ~03:28–03:35, voice call with Shuvo. His order:
review the whole plan, list the skills it needs, separate what exists
(VM environment / polymath / laptop) from what is missing, and download
good-quality required skills from the web into `skills/` under this
project, so the build agents never hit trouble for a missing skill.

## What exists already

- **VM** (`~/workspace/custom-skills/`): **96 skill dirs** (verified by
  `ls`, 2026-12-24 ~03:28).
- **Laptop** (`~/.agents/skills/` via the laptop-terminal MCP): **95
  skill dirs** (verified by MCP `ls`, same day). Same set except one
  dir — which dir differs was not identified; it does not affect this
  project (the relevant skills are on both sides).
- **Neither side has a Docker/container skill.** Verified two ways:
  `ls` of both inventories (no docker/container/OCI entry) and
  `muse.skill_search` with queries "docker container OCI image build",
  "rust CLI cargo binary", "systemd cgroup linux sandbox",
  "nodejs http server dashboard" — the docker query returned only
  unrelated skills (image search, shopping, ads); the Rust query
  returned only a Rust video renderer and CLI-vs-SDK notes; the
  systemd/cgroup query returned only Android terminal/package skills;
  the Node query returned only MCP-server and connector-setup skills.
- The environment skills the build WILL use (by reference, never copied)
  are listed per task in `skills/README.md` — architecture, backend,
  testing, security, proof-of-done, storage, git, MCP/terminal, memory,
  JS, Rust, performance, safe filesystem.

## Downloaded from the web (3)

Each was read in full before being saved. Vetting: instruction-only
content, no bundled scripts, no network/exfiltration instructions,
nothing destructive. Full texts saved under `skills/<name>/SKILL.md`
with a source header inside each file.

| Skill | Source | License | Fetched | Notes |
| --- | --- | --- | --- | --- |
| `docker` | AtomicBot-ai/atomic-agent, `starter-skills/docker` (3.6k repo stars) | MIT | 2026-12-24 | 172 lines saved. Reads safe, writes need approval; setup health check; bind-mount venv portability warning (matches our source-only design). **Project mapping:** every `docker <cmd>` in this skill = `nerdctl <cmd>` here. The skill's "docker missing" playbook does not apply — our engine is bundled, never installed from Docker Desktop. |
| `containerd` | skillsdirectory.com — containerd skill by chrishuffman5, graded A | MIT | 2026-12-24 | 309 lines saved. Covers containerd 1.7–2.2.x: CRI, snapshotters, content store, namespaces, NRI, Sandbox API, Transfer Service, nerdctl CLI, 2.x breaking changes, common pitfalls. **Not bundled:** the skill references `references/architecture.md` for depth — that file was not fetched, so this SKILL.md stands alone. CRI/Kubernetes parts do not apply (standalone, no K8s). |
| `rust-clap-cli` | Palingenos/skillshub — `skills/skillshub-team/gap-fillers/rust-clap-cli/SKILL.md` (GitHub) | Not declared in the source page | 2026-12-24 | 161 lines saved. Pure clap v4 derive patterns, anyhow, tokio, indicatif, colored, assert_cmd, clap_complete. This is the skill for building `prun` (PLAN.md L3). |

## Authored in-house (2)

No good web source was found for these two in the searches above, and
both are project-specific anyway — they are grounded in this project's
own verified facts, so they were written here instead of downloaded.

| Skill | Why authored | What it covers |
| --- | --- | --- |
| `linux-sandbox` | No systemd/cgroup sandbox skill exists in the catalog or in the web results; the content is specific to our two hosts | cgroups v2, Linux namespaces, systemd units, network modes (host vs bridge), capabilities/seccomp, read-only rootfs. Grounded in verified facts: laptop has cpu/memory/io/pids controllers live; VM has zero controllers (limits recorded, not enforced). |
| `node-dashboard` | No Node stdlib HTTP/SSE dashboard skill in the results; the content is specific to our control plane | Node.js stdlib HTTP server, server-sent events for live build logs, static vanilla-JS frontend, tailnet-only binding, owner-only access, <100 MB RAM target. Grounded in verified facts: nvm Node v22/v24 on the laptop, proposed port 8888. |

File status at time of writing (~03:35): `skills/docker/SKILL.md`,
`skills/containerd/SKILL.md`, `skills/rust-clap-cli/SKILL.md` are on
disk (verified by `wc -l` + header read). `skills/linux-sandbox/` and
`skills/node-dashboard/` directories exist; their SKILL.md files were
being authored by a parallel agent — verify the files exist before
relying on them.

Update 2026-12-24 ~03:44 (master): both SKILL.md files are now on disk and verified — `linux-sandbox` 167 lines, `node-dashboard` 116 lines. The ~03:35 status above is history.
