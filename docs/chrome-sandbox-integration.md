# Chrome sandbox integration (Docker) — status, profile, and wiring spec

Date: 2026-12-27. Author: sandbox-integration agent (separate from the
server.mjs-split coordinator — do NOT edit `dashboard/server.mjs` here;
this file is the spec for the coordinator / a follow-up to apply AFTER
the split finishes).

## Status: NOT WORKING YET (honest)

Chrome installs fine but will NOT launch in a container on the laptop,
even with the sandbox flags below. The namespace mechanism itself
WORKS (proven by `unshare`), but Chrome's zygote still crashes with
`Trace/breakpoint trap`, exit 133 (SIGTRAP) via the launcher, and
exit 132 (SIGILL) via a direct `setpriv` run. There is NO
"Failed to move to new namespace" message in the logs — the crash is
silent. Do NOT claim this works until Chrome launches WITHOUT
`--no-sandbox` and a real window appears on :100.

The laptop went unreachable during testing (dashboard 000, MCP 502),
so further diagnosis is BLOCKED until it is back. The test containers
`chrome-sandbox-test` and `chrome-verbose-test` (both Exited) are left
on the laptop; remove them when it is back (`nerdctl rm -f`).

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
   - The VM is NOT a target: `--cap-add SYS_ADMIN` was already proven
     to fail there (PR_SET_NO_NEW_PRIVS). The VM will always need
     `--no-sandbox` (or no Chrome). Only the laptop matters here.

## Wiring spec (for the coordinator / follow-up — apply AFTER the split)

When (and only when) Chrome is proven to launch with the sandbox on,
wire it into the install flow as follows. Do NOT apply this until the
launch is proven — the flags below are the CANDIDATE set, not a proven set.

- **Profile location:** `resources/seccomp/chrome-seccomp.json` in the
  runtime repo (synced to the laptop at
  `~/polymath-runtime/resources/seccomp/chrome-seccomp.json`). The
  nerdctl flag is
  `--security-opt seccomp=/home/polymath/polymath-runtime/resources/seccomp/chrome-seccomp.json`
  (absolute host path on the laptop; on the VM use the VM path).
- **Nerdctl flags for a sandboxed app (candidate):**
  `--security-opt seccomp=<profile>` + `--cap-add SYS_ADMIN` +
  `--shm-size=2g` + `--user 0` (the container starts as root so apt
  can install; the launcher drops to polymath for the app itself) +
  the standard Xpra flags (`-e DISPLAY=:100`,
  `-v polymath-xpra-sockets:/tmp/.X11-unix`, `--network host`).
  Do NOT add `--cap-drop ALL` or `--security-opt no-new-privileges`
  to the INSTALL container — the install step needs root/apt, and
  those flags were not tested with apt. (They may be usable on the
  RUN container after commit, but that is untested.)
- **How to detect a sandboxed app:** Chrome (or any app whose entry
  point needs a sandbox) should opt in via a `sandbox: true` key in
  `polymath.yaml` / the install config. When `sandbox: true`, the
  install flow adds the flags above to BOTH the runtime-install
  container AND the later launch of the committed per-app image.
  Default (no key) = no sandbox flags (current behaviour).
- **Non-root app user:** the app itself must run as polymath (never
  root — Chrome refuses root). The launcher already does this
  (`setpriv --reuid/--regid/--clear-groups`, and it sets
  `HOME=/home/polymath` and starts a D-Bus session bus). Any direct
  run must replicate that (set `HOME=/home/polymath`, start a session
  bus, use `setpriv` — NOT `su`/`runuser`, whose `setgroups()` call is
  denied in a user namespace).
- **Verification (required before calling it done):** launch Chrome
  WITHOUT `--no-sandbox`, container stays Up, a real Chrome window
  appears on :100 (prove with `xwininfo -root -tree`, not just a
  screenshot), and the log has no `Trace/breakpoint trap`, no
  `Failed to move to new namespace`, and no `No usable sandbox`.

## Open questions / next steps (when the laptop is back)

1. Why does Chrome's zygote crash (SIGTRAP 133) when namespace
   creation provably works? Candidates, in order to check:
   - (a) AppArmor: check whether an AppArmor profile is enforcing on
     the laptop and blocking Chrome (the `apparmor.d/` dir ships in
     `/opt/google/chrome/`). Check `aa-status` / `dmesg` for DENIED.
   - (b) Chrome verbose logging: run Chrome with
     `--enable-logging=stderr --v=1` and read the sandbox init lines
     to find the exact CHECK that fails.
   - (c) Try `--disable-setuid-sandbox` (namespace sandbox only) and
     `--disable-namespace-sandbox` (setuid sandbox only) separately
     via the LAUNCHER path (not a direct `setpriv` run, which adds its
     own variables) to isolate which sandbox backend fails.
   - (d) Check whether the container's `/dev/shm` is actually writable
     and large enough at Chrome launch time.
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
