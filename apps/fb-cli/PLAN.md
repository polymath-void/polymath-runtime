# fb-cli — Plan v2 (general Facebook CLI)

**Status:** v2 PLAN + v2 scaffold built (Step 5 extended 2026-12-21,
48 tests green: 23 unit + 10 delegate + 10 mock-Graph + 5 validation;
`cargo clippy --all-targets -- -D warnings` clean); awaiting his
review of the v2 scope. Nothing changed on Facebook; no token minted.
**Date:** 2026-12-21 (v1); v2 revision 2026-12-21. **Owner:** Shuvo.
**Accounts:** personal profile Rahman Shuvo (`@Rahmanshuvo0`,
`fb_user_id 100001895242830`); Thought Station Page
(`page_id 1514440985090191`, categories Podcast + Education) is the
default Page (`--page-id` overrides for future Pages).

## 0. Course correction (user, 2026-12-21)

> "Etaa ke shudhu thought station focused banais na. Amader aro
> projects asbe, samne toree aroo onk kichu maintain korte hobe
> Facebook er, jemon amar profile handle, friends der updates amk
> janano, amar hoye reach out, commenting, reading, researching,
> group managements and others. So sob scope maintain kore banaa."

Translation: do NOT make it Thought Station-only. More projects are
coming; the CLI must maintain ALL of his Facebook scope — profile,
friends' updates, reach-out on his behalf, commenting, reading,
researching, group management, Pages, and more.

**What changed:** project renamed `fb-page-cli` → **`fb-cli`**
(directory `~/workspace/projects/fb-cli/`, binary `fb-cli`, package
`fb-cli`, config `~/.config/fb-cli/`). The v1 Page work is unchanged —
it is now ONE lane of the CLI, not the whole CLI. The v1 findings
(endpoints, permissions, rate limits, scaffold notes) are preserved
below; nothing was lost in the rename.

## 1. Scope — three lanes, one command surface

Every operation the user may ask for falls into exactly one lane.
The CLI is honest about which lane each command is in, and refuses
with a reason instead of pretending.

| Lane | Meaning | Examples |
|---|---|---|
| **NATIVE** | Implemented in this binary against the public Facebook Graph API with his own Page access token. | Page bio/about/description, Page picture, Page posts/schedule/drafts, `auth status`. |
| **DELEGATED** | Implemented by shelling out to the existing `facebook-cli` (stefi proxy, already connected to his account) and parsing its JSON. `fb-cli` never sees or handles that tool's credential. | Profile show/feed, friends list/updates, read post/comments/reactions/feed/timeline/story, comment/reply/react, personal-profile post + story, groups list/details/posts search, group moderation queues (read), saved items, events search, followers. |
| **DRAFT-ONLY / MANUAL** | No supported API exists. `fb-cli` can draft the text and store it; the send happens by hand (him, or a browser task he drives). The CLI refuses to auto-send and says why. | Personal Messenger DMs, posting into Groups, scheduled personal-profile posts. |
| **FORBIDDEN** | Never built, never attempted. | Fake accounts, scraping, password login, cookie-based automation, bot-check evasion, any automated access to a personal profile that Facebook's Terms forbid. |

### v1 (ship this — Page lane built; personal lanes scaffolded)
- `page show` / `page set-bio` / `page set-picture` (native, Graph API).
- `post publish` / `schedule` / `draft` / `list` / `delete` /
  `episode --dir --template` (native, Graph API).
- `auth status` / `auth store` (native token).
- `profile show` / `profile feed` (delegated).
- `friends list` / `friends updates` (delegated; watcher design §7).
- `read post` / `comments` / `reactions` / `feed` / `timeline` /
  `story` (delegated, read-only).
- `reach draft` / `reach send` / `reach react` / `reach list-drafts`
  (delegated, draft-first + `--confirm`; DM drafts are draft-only).
- `groups list` / `show` / `posts` / `queue` (delegated read;
  approve/decline unverified — see §11).
- `research search` (delegated: groups + events + people search).
- Every write: `--dry-run` (print the exact request, send nothing),
  readback verification where a readback exists (native writes),
  exit codes 0–5 per the error model (§5).

### v1.1 (stretch)
- Friends-updates watcher as a cron job (30-min, like the Thought
  Station email watcher): report only what's new, never spam (§7).
- Thought Station episode auto-announcement (`post episode` live use).

### v2 (later, not this build)
- Cover photo, Page insights (`read_insights`), comment replies on
  Page posts, Reels/video posts (native).
- Page Messenger (`pages_messaging`, Page→user replies) — needs App
  Review for Advanced Access; only if he wants it (§10 Q8).
- Group moderation approve/decline inside `fb-cli` — only after the
  exact `facebook-cli` flags are verified (§11); until then queues
  are read-only in `fb-cli`.

### Out of scope — NOT supported by this design (no silent fallback)
- Anything needing his Facebook password or a browser login. There is
  no login path in this CLI at all (see §3).
- Personal-profile posting/scheduling/messaging **by API** — no API
  exists (see §2). `facebook-cli` covers personal posting through
  its own connected session (delegated lane), not through the public
  Graph API; that distinction is recorded, not hidden.
- Group posting/management **by API** — the Groups API was removed
  2024-04-22 (see §2). Draft-only + manual.
- Page name / username / category changes — verify in Step 4; if the
  API refuses, the CLI reports it and stops. No browser fallback, ever.
- Ads, Marketplace selling, dating, or anything outside his named
  scope until he asks for it.

## 2. Capability map — the honest answer to "what can it do?"

Researched 2026-12-21 (sources §12). Each row names the lane, the
mechanism, and the limit. Nothing here is guessed: Graph API limits
come from Meta's changelog as reported by multiple independent
sources; `facebook-cli` coverage comes from running its `--help` on
this VM.

| He asked for | Lane | How it works | Limit |
|---|---|---|---|
| Page bio/about/description | NATIVE | `POST /{page-id}` (`pages_manage_metadata`) | `about` max 100 chars (Meta). |
| Page profile picture | NATIVE | `POST /{page-id}/picture` | Which permission it needs is unverified (§11); may create a feed story. |
| Page posts / schedule / drafts | NATIVE | `POST /{page-id}/feed`, `/photos` | Schedule 10 min–30 days (client-enforced). |
| Profile handle (show/feed) | DELEGATED | `facebook-cli me`, `profile info`, `timeline fetch` | Read-only in the CLI; profile bio/picture edits are manual. |
| Friends' updates, tell him | DELEGATED | `facebook-cli feed friends` + `feed newsfeed` (+ pagination), diffed against a seen-state file; `friends updates` prints only new items (§7) | Max 10 stories per call; ranked feed, not a complete firehose; no real-time push (no personal-feed webhooks exist). |
| Reach out on his behalf | DELEGATED + DRAFT-FIRST | `reach draft` stores text; `reach send --draft <id> --confirm` executes via `facebook-cli` (comment / personal post). DM drafts have NO send path (see below). | Nothing is ever auto-sent. Every send needs `--confirm` AND the `facebook-cli` approval card (if it surfaces — §11). |
| Commenting (incl. replies) | DELEGATED | `facebook-cli post comments add` (+ `--parent-comment-id`) | Same draft-first + `--confirm` rule. |
| Reacting | DELEGATED | `facebook-cli post reactions add` | Same `--confirm` rule. |
| Reading (posts, comments, reactions, feed, timeline, stories) | DELEGATED | `facebook-cli post read`, `post comments read`, `post reactions read`, `feed newsfeed/friends`, `timeline fetch`, `story feed` | Read-only; what Facebook's proxy returns is what you get. |
| Researching | DELEGATED | `facebook-cli groups search`, `events search`, `me friends --json-query` | Facebook-native search only. Open-web research stays with Muse's own tools, not the CLI. |
| Group management | DELEGATED (read) + MANUAL | `groups search/details/posts`, `pending-*/spam list` queues | No API to post into groups or manage members (Groups API removed 2024). Queue approve/decline flags unverified (§11) — read-only until verified. |
| Personal Messenger DM | DRAFT-ONLY | `fb-cli` drafts the text + resolves the friend; the user sends it from his app/browser. | **No API exists** for personal-profile DMs. Messenger Platform is Pages only. Cookie/browser automation as a person violates Facebook ToS §3.2 — forbidden. |
| Posting into Groups | DRAFT-ONLY | `fb-cli` drafts the text; post via the group's own scheduler or by hand. | Groups API removed 2024-04-22; no replacement. |
| Scheduled personal post | DRAFT-ONLY | `fb-cli` drafts + reminds; `facebook-cli post create` publishes NOW only. | No API + no scheduler for personal profiles. |
| Page Messenger (Page→user) | v2, NATIVE | `POST /{page-id}/messages` (`pages_messaging`) | Needs App Review (Advanced Access). Not in v1. |

### Why the public Graph API cannot cover the personal scope

- **Personal posting: gone since 2018.** The `publish_actions`
  permission was deprecated in Graph API v3.0 and removed 2018-08-01
  (Cambridge Analytica aftermath). Meta's API "publishes to Pages
  only" — there is no current or planned path back.
- **Reading friends' posts by API: effectively unavailable.**
  `user_posts` exists in the docs but is restricted to a limited set
  of partners and needs Advanced Access + App Review + Business
  Verification; `user_friends` returns only friends who also use the
  app; `read_stream` (news-feed read) was deprecated in v2.3. No
  personal-feed webhooks exist (only `email` change). Live personal
  feed reading via the public API is not a real option for this use.
- **Groups API: deleted.** Deprecated in v19.0 (2024-01-23), removed
  from every version 2024-04-22, with `publish_to_groups` and
  `groups_access_member_info`. Group admins can no longer install apps
  on a group. The only remaining group surface is Facebook's own UI.
  (One narrow exception — Private Replies — needs a Page token and a
  webhook; out of scope for personal groups.)
- **Messenger: Pages only.** The Messenger Platform (Send API) works
  with Page access tokens. "A personal profile cannot receive comment
  webhooks or send Messenger messages through the API" — professional
  mode changes nothing. Tools that DM as a person log in with the
  password and drive the site; Facebook's ToS §3.2 forbids automated
  access without permission.
- **What fills the gap:** the already-connected `facebook-cli`
  (stefi proxy). It operates through the linked account's own
  session, which is why it CAN publish a personal post, comment,
  react, read feeds and search groups — none of which the public
  Graph API offers. `fb-cli` delegates those operations to it
  instead of re-implementing them against the public API. That is the
  whole architecture (§5).

## 3. Auth — token/session only, no password, no login

Unchanged from v1 for Page ops, extended for the personal lanes.
Shuvo will NOT hand over his Facebook account access to Muse — no
password, no login, no browser sign-in. Two credentials, two lanes,
and the CLI never confuses them:

- **Page lane:** ONE credential, a Page access token he mints
  himself in Facebook's own UI (SETUP.md §2.1/2.2). The CLI never
  sees, asks for, or stores his Facebook password. If an operation
  cannot be done with the token, the CLI says so and stops — it never
  falls back to a login.
- **Personal lanes:** NO new credential. `fb-cli` shells out to the
  already-connected `facebook-cli`; that tool's session (token lives
  server-side in the stefi proxy) does the work. `fb-cli` never sees,
  stores, prints, or logs that credential — it only passes arguments
  and reads back JSON. If `facebook-cli` reports the account is not
  connected, `fb-cli` reports that plainly and stops.

### 3.1 What he mints (Route A — recommended for v1, no Business Portfolio needed)
1. **Create a Meta app** (his action, in his own browser at developers.facebook.com):
   My Apps → Create App → type **Business** → name it e.g. `fb-cli`
   (v1 suggestion was `Thought Station CLI` — confirm the name, §10
   Q2) → Create. Add the **Facebook Login** product to the app. He
   must hold a role on the app (admin — he will, he creates it). No
   App Review is needed for his own use: in development mode an app's
   permissions work for people with a role on the app, and he is the
   admin.
2. **Graph API Explorer** (developers.facebook.com/tools/explorer/): select his app →
   User Token → tick exactly these permissions → Generate Access Token → log in as himself
   and grant. This gives a **short-lived user token (~1–2 hours)**.
   - `pages_show_list` — list the Pages he manages (`/me/accounts`).
   - `pages_read_engagement` — read Page content/metadata (dependency of `pages_manage_posts`).
   - `pages_manage_posts` — create/edit/delete Page posts.
   - `pages_manage_metadata` — update Page settings (bio/about/description, picture).
3. **Access Token Debugger** (developers.facebook.com/tools/debug/accesstoken/): paste the
   short-lived token → **Extend Access Token** → long-lived user token (**~60 days**).
   The Debugger does the `fb_exchange_token` exchange, so the app secret is never typed
   anywhere by him and never touches the CLI.
4. **Fetch the Page token:** in the Explorer, with the long-lived token, run `GET me/accounts`
   and copy the `access_token` for **Thought Station** (`1514440985090191`).
   Equivalent curl: `curl "https://graph.facebook.com/v27.0/me/accounts?access_token=<LONG_LIVED_USER_TOKEN>"`.
   A Page token minted from a long-lived user token has **no expiration date** (`expires_at: 0`).
   It still dies if he changes his Facebook password, removes the app, or loses his Page role.
5. **Hand the token to the Secure Vault — never in chat.** Muse shows him the API-credential
   card (`credentials.request_api_access`, provider `custom.facebook-pages`,
   `api_hosts: ["graph.facebook.com"]`, `auth_scheme: api_key`,
   `placement: query_param:access_token`). He pastes the token on that secure page only.
   The token then lives in the registered connection `custom.facebook-pages`, never in a file,
   never in chat, never in logs.

### 3.2 Route B — system-user token (sturdier upgrade, phase 2)
In Meta Business Suite → Business Settings → Users → System Users → Add a system user →
assign the Thought Station Page (tasks MANAGE + CREATE_CONTENT + MODERATE) → Generate New
Token with the same four scopes. A system-user token **does not expire and is not tied to his
password**. Requires the Page to be owned by a Business Portfolio. Whether the Page is already
in one is **unverified** — check in Step 4. If it is, Route B is the better long-term token;
if not, Route A ships first and Route B waits until he decides to set up a portfolio.
A Route B token works for ANY Page the system user is assigned — so as future Pages arrive,
assign them to the same system user instead of minting per-Page tokens.

### 3.3 How the CLI gets the token (two modes, one credential)
- **Muse-driven mode (default):** the parent agent resolves the Secure Vault credential and
  passes it to the CLI process as the `FB_PAGE_TOKEN` environment variable at invocation time.
  The CLI reads env, uses it, never prints it, never writes it to disk.
- **Direct-terminal mode (his laptop):** the token lives in the OS keyring
  (`keyring` crate, Secret Service on Linux). Bootstrap once, by him, with the token piped on
  stdin — `fb-cli auth store` reads stdin, writes keyring, never echoes:
  `cat token.txt | fb-cli auth store` (and then he deletes `token.txt`).
  Fallback if no keyring is available: `~/.config/fb-cli/credentials.toml`, mode `0600`,
  containing only the token.
- The CLI never logs a URL or header containing the token. Every log/error line is redacted
  (`access_token=***`). The token value never appears in `--verbose` output.
- **Delegated commands never touch the token.** Token resolution happens
  lazily: only `auth`, `page` and `post` commands resolve it. `profile`,
  `friends`, `read`, `reach`, `groups`, `research` run without any
  token — they use the `facebook-cli` session. (v1 resolved the token
  for every command; v2 must not — a missing Page token must never
  block reading his friends' updates.)

### 3.4 Expiry, invalidity, revocation (Page token)
- **Detection:** `auth status` calls `GET /me/permissions` (lists granted/declined scopes) and
  `GET /{page-id}?fields=id,name` (proves the token works). Every command maps Graph error
  **190** (invalid/expired OAuth token; subcodes 463 expired, 458 app not installed, 467
  password-changed) to one plain message: `Token invalid/expired — re-mint it (SETUP.md steps 2–5) and store it again.` Exit code 2.
- **Data-access expiry:** even a valid token stops working 90 days after he was last active in
  the app. The CLI cannot see this date without the app secret (it deliberately never handles
  the secret), so the plan is calendar-based: if `auth status` fails after ~90 days of no use,
  re-mint. The CLI's error message says this.
- **Revocation (his kill-switch, no password change needed):** Facebook Settings → Apps and
  Websites → remove the app (kills the user token and the derived Page token), or Business
  Settings → System Users → delete/regenerate the system-user token (Route B), or Page
  Settings → Page access → remove the app. The CLI cannot revoke (no endpoint needed) and
  never needs to.

## 4. Graph API reference (researched 2026-12-21; pin version at build time)

Base: `https://graph.facebook.com/v27.0/` (v27.0 is the version in
Meta's Dec 2026 docs as the v1 research found it; secondary sources
disagree — v25.0 (Feb 2026) and v26.0 (Jul 2026) are also cited —
confirm the newest at implementation, then pin it in config; each
version lives ~2 years). The version question is §11, not a guess.

### 4.1 Page operations (NATIVE lane — carried over from v1, unchanged)

| Operation | Endpoint | Permission(s) | Page task needed |
|---|---|---|---|
| List my Pages + Page tokens | `GET /me/accounts` (long-lived user token) | `pages_show_list` | — |
| Update bio/about/description | `POST /{page-id}` with `about`, `description`, `website`, `phone`, `emails` | `pages_manage_metadata` | `MANAGE` |
| Set profile picture | `POST /{page-id}/picture` with `picture` (hosted HTTPS image URL) or `photo` (existing Page photo id); multipart `source` upload also works | `pages_manage_posts` **or** `pages_manage_metadata` — **unverified which** (see below) | `MANAGE` (assumed; verify) |
| Publish text/link post | `POST /{page-id}/feed` with `message` and/or `link` | `pages_manage_posts` (+ `pages_read_engagement`, `pages_show_list`) | `CREATE_CONTENT` |
| Publish photo post | `POST /{page-id}/photos` (`url` or multipart `source`, `caption`, `published`) | `pages_manage_posts` | `CREATE_CONTENT` |
| Schedule a post | Same `/feed` call + `published=false` + `scheduled_publish_time` (Unix seconds) | `pages_manage_posts` | `CREATE_CONTENT` |
| Read Page info | `GET /{page-id}?fields=id,name,about,description,username,link,picture` | `pages_read_engagement` | — |
| Check granted scopes | `GET /me/permissions` | — (any valid user token; Page token works) | — |

Field notes (v1, unchanged):
- `about` maps to the Description setting in Edit Page Info and Meta's Page reference states a
  **limit of 100 characters**. (Some third-party tools say 255 — that is not Meta's figure.
  The CLI enforces 100 and lets the server reject anything longer.) `description` maps to
  Additional Information and has **no documented cap**.
- Current bio the Page uses today: `শেখার রেডিও — কঠিন বিষয় সহজ ভাষায়, শুধু অডিওতে। 🎙️`
  (fits in 100 chars — verify by count in Step 4; the About text is longer and belongs in
  `description`).
- Scheduling window: Meta's own pages disagree (Posts guide: 10 min–30 days; Feed reference:
  10 min–75 days). **Enforce 10 min–30 days client-side** — safe under every version.
- Photo upload limits (`/photos`): JPEG, BMP, PNG, GIF, TIFF, ≤10 MB; PNGs under 1 MB
  recommended; Meta rejects images under 200×200 px. Profile picture: square 196×196 px or
  larger recommended; the current mic icon is 1600×1600 PNG (540 KB) — fine.
- Unpublished photos are deleted after ~24 h if unused — upload close to the publish call.
- **App Review: NOT needed for this build.** Standard Access covers people with a role on the
  app; Shuvo is the app admin and the only user. Advanced Access + Business Verification are
  only needed if the CLI ever serves someone else's Page — it will not.
- **Rate limits:** Pages API calls with a Page token use Business Use Case limits —
  4,800 calls / 24 h × engaged users of the Page. His volume (a few posts a day) will never
  approach this. Still implement: read `X-App-Usage`, `X-Page-Usage`,
  `X-Business-Use-Case-Usage` headers on every response, warn above 80%, and exponential
  backoff on throttling errors (4, 17, 32, 613, 80001 — 80001 is the Pages BUC code).

### 4.2 What the existing `facebook-cli` is — and why it cannot be extended

- Binary: `/opt/hatch/bin/facebook-cli`, 37 MB stripped ELF, v0.1.0, banner
  "Facebook CLI via stefi proxy". It talks to a hosted proxy over the `JARVIS_STEFI_PROXY_SOCK`
  Unix socket; the access token lives server-side in the proxy. There is **no local token file,
  no config dir, no env var** holding the credential (verified: no `~/.config` entry, no
  `FB_*`/`META_*` env names). Its token **cannot be reused** by a new CLI.
- Coverage (verified by running `--help` on this VM, 2026-12-21):
  - `me` (identity), `me friends` (list + name/city/hometown/work/education filters,
    `--json-query` SocialGraphSearch, birthdays within N days, pagination),
    `me followers` (list followers, paginated).
  - `profile info` (any profile by id/vanity; defaults to own),
    `timeline fetch` (a profile's posts, `--limit` max 20, `--after`).
  - `feed newsfeed` (ranked algorithmic newsfeed, max 10/call, paginated),
    `feed friends` (ranked friends-only feed, max 10/call, paginated).
  - `post read` (by id/URL), `post comments read`, `post comments add`
    (with `--parent-comment-id` for replies), `post reactions read`,
    `post reactions add` (LIKE/LOVE/WOW/HAHA/SORRY/ANGER),
    `post create` (publish ONE personal post after approval;
    `--privacy`, `--share-to-story/instagram/threads`), `post audiences`,
    `post crossposting`.
  - `story feed` (story tray, read-only), `story create --file`
    (publish one photo to the personal Story, approval-gated).
  - `groups search` (member groups + public search, role filters),
    `groups details`, `groups posts` (search posts in a group, `--query`,
    sort, `--min-timestamp`/`--max-timestamp`, limit 20),
    `groups pending-posts|pending-membership-requests|
    pending-participation-requests|spam list` (review queues; `--help`
    shows only `list` — approve/decline flags unverified, §11).
  - `pages categories|list|access|account-insights`,
    `posts get|list|create|reschedule|cancel-schedule`,
    `drafts create|show|edit|delete|publish`.
  - `saved list|add|remove|collections`, `events search|details`,
    `link-sharing decode-url`, marketplace commands.
  - **No bio/about edit, no profile-picture upload, no Page info
    edit** — that gap is why the NATIVE lane exists. **No Messenger
    send/read** — Messenger reads live in the separate
    `messenger_read` connector (Muse-side, not CLI scope).
- The proxy's command surface is fixed; adding the two missing Page
  operations means a new client against the Graph API directly (the
  NATIVE lane), and unifying everything under one command surface
  means a delegating wrapper (the DELEGATED lane) — that is this
  project.

## 5. Architecture

- **Language: Rust.** His stack (tokio, reqwest, serde), native single binary, matches
  void-launcher/QuickJS work. The toolchain is already on the VM: cargo/rustc **1.99.1** at
  `~/.cargo/bin/` (not on default PATH — export it). No young third-party Facebook crate as the core: `facebook-api-rs`
  (Graph v23.0) and `facebook-sdk-rs` (v0.8.0) exist but are small and their coverage of the
  `/picture` edge is unproven — use **raw `reqwest` + `serde`/`serde_json` calls** against the
  Graph API (six endpoints, full control, nothing hidden). Re-evaluate crates in Step 4 only
  if the raw calls show a gap.
- **Crates:** `clap` 4 (derive), `tokio` (full — his stack), `reqwest` (rustls-tls, json,
  multipart, blocking not needed), `serde`/`serde_json`, `thiserror`, `chrono` (Asia/Dhaka
  schedule parsing), `image` (validate picture dims/format before upload), `keyring`
  (direct-terminal token storage), `toml` + `directories` (config). **New:** no new crates
  for delegation — `std::process::Command` shells out to `facebook-cli`.
- **Layout** (under `~/workspace/projects/fb-cli/`):
  ```
  PLAN.md            # this file (v2)
  SETUP.md           # the token-minting guide for Shuvo (PLAN §3.1/3.2, copy-pasteable)
  README.md          # usage
  Cargo.toml
  src/main.rs        # clap root, global flags, exit codes
  src/lib.rs         # dispatch: token resolved LAZILY — only page/post/auth need it
  src/cli.rs         # command definitions (v2 tree, §6)
  src/graph.rs       # Graph client (NATIVE lane): base URL+version, auth, retries, rate-limit headers
  src/auth.rs        # token sources (env / keyring / file), auth status, error-190 mapping
  src/delegate.rs    # DELEGATED lane: run facebook-cli, parse its JSON, map its errors
  src/state.rs       # seen-state for friends updates (JSON file, capped)
  src/drafts.rs      # reach-out draft store (JSON files under config dir)
  src/commands/page.rs     # show, set-bio, set-picture (native)
  src/commands/post.rs     # publish, schedule, draft, list, delete, episode (native)
  src/commands/auth_cmd.rs # status, store
  src/commands/profile.rs  # show, feed (delegated)
  src/commands/friends.rs  # list, updates watcher (delegated + seen-state)
  src/commands/read.rs     # post, comments, reactions, feed, timeline, story (delegated)
  src/commands/reach.rs    # draft, send, react, list-drafts (delegated, draft-first)
  src/commands/groups.rs   # list, show, posts, queue (delegated read)
  src/commands/research.rs # search (delegated)
  src/validate.rs    # about ≤100 chars, schedule window, image checks, token redaction
  src/error.rs       # GraphError + CliError (code/subcode/message) → plain message + exit code
  tests/             # CLI integration tests (mocked Graph responses; stub facebook-cli; no real calls)
  .github/workflows/ci.yml  # build + clippy + tests on push (his proven build path)
  ```
- **Config:** `~/.config/fb-cli/config.toml` — `page_id` (default `1514440985090191`),
  `graph_version` (pinned), `timezone` (`Asia/Dhaka`). **No secrets in config, ever.**
  Seen-state: `~/.config/fb-cli/friends-seen.json`. Drafts:
  `~/.config/fb-cli/drafts/<id>.json`. (v1 config dir `~/.config/fb-page-cli/`
  is abandoned by the rename; if a v1 credentials file exists there, `auth status`
  should say so once and point at the new path — do not auto-migrate secrets.)
- **Delegation (`src/delegate.rs`) — the rules:**
  - Binary: `FB_CLI_BIN` env override, default `/opt/hatch/bin/facebook-cli`.
  - Run with stdout + stderr piped (never inherit the terminal — output must stay
    parseable JSON). Exit 0 + valid JSON stdout → return the value. Empty stdout →
    `null`. Non-JSON stdout or non-zero exit → `CliError::Api` with the first 300
    chars of stderr/stdout. Stderr containing `not connected`, `expired`,
    `PROFESSIONAL_CONSENT_REQUIRED` or `consent` → `CliError::Auth` (exit 2).
  - `--dry-run` prints `DRY-RUN facebook-cli <args...>` to stderr and sends nothing.
    `--verbose` prints `RUN facebook-cli <args...>` first.
  - **Writes need `--confirm`.** Every delegated write (`reach send`,
    `reach react`, personal `post` publish via delegation) refuses without an
    explicit `--confirm` flag: print what would run and exit 1. This is
    fb-cli's own gate, independent of whatever approval the proxy shows.
    Whether the proxy's approval card surfaces when `facebook-cli` runs as
    a child process is **unverified** (§11) — until Step 4 proves it, the
    `--confirm` flag is the gate, and reads never need it.
  - Never pass a token, password, or any secret to the child. Arguments are
    data (post ids, text); the child's own session authenticates.
- **Draft-then-approve (`reach`, §7):** a draft is a local JSON file —
  `{id, kind: comment|dm|post, target, text, created_at}`. `reach draft`
  only writes the file and prints the id. `reach send --draft <id>
  --confirm` executes it (comment → `post comments add`; personal post →
  `post create`). A DM draft has no send path: `reach send` on it prints
  the refusal + the text for him to send by hand, and exits 1. Drafts
  never expire, never auto-send, and are never sent by a cron.
- **Error model:** every Graph error becomes `{code, subcode, message}` → a plain-language
  message + what to do next. Exit codes: 0 ok, 1 usage/validation, 2 auth (incl. 190),
  3 permission (200 / missing scope or Page task), 4 rate-limited (backoff applied first,
  then this if still throttled), 5 API/transport error (incl. delegation failures).
  After an uncertain write (timeout, disconnect), **never retry blindly** — read back the current state first and report
  `confirmed` / `unconfirmed` / `not done`.
- **VM build notes:** usable RAM is ~2.3 GB (virtio balloon) — build with `cargo build --jobs 1`
  (or 2) on the VM; release binaries come from GitHub Actions CI (his proven path, same as
  void-launcher). `cargo clippy` + `cargo test` in CI on every push.

## 6. Command tree (v2)

```
fb-cli [--page-id ID] [--json] [--dry-run] [--verbose] <command>
  auth status                 # token alive? scopes? Page reachable? (native)
  auth store                  # read token from stdin → OS keyring (direct-terminal mode)
  page show                   # id, name, about, description, username, link, picture
  page set-bio --about "..." [--description "..."] [--website URL] [--phone ..] [--emails ..]
  page set-picture --file pic.png | --url https://... | --photo <photo-id>
  post publish --message "..." [--link URL] [--photo file]...
  post schedule --message "..." --at "2026-12-22 10:00" [--link URL] [--photo file]...
  post draft --message "..." [--link URL] [--photo file]...
  post episode --dir <episode-dir> --template "...{title}...{topic}...{duration}..."
  post list [--limit N]
  post delete <post-id>
  profile show                # own identity + profile info (delegated)
  profile feed [--limit N]    # own timeline posts (delegated)
  friends list [--name ...] [--city ...] [--limit N]   # (delegated)
  friends updates [--limit N] [--all]                  # new friends' posts only (delegated + seen-state)
  read post --id <id> | --url <url>                    # (delegated)
  read comments --post-id <id> [--limit N]             # (delegated)
  read reactions --post-id <id>                        # (delegated)
  read feed [--friends] [--limit N]                    # (delegated)
  read timeline --profile-id <id> [--limit N]         # (delegated)
  read story                                           # story tray (delegated)
  reach draft --kind comment|dm|post --target <id-or-name> --text "..."
  reach send --draft <id> [--confirm]                  # comment/post only; DM drafts refuse with reason
  reach react --post-id <id> --type LIKE|LOVE|WOW|HAHA|SORRY|ANGER [--confirm]
  reach list-drafts
  groups list [--query ...] [--role ...]               # (delegated)
  groups show --group-id <id>                         # (delegated)
  groups posts --group-id <id> [--query ...]          # (delegated)
  groups queue --group-id <id> --kind pending-posts|membership|participation|spam
  research search --query "..." [--scope groups|events|people]
```

Global `--dry-run` prints the exact request (token redacted for native
calls; exact `facebook-cli` argv for delegated calls) and sends nothing.
`--json` prints machine-readable output for scripting/Muse use — every
read command supports it, so a cron can consume `friends updates --json`.

## 7. Friends-updates watcher + draft-then-approve flow

### 7.1 `friends updates` — the watcher (v1.1 cron job)

Modelled on the Thought Station email watcher (30-min cron, intake
only, report-only-what-is-new, never spam):

- **One run:** `fb-cli friends updates --json` fetches `feed friends`
  (paginated, up to `--limit`, default 20) and `feed newsfeed` if
  asked, extracts each story's post id + author + text excerpt +
  time + link, and diffs the ids against
  `~/.config/fb-cli/friends-seen.json` (capped at the newest 500 ids).
- **Output:** only stories whose ids are NOT in the seen file. With
  `--json`, one JSON object: `{new: [...], count}`. Human mode prints
  a short line per story (author, first 140 chars, link).
- **State:** after a successful run, the seen file is updated with
  the ids just shown (unless `--dry-run`). A run that fails (proxy
  down, auth error) updates NOTHING — the next run retries the same
  stories instead of silently dropping them.
- **Silence rule:** zero new stories → exit 0, print nothing (in
  `--json` mode: `{"new": [], "count": 0}`). The cron reports to him
  only when `count > 0` — same rule as the email watcher.
- **Limits, stated plainly:** the feed is ranked, max 10 stories per
  call, paginated — it is a sample of what Facebook shows him, not a
  complete firehose. There is no push/webhook for personal feeds. If
  a friend's post never surfaces in the ranked feed, the watcher
  cannot see it. `timeline fetch` on a specific friend's profile is
  the targeted fallback (`read timeline --profile-id <id>`).
- **Privacy:** the watcher READS ONLY. It never reacts, comments, or
  marks anything read. It stores post ids + excerpts locally, never
  uploads them anywhere.

### 7.2 `reach` — draft-then-approve (never auto-send)

- `reach draft --kind comment --target <post-id> --text "..."` →
  saves `draft-*.json`, prints the id and the exact text. Nothing is
  sent.
- `reach draft --kind dm --target <friend-name> --text "..."` →
  resolves the friend via `me friends --name` (fails clearly if no
  match or several match — then list the matches and stop). Saves the
  draft. The draft records that it has NO send path.
- `reach draft --kind post --text "..."` → personal-profile post
  draft (for `post create` later).
- `reach send --draft <id>` without `--confirm` → prints the exact
  delegated command and exits 1 ("re-run with --confirm").
  With `--confirm`: comment → `post comments add`; personal post →
  `post create`. On success the draft file is deleted and the result
  (post/comment id + link when returned) is printed. On failure the
  draft is KEPT and the error is printed — nothing is retried blindly.
- `reach send` on a DM draft → exit 1 with: "No API can send a
  personal Messenger DM. Send this text yourself from the Facebook
  app:" + the text. The draft is kept (delete it with
  `reach list-drafts` + manual file removal, or leave it).
- `reach react --post-id <id> --type LOVE --confirm` → delegated
  `post reactions add`. Same `--confirm` gate; no draft (a reaction
  has no text to review — the type + target ARE the review).
- A cron/hook must NEVER call `reach send`. Sends happen only from an
  interactive run where he (or his approval card) said yes to that
  exact item.

## 8. Testing — how to prove it without breaking anything

- **Step 4 pre-flight (curl first, Rust second) — NATIVE lane:**
  before writing the CLI, prove every endpoint with `curl` + the real
  token against the real Page (needs the token — his job, SETUP.md):
  1. Reads: `GET /{page-id}`, `GET /me/permissions`, `GET /{page-id}/picture` — must all be 200.
  2. Bio write, zero-risk: `POST /{page-id}` with the **current** `about` value (no-op write).
     A 200 proves endpoint + permission without changing anything.
  3. Draft write: `POST /{page-id}/feed` with `published=false`, no schedule — creates an
     unpublished post; verify it in `GET /{page-id}/feed`, then `DELETE` it. Proves the publish
     path with nothing ever going public.
  4. Picture write, last: `POST /{page-id}/picture` with the current mic icon. Record whether
     it creates a feed story. If it does, find the suppress flag or accept one story and note it.
  5. Schedule write: schedule a real post 30+ min out, verify in feed, then delete it before
     it publishes (or let one genuine episode announcement go out as the live test — his call).
- **Step 4 pre-flight — DELEGATED lane (no token needed):**
  run each delegated command against the REAL `facebook-cli` once and
  record the shape of what comes back (read commands only — no
  writes): `profile show`, `friends list --limit 2`, `friends updates
  --limit 5` (against a scratch seen-state), `read feed --limit 2`,
  `groups list`, `groups posts` on one group he is in, `research
  search --query` with a harmless query. Record: exact argv used,
  JSON shape, and whether the proxy's approval card appears for a
  `--dry-run` write (it must NOT — dry-run sends nothing).
  Also verify: group queue approve/decline flags (if any exist beyond
  `list`); whether `facebook-cli`'s approval surfaces when it runs as
  a child process (run one real `reach send --confirm` on a harmless
  test — e.g. react LOVE on an old post of his own Page — and watch
  what happens; record it).
- **Unit/integration tests (no real calls, ever):**
  - Mocked Graph responses for every native command (success, 190, 200, 613,
    malformed JSON); validation tests (about 101 chars rejected, schedule 5 min ahead rejected,
    image 100×100 rejected, >10 MB rejected); redaction test (no test output contains the token).
  - Stub `facebook-cli`: a test shim script (via `FB_CLI_BIN`) that echoes canned JSON and
    records its argv. Tests cover: arg mapping for every delegated command, JSON pass-through,
    `--dry-run` prints the argv and runs nothing, `--confirm` gate (write without it exits 1
    and runs nothing), DM-send refusal, friends-updates diff against a fixture seen-state
    (new-only output; failed run updates no state), draft save/load round-trip.
- **Readback rule (all native writes):** after a write, GET the object and print before → after.
  Mismatch or unreadable readback = report `unconfirmed`, exit non-zero, ask him to check the
  Page before any retry.
- **Real-life test (Step 7):** the first live use is a real job he already needs — set the Page
  bio + description (the About text the browser could not set) and publish one genuine Thought
  Station episode announcement; plus one `friends updates` run and one drafted (not sent)
  reach-out. If any step fails, the browser remains the fallback for that one job; the failure
  is recorded in PLAN.md, not hidden.

## 9. Build method — his 7 steps, mapped (v2)

1. **Planning** — this file (v2 revision). Research done first (Graph API personal limits,
   Groups API removal, Messenger Platform scope, `facebook-cli` coverage by `--help`).
2. **Review the plan** — he reviews PLAN.md + SETUP.md and approves (see §10). Nothing is built
   before his yes. (v1 scaffold already exists; v2 work starts only after this review.)
3. **Integrate a second idea** — folded in:
   - **(a) Second auth route (Route B, system-user token).** Same four scopes, token never
     expires, not tied to his password. Ships as the phase-2 token upgrade once the Business
     Portfolio question is answered; the CLI code is token-source agnostic, so switching routes
     is a re-mint, not a rebuild. Route B also covers FUTURE Pages (assign them to the same
     system user).
   - **(b) Thought Station episode auto-post (v1.1).** A `post episode` mode that reads a new
     episode's `meta.json` (title, duration, topic) and publishes the announcement with the
     episode link — the CLI earns its keep from the daily episode flow instead of being a
     generic tool. Uses the same `/feed` path as `post publish`, so it adds no new permissions.
     Template is supplied at call time (`--template`); no wording is invented.
   - **(c) Delegation instead of re-implementation.** The personal lanes do not re-implement
     what `facebook-cli` already does — they shell out to it. One binary, two engines, zero
     duplicated API surface.
4. **Test the whole thing** — §8 pre-flight (native curl suite + delegated read matrix),
   on the real Page and the real account, before new Rust code. Any endpoint/permission
   surprise found here updates this plan before scaffolding.
5. **Scaffold** — v1 scaffold exists; v2 adds `delegate.rs`, `state.rs`, `drafts.rs`,
   the six new command modules, the lazy token resolution, and the stub-`facebook-cli`
   test harness. No real calls until the skeleton passes `cargo test`.
6. **Implement the architecture** — commands in order: delegation core + `read`/`profile`
   (read-only first) → `friends updates` (watcher) → `reach` (draft/send) → `groups` →
   `research` → native `post episode`. Each command lands with its tests and its dry-run path.
7. **Real-life test** — §8 live jobs (bio + description + one episode announcement + one
   `friends updates` run + one drafted reach-out). Then declare v1 done and record the
   outcome in `~/MEMORY.md`.

## 10. Open questions — ONLY he can decide

1. **Rank the personal lanes for the v1.1 build order.** He named: profile, friends'
   updates, reach-out, commenting, reading, researching, groups. Which first? (Suggested
   order: reading + friends updates first — read-only, lowest risk; then commenting/reach-out
   drafts; then groups; research last. He can reorder.)
2. **Meta app name:** `fb-cli` (new suggestion, fits the general scope) or keep
   `Thought Station CLI` (v1 suggestion)? The app only serves Page tokens; either works.
3. **Token route for v1:** Route A (Graph API Explorer, §3.1) or Route B (system user, §3.2 —
   only if the Page is already in a Business Portfolio; he would know / can check in
   Business Settings). Recommend A for v1, B as the upgrade. (He approved "route N" on
   2026-12-21 — read as Route A, the plan's recommendation; correct this if he meant B.)
4. **Token storage:** Vault + keyring (approved 2026-12-21 — keep as decided).
5. **Episode auto-post (v1.1):** wanted? The announcement template is his wording — draft
   it with him when v1 lands; the CLI takes `--template` at call time and invents nothing.
6. **Live-test jobs:** is he happy for the first live test to be the real bio + description
   job and one real episode announcement, as §8 says?
7. **Group moderation:** when the approve/decline flags are verified, should `fb-cli`
   attempt queue approvals, or keep group queues read-only and let him approve in the app?
8. **Page Messenger in v2:** wants Page→user replies (`pages_messaging`)? Needs App Review
   (Advanced Access) — say now so it is scoped, not assumed.

## 11. Still unverified (do not treat as fact until Step 4)

- Which permission `POST /{page-id}/picture` requires (scope carries both; test records it).
- Whether setting the picture creates a feed story / notification.
- Graph API version to pin (v27.0 at research time; secondary sources cite v25.0 and v26.0
  too — confirm at developers.facebook.com at build time).
- Whether the Thought Station Page sits in a Business Portfolio (decides Route B).
- `about` limit: Meta says 100 chars (used); third-party tools say 255 (ignored).
- The exact `request_api_access` placement (`query_param:access_token`) — confirm when the
  Vault registration runs; `bearer_header` is the fallback.
- **(v2) Whether `facebook-cli`'s per-write approval card surfaces when it runs as a child
  process of `fb-cli`.** Until proven, the `--confirm` flag is the gate for delegated writes.
- **(v2) Group queue approve/decline:** `--help` shows only `list` for pending-posts /
  membership / participation / spam; the connector doc claims approve/decline exists. Verify
  the exact flags before wiring any approve path.
- **(v2) `me followers` / `story create`:** verified present via `--help` 2026-12-21
  (moved from unverified — they exist).
- **(v2) `facebook-cli post create` publishes immediately** (no schedule flag seen);
  scheduled personal posts stay draft-only until proven otherwise.

## 12. Needs user approval (v2)

- [ ] Approve this v2 plan (general scope, three lanes, architecture in §5, command tree §6).
- [ ] Answer the open questions in §10 (at least 1–3; 4 is already decided; 5–8 can wait).
- [ ] Create the Meta app himself (§3.1 step 1) when implementation starts — or say the word
  and the build proceeds up to the point that needs his token.
- [ ] Confirm the go-ahead to start Step 4 (curl pre-flight + delegated read matrix).

No v2 implementation starts before his approval. No code in this plan is a promise — every
endpoint above is cited from Meta's docs as read through secondary sources checked against
developers.facebook.com in Nov–Dec 2026 (Graph API v25.0/v26.0/v27.0); the Step 4 test is what
turns them into verified facts for this Page and this account.

## Sources

### v1 (Page lane — carried over)
- Meta Graph API Page reference (via mirrors checked Dec 2026): `about` = Description setting,
  limit 100 chars; `POST /{page-id}` updates `about`, `description`, `website`, `phone`,
  `emails`; needs `MANAGE` + `pages_manage_metadata`.
- Meta Page picture edge (via social-sdk.dev, checked against Meta docs, Graph v27.0):
  `POST /{page-id}/picture`, `picture` (hosted HTTPS image) or `photo` (existing Page photo).
- Meta Pages API posts guide (via tryadeli/postzen/taskwind, checked Dec 2026):
  `POST /{page-id}/feed` (`message`/`link`, `published=false` + `scheduled_publish_time`,
  10 min–30 days safe window); `POST /{page-id}/photos` (≤10 MB, JPEG/BMP/PNG/GIF/TIFF).
- Meta access-token guides (via social-sdk/scrapeio/tryadeli, checked Nov–Dec 2026):
  short-lived user token (~1–2 h) → `fb_exchange_token` → long-lived (~60 days) →
  `GET /me/accounts` → Page token with no expiration; data access expires 90 days after last
  app activity; token dies on password change / app removal / role loss.
- Meta Permissions Reference (via mirrors): `pages_manage_posts` (deps: `pages_read_engagement`,
  `pages_show_list`), `pages_manage_metadata` (update Page settings), `pages_read_engagement`.
- Meta rate-limiting guide (via scrapeio/tryadeli/xvsoft): Pages BUC 4,800 calls/24 h × engaged
  users; headers `X-App-Usage`, `X-Page-Usage`, `X-Business-Use-Case-Usage`; errors 4/17/32/
  613/80001.
- App Review / access levels (via postzen/taskwind/rizamo): Standard Access works for people
  with a role on the app; Advanced Access + Business Verification only for other people's Pages.
- `facebook-cli` (this VM): `facebook-cli --help`, `pages --help`, `pages posts/drafts --help`;
  binary banner "Facebook CLI via stefi proxy" v0.1.0; token server-side in proxy, no local copy.
- Rust crates (crates.io, Dec 2026): `facebook-api-rs` (Graph v23.0, reqwest), `facebook-sdk-rs`
  v0.8.0 (typed tokens, OAuth, Page/Post APIs), `facebook-pages-api` 0.2.0.
- Toolchain on this VM (verified 2026-12-21): cargo/rustc 1.99.1 at `~/.cargo/bin/`,
  stable-x86_64-unknown-linux-gnu; Python 3.12.3 also present.

### v2 (general scope — researched 2026-12-21)
- Personal-profile posting is gone: `publish_actions` deprecated in Graph API v3.0 (2018),
  removed 2018-08-01; "The Graph API publishes to Pages only."
  https://agentsapis.com/facebook-api/ ;
  https://publishbuddy.com/blog/facebook-page-profile-group-scheduling ;
  https://shager.ai/blog/post-to-facebook-personal-profile ;
  https://www.breakreach.com/developers/facebook-api
- Reading friends' posts by API is effectively unavailable: `user_posts` restricted to a
  limited set of partners (Advanced Access + App Review + Business Verification);
  `user_friends` returns only friends who also use the app; `read_stream` deprecated in
  v2.3; no personal-feed webhooks.
  https://github.com/kestrelsovereignai/kestrel-sovereign/issues/1378 ;
  https://github.com/fernandogarzaaa/shadow-ai/blob/HEAD/docs/research/connectors-landscape-2026-09.md
- Groups API deleted: deprecated in v19.0 (2024-01-23), removed from every version
  2024-04-22, with `publish_to_groups` and `groups_access_member_info`; admins can no
  longer install apps on groups; no replacement API.
  https://redreplier.com/blog/facebook-groups-api-deprecation ;
  https://postyfy.org/blog/facebook-groups-api ;
  https://publishbuddy.com/blog/facebook-page-profile-group-scheduling
- Messenger is Pages only: the Messenger Platform Send API works with Page access tokens;
  no API for personal-profile DMs; professional mode changes nothing; tools that DM as a
  person log in with the password and violate ToS §3.2.
  https://www.reachlee.co/guides/facebook-automation-rules/ ;
  https://bundle.social/facebook-messenger-api
- `facebook-cli` coverage (this VM, `--help` runs 2026-12-21): `me`, `me friends`,
  `me followers`, `profile info`, `timeline fetch`, `feed newsfeed/friends`,
  `post read/comments/reactions/create/audiences/crossposting`, `story feed/create`,
  `groups search/details/posts/pending-*/spam`, `pages ...`, `saved`, `events`,
  `link-sharing`, marketplace. No Messenger commands; no Page bio/picture edit.

## Scaffold notes (Step 5, v1, 2026-12-21)

Built and verified on the VM (cargo 1.99.1, `cargo build` + `cargo test`
+ `cargo clippy -- -D warnings` all pass; 30 tests: 15 unit, 10
mock-Graph integration, 5 public-API validation). No real Facebook
calls were made; no token exists yet.

Corrections / deviations from the plan above, with evidence:

1. **`src/lib.rs` added.** A binary crate cannot be imported by
   `tests/`; the logic lives in the library and `src/main.rs` is a
   thin wrapper that exits with the error-model code. No design
   change, only structure.
2. **`image` crate uses minimal features** (`default-features = false`,
   `png`, `jpeg`, `gif` only) to keep compile time/memory down on the
   ~2.3 GB VM. It still validates format and dimensions as specified.
3. **Keyring storage is not persistent across exec sessions on this
   VM (observed).** `auth store` in one exec reported success via
   keyring, but a later exec's `auth status` (fresh HOME, no env
   token) reported "no Page access token found" — the keyring entry
   did not resolve. Likely the Secret Service is session-scoped here.
   Consequence: on this VM the reliable local fallback is the 0600
   credentials file; the primary path remains the Secure Vault via
   `FB_PAGE_TOKEN` env. Re-check keyring persistence on the laptop
   (direct-terminal mode) before relying on it there.
4. **`GraphError` needed explicit `Display` + `std::error::Error`
   impls** for thiserror's `#[from]` conversion (compile error
   E0599 otherwise). No behaviour change.
5. **Schedule tests must format in Dhaka local time.** The parser
   reads "YYYY-MM-DD HH:MM" as Asia/Dhaka; formatting a UTC instant
   directly makes "30 min ahead" land 6 hours in the past. Tests were
   fixed to format in Dhaka time (production code was already correct).
6. **Multipart uploads do not retry.** `reqwest::Form` is consumed on
   send, so `post_multipart` reports a throttled upload immediately
   instead of retrying; `get`/`post_form` retry throttling with
   backoff (1s, 2s, 4s, max 3 attempts) as planned.

## Rename notes (v2, 2026-12-21)

- `fb-page-cli` → `fb-cli`: directory `~/workspace/projects/fb-cli/`,
  package/binary `fb-cli`, crate `fb_cli`, config dir
  `~/.config/fb-cli/`, keyring service `fb-cli`, ProjectDirs
  (`dev.polymath-void`, `polymath-void`, `fb-cli`). The v1 git repo
  moved with the directory (no commits had been made yet; the initial
  commit in this repo anchors the renamed state). No v1 file was lost;
  PLAN.md history is in this file (§0 + scaffold notes above).
- v1 config dir `~/.config/fb-page-cli/` is abandoned, not migrated
  (it may hold a credentials file; `auth status` should point at the
  new path once, never auto-copy secrets).

## v2 scaffold extension (2026-12-21, same run as the v2 revision)

New modules: `src/delegate.rs` (shells out to `facebook-cli`,
`FB_CLI_BIN` override, JSON parsing, child-error mapping),
`src/state.rs` (friends seen-state, cap 500), `src/drafts.rs`
(draft files, traversal-safe ids), `src/commands/{profile,
friends, read, reach, groups, research}.rs`. `src/lib.rs` resolves
the Page token lazily — only `auth`/`page`/`post` need it; delegated
commands run with no token at all (proven by test:
`delegated_commands_need_no_page_token`). `post episode` added
(template + `meta.json`, pure `compose_episode_message` unit-tested;
verified against the real RAG episode meta.json in `--dry-run`:
"মডেল RAG এবং ফাইন টিউনিং (6:08)", nothing sent).

Tests: 48 green — 23 unit, 10 delegate (stub `facebook-cli`
script records argv; proves `--confirm` gate, DM refusal, watcher
quiet second run, dry-run writes no state), 10 mock-Graph, 5
validation. `cargo clippy --all-targets -- -D warnings` clean.
Two fixes found by the new tests: (1) `delegate::items_of` now
wraps a bare JSON object as one item (a single `post read` used to
format as "(nothing found)"); (2) missing-token exit code is 2
(auth), not 3 (permission) — test corrected, code was already right.
A third inconsistency found while writing the watcher down: `friends
updates` JSON was a bare array when items were new but an object
when none were — now always `{"new": [...], "count": n}` (PLAN
§7.1 cron contract).

Known rough edges (Step 4 to verify, see §11): `groups queue`
passes `--group-id` only for pending-posts/spam
(membership/participation `--help` showed no such flag).
`post episode --dry-run` still needs a token present (v1 behaviour:
token is resolved before dispatch).

## 11. No-API operations — official ways (researched 2026-12-21, by the parent agent)

Rule for this section: only Meta's own tools, Meta's own documented
features, and official URL schemes. No scraping, no browser automation,
no internal/undocumented endpoints (e.g. the `fb_api_req_friendly_name=
save_core_profile_info` trick found in the wild is explicitly EXCLUDED —
it is an internal endpoint, not a public API, and using it risks the
account). No third-party browser extension that posts from his session
(also against Facebook's terms for automated posting).

| Operation (no API) | Official way, fastest path | fb-cli's part |
|---|---|---|
| Scheduled post on his PERSONAL profile | Turn on **Professional Mode** on his profile → Facebook's own scheduler (composer → Next → Schedule for later). Regular profiles cannot schedule; Pro Mode unlocks it. No outside tool can post to a personal profile, even in Pro Mode. Alt: schedule in Instagram with "Also share on" → Facebook profile. | Draft the text + a cron reminder at the scheduled time (the Buffer-style "notification publishing" pattern — the industry-standard official fallback). Needs his call: Pro Mode makes the profile followable/public-facing. |
| Posting into Groups | (a) Native scheduling inside a group he admins/moderates — the group's own composer has Schedule. (b) Post on his Page via API, then Share → Share to a group by hand (works when the group lets Pages join; the composer "Add groups" can share to a few groups at once). (c) Nothing else: Groups API was removed from ALL versions on 2024-04-22 (`publish_to_groups` gone, no replacement). | Draft + schedule the Page post, then print the share deep link right after it goes live so the group share is one tap. Never auto-post to groups. |
| Personal Messenger DM / reach-out as him | Manual from his own profile, low volume — that is the allowed route (Community Standards judge behaviour, not an API). No API exists for personal-profile messaging; the Messenger Send API is Page-scoped only (Page replies to people who messaged it first, 24 h window). | Draft the message + print the official `m.me/<username>` deep link — one tap opens the exact chat with the text ready to send. For the Page: Messenger API (`pages_messaging` + App Review) is the official route — v2 question 6. |
| Personal profile bio / picture edit | Facebook app / facebook.com profile editor only. No public API (Graph API publishes to Pages only; `publish_actions` gone since 2018, permanent). | Prepare the image/text + deep link to the edit screen; he taps once. |
| Friends' updates (tell him) | Already delegated: `facebook-cli` feed/timeline reads + the `friends updates` watcher (seen-state, new-only reports). No public API for friends' posts — the connector is the route. | `friends updates` cron (v1.1), same pattern as the Thought Station email watcher. |

Low-latency design for all manual steps: `fb-cli open <thing>` prints
(or opens) the official deep link for the exact screen — `m.me/<user>`
for a chat, the group composer, the Page About editor, the profile
editor — so the human step is one tap, not a hunt through menus.
Drafts live in `fb-cli draft`, reminders fire from cron at the scheduled
time. Nothing is ever sent by automation where Meta offers no API.

Sources (Dec 2026): Meta Graph API v19.0 changelog (Groups API removal
2024-04-22); Buffer scheduling guide (Pro Mode unlocks profile
scheduling; regular profiles cannot schedule); Meta Help via
sixtyandsocial/insighthive (Pro Mode steps, Instagram cross-post);
Messenger Platform policy via postproxy/instaoutreach (Page-only Send
API, 24 h window, no cold outreach API); Graph API guide via
agentsapis.com (Pages only, no personal posting, permanent since 2018).

## 12. Real-friends ranking (his correction 2026-12-21)

The v2 `friends updates` watcher was WRONG: it took the ranked
friends feed and mailed whoever Facebook ranked. Shuvo's correction:
who his REAL friends are must come from his interactions and
engagement with them — the feed is algorithmic noise.

Findings from the live data (2026-12-21):
- He has **4,125 friends** (208 pages via `me friends`, cursor
  exhausted 2026-12-21). CORRECTION: the first count said 1,007 —
  that was my own 50-page pagination cap cutting the run off, not the
  real total. Never present a capped count as a total again.
- The 4 authors in the first digest test: Ismail Hosain, Nor Nabi,
  Sajjad Hossain are friends; **Yogesh Gahatraj is NOT a friend** —
  the "friends feed" mixes in non-friends.
- Comments on his 8 most recent timeline posts: 49 unique commenters,
  top 5 with 4 comments each (MD Azim, Sarafat Ullah Mahim, MdRr
  Kamrul, Ji Hridoy, MD Badsha Feni). Signal is THIN — comments alone
  cannot rank his real circle.
- **Messenger is NOT connected** — the strongest signal (who he
  actually talks to, how often, how recently) is unavailable until he
  connects it.

Scoring design (replaces feed-rank in the watcher):
1. Messenger threads — message volume + recency (strongest, needs the
   Messenger connector connected).
2. Comments on HIS posts (commenter frequency, this analysis).
3. HIS comments/reactions on their posts.
4. Group co-activity (same groups, both posting).
Digest mails ONLY the ranked circle (top N by score), never the raw
ranked feed. The watcher must re-score periodically — a real friend
can go quiet, a new one can appear.

## 13. Ad-hoc discovery architecture (his request 2026-12-21)

Use case: he asks at random — "omuk area theke ajke funny post
koyekta dao", "beshi reactions owala post/comments er update dao" —
and the CLI must answer accurately, fast, from real data. No
guessing, no scraping, no global-post search that does not exist.

Verified building blocks (probed live 2026-12-21):
- `groups search --keywords <area>` finds the area's groups
  (sort RECENT_ACTIVITY, limit 25). No location/geo filter — area is a
  keyword match on group names.
- `groups posts --group-id <id> --query <kw> --sort-by
  MOST_REACTS|MOST_RECENT_ACTIVITY|NEW_POSTS --min-timestamp <24h ago>
  --limit 20` — this IS the query engine: most-reacted sort and a
  time window are native. MOST_REACTS cannot paginate.
- `post reactions read` returns per-type counts
  (`reaction_counts`: Like/Love/Haha/...) + `total_count` — Haha is
  the measurable "funny" signal.
- `post comments read` returns comments per post (paginated, 20/page).
- NOT available: direct public-post search — the proxy's
  `--json-query` only accepts `intent: "FindPeople"` (verified: any
  other intent is rejected). No geo-radius. No true humor classifier.
- Unverified: whether individual comments carry reaction counts
  (needed for "most-reacted comment" ranking) — Step 4 probe.

New command: `fb-cli discover`
- `discover posts --area <place> --query <keywords> --since
  today|24h|7d --sort reacts|recent|funny --limit N`
- `discover comments --post <id|url> --sort reacts|recent --limit N`
- `discover watch --save <name> ...` / `discover watch --run <name>` —
  a saved query re-run by cron, reporting only new items above the
  score threshold (same new-only pattern as the friends watcher and
  the email watcher).

Pipeline (five stages, each testable alone):
1. SOURCES — resolve the area to groups (`groups search`), plus the
   newsfeed as a secondary source. One trait/interface per source, so
   a future direct post-search plugs in without redesign.
2. FETCH — `groups posts` per group (time-windowed), then `reactions
   read` + `comments read` per candidate. Bounded: max groups and
   max candidates per query, else the run is slow and token-heavy.
3. SCORE — reacts: total reactions, comments as tiebreak. funny:
   Haha count + Haha ratio (Haha/total) + comment volume, with
   recency decay. "Funny" is a proxy score, and the output must say
   so — never claim a post IS funny, only that it scored highest on
   Haha + engagement.
4. RANK — sort by the chosen score, dedupe by post id, cut to --limit.
5. PRESENT — one line per item: author + short summary + score +
   link. Never verbatim full captions. `watch` diffs against the
   local index and reports only new items.

Local index (low latency): SQLite cache `discover.db` — posts(id,
group_id, area, author, created_at, reactions JSON, comments_count,
score, fetched_at). Cache-first for repeat queries (TTL 1 h); the
watch diffs on it. Same seen-state discipline as the friends watcher.

Example mappings (his words → command):
- "Feni theke ajke funny post" →
  `discover posts --area Feni --since today --sort funny --limit 5`
- "beshi reactions owala post" →
  `discover posts --area <place> --since 24h --sort reacts --limit 5`
- "oi post er top comments er update" →
  `discover comments --post <url> --sort reacts` + `watch` on it.

## 14. Engagement pipeline + feed analysis → content suggestions (his request 2026-12-21)

Goal: analyse how engagement actually flows for him, analyse what
his feed contains, and suggest content that earns recommended
engagement from the right audience — grounded in HIS data, never
generic "post more video" advice.

Verified building blocks (probed live 2026-12-21):
- `pages posts` reads Page posts AND insights; `pages
  account-insights` reads Page account insights — the Thought Station
  Page analytics source.
- `post read` returns a post with its comment COUNT inline
  (`comments: 27` on his Eid post); `post reactions read` returns
  per-type counts + total; `post comments read` returns the
  commenters. Per-post engagement is fully measurable.
- Newsfeed items carry ONLY author, created_at, caption, url, rank —
  no media type, no engagement counts inline, no shares. Feed
  analysis must classify by caption text + author, and fetch
  engagement per post separately (bounded, else slow). The ranked
  feed is not friends-only (non-friends appear).
- Unverified: share counts (not seen in `post read` — Step 4 probe);
  Page reach fields inside `pages posts` insights (Step 4 probe).

New command: `fb-cli analyze`
- `analyze engagement --source profile|page|group --since 30d`
  Collect posts + per-post reactions (by type) + comment counts +
  commenters. Measure: reactions/post, comments/post, Haha/Love
  ratios, top and bottom performers, content breakdown (caption
  length, Bangla vs English, question vs statement — from text only),
  best time-of-day and day-of-week (created_at vs engagement).
  Pipeline view: post → reactions → comments → commenters, i.e. who
  converts a view into a conversation.
- `analyze feed [--since 24h|7d]`
  Sample the newsfeed (bounded pagination) → classify by topic
  keywords, caption length, author type (friend / Page / other) →
  what dominates his feed and what his circle engages with.
- `analyze audience`
  Who engages: top commenters/reactors (builds on §12), segments
  (close circle vs broad), who among the 4,125 friends never engages.

New command: `fb-cli suggest`
- `suggest content --for profile|page`
  Concrete suggestions, each citing its evidence: topics and formats
  that performed best FOR HIM, best time to post, and WHO the post is
  for (his ranked real circle from §12). What flopped is listed too,
  so he stops repeating it.
- `suggest track --post <id|url>`
  After he posts a suggested item, compare its real performance with
  the prediction and close the loop — the next suggestion learns from
  the last one.

Honest limits (say them in the output, never hide them):
- Personal profiles have NO reach/impressions data — engagement is
  measured as reactions + comments per post, not rate-vs-reach.
  Page insights may carry reach (verify in Step 4).
- No ad-style audience targeting exists for personal posts — the
  "audience" in a suggestion is WHO it is written for and WHEN they
  are active, not a targeting setting.
- Suggestions are evidence-grounded proposals, not guarantees. A
  suggestion with weak evidence is labelled weak.
- Everything reuses the same local index as §13 (SQLite) so
  `analyze` and `discover` share one cache, not two.

## v2 implementation (2026-12-21, both tracks — Shuvo: "2 tai, shuru kor")

Built and verified on the VM (cargo 1.99.1, `--jobs 1`):
`cargo build` ✓, `cargo test` **82 green** (38 unit + 44
integration: 9 analyze, 10 delegate, 5 discover, 10 mock-Graph,
5 lanes, 5 validation — was 48 at scaffold), `cargo clippy
--all-targets -- -D warnings` clean. No cron started, no mail
sent, nothing posted to Facebook. Live smoke test (read-only):
`read reactions` on a real post returned "44 total (29 Like,
15 Love)"; `discover posts --area Feni --since 24h` ranked 3 live
group posts and the second run served from cache; `analyze feed`
classified 3 live stories; `discover comments` ranked by reply
count. No token exists yet — nothing token-dependent was built.

### Track 1 — delegated lanes completed
- `open dm|group-post|profile-edit|page-about` (new): print-only
  official deep links — `m.me/<id>`, group page, profile, Page
  About tab. No browser automation, nothing sent.
- DM drafts now print the `m.me/<id>` link both when saved and
  when `reach send` refuses (was: text only).
- Live-shape fixes found by probing the real `facebook-cli`
  2026-12-21 (read-only): `items_of` now also handles the
  `{"groups": [...]}` / `{"events": [...]}` search shapes;
  `read reactions` now parses the live
  `summary.reaction_counts` + `summary.total_count` shape (the old
  code looked for top-level `total_count`/`by_type` and printed
  "? total"); text/time formatting now handles `post_caption`,
  `content`, and Unix `creation_time`/`created_time` (Dhaka local).
- `groups posts` window note (proxy-documented): for MOST_REACTS
  the `--min-timestamp` window is on ACTIVITY time, not creation
  time — an old post with fresh engagement can appear in a 24h
  query. That is the proxy's semantics, not a CLI bug.
- Friends-updates watcher: the feed-`posts` shape fix from
  `f0f7369` is untouched and covered by the existing tests.

### Track 2 — discover / analyze / suggest (§13/§14)
- New modules: `src/score.rs` (pure scoring/classification:
  reactions parsing for all live shapes, funny proxy score,
  reacts score, Bangla/English/question/length classification,
  whole-word topic heuristic, engagement stats, best hour/day,
  evidence strength), `src/index.rs` (SQLite
  `~/.config/fb-cli/discover.db`: `posts` + `watches` +
  `watch_seen` + `predictions`; cache TTL 1 h; the `posts` table
  carries one extra `query` column beyond the §13 schema — the
  cache key is (area, query), otherwise two queries over one area
  poison each other).
- `discover posts|comments|watch`: area → groups (keyword match,
  RECENT_ACTIVITY) → time-windowed `groups posts` (MOST_REACTS /
  MOST_RECENT_ACTIVITY) → per-post Haha fetch for funny sort only
  (bounded 20) → score → rank → present. Cache-first; watch
  diffs on the index, new-only above `--min-score`. Comments sort
  "reacts" ranks by reply count (comments carry no reaction counts
  — verified live 2026-12-21) and says so.
- `analyze engagement|feed|audience`: profile via timeline +
  per-post `post read` (inline comment count) + `post reactions
  read`; group via `groups posts` + reactions read; feed
  classification by keyword heuristic + author-type check via
  `me friends --name` (bounded 10); audience from commenters on
  his own posts (author_name IS present there — verified live).
  `--source page` refuses plainly (needs the unminted Page token).
- `suggest content|track`: suggestions each cite evidence +
  strength; flops listed; predictions saved and compared against
  live numbers (beat/met/missed per metric).
- Two real bugs caught by the new tests and fixed in the code:
  (1) `topic_of` matched substrings — "Happy birthday" scored as
  tech because "happy" contains "app" — now whole-word matching;
  (2) `engagement_stats` bottom-3 came back in descending order
  (a stray `.reverse()`), now worst-first.

### Still needs Shuvo (not built, not blocked on)
- ~~Page token (SETUP.md steps 1–5) for the native lanes~~ — DONE
  2026-12-22: Thought Station Page token is in the Secure Vault
  (provider `custom.facebook-pages`) and live — `auth status` passes,
  `page show` reads, `page set-bio` writes with readback (About
  description set 2026-12-22, see "Live verification 2026-12-22"
  below). Muse Rahman Page token is NOT stored — the CLI holds one
  Page token; Muse Rahman's bio + picture still need its token or
  the browser.
- §10 open questions still unanswered: lane ranking for v1.1
  (moot for this build — both tracks were approved), Meta app
  name (`fb-cli` vs `Thought Station CLI`), Route A vs B ("route
  N" read as A), episode auto-post template wording, group
  moderation read-only vs approve/decline, Page Messenger in v2,
  live-test go-ahead.
- Friends-updates mail digest: designed (§12), not wired — no
  cron, no mail. Frequency unanswered; reset
  `~/.config/fb-cli/friends-seen.json` before the first digest
  run (the 2026-12-21 verification run marked 20 posts seen).
- `analyze audience` gaps (stated in its output): Messenger
  threads are the strongest signal (§12) but live outside this
  CLI; who among the 4,125 friends never engages needs the full
  friends list, not just commenters.
- Unverified from §11/§13/§14, unchanged: Graph version pin
  (scaffold uses v27.0), Page picture permission, queue
  approve/decline flags, share counts, Page reach fields.

### Live verification 2026-12-22 — Vault token + first real write

- **Token:** Thought Station Page token minted via the new Meta app
  "Thought Station Pages" (1174208395534500, PAGES_API use case) and
  stored in the Secure Vault (`custom.facebook-pages`,
  `graph.facebook.com`, `query_param:access_token`). First store was
  the *user* token by mistake — a write failed with Graph error 210
  (Page token required) and `GET /me` returned the user, proving it;
  re-stored with the Page token from `me/accounts` (via the
  Explorer's "User or Page" dropdown), after which `GET /me`
  returned Thought Station (1514440985090191).
- **Connector doc:** `~/workspace/custom-connectors/custom.facebook-pages/`
  — scaffolded from `custom-connector-setup`; helper
  `bin/run_fb_cli.py` resolves the Vault credential to a surrogate
  (`hsurr:*`) and passes it to fb-cli as `FB_PAGE_TOKEN`; Sentinel
  swaps in the real Page token on egress to graph.facebook.com.
  The real token is never read, printed, or written anywhere.
- **First real write (2026-12-22 ~05:40):** `page set-bio` set the
  Thought Station About **description** (text Shuvo gave 2026-12-21),
  bio (`about`) unchanged, confirmed by readback + `page show`.
- **Three bugs found only by live testing (all fixed, each with a
  regression test):**
  1. `graph.rs` stripped the `v` from the version — every call went
     to `/27.0/...`, which Meta rejects ("Unknown path components").
     Now normalises to exactly one leading `v` (`/v27.0/`).
  2. `reqwest` was built with `default-features = false` without
     `system-proxy` — it ignored `HTTPS_PROXY` and tried a direct
     connection, hanging 30 s (client timeout) on every call. Added
     the `system-proxy` feature.
  3. Same build used `rustls-tls` (Mozilla webpki roots) — the VM
     egress proxy MITMs TLS with the Hatch Sandbox Egress CA, which
     webpki roots do not trust, so calls failed fast at the TLS
     handshake. Switched to `rustls-tls-native-roots` (system CA
     store, which holds the Hatch CA).
  4. `auth status` called `GET me/permissions` first — that edge
     does not exist for a Page token (`/me` is the Page; Graph error
     100). Now treats error 100 as "Page token" mode: the Page read
     is the proof, scopes reported as not listable here. A 190
     still fails fast with the re-mint message.
- **Verification:** `cargo test` **84 green** (39 unit + 45
  integration: 9 analyze, 10 delegate, 5 discover, 11 mock-Graph,
  5 lanes, 5 validation), `cargo clippy --all-targets -- -D warnings`
  clean. Live:
  `auth status` → token alive, Thought Station; `page show` reads;
  `page set-bio` writes with readback; `GET /me` via the surrogate
  helper returns the Page. Mock tests use `FB_GRAPH_BASE_URL` at
  127.0.0.1, which is in `NO_PROXY`, so the proxy feature does not
  affect them.
