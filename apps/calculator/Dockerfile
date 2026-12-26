# Calculator — gnome-calculator as a container app.
# Real X11 program, shown on the shared Xpra screen (:100) via prun.
# Install happens at image-build time, never at run time.
# NEVER install xpra/xvfb here — DISPLAY comes from prun (design §0 rewire rule).
# If the build proves gnome-calculator too heavy, fallback is galculator.
#
# NOTE — why dpkg, not apt-get install (2026-12-26, same as apps/jq):
# apt inside a BuildKit build cannot authenticate to the VM egress proxy
# (407 Proxy Authentication Required — the credential prun passes as a
# build-arg is stale by the time the build container's apt runs).
# Host curl works, so the .debs were downloaded on the HOST (debs/,
# bookworm closure incl. deps) and installed here with dpkg -i.
# No network is needed inside the build, and no credential ever enters
# the image.
FROM polymath/runtime:base-bookworm
COPY debs/ /tmp/debs/
# The systemd stack (systemd, systemd-sysv, libpam-systemd,
# dbus-user-session) is PRUNED from debs/: a container has no init
# system, and systemd-sysv pre-depends on a configured systemd,
# which dpkg's single alphabetical pass cannot satisfy. dbus-x11 is
# in debs/ instead: it provides dbus-session-bus, which is what
# dconf/xfconf need.
RUN dpkg -i /tmp/debs/*.deb && dpkg --configure -a && rm -rf /tmp/debs
# base-bookworm has no polymath user (chown fails: invalid user),
# so create it first — same user firefox expects.
RUN id -u polymath >/dev/null 2>&1 || useradd -m -s /bin/bash polymath \
    && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath
COPY start.sh /usr/local/bin/start-calculator.sh
# Repo files arrive mode 770 under this shell's umask 0007; plain
# chmod +x leaves 771 (no read for USER polymath) and the script
# fails at runtime with Permission denied — set 755 explicitly.
RUN chmod 755 /usr/local/bin/start-calculator.sh
USER polymath
