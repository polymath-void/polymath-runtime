# App image for neofetch (Phase 1 CLI proof, decision #39/#40).
# Install happens at image-build time, never at run time.
# No proxy value lives in this file and no ENV sets one: the egress
# proxy reaches the build only as BuildKit build args passed by prun
# (`prun build --app` reads them from the host env by reference).
FROM polymath/runtime:base-bookworm
RUN apt-get update \
    && apt-get install -y neofetch \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*
