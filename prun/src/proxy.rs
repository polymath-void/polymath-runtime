//! Egress proxy environment helpers, BuildKit `--build-arg` / `--add-host`
//! wiring, and dry-run credential masking (extracted from engine.rs, ADR-005).

/// Proxy env vars passed into container runs and BuildKit builds.
pub const PROXY_ENV_KEYS: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// The egress proxy's hostname as used in VM proxy env vars.
const EGRESS_PROXY_HOST: &str = "hatch-egress-proxy";

/// Pass host proxy env vars into container runs (only vars set on the host).
pub fn proxy_env_args() -> Vec<String> {
    let mut args = Vec::new();
    for key in PROXY_ENV_KEYS {
        if let Ok(value) = std::env::var(key) {
            args.push("--env".to_string());
            args.push(format!("{}={}", key, value));
        }
    }
    args
}

/// `--add-host` value pinning the egress proxy hostname to its live IPv4
/// gateway address from `/etc/hosts` (returns None when absent, e.g. laptop).
pub fn egress_proxy_add_host_with(hosts_content: &str) -> Option<String> {
    for line in hosts_content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let ip = match parts.next() {
            Some(ip) => ip,
            None => continue,
        };
        if parts.any(|name| name == EGRESS_PROXY_HOST) && ip.contains('.') {
            return Some(format!("{}:{}", EGRESS_PROXY_HOST, ip));
        }
    }
    None
}

pub fn egress_proxy_add_host() -> Option<String> {
    let content = std::fs::read_to_string("/etc/hosts").ok()?;
    egress_proxy_add_host_with(&content)
}

/// `--build-arg KEY=value` pairs for the proxy vars returned by `get`.
pub fn proxy_build_args_with<F: Fn(&str) -> Option<String>>(get: F) -> Vec<String> {
    let mut args = Vec::new();
    for key in PROXY_ENV_KEYS {
        if let Some(value) = get(key) {
            args.push("--build-arg".to_string());
            args.push(format!("{}={}", key, value));
        }
    }
    args
}

pub fn proxy_build_args() -> Vec<String> {
    proxy_build_args_with(|k| std::env::var(k).ok())
}

/// Mask proxy values and embedded credential URLs in an argv for display.
pub fn mask_proxy_values(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut after_flag = false;
    for arg in args {
        if after_flag {
            after_flag = false;
            out.push(mask_proxy_assignment(arg));
            continue;
        }
        match arg.as_str() {
            "--build-arg" | "--env" | "-e" => {
                after_flag = true;
                out.push(arg.clone());
                continue;
            }
            _ => out.push(mask_proxy_assignment(arg)),
        }
    }
    out
}

/// Scrub `scheme://user:pass@host` userinfo in free text.
pub fn mask_credential_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(scheme_end) = rest.find("://") {
        let after_scheme = &rest[scheme_end + 3..];
        let mut at = None;
        for (i, c) in after_scheme.char_indices() {
            if c == '@' {
                at = Some(i);
                break;
            }
            if c == '/' || c == '?' || c == '#' || c.is_whitespace() {
                break;
            }
        }
        match at {
            Some(i) if i > 0 => {
                out.push_str(&rest[..scheme_end + 3]);
                out.push_str("***@");
                rest = &after_scheme[i + 1..];
            }
            _ => {
                out.push_str(&rest[..scheme_end + 3]);
                rest = after_scheme;
            }
        }
    }
    out.push_str(rest);
    out
}

fn mask_proxy_assignment(arg: &str) -> String {
    for prefix in ["--env=", "--build-arg=", "-e="] {
        if let Some(rest) = arg.strip_prefix(prefix) {
            return format!("{}{}", prefix, mask_proxy_assignment(rest));
        }
    }
    if let Some((key, _)) = arg.split_once('=') {
        if PROXY_ENV_KEYS.contains(&key) {
            return format!("{}=***", key);
        }
    }
    mask_credential_urls(arg)
}
