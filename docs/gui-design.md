# GUI Design — Polymath Runtime Manager / Launcher

Status: **DESIGN ONLY — research + design, 2026-12-25.** No code written, no
dashboard file edited, no container started. This doc is the exact spec the
backend agent (owns `dashboard/server.mjs`) and the frontend agent (owns
`dashboard/public/*`) follow. Anything marked **BLOCKED** below is not a
vague "later" — it names the exact missing piece and who must land it first.

## 0. What this GUI is (and is not)

- **It is a manager/launcher.** It shows engine/container/project state,
  starts/stops/restarts/rebuilds things, edits config, streams logs. It
  starts containers whose windows open **natively on the laptop's XFCE
  desktop** (high-performance-architecture-plan.md §2–§4, decision #36).
- **It never renders or streams the desktop.** No VNC, no webtop, no
  screenshot loop (decision #33). After a launch tap, the GUI says
  "launched — check the laptop screen" and shows the container state; it
  cannot show the window itself.
- **Constraints that bind every choice below** (decisions #4/#5/#18/#19,
  PLAN.md §11, node-dashboard skill):
  - Node.js **stdlib only** server, vanilla JS frontend, no framework, no
    npm deps at runtime, no build step, target < 100 MB RAM.
  - **Tailnet-only + loopback**, `100.64.0.0/10` allowlist on every request.
    No login page, no accounts, no auth system — the tailnet is the
    boundary. If the tailnet is down, the GUI is unreachable, and that is
    the correct failure mode.
  - **Manual control first.** Every action is a button; nothing runs
    without a tap. Destructive actions ask once in the UI before acting.
    Long operations go through the existing job queue (enqueue → claim →
    result + SSE log). Every action is logged to `state/actions.jsonl`.
  - **State is local JSON in `dashboard/state/`.** `polymath.yaml` in the
    project folder is the single source of truth for project config — the
    GUI edits the file, never a private copy.
  - **Health is curl-verified, never asserted.** A started container is
    not a live one.
  - **VM entries are marked "not enforceable"** — the VM has zero cgroup
    controllers; the laptop is the enforcement host.

## 1. Grounding — what exists today (verified on disk 2026-12-25)

- `dashboard/server.mjs`, 914 lines. Static whitelist at ~line 687:
  `GET /`, `/index.html`, `/app.js`, `/style.css` only. All API routes
  listed in §2.1 exist and work as documented in `dashboard/README.md`.
- Frontend: `public/index.html` (5 tabs: Analysis, Configuration,
  Maintenance, Live logs, Issues), `public/app.js` (~600 lines, owns all
  five views), `public/style.css` (dark, phone-first, 48px-ish buttons,
  sticky tab bar).
- State: `state/projects.json` (3 seeded projects: podconnect-hub pilot 1,
  fb-cli pilot 2, gantry-cockpit pilot 3), `state/global.json`
  (`prune_days: 30`, `sandbox_defaults: {memory_mb: 512, cpu: 1, pids: 256,
  network: "internal-only"}`, `registry: null`).
- `prun/src/config.rs` — the exact config surface prun accepts today
  (this is the ceiling for the GUI's config surface; §3):
  - Top keys: `version`, `project`, `runtime`, `install`, `build`, `run`,
    `ports`, `services`, `sandbox`, `health`, `env_file`. Unknown keys are
    an error at every level (`deny_unknown_fields`).
  - `runtime`: `language` (node|rust|python|go|jdk), `version?` (string),
    `image?` (string).
  - `install`/`build`/`run`: `command` (string, non-empty); `build`/`run`
    also `workdir` (default `"/app"`).
  - `ports[]`: `container` (u16, required), `host?` (u16, default = container),
    `protocol` (tcp|udp, default tcp), `publish` (bool, default true).
  - `services[]`: `name` (required), `image` (required), `volumes?` (string
    list), `env_file?` (string).
  - `sandbox`: `memory_mb` (u32, default 512), `cpu` (f64, default 1.0),
    `pids` (u32, default 256), `disk_mb?` (u32|null), `network`
    (none|internal-only|full, default internal-only — **but the laptop
    adapter maps every policy to host; decision #31 makes host the laptop
    default, so the GUI must show the effective network, not just the
    declared one**), `readonly_rootfs` (bool, default true),
    `cap_drop` (string list, default `[NET_RAW, MKNOD]`).
  - `health`: `http?` (`path` default `/`, `port?` default = first
    published port), `interval_s` (default 10), `timeout_s` (default 5).
  - `env_file?` (string, top level).
  - `prun config set` settable keys (the only scalar keys the GUI may
    field-edit, §2.3): `sandbox.memory_mb`, `sandbox.cpu`,
    `sandbox.pids`, `sandbox.disk_mb`, `sandbox.network`,
    `sandbox.readonly_rootfs`, `sandbox.cap_drop`, `runtime.language`,
    `runtime.version`, `runtime.image`, `run.command`, `build.command`,
    `install.command`, `project`. (`version` is readable, not settable.)
  - `polymath.test.yaml` (decision #20, separate file): `version`,
    `command`, `timeout_s` (default 600), `fixtures[]`,
    `checks[]` (`exit_code` | `stdout_contains` | `http_200`),
    `ephemeral_db`.
- `prun` CLI subcommands (cli.rs): `run` (`--detach`, `--no-build`,
  `--env-file`, `--port HOST:CONTAINER`), `build`, `test`, `clean`,
  `prune`, `status`, `config`. **There is no `service` subcommand**;
  services are started inside `prun run` via `engine::service_argv`.
  `prun run` names the main container `<project>-run`.
- **Verified gaps (not guesses — checked by grep on 2026-12-25):**
  - `sandbox.restart` is **NOT in `prun/src/config.rs` and NOT in
    `prun/src/engine.rs`** (no `--restart` flag emitted anywhere), even
    though decision #32 says prun supports it (`no` / `always` /
    `unless-stopped` / `on-failure` / `on-failure:N`, default `no`). The
    GUI **must not expose a restart-policy control until prun implements
    it** — see §2.3, route `POST /api/projects/:name/config/field`
    (restart is deliberately absent from its key list) and §6 BLOCKED-1.
  - Phase 2 fields (`display: x11`, `gpu`, `cpuset`, `volumes`, `tmpfs`
    in `sandbox`) are **proposed only** (architecture plan §3 Phase 2).
    They are **NOT in prun**. The launcher and display/GPU toggles are
    gated on Phase 2 — see §2.6 and §6 BLOCKED-2.
  - No `examples/desktop-app/` fixture exists yet (`examples/` holds only
    `fb-cli` and `podconnect-hub`). The launcher has nothing to launch
    until Phase 3 builds one — see §6 BLOCKED-3.
  - Known blemishes to fix in the same backend pass (architecture plan
    §3 Phase 4 step 3, evidence.md:427): `/api/status` reports
    `containerd_running: false` inside the container (check wrong; nerdctl
    answers fine); `df` fails on the VM path (`/home/hatch` does not exist
    in the container); Hub folder path wrong. These are backend fixes,
    listed as preconditions in §5.1.
  - `POST /api/jobs` `image-build` supports **node only** today
    ("only node image builds are wired yet"). Rust/python/go/jdk builds
    are stubs until their Dockerfiles land — the GUI must disable those
    rebuild buttons with the reason shown, not hide them silently.

## 2. API contract

### 2.0 Conventions (apply to every route below)

- Envelope: success `{ok: true, ...}`; error `{ok: false, error: string,
  detail?: string}`. HTTP codes: 200 ok, 400 validation/bad input, 404
  unknown project/container/job/image, 403 outside tailnet/loopback, 409
  blocked by a missing prerequisite (Phase 2/3 gate — see §2.6), 500
  internal error. The existing error shape (`errJson`) is kept; new
  routes use it too.
- Names are validated with the existing helpers: `safeContainerName`
  for containers, `safeImageRef` for image refs, `safeName` for project
  names. No free-text shell: every engine call goes through spawn argv.
- **Long operations go through the job queue, never inline.** A route
  that starts/stops/restarts/removes/builds/tests/runs/execs anything
  returns `{ok: true, job: {...}}` immediately (same job object shape as
  today: `{id, type, label, params, status, created_at, started_at,
  finished_at, exit_code, result}`) and the work is visible in
  `GET /api/jobs` + `GET /api/jobs/:id/stream` (SSE). The only exceptions
  are pure reads and the config writes (§2.3), which are fast and
  synchronous with validation first.
- **No secrets in responses, logs, or SSE streams.** Env values are
  never returned by any route (§2.4). Container logs may contain
  secrets if the app prints them — that is the app's output, shown only
  on demand, never stored anywhere except the existing job/container log
  path.
- `GET` routes never mutate state. Every mutating route logs to
  `state/actions.jsonl` (`who: "owner"`, kind, target, result) — the
  existing `logAction` helper.
- JSON body limit stays 256 KB (`readJsonBody` default). YAML body limit
  stays 256 KB (`readTextBody` default).

### 2.1 Existing routes — KEPT UNCHANGED

| Method + path | Purpose (already built) |
|---|---|
| `GET /`, `/index.html`, `/app.js`, `/style.css` | static frontend (generalized in §4) |
| `GET /api/health` | `{ok, service, at, port}` — curl check target |
| `GET /api/status` | engine, disk, RAM, counts, dashboard RSS |
| `GET /api/projects` | registry + live state per project |
| `GET /api/projects/:name` | one project, parsed config, health |
| `GET /api/projects/:name/config` | raw `polymath.yaml` text |
| `POST /api/projects/:name/config` | validate + write full `polymath.yaml` (text/plain body) |
| `POST /api/projects/:name/health` | fresh curl-verified health probe |
| `GET /api/images` | image list (deduped by repo:tag) |
| `GET /api/images/:ref/inspect` | `nerdctl inspect` (parsed JSON or raw) |
| `GET /api/containers` | `nerdctl ps -a` |
| `POST /api/containers/:name/start` | enqueue `container-start` job |
| `POST /api/containers/:name/stop` | enqueue `container-stop` job |
| `POST /api/containers/:name/restart` | enqueue `container-restart` job |
| `POST /api/containers/:name/remove` | enqueue `container-remove` job (`rm -f`) |
| `GET /api/containers/:name/logs?tail=N` | last N lines (N ≤ 1000, default 200) |
| `GET /api/containers/:name/logs/stream` | SSE live `nerdctl logs -f` |
| `GET /api/volumes` | volume list |
| `GET /api/networks` | network list |
| `GET /api/versions` | `images/versions.yaml` (pinned runtimes) |
| `GET /api/jobs` | job list (newest first, max 200) |
| `POST /api/jobs` | enqueue (`run-probe`, `image-prune`, `volume-prune`, `image-build`) |
| `GET /api/jobs/:id` | job detail + full log |
| `POST /api/jobs/:id/cancel` | cancel queued jobs only |
| `GET /api/jobs/:id/stream` | SSE live job log |
| `GET /api/issues` | computed issue list |
| `GET /api/actions` | action log (last 100, newest first) |
| `GET /api/global` | global config |
| `POST /api/global` | merge-write global config (validated) |

### 2.2 New routes — project lifecycle (via prun, as jobs)

These are the GUI's main verbs. They shell out to the **prun binary**
(`~/bin/prun` on the laptop; `PRUN_BIN` env override, same pattern as
`NERDCTL_BIN`), not to nerdctl directly — because only prun knows the
manifest, the volume names, the network mapping and the container name
(`<project>-run`). If prun is absent/unexecutable the route returns 409
`{error: "prun not available on this host", detail: <path checked>}`.

- `POST /api/projects/:name/run`
  - Request JSON: `{no_build?: boolean, env_file?: string, ports?: [{host: number, container: number}]}`
    (`ports` = one-off `--port HOST:CONTAINER` overrides; they do NOT
    edit the yaml — prun semantics, cli.rs `RunArgs`.)
  - Behaviour: enqueue job type `project-run` → `prun run --detach
    [--no-build] [--env-file <path>] [--port H:C ...] <project>`. The
    job log carries prun's stdout/stderr. On success the container is
    named `<project>-run` and appears in `GET /api/containers`.
  - Response: `{ok: true, job: {...}, container_name: "<project>-run"}`
  - Frontend: after the job finishes `done`, re-probe health if the
    project declares `health.http` (the existing probe button logic).
- `POST /api/projects/:name/stop`
  - Request JSON: `{}` (no body needed).
  - Behaviour: enqueue job type `project-stop` → stop container
    `<project>-run` (nerdctl stop; a project stop is a container stop —
    prun has no stop subcommand). If the container does not exist, the
    job fails with `container <project>-run not found` (not a 404 on the
    route — the job is the record of the attempt).
  - Response: `{ok: true, job: {...}, container_name: "<project>-run"}`
- `POST /api/projects/:name/restart`
  - Request JSON: `{}`.
  - Behaviour: enqueue job type `project-restart` → `nerdctl restart
    <project>-run`. (Restart of a project is a restart of its run
    container; no rebuild. A rebuild is `build` + `run`.)
  - Response: `{ok: true, job: {...}, container_name: "<project>-run"}`
- `POST /api/projects/:name/build`
  - Request JSON: `{}`.
  - Behaviour: enqueue job type `project-build` → `prun build <project>`.
    Build output goes to the volume, never to the project folder.
  - Response: `{ok: true, job: {...}}`
- `POST /api/projects/:name/test`
  - Request JSON: `{smoke?: boolean}` (`smoke: true` = `prun test
    --smoke`, the build + start + HTTP 200 default from config.rs).
  - Behaviour: enqueue job type `project-test` → `prun test [--smoke]
    <project>`. Throwaway container, live environment untouched
    (decision #6). The job log is the test output; the job result
    carries pass/fail. The test file is `polymath.test.yaml` (separate
    file, decision #20) — the GUI does not edit it in v1; it only runs
    it and shows the result.
  - Response: `{ok: true, job: {...}}`
- `POST /api/projects/:name/clean`
  - Request JSON: `{}`.
  - Behaviour: enqueue job type `project-clean` → `prun clean <project>`
    (drops this project's deps + out volumes; source untouched).
    **Destructive — frontend must confirm once, naming the volumes.**
  - Response: `{ok: true, job: {...}}`
- `POST /api/projects` (register a project)
  - Request JSON: `{name: string, folder: string, pilot?: number|null}`
  - Validation: `name` matches `safeName`; `folder` is an absolute path
    that exists on this host (checked with `hostPath()` translation);
    `name` not already registered. Writes `state/projects.json`.
  - Response: `{ok: true, project: {name, folder, pilot}}`
- `DELETE /api/projects/:name` (unregister only)
  - Behaviour: removes the entry from `state/projects.json`. **Never
    deletes the folder, the yaml, or any container/volume.** If the
    project has running containers, returns 409 listing them — the owner
    stops them first.
  - Response: `{ok: true, removed: "<name>"}`

### 2.3 New routes — project config (field-level, no invented keys)

The full-YAML route (`POST /api/projects/:name/config`) stays as the
advanced path. These routes are the structured path — every key below
exists in `prun/src/config.rs` today. Any key not listed here is rejected
with 400 `unknown or read-only config key`. **Restart is deliberately
absent** (BLOCKED-1, §6); **display/gpu/cpuset/volumes/tmpfs are
deliberately absent** (BLOCKED-2, §6). When prun lands them, the backend
adds them to this list and the frontend un-hides the matching controls —
no other change needed.

- `POST /api/projects/:name/config/field`
  - Request JSON: `{key: string, value: string|number|boolean|string[]|null}`
  - `key` must be one of the 14 prun settable keys (§1): 
`sandbox.memory_mb`, `sandbox.cpu`, `sandbox.pids`, `sandbox.disk_mb`,
    `sandbox.network`, `sandbox.readonly_rootfs`, `sandbox.cap_drop`,
    `runtime.language`, `runtime.version`, `runtime.image`, `run.command`,
    `build.command`, `install.command`, `project`.
  - Behaviour: load the project's `polymath.yaml` with the existing
    parser, set the one key, re-validate with `validatePolymathYaml`,
    write with the existing `dumpYaml`. **Same behaviour as the full-YAML
    save: comments and hand formatting in the file are lost on any save
    (already true today; also true of `prun config set`, config.rs
    `write_config`).** The GUI must say this once in the config view,
    next to the save button — never silently.
  - Response: `{ok: true, project: "<name>", key: "<key>", value: <value>}`
  - Error: 400 `unknown or read-only config key` / the exact validation
    message; nothing is written on any error.
- `POST /api/projects/:name/config/ports`
  - Request JSON: `{ports: [{container: number, host?: number, protocol?: "tcp"|"udp", publish?: boolean}]}`
  - Behaviour: replaces the whole `ports` list (validate with the same
    rules as `validatePolymathYaml`: container 1–65535, host 1–65535,
    protocol tcp|udp). An empty list `[]` removes all port mappings.
    Re-validation + write as above. Note the network interaction: with
    host networking (laptop default, decision #31) port mappings are
    ignored by the engine — the GUI shows the note "ports are ignored
    under host networking; the container port IS the host port" whenever
    the effective network is host (§2.5).
  - Response: `{ok: true, project: "<name>", ports: [...]}`
- `POST /api/projects/:name/config/services`
  - Request JSON: `{services: [{name: string, image: string, volumes?: string[], env_file?: string}]}`
  - Behaviour: replaces the whole `services` list (name + image required,
    non-empty; volumes a string list). Re-validation + write as above.
    Services are started by `prun run` alongside the main container
    (engine `service_argv`); there is no separate start/stop per service
    in prun, so the GUI offers none.
  - Response: `{ok: true, project: "<name>", services: [...]}`
- `GET /api/projects/:name/config/fields`
  - Response: `{ok: true, project: "<name>", fields: {<key>: <value>}}`
    — the 14 settable keys with their current values (defaults filled in
    from §1: memory_mb 512, cpu 1.0, pids 256, network "internal-only",
    readonly_rootfs true, cap_drop ["NET_RAW","MKNOD"]) plus
    `effective_network` (see §2.5) and `restart: null` with
    `restart_supported: false` (BLOCKED-1 — the field is present so the
    frontend can render the disabled control with its reason, instead of
    guessing). No write path here.
  - This is the endpoint the structured config form reads; the raw YAML
    editor keeps using `GET /api/projects/:name/config`.

### 2.4 New routes — env vars (values are never returned)

prun has **no `env:` block** in `polymath.yaml`. Env comes from one file:
top-level `env_file` (string path, relative to the project folder unless
absolute) and per-service `env_file`. The GUI must not invent an env
block. Editing secret values in a browser is out of scope for v1; the
routes below let the owner point at the file and manage keys without the
values ever crossing the wire back to the browser.

- `GET /api/projects/:name/env`
  - Response: `{ok: true, project: "<name>", env_file: string|null,
    env_file_exists: boolean, line_count: number|null,
    keys: string[]}` — `keys` are the `KEY` names only (left of `=`),
    in file order, duplicates removed. **Values are never included.**
    If `env_file` is unset: `{env_file: null, env_file_exists: false,
    line_count: null, keys: []}`.
  - Services' env files are listed separately:
    `{services: [{name, env_file, exists, keys: string[]}]}`.
- `POST /api/projects/:name/env/file`
  - Request JSON: `{path: string}` — sets top-level `env_file` via the
    same validate + write path as §2.3 (it is a real top-level key).
    `path: null` clears it.
  - Response: `{ok: true, project: "<name>", env_file: string|null}`
- `POST /api/projects/:name/env/key`
  - Request JSON: `{key: string, value: string}` — upserts one
    `KEY=VALUE` line in the project's env file (creates the file if it
    does not exist; preserves all other lines and their order; a missing
    file path with no `env_file` set returns 409 `no env_file configured
    — set one first`). `key` must match `/^[A-Za-z_][A-Za-z0-9_]*$/`.
    The value is written to disk and **never returned** (response echoes
    the key only). The action is logged as `env.key.set` with the key
    name, never the value.
  - Response: `{ok: true, project: "<name>", key: "<key>", updated: true}`
- `DELETE /api/projects/:name/env/key/:key`
  - Removes the line for `key` from the env file. Response:
    `{ok: true, project: "<name>", key: "<key>", removed: boolean}`
    (`removed: false` if the key was not present — still 200).

### 2.5 New routes — container stats + effective network

- `GET /api/containers/:name/stats`
  - Behaviour: one-shot `nerdctl stats --no-stream --format '{{json .}}'
    <name>` (same JSON-lines parsing as `nerdctlJson`). No streaming
    loop — the frontend polls at most every 10 s, only while the stats
    view is open.
  - Response: `{ok: true, name: "<name>", cpu_percent: number|null,
    mem_usage_bytes: number|null, mem_limit_bytes: number|null,
    mem_percent: number|null, pids: number|null, net_io: string|null,
    block_io: string|null, at: "<iso>"}`
    (fields the engine does not report come back `null`, never invented.
    On the VM, limits are recorded-not-enforced, so `mem_limit_bytes`
    may be `null` — the GUI shows "no limit enforced on this host".)
- `GET /api/projects/:name/network` — folded into
  `GET /api/projects/:name/config/fields` as `effective_network` (see
  §2.3). No separate route. Effective network rule (decision #31 +
  engine `network_flags`): VM adapter → always `host`; laptop adapter →
  `none` → `none`, `internal-only` → the project-internal network
  `polymath-<project>-internal`, `full` → `bridge` (laptop adapter
  note: bridge does not exist on the laptop yet — needs rootlesskit +
  slirp4netns, not bundled; if the laptop reports no bridge, the field
  reads `full (bridge unavailable on this host)`). The GUI shows the
  declared value AND the effective value side by side; a mismatch is
  explained in one line, never silently corrected.

### 2.6 New routes — app launcher (Phase 4; GATED — see §6)

The launcher is a thin wrapper over `POST /api/projects/:name/run`
(§2.2) with two differences: it only lists projects that are desktop
apps, and its response carries the window contract. **Until Phase 2
(prun `display`/`gpu`/etc.) and Phase 3 (a real desktop-app fixture)
land, these routes return 409 — the design is fixed now so the frontend
can be built against it, but the backend must not pretend it works.**

- `GET /api/launcher/apps`
  - Response: `{ok: true, apps: [{project: string, display: "x11"|null,
    gpu: boolean, launchable: boolean, reason: string|null}]}`
    — `display`/`gpu` come from the project's `polymath.yaml` sandbox
    (Phase 2 keys). Before Phase 2: every app reads
    `{display: null, gpu: false, launchable: false, reason: "desktop-app
    support not built yet (Phase 2/3)"}`. After Phase 2: `launchable`
    is true iff `sandbox.display === "x11"` and the fixture's image
    exists (checked against `GET /api/images`).
- `POST /api/launcher/:project/run`
  - Request JSON: `{}`.
  - Behaviour: identical to `POST /api/projects/:name/run` with
    `{no_build: false}` — plus the response carries the window contract:
    `{ok: true, job: {...}, container_name: "<project>-run",
    window: {opens_on: "laptop XFCE desktop (native X11)", visible_in_gui: false,
    confirm_url: "/api/launcher/:project/seen"}}`.
    The GUI shows: "Launching… the window opens on the laptop screen,
    not here." When the job finishes, it shows a **"I saw the window"**
    button (Phase 3 proof needs Shuvo's eyes — a curl 200 is not proof
    of a window).
  - Pre-Phase 2/3: 409 `{ok: false, error: "desktop-app support not
    built yet", detail: "Phase 2 (prun display/gpu) and Phase 3
    (desktop-app fixture) have not landed"}`.
- `POST /api/launcher/:project/seen`
  - Request JSON: `{seen: true}` — records Shuvo's confirmation that
    the native window appeared. Logged to `actions.jsonl`
    (`kind: "launcher.window_seen"`) and stored in
    `state/launcher.json`: `{project, seen_at, job_id}`.
  - Response: `{ok: true, project: "<name>", seen_at: "<iso>"}`

### 2.7 New routes — global / advanced system preferences

`GET /api/global` and `POST /api/global` already exist; the contract
below extends them. New fields are validated the same way (400 + exact
message, nothing half-applied). **Display-only fields are returned by
GET and rejected on POST** — the GUI shows them, it does not edit them.

`GET /api/global` response (extended):
```json
{
  "ok": true,
  "global": {
    "prune_days": 30,
    "sandbox_defaults": {
      "memory_mb": 512, "cpu": 1.0, "pids": 256, "disk_mb": null,
      "network": "internal-only", "readonly_rootfs": true,
      "cap_drop": ["NET_RAW", "MKNOD"]
    },
    "registry": null,
    "proxy": {"http_proxy": null, "https_proxy": null, "no_proxy": null},
    "log_level": "info",
    "engine": {"nerdctl_bin": "<path>", "namespace": "moby", "adapter": "sandbox-vm|plain-linux"},
    "storage": {"projects_dir": "<path>", "state_dir": "<path>", "polymath_home": "<path>"},
    "dashboard": {"port": 8888, "host": "0.0.0.0", "rss_bytes": 61000000},
    "updated_at": "<iso>"
  }
}
```
- `sandbox_defaults` — extended to the full prun `Sandbox` shape
  (adds `disk_mb`, `readonly_rootfs`, `cap_drop`). These are the defaults
  applied when a project omits a sandbox key (decision #18). POST
  validation: same rules as `validatePolymathYaml` sandbox block.
- `registry` — stays `null`. Registry is future scope (decision #15);
  POST with a non-null value is rejected 400 `registry is future scope,
  not configurable yet`. The GUI shows "image transfer: tar over
  tailnet (no registry)" as a read-only line.
- `proxy` — `{http_proxy, https_proxy, no_proxy}` (string|null each).
  **Recorded only.** The dashboard and engine read proxy env at start;
  changing these values does NOT reconfigure a running process. The GUI
  shows "applies on engine + dashboard restart" next to the fields, and
  POST returns `{ok: true, global: {...}, note: "proxy applies on
  restart — restart the engine and dashboard to pick it up"}`. Wiring
  the start scripts to read `global.json` is a backend task; until it
  lands the note must also say "start scripts do not read this yet"
  (see §6, open question O-4). Values are env-var strings, never
  credentials — a proxy URL containing `user:pass@` is rejected 400.
- `log_level` — `"info" | "debug" | "error"` (default `"info"`).
  Controls the dashboard's own console logging verbosity. Applies on
  dashboard restart (same note pattern as proxy).
- `engine` — **display-only** (from env: `NERDCTL_BIN`, `NERDCTL_NS`,
  adapter detection). POST containing `engine` is rejected 400.
- `storage` — **display-only** (from env: `PROJECTS_DIR`,
  `DASHBOARD_STATE_DIR`, `POLYMATH_HOME`). POST containing `storage`
  is rejected 400. Rationale: these are process env; editing them in
  the GUI would silently do nothing. If Shuvo wants them editable, that
  is a start-script + restart design, not a field (see §6 O-5).
- `dashboard` — **display-only** (port/host from env + live RSS).
  POST containing `dashboard` is rejected 400.
- `prune_days` — unchanged (integer ≥ 0, 0 = never; decision #17: prune
  drops only volumes unused N days; source/manifests/yamls never pruned).
- New job type for the existing prune policy: `POST /api/system/prune`
  - Request JSON: `{days?: number}` (default = `global.prune_days`).
  - Behaviour: enqueue job type `system-prune` → `prun prune [--days N]`.
    Destructive — frontend confirms once, naming the policy.
  - Response: `{ok: true, job: {...}}`
- `GET /api/engine/log?tail=N` (N ≤ 1000, default 200)
  - Response: `{ok: true, path: "<engine log path>", lines: string[]}`
    — last N lines of `state/containerd/containerd.log` (the same file
    `computeIssues` already reads for OOM evidence). Absent file →
    `{ok: true, lines: [], note: "engine log not present — engine down
    or not started yet"}`.
- `GET /api/engine/log/stream` (SSE)
  - Streams new lines appended to the engine log (poll the file every
    500 ms, same shape as the job stream: `{line}` + `done` never fires
    — the client closes it when leaving the view). If the file does not
    exist, sends one `{line: "engine log not present"}` and ends.

### 2.8 Job types — complete list after this design

Existing: `run-probe`, `container-start`, `container-stop`,
`container-restart`, `container-remove`, `image-prune`, `volume-prune`,
`image-build`. New: `project-run`, `project-stop`, `project-restart`,
`project-build`, `project-test`, `project-clean`, `system-prune`,
`container-exec`, `image-remove`, `volume-remove`. The `jobCommand`
switch in server.mjs gains one case per type; unknown types keep the
existing behaviour (job fails with `unknown job type`).

- `container-exec` — from `POST /api/containers/:name/exec`:
  - Request JSON: `{command: string[], timeout_s?: number}` (default
    30, max 300). `command` is an argv array, never a shell string.
    Each arg ≤ 200 chars (same rule as `run-probe`).
  - Behaviour: enqueue job → `nerdctl exec <name> <command...>` with a
    timeout kill; stdout+stderr go to the job log; exit code is the job
    exit code. **One-shot only — no interactive TTY, no stdin.**
    (Interactive exec needs a WebSocket; Node stdlib has no WS server —
    see §6 O-2. If Shuvo wants a live terminal later, that is a separate
    design, not a field on this route.)
  - Response: `{ok: true, job: {...}}`
- `image-remove` — from `POST /api/images/:ref/remove`:
  - Behaviour: enqueue job → `nerdctl rmi <ref>`. Fails the job (not
    the route) if the image is in use. Destructive — frontend confirms
    once, naming the image. **There is deliberately no image-pull
    route**: no Docker Hub pulls at runtime (decision #2), images move
    as tar files over the tailnet (decision #15).
  - Response: `{ok: true, job: {...}}`
- `volume-remove` — from `POST /api/volumes/:name/remove`:
  - Behaviour: enqueue job → `nerdctl volume rm <name>`. Fails the job
    if the volume is in use. Destructive — frontend confirms once,
    naming the volume. **There is no volume-resize route**: nerdctl has
    no volume resize; the maintenance surface is prune + remove only
    (see §6 O-6).
  - Response: `{ok: true, job: {...}}`
- `image-build` — extended: the existing route stays node-only until
  each language's Dockerfile lands. When a language's Dockerfile exists
  under `images/<lang>/`, the backend accepts that `language` value
  with build args from `versions.yaml` (same pattern as node today).
  The GUI enables a language's Rebuild button only when
  `GET /api/versions` shows it pinned AND the Dockerfile exists; the
  check for the Dockerfile is a new field on the versions response:
  `GET /api/versions` gains `buildable: {node: true, rust: false,
  python: false, go: false, jdk: false}` (computed by the backend from
  disk, not asserted by the frontend).

## 3. UI structure

### 3.1 The two views and the switch

- One page, one header, one mode switch. The switch is a segmented
  control in the header, two big buttons: **Simple** | **Advanced**.
  - Default on first load: **Simple**.
  - Persisted in `localStorage` key `polymath-ui-mode` (`"simple"` |
    `"advanced"`). Frontend-only state — it never touches the server.
  - Switching is instant (show/hide, no reload, no re-fetch beyond the
    view's normal loader). The active mode is visible in the header at
    all times so a user never wonders which view they are in.
  - The mode switch is the ONLY navigation in Simple view. Advanced view
    keeps the existing five tabs and adds a sixth (§3.3).
- **Simple view is the default because the user is Shuvo on his phone.**
  It answers, in order: is the engine up? Which apps are running? Start
  or stop one with one tap. What is wrong, in plain words? Advanced view
  is for the same person when he is being a dev — it never has to be
  discovered by accident, and Simple never shows a field he has to
  understand YAML to use.

### 3.2 Simple view (non-dev) — sections, top to bottom

1. **Engine status card** (one line, always on top): `Engine: running`
   green / `Engine: DOWN — nothing will start` red, plus nerdctl
   versions when up. Source: `GET /api/status`. No numbers here.
2. **My apps** — one card per registered project (source:
   `GET /api/projects`). Each card shows, in this order:
   - Project name (large) + status badge: **LIVE** (green, health probe
     passed) / **RUNNING** (amber, container up, health not live or not
     declared) / **STOPPED** (grey) / **ERROR** (red, container exited
     non-zero — from `/api/issues` kind `container-failed`).
   - One line of plain words: e.g. "Running — answering on port 3000"
     or "Stopped — last run exited 1, see Logs".
   - Three big buttons (min 48 px tall, full-width row): **Start**,
     **Stop**, **Restart**. Only the buttons that make sense are enabled
     (Start disabled while running; Stop/Restart disabled while stopped).
     Each tap: button shows "Starting…" / "Stopping…" until its job
     finishes (`GET /api/jobs/:id` poll, then re-load), then the card
     updates. A failed job shows the last line of the job log on the card
     in plain words — never a bare "failed".
   - **Logs** button (one tap → log view for that container, last 200
     lines, large readable font, auto-scroll to bottom).
   - **Open app** link, only when the project publishes a port and the
     health probe is live: URL built from `location.hostname` + the
     published host port (the phone reaches the laptop over the tailnet;
     `127.0.0.1` would point at the phone — never use it in a link).
3. **Launch an app** (desktop apps) — the launcher widget (§2.6). Lists
   `GET /api/launcher/apps`. Each launchable app: name + big **Launch**
   button. After a tap: "Launching… the window opens on the laptop
   screen, not here." When the job finishes: a **"I saw the window"**
   button (posts to `/api/launcher/:project/seen`). Before Phase 2/3 the
   whole section shows one honest line: "Desktop apps are not ready yet
   — Phase 2/3 hasn't landed." — never an empty list, never a dead button.
4. **Resources** — three glanceable numbers (source `GET /api/status`):
   Disk % used + free GB, RAM available, Dashboard RAM (with the <100 MB
   target shown). No charts, no history graph in v1 — the disk trend
   from PLAN §11b.1 is a later addition, not a v1 requirement.
5. **Problems** — high-severity issues only, in plain words (source
   `GET /api/issues`, filter `severity === "high"`). Each: title + one
   line of what to do ("Engine is down — start it from the laptop" —
   the GUI cannot start the engine itself; it says so). If none: "No
   problems." Medium/low issues live in Advanced → Issues only.
6. **Running jobs** — only jobs with status `queued` or `running`
   (source `GET /api/jobs`), each with its live log link. Finished jobs
   are not listed here — they are in Advanced → Live logs.
- Simple view has **no tables, no YAML, no config forms, no version
  numbers, no prune buttons**. Polling: `GET /api/status` + project
  list every 10 s while Simple is visible (same interval as today);
  no polling while the tab is hidden (`document.visibilitychange`
  pauses the timer — the laptop has 2 cores and the tailnet is metered
  attention, not free).

### 3.3 Advanced view (dev) — the existing five tabs + one new tab

The existing five tabs keep their names, order and behaviour
(Analysis, Configuration, Maintenance, Live logs, Issues). What changes
per tab is listed below; anything not listed is unchanged.

1. **Analysis** (unchanged, plus two additions):
   - Per-project row gains a **Stats** link → one-shot
     `GET /api/containers/:name/stats` shown inline (CPU %, RAM used /
     limit, PIDs). Refreshes with the 10 s analysis poll, only while the
     tab is open.
   - The sandbox line per project now shows **declared vs effective
     network** (e.g. `declared internal-only → effective host (laptop
     default #31)`), and the "not enforceable on VM" note stays.
2. **Configuration** — the raw YAML editor stays (top), and a structured
   form is added below it, per project (source:
   `GET /api/projects/:name/config/fields`, writes via §2.3):
   - Sandbox: Memory (MB, number), CPU (number, step 0.1), Max
     processes, Disk limit MB (empty = unset), Network (select:
     none / internal-only / full — with the effective-network note
     underneath), Read-only rootfs (checkbox), Cap drop (comma-separated
     text → string list).
   - Restart policy: **rendered disabled** with the text "Restart policy
     is decided (#32) but prun does not implement it yet — no control
     until then." (BLOCKED-1.) The control exists in the markup so the
     backend change is a one-line un-hide, but it must not be usable.
   - Display / GPU: **rendered disabled** with "Phase 2 — prun does not
     accept these keys yet." (BLOCKED-2.) Same one-line un-hide rule.
   - Runtime: language (select node/rust/python/go/jdk), version (text),
     image (text, empty = default tag).
   - Commands: run / build / install command (text inputs).
   - Ports editor: rows of container port / host port / protocol /
     publish, add-row + remove-row, saved via
     `POST /api/projects/:name/config/ports`.
   - Services editor: rows of name / image / volumes / env_file, saved
     via `POST /api/projects/:name/config/services`.
   - Env: env_file path (text, via `POST /api/projects/:name/env/file`)
     + key list from `GET /api/projects/:name/env` (names only) with
     add-key (key + value inputs; value field is `type="password"` with
     a show toggle, and is cleared after save) and remove-key buttons.
     The form states once: "Values are never shown back — not even to
     you. Edit a value by re-adding its key."
   - A note under every save button: "Saving rewrites polymath.yaml —
     comments and hand formatting in the file are lost." (Already true
     today; the GUI must say it.)
   - Project register/unregister (advanced-only): a small form at the
     bottom (name + folder + pilot) posting to `POST /api/projects`, and
     an Unregister button per project (confirm once; blocked with 409
     while its containers run).
3. **Maintenance** — unchanged, plus:
   - Images table gains **Remove** per image (confirm once → job
     `image-remove`). Rebuild buttons stay node-only until the backend
     reports a language `buildable` (§2.8).
   - Containers table gains **Exec** per container (prompt for a command
     — argv split on spaces, no shell — → job `container-exec`, output
     in Live logs) and **Stats** (same inline stats as Analysis).
   - Volumes table gains **Remove** per volume (confirm once → job
     `volume-remove`). Prune button stays (job `volume-prune`).
   - Networks stay read-only (prun manages them; no create/remove in
     the GUI — §2.8 rationale).
4. **Live logs** — unchanged (job list + SSE job stream + container log
   stream), plus an **Engine log** section: `GET /api/engine/log` +
   stream toggle (`GET /api/engine/log/stream`).
5. **Issues** — unchanged (all severities + action log).
6. **System** (NEW tab) — global / advanced system preferences:
   - Engine (read-only): nerdctl binary path, namespace, adapter,
     client/server versions (from `GET /api/status` + `GET /api/global`
     `engine`).
   - Storage (read-only): projects dir, state dir, polymath home.
   - Dashboard (read-only): port, host, live RSS + <100 MB target.
   - Sandbox defaults (editable): the full `sandbox_defaults` form —
     same fields as the per-project sandbox form, saved via
     `POST /api/global`.
   - Prune policy (editable): `prune_days` + a **Prune now** button
     (confirm once → `POST /api/system/prune`).
   - Registry (read-only line): "Image transfer: tar over tailnet (no
     registry — future scope #15)."
   - Proxy (editable, record-only): http_proxy / https_proxy / no_proxy
     with the "applies on engine + dashboard restart" note (§2.7).
   - Logging level (editable): select info/debug/error, "applies on
     dashboard restart" note.
   - Every editable System field that only applies on restart carries
     its note next to the save button — the GUI never implies a live
     reload it cannot do.

### 3.4 Shared UI rules (both views)

- **Touch-first, phone-first:** min touch target 48×48 px (Android
  guidance; the larger of the two platform minimums), 8 px between
  adjacent targets, body text ≥ 16 px, form inputs ≥ 16 px (stops iOS
  Safari auto-zoom on focus), no horizontal scrolling at 320 CSS px,
  destructive buttons never placed where a resting thumb lands
  (bottom-centre is for Start, not for Remove).
- **One primary action per card.** A card never shows five equal buttons;
  the main verb is `.primary`, the rest are quiet.
- **Every async action shows its state on the button itself**
  ("Starting…", "Stopping…", "Saving…") and its result where the user
  is looking (on the card / under the form) — never only in a toast
  that disappears, never only in another tab.
- **Plain words for state.** Statuses are LIVE / RUNNING / STOPPED /
  ERROR with one line explaining what that means and what to do next.
  Raw nerdctl status strings (`Up 3 hours`, `Exited (1)`) are shown in
  Advanced only, next to the plain words — never as the only signal.
- **Confirm-once pattern** (unchanged): stop/remove/prune/clean/exec on
  a live thing asks once with the exact target named; the confirm
  dialogue states what is lost ("the container is removed; its volumes
  are kept" / "the volume and its data are gone").
- **No navigation that loses work:** switching Simple ↔ Advanced never
  discards a half-filled form; switching tabs keeps the YAML text in the
  editor (it already does — the textarea is not reloaded on tab switch
  unless the project selector changes).

## 4. FILE BOUNDARY + static file layout

### 4.1 The boundary (stated explicitly — both agents follow it)

- **Backend owns `dashboard/server.mjs` ONLY.** It never writes, edits
  or reformats anything under `dashboard/public/`.
- **Frontend owns `dashboard/public/*` ONLY.** It never writes, edits or
  reformats `dashboard/server.mjs`, `dashboard/state/*` (state is
  written by the server at runtime, not by the frontend agent), or any
  file outside `dashboard/public/`.
- The contract between them is §2 of this doc. If a route in §2 is
  missing or behaves differently, the frontend reports it against this
  doc — it does not work around it by editing the server, and the
  backend does not "fix" the frontend to match a different route.
- `dashboard/README.md` is updated by the backend agent when routes
  change (it documents the API table); the frontend agent updates
  nothing in it — the README's frontend description (views, files) is
  owned by whoever changes that side, and the change is recorded in the
  same review.
- `docs/gui-design.md` (this file) is owned by the design — neither
  implementation agent edits it. If implementation finds a mistake here,
  it is reported back to the operator/MASTER for a design amendment, not
  silently fixed in code.
- Review gate (#25) applies to both agents separately: backend work is
  verified on disk (routes answer as §2 says, with real engine calls),
  frontend work is verified in a real phone browser over the tailnet.
  Neither marks its part complete until its own verification passes.

### 4.2 Static route generalization (BACKEND task — stated here so the frontend can add files freely)

Today the route condition at server.mjs ~line 687 whitelists exactly
`/`, `/index.html`, `/app.js`, `/style.css`. That whitelist must go.
Replace it with:

```
if (method === 'GET' && !p.startsWith('/api/')) return serveStatic(req, res, p);
```

`serveStatic` already does the safe path check (rejects `..`, rejects
absolute paths, requires the resolved file to start with `PUBLIC_DIR`) —
keep that check exactly as it is; the change is only the route
condition, not the guard. Extend the `MIME` map with:
`.ico: 'image/x-icon'`, `.woff2: 'font/woff2'`, `.map:
'application/json'` (source maps are not shipped in v1 — the entry
stays for later), and keep `.html/.js/.css/.json/.svg/.png`.
Add `Cache-Control: no-store` on `.html` responses (the shell must never
be a stale cached copy after a deploy) and `Cache-Control: public,
max-age=3600` on `.js`/`.css` (they are content-hashed by filename only
if the frontend ever adds hashing — v1 filenames are fixed, so 3600 s
is the ceiling; a deploy that changes JS must also bump a query string
or the user hard-refreshes — documented, not solved, in v1).
Unknown paths under `public/` stay 404 `{ok: false, error: "not found"}`;
`/api/*` paths that match nothing stay 404 the same way.

### 4.3 Exact static file layout under `dashboard/public/`

| File | Owns | Notes |
|---|---|---|
| `index.html` | Shell only: header (title, engine line, Simple/Advanced switch), nav (the six Advanced tabs), the Simple view container, the six Advanced view containers, footer. No inline JS except the `<script src>` tags at the end. No inline CSS except nothing — all styling in `style.css`. | Loads scripts in this order: `app.js`, `simple.js`, `advanced.js`, `launcher.js`. |
| `style.css` | All styling (existing rules kept). Add: `.mode-switch` (segmented control), `.app-card` (Simple project card), `.status-badge` (live/running/stopped/error), `.btn-big` (min-height 48 px), `.launcher` section, `.stats-inline`, disabled-control note style, System tab form styles. | Dark theme kept. No framework, no webfont, no external asset. |
| `app.js` | Shared core + Advanced views (the five existing tabs). Owns: `api()` helper, `esc()`, `fmtBytes()`, tab switching, engine line, Analysis / Configuration (raw YAML editor) / Maintenance / Live logs / Issues loaders, job + container-log SSE, auto-refresh timers, the action-log table. | The existing file is split, not rewritten: Simple-view code moves OUT into `simple.js`; Advanced-only structured-form code moves OUT into `advanced.js`. Shared helpers stay here and are exposed on `window.PM` (see below). |
| `simple.js` | Simple view only. Owns: rendering the app cards, Start/Stop/Restart button state machine (disable while its job runs, poll the job, re-load the card), Logs one-tap view, Open-app link builder (`location.hostname` + port), Resources numbers, Problems (high issues only), Running-jobs list, 10 s poll while visible + pause on `visibilitychange`. | Never touches the YAML editor or any Advanced tab. |
| `advanced.js` | Advanced-only structured forms. Owns: the per-project structured config form (sandbox / runtime / commands / ports editor / services editor / env keys), the System tab (sandbox defaults, prune, proxy, log level), project register/unregister forms, Exec prompt, per-image/per-volume Remove buttons, inline Stats rendering. | Reads `GET /api/projects/:name/config/fields`; writes via §2.3/§2.4/§2.7. Renders the restart + display/GPU controls disabled with their reason strings (BLOCKED-1/2) — the strings come from this design doc, hardcoded in the frontend, until the backend reports `restart_supported: true` / Phase 2 fields. |
| `launcher.js` | Launcher widget, used by BOTH views (Simple §3.2.3 and Advanced → Maintenance, same widget). Owns: `GET /api/launcher/apps` list, Launch button + "window opens on the laptop" messaging, job-finish → "I saw the window" button → `POST /api/launcher/:project/seen`, and the pre-Phase 2/3 honest "not ready yet" state. | If `GET /api/launcher/apps` 409s, the widget shows the 409 `detail` string verbatim — it never invents its own reason. |

- **No build step, no modules, no bundler.** Plain `<script>` tags in
  the order above. Shared state lives on one global namespace object,
  `window.PM = {api, esc, fmtBytes, loadView, …}` — created in `app.js`,
  extended by the other files. No file reads another file's internals
  except through `window.PM`.
- **No new file may be added without a row in the table above** (design
  amendment first). The backend's generalized static route (§4.2) makes
  adding files possible; this rule makes it deliberate.
- File size budget: the whole `public/` stays under 150 KB uncompressed
  (today: index.html ~5 KB, app.js ~20 KB, style.css ~4 KB). If a file
  passes 30 KB, it is split — a 600-line single file is how the current
  `app.js` became hard to change.

## 5. Patterns to USE and patterns to AVOID (from research, 2026-12-25)

Sources: Portainer (technical architecture + CE behaviour), Dockge,
Yacht, Lazydocker, Docker Desktop, Dockpeek (XDA), CasaOS/Synology
Container Manager criticism, mobile-first admin UI guidance (48 px
targets, thumb zones, 16 px inputs, progressive disclosure). Every
pattern below is judged against OUR constraints (stdlib-only, <100 MB,
tailnet-only, one owner, phone-first), not against the tools' own goals.

### 5.1 USE

- **Dockge — config stays as plain files on disk.** Our `polymath.yaml`
  is the source of truth; the GUI edits the file, the CLI reads the
  same file. *Why: no second store to drift, no lock-in, `prun` and the
  GUI can never disagree about a project.*
- **Portainer — every GUI action mirrors a REST API call.** The GUI is
  a thin client over §2; nothing is GUI-only. *Why: the same API serves
  the phone, the laptop, and any future automation without a rewrite.*
- **Dockge + our job queue — long ops stream live logs (SSE).**
  *Why: on a phone over the tailnet, a spinner with no output reads as
  "hung"; a streaming log line proves work is happening.*
- **Lazydocker — one-glance state, one keypress to the common action.**
  *Why: the most-used actions (start/stop/logs) must be one tap, not
  three screens deep — this is the whole point of Simple view.*
- **Dockpeek (XDA user report) — logs one click away, large readable
  font.** *Why: logs are the first thing checked when something fails;
  burying them behind tabs is the most common complaint about every
  Docker UI reviewed.*
- **Portainer — per-resource screens (images / volumes / networks /
  containers separated).** *Why: mixing them into one page is how
  maintenance becomes a wall of tables; our Maintenance tab already
  does this — keep it.*
- **Mobile dashboard pattern — glanceable KPIs on top, progressive
  disclosure below, primary actions in the thumb zone (lower half /
  sticky bottom bar).** *Why: Shuvo's path is his phone, one-handed;
  a desktop table shrunk to 390 px is not a phone UI.*
- **Health is curl-verified, never asserted (existing rule, kept).**
  *Why: a started container is not a live one; every other dashboard
  that shows "running" as "working" teaches the owner to ignore it.*
- **Confirm-once for destructive actions (existing rule, kept).**
  *Why: one tap must never delete data; two taps (confirm + act) is the
  cheapest insurance on a touch screen.*

### 5.2 AVOID

- **Portainer — kitchen-sink scope (Kubernetes, multi-environment,
  RBAC/teams, stacks, GitOps, edge agents).** *Why: one owner, one
  8 GB laptop, one tailnet. Scope creep is how the dashboard itself
  becomes the load it was built to manage.*
- **Docker Desktop — Electron/heavy client, login walls, high idle RAM,
  slow UI.** *Why: violates the <100 MB target and the tailnet-only,
  owner-only model; a browser tab is the whole client.*
- **Yacht — template-driven one-click deploys (and unmaintained since
  2023).** *Why: templates hide what actually runs; our projects are
  explicit YAML, and a dead upstream is a liability, not a shortcut.*
- **Portainer CE — database-backed state (BoltDB) as the source of
  truth.** *Why: a DB is a second store that can drift from the YAML on
  disk; our state is JSON + the yaml file, nothing else.*
- **Watchtower-style auto-update / auto-restart-by-default.**
  *Why: decision #5, manual control first — nothing acts without a tap
  unless the owner opts a project in; the default restart is `no` (#32).*
- **WebSocket exec terminal as v1.** *Why: Node stdlib has no WebSocket
  server; hand-rolling the upgrade + framing for a first version is
  scope the design does not need — one-shot exec via jobs covers the
  real need (see §6 O-2).*
- **Polling faster than 10 s, or polling while hidden.**
  *Why: 2-core laptop + tailnet; 1 s polling burns CPU and attention
  for no new information — container state does not change that fast.*
- **VNC / browser desktop / screenshot streaming.** *Why: decision #33
  — native X11 only; streaming a desktop over the tailnet is the slow,
  heavy path the whole architecture plan exists to avoid.*
- **A second login/auth system.** *Why: the tailnet IS the boundary;
  a password form adds a secret to manage and a page to phish, and
  solves a problem this deployment does not have.*
- **Hiding disabled features.** *Why: a missing button teaches nothing;
  a disabled button with one line of reason ("prun does not implement
  this yet") teaches the owner the true state of the system.*

### 5.3 Build order (backend first, then frontend, per file boundary)

1. Backend: blemish fixes (§1) + static route generalization (§4.2) +
   new read routes (`config/fields`, `env`, `stats`, `engine/log`,
   `launcher/apps` read side, `versions.buildable`). Verify each with
   curl from the phone path (tailnet IP, not localhost).
2. Backend: new job types + mutating routes (§2.2–§2.8). Verify each
   with a real project (Hub first — pilot 1, already proven running).
3. Frontend: Simple view (`simple.js` + `launcher.js` + header switch)
   against the live backend. Verify from the phone: start/stop Hub,
   read logs, open the app link.
4. Frontend: Advanced structured forms + System tab (`advanced.js`).
   Verify: field edit round-trips into `polymath.yaml` and `prun
   config get` agrees with what the GUI wrote.
5. Review gate (#25) on the whole GUI from the phone, then PLAN.md
   marks Phase 4 complete. The launcher's live proof (native window
   seen) waits on Phase 2/3 and is verified in Phase 3/5, not here.

## 6. What could NOT be verified or decided — BLOCKED items and open questions

### BLOCKED (exact missing piece named; the GUI must not pretend these work)

- **BLOCKED-1 — `sandbox.restart` not implemented in prun.**
  Decision #32 says prun supports it; `prun/src/config.rs` and
  `prun/src/engine.rs` contain no restart field and emit no `--restart`
  flag (grep, 2026-12-25). The GUI exposes NO restart-policy control
  until a prun change lands `sandbox.restart` in config.rs (values
  `no` / `always` / `unless-stopped` / `on-failure` / `on-failure:N`,
  default `no`, applied in run-detached + service only, never test/
  build) and the backend adds it to the §2.3 field list. Owner of the
  unblock: runner-builder (prun), then dashboard-backend.
- **BLOCKED-2 — Phase 2 prun fields not implemented.**
  `display: x11`, `gpu`, `cpuset`, `volumes`, `tmpfs` exist only in the
  architecture plan (§3 Phase 2). They are not in `prun/src/config.rs`.
  Until they land, the launcher routes return 409 (§2.6) and the
  display/GPU controls render disabled (§3.3.2). Owner: Phase 2.
- **BLOCKED-3 — No desktop-app fixture exists.**
  `examples/` holds only `fb-cli` and `podconnect-hub`; there is no
  `examples/desktop-app/polymath.yaml` and no app image (Firefox or
  other). The launcher has nothing to launch until Phase 3 builds and
  proves one on the real XFCE desktop. Owner: Phase 3.
- **BLOCKED-4 — `/dev/dri` GPU passthrough is unprobed.**
  The architecture plan (§6) requires a real probe on the laptop (does
  the render node exist, does a container see it). The GUI's GPU toggle
  must stay disabled until that probe passes — a toggle for hardware
  that is not there is a lie, not a feature.

### Open questions — need Shuvo's call (do not guess)

- **O-1 — Who is Simple view for, exactly?** The design assumes it is
  Shuvo himself on his phone. If anyone else (family, a collaborator)
  will ever tap it, the "no login, tailnet is the boundary" rule needs
  revisiting — that is a decision, not a field.
- **O-2 — Interactive exec (live terminal in the browser)?**
  Designed as one-shot exec via jobs (§2.8). A live TTY needs a
  WebSocket (stdlib has no WS server) or a different transport. Is
  one-shot enough, or is a terminal a requirement? If yes, it is a
  separate design pass, not a v1 addition.
- **O-3 — Env values in the browser?** Designed as keys-only listing +
  single-key write, values never returned (§2.4). Is that enough, or
  does he want masked value editing (show `••••`, re-type to change)
  or full value display? Full display is a deliberate weakening of the
  no-secrets-in-the-dashboard rule — his call, not the agent's.
- **O-4 — Proxy: record-only, or wired into the start scripts?**
  §2.7 stores proxy in `global.json` and applies it on restart — but
  only if the engine/dashboard start scripts are changed to read it.
  Should the backend wire that in this pass, or does proxy stay a
  host-env concern (set where the process starts) and the GUI field
  gets dropped?
- **O-5 — Storage paths / port editable in the GUI?** Designed as
  display-only (§2.7) because they are process env. If he wants them
  editable, that is a start-script + restart design, not a form field.
- **O-6 — Volume resize?** nerdctl has no volume resize; the design
  offers prune + remove only. If he needs resize, say so — the answer
  is a new mechanism (recreate + copy), not a button on the current
  one.
- **O-7 — `polymath.test.yaml` editing in the GUI?** Designed as
  run-only (§2.2 `project-test`). Should the Advanced view edit the
  test file too (same validate-first pattern as the main yaml), or does
  the test file stay editor-only?
- **O-8 — Disk trend / history graph?** PLAN §11b.1 asks for a disk
  trend; v1 shows current numbers only (§3.2.4). Is a trend (daily
  snapshots in state, tiny sparkline) wanted in this pass, or later?
- **O-9 — "Open app" link target.** Designed as `location.hostname` +
  published port (§3.2.2). If a project is reached through the laptop
  mini-server reverse proxy instead (`/hub/`, `/pitch/` pattern),
  the link builder needs a per-project `public_url` — is that a field
  to add to the project registry, or is tailnet-IP + port the only
  path?
- **O-10 — Should Simple view show medium issues too?** Designed as
  high-only (§3.2.5); medium/low live in Advanced → Issues. If he
  wants mediums on the Simple screen, that is a one-line change — but
  it is his line to call, because it decides what "no problems" means.

### Could not verify (research limits — stated, not filled in)

- **Portainer/Dockge internals were verified from their public docs and
  comparisons, not by running them.** No Portainer/Dockge instance was
  installed or run on this VM (that would be new software for a design
  task, and the design does not depend on their internals — only on the
  patterns in §5, which are documented behaviour).
- **Phone rendering was not tested.** The 48 px / 16 px / no-horizontal-
  scroll rules come from Android/iOS guidance and mobile-admin writeups,
  not from a device test. The frontend verification step (§5.3.3,
  §7) is a real phone check — if the phone disagrees with the guidance,
  the phone wins.
- **The laptop adapter's effective-network mapping for `full` → bridge**
  could not be verified from the VM (the VM adapter returns host for
  every policy; the laptop needs rootlesskit + slirp4netns for bridge,
  not bundled). The GUI shows `full (bridge unavailable on this host)`
  when the laptop reports no bridge — that string is conditional on a
  backend check that does not exist yet (backend task: detect bridge
  availability and report it in `effective_network`).

## 7. Verification checklist (for the implementing agents — not a claim)

Backend passes when, from the phone over the tailnet (not localhost):
- [ ] Every route in §2.1 answers as before (no regression — the static
  generalization did not break `/`, `/app.js`, `/style.css`).
- [ ] Every new route in §2.2–§2.8 answers with the exact response shape
  in this doc, against the real engine (Hub run/stop/restart/test/build
  via jobs; a bad config field is rejected with the exact message and
  nothing is written; an env value is never returned by any route).
- [ ] The three blemishes (§1) are fixed: `/api/status`
  `containerd_running` true when the engine is up, `df` works inside
  the container, Hub folder path correct.
- [ ] A request from outside `100.64.0.0/10` + loopback still gets 403
  on a new route (spot-check `POST /api/projects/:name/run`).
- [ ] Dashboard RSS stays < 100 MB while idle and while streaming one
  log view.
Frontend passes when, from the phone over the tailnet:
- [ ] Simple is the default; the switch works instantly; the choice
  persists across reloads.
- [ ] Hub Start → card goes RUNNING then LIVE (curl-verified), Stop →
  STOPPED, Restart → LIVE again; a failed job shows its last log line
  on the card in plain words.
- [ ] Logs open in one tap, readable font, auto-scrolled.
- [ ] "Open app" opens the Hub on the phone (tailnet hostname, not
  `127.0.0.1`).
- [ ] A field edit in Advanced round-trips: `prun config get <key>`
  on the laptop agrees with what the GUI wrote; a bad value is
  rejected and the yaml is untouched.
- [ ] No horizontal scrolling at 320 CSS px; all primary buttons ≥
  48 px; inputs do not trigger iOS auto-zoom.
- [ ] The launcher section shows the honest "not ready yet" state
  (pre-Phase 2/3) — no dead buttons, no empty list.
- [ ] No file outside `dashboard/public/` was touched by the frontend
  agent; no file outside `dashboard/server.mjs` (+ README table) was
  touched by the backend agent.

## Appendix — route index (new routes only)

| Route | § |
|---|---|
| `POST /api/projects/:name/run` | 2.2 |
| `POST /api/projects/:name/stop` | 2.2 |
| `POST /api/projects/:name/restart` | 2.2 |
| `POST /api/projects/:name/build` | 2.2 |
| `POST /api/projects/:name/test` | 2.2 |
| `POST /api/projects/:name/clean` | 2.2 |
| `POST /api/projects` | 2.2 |
| `DELETE /api/projects/:name` | 2.2 |
| `POST /api/projects/:name/config/field` | 2.3 |
| `GET /api/projects/:name/config/fields` | 2.3 |
| `POST /api/projects/:name/config/ports` | 2.3 |
| `POST /api/projects/:name/config/services` | 2.3 |
| `GET /api/projects/:name/env` | 2.4 |
| `POST /api/projects/:name/env/file` | 2.4 |
| `POST /api/projects/:name/env/key` | 2.4 |
| `DELETE /api/projects/:name/env/key/:key` | 2.4 |
| `GET /api/containers/:name/stats` | 2.5 |
| `GET /api/launcher/apps` | 2.6 |
| `POST /api/launcher/:project/run` | 2.6 |
| `POST /api/launcher/:project/seen` | 2.6 |
| `POST /api/system/prune` | 2.7 |
| `GET /api/engine/log?tail=N` | 2.7 |
| `GET /api/engine/log/stream` | 2.7 |
| `POST /api/containers/:name/exec` | 2.8 |
| `POST /api/images/:ref/remove` | 2.8 |
| `POST /api/volumes/:name/remove` | 2.8 |
| `GET /api/global` (extended), `POST /api/global` (extended), `GET /api/versions` (+`buildable`) | 2.7, 2.8 |
