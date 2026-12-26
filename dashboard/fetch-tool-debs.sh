#!/bin/bash
# fetch-tool-debs.sh — regenerate dashboard/debs/ (the git + curl + neofetch + jq closure).
# The dashboard image needs git (GitHub clone) + curl (.deb URL download)
# + neofetch + jq (O-L3 host-command tiles run them inside the container)
# + ca-certificates + openssl (without them git/curl cannot verify TLS:
# "server certificate verification failed. CAfile: none"). Apt inside a
# BuildKit build cannot be trusted on the VM (egress proxy 407 — the
# credential goes stale per-process, and it expires during the slow
# container creation). So the .debs are downloaded in a throwaway bookworm
# probe container (where the proxy env is fresh) and COPY'd into the image
# with dpkg -i — the same closure pattern as apps/jq and apps/terminal.
# ca-certificates + openssl are NOT in the probe download: the probe's
# apt-get update fails with proxy 407 when the credential expires, so they
# are fetched directly with curl from the host (fast, credential fresh)
# and SHA256-verified against the bookworm Packages index.
# Run from the project root, or anywhere (it resolves PROJECT itself).
# Re-run after a `git clean` / fresh clone, or when git/curl need an
# update. The .debs are NOT committed (see .gitignore *.deb) — this
# script is how a fresh clone rebuilds the dashboard image.
set -u
PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NERDCTL="$PROJECT/resources/runtime/bin/nerdctl"
NERDCTL_TOML="$PROJECT/engine/adapters/sandbox-vm/nerdctl.toml"
STAGING="$PROJECT/dashboard/debs-staging"
OUT="$PROJECT/dashboard/debs"

mkdir -p "$STAGING" "$OUT"
NERDCTL_TOML="$NERDCTL_TOML" "$NERDCTL" --namespace moby run --rm --network host \
  -e HTTP_PROXY -e HTTPS_PROXY -e http_proxy -e https_proxy -e NO_PROXY -e no_proxy \
  -v "$STAGING:/out" polymath/runtime:base-bookworm sh -c \
  'set -e; apt-get update -qq; mkdir -p /out/archives; apt-get install --download-only -y --no-install-recommends -o Dir::Cache::archives=/out/archives git curl neofetch jq' \
  || { echo "probe download failed"; exit 1; }
cp "$STAGING"/archives/*.deb "$OUT"/
chmod a+r "$OUT"/*.deb
rm -rf "$STAGING"
# ca-certificates + openssl via direct curl (probe apt is 407-prone here).
# SHA256 from the bookworm Packages index (20230311+deb12u1 / 3.0.20-1~deb12u2).
cd "$OUT"
curl -s --max-time 60 -O http://deb.debian.org/debian/pool/main/c/ca-certificates/ca-certificates_20230311+deb12u1_all.deb
curl -s --max-time 60 -O http://deb.debian.org/debian/pool/main/o/openssl/openssl_3.0.20-1~deb12u2_amd64.deb
echo "0d5f444f594e48c1e16a41d8fc628a09b24c658916a1274025c2330f2a802bed  ca-certificates_20230311+deb12u1_all.deb" | sha256sum -c -
echo "4d218561dc838de081de97f54584c4a29e77e26c7ed9fe3440d776d8e6071bf9  openssl_3.0.20-1~deb12u2_amd64.deb" | sha256sum -c -
chmod a+r ca-certificates_*.deb openssl_*.deb
echo "debs ready: $(ls "$OUT"/*.deb | wc -l) files, $(du -sh "$OUT" | cut -f1) in $OUT"
