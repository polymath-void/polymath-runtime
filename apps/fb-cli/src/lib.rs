//! fb-cli library root.
//!
//! The binary (`src/main.rs`) is a thin wrapper around [`run`]: parse
//! args, load config, resolve the token **lazily** (only `auth`,
//! `page` and `post` need the Page token — delegated commands run
//! without it), dispatch the command, map the error to an exit code.
//! Keeping the logic here lets `tests/` drive the public modules
//! (validation, error mapping, redaction, delegation) directly.

pub mod auth;
pub mod cli;
pub mod commands;
pub mod delegate;
pub mod drafts;
pub mod error;
pub mod graph;
pub mod index;
pub mod score;
pub mod state;
pub mod validate;

use clap::Parser;
use cli::{
    AnalyzeCommand, AuthCommand, Commands, DiscoverCommand, FriendsCommand, GroupsCommand,
    OpenCommand, PageCommand, PostCommand, ProfileCommand, ReachCommand, ReadCommand,
    ResearchCommand, SuggestCommand,
};

/// Run the CLI with the given arguments. Returns the process exit code.
pub async fn run() -> i32 {
    let args = cli::Cli::parse();
    match run_inner(args).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("error: {}", e.plain_message());
            e.exit_code()
        }
    }
}

async fn run_inner(args: cli::Cli) -> Result<(), error::CliError> {
    let config = auth::load_config();
    let page_id = args
        .page_id
        .clone()
        .unwrap_or_else(|| config.page_id.clone());
    let json = args.json;
    let dry_run = args.dry_run;
    let verbose = args.verbose;

    // `auth store` needs no existing token (it writes one).
    if let Commands::Auth(ref a) = args.command {
        if matches!(a.command, AuthCommand::Store) {
            return commands::auth_cmd::run_store();
        }
    }

    // LAZY token resolution (PLAN §3.3): only the native lane
    // (auth status, page, post) resolves the Page token. Delegated
    // commands use the facebook-cli session and must work with no
    // token at all.
    let needs_token = matches!(
        args.command,
        Commands::Auth(_) | Commands::Page(_) | Commands::Post(_)
    );
    let client = if needs_token {
        let token = auth::resolve_token()?;
        Some(graph::GraphClient::new(
            token,
            &config.graph_version,
            dry_run,
            verbose,
        ))
    } else {
        None
    };
    // Native arms unwrap this; delegated arms never touch it.
    let client = client.as_ref();

    match args.command {
        Commands::Auth(a) => match a.command {
            AuthCommand::Status => {
                commands::auth_cmd::run_status(client.unwrap(), &page_id, json).await
            }
            AuthCommand::Store => unreachable!("handled above"),
        },
        Commands::Page(p) => match p.command {
            PageCommand::Show => commands::page::run_show(client.unwrap(), &page_id, json).await,
            PageCommand::SetBio {
                about,
                description,
                website,
                phone,
                emails,
            } => {
                commands::page::run_set_bio(
                    client.unwrap(),
                    &page_id,
                    &about,
                    description.as_deref(),
                    website.as_deref(),
                    phone.as_deref(),
                    emails.as_deref(),
                    json,
                )
                .await
            }
            PageCommand::SetPicture { file, url, photo } => {
                commands::page::run_set_picture(
                    client.unwrap(),
                    &page_id,
                    file.as_deref(),
                    url.as_deref(),
                    photo.as_deref(),
                    json,
                )
                .await
            }
            PageCommand::Comment { post_id, message } => {
                commands::page::run_comment(
                    client.unwrap(),
                    &page_id,
                    &post_id,
                    &message,
                    json,
                )
                .await
            }
        },
        Commands::Post(p) => match p.command {
            PostCommand::Publish {
                message,
                link,
                photo,
            } => {
                let photos: Vec<&std::path::Path> =
                    photo.iter().map(|p| p.as_path()).collect();
                let call = commands::post::FeedCall {
                    message: &message,
                    link: link.as_deref(),
                    photos: &photos,
                    published: true,
                    scheduled_unix: None,
                };
                commands::post::run_publish(&call, client.unwrap(), &page_id, json).await
            }
            PostCommand::Schedule {
                message,
                at,
                link,
                photo,
            } => {
                let photos: Vec<&std::path::Path> =
                    photo.iter().map(|p| p.as_path()).collect();
                let call = commands::post::FeedCall {
                    message: &message,
                    link: link.as_deref(),
                    photos: &photos,
                    published: false,
                    scheduled_unix: None,
                };
                commands::post::run_schedule(
                    &call,
                    client.unwrap(),
                    &page_id,
                    &at,
                    &config.timezone,
                    json,
                )
                .await
            }
            PostCommand::Draft {
                message,
                link,
                photo,
            } => {
                let photos: Vec<&std::path::Path> =
                    photo.iter().map(|p| p.as_path()).collect();
                let call = commands::post::FeedCall {
                    message: &message,
                    link: link.as_deref(),
                    photos: &photos,
                    published: false,
                    scheduled_unix: None,
                };
                commands::post::run_draft(&call, client.unwrap(), &page_id, json).await
            }
            PostCommand::Episode {
                dir,
                template,
                link,
            } => {
                commands::post::run_episode(
                    client.unwrap(),
                    &page_id,
                    &dir,
                    &template,
                    link.as_deref(),
                    json,
                )
                .await
            }
            PostCommand::List { limit } => {
                commands::post::run_list(client.unwrap(), &page_id, limit, json).await
            }
            PostCommand::Delete { post_id } => {
                commands::post::run_delete(client.unwrap(), &post_id, json).await
            }
        },
        Commands::Profile(p) => match p.command {
            ProfileCommand::Show => commands::profile::run_show(json, dry_run, verbose),
            ProfileCommand::Feed { limit } => {
                commands::profile::run_feed(limit, json, dry_run, verbose)
            }
        },
        Commands::Friends(f) => match f.command {
            FriendsCommand::List { name, city, limit } => commands::friends::run_list(
                name.as_deref(),
                city.as_deref(),
                limit,
                json,
                dry_run,
                verbose,
            ),
            FriendsCommand::Updates { limit, all } => {
                commands::friends::run_updates(limit, all, json, dry_run, verbose)
            }
        },
        Commands::Read(r) => match r.command {
            ReadCommand::Post { id, url } => {
                commands::read::run_post(id.as_deref(), url.as_deref(), json, dry_run, verbose)
            }
            ReadCommand::Comments { post_id, limit } => {
                commands::read::run_comments(&post_id, limit, json, dry_run, verbose)
            }
            ReadCommand::Reactions { post_id } => {
                commands::read::run_reactions(&post_id, json, dry_run, verbose)
            }
            ReadCommand::Feed { friends, limit } => {
                commands::read::run_feed(friends, limit, json, dry_run, verbose)
            }
            ReadCommand::Timeline { profile_id, limit } => {
                commands::read::run_timeline(profile_id.as_deref(), limit, json, dry_run, verbose)
            }
            ReadCommand::Story => commands::read::run_story(json, dry_run, verbose),
        },
        Commands::Reach(r) => match r.command {
            ReachCommand::Draft {
                kind,
                target,
                text,
                reply_to,
            } => commands::reach::run_draft(
                &kind,
                &target,
                reply_to.as_deref(),
                &text,
                json,
                dry_run,
                verbose,
            ),
            ReachCommand::Send { draft, confirm } => {
                commands::reach::run_send(&draft, confirm, json, dry_run, verbose)
            }
            ReachCommand::React {
                post_id,
                r#type,
                confirm,
            } => commands::reach::run_react(&post_id, &r#type, confirm, json, dry_run, verbose),
            ReachCommand::ListDrafts => commands::reach::run_list_drafts(json),
        },
        Commands::Groups(g) => match g.command {
            GroupsCommand::List { query, role } => commands::groups::run_list(
                query.as_deref(),
                role.as_deref(),
                json,
                dry_run,
                verbose,
            ),
            GroupsCommand::Show { group_id } => {
                commands::groups::run_show(&group_id, json, dry_run, verbose)
            }
            GroupsCommand::Posts { group_id, query } => {
                commands::groups::run_posts(&group_id, query.as_deref(), json, dry_run, verbose)
            }
            GroupsCommand::Queue { group_id, kind } => {
                commands::groups::run_queue(&group_id, &kind, json, dry_run, verbose)
            }
        },
        Commands::Research(r) => match r.command {
            ResearchCommand::Search { query, scope } => {
                commands::research::run_search(&query, scope.as_deref(), json, dry_run, verbose)
            }
        },
        // Delegated lane — no Page token needed (lazy resolution).
        Commands::Open(o) => match o.command {
            OpenCommand::Dm { friend } => {
                commands::open::run_dm(&friend, json, dry_run, verbose)
            }
            OpenCommand::GroupPost { group_id } => {
                commands::open::run_group_post(&group_id, json)
            }
            OpenCommand::ProfileEdit => commands::open::run_profile_edit(json, dry_run, verbose),
            OpenCommand::PageAbout => commands::open::run_page_about(&page_id, json),
        },
        Commands::Discover(d) => match d.command {
            DiscoverCommand::Posts {
                area,
                query,
                since,
                sort,
                limit,
                max_groups,
                refresh,
            } => {
                let q = commands::discover::DiscoverQuery {
                    area,
                    query: query.unwrap_or_default(),
                    since,
                    sort,
                    limit,
                    max_groups,
                    min_score: 0.0,
                };
                commands::discover::run_posts(&q, refresh, json, dry_run, verbose)
            }
            DiscoverCommand::Comments { post, sort, limit } => {
                commands::discover::run_comments(&post, &sort, limit, json, dry_run, verbose)
            }
            DiscoverCommand::Watch {
                save,
                run,
                list,
                area,
                query,
                since,
                sort,
                limit,
                max_groups,
                min_score,
            } => match (save, run, list) {
                (Some(name), None, false) => {
                    let area = area.ok_or_else(|| {
                        error::CliError::Usage(
                            "discover watch --save needs --area".into(),
                        )
                    })?;
                    let q = commands::discover::DiscoverQuery {
                        area,
                        query: query.unwrap_or_default(),
                        since,
                        sort,
                        limit,
                        max_groups,
                        min_score,
                    };
                    commands::discover::run_watch_save(&q, &name)
                }
                (None, Some(name), false) => {
                    commands::discover::run_watch_run(&name, json, dry_run, verbose)
                }
                (None, None, true) => commands::discover::run_watch_list(json),
                _ => Err(error::CliError::Usage(
                    "discover watch needs exactly one of --save <name> | --run <name> | --list"
                        .into(),
                )),
            },
        },
        Commands::Analyze(a) => match a.command {
            AnalyzeCommand::Engagement {
                source,
                since,
                group_id,
                limit,
            } => commands::analyze::run_engagement(
                &source,
                &since,
                group_id.as_deref(),
                limit,
                json,
                dry_run,
                verbose,
            ),
            AnalyzeCommand::Feed { since, limit } => {
                commands::analyze::run_feed(&since, limit, json, dry_run, verbose)
            }
            AnalyzeCommand::Audience { limit } => {
                commands::analyze::run_audience(limit, json, dry_run, verbose)
            }
        },
        Commands::Suggest(s) => match s.command {
            SuggestCommand::Content { target } => {
                commands::suggest::run_content(&target, json, dry_run, verbose)
            }
            SuggestCommand::Track {
                post,
                predict_reactions,
                predict_comments,
                note,
            } => commands::suggest::run_track(
                &post,
                predict_reactions,
                predict_comments,
                note.as_deref(),
                json,
                dry_run,
                verbose,
            ),
        },
    }
}
