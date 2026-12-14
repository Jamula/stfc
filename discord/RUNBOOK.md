# Discord Slash Commands Setup Runbook

## 1. What This Pipeline Does

When an operator types a Discord slash command (e.g. `/redeem-status`, `/trigger-redeem`, or `/game-state`) in a channel where the bot is active, the message flows through a serverless bridge:

```
┌──────────────┐       ┌──────────────────────┐       ┌──────────────────┐
│   Discord    │       │  Cloudflare Worker   │       │  GitHub Actions  │
│ (slash cmd)  │──────▶│ (verify + defer)     │──────▶│ (execute + reply)│
└──────────────┘       └──────────────────────┘       └──────────────────┘
   User types          Ed25519 check + PONG        repository_dispatch
  `/redeem-*`          then HTTP dispatch           → runs workflow
                       (keeps interaction alive       → posts follow-up
                        for 15 min)
```

**Sequence:**
1. User types `/redeem-status` in Discord → Discord sends interaction to Worker URL
2. Worker verifies the Ed25519 signature against `DISCORD_PUBLIC_KEY`
3. Worker sends immediate "thinking" response (type 5) back to Discord (within 3s limit)
4. Worker fires GitHub `repository_dispatch` event with command metadata
5. `discord-command-handler.yml` workflow runs, executes the command handler, and posts a Discord follow-up message with the result
6. User sees the result update after ~10–30 seconds

**No business logic runs in the Worker.** It is a thin security boundary + bridge only. All command logic lives in `scripts/discord-handler.ts`.

---

## 2. Prerequisites

- ✅ Discord application with bot already in your server
  - App ID: `1505752454388514916` (public, not a secret)
  - Bot token (`DISCORD_BOT_TOKEN`) already set as a GitHub repo secret
  - Worker allowlist env var `ALLOWED_GUILD_IDS` configured (issue #160) to restrict command dispatch to approved guilds
- ✅ GitHub repo (`Jamula/stfc`) with Actions enabled
- ✅ Cloudflare account (free tier sufficient; requires API Token access)
- Internet access to Discord Developer Portal and Cloudflare dashboard

---

## 3. Step-by-Step Setup

Each step includes: **(a) what to do**, **(b) the exact command or click path**, and **(c) where to verify**.

### Step A: Generate Cloudflare Secrets (one-time)

**A1. Cloudflare API Token**

1. Log in to [Cloudflare dashboard](https://dash.cloudflare.com/)
2. Click your profile icon (bottom left) → **My Profile**
3. Click **API Tokens** tab
4. Click **Create Token**
5. Select **Edit Cloudflare Workers** (or search for it)
6. Under **Account Resources**, select your account
7. Click **Continue to summary** → **Create Token**
8. **Copy the token immediately** — it will not be shown again
9. Store it in a secure place; you will paste it into `gh secret set` in step B

**Verify:** Paste the token into a temporary text editor (not chat) to confirm it starts with `v1.0-` and is ~100 characters.

**A2. Cloudflare Account ID**

1. From [Cloudflare dashboard](https://dash.cloudflare.com/), look at the right sidebar under **Account Information**
2. Copy the **Account ID** (a 32-character alphanumeric string)
3. Store it in a secure place

**Verify:** The ID is exactly 32 characters, all alphanumeric.

**A3. GitHub Personal Access Token (fine-grained PAT)**

1. Log in to [GitHub](https://github.com) and go to Settings → Developer settings → **Personal access tokens** → **Fine-grained tokens**
2. Click **Generate new token**
3. Token name: `stfc-discord-dispatch` (or similar)
4. Expiration: 90 days (rotate quarterly)
5. Resource owner: `Jamula`
6. Repository access: **Only select repositories** → `Jamula/stfc`
7. **Permissions:** Configure the token with:
   - **Contents:** `Read and write` (required for `repository_dispatch`)
   - **Metadata:** `Read only` (required; GitHub always enforces this for any PAT)
   - **Actions:** no additional permission needed for `repository_dispatch`
8. Click **Generate token**
9. **Copy the token immediately** — it will not be shown again
10. Store it in a secure place; you will use it in step D

**Verify:** The token starts with `github_pat_` and is ~100 characters.

**A4. Discord Public Key**

1. Log in to [Discord Developer Portal](https://discord.com/developers/applications)
2. Click your application (ID: `1505752454388514916`)
3. Click **General Information** in the sidebar
4. Under **PUBLIC KEY**, click **Copy**
5. Store it in a secure place; you will use it in step D

**Verify:** The Public Key is a ~64-character hex string (alphanumeric, no dashes or underscores).

---

### Step B: Set GitHub Repo Secrets

Run these commands from your **local terminal** (not in the Codespace chat):

```bash
# From your local machine:
gh secret set CLOUDFLARE_API_TOKEN --repo Jamula/stfc
# Paste your Cloudflare API Token (from A1), then press Enter

gh secret set CLOUDFLARE_ACCOUNT_ID --repo Jamula/stfc
# Paste your Cloudflare Account ID (from A2), then press Enter

gh secret set CLOUDFLARE_R2_ACCESS_KEY_ID --repo Jamula/stfc
# Paste the R2 access key for the private stfc-game-state bucket, then press Enter

gh secret set CLOUDFLARE_R2_SECRET_ACCESS_KEY --repo Jamula/stfc
# Paste the matching R2 secret access key, then press Enter

gh secret set ALLOWED_GUILD_IDS --repo Jamula/stfc
# Comma-separated Discord guild IDs allowed to run slash workflows (e.g. 123,456)
```

**Verify:**
```bash
gh secret list --repo Jamula/stfc
```

Should show:
```
CLOUDFLARE_API_TOKEN
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_R2_ACCESS_KEY_ID
CLOUDFLARE_R2_SECRET_ACCESS_KEY
DISCORD_BOT_TOKEN          # should already exist from #143
ALLOWED_GUILD_IDS          # required for the GitHub Actions handler allowlist re-check
```

The GitHub repository secret is only available to GitHub Actions; it does not
configure the separately deployed Cloudflare Worker. Set the Worker copy after
the first deployment in Step D. Keep both copies aligned: the Worker gates
`/game-state` before dispatch, and the Actions handler independently
re-checks the allowlist after dispatch.

---

### Step C: Deploy the Cloudflare Worker (first time only)

1. Go to your repo → **Actions** tab
2. In the left sidebar, click **Deploy Cloudflare Worker**
3. Click **Run workflow** → **Run workflow** again to confirm
4. Wait for the job to complete (~1–2 minutes)
5. Click into the job → scroll to **Deploy Cloudflare Worker** step
6. Under the step output, find the line starting with `Deployed URL:` (or look at the job summary at the bottom)
7. **Copy the URL** (looks like `https://stfc-discord-bridge.<subdomain>.workers.dev`) — you will need it in step E

**Verify:**
- Job shows ✅ (green check)
- Job summary displays a `Deployed URL`
- URL is accessible: `curl <URL>` returns `405 Method not allowed` (expected, since it only accepts POST with valid Discord signature)

---

### Step D: Set Cloudflare Worker Secrets

Run these commands from your **local terminal**:

```bash
cd /path/to/stfc/worker

# One-time CLI auth pre-flight (recommended path: repo-pinned wrangler via npx)
npx wrangler --version
npx wrangler login

# Alternative if you prefer a global install:
# npm install -g wrangler
# wrangler login

# Set the Discord Public Key on the Worker
npx wrangler secret put DISCORD_PUBLIC_KEY
# Paste your Discord Public Key (from A4), then press Enter

# Set the GitHub dispatch token on the Worker
npx wrangler secret put GH_DISPATCH_TOKEN
# Paste your GitHub fine-grained PAT (from A3), then press Enter

# Set the Worker's command allowlist (same guild IDs as the GitHub repository secret)
npx wrangler secret put ALLOWED_GUILD_IDS
# Enter the comma-separated guild IDs when prompted; do not put their values in the command line
```

You can verify auth with `npx wrangler whoami` (or `wrangler whoami` if using a global install) — it should print your Cloudflare account email.

**Verify:**
```bash
npx wrangler secret list
```

Should show:
```
DISCORD_PUBLIC_KEY
GH_DISPATCH_TOKEN
ALLOWED_GUILD_IDS
```

The secret list verifies the Worker secret name without revealing its value.
If the Worker secret is unset, or the invoked server's guild ID is not in its
comma-separated value, `/game-state` is rejected with “This command isn't
enabled in this server.” before GitHub receives a dispatch.

---

### Step E: Register the Interactions Endpoint URL in Discord Developer Portal

1. Log in to [Discord Developer Portal](https://discord.com/developers/applications)
2. Click your application (ID: `1505752454388514916`)
3. In the sidebar, click **General Information**
4. Under **Interactions Endpoint URL**, paste the Worker URL from step C
   - Example: `https://stfc-discord-bridge.your-subdomain.workers.dev`
5. Click **Save Changes**

**Expected behavior:**
- Discord will immediately send a PING request to your Worker URL
- Worker responds with PONG (type 1)
- Discord shows a green checkmark ✅ — **Interactions Endpoint URL saved successfully**

**If the save fails:**
- Error: *"Invalid Interactions Endpoint URL"* or timeout
- **Troubleshooting:** See [Troubleshooting](#troubleshooting) → Interactions Endpoint URL save fails

**Verify:**
- The saved URL appears on the General Information page (under Interactions Endpoint URL)
- No error message appears

---

### Step F: Register the Slash Commands

1. Go to your repo → **Actions** tab
2. In the left sidebar, click **Register Discord Commands**
3. Click **Run workflow** → a form appears with options:
   - **guild_id:** Leave empty for **global** registration (propagates to all servers in ~1 hour), OR paste a Discord server ID for **guild-scoped** instant registration (single server only; useful for testing)
   - **dry_run:** Leave as `false` (unless you want to test the payload without calling Discord)
4. Click **Run workflow** again to confirm
5. Wait for the job to complete (~30 seconds)
6. Click into the job → scroll to the **Register commands with Discord** step
7. The step output will show the registered commands (JSON array with command names and Discord IDs)

**Verify:**
- Job shows ✅ (green check)
- Output includes command definitions with `"name": "redeem-status"`, `"name": "trigger-redeem"`, and `"name": "game-state"`
- The `game-state` definition has a required `file` option (type 11, ATTACHMENT) and an optional `note` option (type 3, STRING)
- If you registered guild-scoped, the output will show the guild-scoped URL

---

### Step G: Test in Discord

1. Open the Discord server where the bot is active
2. Type `/` in any channel
3. You should see autocomplete suggestions including `/redeem-status`, `/trigger-redeem`, and `/game-state` (the latter defaults to Administrator permission and only works in an allowlisted server; server administrators can override Discord command permissions)

**Test `/redeem-status`:**
1. Type `/redeem-status` and press Enter
2. The bot should respond: *"Bot is thinking..."*
3. After ~10–30 seconds, the response updates with the last redemption run summary (command, timestamp, status, logs link)

**Test `/trigger-redeem`:**
1. Type `/trigger-redeem` and press Enter (requires ADMINISTRATOR permission in the server, per the command definition)
2. The bot should respond: *"Started run #X — see [GitHub Actions link](https://github.com/Jamula/stfc/actions/runs/X)"*
3. Verify that a new `discord-command-handler` run appears in the Actions tab

**Verify:**
- Both commands appear in autocomplete
- Both commands respond without timing out ("Application did not respond" error)
- `/redeem-status` shows recent execution data
- `/trigger-redeem` triggers a workflow run that you can see in Actions

---

## 4. Troubleshooting

| Symptom | Root Cause | Check | Fix |
|---------|-----------|-------|-----|
| Discord Developer Portal save of Interactions Endpoint URL **fails** (error message: "Invalid Interactions Endpoint URL" or timeout) | Worker not deployed, or `DISCORD_PUBLIC_KEY` not set on Worker | `cd worker && wrangler tail` (watch live logs); check step C deployed successfully; check step D secrets were set | (1) Re-run step C deploy, (2) Verify step D secrets with `wrangler secret list`, (3) Re-try Discord save |
| Slash command appears in autocomplete but responding with **"Application did not respond"** | Worker timing out (Discord enforces 3-second initial response limit), or Worker signature verification failing | `cd worker && npx wrangler tail` (watch logs when you invoke the command); look for errors like "timestamp too skewed" or "invalid signature" | (1) Check Worker secrets in step D — `DISCORD_PUBLIC_KEY` must be exactly correct, (2) Check Discord server system clock is in sync (test: `date` command should be within ±5 min of UTC), (3) If issue persists, re-do step D and step E |
| `/trigger-redeem` responds **"401 Bad Credentials"** | `GH_DISPATCH_TOKEN` wrong, expired, or lacks required scope | (1) Verify token was set in step D: `npx wrangler secret list`, (2) Check token expiry in GitHub UI, (3) Check permissions: re-read step A3 "Permissions" — ensure `Contents: Read and write` is set | Re-generate the GitHub PAT per step A3 and re-set it per step D |
| Slash commands **don't appear at all** in Discord autocomplete | Registration workflow didn't run, or guild_id mismatch (if testing guild-scoped) | (1) Check Actions tab — was the Register Discord Commands workflow triggered? (2) If you registered guild-scoped (step F), verify you're testing in the correct server by comparing server ID to guild_id input | Re-run step F with correct guild_id (or empty for global) |
| Worker deployed but responding with **500 (Server misconfiguration)** when you try to save Interactions Endpoint URL | `DISCORD_PUBLIC_KEY` is invalid (e.g., not a valid hex string) | `wrangler tail` and look for "Invalid signature" or hex parsing errors | Re-check step A4 — Discord Public Key should be a ~64-character hex string (no dashes, spaces, or special chars). Re-copy from Developer Portal and re-set per step D |
| Commands work in one server but not another | Global vs guild-scoped registration mismatch | (1) Check how you registered (step F) — if guild-scoped, commands only appear in that guild, (2) If you registered global, wait ~1 hour for propagation | Re-register either guild-scoped for the target server or global (then wait 1 hour) |
| **CodeQL scanning fails on Worker code** | CodeQL or required CI check on the Worker failed on `wrangler` deployment | Check Actions run logs for CodeQL errors; if querying CodeQL alerts from a Codespace returns 403, see [Secret management](../docs/ARCHITECTURE.md#51-secret-management) (`GITHUB_TOKEN` scope limits) | Usually resolves on its own; if blocking a deploy, ask in `#stfc` Slack |

---

## 5. Rotation and Maintenance

### GitHub Fine-Grained PAT (`GH_DISPATCH_TOKEN`)
- **Rotation schedule:** Every 90 days
- **Procedure:**
  1. Generate a new PAT per step A3
  2. Update the Worker secret: `cd worker && wrangler secret put GH_DISPATCH_TOKEN`
  3. Paste the new token
  4. No downtime — Worker uses the new token on next invocation
- **Alert:** Set a calendar reminder 85 days from deployment

### Cloudflare API Token (`CLOUDFLARE_API_TOKEN`)
- **Rotation schedule:** Annually, or when team membership changes
- **Procedure:**
  1. Generate a new token per step A2
  2. Update GitHub repo secret: `gh secret set CLOUDFLARE_API_TOKEN --repo Jamula/stfc`
  3. Paste the new token
  4. No downtime — next deploy workflow uses the new token
- **Alert:** Set a calendar reminder annually

### Cloudflare Account ID (`CLOUDFLARE_ACCOUNT_ID`)
- **Rotation schedule:** Never (unless your Cloudflare account is restructured, very rare)
- **Procedure if needed:** Regenerate per step A2, update repo secret

### Cloudflare R2 Game-State Keys (`CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`)
- **Bucket:** `stfc-game-state` (private, automatic region placement)
- **Rotation schedule:** Annually, or when team membership changes
- **Retention:** `owner-decision-pending` for this slice. A 90-day archive tier is not implemented; keep issue #164 open until its lifecycle policy is provisioned.
- **Procedure:**
  1. Generate an R2 API token/key pair scoped to write the `stfc-game-state` bucket
  2. Update GitHub repo secrets:
     - `gh secret set CLOUDFLARE_R2_ACCESS_KEY_ID --repo Jamula/stfc`
     - `gh secret set CLOUDFLARE_R2_SECRET_ACCESS_KEY --repo Jamula/stfc`
  3. No downtime — the next `/game-state` handler run uses the new keys
- **Access model:** Objects stay private; committed manifests point to R2 keys and downstream readers should use signed URLs

### Discord Public Key (`DISCORD_PUBLIC_KEY`)
- **Rotation schedule:** Never (unless Discord force-resets it, extremely rare)
- **Procedure if Discord resets it:**
  1. Copy the new Public Key from Discord Developer Portal (step A4)
  2. Update Worker secret: `cd worker && wrangler secret put DISCORD_PUBLIC_KEY`
  3. Paste the new key
  4. No downtime — Worker uses the new key on next invocation

### Discord Bot Token (`DISCORD_BOT_TOKEN`)
- **Rotation schedule:** Only when leaked
- **Procedure:**
  1. Log in to Discord Developer Portal → your app → **Bot** → **Reset Token**
  2. Copy the new token
  3. Update repo secret: `gh secret set DISCORD_BOT_TOKEN --repo Jamula/stfc`
  4. Paste the new token
  5. No downtime — workflows use the new token on next run

---

## 6. Adding a New Command

To add a new slash command (e.g. `/crew-roster`):

### Step 1: Define the Command

Edit `discord/commands.json` and add an entry to the array:

```json
{
  "name": "crew-roster",
  "type": 1,
  "description": "Show the crew roster for the current season",
  "default_member_permissions": "0"
}
```

**Key fields:**
- `"name"`: lowercase, alphanumeric + dashes; Discord identifier
- `"type"`: `1` for slash command (only supported type for now)
- `"description"`: shown to user in autocomplete (max ~100 chars)
- `"default_member_permissions"`: `"0"` for all members, `"8"` for ADMINISTRATOR, or a specific permission bit

**Commands with options** (e.g. `/game-state`) can include an `"options"` array. The
validator (`scripts/validate-discord-commands.ts`) currently accepts a limited allowlist
of option types: `STRING` (type 3) and `ATTACHMENT` (type 11). Each option must have
`name` (1-32 chars), `description` (1-100 chars), and optionally a boolean `required`.
Subcommands and choices are not yet validated and will be rejected — see issue #159 for
the allowlist rationale.

```json
{
  "name": "game-state",
  "type": 1,
  "description": "Upload a screenshot or video to capture current game state",
  "options": [
    { "name": "file", "description": "The image or video to archive", "type": 11, "required": true },
    { "name": "note", "description": "Optional context", "type": 3, "required": false }
  ]
}
```

Commit the change and submit as a PR.

### Step 2: Register the New Command

Once the PR is merged to `main`:
1. Go to Actions → **Register Discord Commands** → **Run workflow**
2. Leave `guild_id` empty (for global) or paste a test server ID
3. The new command will be registered alongside existing ones

### Step 3: Add Command Handler (if custom logic is needed)

Edit `scripts/discord-handler.ts` and add a case in the command switch:

```javascript
case 'crew-roster': {
  // custom logic here: fetch data, format response, etc.
  const response = { content: 'Crew roster data...' };
  return response;
}
```

If no custom logic is needed (you just want a static response), you can skip this step.

Commit the change and submit as a PR. The pre-commit tests will validate the command structure.

---

## 7. Debugging and Monitoring

### Worker Logs (real-time)

```bash
cd worker
wrangler tail
```

This streams live logs from the Worker. When you invoke a slash command in Discord, you should see:
- No routine success log is required; the Worker returns the deferred response and
  dispatches silently after verification.
- `gh dispatch failed: <status>` or `gh dispatch threw: <error-name>` if the
  GitHub dispatch fails. The Worker then best-effort reports a confirmed
  rejection or an explicit unconfirmed-dispatch marker.
- `discord dispatch-failure follow-up failed: <status>` or
  `discord dispatch-failure follow-up threw: <error-name>` if that recovery
  message could not be delivered.

### GitHub Workflow Logs

1. Go to your repo → **Actions** tab
2. Click **Register Discord Commands** or **Discord command handler** workflow run
3. Click the job name to see full step-by-step output

### Discord's Validation

When you save the Interactions Endpoint URL in the Developer Portal (step E), Discord sends a test PING:
- If Worker responds correctly (PONG, type 1), save succeeds
- If Worker doesn't respond or times out, Discord shows error in the portal


### `/game-state` — capture game state to R2 with repository metadata

Use Discord's slash-command picker to attach one file and optionally add a caption:

```text
/game-state file:<screenshot.png>
/game-state file:<screenshot.png> note:"after raid 2026-06-02"
/game-state file:<replay.mp4> note:"alliance war replay"
```

The `file` option is required; `note` is optional and is truncated to 200 characters by the Worker. The handler sanitizes and truncates the persisted note to 120 characters. The command is registered with `default_member_permissions: "8"` (Administrator) as Discord's default command permission. Server administrators can override that permission for other users or roles; the Worker checks the guild allowlist, not the invoking user's permissions. Both the Worker and the handler fail closed unless the server's guild ID is in `ALLOWED_GUILD_IDS`. The attachment URL must use `cdn.discordapp.com` or `media.discordapp.net`; the handler downloads it without a Bot authorization header. Although the command description advertises images and videos, the current Worker and handler do not enforce a MIME-type allowlist.

The Worker acknowledges the interaction, then dispatches it to GitHub Actions.
The dispatch request has an 8-second deadline. A confirmed GitHub 4xx
rejection updates the original Discord interaction, with a short bounded retry
for the acknowledgement race. A timeout, network exception, or 5xx response is
ambiguous, so the Worker writes a stable unconfirmed-dispatch marker through
the interaction webhook. If the handler still runs, it reads that marker and
posts its manifest or failure as a separate follow-up instead of replacing the
warning. Both Discord reports are best-effort. No handler success or upload
should be inferred from the initial deferred acknowledgement.
For new captures, the handler uploads the binary to private Cloudflare R2 and commits only metadata on the
`automation-state` branch (not `main`). The successful reply links to the daily
manifest at the saved commit and includes the object's R2 key:

```text
R2 key: YYYY-MM-DD/HHMMSSmmm-<sanitized-filename>
data/discord/game-state/YYYY-MM-DD/manifest.json
data/discord/game-state/YYYY-MM-DD/HHMMSSmmm-<sanitized-filename>.lineage.json
data/discord/game-state/YYYY-MM-DD/_index.json
```

The date and timestamp are UTC; `mmm` is the three-digit millisecond component. The stored filename is limited to 100 characters and sanitized to `[A-Za-z0-9._-]`.

Each companion `.lineage.json` currently has this shape:

```json
{
  "discord_message_id": null,
  "channel_id": "<Discord channel ID or null>",
  "guild_id": "<Discord guild ID or null>",
  "uploader": "<Discord user ID or unknown>",
  "uploader_handle": "<Discord username or user ID fallback>",
  "captured_at_utc": "YYYY-MM-DDTHH:mm:ss.sssZ",
  "note": "<sanitized note or no note>",
  "source_url": "https://discord.com/channels/<guild>/<channel>/...",
  "content_type": "<Discord attachment type or downloaded response type>",
  "size_bytes": 0,
  "sha256": "<attachment SHA-256>",
  "r2_bucket": "<effective R2 bucket>",
  "r2_key": "YYYY-MM-DD/HHMMSSmmm-<sanitized-filename>",
  "filename_original": "<original Discord filename>",
  "filename_stored": "<sanitized stored filename>"
}
```

`_index.json` contains a `files` array with one entry per capture: `filename`, `captured_at`, `uploader`, `note`, and `size_bytes`. It is updated through a temporary file and rename. The Worker sends the canonical `uploader_handle` field; the handler also accepts a legacy `member_handle` before falling back to the numeric member ID. Reserved Discord-bot-token and GitHub-token-shaped handles fall back to the numeric uploader ID. The Worker does not send a Discord message ID, so `discord_message_id` is `null` and `source_url` ends in `/...`. The handler names the filename fields `filename_original` and `filename_stored`.

`manifest.json` declares the effective `bucket` and a `files` array with R2 bucket/key, SHA-256, size, content type, capture metadata, `access: "signed-url-required"`, `retention: "owner-decision-pending"`, and a retrieval verification marker. Access requires signed URLs; the manifest URL does not expose a public binary URL. The default bucket is `stfc-game-state`; set the non-secret repository variable `STFC_GAME_STATE_R2_BUCKET` to override it (an unset/empty value uses the default). All entries in a daily manifest must use that bucket. A same-day bucket change or mixed-bucket manifest fails before download/upload or metadata writes; keep the day's existing bucket or explicitly migrate its objects and metadata.

After a successful R2 PUT, the handler retrieves the object and records
`verification: "retrieved-byte-match"`, `verified_sha256`, and
`verified_size_bytes` in both the lineage and manifest. Verification mismatch
or missing-object outcomes attempt cleanup: size/SHA mismatch and a successful
DELETE remove the bad or absent object. A GET timeout, network failure, HTTP
403/500, unreadable response body, or DELETE failure preserves the object
rather than guessing whether it exists. Preserved uploads are written to
`data/discord/game-state/YYYY-MM-DD/_index.json` as
`status: "verification-preserved"` entries with `r2_key`, `sha256`,
`verification: "preserved"`, and `reconciliation: "required"`; they count against
the existing 20-file/100 MiB daily quota and block later `/game-state` uploads
until reconciled. The Discord follow-up includes the complete R2 bucket/key
and cleanup outcome. A date-independent
`data/discord/game-state/_verification-reservations.json` registry prevents
midnight rollover from bypassing reconciliation and records safe source context
needed for lineage reconstruction.

**Reconciliation:** Before retrying, inspect the preserved R2 object through
approved private-storage access and compare a fresh retrieval to its SHA-256.
If it matches, add the normal lineage and manifest entries and remove the
preserved `_index.json` reservation. If it is invalid or already deleted, remove
the object if present and remove only that reservation. Convert a valid retained
object to one normal `_index.json` entry and one set of lineage/manifest files;
do not add duplicate manifest entries if the successful capture commit already
published them. Reconciliation must be committed to `automation-state` and
independently verified before a new capture is allowed.

The handler supports manifest version 1; a legacy manifest with no `version` is treated as version 1, while any explicit unsupported version is rejected before download, upload, or metadata writes. Unknown fields in a supported version 1 manifest are preserved when a capture is appended.

After an R2 upload, metadata-save failures attempt object cleanup. A failed git push first triggers a remote publication check: an accepted commit with a lost acknowledgement counts as success. If remote publication cannot be confirmed, the handler preserves the object, reports its bucket/key through the failure follow-up and exits nonzero. A PUT timeout, network failure, or server error is also ambiguous: the failure follow-up reports the possible object's exact `bucket/key` and exits nonzero. Other PUT errors include the bucket/key for diagnosis. Operators should inspect `automation-state` and the reported R2 object before retrying, reconciling, or deleting; never delete an object referenced by published metadata.

**Production verification evidence (owner authorization required)**

Do not run a live upload or change R2 configuration unless the repository owner has separately authorized it. When authorization is granted, record all of the following for the test run:

1. Discord interaction and GitHub Actions run URLs, with any private operational details redacted.
2. The uploaded file's size and SHA-256 from the operator's local copy.
3. The effective R2 bucket/key and the `automation-state` commit SHA.
4. The committed `manifest.json`, `.lineage.json`, and `_index.json` links.
5. A fresh authorized R2 retrieval that matches the original bytes and recorded SHA-256.
6. The clickable Discord follow-up response, confirming that it exposes only the repository manifest link and R2 key rather than public R2 credentials or data.
7. A failed unauthorized guild dispatch and a metadata/push or R2 failure result, if those paths are included in the operator acceptance run.

Keep the evidence in an issue artifact or approved operational record rather than committing the uploaded media or private credentials to git. No simulated-only result closes production acceptance.
Unit tests, local fakes, dry-run handler calls, source inspection, and GitHub
CI on the source branch are code verification only; none prove production
Worker deployment, Discord command registration, R2 provisioning/access,
workflow execution, byte durability, or the live follow-up response.

**Size limits and alerts**

- One attachment may be at most **50 MiB (52,428,800 bytes)**. The handler rejects larger files before download/write; there is no warning-only oversized-upload path and no oversized warning in the commit message. This differs from the behavior described in #161.
- The handler also caps each UTC day at 20 files and 100 MiB of indexed attachment bytes. A capture that exceeds either daily cap is rejected before downloading or uploading.
- `storage-size-monitor.yml` checks the total `data/discord/game-state` directory on `automation-state` daily at 06:00 UTC. At **100 MiB total**, it opens an issue titled `[storage] data/discord/game-state exceeds threshold`; later checks comment on that open alert. The monitor does not migrate data to R2 or close the issue automatically.

**Deferred historical migration and lifecycle:** New captures use R2; no
historical binary migration or history rewrite has been executed. The guarded
local tooling is implemented, but the storage alert does not run it and the
operator must not activate it until the owner separately authorizes the
destination region, private signed-access model, and retention policy. The
90-day archive-tier option remains unimplemented; new R2 objects use
`owner-decision-pending` retention, while the historical plan enforces
`forever` as the current issue-#164 default. Keep #164 open until live
execution and policy evidence exists. Although #164 lists Git LFS as a possible
fallback, the current `.gitattributes` has no game-state LFS filter rules, so
that fallback is not pre-staged.

**Guarded historical migration:** The repository includes
`scripts/migrate-historical-game-state.ts` for the activation phase in #164.
It inventories only `YYYY-MM-DD/<filename>` blobs, verifies SHA-256 and size,
preserves existing manifest and index fields, and writes a backup before staged
blob removal.

- Prepare the live historical data from the `automation-state` branch in a
 separate worktree, for example:
 `git worktree add ../stfc-automation-state automation-state`
 Invoke this script from the source checkout, but pass the automation-state
 worktree's game-state directory:
 `--source-dir ../stfc-automation-state/data/discord/game-state`
- Plan only (default): `npm run migrate:historical-game-state -- --source-dir ../stfc-automation-state/data/discord/game-state --bucket stfc-game-state`
- No live R2 or repository mutation occurs in plan mode.
- Run upload, apply, reconcile, restore, and rollback from a Linux/Codespaces
  host. The direct CLI refuses mutation on Windows because Node cannot durably
  fsync a published directory entry there.
- A 100 MiB storage-monitor alert is an activation signal, not authorization to
  mutate R2 or the repository. Every mutation also requires the explicit
  `--owner-authorized` flag and `STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1`.
  When a threshold alert is the reason for activation, pass
  `--threshold-exceeded` and
  `STFC_GAME_STATE_MIGRATION_THRESHOLD_EXCEEDED=1` to record that evidence.
  An owner-authorized invocation may run without that flag when the owner has
  explicitly requested migration for another reason.
- Upload mode requires both `--owner-authorized` and
  `STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1`, plus Cloudflare R2 credentials:
  `npm run migrate:historical-game-state -- --upload --owner-authorized --source-dir ../stfc-automation-state/data/discord/game-state --out-dir <private-output-dir>`
- Upload writes `historical-migration-execution.json` outside the repository.
  The same private output directory also holds a durable lifecycle registry.
  The execution journal is bound to that registry's absolute path. Keep them
  together in their original private output directory; independent copies fail
  closed, and apply or rollback fails if the registry is missing. Interrupted
  initial-journal publication is resumable before any PUT is attempted.
  The script verifies every upload SHA-256 and size and attempts to roll back
  confirmed earlier uploads if a later upload fails.
- If the journal reports `unresolved_r2_keys`, stop before apply or rollback.
  Independently inspect each R2 key and the exclusive-writer evidence: the
  conditional PUT reservation, owner-authorized audit record, absence of a
  competing writer, and the planned bytes, SHA-256, and size. Matching bytes
  alone do not prove ownership. `--reconcile` does not contact R2 or verify
  either content or ownership; it only records the independently established
  `created` or `absent` outcome. Keep the key unresolved when ownership cannot
  be established; do not edit the state solely to make apply eligible.
- Apply, upload, reconcile, restore, and rollback use both
  `<execution-file>.lock` and the OS temporary
  `stfc-migration-lifecycle-<identity>.lock` shared lifecycle lock. Remove stale
  lock files only after confirming no migration process is running and
  inspecting the execution journal. Do not remove locks while a process is active.
- Repository application requires the matching execution file and owner
  authorization. It verifies and stages every blob backup, persists the
  `applying` journal, then writes manifests, lineage JSON, and `_index.json`.
  It requires an owner-controlled backup parent outside both worktrees and
  retains that backup until repository publication and R2 recovery are settled.
  OS temporary storage is not accepted. It removes listed blobs only after
  metadata and invariants pass:
  `npm run migrate:historical-game-state -- --apply-repo --owner-authorized --source-dir ../stfc-automation-state/data/discord/game-state --execution-file <private-output-dir>/historical-migration-execution.json --backup-dir <private-durable-backup-dir>`
- R2 rollback requires the execution file, owner authorization, and credentials:
  `npm run migrate:historical-game-state -- --rollback --owner-authorized --execution-file <private-output-dir>/historical-migration-execution.json`
- A DELETE failure or crash leaves the key unresolved and journaled before the
  request. Do not blindly retry it: independently prove that this migration
  still owns the remote object under the exclusive-writer protocol and verify
  its planned bytes with an authorized R2 read. Only then may
  `--reconcile --reconcile-outcome created` retain it for another DELETE; if
  ownership is uncertain, keep it
  unresolved. `absent` removes an independently confirmed missing key from the
  rollback set. Lifecycle state rejects stale execution files once repository
  application has completed.
- R2 rollback is rejected after repository application. Restore the repository
  migration and published manifests before retrying R2 rollback. Repository
  rollback is forward-only: inspect and `git revert` the migration commit.
  The apply stage also leaves a local backup outside the repository.
- If apply is interrupted, run `--restore-repo --owner-authorized --execution-file`
  with the matching source and execution file to restore the retained backup.
  Restore preflights the complete retained backup and validates every metadata
  snapshot and blob against the backup manifest's SHA-256 values before making
  any repository write.
- For a timed-out PUT, independently inspect the remote key and compare its
  bytes, SHA-256, and size to the planned values first. Then record the verified
  outcome with `--reconcile --reconcile-key` and
  `--reconcile-outcome created|absent` before rollback or apply.

Do not run upload or apply mode for an owner decision that has not been
explicitly authorized. There is no workflow trigger and no automatic migration
path. Signing URLs and lifecycle policy remain separate activation decisions.

**Security and privilege scope:** `/game-state` is a repo-write and R2-write operation. Discord's default permission is Administrator, but server administrators can override it; the Worker and handler enforce the guild allowlist, not the invoking user's role. Restrict any Discord permission overrides to trusted operators and only enable the command in an allowlisted server. The `discord-command-handler.yml` workflow grants `contents: write` and `actions: write`; its game-state handler commits the manifest, lineage, and index to `automation-state`, never the new binary.

### Testing Commands Locally (without Discord)

You can test the command handler logic by running the script directly:

```bash
# Set required env vars, then run the handler
export DISCORD_CLIENT_PAYLOAD='{"command":"redeem-status","interaction_token":"test-token","application_id":"1505752454388514916"}'
export GH_TOKEN="your-github-token"
export DISCORD_BOT_TOKEN="your-bot-token"

node scripts/discord-handler.ts
```

This runs the handler without going through Discord or GitHub Actions.

---

## 8. Reference Links

- **Discord Developer Portal:** https://discord.com/developers/applications/1505752454388514916
- **Cloudflare Workers:** https://dash.cloudflare.com/
- **GitHub repo secrets:** https://github.com/Jamula/stfc/settings/secrets/actions
- **Workflow runs:** https://github.com/Jamula/stfc/actions
- **Discord Interactions docs:** https://discord.com/developers/docs/interactions/receiving-and-responding
- **Cloudflare Workers docs:** https://developers.cloudflare.com/workers/

---

## 9. Support and Questions

If you encounter issues not covered in [Troubleshooting](#troubleshooting):
1. Check the full epic #143 and related PRs (#144–#148) for context
2. Review `worker/README.md` for Worker-specific details
3. Check GitHub Actions run logs (Actions tab → workflow run → job → step)
4. Open a repository issue if the problem is not already tracked.

---

*Runbook created: 2026-06-02; `/game-state` updated: 2026-09-26 | Epic #143 (Discord slash commands) | Issues: #144, #145, #146, #147, #148, #149*
