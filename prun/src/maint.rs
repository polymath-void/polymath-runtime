//! Maintenance & inspection subcommands: `clean`, `prune`, `status`, `config`
//! (extracted from main.rs, ADR-005).

use crate::cli::{CleanArgs, ConfigAction, ConfigArgs, PruneArgs, StatusArgs};
use crate::config::{config_get, config_set, load_config, write_config};
use crate::{confirm, emit, engine, load_project_config, resolve, status, volumes, Ctx, ExitError};
use std::path::PathBuf;

pub fn cmd_clean(ctx: &Ctx, args: &CleanArgs) -> Result<(), ExitError> {
    let cfg = load_project_config(ctx)?;
    let engine = engine::Engine::discover();
    let vols = volumes::project_volumes(&cfg, &ctx.project_dir);
    if ctx.dry_run {
        for v in &vols {
            emit(&format!("would drop volume {}", v));
        }
        return Ok(());
    }
    engine.require_available()?;
    let existing = engine.volume_list()?;
    let present: Vec<String> = vols
        .into_iter()
        .filter(|v| existing.iter().any(|e| e == v))
        .collect();
    if present.is_empty() {
        emit("clean: no volumes to drop");
        return Ok(());
    }
    if !args.force && !confirm(&format!("drop volumes {}?", present.join(", "))) {
        emit("clean: aborted");
        return Ok(());
    }
    let dropped = volumes::remove_volumes(&engine, &present)?;
    for v in &dropped {
        emit(&format!("dropped volume {}", v));
    }
    Ok(())
}

pub fn cmd_prune(ctx: &Ctx, args: &PruneArgs) -> Result<(), ExitError> {
    let engine = engine::Engine::discover();
    if ctx.dry_run {
        let candidates = volumes::prune_candidates(&engine, args.days).unwrap_or_default();
        for v in &candidates {
            emit(&format!("would prune volume {}", v));
        }
        if candidates.is_empty() {
            emit("prune: nothing to drop");
        }
        return Ok(());
    }
    engine.require_available()?;
    let candidates = volumes::prune_candidates(&engine, args.days)?;
    if candidates.is_empty() {
        emit("prune: nothing to drop");
        return Ok(());
    }
    if !args.force
        && !confirm(&format!(
            "prune {} volume(s) unused for {}+ days: {}?",
            candidates.len(),
            args.days,
            candidates.join(", ")
        ))
    {
        emit("prune: aborted");
        return Ok(());
    }
    let dropped = volumes::remove_volumes(&engine, &candidates)?;
    for v in &dropped {
        emit(&format!("pruned volume {}", v));
    }
    Ok(())
}

pub fn cmd_status(ctx: &Ctx, args: &StatusArgs) -> Result<(), ExitError> {
    if args.all {
        return cmd_status_all(ctx);
    }
    let cfg = load_project_config(ctx)?;
    let resolved = resolve::resolve(&ctx.project_dir, &cfg)?;
    let engine = engine::Engine::discover();
    let st = status::collect(&ctx.project_dir, &cfg, &resolved, &engine);
    status::print(&st, ctx.json);
    Ok(())
}

fn cmd_status_all(ctx: &Ctx) -> Result<(), ExitError> {
    let projects_dir = match std::env::var("POLYMATH_PROJECTS_DIR") {
        Ok(d) => PathBuf::from(d),
        Err(_) => std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Projects"))
            .unwrap_or_else(|| PathBuf::from("Projects")),
    };
    let mut statuses = vec![];
    let entries = std::fs::read_dir(&projects_dir).map_err(|e| {
        ExitError::operational(format!(
            "cannot list projects dir {}: {}",
            projects_dir.display(),
            e
        ))
    })?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || !dir.join("polymath.yaml").exists() {
            continue;
        }
        let cfg = match load_config(&dir.join("polymath.yaml")) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("prun: skipping {}: {}", dir.display(), e.message);
                continue;
            }
        };
        let resolved = match resolve::resolve(&dir, &cfg) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("prun: skipping {}: {}", dir.display(), e.message);
                continue;
            }
        };
        let engine = engine::Engine::discover();
        statuses.push(status::collect(&dir, &cfg, &resolved, &engine));
    }
    if ctx.json {
        let text = serde_json::to_string_pretty(&statuses).unwrap_or_else(|_| "[]".to_string());
        emit(&text);
    } else {
        for st in &statuses {
            status::print(st, false);
            emit("");
        }
    }
    Ok(())
}

pub fn cmd_config(ctx: &Ctx, action: &ConfigArgs) -> Result<(), ExitError> {
    let mut cfg = load_project_config(ctx)?;
    match &action.action {
        ConfigAction::Get { key } => {
            let value = config_get(&cfg, key)?;
            if ctx.json {
                emit(
                    &serde_json::to_string(&serde_json::json!({ "key": key, "value": value }))
                        .unwrap_or_else(|_| "{}".to_string()),
                );
            } else {
                emit(&value);
            }
            Ok(())
        }
        ConfigAction::Set { key, value } => {
            config_set(&mut cfg, key, value)?;
            if ctx.dry_run {
                let shown = if engine::PROXY_ENV_KEYS.contains(&key.as_str()) {
                    "***".to_string()
                } else {
                    engine::mask_credential_urls(value)
                };
                emit(&format!("would set {} = {}", key, shown));
                return Ok(());
            }
            write_config(&ctx.config_path, &cfg)?;
            emit(&format!("set {} = {}", key, value));
            Ok(())
        }
        ConfigAction::List => {
            if ctx.json {
                let text = serde_json::to_string_pretty(&cfg.sandbox)
                    .unwrap_or_else(|_| "{}".to_string());
                emit(&text);
            } else {
                let text = serde_yaml::to_string(&cfg.sandbox).map_err(|e| {
                    ExitError::operational(format!("cannot serialize sandbox: {}", e))
                })?;
                for line in text.lines() {
                    emit(line);
                }
            }
            Ok(())
        }
    }
}
