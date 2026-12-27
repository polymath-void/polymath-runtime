#!/bin/bash
# Build polymath-runtime_0.1.1-1_amd64.deb from the repo tree.
# Follows docs/linux-package-design.md exactly (§2a layout, §3 Depends,
# §4 maintainer scripts, §5 unit + desktop file). Reproducible: re-running
# it rebuilds prun from source and re-stages the tree from scratch.
# Usage: packaging/build.sh  (run from anywhere; output in packaging/)
# The build never downloads anything and never writes a proxy value
# anywhere: prun is built --offline --locked from the vendored cache,
# and the .deb is checked afterwards for credential-shaped strings.
set -eu
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKGDIR="$ROOT/packaging"
STAGE="$PKGDIR/polymath-runtime_0.1.1-1"
DEB="$PKGDIR/polymath-runtime_0.1.1-1_amd64.deb"
LIB="/usr/lib/polymath-runtime"

# --- 0. Rebuild prun from the merged 0.1.1 source (offline, vendored). ---
export PATH="$HOME/.cargo/bin:$PATH"
# Run cargo FROM prun/: rustup only applies prun/rust-toolchain.toml
# (channel 1.99.1) when the working directory is inside prun/. A
# --manifest-path build run from elsewhere silently uses the default
# toolchain instead of the pin. (2026-12-27 .deb follow-up: the old
# --manifest-path form ran from the caller's cwd.)
(cd "$ROOT/prun" && cargo build --release --offline --locked)
PRUN_BIN="$ROOT/prun/target/release/prun"
PRUN_VER="$("$PRUN_BIN" --version)"
[ "$PRUN_VER" = "prun 0.1.1" ] || { echo "ERROR: built prun reports '$PRUN_VER', want 'prun 0.1.1'" >&2; exit 1; }

# --- 1. Stage the payload from scratch. ---
rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN" \
  "$STAGE/usr/bin" \
  "$STAGE$LIB/resources/runtime/bin" \
  "$STAGE$LIB/resources/runtime/cni/bin" \
  "$STAGE$LIB/engine/adapters/laptop" \
  "$STAGE$LIB/dashboard/public" \
  "$STAGE$LIB/images/base" \
  "$STAGE$LIB/images/node" \
  "$STAGE$LIB/images/rust" \
  "$STAGE$LIB/images/xpra" \
  "$STAGE$LIB/apps" \
  "$STAGE/usr/lib/systemd/user" \
  "$STAGE/usr/share/applications" \
  "$STAGE/usr/share/icons/hicolor/128x128/apps"

# prun + desktop shim.
cp -a "$PRUN_BIN" "$STAGE/usr/bin/prun"
cat > "$STAGE/usr/bin/polymath-desktop" <<'EOF'
#!/bin/bash
# polymath-desktop — open the runtime desktop (decision #54).
# The packaged prun resolves its home to /usr/lib/polymath-runtime
# (compiled-in fallback) — but the user's old ~/polymath-runtime
# would still win via $POLYMATH_HOME, so set both vars for our
# children only. The user's tree and ~/.profile are never touched.
export POLYMATH_HOME=/usr/lib/polymath-runtime
export POLYMATH_STATE_DIR="$HOME/polymath-runtime/state"
exec /usr/bin/prun desktop "$@"
EOF
chmod 755 "$STAGE/usr/bin/polymath-desktop"

# Engine binaries (§2a shipped set only — no qemu, no containerd-stress,
# no crun-nokeyring, no tarballs).
for b in containerd ctr nerdctl crun containerd-shim-runc-v2 buildkitd \
         buildctl buildkit-runc buildkit-cni-bridge buildkit-cni-firewall \
         buildkit-cni-host-local buildkit-cni-loopback \
         containerd-rootless.sh containerd-rootless-setuptool.sh; do
  cp -a "$ROOT/resources/runtime/bin/$b" "$STAGE$LIB/resources/runtime/bin/$b"
done
# The shim resolves OCI runtime `runc` via PATH: point it at the laptop
# wrapper (NOT plain crun — the wrapper rewrites the devpts gid).
ln -s crun-laptop "$STAGE$LIB/resources/runtime/bin/runc"

# CNI plugins: ship all, drop none (18 plugins + LICENSE + README.md).
cp -a "$ROOT/resources/runtime/cni/bin/." "$STAGE$LIB/resources/runtime/cni/bin/"

# Laptop adapter (the whole dir; nerdctl.toml re-templated below).
cp -a "$ROOT/engine/adapters/laptop/." "$STAGE$LIB/engine/adapters/laptop/"
# §8 item 3: cni_path must point at the packaged path, not the
# hard-coded /home/polymath/polymath-runtime/… in the repo copy.
sed -i 's|/home/polymath/polymath-runtime/resources/runtime/cni/bin|/usr/lib/polymath-runtime/resources/runtime/cni/bin|' \
  "$STAGE$LIB/engine/adapters/laptop/nerdctl.toml"
grep -q 'cni_path = "/usr/lib/polymath-runtime/resources/runtime/cni/bin"' \
  "$STAGE$LIB/engine/adapters/laptop/nerdctl.toml" \
  || { echo "ERROR: nerdctl.toml re-template failed" >&2; exit 1; }
grep -q '/home/polymath' "$STAGE$LIB/engine/adapters/laptop/nerdctl.toml" \
  && { echo "ERROR: nerdctl.toml still mentions /home/polymath" >&2; exit 1; } || true

# Dashboard (server + frontend + build inputs + laptop start script).
cp -a "$ROOT/dashboard/server.mjs" "$STAGE$LIB/dashboard/server.mjs"
cp -a "$ROOT/dashboard/public/." "$STAGE$LIB/dashboard/public/"
cp -a "$ROOT/dashboard/Dockerfile" "$ROOT/dashboard/package.json" \
      "$ROOT/dashboard/desktop-catalog.json" "$ROOT/dashboard/start-dashboard-laptop.sh" \
      "$STAGE$LIB/dashboard/"

# images: text build inputs only (Dockerfile*, packages.txt, xpra keys).
cp -a "$ROOT/images/versions.yaml" "$STAGE$LIB/images/versions.yaml"
cp -a "$ROOT/images/base/Dockerfile.base" "$ROOT/images/base/packages.txt" \
      "$STAGE$LIB/images/base/"
cp -a "$ROOT/images/node/Dockerfile" "$STAGE$LIB/images/node/Dockerfile"
cp -a "$ROOT/images/rust/Dockerfile" "$STAGE$LIB/images/rust/Dockerfile"
cp -a "$ROOT/images/xpra/Dockerfile" "$ROOT/images/xpra/Dockerfile.vm" \
      "$ROOT/images/xpra/xpra.gpg" "$ROOT/images/xpra/xpra.sources" \
      "$ROOT/images/xpra/start-xpra.sh" "$STAGE$LIB/images/xpra/"

# Apps: text build inputs only (polymath.yaml + Dockerfile + start.sh
# where the app has one — jq/neofetch are CLI apps with no start.sh).
for app in terminal firefox files editor calculator image-viewer pdf jq neofetch; do
  mkdir -p "$STAGE$LIB/apps/$app"
  cp -a "$ROOT/apps/$app/polymath.yaml" "$ROOT/apps/$app/Dockerfile" \
        "$STAGE$LIB/apps/$app/"
  [ -f "$ROOT/apps/$app/start.sh" ] \
    && cp -a "$ROOT/apps/$app/start.sh" "$STAGE$LIB/apps/$app/"
done

# Systemd user unit (disabled by default) + desktop file + icon.
cat > "$STAGE/usr/lib/systemd/user/polymath-runtime.service" <<'EOF'
[Unit]
Description=Polymath Runtime engine (rootless containerd + buildkitd)
After=network-online.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/lib/polymath-runtime/engine/adapters/laptop/start-engine.sh
ExecStart=/usr/lib/polymath-runtime/engine/adapters/laptop/start-buildkit.sh
ExecStop=/usr/lib/polymath-runtime/engine/adapters/laptop/stop-buildkit.sh
ExecStop=/usr/lib/polymath-runtime/engine/adapters/laptop/stop-engine.sh
[Install]
WantedBy=default.target
EOF
cat > "$STAGE/usr/share/applications/polymath-desktop.desktop" <<'EOF'
[Desktop Entry]
Name=Polymath Desktop
Comment=Polymath Runtime desktop — Docker apps on the shared Xpra screen
Exec=/usr/bin/polymath-desktop
Icon=polymath-dashboard
Terminal=false
Type=Application
Categories=System;
StartupWMClass=polymath-desktop
EOF
cp -a "$PKGDIR/polymath-dashboard.png" \
  "$STAGE/usr/share/icons/hicolor/128x128/apps/polymath-dashboard.png"

# --- 2. Forbidden-content checks BEFORE the .deb exists. ---
# No image tarball, no .deb, no rootfs.tar, no toolchain tarball.
if find "$STAGE" \( -name '*.tar' -o -name '*.tar.gz' -o -name '*.tar.xz' \
     -o -name '*.deb' -o -name 'rootfs.tar' -o -name '*.tmp' \) -print -quit | grep -q .; then
  echo "ERROR: forbidden build artifact in staging:" >&2
  find "$STAGE" \( -name '*.tar' -o -name '*.tar.gz' -o -name '*.tar.xz' \
    -o -name '*.deb' -o -name 'rootfs.tar' \) >&2
  exit 1
fi
# No proxy credential anywhere (hostname alone is fine; a userinfo
# `://user:pass@` is not). Scan text files only.
if grep -rInE '://[^/[:space:]]+:[^/[:space:]]+@' "$STAGE" 2>/dev/null | grep -v Binary | grep -q .; then
  echo "ERROR: credential-shaped URL in staging:" >&2
  grep -rInE '://[^/[:space:]]+:[^/[:space:]]+@' "$STAGE" 2>/dev/null | head >&2
  exit 1
fi

# --- 3. DEBIAN control + maintainer scripts. ---
INSTALLED_SIZE="$(du -sk "$STAGE" --exclude=DEBIAN | cut -f1)"
cat > "$STAGE/DEBIAN/control" <<EOF
Package: polymath-runtime
Version: 0.1.1-1
Section: utils
Priority: optional
Architecture: amd64
Maintainer: Anisur Rahaman Shuvo <shuvops@gmail.com>
Depends: libc6, libgcc-s1, uidmap, python3
Recommends: chromium
Suggests: fakeroot
Installed-Size: $INSTALLED_SIZE
Description: Polymath Runtime — self-built rootless container runtime with GUI desktop
 Polymath Runtime is a self-built Docker runtime (containerd + nerdctl +
 crun, built end to end — NOT docker.io) with its own runner (prun),
 a web dashboard, and a GUI desktop engine: apps run in containers and
 draw on a shared Xpra screen, opened by default as a native desktop
 window (polymath-desktop). The browser is remote-access only.
 .
 First run builds the images from the shipped Dockerfiles (10-20 min,
 network required); nothing is downloaded at install time.
EOF

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/bash
# postinst for polymath-runtime — one-time host setup (linux-package-design §4).
# Runs as root (dpkg). Determines the install user as $SUDO_USER, else the
# first user with uid >= 1000. DPKG_ROOT (dpkg --root test installs) prefixes
# every /etc path; a real install has it unset.
set -e
ROOT="${DPKG_ROOT:-}"
USER_NAME="${SUDO_USER:-}"
if [ -z "$USER_NAME" ]; then
  USER_NAME="$(getent passwd 2>/dev/null | awk -F: '$3 >= 1000 && $3 < 65534 {print $1; exit}')"
fi
if [ -z "$USER_NAME" ]; then
  echo "polymath-runtime: no install user found (no SUDO_USER, no uid >= 1000) — skipping host setup" >&2
  exit 0
fi
case "$1" in
  configure)
    # 1. /etc/cni exists and is writable by the user (the nerdctl
    # createRuntime OCI hook mkdirs it and fails "permission denied"
    # without this).
    mkdir -p "$ROOT/etc/cni"
    chown -R "$USER_NAME:$USER_NAME" "$ROOT/etc/cni" 2>/dev/null || true
    # 2. subuid/subgid ranges — append only, never rewrite the files.
    for f in subuid subgid; do
      touch "$ROOT/etc/$f"
      if ! grep -q "^$USER_NAME:" "$ROOT/etc/$f" 2>/dev/null; then
        echo "$USER_NAME:100000:65536" >> "$ROOT/etc/$f"
      fi
    done
    # 3. Unprivileged ports (rootless cannot bind :80 otherwise):
    # sysctl drop-in + apply (apply only on a real install).
    mkdir -p "$ROOT/etc/sysctl.d"
    printf 'net.ipv4.ip_unprivileged_port_start=0\n' > "$ROOT/etc/sysctl.d/99-polymath-runtime.conf"
    if [ -z "$ROOT" ]; then
      sysctl -p "$ROOT/etc/sysctl.d/99-polymath-runtime.conf" >/dev/null 2>&1 || \
        echo "polymath-runtime: could not apply sysctl — run: sysctl -p /etc/sysctl.d/99-polymath-runtime.conf" >&2
    fi
    # 5. Warn if ~/bin/prun shadows /usr/bin/prun (dpkg cannot remove it).
    USER_HOME="$(getent passwd "$USER_NAME" 2>/dev/null | cut -d: -f6)"
    if [ -n "$USER_HOME" ] && [ -x "$USER_HOME/bin/prun" ]; then
      echo "polymath-runtime: WARNING: $USER_HOME/bin/prun shadows /usr/bin/prun on PATH — move it aside for the packaged prun to run" >&2
    fi
    # 6. First-run instructions.
    cat <<EOT
polymath-runtime 0.1.1 installed.
  Open the desktop:  polymath-desktop
  Check the version: prun --version
  (The engine starts on demand; nothing starts on boot unless you run
   systemctl --user enable polymath-runtime and loginctl enable-linger $USER_NAME.)
EOT
    ;;
esac
exit 0
EOF

cat > "$STAGE/DEBIAN/prerm" <<'EOF'
#!/bin/bash
# prerm for polymath-runtime (linux-package-design §4): best-effort stop
# of the user service; never aborts the removal, never stops containers.
set -e
ROOT="${DPKG_ROOT:-}"
case "$1" in
  remove)
    USER_NAME="${SUDO_USER:-$(getent passwd 2>/dev/null | awk -F: '$3 >= 1000 && $3 < 65534 {print $1; exit}')}"
    if [ -n "$USER_NAME" ]; then
      if [ -z "$ROOT" ]; then
        runuser -u "$USER_NAME" -- systemctl --user stop polymath-runtime 2>/dev/null || true
      fi
      USER_HOME="$(getent passwd "$USER_NAME" 2>/dev/null | cut -d: -f6)"
      if [ -n "$USER_HOME" ] && [ -f "$USER_HOME/polymath-runtime/state/containerd/containerd.pid" ] \
         && kill -0 "$(cat "$USER_HOME/polymath-runtime/state/containerd/containerd.pid")" 2>/dev/null; then
        echo "polymath-runtime: WARNING: the engine is still running — removal orphans running containers until the engine is restarted" >&2
      fi
    fi
    ;;
esac
exit 0
EOF

cat > "$STAGE/DEBIAN/postrm" <<'EOF'
#!/bin/bash
# postrm for polymath-runtime (linux-package-design §4): dpkg already
# removed the payload; this only prints what stays behind on purge.
set -e
case "$1" in
  purge)
    cat <<'EOT'
polymath-runtime purged. Left in place (remove by hand if you want them gone):
  $HOME/polymath-runtime/   (engine state, images, containers, dashboard state)
  /etc/subuid, /etc/subgid  (the install-user range — other tools may use it)
  /etc/cni/                 (CNI config dir)
  /etc/sysctl.d/99-polymath-runtime.conf
EOT
    ;;
esac
exit 0
EOF
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm" "$STAGE/DEBIAN/postrm"

# --- 4. Build the .deb (xz, root-owned files). ---
# The repo tree is setgid (2770) and some repo files lost their +x
# through sync; dpkg-deb requires the control dir <=0775, and package
# files should be 0644/0755, so normalize modes in the staging tree:
# everything 0644 first, then the executables 0755.
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +
chmod 755 "$STAGE/usr/bin/prun" "$STAGE/usr/bin/polymath-desktop"
# -type f: skips the `runc` symlink (it points at the adapter's
# crun-laptop, so chmod would follow it out of bin/ and fail).
find "$STAGE$LIB/resources/runtime/bin" -type f -exec chmod 755 {} +
# CNI plugins only — LICENSE/README.md stay 0644.
find "$STAGE$LIB/resources/runtime/cni/bin" -type f \
  ! -name LICENSE ! -name README.md -exec chmod 755 {} +
chmod 755 "$STAGE$LIB/engine/adapters/laptop/"*.sh \
  "$STAGE$LIB/engine/adapters/laptop/crun-laptop"
chmod 755 "$STAGE$LIB/dashboard/start-dashboard-laptop.sh" \
  "$STAGE$LIB/images/xpra/start-xpra.sh"
chmod 755 "$STAGE$LIB/apps/"*/start.sh
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm" "$STAGE/DEBIAN/postrm"
rm -f "$DEB"
dpkg-deb --root-owner-group --build "$STAGE" "$DEB"
ls -la "$DEB"
sha256sum "$DEB"
dpkg-deb --info "$DEB"
