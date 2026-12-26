# App image for jq (open-source JSON tool, GitHub jqlang/jq, also an apt
# package). Install happens at image-build time, never at run time.
#
# NOTE — why dpkg, not apt-get install (2026-12-25):
# apt inside a BuildKit build cannot authenticate to the VM egress proxy:
# the proxy credential is injected FRESH into every new process/shell
# (proven: two back-to-back exec calls got different credentials), so
# the credential prun passes as a build-arg is already stale by the time
# the build container's apt runs -> 407 Proxy Authentication Required.
# Host curl works because it runs in the shell that owns the fresh
# credential. So the .debs are downloaded on the HOST (debs/) and
# installed here with dpkg -i. No network is needed inside the build,
# and no credential ever enters the image.
#   jq 1.6-2.1+deb12u2 <- libjq1 1.6-2.1+deb12u2 <- libonig5 6.9.8-1
#   (libc6 already in the base image). Source: deb.debian.org bookworm.
FROM polymath/runtime:base-bookworm
COPY debs/ /tmp/debs/
RUN dpkg -i /tmp/debs/*.deb && rm -rf /tmp/debs
