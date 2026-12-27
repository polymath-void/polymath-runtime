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
# Default command: run Firefox via its start script (which execs
# `firefox-esr` — the binary the firefox-esr package ships, verified
# against the bookworm .deb: /usr/bin/firefox-esr ->
# ../lib/firefox-esr/firefox-esr). Without a CMD the image carries no
# default command and a bare `nerdctl run` fails ("executable path not
# specified") — the same failure the dashboard hit 2026-12-24. prun and
# desktop-app-run still override this with polymath.yaml run.command.
CMD ["/usr/local/bin/start-firefox.sh"]
