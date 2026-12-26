#!/bin/bash
# Firefox on the SHARED Xpra screen (linux-package-design §8 item 5).
# The Xpra server is the shared polymath-xpra service (display :100,
# started by `prun display start` before the app); this container only
# runs the browser. DISPLAY=:100 and the socket volume
# (polymath-xpra-sockets:/tmp/.X11-unix) come from the launcher
# (dashboard desktop-app-run / prun display:xpra argv) — never from
# this container. Do NOT start another Xpra server here: two servers
# would fight over :100/10000 (the pre-rewire bug).
set -e
export HOME=/home/polymath
mkdir -p "$HOME"
exec firefox-esr
