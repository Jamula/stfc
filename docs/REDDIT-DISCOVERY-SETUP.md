# Reddit & Discord Announcement Follow Promo Discovery (operator runbook)

Read-only setup and verification guide for compliant STFC promo-code discovery
via Reddit RSS/Atom feeds, Reddit's official OAuth Data API, and Discord
Announcement Channel Follow.

**Audience**: repository operator with access to GitHub Actions secrets, a
Reddit account eligible for the Reddit Developer Platform, and a private
Discord server for Announcement Follow syndication.

All placeholder values use angle-bracket form (for example `<REDDIT_CLIENT_ID>`).
Never commit or paste real credentials, client secrets, tokens, cookies, or raw
user sessions into repository files, chat, issue comments, fixtures, or logs.

---

## 1. Compliance boundaries and operational status

This discovery pipeline is strictly **read-only and fail-closed**:

- **No anti-bot bypass:** never solve JavaScript challenges, spoof browser
  fingerprints, or route around HTTP 403/429 blocks.
- **No user-session scraping:** never supply Reddit session cookies or personal
  browser tokens.
- **No automatic redemption:** `npm run skill:reddit-discover` only reports
  reviewable candidates (`SafePromoCodeRecord`) with `redemptionStatus: "reported"`.
  It never calls STFC redemption endpoints and never modifies `promo-codes.txt`
  or `data/promo-code-dead.json`.
- **Never conflate blocked reads with a clean scan:** HTTP 401/403/429, HTML/JS
  challenges, network errors, malformed payloads, incomplete OAuth config, and
  unreadable dead-code caches return non-zero exit codes and explicitly report
  that source coverage failed.
- **Operational prerequisite owner:** if your target environment receives HTTP
  403 or a JavaScript challenge on public RSS, **Reddit discovery is not
  operational** until the **repository operator** obtains an approved Reddit
  Developer Application and configures the OAuth secrets below.

---

## 2. Supported Reddit access methods

| Mode | Flag | Endpoint | Credentials required | Best for |
|---|---|---|---|---|
| Public Atom/RSS | `--mode rss` | `https://www.reddit.com/r/<subreddit>/new/.rss` (and `/comments/.rss` with `--include-comments`) | None (optional custom `REDDIT_USER_AGENT`) | Local operator checks where RSS is permitted; fails closed if cloud egress receives HTTP 403 / JS challenge |
| Official OAuth Data API (recommended for CI) | `--mode oauth` | `https://oauth.reddit.com/r/<subreddit>/new.json` (and `/comments.json`) via `client_credentials` grant | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USER_AGENT` | Reliable, approved, rate-limited automation |
| Automatic selection | `--mode auto` (default) | Uses OAuth when all three env vars are set; uses RSS when no OAuth env vars are set; **fails closed** (`missing_config`) on partial OAuth env vars | Optional | Safe default |

---

## 3. Prerequisites and Reddit OAuth setup

1. Review Reddit's official data access requirements:
   [Developer Platform — Accessing Reddit Data](https://support.reddithelp.com/hc/en-us/articles/14945211791892-Developer-Platform-Accessing-Reddit-Data).
2. Request/register an approved read-only Reddit Developer Application (non-commercial
   script/app accessing public subreddit listings such as `r/startrekfleetcommand`).
   If approval is pending or unavailable, stop here and leave Reddit OAuth
   unconfigured rather than declaring discovery operational.
3. Choose a descriptive User-Agent following Reddit's documented convention:

   ```text
   script:stfc-gift-redeemer:0.1.0 (by /u/<YOUR_REDDIT_USERNAME>)
   ```

4. Store credentials using GitHub Actions encrypted secrets (never in files or
   shell history):

   ```bash
   gh secret set REDDIT_CLIENT_ID
   gh secret set REDDIT_CLIENT_SECRET
   gh secret set REDDIT_USER_AGENT
   ```

   For local operator verification only, export them in your shell session or
   place them in the gitignored `.env` file without printing their values.

---

## 4. Verification steps (Reddit discovery)

Because live operational state (`data/promo-code-dead.json` and `promo-codes.txt`)
lives on the `automation-state` branch rather than `main`, `reddit-discover`
**requires** both an available promo-codes list (`--promo-codes`) and an
available dead-code cache (`--dead-codes`) before scanning (a missing file
fails closed with exit code `1` so already-known or expired codes are never
reported as fresh).

First export or restore the current `automation-state` files locally:

```bash
git fetch origin automation-state
git show origin/automation-state:data/promo-code-dead.json > /tmp/promo-code-dead.json
git show origin/automation-state:promo-codes.txt > /tmp/promo-codes.txt
```

(On a brand-new repository where `automation-state` does not yet exist, create
an explicit empty file for `--promo-codes` and an explicit empty `{}` JSON file
for `--dead-codes`.)

Then run a single bounded, read-only scan with explicit window and item caps:

```bash
# Public RSS check (no secrets required)
npm run skill:reddit-discover -- \
  --mode rss \
  --subreddit startrekfleetcommand \
  --window-hours 72 \
  --max-pages 1 \
  --max-items 25 \
  --promo-codes /tmp/promo-codes.txt \
  --dead-codes /tmp/promo-code-dead.json

# Approved OAuth Data API check (requires REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_USER_AGENT)
npm run skill:reddit-discover -- \
  --mode oauth \
  --subreddit startrekfleetcommand \
  --window-hours 72 \
  --max-pages 2 \
  --max-items 50 \
  --include-comments \
  --promo-codes /tmp/promo-codes.txt \
  --dead-codes /tmp/promo-code-dead.json \
  --json
```

### Confirming access and interpreting results

Check the reported `status`, coverage counts, and exit code:

| Status | Exit code | Meaning and operator action |
|---|---|---|
| `ok` | `0` | All requested feeds were read cleanly within `[windowStart, windowEnd]`. A `0` fresh-candidate result is a verified empty scan for that window and item cap. |
| `missing_config` | `2` | Required OAuth env var(s) are missing or partial, or CLI bounds are invalid. Complete `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, and `REDDIT_USER_AGENT`, or pass `--mode rss`. |
| `auth_failed` | `2` | Reddit returned HTTP 401 or rejected the `client_credentials` token request. Re-verify app approval and rotate `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET`. |
| `access_denied` | `2` | Reddit returned HTTP 403. For RSS, switch to an approved OAuth app (`--mode oauth`). Do not bypass access controls. |
| `challenge_blocked` | `1` | Reddit returned an HTML/JavaScript challenge page (even with HTTP 200/403/503). Do not bypass; use an approved OAuth app. |
| `rate_limited` | `1` | HTTP 429 persisted after bounded `Retry-After` / exponential backoff retries. Wait for reset, lower `--max-pages`, or widen scan interval. |
| `partial` | `1` | At least one feed succeeded and at least one failed. Coverage is incomplete; inspect per-source rows. |
| `dead_code_cache_unavailable` | `1` | `data/promo-code-dead.json` (or `--dead-codes`) is missing or could not be parsed. Restore from `automation-state` or pass a valid cache via `--dead-codes` before scanning so invalid/expired codes are not re-proposed. |
| `invalid_payload` / `network_error` | `1` | Upstream returned malformed XML/JSON or timed out / returned 5xx after retry. Retry later; never treat as a clean zero. |

### Evidence checklist for a verified run

Confirm that the output contains:

1. `verifiedAt`, `accessMethod` (`reddit-rss` or `reddit-api`), `windowStart`, `windowEnd`, and exact `pagesFetched` / `itemsFetched` / `itemsInWindow` counts.
2. For any discovered candidate, a `SafePromoCodeRecord` with normalized uppercase `code`, verified `https://*.reddit.com/...` `sourcePermalink`, `sourceTimestamp`, `firstSeenAt` / `lastSeenAt`, `reportedOpsEligibility` (`known` range or `unknown`), `dedupHash`, `lastCheckedAt`, and `redemptionStatus` set to `"reported"`, `"already-known"`, or `"dead-cached"` (never `"verified active"`).
3. No secrets or tokens in stdout, stderr, or `GITHUB_STEP_SUMMARY`.
4. No unintended writes to `promo-codes.txt` or `data/promo-code-dead.json`.

---

## 5. Discord Announcement Channel Follow setup & verification

Official STFC Discord promo announcements are ingested via Discord's built-in
**Announcement Channel Follow** feature into an operator-owned private server
channel, read by the least-privilege bot (`permissions=66560`).

Follow the complete setup and verification runbook in
[`docs/DISCORD-BOT-SETUP.md` §7](DISCORD-BOT-SETUP.md#7-receiving-official-stfc-announcements-via-discord-follow):

1. Create a dedicated channel (e.g. `#stfc-promo-feed`) in your private server
   and install the bot with `permissions=66560` (`VIEW_CHANNEL` + `READ_MESSAGE_HISTORY`).
2. Click **Follow** on Scopely's official STFC Announcement channel and select
   `#stfc-promo-feed` as the destination.
3. Add `#stfc-promo-feed` to `config/discord-allowlist.json` with `"enabled": true`
   and a `channelLabel` containing `"promo"` or `"code"`.
4. Perform passive syndication verification by waiting for or checking a published
   announcement in `#stfc-promo-feed`; this step does not require running
   `discord-monitor` or submitting any promo code.
5. **Authorization-required side effects:** `discord-monitor` can redeem fresh
   promo codes when accounts are configured and can write operational state.
   Run it locally or trigger it in GitHub Actions only after the operator
   explicitly authorizes those side effects. When authorized, verify the run
   summary reports `COMPLETE — successfully read <N>/<N> promo-code channels`
   (never `FAILED` or `NOT RUN`).
