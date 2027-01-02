# fb-cli — Setup (token minting guide)

**Read this before the first run.** This CLI authenticates the **Page
lane** with **one credential only: a Page access token you mint
yourself** in Facebook's own UI. It never asks for, sees, or stores
your Facebook password. There is no login path in this CLI at all.

If any operation cannot be done with the token, the CLI says so and
stops — it never falls back to a login.

## Two auth models in one CLI — read this first

- **Page lane** (`auth`, `page`, `post`): needs the Page token below.
- **Personal lanes** (`profile`, `friends`, `read`, `reach`,
  `groups`, `research`): need **no new credential**. They shell out
  to the already-connected `facebook-cli` session, which you
  connected earlier from your real account. The CLI never sees that
  tool's credential.
- If you only use the personal lanes, skip Steps 1–5 entirely and
  run `fb-cli profile show` to prove it works.

---

## What you need (Page lane)

- Your Facebook account (Rahman Shuvo, `@Rahmanshuvo0`), admin of the
  **Thought Station** Page (`1514440985090191`).
- A desktop browser.
- About 10 minutes.

---

## Step 1 — Create a Meta app (do this once)

1. Open <https://developers.facebook.com> and log in as yourself.
2. **My Apps → Create App → type: Business** → name it
   `fb-cli` → Create. (Alternative name if you prefer it tied to the
   Page: `Thought Station CLI` — the name is cosmetic; the app only
   holds the token.)
3. Add the **Facebook Login** product to the app (left menu → Add
   Product → Facebook Login → Set Up).
4. You are the app's admin automatically (you created it).

No App Review is needed: in development mode an app's permissions
work for people with a role on the app, and you are the admin. App
Review / Business Verification are only needed if the CLI ever serves
someone else's Page — it will not.

## Step 2 — Mint a short-lived user token

1. Open the **Graph API Explorer**:
   <https://developers.facebook.com/tools/explorer/>
2. Top-right: select your app **`fb-cli`**.
3. Click **Generate Access Token → User Token** and tick exactly
   these four permissions:
   - `pages_show_list` — list the Pages you manage.
   - `pages_read_engagement` — read Page content/metadata.
   - `pages_manage_posts` — create/edit/delete Page posts.
   - `pages_manage_metadata` — update Page settings (bio, picture).
4. Log in as yourself and grant. You now have a **short-lived user
   token (about 1–2 hours)**. Do not paste it anywhere yet.

## Step 3 — Extend it to a long-lived user token

1. Open the **Access Token Debugger**:
   <https://developers.facebook.com/tools/debug/accesstoken/>
2. Paste the short-lived token → **Extend Access Token**.
   You now have a **long-lived user token (about 60 days)**.
   The Debugger does the exchange itself, so the app secret is never
   typed anywhere and never touches the CLI.

## Step 4 — Get the Thought Station Page token

1. Back in the **Graph API Explorer**, with the long-lived token
   selected, run this query:
   ```
   GET me/accounts
   ```
   (or with curl:
   `curl "https://graph.facebook.com/v27.0/me/accounts?access_token=<LONG_LIVED_USER_TOKEN>"`)
2. In the result, find **Thought Station** (`1514440985090191`) and
   copy its `access_token`.
3. A Page token minted from a long-lived user token has **no
   expiration date**. It still dies if you change your Facebook
   password, remove the app, or lose your Page role.

## Step 5 — Hand the token to the Secure Vault (never in chat)

Do **not** paste the token into any chat message, file, or terminal
history. Instead:

1. Ask Muse for the API-credential card for `custom.facebook-pages`
   (provider `custom.facebook-pages`, API host `graph.facebook.com`).
2. Paste the Page token on that secure page only. The token then
   lives in the registered connection and is passed to the CLI as the
   `FB_PAGE_TOKEN` environment variable at run time. The CLI never
   prints it, never writes it to disk, and never logs it.

Direct-terminal use (your own laptop): you can also store the token
once in the OS keyring:

```sh
cat token.txt | fb-cli auth store   # reads stdin, never echoes
rm token.txt                             # delete the file afterwards
```

If no keyring is available the CLI falls back to
`~/.config/fb-cli/credentials.toml` (mode `0600`).

## Verify it works

```sh
fb-cli auth status
```

Expected: `token alive: yes`, the Page name `Thought Station`, and
the four scopes listed as granted. If it says the token is
invalid/expired, re-mint it (Steps 2–5) and store it again.

---

## Route B — system-user token (phase 2 upgrade, not v1)

If the Thought Station Page is owned by a Business Portfolio, a
system-user token is sturdier: it does not expire and is not tied to
your password. In Meta Business Suite → Business Settings → Users →
System Users → Add a system user → assign the Thought Station Page
(tasks MANAGE + CREATE_CONTENT + MODERATE) → Generate New Token with
the same four scopes. The CLI code is token-source agnostic, so
switching to Route B later is a re-mint, not a rebuild. Whether the
Page is already in a Business Portfolio is still unverified — check in
Business Settings before choosing this route.

---

## What stays manual (no token or app can do these)

These are limits of Facebook's public API, not of this CLI — no
token, app, or setting changes them:

- **Personal Messenger DMs.** There is no API for sending a message
  as a personal profile. `fb-cli reach draft --kind dm` writes the
  text to a local draft file; you send it yourself from the Facebook
  app. `reach send` on a DM draft refuses on purpose.
- **Posting into Groups.** The Groups API was removed on 2024-04-22.
  Group posts are read-only in the CLI; posting into a group is a
  manual step in the Facebook app.
- **Scheduled personal-profile posts.** `facebook-cli post create`
  publishes now; there is no schedule flag. A personal post you want
  later is a draft until you send it.
- **Profile bio / profile picture edits.** Read-only through the
  CLI; edit them in the Facebook app.

## Kill-switch (revocation — no password change needed)

You can kill the token any time, from Facebook, without changing
your password:

- Facebook Settings → Apps and Websites → remove the
  `fb-cli` app (kills the user token and the derived
  Page token), or
- Business Settings → System Users → delete/regenerate the
  system-user token (Route B), or
- Page Settings → Page access → remove the app.

Revoking the Page token does not touch the personal lanes: those run
through the connected `facebook-cli` session, which has its own
revocation in the same Apps and Websites screen.

## If the token stops working

- Error `Token invalid/expired` (Graph error 190): re-mint it
  (Steps 2–5) and store it again.
- Even a valid token stops working 90 days after you were last
  active in the app. If `auth status` fails after ~90 days of no
  use, re-mint.
- Changing your Facebook password kills the Page token: re-mint.
