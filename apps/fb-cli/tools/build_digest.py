#!/usr/bin/env python3
"""Build the friends-updates digest and (unless --dry-run) email it.

Read-only against Facebook except for the final Gmail send and the
seen-state / watermark bookkeeping. Ranking rule (Shuvo's correction):
rank the real circle by interaction (Messenger 1:1 volume + comments),
never by the ranked feed. The feed is fetched only as a sample and
circle posts found there are merged with the per-friend timeline fetch.

Usage:
  build_digest.py [--dry-run] [--send] [--window-hours N]
  --dry-run : build and print the digest; send nothing, do not move
              the watermark (seen-state still advances via fb-cli).
  --send    : build, save, move the watermark, email the digest to
              shuvops@gmail.com (default when neither flag is given
              is --dry-run, so a cron must pass --send explicitly).
  --window-hours N : override the window when no watermark exists
              (default 12).
"""
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

DHK = ZoneInfo("Asia/Dhaka")
HOME = Path.home()
FB_CLI = HOME / "workspace/projects/fb-cli/target/debug/fb-cli"
MSG_CLI = "/opt/hatch/bin/hatch_messenger_cli"
GMAIL_CLI = "/opt/hatch/bin/hatch_gws_cli"
STATE_DIR = HOME / ".config/fb-cli"
WATERMARK = STATE_DIR / "digest-last-run.json"
DIGEST_DIR = HOME / "workspace/projects/fb-cli/digests"
RECIPIENT = "shuvops@gmail.com"

# Ranked circle: name, Messenger 1:1 thread id, Facebook profile id.
# Order here is the 2026-12-21 baseline; the live re-count re-sorts.
CIRCLE = [
    {"name": "Prama Tajbeed", "cid": "cid.g.2316667472507570", "profile_id": "100063125883885"},
    {"name": "ডিজিটাল সেন্টার অনলাইন উদ্যোক্তা", "cid": "cid.g.7932258533493176", "profile_id": "100077635458460"},
    {"name": "Malaisee Islam", "cid": "cid.g.27525387190378853", "profile_id": "100068690510690"},
    {"name": "Md Rony", "cid": "cid.g.1678929630324249", "profile_id": "100007986581700"},
    {"name": "Jahid Khan", "cid": "cid.g.1098435199236214", "profile_id": "100010116696378"},
    {"name": "MD Riaz", "cid": "cid.g.7920406837997609", "profile_id": "100007066238375"},
    {"name": "Shopner Balok", "cid": "cid.g.7827511373998005", "profile_id": "100026549690131"},
    {"name": "Rashed Emam", "cid": "cid.g.1839224023704637", "profile_id": "100052495998868"},
]
PROFILE_IDS = {m["profile_id"] for m in CIRCLE}
NAMES = {m["profile_id"]: m["name"] for m in CIRCLE}


def run(cmd, timeout=120):
    """Run a command, return (rc, stdout, stderr). Never raises."""
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:  # timeout, missing binary, ...
        return -1, "", str(e)


def run_json(cmd, timeout=120):
    """Run a command and parse stdout as JSON. Returns dict or None."""
    rc, out, _ = run(cmd, timeout)
    if rc != 0 or not out.strip():
        return None
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return None


def parse_time(value):
    """Parse an ISO timestamp or unix seconds into an aware datetime."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if isinstance(value, dict):
        for key in ("utc", "user_local"):
            if value.get(key):
                return parse_time(value[key])
    return None


def post_time(post):
    """Best timestamp for a timeline/feed post."""
    for key in ("post_created_at", "created_at", "created_time"):
        t = parse_time(post.get(key))
        if t:
            return t
    return None


def post_desc(post):
    """Short human description of a post, from caption/transcript."""
    for key in ("post_caption", "video_transcript", "text"):
        v = post.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()[:140]
    mt = post.get("media_type", "")
    if mt == "entshare":
        return "shared a post"
    if mt:
        return f"shared ({mt})"
    return "posted"


def fmt_time(dt):
    return dt.astimezone(DHK).strftime("%d %b, %-I:%M %p")


def main():
    dry_run = "--dry-run" in sys.argv
    send = "--send" in sys.argv
    if not dry_run and not send:
        dry_run = True  # safe default: never send unless asked
    window_hours = 12
    for i, a in enumerate(sys.argv):
        if a == "--window-hours" and i + 1 < len(sys.argv):
            window_hours = int(sys.argv[i + 1])

    now = datetime.now(DHK)
    label = "morning" if now.hour < 12 else "evening"

    # --- window from the watermark (default: last N hours) ---
    window_start = now - timedelta(hours=window_hours)
    if WATERMARK.exists():
        try:
            wm = json.loads(WATERMARK.read_text())
            t = parse_time(wm.get("last_run"))
            if t:
                window_start = t.astimezone(DHK)
        except (json.JSONDecodeError, OSError):
            pass

    gaps = []

    # --- Messenger ranking (30-day 1:1 volume, re-counted live) ---
    rc, _, err = run([MSG_CLI, "sync", "both", "--since-days", "30"], timeout=300)
    if rc != 0:
        print(f"FATAL: Messenger sync failed (rc={rc}): {err[:300]}", file=sys.stderr)
        return 1
    ranking = []
    for m in CIRCLE:
        data = run_json([MSG_CLI, "messages", "--cid", m["cid"], "--limit", "1"])
        count = None
        if data:
            count = data.get("data", {}).get("_cache", {}).get("cached_message_count")
        ranking.append({**m, "msg_count": count if isinstance(count, int) else 0})
    ranking.sort(key=lambda r: -r["msg_count"])

    # --- comments half: Shuvo's recent posts, top commenters ---
    commenters = {}
    comments_capped = False
    own = run_json([str(FB_CLI), "read", "timeline", "--limit", "8", "--json"])
    own_posts = (own or {}).get("posts", []) if own else []
    for post in own_posts:
        pid = post.get("post_id")
        if not pid:
            continue
        data = run_json([str(FB_CLI), "read", "comments", "--post-id", pid, "--limit", "20", "--json"])
        comments = (data or {}).get("data", []) if data else []
        if len(comments) >= 20:
            comments_capped = True
        for c in comments:
            name = c.get("author_name") or "unknown"
            commenters[name] = commenters.get(name, 0) + 1
    top_commenters = sorted(commenters.items(), key=lambda kv: -kv[1])[:6]
    circle_ids = {m["profile_id"] for m in ranking}
    comment_overlap = [n for n, _ in top_commenters if n in NAMES.values()]

    # --- feed sample (seen-state diffed by fb-cli) ---
    feed = run_json([str(FB_CLI), "friends", "updates", "--json", "--limit", "20"])
    feed_stories = (feed or {}).get("new", []) if feed else []
    feed_total = (feed or {}).get("count", len(feed_stories)) if feed else 0

    # --- per-friend timelines (the main source) ---
    new_posts = {}  # post_id/url -> post dict
    quiet = []      # (name, last post time or None, note)
    for m in ranking:
        data = run_json([str(FB_CLI), "read", "timeline", "--profile-id", m["profile_id"], "--limit", "5", "--json"])
        if data is None:
            gaps.append(f"{m['name']}'s timeline could not be read (command failed) — posts unproven this run.")
            quiet.append((m["name"], None, "timeline unreadable"))
            continue
        posts = data.get("posts", [])
        if not posts:
            quiet.append((m["name"], None, "no posts returned"))
            continue
        last = None
        for p in posts:
            t = post_time(p)
            if t and (last is None or t > last):
                last = t
            if t and t >= window_start:
                key = p.get("post_id") or p.get("url")
                new_posts[key] = p
        if not any(post_time(p) and post_time(p) >= window_start for p in posts):
            quiet.append((m["name"], last, None))

    # --- merge feed circle stories, dedupe, filter to window ---
    for s in feed_stories:
        aid = str(s.get("author_id", ""))
        if aid not in PROFILE_IDS:
            continue
        t = post_time(s)
        if t and t >= window_start:
            key = s.get("post_id") or s.get("url") or s.get("id")
            if key not in new_posts:
                new_posts[key] = {**s, "author_name": NAMES.get(aid, s.get("author_name", aid))}
    new_list = sorted(new_posts.values(), key=lambda p: post_time(p) or datetime.min.replace(tzinfo=timezone.utc))

    # --- compose ---
    date_str = now.strftime("%d %b")
    lines = []
    lines.append(f"# Friends' updates — {date_str}, {label}")
    lines.append("")
    lines.append(f"Window: {fmt_time(window_start)} → {fmt_time(now)} Asia/Dhaka.")
    lines.append("Circle ranked by real interaction (Messenger 1:1 volume, "
                 "last 30 days) — never the ranked feed.")
    lines.append("")
    lines.append("## Updates from your circle")
    lines.append("")
    if new_list:
        for p in new_list:
            name = p.get("author_name") or NAMES.get(str(p.get("author_id", "")), "unknown")
            t = post_time(p)
            lines.append(f"- **{name}** — {post_desc(p)}"
                         + (f" — {fmt_time(t)}" if t else "")
                         + (f" — {p['url']}" if p.get("url") else ""))
    else:
        lines.append("No new post from the circle in this window.")
    lines.append("")
    lines.append("## Quiet in this window")
    lines.append("")
    if quiet:
        for name, last, note in quiet:
            if note:
                lines.append(f"- {name} ({note})")
            elif last:
                lines.append(f"- {name} (last post {fmt_time(last)})")
            else:
                lines.append(f"- {name}")
    else:
        lines.append("Everyone in the circle posted.")
    lines.append("")
    lines.append("## Ranking this run (Messenger 1:1, last 30 days)")
    lines.append("")
    for r in ranking:
        lines.append(f"- {r['name']}: {r['msg_count']}")
    lines.append("")
    if top_commenters:
        lines.append("Top commenters on your recent posts: " +
                     ", ".join(f"{n} ({c})" for n, c in top_commenters) + ".")
        if not comment_overlap:
            lines.append("No commenter overlaps the Messenger top 8 — Messenger order leads.")
        lines.append("")
    lines.append(f"Feed stories fetched: {feed_total} — "
                 f"{sum(1 for s in feed_stories if str(s.get('author_id', '')) in PROFILE_IDS)} from circle authors.")
    if gaps:
        lines.append("")
        lines.append("## Gaps (honest)")
        lines.append("")
        for g in gaps:
            lines.append(f"- {g}")
    if comments_capped:
        lines.append("- Comments are a first-page sample (20-comment cap hit on one post), not a full count.")
    digest = "\n".join(lines) + "\n"

    # --- save + watermark + send ---
    DIGEST_DIR.mkdir(parents=True, exist_ok=True)
    fname = DIGEST_DIR / f"digest-{now.strftime('%Y-%m-%d')}-{label}.md"
    fname.write_text(digest)
    if dry_run:
        print(digest)
        print(f"[dry-run] saved to {fname}; nothing sent, watermark untouched.")
        return 0

    STATE_DIR.mkdir(parents=True, exist_ok=True)
    WATERMARK.write_text(json.dumps({"last_run": now.isoformat()}, indent=2))
    subject = f"Friends digest — {date_str}, {label}"
    rc, out, err = run([GMAIL_CLI, "gmail", "+send", "--to", RECIPIENT,
                        "--subject", subject, "--body", digest], timeout=300)
    if rc != 0:
        print(f"FATAL: Gmail send failed (rc={rc}): {err[:500]}\n{out[:500]}", file=sys.stderr)
        return 1
    print(f"Sent to {RECIPIENT}: {subject} (saved to {fname})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
