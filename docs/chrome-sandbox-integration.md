# Chrome sandbox integration (Docker) — status, profile, and wiring spec

Date: 2026-12-27. Author: sandbox-integration agent (separate from the
server.mjs-split coordinator — do NOT edit `dashboard/server.mjs` here;
this file is the spec for the coordinator / a follow-up to apply AFTER
the split finishes).

## Status: WORKING with `--ui-toolkit=fallback` (proven 2026-12-27 ~17:25–17:28)

Chrome launches in a container on the laptop WITH its sandbox ON when
started with `--ui-toolkit=fallback`. The crash was **NOT a sandbox
issue at all** — it was a CHECK failure inside `GtkUi::Initialize()`
(Chrome's Linux UI factory). The sandbox (seccomp-bpf + namespaces)
works fine; the GTK desktop integration is what crashes in a container.
See §7 for the root cause and the proof. **Do NOT add `--no-sandbox`** —
it is unnecessary now; the sandbox stays fully on with the fallback flag.

**Root cause in one line:** `GetDefaultLinuxUi()` → `GetGtkUi()` →
`GetLinuxUi()` → `GtkUi::Initialize()` (virtual) hits a CHECK
(`ud2` / ImmediateCrash) because the container has no desktop/GTK
session for GTK to initialize against. `--ui-toolkit=fallback` makes
Chrome use `FallbackLinuxUi` instead of `GtkUi`, so no GTK init runs
and Chrome launches with the sandbox on.

**Proven (launcher path, 2026-12-27 ~17:28):** container
`chrome-test-launcher` Up via `polymath-app-run run`; real Chrome
window `0xa00003 "Google Chrome and ChromeOS Additional Terms of
Service"` 600x505 on :100; browser PID 1 `Seccomp: 2`,
`Seccomp_filters: 1`; all Chrome processes (browser, zygotes, GPU,
network, crashpad) `Seccomp: 2`; log shows `Activated seccomp-bpf
sandbox for process type: gpu-process`. No `--no-sandbox` anywhere.

**Earlier (pre-fix) status, kept for the record:** Chrome installed
fine but would NOT launch in a container on the laptop, even with the
sandbox flags below. The namespace mechanism itself WORKS (proven by
`unshare` AND by strace — see §6), but Chrome's browser process
crashed with `Trace/breakpoint trap`, exit 133 (SIGTRAP) via the
launcher, and exit 132 (SIGILL) via a direct `setpriv` run. There was
NO "Failed to move to new namespace" message in the logs — the crash
was silent. That silent crash is now explained: it is the
`GtkUi::Initialize()` CHECK, not a namespace/seccomp failure.

**Decisive new evidence (2026-12-27 ~16:55–17:05, diagnosis agent):**
- **Chrome GUI WORKS on the laptop HOST** (same Chrome 159.0.8154.112-1,
  same Xpra display :100): real window `0x400003 "Google Chrome"
  1024x758`, 3 zygotes, GPU process, no trap. So the failure is
  CONTAINER-specific, not a Chrome/kernel/hardware bug.
- **Chrome headless WORKS in the container** (exit 0, DOM dumped).
  Only GUI mode crashes in the container.
- **The crash is `sandbox::SandboxPanic`** (proven by addr2line on the
  core-dump stack: offset 0x49158d1 → `SandboxPanic`, which calls
  ImmediateCrash → int3 SIGTRAP / ud2 SIGILL). It is a deliberate
  crash from Chrome's own sandbox code, NOT a seccomp SIGSYS.
  **CORRECTION (2026-12-27 ~17:25, gdb diagnosis):** the
  `SandboxPanic` label was ICF distortion. The crashing function
  contains the `.rodata` strings `"GetLinuxUi"` and
  `"../../ui/linux/linux_ui_factory.cc"` — it is the Linux UI
  factory's `GetLinuxUi()` template, and the virtual call that
  crashes is `LinuxUiAndTheme::Initialize()` on the GtkUi object.
  The crash is a GTK-init CHECK, not a sandbox panic.
- **strace PROVES it is NOT a seccomp-filter violation** (see §6):
  no `--- SIGSYS ---` is ever delivered, and the browser process
  (PID 9) never installs a seccomp filter (no `seccomp` /
  `prctl(PR_SET_SECCOMP)` / `prctl(PR_SET_NO_NEW_PRIVS)` calls).
  The crash is a direct `int3` (ImmediateCrash) from a C++
  CHECK / SANDBOX_DIE in Chrome's sandbox initialization, with
  `si_code=SI_KERNEL`, and NO FATAL/CHECK message is written to
  stderr before it.
  **CORRECTION:** the CHECK is in `GtkUi::Initialize()`, not in
  sandbox initialization. The `ud2` at offset `0x661978d` is the
  ImmediateCrash from that CHECK.
- **The user-namespace setup itself WORKS** (strace, PID 23):
  `clone(CLONE_NEWUSER)` succeeds, and the child successfully writes
  "deny" to `/proc/self/setgroups`, `1000 1000 1` to
  `/proc/self/gid_map`, and its `uid_map`, then exits 0.
  So the CHECK that fails is NOT "can I create a namespace" — it is
  something else Chrome verifies during sandbox init, after the
  namespace is set up.
  **CORRECTION:** the failing CHECK is in GTK UI init, not namespace
  setup. The namespace works; GTK init is what fails.
- **Ruled out (all tested, all still crash identically):** container
  seccomp profile (`--security-opt seccomp=unconfined`, verified
  `Seccomp: 0`, still 133), AppArmor (unconfined chrome profile, no
  DENIED for chrome), each sandbox backend separately
  (`--disable-setuid-sandbox` and `--disable-namespace-sandbox`,
  both 133), `--disable-seccomp-filter-sandbox` (133),
  `--userns=host` (133), GPU process (`--disable-gpu`, 133),
  ozone platform (`--ozone-platform=x11`, 133), profile dir
  (`--user-data-dir=/tmp/chrome-profile`, 133), `--single-process`
  (133), CPU (headless works, so not CPU), /dev/shm (2G, writable),
  X11 socket (present; VLC works on the same display), NoNewPrivs (0).
  `--disable-extensions` also does NOT fix it (tested 2026-12-27
  ~17:24, still Exited 132) — the crash is in GtkUi init, not
  extensions.
- **Still unknown:** the EXACT CHECK statement inside
  `GtkUi::Initialize()` (the precise line). The root cause (GTK init
  in a container without a desktop session) and the fix
  (`--ui-toolkit=fallback`) are proven. Pinning the exact CHECK line
  would need Chrome's debug symbols, which are not installed.
- All test containers from this diagnosis were removed
  (`nerdctl rm -f`); the laptop is clean. The Chrome image
  (`polymath/apps/google-chrome-stable:1`) and the staged .deb
  (`/tmp/chrome-sandbox-test/`) were NOT removed. The gdb image
  (`polymath/apps/chrome-gdb:1`, 1.91GB) was removed after the
  diagnosis (freed ~1.9GB); the strace image and log were kept.

## What was verified

1. **Seccomp profile — Docker's default, NOT Playwright's.**
   - The Playwright profile (`playwright/main/utils/docker/seccomp_profile.json`)
     BREAKS apt: it is missing 48 syscalls Docker's default has, and
     `apt-get update` fails with GPG `NO_PUBKEY` errors inside the
     container (the profile denies a syscall apt/gpg needs).
   - Docker's default profile (from
     `https://raw.githubusercontent.com/moby/profiles/main/seccomp/default.json`)
     allows apt to work AND already allows `clone`, `clone3`, `unshare`,
     `setns` (426 distinct syscalls). This is the profile to use.
   - Stored at:
     - VM: `~/workspace/projects/polymath-docker/resources/seccomp/chrome-seccomp.json`
     - Laptop: `/home/polymath/polymath-runtime/resources/seccomp/chrome-seccomp.json`
     - sha256 (both, verified matching):
       `3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406`
   - Do NOT use the Playwright profile. If the profile is ever rebuilt,
     start from Docker's default and only ADD syscalls; never start from
     a narrower profile.

2. **Laptop kernel — ready.**
   - `kernel.unprivileged_userns_clone = 1` (user namespaces allowed).
   - `kernel.apparmor_restrict_unprivileged_userns = 0` (AppArmor does
     not restrict unprivileged userns at the sysctl level).
   - Kernel `7.0.0-56-generic`. No kernel change is needed.
   - If the value is ever 0, set it with
     `sudo sysctl -w kernel.unprivileged_userns_clone=1` (needs sudo;
     do not change it silently).

3. **Namespace creation WORKS inside a container.**
   - `unshare --user --map-root-user`, `unshare --pid --fork`,
     and `unshare --user --pid --net --mount` (all together) all
     succeed inside a container, as root AND as polymath (UID 1000),
     with the seccomp profile + `--cap-add SYS_ADMIN`.
   - So the namespace mechanism is NOT the blocker. Do not re-test
     `unshare` — it is proven.

4. **Chrome image — rebuilt and present on the laptop.**
   - `polymath/apps/google-chrome-stable:1` (`5c14c15330a5`, 1.53GB,
     459MB content) — committed from the test container after a
     successful apt install (Docker's default profile). The image
     contains Chrome 159.0.8154.112-1 and the setuid helper
     `/opt/google/chrome/chrome-sandbox` (present, `-rwsr-xr-x`, root).
   - The Chrome .deb is staged at `/tmp/chrome-sandbox-test/`
     on the laptop (`google-chrome-stable_current_amd64.deb`, 151,773,312 B).

5. **Flag combinations tried (all on the laptop, all FAILED to launch Chrome).**
   - (a) Docker-default seccomp + `--user 0` + `--shm-size=2g` + Xpra
     (`-e DISPLAY=:100`, `-v polymath-xpra-sockets:/tmp/.X11-unix`,
     `--network host`) via `polymath-app-run install-deb`:
     apt OK, `ENTRYPOINT=/usr/bin/google-chrome-stable`, then
     `Trace/breakpoint trap (core dumped)`, container Exited (133).
     No Chrome window on :100.
   - (b) Same as (a) + `--cap-add SYS_ADMIN`: same result, Exited (133).
   - (c) Direct `setpriv` run from the committed image (bypassing the
     launcher, `HOME=/home/polymath`, `--disable-namespace-sandbox` also
     tried): Exited (132) (SIGILL). D-Bus errors in the log
     (`/run/dbus/system_bus_socket: No such file or directory`;
     `Could not parse server address`) — these are warnings, not the
     crash cause, but the launcher starts a session bus and the direct
     run does not.
   - (d) Diagnosis 2026-12-27 ~16:38–17:05 (all via the launcher
     unless noted, all GUI, all Exited 133 unless noted, no window):
     `--disable-setuid-sandbox`; `--disable-namespace-sandbox`;
     `--disable-seccomp-filter-sandbox`;
     `--disable-setuid-sandbox --disable-namespace-sandbox
     --disable-seccomp-filter-sandbox` (all three off — first clear
     FATAL seen, `No usable sandbox!`, but that is expected with all
     three off); `--single-process --no-zygote` (exit 1,
     `Zygote cannot be disabled if sandbox is enabled`);
     `--single-process` (133); `--disable-gpu` (133);
     `--ozone-platform=x11` (133);
     `--user-data-dir=/tmp/chrome-profile` (133);
     `--security-opt seccomp=unconfined` (133, Seccomp: 0 verified);
     `--userns=host` (133); direct-as-polymath `--user 1000`, no
     setpriv (132 SIGILL). `--headless --disable-gpu --dump-dom
     about:blank` → exit 0, SUCCESS (headless works in the
     container). Host GUI (same Chrome, same :100) → WORKS, real
     window `0x400003 "Google Chrome" 1024x758`.
   - The VM is NOT a target: `--cap-add SYS_ADMIN` was already proven
     to fail there (PR_SET_NO_NEW_PRIVS). The VM will always need
     `--no-sandbox` (or no Chrome). Only the laptop matters here.

## 6. Diagnosis 2026-12-27 ~16:38–17:05 (strace + host control test)

- **AppArmor — NOT the blocker.** `aa-status` → module loaded, but
  "You do not have enough privilege to read the profile set."
  dmesg shows repeated `apparmor="DENIED" operation="change_onexec"
  ... profile="unconfined" name="nerdctl-default" comm="aa-exec"` —
  nerdctl tries to apply a `nerdctl-default` AppArmor profile that
  does not exist in the kernel; containers run unconfined. The
  on-disk `chrome` profile is `flags=(unconfined)` (allows
  everything). NO AppArmor DENIED entries for the chrome binary.
  `kernel.unprivileged_userns_clone=1`,
  `kernel.apparmor_restrict_unprivileged_userns=0`,
  `max_user_namespaces=25972`.
- **Verbose logging — no CHECK/FATAL/sandbox line.** Full verbose
  log is only 21 lines; the last lines before the trap are
  `ZygoteMain: initializing 0 fork delegates` (PIDs 1 and 21), a
  D-Bus warning (`/run/dbus/system_bus_socket: No such file or
  directory`), then `Trace/breakpoint trap`. No sandbox init line,
  no CHECK, no FATAL.
- **Sandbox mechanism isolation (all via the launcher, all GUI):**
  `--disable-setuid-sandbox` (namespace only) → 133;
  `--disable-namespace-sandbox` (setuid only) → 133;
  `--disable-seccomp-filter-sandbox` → 133;
  `--disable-setuid-sandbox --disable-namespace-sandbox
  --disable-seccomp-filter-sandbox` (all three off, NOT
  `--no-sandbox`) → 133 with the first clear FATAL seen:
  `FATAL:zygote_host_impl_linux.cc:145] No usable sandbox! ...`
  (expected when all three are off — it does not by itself identify
  the original crash cause). `--single-process --no-zygote` → exit 1,
  `Zygote cannot be disabled if sandbox is enabled` (confirms the
  sandbox is enabled). `--single-process` alone → 133.
- **Headless works, GUI does not (same container, same flags).**
  `--headless --disable-gpu --dump-dom about:blank` → exit 0, DOM
  dumped, sandbox on. GUI + `--disable-gpu` → 133; GUI +
  `--ozone-platform=x11` → 133; GUI +
  `--user-data-dir=/tmp/chrome-profile` → 133.
- **Container seccomp is NOT the blocker.** GUI +
  `--security-opt seccomp=unconfined` → 133. Verified the flag took
  effect: inside a container with the Docker-default profile
  `Seccomp: 2, Seccomp_filters: 1`; with seccomp=unconfined
  `Seccomp: 0, Seccomp_filters: 0`.
- **User namespace is NOT the blocker.** GUI + `--userns=host`
  (container shares the host user namespace) → 133, same trap.
  (`--pid=host` could not be tested: rootless nerdctl refuses it,
  `mount 'proc' to 'proc': Operation not permitted`.)
- **Direct-as-polymath (bypassing the launcher, container
  `--user 1000`, no setpriv) → exit 132 (SIGILL).** The launcher
  setpriv path gives 133 (SIGTRAP); the direct path gives 132
  (SIGILL) — likely different CHECK macros (int3 vs ud2).
  NoNewPrivs=0 inside the Chrome container (CapEff
  00000000a82425fb), so the setuid helper CAN gain privileges.
- **X11 / shm verified inside a Chrome container:** DISPLAY=:100;
  `/tmp/.X11-unix/X100` present (srwxrwxrwx, owned by polymath);
  `/dev/shm` 2.0G and writable; `XAUTHORITY` empty, no `.Xauthority`
  file (VLC works on the same display, so this is not the blocker).
  `xdpyinfo`/`xwininfo` are NOT installed in the Chrome image.
- **Core dumps (all UID 100999, `/opt/google/chrome/chrome`):**
  16:39–16:44 SIGTRAP ×6, 16:47–16:56 SIGTRAP ×4, 16:54 SIGILL ×1.
  `coredumpctl info` on one (Test G, PID 629778) gave the stack;
  addr2line on the extracted binary resolved 0x49158d1 →
  `sandbox::SandboxPanic` (the crashing frame), with surrounding
  frames `malloc_stats`, `PreMainMessageLoopRun`,
  `NotifyContextWillBeDestroyed`, `operator new`, `err_state_free`
  (likely a cleanup/destructor path or inlining distortion — the
  unambiguous finding is SandboxPanic itself).
  Source: `sandbox_bpf.cc` — `SandboxPanic` is the BPF policy's panic
  function (`SetPanicFunc(SandboxPanic)`), and `SandboxPanicTrap`
  calls `SANDBOX_DIE`, which calls ImmediateCrash (int3/ud2).
- **strace (the decisive test).** Built `polymath/apps/chrome-strace:1`
  (`6f6b929b1e1c`, strace 6.1 installed via apt in the Chrome image)
  and ran GUI Chrome under `strace -f -o /tmp/strace.log`.
  Log: `/tmp/strace-chrome.log` on the laptop (3.5 MB, 49,352 lines).
  Findings:
  - **No `--- SIGSYS ---` is ever delivered** (only `rt_sigaction`
    calls that install/query the SIGSYS handler). So the crash is
    NOT Chrome's seccomp-bpf filter blocking a syscall.
  - **The browser process (PID 9) never installs a seccomp filter:**
    no `seccomp`, `prctl(PR_SET_SECCOMP)`, or
    `prctl(PR_SET_NO_NEW_PRIVS)` calls in its trace.
  - **The crash is a direct int3:** PID 9 receives `--- SIGTRAP
    {si_signo=SIGTRAP, si_code=SI_KERNEL, si_addr=NULL} ---` after
    `munmap`, then the crashpad handler (PID 16,
    `/opt/google/chrome/chrome_crashpad_handler`, database
    `/home/polymath/.config/google-chrome/Crash Reports`) catches
    it (`prctl(PR_SET_PTRACER, 16)`, `sendmsg` on fd 6,
    `rt_sigtimedwait` for SIGCONT), resets SIGTRAP to SIG_DFL, and
    re-raises it on itself (`rt_tgsigqueueinfo(9, 9, SIGTRAP)`),
    then dies. SI_KERNEL + no preceding SIGSYS = a deliberate
    ImmediateCrash from C++ code, not a kernel seccomp trap.
  - **~15 Chrome processes die with SIGTRAP at once** (log lines
    49241–49258: PIDs 9, 22, 28–40, 34 — browser + zygotes +
    children, all within ~17 log lines).
  - **Namespace creation WORKS at the syscall level:** PID 9 does
    `clone(CLONE_NEWUSER|SIGCHLD) = 23` (success) and
    `clone(CLONE_NEWUSER|CLONE_NEWPID|CLONE_NEWNET|SIGCHLD, ...)`
    (the zygote namespace setup). PID 23 then writes "deny" to
    `/proc/self/setgroups`, `1000 1000 1` to `/proc/self/gid_map`,
    and its `uid_map`, and exits 0.
  - **No FATAL/CHECK message on stderr:** PID 9's `write(2, ...)`
    calls before the crash are all VERBOSE1 lines; no FATAL line
    is written. The CHECK's message is not visible in the log.
  - **Limits:** container `pids.max` = max (unlimited), `ulimit -n`
    = 1024 (vs host 1048576) — a difference, but Chrome should
    start with 1024 FDs; not identified as the blocker.
  - A host-strace bind-mount attempt failed (exit 127 — the host
    binary needs libraries the container lacks); the in-image
    strace is the working method.
- **Host control test (Test L/L2).** Chrome IS installed on the
  laptop host (`/usr/bin/google-chrome-stable`, same 159.0.8154.112-1;
  host setuid helper present, `-rwsr-xr-x`). Host headless: works
  (exit 0). **Host GUI (DISPLAY=:100): WORKS** — real window
  `0x400003 "Google Chrome" 1024x758`, 3 zygotes (one with
  `--no-zygote-sandbox`), GPU process (`--ozone-platform=x11`),
  network utility process, 2 crashpad handlers. Cleaned up with
  `pkill -x chrome` afterwards. **Conclusion: the failure is
  container-specific.**

## 7. Root cause FOUND + fix PROVEN (gdb diagnosis, 2026-12-27 ~17:13–17:28)

**The crash is NOT a sandbox failure. It is a CHECK failure inside
`GtkUi::Initialize()` — Chrome's Linux UI (GTK) initialization.**

- **How it was found (gdb, live in a container):** a gdb image was
  built (`polymath/apps/chrome-gdb:1`, gdb 13.1, from the strace
  image; removed afterwards to free ~1.9GB). Chrome was run under
  gdb in a container (same flags as the launcher: `--user 1000`,
  `--network host`, `--shm-size=2g`, `--cap-add SYS_ADMIN`,
  seccomp profile, `DISPLAY=:100`, Xpra socket). `coredumpctl
  debug` could NOT open the core (root-owned, Permission denied),
  so the live-gdb path was used instead.
- **Call chain (proven by breakpoints, not by symbol names):**
  the browser calls the function at file offset `0x6b691d8`
  (which calls the function at `0x4915780`), and continuing from
  that call-site breakpoint leads DIRECTLY to the SIGTRAP at
  offset `0x661978d` (a `ud2` = ImmediateCrash). The crash address
  matches the core dump exactly (`chrome + 0x661978d`).
- **The `.rodata` strings in the crashing function are
  `"GetLinuxUi"` and `"../../ui/linux/linux_ui_factory.cc"`.**
  That function is the `GetLinuxUi()` template from
  `ui/linux/linux_ui_factory.cc`. The virtual call inside it
  (`call *0x10(%rax)`, file offset `0x49158ce`) is
  `LinuxUiAndTheme::Initialize()` on the created UI object.
  The object's vtable is at offset `0x11e17c10`; the called
  virtual function (vfunc[2]) is at offset `0x661ac40`.
- **Source (Chromium `ui/linux/linux_ui_factory.cc`):**
  `GetDefaultLinuxUi()` → `GetDefaultLinuxUiAndTheme()` →
  `GetGtkUi()` → `GetLinuxUi(create_gtk_ui)` → `BuildGtkUi()`
  creates a `GtkUi` → `ui_and_theme->Initialize()` (virtual).
  `GetDefaultSystemTheme()` picks GTK for XFCE/GNOME/etc. and
  `kDefault` otherwise; both paths try `GetGtkUi()` first.
  `Initialize()` returning false would be handled gracefully
  (reset + nullptr) — but here `Initialize()` itself CRASHES
  (ud2), so the graceful path never runs.
- **Why it fails in the container:** `GtkUi::Initialize()`
  initializes GTK against the desktop session. The container has
  no desktop session (no `XDG_CURRENT_DESKTOP` / desktop
  environment, no GTK settings/session for it to read), so a CHECK
  inside GTK init fails. On the host (XFCE session) the same
  `Initialize()` succeeds. Headless Chrome never calls it (no UI
  factory in headless mode), so headless works in the container.
- **The `SandboxPanic` label was ICF distortion.** `addr2line`
  attributed offset `0x49158d1` to `SandboxPanic`, but the binary
  is heavily ICF-folded (many unrelated functions share one
  address/name, e.g. `malloc_stats`, `err_state_free`,
  `AreUserScriptsFeaturesAvailable`). The `.rodata` strings are
  the reliable identifier, and they say Linux UI factory, not
  sandbox. The `rdi=2` seen at the call site is leftover register
  garbage (the called function takes no string argument).
- **`--disable-extensions` does NOT fix it** (tested 2026-12-27
  ~17:24: still Exited 132, no window). The crash is in GtkUi
  init, not extensions.

**The fix — `--ui-toolkit=fallback` (PROVEN).**
- `--ui-toolkit=fallback` makes `GetDefaultLinuxUiAndTheme()`
  use `GetFallbackUi()` → `FallbackLinuxUi` instead of `GtkUi`.
  The fallback UI needs no GTK/desktop session, so
  `Initialize()` succeeds and Chrome launches. The sandbox is
  untouched and stays FULLY ON.
- **Proof — direct run (2026-12-27 ~17:25):** container
  `chrome-test-fallback` Up; log shows `Activated seccomp-bpf
  sandbox for process type: gpu-process`; Chrome made a real
  network request (DNS-over-HTTPS). (Window check was inconclusive
  in that run because `xwininfo` is not in the xpra image.)
- **Proof — LAUNCHER path (2026-12-27 ~17:28, the real path):**
  container `chrome-test-launcher` Up via
  `polymath-app-run run /opt/google/chrome/chrome
  --ui-toolkit=fallback`; real Chrome window `0xa00003 "Google
  Chrome and ChromeOS Additional Terms of Service"` 600x505 on
  :100 (a second window `0x400003` from the direct run was also
  present); browser PID 1 `Seccomp: 2`, `Seccomp_filters: 1`;
  ALL Chrome processes (browser, zygotes, GPU, network, crashpad)
  `Seccomp: 2`; `NoNewPrivs: 0`, `CapEff: 0` (privileges dropped
  as polymath). **No `--no-sandbox` anywhere.**
- **Test containers removed afterwards** (`chrome-test-fb2`,
  `chrome-test-launcher`); gdb image removed; Chrome image,
  staged .deb, strace image + log kept.
- **Disk flag (2026-12-27 ~17:28):** laptop `/` is 969M free
  (99%). The Phase 4 disk decision is still pending with Shuvo;
  the gdb image removal freed ~1.9GB but the disk is still tight.

## Wiring spec (for the coordinator / follow-up — apply AFTER the split)

Chrome IS proven to launch with the sandbox on (see §7). The flags
below are the PROVEN set. Wire them into the install flow as follows.
**The fix is a Chrome launch flag, not a container flag:**
`--ui-toolkit=fallback` must be added to Chrome's launch command
(the entry point detected from its `.desktop` Exec line). Without it
Chrome crashes in `GtkUi::Initialize()`; with it Chrome launches
with the sandbox fully on. No `--no-sandbox` is needed.

- **Profile location:** `resources/seccomp/chrome-seccomp.json` in the
  runtime repo (synced to the laptop at
  `~/polymath-runtime/resources/seccomp/chrome-seccomp.json`). The
  nerdctl flag is
  `--security-opt seccomp=/home/polymath/polymath-runtime/resources/seccomp/chrome-seccomp.json`
  (absolute host path on the laptop; on the VM use the VM path).
- **Nerdctl flags for a sandboxed app (proven):**
  `--security-opt seccomp=<profile>` + `--cap-add SYS_ADMIN` +
  `--shm-size=2g` + `--user 0` (the container starts as root so apt
  can install; the launcher drops to polymath for the app itself) +
  the standard Xpra flags (`-e DISPLAY=:100`,
  `-v polymath-xpra-sockets:/tmp/.X11-unix`, `--network host`).
  Do NOT add `--cap-drop ALL` or `--security-opt no-new-privileges`
  to the INSTALL container — the install step needs root/apt, and
  those flags were not tested with apt. (They may be usable on the
  RUN container after commit, but that is untested.)
- **Chrome launch flag (proven, required):**
  `--ui-toolkit=fallback` appended to Chrome's launch command.
  This makes Chrome use `FallbackLinuxUi` instead of `GtkUi`, so
  no GTK/desktop-session init runs. The sandbox stays fully on
  (verified: all Chrome processes `Seccomp: 2`).
- **How to detect a sandboxed app:** Chrome (or any app whose entry
  point needs a sandbox) should opt in via a `sandbox: true` key in
  `polymath.yaml` / the install config. When `sandbox: true`, the
  install flow adds the flags above to BOTH the runtime-install
  container AND the later launch of the committed per-app image.
  Default (no key) = no sandbox flags (current behaviour).
  Chrome additionally needs `--ui-toolkit=fallback` on its launch
  command (a per-app launch flag, e.g. an `args:` key in the app's
  install config, or appended to the detected `.desktop` Exec line
  for Chrome).
- **Non-root app user:** the app itself must run as polymath (never
  root — Chrome refuses root). The launcher already does this
  (`setpriv --reuid/--regid/--clear-groups`, and it sets
  `HOME=/home/polymath` and starts a D-Bus session bus). Any direct
  run must replicate that (set `HOME=/home/polymath`, start a session
  bus, use `setpriv` — NOT `su`/`runuser`, whose `setgroups()` call is
  denied in a user namespace).
- **Verification (DONE 2026-12-27 ~17:28, launcher path):** Chrome
  launched WITHOUT `--no-sandbox`, container stayed Up, a real Chrome
  window appeared on :100 (proven with `xwininfo -root -tree` from
  the host: `0xa00003 "Google Chrome and ChromeOS Additional Terms
  of Service"` 600x505), all Chrome processes `Seccomp: 2`, log has
  `Activated seccomp-bpf sandbox for process type: gpu-process`, no
  `Trace/breakpoint trap`, no `Failed to move to new namespace`,
  no `No usable sandbox`. **Note:** `xwininfo` is NOT in the xpra
  image — run it from the laptop HOST with `DISPLAY=:100`.

## Open questions / next steps

1. **The root cause is FOUND and the fix is PROVEN (2026-12-27
   ~17:28).** The crash is a CHECK failure inside
   `GtkUi::Initialize()` (Linux UI factory), NOT a sandbox failure,
   NOT a seccomp violation, NOT AppArmor, NOT the container seccomp
   profile, NOT the user namespace (which provably works), NOT
   GPU/ozone/profile/CPU/shm/X11, NOT extensions. The fix is
   `--ui-toolkit=fallback` (proven via the launcher path, window +
   Seccomp: 2 verified). **Remaining:** wire it into the install
   flow (see the Wiring spec above) — that is a separate step, after
   Shuvo sees the proof. The exact CHECK statement inside
   `GtkUi::Initialize()` (the precise line) is still not pinned
   down — it would need Chrome's debug symbols, which are not
   installed — but it is NOT needed, since the fix is proven.
2. The Playwright profile must NOT be used (it breaks apt). If a
   narrower profile is ever wanted, it must be derived from Docker's
   default by REMOVING syscalls one at a time and re-testing apt +
   Chrome after each removal.
3. The repo's `app-runner/Dockerfile` still lacks the `USER root` line
   (the laptop copy has it, marked LAPTOP-ONLY). That is the
   coordinator's backport task, not this one — but note that without
   it, a fresh build of app-runner runs as polymath and apt fails
   (the GPG error is the symptom). The install flow must run the
   install container as root (via the image USER or an explicit
   `--user 0`).

## Constraints (do not violate)

- NEVER add `--no-sandbox` anywhere (file, image, command). If Chrome
  cannot launch with the sandbox on, report it — do not work around it.
- Do NOT edit `dashboard/server.mjs` from this task. The coordinator
  owns it during the split.
- The VM cannot run Chrome's sandbox (PR_SET_NO_NEW_PRIVS). Do not
  spend time on the VM for this; the laptop is the target.
