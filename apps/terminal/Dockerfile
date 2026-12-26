# App image for Terminal (desktop environment app #1, design §3).
# xterm — the lightest real terminal; runs bash. gnome-terminal and
# xfce4-terminal are REJECTED for v1 (heavy / v2).
# Install happens at image-build time, never at run time.
# NO xpra / xvfb in this image: Xpra is the shared built-in screen
# (polymath-xpra, display :100); DISPLAY comes from prun at run time.
#
# NOTE — why dpkg, not apt-get install (2026-12-26, same as apps/jq):
# apt inside a BuildKit build cannot authenticate to the VM egress proxy:
# the proxy credential is injected FRESH into every new process/shell,
# so the credential prun passes as a build-arg is already stale by the
# time the build container's apt runs -> 407 Proxy Authentication
# Required. Host curl works because it runs in the shell that owns the
# fresh credential. So the .debs are downloaded on the HOST (debs/) and
# installed here with dpkg -i. No network is needed inside the build,
# and no credential ever enters the image.
#   xterm 379-1 + its full Depends closure (28 .debs, SHA256-verified
#   against bookworm Packages.gz; libc6/libmd0/zlib1g already in base).
#   Source: deb.debian.org bookworm.
FROM polymath/runtime:base-bookworm
USER root
COPY debs/ /tmp/debs/
RUN dpkg -i /tmp/debs/*.deb && rm -rf /tmp/debs
# xterm needs a writable HOME. The VM base image is a minimal minbase
# with NO `polymath` user (Firefox's identical chown line only ever
# built on the laptop's proper minbase) — create the user first.
RUN id -u polymath >/dev/null 2>&1 || useradd -m -s /bin/bash polymath; chown -R polymath:polymath /home/polymath
COPY start.sh /usr/local/bin/start-terminal.sh
# 755, not +x: the workspace file copies in as 660, so `chmod +x` leaves
# 771 (no read for "other") and USER polymath then gets EACCES executing
# it — the kernel must READ the script to parse its shebang. Found
# 2026-12-26: direct run as polymath failed "Permission denied" while
# the prun run (as root) worked. Firefox's `chmod +x` has the same
# latent bug (it only ever ran as root) — not mine to fix here.
RUN chmod 755 /usr/local/bin/start-terminal.sh
USER polymath
