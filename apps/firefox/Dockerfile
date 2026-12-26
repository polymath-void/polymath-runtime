# Firefox in a container, shown INSIDE the dashboard GUI via the SHARED
# Xpra screen (not VNC, not a native window, and NOT its own Xpra
# server). The shared polymath-xpra service owns display :100; this
# image only runs the browser (DISPLAY=:100 + the socket volume come
# from the launcher). Xpra is faster than VNC (4/5 vs 2/5) — H.264/VP9,
# self-tuning protocol.
# Install happens at image-build time, never at run time.
# (apt works inside the build on the laptop — proven by the apt test.)
FROM polymath/runtime:base-bookworm
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      firefox-esr fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
# Firefox needs a writable HOME (profile, cache).
RUN mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath
COPY start.sh /usr/local/bin/start-firefox.sh
RUN chmod +x /usr/local/bin/start-firefox.sh
USER polymath
