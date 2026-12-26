//! Manifest → runtime version → image tag (scaffold §3).
//!
//! Resolution order (never substitutes):
//! 1. The project's own manifest is the version of record
//!    (`package.json` engines.node, `Cargo.toml` rust-version,
//!    `go.mod` go, `pyproject.toml` requires-python).
//! 2. If the manifest declares nothing, `runtime.version` in
//!    polymath.yaml. If neither declares, FAIL (exit 3).
//! 3. If BOTH declare and their major lines disagree, FAIL (exit 3).
//! 4. Map the requirement to a major line (`>=22.5.0` → `node-22`;
//!    `1.82` → `rust-1.82`) and look up the exact pinned patch in
//!    `images/versions.yaml`. If the versions file is not present yet
//!    (runtime-builder still building), the major tag is returned and
//!    `pinned_version` is None — the caller reports that plainly.

use crate::config::{Language, PolymathConfig};
use crate::ExitError;
use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct ResolvedRuntime {
    pub language: Language,
    /// The requirement string as declared (manifest wins over yaml).
    pub requirement: String,
    /// Major line, e.g. "22" (node) or "1.82" (rust).
    pub line: String,
    /// e.g. polymath/runtime:node-22
    pub tag_major: String,
    /// e.g. polymath/runtime:node-22.24.0 — same as tag_major when no
    /// exact patch is pinned yet.
    pub tag_exact: String,
    /// Exact pinned patch from images/versions.yaml, if found.
    pub pinned_version: Option<String>,
    /// True when polymath.yaml pinned an explicit image.
    pub image_override: bool,
    /// Manifest edition (Cargo.toml), if declared.
    pub edition: Option<String>,
}

/// What the project's own manifest declares.
#[derive(Debug, Default)]
pub struct ManifestInfo {
    pub version: Option<String>,
    pub edition: Option<String>,
}

pub fn read_manifest(project_dir: &Path, language: Language) -> Result<ManifestInfo, ExitError> {
    match language {
        Language::Node => {
            let path = project_dir.join("package.json");
            if !path.exists() {
                return Ok(ManifestInfo::default());
            }
            let text = std::fs::read_to_string(&path).map_err(|e| {
                ExitError::config(format!("cannot read {}: {}", path.display(), e))
            })?;
            let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
                ExitError::config(format!("invalid package.json {}: {}", path.display(), e))
            })?;
            let version = v
                .get("engines")
                .and_then(|e| e.get("node"))
                .and_then(|n| n.as_str())
                .map(|s| s.to_string());
            Ok(ManifestInfo {
                version,
                edition: None,
            })
        }
        Language::Rust => {
            let path = project_dir.join("Cargo.toml");
            if !path.exists() {
                return Ok(ManifestInfo::default());
            }
            let text = std::fs::read_to_string(&path).map_err(|e| {
                ExitError::config(format!("cannot read {}: {}", path.display(), e))
            })?;
            let v: toml::Value = text.parse().map_err(|e| {
                ExitError::config(format!("invalid Cargo.toml {}: {}", path.display(), e))
            })?;
            let package = v.get("package");
            let version = package
                .and_then(|p| p.get("rust-version"))
                .and_then(|r| r.as_str())
                .map(|s| s.to_string());
            let edition = package
                .and_then(|p| p.get("edition"))
                .and_then(|e| e.as_str())
                .map(|s| s.to_string());
            Ok(ManifestInfo { version, edition })
        }
        Language::Python => {
            let path = project_dir.join("pyproject.toml");
            if !path.exists() {
                return Ok(ManifestInfo::default());
            }
            let text = std::fs::read_to_string(&path).map_err(|e| {
                ExitError::config(format!("cannot read {}: {}", path.display(), e))
            })?;
            let v: toml::Value = text.parse().map_err(|e| {
                ExitError::config(format!("invalid pyproject.toml {}: {}", path.display(), e))
            })?;
            let version = v
                .get("project")
                .and_then(|p| p.get("requires-python"))
                .and_then(|r| r.as_str())
                .map(|s| s.to_string());
            Ok(ManifestInfo {
                version,
                edition: None,
            })
        }
        Language::Go => {
            let path = project_dir.join("go.mod");
            if !path.exists() {
                return Ok(ManifestInfo::default());
            }
            let text = std::fs::read_to_string(&path).map_err(|e| {
                ExitError::config(format!("cannot read {}: {}", path.display(), e))
            })?;
            let version = text
                .lines()
                .find_map(|line| {
                    let line = line.trim();
                    line.strip_prefix("go ").map(|v| v.trim().to_string())
                });
            Ok(ManifestInfo {
                version,
                edition: None,
            })
        }
        Language::Jdk => {
            // No single version manifest for JDK projects; the version
            // must come from polymath.yaml until a project declares it.
            Ok(ManifestInfo::default())
        }
    }
}

/// ">=22.5.0" → "22"; "1.82" → "1.82"; "^3.12.1" → "3.12".
/// Node and JDK pin a major; Rust, Python and Go pin major.minor.
pub fn major_line(language: Language, requirement: &str) -> Result<String, ExitError> {
    let cleaned = requirement
        .trim()
        .trim_start_matches(['^', '~', '>', '<', '=', ' ', 'v'])
        .trim_start_matches(['^', '~', '>', '<', '=', ' ']);
    let first_token = cleaned
        .split(|c: char| c == ' ' || c == ',' || c == '|' || c == '&')
        .next()
        .unwrap_or("")
        .trim_start_matches(['^', '~', '>', '<', '=', 'v']);
    let parts: Vec<&str> = first_token.split('.').collect();
    if parts.is_empty() || parts[0].is_empty() || !parts[0].chars().all(|c| c.is_ascii_digit()) {
        return Err(ExitError::config(format!(
            "cannot parse runtime version requirement {:?} for {}",
            requirement,
            language.as_str()
        )));
    }
    let line = match language {
        Language::Node | Language::Jdk => parts[0].to_string(),
        Language::Rust | Language::Python | Language::Go => {
            if parts.len() >= 2 && !parts[1].is_empty() {
                format!("{}.{}", parts[0], parts[1])
            } else {
                parts[0].to_string()
            }
        }
    };
    Ok(line)
}

#[derive(Debug, Deserialize)]
struct VersionsFile {
    #[serde(default)]
    node: Option<ToolchainPin>,
    #[serde(default)]
    rust: Option<ToolchainPin>,
    #[serde(default)]
    python: Option<ToolchainPin>,
    #[serde(default)]
    go: Option<ToolchainPin>,
    #[serde(default)]
    jdk: Option<ToolchainPin>,
}

#[derive(Debug, Deserialize)]
pub struct ToolchainPin {
    pub version: String,
    #[serde(default)]
    pub line: Option<String>,
    #[serde(default)]
    pub sha256: Option<String>,
}

/// Full toolchain pin (version + sha256) for image builds.
#[derive(Debug, Clone)]
pub struct ToolchainPinFull {
    pub version: String,
    pub sha256: String,
}

/// Look up a language's full pin (version + sha256) from versions.yaml.
pub fn lookup_toolchain(
    versions_path: &Path,
    language: Language,
) -> Result<Option<ToolchainPinFull>, ExitError> {
    let text = std::fs::read_to_string(versions_path).map_err(|e| {
        ExitError::operational(format!(
            "cannot read {}: {}",
            versions_path.display(),
            e
        ))
    })?;
    let file: VersionsFile = serde_yaml::from_str(&text).map_err(|e| {
        ExitError::operational(format!(
            "invalid versions file {}: {}",
            versions_path.display(),
            e
        ))
    })?;
    let pin = match language {
        Language::Node => file.node,
        Language::Rust => file.rust,
        Language::Python => file.python,
        Language::Go => file.go,
        Language::Jdk => file.jdk,
    };
    let Some(pin) = pin else {
        return Ok(None);
    };
    let Some(sha256) = pin.sha256 else {
        return Ok(None);
    };
    Ok(Some(ToolchainPinFull {
        version: pin.version,
        sha256,
    }))
}

/// Find images/versions.yaml: $POLYMATH_VERSIONS_FILE first, then walk
/// up from the prun binary and from the working directory, then
/// $POLYMATH_HOME/images/versions.yaml.
pub fn find_versions_file() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("POLYMATH_VERSIONS_FILE") {
        let path = PathBuf::from(p);
        if path.exists() {
            return Some(path);
        }
    }
    let mut starts: Vec<PathBuf> = vec![];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut dir = Some(start.as_path());
        for _ in 0..8 {
            let Some(d) = dir else { break };
            let candidate = d.join("images").join("versions.yaml");
            if candidate.exists() {
                return Some(candidate);
            }
            dir = d.parent();
        }
    }
    if let Ok(home) = std::env::var("POLYMATH_HOME") {
        let candidate = PathBuf::from(home).join("images").join("versions.yaml");
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

/// Look up the exact pinned patch for a language + line.
/// Returns Ok(None) when the versions file is absent or has no matching
/// pin — the caller reports that instead of substituting.
pub fn lookup_pinned_patch(
    versions_path: &Path,
    language: Language,
    line: &str,
) -> Result<Option<String>, ExitError> {
    let text = std::fs::read_to_string(versions_path).map_err(|e| {
        ExitError::operational(format!(
            "cannot read {}: {}",
            versions_path.display(),
            e
        ))
    })?;
    let file: VersionsFile = serde_yaml::from_str(&text).map_err(|e| {
        ExitError::operational(format!(
            "invalid versions file {}: {}",
            versions_path.display(),
            e
        ))
    })?;
    let pin = match language {
        Language::Node => file.node,
        Language::Rust => file.rust,
        Language::Python => file.python,
        Language::Go => file.go,
        Language::Jdk => file.jdk,
    };
    let Some(pin) = pin else {
        return Ok(None);
    };
    if let Some(pinned_line) = &pin.line {
        if pinned_line != line {
            return Err(ExitError::config(format!(
                "versions.yaml pins {} line {} but the project needs line {} — \
                 no silent substitution; the runtime-builder must pin the needed line",
                language.as_str(),
                pinned_line,
                line
            )));
        }
    }
    Ok(Some(pin.version))
}

pub fn resolve(
    project_dir: &Path,
    cfg: &PolymathConfig,
) -> Result<ResolvedRuntime, ExitError> {
    let language = cfg.runtime.language;
    let manifest = read_manifest(project_dir, language)?;
    let yaml_version = cfg.runtime.version.clone();

    if let (Some(m), Some(y)) = (&manifest.version, &yaml_version) {
        let m_line = major_line(language, m)?;
        let y_line = major_line(language, y)?;
        if m_line != y_line {
            return Err(ExitError::config(format!(
                "version conflict: the project manifest declares {:?} (line {}) \
                 but polymath.yaml declares {:?} (line {}) — fix one of them; \
                 prun never silently substitutes a version",
                m, m_line, y, y_line
            )));
        }
    }

    let requirement = match (&manifest.version, &yaml_version) {
        (Some(m), _) => m.clone(),
        (None, Some(y)) => y.clone(),
        (None, None) => {
            // An explicit image pin with no version anywhere: the pin
            // IS the resolution (used by test fixtures that run in a
            // probe image, and by any project that pins its image
            // directly). There is nothing to look up and no line to
            // check against.
            if let Some(image) = &cfg.runtime.image {
                return Ok(ResolvedRuntime {
                    language,
                    requirement: image.clone(),
                    line: "pinned".to_string(),
                    tag_major: image.clone(),
                    tag_exact: image.clone(),
                    pinned_version: None,
                    image_override: true,
                    edition: manifest.edition,
                });
            }
            return Err(ExitError::config(
                "no runtime version declared — the project manifest declares \
                 none and polymath.yaml has no runtime.version"
                    .to_string(),
            ));
        }
    };

    let line = major_line(language, &requirement)?;
    let tag_major = format!("polymath/runtime:{}-{}", language.as_str(), line);

    if let Some(image) = &cfg.runtime.image {
        // An explicit image pin: if a version requirement also exists,
        // the pin must belong to the same line (polymath/runtime:<lang>
        // -<line>... tags only); a pin that names another line is a
        // conflict (exit 3). Pins that do not follow our tag scheme
        // (e.g. a probe image) are taken as written — the user owns
        // that choice.
        if let Some(tag_line) = image_tag_line(image, language) {
            if tag_line != line {
                return Err(ExitError::config(format!(
                    "version conflict: polymath.yaml pins image {:?} (line {}) \
                     but the requirement {:?} resolves to line {} — fix one of \
                     them; prun never silently substitutes a version",
                    image, tag_line, requirement, line
                )));
            }
        }
        return Ok(ResolvedRuntime {
            language,
            requirement,
            line,
            tag_major: tag_major.clone(),
            tag_exact: image.clone(),
            pinned_version: None,
            image_override: true,
            edition: manifest.edition,
        });
    }

    let (tag_exact, pinned_version) = match find_versions_file() {
        Some(path) => match lookup_pinned_patch(&path, language, &line)? {
            Some(patch) => (
                format!("polymath/runtime:{}-{}", language.as_str(), patch),
                Some(patch),
            ),
            None => (tag_major.clone(), None),
        },
        None => (tag_major.clone(), None),
    };

    Ok(ResolvedRuntime {
        language,
        requirement,
        line,
        tag_major,
        tag_exact,
        pinned_version,
        image_override: false,
        edition: manifest.edition,
    })
}

/// Extract the major line from one of our own image tags, e.g.
/// `polymath/runtime:node-22.24.0` → Some("22"),
/// `polymath/runtime:rust-1.82.0` → Some("1.82").
/// Returns None for tags that do not follow the scheme.
fn image_tag_line(image: &str, language: Language) -> Option<String> {
    let tag = image.rsplit(':').next()?;
    let rest = tag.strip_prefix(&format!("{}-", language.as_str()))?;
    let version = rest.split('-').next().unwrap_or(rest);
    major_line(language, version).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_requirement_to_major() {
        assert_eq!(major_line(Language::Node, ">=22.5.0").unwrap(), "22");
        assert_eq!(major_line(Language::Node, "^22.0.0").unwrap(), "22");
        assert_eq!(major_line(Language::Node, "22.24.0").unwrap(), "22");
        assert_eq!(major_line(Language::Node, "v20").unwrap(), "20");
    }

    #[test]
    fn rust_requirement_to_line() {
        assert_eq!(major_line(Language::Rust, "1.82").unwrap(), "1.82");
        assert_eq!(major_line(Language::Rust, "1.82.0").unwrap(), "1.82");
        assert_eq!(major_line(Language::Rust, ">=1.75").unwrap(), "1.75");
    }

    #[test]
    fn python_and_go_lines() {
        assert_eq!(
            major_line(Language::Python, ">=3.12").unwrap(),
            "3.12"
        );
        assert_eq!(major_line(Language::Go, "1.23").unwrap(), "1.23");
    }

    #[test]
    fn garbage_requirement_is_exit_3() {
        let err = major_line(Language::Node, "latest").unwrap_err();
        assert_eq!(err.code, 3);
    }

    #[test]
    fn resolve_prefers_manifest_and_looks_up_patch() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        std::fs::write(
            project.join("package.json"),
            r#"{"name":"hub","engines":{"node":">=22.5.0"}}"#,
        )
        .unwrap();
        let versions = dir.path().join("versions.yaml");
        let mut f = std::fs::File::create(&versions).unwrap();
        writeln!(
            f,
            "node:\n  version: 22.24.0\n  line: \"22\"\nrust:\n  version: 1.82.0\n  line: \"1.82\""
        )
        .unwrap();
        std::env::set_var("POLYMATH_VERSIONS_FILE", &versions);
        let cfg = PolymathConfig {
            version: 1,
            project: Some("hub".into()),
            runtime: crate::config::Runtime {
                language: Language::Node,
                version: None,
                image: None,
            },
            install: None,
            build: None,
            run: crate::config::Run {
                command: "npm start".into(),
                workdir: "/app".into(),
            },
            ports: vec![],
            services: vec![],
            sandbox: Default::default(),
            health: None,
            env_file: None,
        };
        let resolved = resolve(project, &cfg).unwrap();
        assert_eq!(resolved.requirement, ">=22.5.0");
        assert_eq!(resolved.line, "22");
        assert_eq!(resolved.tag_major, "polymath/runtime:node-22");
        assert_eq!(resolved.tag_exact, "polymath/runtime:node-22.24.0");
        assert_eq!(resolved.pinned_version.as_deref(), Some("22.24.0"));
        std::env::remove_var("POLYMATH_VERSIONS_FILE");
    }

    #[test]
    fn manifest_yaml_conflict_is_exit_3() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"engines":{"node":">=22.5.0"}}"#,
        )
        .unwrap();
        let cfg = PolymathConfig {
            version: 1,
            project: Some("hub".into()),
            runtime: crate::config::Runtime {
                language: Language::Node,
                version: Some("20".into()),
                image: None,
            },
            install: None,
            build: None,
            run: crate::config::Run {
                command: "npm start".into(),
                workdir: "/app".into(),
            },
            ports: vec![],
            services: vec![],
            sandbox: Default::default(),
            health: None,
            env_file: None,
        };
        let err = resolve(dir.path(), &cfg).unwrap_err();
        assert_eq!(err.code, 3);
        assert!(err.message.contains("version conflict"));
    }

    fn image_only_cfg(image: &str) -> PolymathConfig {
        PolymathConfig {
            version: 1,
            project: Some("fixture".into()),
            runtime: crate::config::Runtime {
                language: Language::Node,
                version: None,
                image: Some(image.into()),
            },
            install: None,
            build: None,
            run: crate::config::Run {
                command: "true".into(),
                workdir: "/app".into(),
            },
            ports: vec![],
            services: vec![],
            sandbox: Default::default(),
            health: None,
            env_file: None,
        }
    }

    #[test]
    fn image_only_pin_resolves_without_a_version() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = image_only_cfg("polymath/runtime:base-bookworm");
        let resolved = resolve(dir.path(), &cfg).unwrap();
        assert_eq!(resolved.tag_exact, "polymath/runtime:base-bookworm");
        assert!(resolved.image_override);
    }

    #[test]
    fn image_pin_on_another_line_is_exit_3() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"engines":{"node":">=22.5.0"}}"#,
        )
        .unwrap();
        let cfg = image_only_cfg("polymath/runtime:node-20.1.0");
        let err = resolve(dir.path(), &cfg).unwrap_err();
        assert_eq!(err.code, 3);
        assert!(err.message.contains("version conflict"));
    }
}
