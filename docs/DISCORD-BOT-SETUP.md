# Discord bot setup (operator runbook)

One-time setup for the Discord monitor's bot account. Follow this guide
before adding restricted (members-only or role-gated) channels to
`config/discord-allowlist.json`. Public-channel monitoring also relies on
the same bot account, so this is the canonical setup reference.

**Audience**: operator with admin access to the GitHub repo and to the
Discord Developer Portal account that will own the bot.
**Time to complete**: ~10 minutes.

All placeholder values in this document use angle-bracket form (e.g.
`<APPLICATION_ID>`, `<CHANNEL_ID>`). Never commit real client IDs, bot
tokens, snowflakes, or anything resembling a JWT.

---

## 1. Create the bot application

1. Sign in to the [Discord Developer Portal](https://discord.com/developers/applications).
2. Click **New Application**, give it a name (e.g. `stfc-gift-redeemer`),
   accept the developer ToS.
3. In the left sidebar, open **Bot**. Discord auto-provisions a bot user
   tied to the application.
4. Optionally set a username and avatar — these will appear in the
   `discord bot authenticated` log line on each run.
5. Note the **Application ID** from the **General Information** page.
   You will substitute this for `<APPLICATION_ID>` in §3 below.

---

## 2. Verify message-content access

The monitor reads messages with Discord's REST API; it does not use a
WebSocket gateway. Do not assume that REST polling bypasses Discord's
current message-content restrictions, or that a portal toggle alone
proves the bot can read a channel. Discord's
[privileged-intent guidance](https://docs.discord.com/developers/gateway/you-might-not-need-a-privileged-intent)
describes when message content fields are restricted and which
exemptions apply.

After an administrator approves a specific channel and the bot has
least-privilege read access, verify a bounded REST read of a known
text-bearing message in that channel. Confirm that the response contains
the expected `content` and record safe counts and the run link; do not
copy message bodies or credentials into the evidence. If content is
unavailable, check the current Discord policy and the application's
intent eligibility/approval before changing settings. An empty `content`
field or the monitor's count-only warning is not, by itself, proof of a
permission or intent failure; a message may genuinely contain no text.

The monitor does not need Server Members or Presence intents.

---

## 3. Generate the install URL

Server admins install the bot by visiting an OAuth2 authorization URL
that pre-declares the scopes and permissions the bot needs. Always send
admins the same minimum-permissions URL — never the
`permissions=8` (Administrator) variant.

Template:

```text
https://discord.com/api/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=66560
```

Substitute `<APPLICATION_ID>` with the value from §1 step 5.

The bot will appear in the server's member list once the admin accepts
the install dialog. For role-gated channels, the admin must additionally
either:

- Assign the bot a role that has `View Channel` + `Read Message History`
  on the target channel, **or**
- Add the bot directly to the channel's permission overrides with those
  two permissions allowed.

---

## 4. Why permission bitmask `66560` (least privilege)

The monitor only reads messages. It never sends, reacts, edits, deletes,
joins voice, manages channels, or modifies roles. The OAuth2 install URL
in §3 encodes exactly two Discord permission flags:

| Bit value | Permission name        | Why we need it                                |
| --------- | ---------------------- | --------------------------------------------- |
| `1024`    | `VIEW_CHANNEL`         | Required to see the channel exists at all.    |
| `65536`   | `READ_MESSAGE_HISTORY` | Required for `GET /channels/{id}/messages`.   |
| **Total** | **`66560`**            | `VIEW_CHANNEL` + `READ_MESSAGE_HISTORY`.      |

If a server admin asks for justification, point them at this table. Do
**not** ask for `Administrator` (`8`), `Manage Channels` (`16`),
`Send Messages` (`2048`), or anything else — the monitor will not use
them, and broader permissions make the bot harder to approve.

---

## 5. Capture the bot token and store it as a GitHub secret

1. In **Developer Portal → Bot**, click **Reset Token** (the token is
   only displayed once at creation; resetting reveals a fresh one).
2. Copy the token value to your clipboard. It is the credential — treat
   it like a password. **Never** paste it into a PR, an issue comment,
   a commit message, a chat log, or any file in the repo.
3. Store it as the `DISCORD_BOT_TOKEN` GitHub Actions secret:

   ```bash
   gh secret set DISCORD_BOT_TOKEN
   # Paste the token at the prompt; press Ctrl-D to submit.
   ```

   This is the only env var the monitor consumes for Discord
   authentication. No additional secrets are required.

4. Verify the secret was set:

   ```bash
   gh secret list | grep DISCORD_BOT_TOKEN
   ```

The next manual `discord-monitor.yml` dispatch will pick up the new token
automatically. The startup `getMe()` call will fail fast with a
single `DiscordAuthError` if the token is invalid, so you'll see the
problem in the run log immediately rather than as a cascade of 401s.

---

## 6. Rotating the bot token

Rotate whenever:

- The token may have been exposed (accidental paste, leaked log, lost
  device).
- The bot owner's Developer Portal account changes hands.
- On a routine schedule of your choice (Discord does not enforce one).

Procedure:

1. **Developer Portal → Bot → Reset Token** — this invalidates the old
   token immediately, so subsequent manual dispatches will fail until step 2
   completes.
2. `gh secret set DISCORD_BOT_TOKEN` — paste the new value, press
   Ctrl-D.
3. Optionally trigger the workflow manually to confirm the new token
   works:

   ```bash
   gh workflow run discord-monitor.yml
   gh run watch
   ```

   Look for the `discord bot authenticated` log line — that confirms
   `getMe()` succeeded with the new token.

No code change or redeploy is required.

---

## Troubleshooting quick reference

| Symptom                                                           | Likely cause                                                       | Fix                                                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `DiscordAuthError` at startup                                     | Token invalid, revoked, or not a bot token                         | Reset token in Developer Portal; re-run `gh secret set DISCORD_BOT_TOKEN`.            |
| Messages ingested but `content` is empty                          | The message may be textless, or Discord may restrict content fields | Verify a known text-bearing message with a bounded REST read and consult current Discord intent policy. The count-only warning does not identify the cause. |
| Health section shows `forbidden_guild` (Discord code `50001`)     | Bot is not a member of the target server                           | Send the server admin the URL from §3.                                                |
| Health section shows `forbidden_channel` (Discord code `50013`)   | Bot is in the server but lacks per-channel View / Read History     | §3 — admin grants permissions via role or channel override.                           |
| Health section shows `not_found` (Discord code `10003` / HTTP 404)| Channel ID is wrong, channel was deleted, or bot was never invited | Verify `channelId` in `config/discord-allowlist.json`; re-check the install in §3.    |
| Health section shows `rate_limited` | Discord returned 429 after the channel's three-retry budget | Honor the reported retry delay; reduce monitored channels or dispatch less frequently. |
| `StateWriteError` or `DigestWriteError` | Durable state or digest could not be written | Inspect the run error and state-branch persistence; after repair, rerun with authorization so messages are replayed. |

Channel read failures leave the affected channel's cursor unchanged while
healthy channels continue. A channel, state, digest, or configured job-summary
write failure returns exit code 1; Discord authentication failures return 2.
Cursors are saved only after candidate/cooldown state and the digest are written,
so a failed handoff can be retried without skipping the affected messages.

For the channel-onboarding walkthrough (allowlist edit, smoke test, and
expected digest output), see
[`specs/003-discord-oauth/quickstart.md`](../specs/003-discord-oauth/quickstart.md).

---

## 7. Receiving official STFC announcements via Discord "Follow"

Discord only permits installing a private bot (`DISCORD_BOT_TOKEN`) into servers
where you hold **Manage Server** permission, so you cannot install your own bot
directly into Scopely's official *Star Trek Fleet Command* Discord server.

To ingest official promo-code announcements without admin access on third-party
servers, use Discord's built-in **Announcement Channel Follow** feature:

1. Create a private Discord server you own (or reuse your personal operator
   server) and create a dedicated text channel such as `#stfc-promo-feed`.
2. Install your bot into **your** private server using the least-privilege URL
   in §3 (`permissions=66560`: `VIEW_CHANNEL` + `READ_MESSAGE_HISTORY`).
3. Open Scopely's official STFC Discord server (or any community server that
   publishes announcements via a Discord Announcement channel), click **Follow**
   in the channel header, and select your private server's `#stfc-promo-feed`
   channel as the destination.
4. Add an entry for your private `#stfc-promo-feed` channel in
   `config/discord-allowlist.json` matching `DiscordAllowlistEntrySchema`
   (include `"promo"` or `"code"` in `channelLabel` so the extractor applies the
   promo-channel confidence bonus):

   ```json
   {
     "version": 1,
     "entries": [
       {
         "serverId": "<YOUR_PRIVATE_SERVER_ID>",
         "serverLabel": "stfc-operator-relay",
         "channelId": "<YOUR_PRIVATE_CHANNEL_ID>",
         "channelLabel": "official-promo-codes",
         "addedAt": "2026-11-26T00:00:00Z",
         "addedBy": "<GITHUB_HANDLE>",
         "enabled": true
       }
     ]
   }
   ```

Published announcements automatically syndicate into `#stfc-promo-feed`, where
`discord-monitor` reads them with standard REST permissions.

### Verifying Announcement Channel Follow end-to-end

1. **Confirm syndication in Discord:** open `#stfc-promo-feed` in your private
   server and confirm that a real announcement published in the source server
   appears as a crossposted webhook message (carrying the source server's
   **APP / SERVER** badge).
2. **Confirm least-privilege bot access:** verify the bot has only
   `VIEW_CHANNEL` + `READ_MESSAGE_HISTORY` (`66560`) on `#stfc-promo-feed`
   and that `config/discord-allowlist.json` lists the matching `serverId` and
   `channelId` with `"enabled": true`.
3. **Keep passive verification separate:** steps 1 and 2 confirm syndication
   and bot read access without running `discord-monitor`.
4. **Authorization-required side effects:** `discord-monitor` can redeem fresh
   promo codes when accounts are configured and can write operational state.
   Trigger it or run `npm run skill:discord-monitor` locally only after the
   operator explicitly authorizes those actions. After authorization, verify
   the job summary reports:
   - `discord bot authenticated` (confirms `getMe()` succeeded), and
   - `COMPLETE — successfully read <N>/<N> promo-code channels` (confirms the
     followed channel was actually read; `FAILED` or `NOT RUN` means no
     conclusion can be drawn about code availability).
4. **Confirm safe dedup:** codes already in `promo-codes.txt` or
   `data/promo-code-dead.json` are counted as `already-known` or
   `suppressed-dead-code` and are never re-submitted.

For the companion Reddit RSS/OAuth discovery setup and verification steps, see
[`docs/REDDIT-DISCOVERY-SETUP.md`](REDDIT-DISCOVERY-SETUP.md).

The monitor restores the shared `data/promo-code-dead.json` cache from
`automation-state` for read-only filtering. Codes already marked invalid or
expired are not submitted again, and repeated reports in one run are submitted
at most once. The digest and job summary count cache-suppressed candidates;
suppression is not a new redemption attempt. When a promo scan is enabled, a
malformed or unreadable cache fails the run before ingest or command replies
and leaves Discord cursors unchanged so messages can be retried after the
cache is repaired. An absent cache is valid on the first run; command-only
monitoring does not use it.

---

## `/game-state` private roster channel

Use `/game-state` only in a dedicated private Discord server or private
operator channel. It is a repository-write and R2-write command: only trusted
operators should be able to invoke or see it, and the attached screenshots
must be treated as sensitive even if they contain only game state.

The Worker dispatch guard currently requires the server guild ID to be in
`ALLOWED_GUILD_IDS`. The guild allowlist is fail-closed. It is not a channel
allowlist and does not grant a Discord role or remove channel-level
restrictions.

`default_member_permissions: "8"` in `discord/commands.json` is Discord's
default command-visibility and use setting for administrators. Discord server
administrators can override it for other users or roles, so this setting is
not a runtime authorization check. The effective repository guard is the guild
allowlist; the private server/channel permissions remain the operator access
boundary.

The Worker does not check R2 secrets or bucket variables. GitHub Actions
receives the interaction first, and the handler then fails closed if
`ALLOWED_GUILD_IDS`, R2 configuration, or the allowlisted guild check is
missing or invalid. A misleading Discord acknowledgement or upload attempt
therefore does not prove R2 publication succeeded.

### One-time private channel setup

1. Create or reuse a private operator server owned by a trusted administrator.
   Do not use a public STFC or community channel for real roster screenshots.
2. Create a dedicated channel such as `#roster-capture`, and set channel
   permissions so only the operator/admin roles can view and send.
3. Find the guild ID in Discord via **Server Settings → Widget → Server ID**
   (enable Developer Mode if needed).
4. Set `ALLOWED_GUILD_IDS` on both the Cloudflare Worker and GitHub Actions:

   ```bash
   cd worker
   wrangler secret put ALLOWED_GUILD_IDS
   ```

   Enter comma-separated guild IDs only for servers approved for captures.
   An empty or missing value denies every guild.

   Set the same value on the GitHub repository secret:

   ```bash
   gh secret set ALLOWED_GUILD_IDS --repo Jamula/stfc
   ```

   The Worker and handler each fail closed when this value is missing or when
   the invoking guild is not allowlisted.

5. Before guild-scoped registration, a maintainer must manually remove any
   existing global `/game-state` registration. The repository registration
   workflow bulk-overwrites the guild or global command scope; it cannot delete
   only the global `/game-state` command. Stop setup until the global command
   is verified absent outside the private server, then proceed:

   ```bash
   gh workflow run discord-register-commands.yml \
     -f guild_id=<GUILD_ID> \
     -f dry_run=false
   ```

   Confirm the command is visible only to the intended server and that
   `default_member_permissions: "8"` remains in
   `discord/commands.json`.

6. Verify the R2 repository secrets. The upload handler and roster-sync reader
   deliberately use separate credential names:

   ```bash
   gh secret list | grep -E 'ALLOWED_GUILD_IDS|CLOUDFLARE_(ACCOUNT_ID|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY)|STFC_R2_(ENDPOINT|ACCESS_KEY_ID|SECRET_ACCESS_KEY)'
   ```

   See `worker/README.md` for the one-time secret setup. The intended bucket
   is `stfc-game-state`. `STFC_GAME_STATE_R2_BUCKET` only needs to be set when
   overriding that default. If it is unset, the handler uses `stfc-game-state`
   and the setup is complete.

   The `CLOUDFLARE_*` credentials configure `/game-state` uploads. The
   manual `roster-sync.yml` workflow uses separate read credentials:

   ```bash
   gh secret set STFC_R2_ENDPOINT --repo Jamula/stfc
   gh secret set STFC_R2_ACCESS_KEY_ID --repo Jamula/stfc
   gh secret set STFC_R2_SECRET_ACCESS_KEY --repo Jamula/stfc
   ```

   `STFC_R2_ENDPOINT` must be an absolute HTTPS R2 endpoint with no embedded
   credentials. The three `STFC_R2_*` values are required by
   `roster-sync.yml`; it fails closed when any is missing.
   `STFC_GAME_STATE_R2_BUCKET` is optional and defaults to `stfc-game-state`;
   set it only if the reader must use a different bucket.

   Before any live upload, verify in the Cloudflare R2 bucket settings that
   public bucket access is disabled, the `r2.dev` public-development URL is
   disabled, and no custom domain exposes the bucket. `signed-url-required`
   in `manifest.json` is only a metadata field: the handler and this field do
   not configure or verify Cloudflare public-access settings.

7. Do not run a live `/game-state` test until the separately tracked #158
   production-validation gate is complete and the operator has explicitly
   authorized the test. Then run exactly one synthetic or explicitly redacted
   test image; do not upload a real account screenshot until the handler
   follow-up and private-R2 behavior are verified.

### Mobile capture procedure

1. Open `/game-state` in the private `#roster-capture` channel.
2. Select one complete, uncropped OFFICERS card or a complete sort-view group.
3. Add a short note of at most 200 characters, for example
   `main roster, batch 01, 2026-12-06`.
4. Submit one file per `/game-state` invocation. Keep that file at or below 50 MiB;
   the 20-file and 100 MiB limits accumulate across all invocations in the
   UTC day, as counted by `_index.json`. The handler rejects a file that
   exceeds 50 MiB and rejects the invocation once the corresponding daily
   count or byte cap is exhausted. The command advertises images and short
   videos, but it does not currently enforce a MIME-type allowlist or
   media-duration limit. Videos are archive-only and cannot enter the
   roster-sync OCR workflow. `roster-sync.yml` accepts only PNG, JPEG, or
   WebP captures at or below 20 MiB; a 21–50 MiB image upload is indexed but
   is rejected later by the OCR reader. Verify the Discord attachment and size
   yourself before uploading.
5. Confirm the bot's follow-up shows the `automation-state` manifest link and
   R2 key. The key is a non-secret object identifier committed to public
   metadata; do not publish a signed URL or screenshot, or imply that the key
   itself grants public access.
6. Inspect metadata only in `automation-state`:

   - `_index.json` for the daily capture index;
   - `.lineage.json` beside the capture entry;
   - `manifest.json` for the R2 bucket/key, size, hash, and access policy.

The R2 object is private, but the dated metadata, lineage, manifest, commit
message, uploader identity, guild/channel identifiers, note, source URL, and
R2 key are committed to the public repository's `automation-state` branch.
The current Worker sends `uploader_handle`, and the handler prefers that
canonical field when writing lineage. `member_handle` and the numeric Discord
user ID are compatibility fallbacks for older or incomplete payloads. The
normal `/game-state` path forwards the current Discord username automatically;
there is no upload option that omits it. Use an intentionally public-safe
Discord username before enabling this workflow. Keep screenshots and real
account information out of Git, and use only public-safe, minimized metadata.

Real screenshots must not be added to Git, issue comments, PR descriptions,
or public chat. The repository `.gitignore` excludes the operator POC folders
`data/crew/poc-screenshots/` and `data/crew/ocr-poc/`.

### Human review boundary

No automatic OCR roster synchronization is implemented: `/game-state` uploads
metadata but does not dispatch `roster-sync.yml`. The roster-sync workflow is
a separate manual `workflow_dispatch` that fails closed unless POC, R2
authorization, capture-contract approval, capture-selection approval, and an
approved full `automation-state` metadata revision are present. It accepts the
account, capture batch, metadata revision, restore-history choice, merge mode,
and draft-PR option explicitly.

The workflow must never auto-merge. The operator must review names, levels,
rank, promotions, additions, removals, and low-confidence fields against the
original batch. Reject or edit any ambiguous PR and merge only after explicit
review.

### `/game-state` troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| “This command isn't enabled in this server.” | Guild not in `ALLOWED_GUILD_IDS` | Set the exact private guild ID; keep allowlists minimal |
| Command missing | Guild/global registration mismatch or propagation delay | Re-run guild-scoped registration for the private server and wait for global propagation if used |
| Upload or follow-up times out | Worker dispatch or `discord-command-handler.yml` failed | Inspect the workflow run and `wrangler tail`; do not retry until existing R2/metadata publication is checked |
| 50 MiB or daily 20-file/100 MiB cap | Handler rejected the attachment or batch | Split the upload; do not bypass a cap or retry the same ambiguous object blindly |
| R2 key reported with a timeout or uncertain PUT | Publication is ambiguous | Inspect R2 and `automation-state`; preserve the object if metadata is published and reconcile before cleanup |
| Manifest bucket mismatch | A same-day upload uses a different bucket | Keep the existing bucket for the day or perform an explicit, reviewed migration |
| A roster PR has low-confidence or missing capture references | OCR/R2 implementation contract is incomplete | Do not merge; resolve #88/#89 and verify the account/capture contract first |

For the full slash-command runbook and R2 maintenance details, see
[`discord/RUNBOOK.md`](../discord/RUNBOOK.md).

---

## Slash commands

### `discord/commands.json` — single source of truth

`discord/commands.json` is the canonical definition of every slash command
this bot exposes. The registration workflow and the command handler use this
file; **do not add or rename commands without updating it**.

Current commands:

| Command | Type | Description | Permission |
|---|---|---|---|
| `/redeem-status` | CHAT_INPUT (1) | Show the latest redemption run results | (all members) |
| `/trigger-redeem` | CHAT_INPUT (1) | Manually trigger the next gift redemption run | ADMINISTRATOR (`"8"`) |
| `/game-state` | CHAT_INPUT (1) | Upload an image or video with an optional note | ADMINISTRATOR default (`"8"`) |

`default_member_permissions: "8"` is Discord's bitmask for the
`ADMINISTRATOR` permission (bit 3, value 8). It is a default Discord command
permission that server administrators can override for roles or users; it is
not a runtime authorization check. Guild allowlisting, private channel
permissions, and trusted server administration remain the effective access
controls. See [Discord permission docs](https://discord.com/developers/docs/topics/permissions).

### Validator

```bash
node scripts/validate-discord-commands.ts
```

Exits 0 if every command satisfies Discord's CHAT_INPUT schema constraints
(name 1–32 chars matching `^[-_\p{L}\p{N}]+$`, description 1–100 chars,
valid `type`, string `default_member_permissions`). Exits 1 with errors on
stderr if validation fails. Runs automatically in CI as part of `npm test`.


### Registering slash commands — `discord-register-commands.yml`

Slash commands must be registered with Discord before they appear in the chat box.
Use the **Register Discord slash commands** workflow — a one-off, manually triggered
`workflow_dispatch` that reads `discord/commands.json` and calls Discord's bulk-overwrite
PUT endpoint.

#### How to run

1. Go to **Actions → Register Discord slash commands → Run workflow**.
2. Fill in the inputs:

   | Input | Required | Description |
   |---|---|---|
   | `guild_id` | No | Server (guild) ID for **instant** guild-scoped registration. Leave empty for **global** registration (~1 hour propagation to all servers). |
   | `dry_run` | No (default `false`) | Check to validate `discord/commands.json` and print what *would* be sent — without calling Discord. |

3. Click **Run workflow**.

#### What to expect

- The **Validate** step runs `scripts/validate-discord-commands.ts` first. If validation
  fails, the workflow aborts before touching Discord.
- The **Register** step does a `PUT` bulk-overwrite — this **replaces all existing
  commands** of the chosen scope (guild or global) with the contents of
  `discord/commands.json`.
- On success, the **job summary** shows the HTTP 200 response from Discord, including
  each registered command's assigned ID.

#### Verifying commands appeared

- **Discord client:** Open your server, type `/` in any channel — the registered
  commands should appear in the autocomplete popup within seconds (guild-scoped)
  or up to ~1 hour (global).
- **API:** `GET https://discord.com/api/v10/applications/{APP_ID}/guilds/{GUILD_ID}/commands`
  with your bot token should return the registered command list.

> **Tip:** Use `dry_run: true` first to confirm the payload is valid without side
> effects. Then re-run with `dry_run: false` to register.

> **Tip:** Prefer guild-scoped registration during development — it takes effect
> instantly and only affects one server. Switch to global once the commands are stable.

### Command routing (`discord-command-handler.yml`)

The Cloudflare Worker bridge dispatches `repository_dispatch` events with
`event_type: "discord-command"`. Workflow
`.github/workflows/discord-command-handler.yml` routes the payload to:

- `redeem-status` — reads live history from `docs/redeem-history.md` on
  `automation-state`
- `trigger-redeem` — starts `redeem.yml` and replies with the run ID + link
- `game-state` — uploads the attachment to the configured private R2 bucket
  and records metadata on `automation-state`
- any other command — replies with `Unknown command: <name>`

To add a new slash command end-to-end:

1. Add the command to `discord/commands.json`
2. Re-register commands (`discord-register-commands.yml`)
3. Add a new command case in `scripts/discord-handler.ts` and, if needed,
   configure the Worker dispatch and handler workflow.
4. Add/update tests (`tests/discord/commandsJson.test.ts`,
   `tests/scripts/discordHandler.test.ts`)

Discord interaction tokens are valid for ~15 minutes. Keep command follow-up
responses short and immediate (especially for `trigger-redeem`, which replies
as soon as the workflow run is started).
