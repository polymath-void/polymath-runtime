# Files — XFCE file manager (thunar) as a container app.
# Real X11 program, shown on the shared Xpra screen (:100) via prun.
# Install happens at image-build time, never at run time.
# NEVER install xpra/xvfb here — DISPLAY comes from prun (design §0 rewire rule).
#
# NOTE — why dpkg, not apt-get install (2026-12-26, same as apps/jq):
# apt inside a BuildKit build cannot authenticate to the VM egress proxy:
# the proxy credential is injected FRESH into every new process/shell,
# so the credential prun passes as a build-arg is already stale by the
# time the build container's apt runs -> 407 Proxy Authentication Required.
# (Proven again here: apt failed 407 in the build AND in a live container
# given the same env.) Host curl works, so the .debs were downloaded on
# the HOST (debs/, bookworm closure incl. deps) and installed here with
# dpkg -i. No network is needed inside the build, and no credential ever
# enters the image.
FROM polymath/runtime:base-bookworm
COPY debs/ /tmp/debs/
# The systemd stack (systemd, systemd-sysv, libpam-systemd,
# dbus-user-session) is PRUNED from debs/: a container has no init
# system, and systemd-sysv pre-depends on a configured systemd,
# which dpkg's single alphabetical pass cannot satisfy — it left
# thunar/dconf/xfconf unconfigured. dbus-x11 is in debs/ instead:
# it provides dbus-session-bus, which is what dconf/xfconf need.
RUN dpkg -i /tmp/debs/*.deb && dpkg --configure -a && rm -rf /tmp/debs
# GUI apps need a writable HOME (config, cache).
# base-bookworm has no polymath user (chown fails: invalid user),
# so create it first — same user firefox expects.
RUN id -u polymath >/dev/null 2>&1 || useradd -m -s /bin/bash polymath \
    && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath
COPY start.sh /usr/local/bin/start-files.sh
# Repo files arrive mode 770 under this shell's umask 0007; plain
# chmod +x leaves 771 (no read for USER polymath) and the script
# fails at runtime with Permission denied — set 755 explicitly.
RUN chmod 755 /usr/local/bin/start-files.sh
USER polymath
