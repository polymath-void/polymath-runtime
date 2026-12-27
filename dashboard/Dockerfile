# Polymath Runtime dashboard — container from day one (decision #19).
# FROM our own self-built node image. No host Node dependency at run time,
# no Docker Hub pull at run time. The node image itself is built by
# images/node/Dockerfile from the pinned official tarball (versions.yaml).
# NOTE: no `# syntax=docker/dockerfile:1` directive here, on purpose.
# That directive makes buildkit run the dockerfile frontend as a gateway
# CONTAINER; in this sandbox that container's creation fails with
# "ioctl SIOCSIFFLAGS: Operation not permitted" (crun cannot bring up
# `lo` in a fresh net namespace — no CAP_NET_ADMIN). Without the
# directive buildkit uses its built-in frontend (in-process, no
# container) and the build works. The node/rust/base Dockerfiles omit it
# for the same reason (verified 2026-12-24).
FROM polymath/runtime:node-22.24.0

USER root
WORKDIR /app
COPY server.mjs /app/server.mjs
COPY lib/ /app/lib/
COPY desktop-catalog.json /app/desktop-catalog.json
COPY install-catalog.json /app/install-catalog.json
COPY apt-known.json /app/apt-known.json
COPY public/ /app/public/
# git + curl (self-service install needs both INSIDE the image: git for
# the GitHub clone, curl for the .deb URL download — both run as plain
# execFile calls from server.mjs, so they must be in the image, not on
# the host). jq + neofetch are part of the SAME closure: the O-L3
# host-command tiles run them inside the container (the laptop image
# already had them; this backports them to the VM image — 2026-12-27
# .deb follow-up). Installed from a host-downloaded .deb closure (dpkg -i, no
# network in the build): apt inside a BuildKit build cannot be trusted
# on the VM (egress proxy 407 — the credential goes stale per-process),
# so the .debs are downloaded by a bookworm probe container and COPY'd
# in — the same closure pattern as apps/jq and apps/terminal.
# Regenerate dashboard/debs/ with dashboard/fetch-tool-debs.sh (the
# .debs are NOT committed — see .gitignore *.deb).
# The RUN step below is a local dpkg -i (no network); RUN steps are
# proven to work in this sandbox by the install builds' generated
# Dockerfiles, which RUN dpkg -i the same way.
COPY debs/ /tmp/debs/
# --force-depends is REQUIRED here, not a shortcut: the node base image's
# dpkg status database is EMPTY (0 entries — `dpkg -l` shows nothing, not
# even dpkg or libc6), so plain `dpkg -i` refuses every package whose
# Pre-Depends names dpkg (perl, perl-modules — "dpkg is not installed").
# The base-bookworm image's db is healthy (88 entries); the node image
# build wiped it. That is a separate node-image bug (report it; the node
# image needs a rebuild with the db intact). --force-depends is safe
# HERE because the closure was resolved by apt (all deps downloaded) and
# the base libraries are present in the image, just unrecorded — proven
# by `git --version` (2.39.5) + `curl --version` (7.88.1) + a real
# `git clone` working after this exact install.
RUN dpkg -i --force-depends /tmp/debs/*.deb && rm -rf /tmp/debs
# State lives in the workspace, not in the image: mount
# <project>/dashboard/state on /app/state at run time so jobs, logs and
# the project registry survive container restarts and VM restarts.
# (/app/state is a runtime mount, not a build step. The one RUN step
# above (dpkg -i) is a local install with no network — RUN steps work
# in this sandbox, the install builds prove it; only apt-with-network
# inside a build is untrustworthy here, hence the closure.)
USER polymath

# The engine (containerd socket + nerdctl binary) is mounted at run time
# by start-dashboard.sh --container; the server reads them from env:
#   POLYMATH_HOME=/opt/polymath-runtime
#   NERDCTL_BIN=/opt/engine/bin/nerdctl
#   NERDCTL_TOML=/opt/polymath-runtime/engine/adapters/sandbox-vm/nerdctl.toml
ENV POLYMATH_HOME=/opt/polymath-runtime
ENV PORT=8888
EXPOSE 8888
CMD ["node", "server.mjs"]
