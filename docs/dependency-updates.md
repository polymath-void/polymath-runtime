# Dependency updates without full re-download / rebuild

Date: 2026-12-24, updated 2026-12-24 ~08:45. Status: the Rust
pattern below is SUPERSEDED by `cargo vendor` (§3a) — implemented and
PROVEN by the fb-cli pilot (prun run + prun test both exit 0,
2026-12-24 ~08:43). The host-fetch / seeded-volume pattern (§3) is
kept for the record; it is no longer the Rust path. The prun sync
step (§5) is reshaped by vendor (see §3a) and not built as designed.
Question it answers: when a project's dependencies change, do we
download everything again and rebuild the image? Answer: no — see §3.

## 1. The problem

Today the deps volume is seeded once (a full copy of the host cache)
and the fixture builds `--offline` from it. When the lockfile changes
(a new crate, a new npm package), the volume is stale and the build
fails offline. The naive fix — re-seed the whole volume and rebuild —
is wasteful: it re-downloads hundreds of MB and rebuilds an image
whose toolchain did not change.

Three things change at different rates and must be versioned
independently:

| thing | changes when | cost of changing it |
|---|---|---|
| toolchain image (`rust-1.99.1`) | toolchain bump (rare, explicit) | image rebuild (~4 min) |
| deps volume (per project) | lockfile change (frequent) | delta sync (seconds) |
| source | every commit | fresh copy each run (already) |

A dependency update must touch ONLY the deps volume. It must never
rebuild the image.

## 2. Root-cause status: why container cargo cannot fetch

This is the fact the pattern is built around. Evidence (all
2026-12-24, all verified by direct test):

| test | result |
|---|---|
| host cargo 1.99, fresh `CARGO_HOME`, via proxy | exit 0 in 1.5 s — fetches fine |
| container cargo 1.99, via proxy | exit 101 — CONNECT ok, transfer stalls at 0 bytes in 30 s, all retries fail |
| container cargo 1.99, via proxy (re-test ~07:22) | exit 0 in ~2 s — plain, multiplexing-off, and debug runs ALL work. The earlier stall was transient, not a container defect. |
| container cargo 1.99, direct (no proxy) | exit 0, but slow — 30 s stalls per attempt, succeeds after retries |
| container apt-get update, via proxy | 15.8 MB in 8 s — works |
| container npm ci (Hub), via proxy | works (~10 min of downloads) |
| host cargo config / `CARGO_*` env | none exists — host works on defaults |
| DNS (`/etc/resolv.conf`, `index.crates.io`, proxy) | identical host vs container |
| cargo binary linkage (`ldd`) | both static for curl/TLS — no library difference |
| cargo version | same binary, 1.99.1 (5f94df478), host and container |

Ruled out: cargo config, DNS, cargo version, linked libraries,
and any persistent container defect — the stall was a transient in
the proxy / CDN path (it failed ~07:11, worked 3× in a row ~07:22
with nothing changed in the container or the binary).

CORRECTION (deep research 2026-12-24 ~07:32): HTTP multiplexing
was NOT ruled out — it WAS a real cause. Under HTTP/2 the abort
closes only the stream, so the retry reuses the same slow TCP
connection (confirmed 2026-12-15 with cargo 1.99 through a logging
proxy; precedents cargo#12202, cargo#6513). `CARGO_HTTP_MULTIPLEXING=false`
closes the connection so the retry gets a fresh one. The plain
re-test working only meant the proxy had recovered that time. The
image now sets the research's recommended values as ENV:
`CARGO_HTTP_MULTIPLEXING=false`, `CARGO_HTTP_TIMEOUT=60`,
`CARGO_HTTP_LOW_SPEED_LIMIT=102400`, `CARGO_NET_RETRY=3`.

Consequence: the pattern must NOT depend on the container fetching
Rust deps at build time, because the proxy path has stalled before
and can stall again — but container-fetch is a viable fallback, not
a broken path. Host-fetch + offline container build stays the
RELIABLE design; if the network mystery is ever solved, Rust can
move to container-fetch like Node — the pattern allows that per
language without changing the rest.

## 3a. Rust: `cargo vendor` is the primary pattern (supersedes §3)

The standard pattern (research 2026-12-24 ~07:32, approved by Shuvo
~07:35) is `cargo vendor` + `--offline --locked`, and it is what the
fb-cli pilot runs. The vendor directory lives IN the source tree
(`fb-cli/vendor/`, 221 crates, 232 MB), versioned with the source,
so a dependency update is:

1. **Re-vendor on the host** when the lockfile changes
   (`cargo vendor` — incremental by nature, downloads only missing
   crates). The vendor dir ships with the source copy into the
   container, so there is no seeded deps volume and no separate
   sync step for Rust.
2. **Build offline in the container**
   (`cargo build --release --offline --locked`, `cargo test
   --offline --locked`). The container never fetches.
3. **One exact toolchain everywhere** (`rust-toolchain.toml` pins
   the channel; the image tag pins the same version) — never share
   an index cache between cargo versions (cargo#14894: an older
   cargo silently skips newer-schema entries and reports "no
   matching package found").

The deps volume is still used as CARGO_HOME (a writable scratch
dir), but it no longer carries the dependency seed — the vendor dir
does. §5's sync step is therefore NOT needed for Rust; it survives
only as a possible future step for languages without a vendor
equivalent. The gcc vendoring in the rust image (50 .debs, the
hand-stripped minbase has no apt sources / dpkg status) stays until
the proper-base follow-up (stock bookworm-slim or rust:1-bookworm)
replaces the base image.

## 3. The pattern: host fetches, delta sync, offline build

On a lockfile change, prun does four steps. Only the new crates are
downloaded; only the new files are copied; nothing is rebuilt.

1. **Detect.** prun hashes the project's lockfile (`Cargo.lock`,
   `package-lock.json`, …) and compares it with the hash recorded in
   the deps volume (a `.polymath-lock-hash` file inside the volume).
   Match = nothing to do. Mismatch = update.
2. **Fetch (host).** Run the language's fetch on the HOST, where the
   network works. The fetch tools are incremental by nature: `cargo
   fetch` downloads only crates missing from the host cache; `npm`
   downloads only missing packages. A typical update (1–2 new
   crates) costs seconds, not a full download.
3. **Sync delta (host → volume).** Copy ONLY the files that are new
   or changed in the host cache into the deps volume (compare by file
   list / hash — rsync-style). The volume keeps the old crates and
   gains the new ones. Never a full re-copy.
4. **Build (container, offline).** prun runs the build in the
   container from the updated volume (`--offline` for Rust). The
   container never fetches. Then record the new lockfile hash in the
   volume.

Cost of a dependency update: the new crates only. No image rebuild,
no full volume re-seed, no full download.

## 4. Per-language fetch strategy (decided by evidence, not by guess)

| language | fetch where | evidence |
|---|---|---|
| Rust | `cargo vendor` in the source tree + `--offline --locked` container build (§3a) — PRIMARY, proven by the fb-cli pilot | vendor + offline kills the proxy, the CDN, and the index-cache versioning in one move; container-fetch is a fallback (multiplexing=false + generous timeout/low-speed-limit, §2 correction); the old host-fetch/seeded-volume pattern (§3) is superseded |
| Node | container, via proxy | `npm ci` in a container works via proxy (Hub pilot, proven) — no seeding needed; the volume is a cache, not a seed |
| Python / pip | untested | test `pip install` in a container via proxy, then assign to one of the two rows above |
| Go / Java | untested | same — test `go mod download` / maven in a container via proxy first |

A language moves rows only on a passing test, never on an assumption.

## 5. What prun needs (reshaped by vendor — not built as designed)

§3a removes the Rust sync step: re-running `cargo vendor` on a
lockfile change IS the sync, and the vendor dir rides along with
the source copy. A `prun sync` subcommand (or a sync step in `prun
run` / `prun test`) is therefore only a possible future step for
languages without a vendor equivalent — it would do §3 steps 1–4
(lockfile hash → host fetch → delta sync → record hash), with
tests, under the review gate. It is deliberately NOT part of this
design doc's delivery.

## 6. Toolchain bumps (separate from dependency updates)

When the host cargo version changes (e.g. 1.99 → 1.100), the index
cache format may change — that is the 1.99-vs-1.82 lesson (a
1.99-authored cache is unreadable by 1.82). So:

- the toolchain version is pinned in the fixture / image tag, never
  "latest";
- a toolchain bump is an explicit, versioned change: build the
  matching toolchain image (versioned Dockerfile, build-host fetch),
  then re-seed the deps volume under the new (lockfile hash +
  toolchain version) key;
- a dependency update never triggers a toolchain bump, and a
  toolchain bump never re-downloads unchanged crates (the host cache
  is re-read with the new cargo; only the index format is rewritten).

## 7. What stays unproven

- Python / Go / Java fetch behaviour in containers (untested — §4).
- The prun sync step for non-vendor languages (§5) — designed
  here, not built.
- The proper-base follow-up for the rust image (stock
  bookworm-slim or rust:1-bookworm, replacing the hand-stripped
  minbase + vendored gcc .debs).

Resolved since the first draft: the container-cargo stall (§2) is
now understood (transient proxy/CDN path + HTTP/2 multiplexing
reusing a slow connection — multiplexing=false is the fix, set in
the image ENV); the fb-cli pilot proves vendor + offline/locked
end to end (prun run exit 0, prun test exit 0, 87 tests, 2026-12-24
~08:43).
