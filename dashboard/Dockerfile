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
COPY desktop-catalog.json /app/desktop-catalog.json
COPY public/ /app/public/
# State lives in the workspace, not in the image: mount
# <project>/dashboard/state on /app/state at run time so jobs, logs and
# the project registry survive container restarts and VM restarts.
# (No RUN step: /app/state is a runtime mount, and the copied files only
# need to be readable by the polymath user. Keeping the build to file
# operations only — a RUN step needs a build container, which is the
# slow/flaky part of builds in this sandbox.)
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
