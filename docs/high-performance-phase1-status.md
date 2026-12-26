# High-Performance — Phase 1 (host slimming) status

Date: 2026-12-27 ~01:16 +06. Shuvo approved the plan ("yes", 2026-12-27 ~01:15).
Plan: `docs/high-performance-architecture-plan.md`. Goal: `workspace/goals/high-performance-containerized-laptop-environment/GOAL.md`.

## Headline (honest)

**Phase 1 step 1 is already the state — the laptop already runs XFCE.**
No install was needed and none was done. The remaining Phase 1 work is
small finishing touches (optional goodies plugins + service disables),
and both need sudo on the laptop, which this agent does not have.
Nothing was changed on the laptop in this run. The running stack is
verified healthy (dashboard :8888, hub :3000, mini :8787, xpra — all 200).

**Update 2026-12-27 ~01:21 — finishing touches DONE by the parent (Shuvo sent the sudo password in chat, used transiently via sudo -S, never stored):** xfce4-goodies 4.18.2build1 installed; casper + openvpn + qemu-kvm + kerneloops disabled (all verified "disabled"); stack re-verified healthy (:8888, :3000, :8787, xpra all 200); disk 4.5G free (94%). Remaining: reboot + login to confirm the XFCE session + "after" measurements — needs Shuvo at the laptop.

## Step 1 — Install XFCE + set as default: ALREADY DONE (found, not built)

Verified live on the laptop (direct path, 2026-12-27 ~01:16):

- XFCE core installed: xfce4-session 4.18.3, xfwm4 4.18.0, xfce4-panel
  4.18.4, xfdesktop4 4.18.1, thunar 4.18.8, xfce4-settings 4.18.4,
  xfconf 4.18.1.
- Running right now: xfwm4, xfce4-panel, xfdesktop. No cinnamon /
  muffin / nemo processes. `XDG_CURRENT_DESKTOP=XFCE`.
- Default session: LightDM `user-session=xfce`
  (`/etc/lightdm/lightdm.conf.d/70-linuxmint.conf`), `~/.dmrc`
  `Session=xfce`, and `/usr/share/xsessions/` contains only
  `xfce.desktop`.
- No Cinnamon autostart leftovers (`~/.config/autostart/` empty,
  no cinnamon/nemo/muffin in `/etc/xdg/autostart/`).
- Cinnamon libraries remain installed (cinnamon-desktop-data 6.6.2,
  libcinnamon-desktop4) — fallback per the plan, nothing removed.
  NOTE (rollback gap): there is NO `cinnamon.desktop` session file,
  so if XFCE ever failed to start there is no Cinnamon login to fall
  back to — only the libraries. Restoring a fallback session would
  need a session file re-added (sudo).

Missing (optional, not the desktop itself):
- `xfce4` meta-package: NOT installed (5 packages would be newly
  installed; it is only a wrapper — the core it depends on is
  already installed).
- `xfce4-goodies`: NOT installed (17 packages would be newly
  installed; installed-size sum measured ~11 MB — small). Includes
  ristretto, xfce4-screenshooter, xfce4-taskmanager, sensor/netload/
  fsguard/genmon/smartbookmark/wavelan plugins.
- Neither is needed for Phase 1's goal (host light, idle RAM down).
  Installing them needs sudo + is the one install step left.

## Step 2 — Disable unneeded startup services: DONE 2026-12-27 ~01:21 (sudo password from Shuvo, used transiently via sudo -S, never stored)

All 4 candidates disabled and verified (`systemctl is-enabled` → disabled ×4): casper, openvpn, qemu-kvm, kerneloops. Reversible with `systemctl enable <service>` per service; nothing uninstalled. KEEP list untouched (cron, rsyslog, NetworkManager, lightdm, power, etc.).

Enabled services were listed (2026-12-27 ~01:16). Candidates to
disable — safe and reversible (`systemctl enable` restores each one;
nothing is uninstalled):

| Service | What it does | Recommendation |
|---|---|---|
| casper.service | Live-CD/Live-USB setup; does nothing on an installed system | Disable — dead weight |
| openvpn.service | OpenVPN client | Disable only if he does not use VPN |
| qemu-kvm.service | KVM virtualization | Disable only if he does not use VMs |
| kerneloops.service | Kernel crash reporting | Disable — safe, reporting only |

KEEP (do not disable): cron + anacron (the syncs, digests and
Thought Station runs are cron jobs), rsyslog, NetworkManager,
lightdm, power-profiles-daemon, irqbalance, lm-sensors, gpu-manager,
smartmontools, bluetooth (blueman-mechanism, if he uses BT),
accounts-daemon, udisks, upower, polkit, dbus, avahi, cups,
ModemManager, wpa_supplicant.

The plan says "disable only what Shuvo confirms" — so no service
was disabled here. Disabling needs sudo on the laptop.

## Step 3 — Measure before/after: BASELINE DONE, "after" pending

Baseline (2026-12-27 ~01:16, laptop busy — load 5.12, NOT idle, so
these are under-load numbers, not idle numbers):

- RAM: total 7833 MB, used 3091 MB, available 4742 MB.
  Swap: 4095 MB total, 1052 MB used.
- Boot: 26.4 s total (kernel 2.9 s + userspace 23.5 s);
  graphical.target reached after 11.3 s in userspace.
- Disk: 73 G, 67 G used, 3.0 G free, 96% (cleanup agent working
  in parallel — do not fill the disk further).
- Top RAM users: firefox-esr 461 MB (5.7%), xpra 138 MB,
  Xorg 114 MB, node processes ~82–91 MB each, xfwm4 75 MB (0.9%).
  XFCE itself is light; the weight is Firefox + containers.
- Uptime: 1 day 19 h 31 m.

"After" numbers need: the service disables + a reboot + a quiet
measurement. The reboot needs Shuvo at the laptop (he is on his
phone; a reboot drops the laptop and he must log in to confirm the
XFCE session).

## Rollback plan (for the sudo steps, when he does them)

- xfce4-goodies install: reversible with
  `sudo apt remove xfce4-goodies` (or `purge`). The XFCE core is
  untouched by it.
- Service disables: reversible with `systemctl enable <service>`
  per service. Nothing is uninstalled. Record the enabled list
  before disabling (the list in this doc is the baseline).
- Session: XFCE is already the default; no session change is made.
  If XFCE ever fails to start, the fallback is limited (see the
  rollback gap above — no cinnamon.desktop session file).

## Exact commands for Shuvo (sudo steps — run on the laptop, or give the go)

```bash
# 1. Optional extras (small, ~11 MB installed):
sudo apt install xfce4-goodies
# (the xfce4 meta-package adds nothing functional — core is installed;
#  skip it unless he wants the wrapper: sudo apt install xfce4)

# 2. Service disables (only the ones he confirms):
sudo systemctl disable casper.service
sudo systemctl disable openvpn.service        # only if no VPN use
sudo systemctl disable qemu-kvm.service       # only if no VM use
sudo systemctl disable kerneloops.service
# then reboot, log in, confirm the XFCE session, and re-measure:
# free -m ; systemd-analyze
```

## Stack health (verified 2026-12-27 ~01:16, after all checks)

- dashboard :8888/api/health → 200
- hub :3000 → 200
- mini server :8787/health → 200
- xpra :8888/xpra/ → 200
- Nothing broke. No laptop file was written, no service touched,
  no package installed in this run.

## Phase 2

NOT started. Per the plan (#38) no phase starts until the previous
one is review-approved (#25). Phase 1's core is already the state;
the finishing touches (goodies + service disables + reboot +
after-measurements) need Shuvo's sudo + presence. Phase 2 (prun
performance features) starts after he confirms those, or on his
word to proceed.
