# Installed from apt: vlc 3.0.24-0+deb12u1 (bookworm). Direct apt — this host
# has direct internet, no egress proxy.
FROM polymath/runtime:base-bookworm
USER root
RUN apt-get update && apt-get install -y --no-install-recommends vlc \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
# GUI app: writable HOME + polymath user (the VM base has no such user;
# the laptop base does — create if missing). No xpra/xvfb in this image.
# USER root: useradd + chown need root (the base image defaults to
# USER polymath on the laptop). The section ends with USER polymath.
USER root
RUN (id polymath 2>/dev/null || useradd -m -s /bin/bash polymath) && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath
COPY start.sh /usr/local/bin/start-vlc.sh
RUN chmod 755 /usr/local/bin/start-vlc.sh
USER polymath
