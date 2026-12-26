# Package Install — Phase 0 + Phase 1 Report

Status: Phase 0 + Phase 1 COMPLETE and INDEPENDENTLY VERIFIED (2026-12-25).
Review gate #25: NOT activated, PLAN.md NOT marked — that decision is for
the MASTER review. Worked on the VM only (decision #45). Phases 2–5 NOT
started. This report merges the three worker agents (Phase 0, Phase 1 prep,
Phase 1 completion) plus an independent verification pass that re-ran the
checks on disk.

## 0. Verdict

- **Phase 0 — PASS.** The base is fixed properly and apt works through the
  proxy.
- **Phase 1 — PASS.** One real CLI package (`neofetch`) is installed at
  image-build time and runs in a container, printing its real output.
- Nothing was activated and nothing was marked complete. `~/bin/prun` is
  untouched; the dashboard was not touched.

## 1. Phase 0 — Prerequisites (base fix + apt probe + proxy check)

### 1a. Old-base probe (exact errors)

Image `polymath/runtime:base-bookworm` **before the fix** (id
`f959f05a94c6`, hand-stripped minbase):

- `/var/lib/dpkg/status`: **MISSING**.
- `/etc/apt/sources.list`: **MISSING**; `/etc/apt/sources.list.d/` empty.
- As the image's default user `polymath`: **every** binary fails —
  `sh: 1: apt-get: Permission denied`, `sh: 1: ls: Permission denied`,
  exit **126**.
- As root: `apt-get update` exits **0 vacuously**, printing only
  `Reading package lists...` — no sources, nothing fetched. `dpkg -l`
  prints nothing; `apt-cache policy` shows only `Package files:` with
  no entries. Apt was functionally dead: no package could ever be
  installed.

### 1b. Fix — stock `debian:bookworm-slim`, fetched via `ctr`

- `ctr --namespace moby images pull docker.io/library/debian:bookworm-slim`
  → exit **0** (layers already in local content; index re-verified
  against the registry in 2.8 s). `nerdctl pull` was not used (it is
  broken on this VM).
- Verified inside the pulled image: `/var/lib/dpkg/status` **EXISTS**
  (1,987 lines), `dpkg -l` lists real packages (apt 2.6.2,
  base-files 12.4+deb12u15, …). Apt sources exist as
  `/etc/apt/sources.list.d/debian.sources` (deb822 format — no legacy
  `sources.list`, normal for bookworm-slim).
- Retagged: `nerdctl --namespace moby tag
  docker.io/library/debian:bookworm-slim polymath/runtime:base-bookworm`
  → exit **0**.
- **New base id: `8fc23199a669`** (nerdctl short ID); image config ID
  `sha256:362aa3ebc3336239c844bb33a137240ce164844f65d8eb37d07be8a4e5618482`;
  index digest
  `sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c`.
  The old `f959f05a94c6` is now untagged (its layers remain on disk,
  harmless).
- Verification also confirmed the same id is listed for
  `debian:bookworm-slim` and `polymath/runtime:base-bookworm` — stock
  slim, not the old hand-stripped image.
- Reproducibility note written:
  `images/base/BASE-SOURCE.md` (what the base is now, the exact
  fetch/tag commands, the new digests, verification results). The old
  minbase leftovers (`images/base/rootfs*`, `Dockerfile.base`,
  `packages.txt`) remain on disk for history only and must not be used
  to rebuild the base.

### 1c. Proxy check (new base)

Probe container with `-e HTTP_PROXY -e HTTPS_PROXY -e ALL_PROXY`
(passed by reference, values never printed or written anywhere):

- `dpkg -l | head` → exit **0**.
- `apt-get update` → exit **0**, tail:
  ```
  Get:4 http://deb.debian.org/debian bookworm/main amd64 Packages [8790 kB]
  Get:5 http://deb.debian.org/debian bookworm-updates/main amd64 Packages [6924 B]
  Get:6 http://deb.debian.org/debian-security bookworm-security/main amd64 Packages [388 kB]
  Fetched 9427 kB in 5s (1753 kB/s)
  Reading package lists...
  ```
- A second clean confirmation run also exited **0** (9,427 kB in 4 s).
- **Phase 0 done criterion met:** a probe container from the new base
  runs `apt-get update` and exits 0.

## 2. Phase 1 — CLI proof (neofetch)

### 2a. Prun build-path decision: EXTEND `prun build` (minimal)

**Decision: add `prun build --app`, not `nerdctl build` directly.** Why:
`prun build` (non-`--runtime-only`) never builds an image — it runs
install+build commands *inside* an existing runtime image. Only
`prun build --runtime-only` shells out to `nerdctl build`, on
`images/<lang>/Dockerfile` with toolchain build args. An app-image build
is the same shape minus the toolchain pins, plus proxy build args — so
the existing pattern was reused rather than leaving the build as an
ad-hoc shell command outside prun. The plan's Phase 1 step 1 also
explicitly requires this prun primitive, and `prun --dry-run` must show
the build argv, which only works if prun owns the invocation.

Changes (in `prun/src/`):

- `cli.rs`: `BuildArgs.app` flag.
- `main.rs`: `cmd_build_app` — tag from `runtime.image` in
  polymath.yaml (exit 3 if absent), Dockerfile must exist in the
  project dir, `--dry-run` prints the argv with proxy values masked.
- `engine.rs`: `app_build_argv()` (pure argv builder) +
  `proxy_build_args()` (BuildKit predefined proxy args —
  `http_proxy`/`https_proxy`/`no_proxy`, both cases — taken from host
  env by reference, only vars actually set) + `mask_proxy_values()`
  (renders any proxy value as `KEY=***` in dry-run output).
- `config.rs`: added `sandbox.restart` (decision #32) because the yaml
  must carry `restart: "no"` and the schema rejects unknown fields —
  default `"no"`, validated to `no | unless-stopped | always |
  on-failure`, wired into `config get/set`. In `run_argv`, a non-`"no"`
  policy replaces `--rm` with `--restart <policy>` (they conflict in
  nerdctl, like docker); `"no"` keeps current `--rm` behaviour.
- `prun/README.md` updated (usage line + `build --app` and
  `sandbox.restart` notes).

### 2b. The proxy failure, and the real fix (rule #29)

The first `prun build --app` failed identically twice: apt
`Connection failed [IP: 198.18.200.225 3128]`,
`E: Unable to locate package neofetch`, exit 100. Root cause,
established by elimination:

- The egress-proxy hostname resolves via DNS to a rotating 198.18.x.x
  address that is dead from this VM (e.g. 198.18.200.225,
  198.18.208.85 — curl/node to it: timeout/ECONNRESET).
- Host `/etc/hosts` (static, authoritative) maps the proxy hostname to
  the veth gateway `198.19.0.1` — and that address works (host curl →
  200, node in a run container → 200).
- `nerdctl run` containers **inherit** the host `/etc/hosts` mapping,
  but **BuildKit exec containers do not** — so apt inside the build
  resolved the hostname via DNS to the dead address.
- Ruled out: stale credential (stable within an exec), MTU (node
  timeout on small and large responses alike), URL-encoding (computed
  Basic token hash identical host vs container), no_proxy (does not
  contain the hosts), direct egress (blocked by design).

**Fix in prun (`prun/src/engine.rs`) — the real fix:**
`egress_proxy_add_host()` parses `/etc/hosts` at build time and
`app_build_argv()` now adds
`--add-host hatch-egress-proxy:198.19.0.1` when the mapping exists
(naturally None on the laptop, where `/etc/hosts` lacks it — no adapter
check needed). The IP is derived at build time, not hardcoded;
IPv6-only mapping → None (IPv4 preferred). Verified on disk by the
independent pass: `egress_proxy_add_host()` at lines 717–720,
`egress_proxy_add_host_with()` at 699–715, wired into `app_build_argv`
(line 783); `prun build --app --dry-run` (exit 0) shows the
`--add-host` flag with proxy values masked.

**Second prun change — redundant but harmless:** `--network host
--allow network.host` added to `app_build_argv` (VM adapter only). The
buildkitd log proves every RUN step already enables `HostNetworking`
and build execs already run in the host netns; the flag changes
nothing. Left in place.

**Tests:** `cargo test --offline` → **45/45** (30 unit + 15
integration, 0 failed; 2 pre-existing dead-code warnings, not from
this change). The independent verification re-ran the suite and got
the same **45/45, 0 failed**. Release binary rebuilt:
`prun/target/release/prun`, **2,075,296 bytes**. (The new binary lives
only there; `~/bin/prun` is untouched — review gate #25.)

**Dry-run proof (exit 0):** `prun --project apps/neofetch build --app
--dry-run` prints the nerdctl build argv with proxy values masked.
`prun run --dry-run` resolves image `polymath/apps/neofetch:1`,
container `neofetch-run`, command `neofetch`, `--rm` present.
`prun status` resolves the project, image: missing (expected — before
the build). `prun config get runtime.image` →
`polymath/apps/neofetch:1`; `config get sandbox.restart` → `no`.

### 2c. Package choice: neofetch (not htop)

neofetch is non-interactive — it prints real system info and exits —
while htop is interactive and needs a TTY, so it cannot prove anything
in a non-TTY container run.

### 2d. Files created (exact paths)

- `apps/neofetch/polymath.yaml` — `project: neofetch`,
  `runtime.language: node` (schema requires a language; comment in the
  file explains the image pin IS the resolution and the language only
  picks the unused dep-volume path), `runtime.image:
  polymath/apps/neofetch:1`, `run.command: "neofetch"`, sandbox
  defaults incl. `restart: "no"` (quoted — unquoted `no` is boolean
  false to YAML 1.1 parsers).
- `apps/neofetch/Dockerfile` — `FROM polymath/runtime:base-bookworm`,
  `apt-get update && apt-get install -y neofetch && apt-get clean &&
  rm -rf /var/lib/apt/lists/*`. No proxy value in the file, no `ENV`
  proxy.
- Evidence appended to `docs/evidence.md` by the prep agent
  ("Package-install Phase 1 — base gate FAILS, prun --app built").

### 2e. Base-gate lesson (recorded by the prep agent)

The prep agent's base gate **FAILED** at first — not because the base
was unfixable, but because of timing: when it probed, Phase 0 had
pulled stock `debian:bookworm-slim` (`8fc23199a669`) but had **not yet
retagged** it as the base, so the base was still `f959f05a94c6`. It
stopped there per its brief and did not build on the broken base; the
coordinator re-dispatched the build once the retag landed.

The trap it found: `apt-get update` exits **0 vacuously** on the
broken base — with zero sources configured it trivially succeeds and
fetches nothing. A bare exit-0 check is a false pass; the gate must
also show sources/lists. The completion agent's gate checked all of:
`/var/lib/dpkg/status` exists, apt sources exist, `apt-cache policy
neofetch` returns a candidate, AND `apt-get update` exits 0. All
passed. (Nuance from verification: `apt-cache policy neofetch` shows
the candidate only **after** `apt-get update` — a fresh base container
ships with empty lists.)

### 2f. Build — SUCCEEDED

`./prun/target/release/prun --project apps/neofetch build --app` →
**BUILD EXIT: 0** (~261 s wall).

- **Image:** `polymath/apps/neofetch:1`, id **`24eba95a7bac`** at build
  time, 525 MB on disk (115 MB compressed).
- **Manifest:**
  `sha256:24eba95a7bacbd19034c6bbe44f031eb9421b689cd970dc995d71feeca75a2b5`
- **Config:**
  `sha256:0955bc3c2c37fdd727a8513bd6fe436d269b578c0f2ca180b4e14fc40b47e3b1`
- Build: apt fetched 9427 kB, installed **158 packages** (71.4 MB
  archives, 254 MB disk), neofetch 7.1.0-4. RUN step DONE 196.8 s
  (build-internal clock); export 15.8 s, unpack 43.4 s. Debconf
  frontend / `invoke-rc.d` warnings are harmless container noise.

### 2g. Run — SUCCEEDED, real neofetch output

`./prun/target/release/prun --project apps/neofetch run` → **RUN
EXIT: 0** (~80 s wall). Full output (ANSI colour codes stripped; the
Debian ASCII logo rendered above the text):

```
       _,met$$$$$gg.
    ,g$$$$$$$$$$$$$$$P.
  ,g$$P"     """Y$$.".
 ,$$P'              `$$$.
',$$P       ,ggs.     `$$b:
`d$$'     ,$P"'   .    $$$
 $$P      d$'     ,    $$P
 $$:      $$.   -    ,d$$'
 $$;      Y$b._   _,d$P'
 Y$$.    `. `"Y$$$$P"'
 `$$b      "-.__
  `Y$$
   `Y$$.
     `$$b.
       `Y$$b.
          `"Y$b._
              `"""

root@htch-runtime
-----------------
OS: Debian GNU/Linux 12 (bookworm) x86_64
Host: cloud-hypervisor
Kernel: 7.0.0-58-generic
Uptime: 1 hour, 2 mins
Packages: 246 (dpkg)
Shell: bash 5.2.15
CPU: Intel Xeon Platinum 8321HC (4) @ 1.396GHz
Memory: 7151MiB / 7998MiB
```

Real system data (host kernel/CPU/memory as seen from the container),
Debian logo, correct hostname `htch-runtime` — the genuine neofetch
binary, not a stub.

### 2h. Probe of the built image — PASSED

- `command -v neofetch` → `/usr/bin/neofetch`, exit 0.
- `dpkg -l neofetch` → `ii  neofetch  7.1.0-4  all  Shows Linux System
  Information with Distribution Logo`, exit 0.
- `neofetch --version` → `Neofetch 7.1.0`, exit 0 in the completion
  agent's probe (the verification pass saw it print `Neofetch 7.1.0`
  but exit 1 inside the container — neofetch's own behaviour in this
  container, flagged, not smoothed over).

## 3. Independent verification (what was re-checked, and what it found)

The verification agent re-ran the checks with its own commands. All
claims PASS, with these nuances:

| Claim | Verdict |
|---|---|
| 1. BASE (Phase 0) | **PASS** (candidate only visible after `apt-get update`) |
| 2. APP IMAGE (Phase 1) | **PASS** (from-scratch rebuild yields a different image id) |
| 3. PRUN CHANGES ON DISK | **PASS** |
| 4. NOTHING ACTIVATED | **PASS** |
| 5. Notes (a)(b)(c) | **All three confirmed true** |

- **Base:** `8fc23199a669` confirmed; `/var/lib/dpkg/status` exists
  (77,131 bytes); sources file exists (443 bytes); `apt-get update`
  exit 0, fetched 9,427 kB.
- **App image:** at check start `polymath/apps/neofetch:1` =
  `24eba95a7bac` as claimed. A cached rebuild exited 0 and resolved
  to the identical manifest. A stronger `--no-cache` rebuild exited 0
  and re-executed the real `apt-get install` (~240 s) — but produced a
  **different image id, `818cff9addfd`** (layer timestamps differ).
  The tag now points to `818cff9addfd`; the old `24eba95a7bac` image
  is no longer present (replaced by the retag). The install mechanism
  is proven end to end; a from-scratch rebuild does not reproduce the
  same id.
- **Run from the rebuilt image:** exit 0, full real output captured
  (same Debian logo + system data; uptime 1 hour 16 mins, memory
  7391 MiB / 7998 MiB at that run).
- **Prun on disk:** `egress_proxy_add_host()` confirmed at
  `engine.rs:717–720`, `egress_proxy_add_host_with()` at 699–715,
  wired into `app_build_argv` (line 783). Release binary 2,075,296
  bytes, `--version` prints `prun 0.1.0`. `cargo test --offline`
  re-run: **45 passed, 0 failed — 30 unit + 15 integration**, exit 0.
  `apps/neofetch/` files confirmed with expected content; no proxy
  value in them (grep across `apps/neofetch/` returned nothing).
- **Nothing activated:** `~/bin/prun` still the old binary
  (2,059,120 bytes, `prun 0.1.0`). `PLAN.md`: **0 mentions** of
  `package-install` or `neofetch`. Dashboard untouched
  (`server.mjs` mtime 2026-12-25 07:32, before this build).
- **Plain `nerdctl run` (default networking) fails** on this VM
  (`SIOCSIFFLAGS: Operation not permitted`); all container probes
  needed `--network host`, which is also what prun uses.

## 4. What is NOT done (Phases 2–5)

- **Phase 2 — GUI app via X11** (`display: x11` in prun): not started.
  The live check is on Shuvo's laptop — he confirms the window appears
  on his screen; on the VM only the socket mount + DISPLAY can be
  verified (no screen to see).
- **Phase 3 — .deb file install** (`dpkg -i` + `apt-get install -f -y`):
  not started.
- **Phase 4 — GUI Install flow** (dashboard `POST /api/apps/install`,
  Install screen, My apps + Launch, starter catalog): not started.
- **Phase 5 — Polish + real-life test** (volumes, update, daily use):
  not started.
- The install paths §4c (linked source) and §4d (manual from a repo or
  a directory) from Shuvo's amendment are also not built yet — they
  belong to Phases 3–4.

## 5. Follow-ups (not blocking, recorded for later)

1. **The runtime-build path (`build --runtime-only`) may need the same
   `--add-host` treatment.** Confirmed by verification:
   `cmd_build_runtime` (`prun/src/main.rs:432`) builds its nerdctl argv
   directly with only the toolchain `--build-arg`s — it calls neither
   `proxy_build_args()` nor `egress_proxy_add_host()`. Only
   `app_build_argv` has the fix. Flag for a later phase; do not assume
   the runtime build works through the proxy.
2. **Leftover diagnostic images** in namespace `moby` (harmless):
   `nettest:bc-host`, `nettest:host`, `nettest:http`, `nettest:node`,
   `nettest:node2`, `nettest:node3`, `nettest:raw2`, `nettest:ua`.
   (8 images; the completion agent listed 7, verification found 8.)
3. **`prun run --dry-run` prints proxy values UNMASKED** — confirmed
   real and pre-existing. The build path masks them (`***`); the run
   path does not. The values are not reproduced in this report. Fix
   the run-path masking in a later phase.
4. **Image size:** 525 MB is large because neofetch's Depends pull in
   Recommends (imagemagick, ghostscript, fonts, dbus…). A future
   `--no-install-recommends` decision may be worth considering — not
   changed in this phase.
5. **Side mystery, not blocking:** node resolving the proxy hostname in
   a run container got a 407 (likely picked IPv6 first; curl to the
   same IPv6 gets 200). Mechanism unknown; the fix prefers IPv4,
   which works.
6. **`neofetch --version` exits 1** inside the container (prints the
   version string correctly). Neofetch's own behaviour; flagged.
7. **A from-scratch rebuild does not reproduce the image id**
   (`24eba95a7bac` → `818cff9addfd`). Layer timestamps differ. The tag
   is the stable reference, not the id.

## 6. What needs Shuvo (for the operator to raise)

- **Phase 2 live screen check on his laptop** — the GUI-app proof needs
  him to confirm a window appears on his screen (the VM has no screen).
- **Review-gate decision (#25)** — whether to activate the new prun
  binary (currently only in `prun/target/release/prun`, 2,075,296
  bytes; `~/bin/prun` still the old 2,059,120-byte binary) and mark
  Phase 0 + Phase 1 complete in PLAN.md. The evidence above is the
  basis for that call.
- **Whether to fix the `prun run --dry-run` proxy-value leak (#3 above)
  now or in a later phase** — it exposes the runtime credential in
  dry-run output.

## 7. Evidence index (files on disk)

- `images/base/BASE-SOURCE.md` — new base source + digests +
  verification.
- `apps/neofetch/polymath.yaml` + `apps/neofetch/Dockerfile` — the app
  project.
- `prun/src/engine.rs` — `app_build_argv()`, `proxy_build_args()`,
  `mask_proxy_values()`, `egress_proxy_add_host()` (+ `_with`).
- `prun/src/cli.rs`, `prun/src/main.rs`, `prun/src/config.rs` —
  `--app` flag, `cmd_build_app`, `sandbox.restart`.
- `prun/target/release/prun` — 2,075,296 bytes, `prun 0.1.0`, 45/45
  tests.
- `docs/evidence.md` — prep agent's entry ("Package-install Phase 1 —
  base gate FAILS, prun --app built").
- Images (namespace `moby`): `polymath/runtime:base-bookworm`
  `8fc23199a669`; `polymath/apps/neofetch:1` now `818cff9addfd`
  (was `24eba95a7bac` at first build; retagged by the verification
  rebuild — see §3).
