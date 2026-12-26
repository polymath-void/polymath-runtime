#!/bin/bash
# extract-engine.sh — install the bundled engine binaries (laptop adapter).
# Extracts the 5 verified toolchain tarballs + the crun binary into
# resources/runtime/{bin,cni/bin}. Idempotent: a component is skipped
# when its marker file exists. The tarballs' sha256 was already verified
# (fetch step); this script only extracts. The `runc` symlink points at
# PLAIN crun — the VM's crun-nokeyring wrapper is sandbox-only and does
# NOT apply on the laptop.
# Usage: ./extract-engine.sh
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNTIME="$PROJECT/resources/runtime"
BIN="$RUNTIME/bin"
CNI="$RUNTIME/cni/bin"

mkdir -p "$BIN" "$CNI"

extract() { # extract <marker> <archive> <dest-dir> [strip-components]
    local marker="$1" archive="$2" dest="$3" strip="${4:-}"
    if [ -f "$RUNTIME/$marker" ]; then
        echo "SKIP (already extracted): $marker"
        return 0
    fi
    if [ ! -f "$archive" ]; then
        echo "ERROR: missing archive $archive" >&2
        return 1
    fi
    echo "EXTRACT $archive -> $dest"
    if [ -n "$strip" ]; then
        tar -xzf "$archive" -C "$dest" --strip-components="$strip" || return 1
    else
        tar -xzf "$archive" -C "$dest" || return 1
    fi
    touch "$RUNTIME/$marker"
    echo "OK: $marker"
}

# containerd 2.4.4: tarball holds bin/ (containerd, ctr, containerd-shim-...).
extract .extracted-containerd-2.4.4 \
    "$RUNTIME/containerd-2.4.4-linux-amd64.tar.gz" "$BIN" 1 || exit 1
# nerdctl 2.4.4: tarball holds nerdctl + nerdctl-full helpers at top level.
extract .extracted-nerdctl-2.4.4 \
    "$RUNTIME/nerdctl-2.4.4-linux-amd64.tar.gz" "$BIN" || exit 1
# CNI plugins 1.10.0: tarball holds the plugin binaries at top level.
extract .extracted-cni-1.10.0 \
    "$RUNTIME/cni-plugins-linux-amd64-v1.10.0.tgz" "$CNI" || exit 1
# buildkit v0.35.2: tarball holds bin/ (buildkitd, buildctl, ...).
extract .extracted-buildkit-v0.35.2 \
    "$RUNTIME/buildkit-v0.35.2.linux-amd64.tar.gz" "$BIN" 1 || exit 1
# crun 1.32: a single static binary, not a tarball.
if [ -f "$RUNTIME/.extracted-crun-1.32" ]; then
    echo "SKIP (already extracted): .extracted-crun-1.32"
else
    cp "$RUNTIME/crun-1.32-linux-amd64" "$BIN/crun" || exit 1
    chmod +x "$BIN/crun" || exit 1
    touch "$RUNTIME/.extracted-crun-1.32"
    echo "OK: .extracted-crun-1.32"
fi

# The containerd shim resolves the OCI runtime binary ("runc") via PATH.
# Point it at crun-laptop (the devpts-gid wrapper), which execs plain
# crun after rewriting the spec. See crun-laptop for why.
cp "$PROJECT/engine/adapters/laptop/crun-laptop" "$BIN/crun-laptop" || exit 1
chmod +x "$BIN/crun-laptop" || exit 1
ln -sf crun-laptop "$BIN/runc"
chmod +x "$BIN/containerd" "$BIN/nerdctl" "$BIN/buildkitd" "$BIN/buildctl" \
    "$BIN/containerd-shim-runc-v2" "$BIN/ctr" 2>/dev/null || true

echo "--- versions ---"
"$BIN/containerd" --version
"$BIN/nerdctl" --version
"$BIN/buildkitd" --version
"$BIN/crun" --version | head -n 1
echo "extract-engine.sh DONE"
