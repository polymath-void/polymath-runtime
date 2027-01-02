//! Command-line surface (PLAN §5 "Command structure", §6 tree).
//!
//! ```text
//! fb-cli [--page-id ID] [--json] [--dry-run] [--verbose] <command>
//!   auth status | auth store
//!   page show | page set-bio | page set-picture
//!   post publish | post schedule | post draft | post episode | post list | post delete
//!   profile show | profile feed
//!   friends list | friends updates
//!   read post | read comments | read reactions | read feed | read timeline | read story
//!   reach draft | reach send | reach react | reach list-drafts
//!   groups list | groups show | groups posts | groups queue
//!   research search
//!   open dm | open group-post | open profile-edit | open page-about
//!   discover posts | discover comments | discover watch
//!   analyze engagement | analyze feed | analyze audience
//!   suggest content | suggest track
//! ```
//! Every write accepts `--dry-run` (global): print the exact request
//! (token redacted for native calls, exact `facebook-cli` argv for
//! delegated calls) and send nothing. Delegated writes additionally
//! need `--confirm` (see `reach`).

use clap::{Args, Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(name = "fb-cli", version, about = "Manage all of your Facebook scope from the terminal: Pages via the Graph API (token-only auth), profile/friends/groups via the connected facebook-cli session")]
pub struct Cli {
    /// Page ID to operate on (default: from config, else Thought Station).
    #[arg(long, global = true)]
    pub page_id: Option<String>,

    /// Print machine-readable JSON instead of human text.
    #[arg(long, global = true)]
    pub json: bool,

    /// Print the exact request (token redacted) and send nothing.
    /// Applies to every write command.
    #[arg(long, global = true)]
    pub dry_run: bool,

    /// Print each request line (token redacted) to stderr.
    #[arg(long, global = true)]
    pub verbose: bool,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Token commands (native Page token).
    Auth(AuthArgs),
    /// Page info and settings (native Graph API).
    Page(PageArgs),
    /// Page posts (native Graph API).
    Post(PostArgs),
    /// Own profile (delegated to facebook-cli).
    Profile(ProfileArgs),
    /// Friends (delegated to facebook-cli).
    Friends(FriendsArgs),
    /// Reads: posts, comments, reactions, feeds, timeline, stories (delegated).
    Read(ReadArgs),
    /// Reach out as him: draft-first, --confirm to send (delegated).
    Reach(ReachArgs),
    /// Groups (delegated reads; queues are read-only in v1).
    Groups(GroupsArgs),
    /// Facebook-native search (delegated).
    Research(ResearchArgs),
    /// Official deep links for manual steps (print-only, sends nothing).
    Open(OpenArgs),
    /// Ad-hoc discovery: area/time/funny/most-reacted (delegated + local index).
    Discover(DiscoverArgs),
    /// Engagement pipeline, feed analysis, audience (delegated).
    Analyze(AnalyzeArgs),
    /// Content suggestions + prediction tracking (delegated + local index).
    Suggest(SuggestArgs),
}

#[derive(Args, Debug)]
pub struct AuthArgs {
    #[command(subcommand)]
    pub command: AuthCommand,
}

#[derive(Subcommand, Debug)]
pub enum AuthCommand {
    /// Prove the token is alive and list its granted scopes.
    Status,
    /// Read a Page token from stdin and store it (OS keyring, or a
    /// 0600 credentials file when no keyring is available). Never echoes.
    Store,
}

#[derive(Args, Debug)]
pub struct PageArgs {
    #[command(subcommand)]
    pub command: PageCommand,
}

#[derive(Subcommand, Debug)]
pub enum PageCommand {
    /// Show the Page's id, name, about, description, username, link
    /// and picture URL.
    Show,
    /// Set the Page bio (`about`, max 100 chars) and optionally the
    /// long description, website, phone and public emails.
    SetBio {
        /// Short bio (the Description setting). Max 100 characters.
        #[arg(long)]
        about: String,
        /// Long description (Additional Information). No documented cap.
        #[arg(long)]
        description: Option<String>,
        /// Public website URL.
        #[arg(long)]
        website: Option<String>,
        /// Public phone number.
        #[arg(long)]
        phone: Option<String>,
        /// Public email addresses (comma-separated).
        #[arg(long)]
        emails: Option<String>,
    },
    /// Upload/replace the Page profile picture.
    SetPicture {
        /// Local image file (PNG/JPEG/GIF, ≤10 MB, ≥200×200 px).
        #[arg(long, conflicts_with_all = ["url", "photo"])]
        file: Option<PathBuf>,
        /// Hosted HTTPS image URL.
        #[arg(long, conflicts_with_all = ["file", "photo"])]
        url: Option<String>,
        /// Existing Page photo id.
        #[arg(long, conflicts_with_all = ["file", "url"])]
        photo: Option<String>,
    },
    /// Comment on a post as the Page (native Graph API).
    /// The comment is public under the Page's name.
    Comment {
        /// Post id to comment on (the numeric id from `read post`).
        #[arg(long)]
        post_id: String,
        /// Comment text.
        #[arg(long)]
        message: String,
    },
}

#[derive(Args, Debug)]
pub struct PostArgs {
    #[command(subcommand)]
    pub command: PostCommand,
}

#[derive(Subcommand, Debug)]
pub enum PostCommand {
    /// Publish a post right now.
    Publish {
        /// Post text.
        #[arg(long)]
        message: String,
        /// Link to attach.
        #[arg(long)]
        link: Option<String>,
        /// Photo files to attach (repeatable).
        #[arg(long)]
        photo: Vec<PathBuf>,
    },
    /// Schedule a post (10 minutes – 30 days ahead).
    Schedule {
        /// Post text.
        #[arg(long)]
        message: String,
        /// Schedule time: "YYYY-MM-DD HH:MM" in the configured timezone
        /// (default Asia/Dhaka).
        #[arg(long)]
        at: String,
        /// Link to attach.
        #[arg(long)]
        link: Option<String>,
        /// Photo files to attach (repeatable).
        #[arg(long)]
        photo: Vec<PathBuf>,
    },
    /// Save an unpublished draft post (never goes public by itself).
    Draft {
        /// Post text.
        #[arg(long)]
        message: String,
        /// Link to attach.
        #[arg(long)]
        link: Option<String>,
        /// Photo files to attach (repeatable).
        #[arg(long)]
        photo: Vec<PathBuf>,
    },
    /// Publish a Thought Station episode announcement from its
    /// episode directory (reads meta.json; template supplied by the
    /// caller — the CLI invents no wording).
    Episode {
        /// Episode directory (contains meta.json).
        #[arg(long)]
        dir: PathBuf,
        /// Announcement template with {title}, {topic}, {duration}
        /// (m:ss), {slug} placeholders.
        #[arg(long)]
        template: String,
        /// Link to attach (episode page/player URL).
        #[arg(long)]
        link: Option<String>,
    },
    /// List recent Page posts.
    List {
        /// How many posts to show (default 10).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
    /// Delete a post by id.
    Delete {
        /// Post id (from `post list` or a publish receipt).
        post_id: String,
    },
}

#[derive(Args, Debug)]
pub struct ProfileArgs {
    #[command(subcommand)]
    pub command: ProfileCommand,
}

#[derive(Subcommand, Debug)]
pub enum ProfileCommand {
    /// Show own identity + profile info.
    Show,
    /// Own timeline posts.
    Feed {
        /// How many posts to show (default 10).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
}

#[derive(Args, Debug)]
pub struct FriendsArgs {
    #[command(subcommand)]
    pub command: FriendsCommand,
}

#[derive(Subcommand, Debug)]
pub enum FriendsCommand {
    /// List friends (filter by name/city).
    List {
        /// Filter by name (case-insensitive substring).
        #[arg(long)]
        name: Option<String>,
        /// Filter by current city (case-insensitive substring).
        #[arg(long)]
        city: Option<String>,
        /// How many to show (default 20).
        #[arg(long, default_value = "20")]
        limit: usize,
    },
    /// Friends-updates watcher: only stories not seen before.
    Updates {
        /// How many stories to fetch at most (default 20).
        #[arg(long, default_value = "20")]
        limit: usize,
        /// Print everything fetched, not just the new stories.
        #[arg(long)]
        all: bool,
    },
}

#[derive(Args, Debug)]
pub struct ReadArgs {
    #[command(subcommand)]
    pub command: ReadCommand,
}

#[derive(Subcommand, Debug)]
pub enum ReadCommand {
    /// Read a post by id or canonical URL.
    Post {
        /// Post id.
        #[arg(long, conflicts_with = "url")]
        id: Option<String>,
        /// Canonical post/photo/video URL.
        #[arg(long, conflicts_with = "id")]
        url: Option<String>,
    },
    /// Read comments on a post.
    Comments {
        /// Post id.
        #[arg(long)]
        post_id: String,
        /// How many comments (default 20, max 20).
        #[arg(long, default_value = "20")]
        limit: usize,
    },
    /// Read the reaction summary on a post.
    Reactions {
        /// Post id.
        #[arg(long)]
        post_id: String,
    },
    /// Read the feed (newsfeed, or friends-only with --friends).
    Feed {
        /// Friends-only feed instead of the full newsfeed.
        #[arg(long)]
        friends: bool,
        /// How many stories (default 10, max 10).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
    /// Read a profile's timeline posts.
    Timeline {
        /// Profile id (defaults to your own profile).
        #[arg(long)]
        profile_id: Option<String>,
        /// How many posts (default 20, max 20).
        #[arg(long, default_value = "20")]
        limit: usize,
    },
    /// Read the story tray.
    Story,
}

#[derive(Args, Debug)]
pub struct ReachArgs {
    #[command(subcommand)]
    pub command: ReachCommand,
}

#[derive(Subcommand, Debug)]
pub enum ReachCommand {
    /// Save a reach-out draft (nothing is sent).
    Draft {
        /// Draft kind: comment | dm | post.
        #[arg(long)]
        kind: String,
        /// Target: post id (comment), friend name (dm), ignored (post).
        #[arg(long)]
        target: String,
        /// Draft text.
        #[arg(long)]
        text: String,
        /// Parent comment id (reply to a comment).
        #[arg(long)]
        reply_to: Option<String>,
    },
    /// Send a saved draft (comment/post only; DM drafts refuse).
    Send {
        /// Draft id (from `reach draft` / `reach list-drafts`).
        #[arg(long)]
        draft: String,
        /// Explicit confirmation: send this exact draft now.
        #[arg(long)]
        confirm: bool,
    },
    /// React to a post (no draft — the type + target are the review).
    React {
        /// Post id.
        #[arg(long)]
        post_id: String,
        /// Reaction: LIKE|LOVE|WOW|HAHA|SORRY|ANGER.
        #[arg(long)]
        r#type: String,
        /// Explicit confirmation: send this reaction now.
        #[arg(long)]
        confirm: bool,
    },
    /// List saved drafts.
    ListDrafts,
}

#[derive(Args, Debug)]
pub struct GroupsArgs {
    #[command(subcommand)]
    pub command: GroupsCommand,
}

#[derive(Subcommand, Debug)]
pub enum GroupsCommand {
    /// List groups you are in (or search with --query).
    List {
        /// Keywords to search group names / public groups.
        #[arg(long)]
        query: Option<String>,
        /// Membership role filter: any | connected | admin | admod.
        #[arg(long)]
        role: Option<String>,
    },
    /// Show a group's details.
    Show {
        /// Group id (FBID) or vanity name.
        #[arg(long)]
        group_id: String,
    },
    /// Search posts in a group.
    Posts {
        /// Group id (FBID) or vanity name.
        #[arg(long)]
        group_id: String,
        /// Text query to filter posts.
        #[arg(long)]
        query: Option<String>,
    },
    /// List a moderation queue (read-only in v1).
    Queue {
        /// Group id (FBID).
        #[arg(long)]
        group_id: String,
        /// Queue kind: pending-posts | membership | participation | spam.
        #[arg(long)]
        kind: String,
    },
}

#[derive(Args, Debug)]
pub struct ResearchArgs {
    #[command(subcommand)]
    pub command: ResearchCommand,
}

#[derive(Subcommand, Debug)]
pub enum ResearchCommand {
    /// Search Facebook (groups, events, people).
    Search {
        /// Free-text query.
        #[arg(long)]
        query: String,
        /// Sources: comma-separated groups|events|people (default all).
        #[arg(long)]
        scope: Option<String>,
    },
}

#[derive(Args, Debug)]
pub struct OpenArgs {
    #[command(subcommand)]
    pub command: OpenCommand,
}

#[derive(Subcommand, Debug)]
pub enum OpenCommand {
    /// Print the Messenger deep link for a friend's chat (m.me/<id>).
    Dm {
        /// Friend name (resolved via friends list).
        #[arg(long)]
        friend: String,
    },
    /// Print the group page link (its composer posts by hand).
    GroupPost {
        /// Group id (FBID).
        #[arg(long)]
        group_id: String,
    },
    /// Print the own-profile link (tap "Edit profile" there).
    ProfileEdit,
    /// Print the Page About tab link.
    PageAbout,
}

#[derive(Args, Debug)]
pub struct DiscoverArgs {
    #[command(subcommand)]
    pub command: DiscoverCommand,
}

#[derive(Subcommand, Debug)]
pub enum DiscoverCommand {
    /// Find posts from an area's groups in a time window, ranked.
    Posts {
        /// Place/area (keyword match on group names, e.g. Feni).
        #[arg(long)]
        area: String,
        /// Text query to filter posts.
        #[arg(long)]
        query: Option<String>,
        /// Window: today | 24h | 7d (default 24h).
        #[arg(long, default_value = "24h")]
        since: String,
        /// Sort: reacts | recent | funny (default reacts).
        #[arg(long, default_value = "reacts")]
        sort: String,
        /// How many posts to show (default 5, max 20).
        #[arg(long, default_value = "5")]
        limit: usize,
        /// How many area groups to search (default 5).
        #[arg(long, default_value = "5")]
        max_groups: usize,
        /// Ignore the 1-hour cache and fetch live.
        #[arg(long)]
        refresh: bool,
    },
    /// Top comments on a post (by replies — comments carry no
    /// reaction counts — or newest first).
    Comments {
        /// Post id or canonical post URL.
        #[arg(long)]
        post: String,
        /// Sort: reacts | recent (default reacts).
        #[arg(long, default_value = "reacts")]
        sort: String,
        /// How many comments (default 10, max 100).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
    /// Saved discover queries: re-run by cron, new items only.
    Watch {
        /// Save a query: --save <name> --area ... (same flags as posts).
        #[arg(long)]
        save: Option<String>,
        /// Run a saved query: --run <name>.
        #[arg(long)]
        run: Option<String>,
        /// List saved watches.
        #[arg(long)]
        list: bool,
        /// Place/area (for --save).
        #[arg(long)]
        area: Option<String>,
        /// Text query (for --save).
        #[arg(long)]
        query: Option<String>,
        /// Window (for --save, default 24h).
        #[arg(long, default_value = "24h")]
        since: String,
        /// Sort (for --save, default reacts).
        #[arg(long, default_value = "reacts")]
        sort: String,
        /// Limit (for --save, default 5).
        #[arg(long, default_value = "5")]
        limit: usize,
        /// How many area groups (for --save, default 5).
        #[arg(long, default_value = "5")]
        max_groups: usize,
        /// Minimum score to report on --run (default 0).
        #[arg(long, default_value = "0")]
        min_score: f64,
    },
}

#[derive(Args, Debug)]
pub struct AnalyzeArgs {
    #[command(subcommand)]
    pub command: AnalyzeCommand,
}

#[derive(Subcommand, Debug)]
pub enum AnalyzeCommand {
    /// Engagement on your posts (profile/group) or a Page.
    Engagement {
        /// Source: profile | page | group (default profile).
        #[arg(long, default_value = "profile")]
        source: String,
        /// Window: 24h | 7d | 30d (default 30d).
        #[arg(long, default_value = "30d")]
        since: String,
        /// Group id (required for --source group).
        #[arg(long)]
        group_id: Option<String>,
        /// How many posts to analyse (default 10, max 20).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
    /// What your newsfeed contains (topics, length, author mix).
    Feed {
        /// Window: 24h | 7d (default 24h).
        #[arg(long, default_value = "24h")]
        since: String,
        /// How many stories to sample (default 10, max 50).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
    /// Who engages with your posts (top commenters, segments).
    Audience {
        /// How many of your posts to analyse (default 10, max 20).
        #[arg(long, default_value = "10")]
        limit: usize,
    },
}

#[derive(Args, Debug)]
pub struct SuggestArgs {
    #[command(subcommand)]
    pub command: SuggestCommand,
}

#[derive(Subcommand, Debug)]
pub enum SuggestCommand {
    /// Content suggestions grounded in your engagement data.
    Content {
        /// Suggest for: profile | page (default profile).
        #[arg(long = "for", default_value = "profile")]
        target: String,
    },
    /// Save a prediction, or compare live numbers with a saved one.
    Track {
        /// Post id or canonical post URL.
        #[arg(long)]
        post: String,
        /// Predicted reactions (save mode; needs --predict-comments too).
        #[arg(long)]
        predict_reactions: Option<i64>,
        /// Predicted comments (save mode).
        #[arg(long)]
        predict_comments: Option<i64>,
        /// Note on the prediction (save mode).
        #[arg(long)]
        note: Option<String>,
    },
}
