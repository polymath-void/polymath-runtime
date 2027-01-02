//! fb-cli binary — thin wrapper around the library `run()`.
//! Exit code comes from the error model (PLAN §5): 0 ok, 1 usage /
//! validation, 2 auth, 3 permission, 4 rate-limited, 5 API/transport.

#[tokio::main]
async fn main() {
    std::process::exit(fb_cli::run().await);
}
