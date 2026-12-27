# Generic app-runner image — ONE image for every .deb/apt app.
# No per-app Dockerfile. The app is installed at RUNTIME by apt inside a
# container from this image, then the container is committed to a per-app
# image (nerdctl commit). See docs/self-service-install-design.md §0.2b.
FROM polymath/runtime:base-bookworm
# Standard GUI runtime set (same for every GUI app): D-Bus + X cursor.
# Installed at image build time so the runtime install is fast.
RUN apt-get update -qq && apt-get install -y --no-install-recommends dbus libxcursor1 && apt-get clean && rm -rf /var/lib/apt/lists/*
# The app runs as user polymath (never root — Chrome refuses root).
RUN (id polymath 2>/dev/null || useradd -m -s /bin/bash polymath) && mkdir -p /home/polymath && chown -R polymath:polymath /home/polymath
COPY polymath-app-run /usr/local/bin/polymath-app-run
RUN chmod 755 /usr/local/bin/polymath-app-run
