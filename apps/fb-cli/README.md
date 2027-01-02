# fb-cli

One terminal CLI for **all of your Facebook scope** — your personal
profile, friends' updates, reaching out, commenting, reading,
researching, group management, and Pages. No browser, no password,
no login, no fake accounts, no scraping.

See [PLAN.md](PLAN.md) for the full plan and capability map, and
[SETUP.md](SETUP.md) for the token-minting guide.

## Three lanes

| Lane | How it works | What it covers |
| --- | --- | --- |
| **NATIVE** | This binary talks to the public Graph API with a Page access token you mint yourself. | Page bio/about/description, Page picture, Page posts/schedule/drafts, `auth status`. |
| **DELEGATED** | This binary shells out to the already-connected `facebook-cli` and parses its JSON. It never sees that tool's credential. | Profile show/feed, friends list/updates, reads, comments/replies, reactions, personal post/story, groups read/search/queues, saved items, events, followers. |
| **DRAFT-ONLY / MANUAL** | No supported API exists, so the CLI drafts and stores text; sending happens by hand. | Personal Messenger DMs, posting into Groups, scheduled personal-profile posts. |

**Forbidden, always:** fake accounts, scraping, password login,
cookie-based automation, bot-check evasion.

## Install

```sh
# From this repo (release binary comes from GitHub Actions CI):
cargo build --release --jobs 1
# Binary: target/release/fb-cli
```

## First run

```sh
# 1. Mint a Page token (see SETUP.md), then prove it works:
export FB_PAGE_TOKEN='<your-page-token>'   # or: fb-cli auth store < token.txt
fb-cli auth status

# 2. Delegated commands need NO token — they use the connected
#    facebook-cli session and work right away:
fb-cli profile show
fb-cli friends updates
```

## Usage

```sh
fb-cli [--page-id ID] [--json] [--dry-run] [--verbose] <command>

# Token
fb-cli auth status                 # token alive? scopes? Page reachable?
fb-cli auth store                  # read token from stdin -> OS keyring

# Page (native)
fb-cli page show
fb-cli page set-bio --about "..." [--description "..."] [--website URL] [--phone ..] [--emails ..]
fb-cli page set-picture --file pic.png | --url https://... | --photo <photo-id>

# Page posts (native)
fb-cli post publish --message "..." [--link URL] [--photo file]...
fb-cli post schedule --message "..." --at "2026-12-22 10:00" [--link URL] [--photo file]...
fb-cli post draft --message "..." [--link URL] [--photo file]...
fb-cli post episode --dir <episode-dir> --template "{title} ({duration})" [--link URL]
fb-cli post list [--limit N]
fb-cli post delete <post-id>

# Profile + friends (delegated)
fb-cli profile show
fb-cli profile feed [--limit N]
fb-cli friends list [--name ...] [--city ...] [--limit N]
fb-cli friends updates [--limit N] [--all]   # watcher: only stories not seen before

# Reading (delegated)
fb-cli read post --id <id> | --url <url>
fb-cli read comments --post-id <id> [--limit N]
fb-cli read reactions --post-id <id>
fb-cli read feed [--friends] [--limit N]
fb-cli read timeline [--profile-id <id>] [--limit N]
fb-cli read story

# Reach out (delegated, draft-first — nothing is ever auto-sent)
fb-cli reach draft --kind comment|dm|post --target <id-or-name> --text "..."
fb-cli reach send --draft <id> --confirm
fb-cli reach react --post-id <id> --type LIKE|LOVE|WOW|HAHA|SORRY|ANGER --confirm
fb-cli reach list-drafts

# Groups (delegated reads; queues are read-only in v1)
fb-cli groups list [--query ...] [--role ...]
fb-cli groups show --group-id <id>
fb-cli groups posts --group-id <id> [--query ...]
fb-cli groups queue --group-id <id> --kind pending-posts|membership|participation|spam

# Research (delegated Facebook-native search)
fb-cli research search --query "..." [--scope groups|events|people]

# Deep links for manual steps (print-only, sends nothing)
fb-cli open dm --friend <name>              # m.me/<id> — one tap opens the chat
fb-cli open group-post --group-id <id>      # group page — its composer posts by hand
fb-cli open profile-edit                    # own profile — tap "Edit profile"
fb-cli open page-about                      # Page About tab (Description lives there)

# Discovery (delegated + local SQLite index, cache-first 1 h)
fb-cli discover posts --area <place> [--query ...] [--since today|24h|7d] [--sort reacts|recent|funny] [--limit N] [--refresh]
fb-cli discover comments --post <id|url> [--sort reacts|recent] [--limit N]
fb-cli discover watch --save <name> --area <place> [--query ...] [--since ...] [--sort ...] [--limit N] [--min-score N]
fb-cli discover watch --run <name>          # new items only, above the score threshold
fb-cli discover watch --list

# Analysis (delegated)
fb-cli analyze engagement --source profile|group [--since 24h|7d|30d] [--group-id <id>] [--limit N]
fb-cli analyze feed [--since 24h|7d] [--limit N]
fb-cli analyze audience [--limit N]

# Suggestions (delegated + local index)
fb-cli suggest content --for profile|page
fb-cli suggest track --post <id|url> --predict-reactions N --predict-comments M [--note "..."]
fb-cli suggest track --post <id|url>          # compare live numbers with the saved prediction
```

## Rules that never bend

- **Draft-then-approve.** `reach draft` only writes a local file.
  `reach send` / `reach react` need `--confirm` for that exact item.
  A cron or hook must never call `reach send`.
- **DM drafts cannot be sent by the CLI.** No API can send a
  personal Messenger DM. `reach send` on a DM draft refuses and
  shows the exact text for him to send himself from the Facebook app,
  plus the one-tap `https://m.me/<friend-id>` link (`open dm` prints
  the same link without drafting).
- **Discovery scores are honest.** "Funny" is a Haha-count proxy
  score (Haha + Haha share + comments, recency-decayed) — the output
  says so and never claims a post IS funny. Comments carry no
  reaction counts, so `discover comments --sort reacts` ranks by
  reply count and says so. Personal profiles have no reach data, so
  engagement is always reactions + comments per post, never a
  rate-vs-reach. Suggestions carry a strength label
  (strong/medium/weak by sample size) and list what flopped too.
- **Discover cache.** Results live in `~/.config/fb-cli/discover.db`
  (SQLite, no secrets in it). Repeat queries within 1 hour are
  served from the cache; `--refresh` forces a live fetch. `discover
  watch` diffs on the same index and reports only new items above
  the saved score threshold.
- **`--dry-run` works on every write:** it prints the exact request
  (token redacted for native calls, exact `facebook-cli` argv for
  delegated calls) and sends nothing. `--dry-run` never updates
  friends seen-state or deletes drafts.
- **Native writes are verified by a readback GET** afterwards; a
  mismatch is reported as `unconfirmed` and exits non-zero. Never
  retry a write blindly — check the Page first.
- **Friends watcher is quiet by design:** `friends updates` prints
  only stories not seen before (state in
  `~/.config/fb-cli/friends-seen.json`, newest 500 ids). Zero new
  stories: human mode prints nothing, `--json` prints
  `{"new": [], "count": 0}`. It never reacts, comments, or marks
  anything read. Limitation, stated plainly: the feed is a ranked
  sample (max 10 stories per call), not a complete firehose — a
  friend's post that never surfaces cannot be seen by the watcher.
  `read timeline --profile-id <id>` is the targeted fallback.
- **Token is lazy.** Only `auth`, `page`, and `post` need the Page
  token. Delegated commands run with no token at all — a missing
  Page token never blocks reading friends' updates.
- `about` (bio) is at most 100 characters (Meta's limit).
  `description` has no documented cap.
- Schedule times are `YYYY-MM-DD HH:MM` in the configured timezone
  (default `Asia/Dhaka`), 10 minutes to 30 days ahead.
- Images: PNG/JPEG/GIF, at most 10 MB, at least 200×200 px.
- Exit codes: 0 ok, 1 usage/validation, 2 auth (incl. expired
  token), 3 permission, 4 rate-limited, 5 API/transport.
- Config lives in `~/.config/fb-cli/config.toml` (`page_id`,
  `graph_version`, `timezone`). No secrets in config, ever. The old
  v1 config dir `~/.config/fb-page-cli/` is abandoned, never
  auto-migrated (it may hold a credentials file).

## Token storage (Page lane only)

1. `FB_PAGE_TOKEN` env var (Muse-driven mode).
2. OS keyring (`fb-cli` / `page-token`) — direct-terminal mode.
3. `~/.config/fb-cli/credentials.toml` (mode `0600`) — fallback
   when no keyring is available.

The personal lanes need no new credential: they go through the
already-connected `facebook-cli` session.

## Development

```sh
cargo build --jobs 1     # VM has ~2.3 GB usable RAM; keep jobs low
cargo test --jobs 1      # 82 tests: 38 unit + 44 integration (stub facebook-cli + mock Graph)
cargo clippy --jobs 1 --all-targets -- -D warnings
```

No real Facebook calls in tests: native paths hit a local mock
Graph server, delegated paths hit a stub `facebook-cli` script
(`FB_CLI_BIN` override) that records its argv.
