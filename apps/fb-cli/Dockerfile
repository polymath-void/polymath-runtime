# fb-cli — Rust CLI as a Polymath container app (same pattern as terminal).
# Build stage: Rust toolchain image; cargo downloads crates from crates.io
# (the laptop build has network; no vendored dir is shipped — the GitHub
# repo does not track vendor/ and the VM copy is 232MB).
FROM polymath/runtime:rust-1.99.1 AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY tests ./tests
RUN cargo build --release --locked
# Runtime stage: slim base, just the binary.
FROM polymath/runtime:base-bookworm
USER root
COPY --from=build /src/target/release/fb-cli /usr/local/bin/fb-cli
RUN chmod 755 /usr/local/bin/fb-cli && mkdir -p /home/polymath/.config && chown -R polymath:polymath /home/polymath
USER polymath
ENTRYPOINT ["fb-cli"]
