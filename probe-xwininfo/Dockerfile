# Probe image for verifyGui: lists X11 windows on :100 without nerdctl exec.
# x11-utils (xwininfo) + its Depends closure, downloaded on the host
# (same proxy-407 reason as the install closures) and installed with
# dpkg -i. Never a runtime app — only the install verify uses it.
FROM polymath/runtime:base-bookworm
# LAPTOP-ONLY 2026-12-27: laptop base-bookworm sets USER polymath; apt/dpkg need root (dashboard/Dockerfile does the same). The launcher drops to polymath itself at runtime.
USER root
COPY debs/ /tmp/debs/
RUN dpkg -i /tmp/debs/*.deb || true && rm -rf /tmp/debs
RUN (apt-get update && apt-get install -f -y --no-install-recommends && apt-get clean && rm -rf /var/lib/apt/lists/*) || echo "note: apt -f safety net skipped (proxy/offline)"
