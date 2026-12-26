#!/bin/bash
# Terminal app — plain exec xterm. DISPLAY comes from prun (:100, the
# shared Xpra screen); no -e wrapper needed, xterm runs the user's shell.
set -e
export HOME=/home/polymath
mkdir -p "$HOME"
exec xterm
