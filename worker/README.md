# stfc-discord-bridge — Cloudflare Worker

A stateless Cloudflare Worker that bridges Discord slash-command interactions
to GitHub Actions via `repository_dispatch`. It contains no capture or command
business logic: it verifies the Ed25519 signature, validates the interaction
envelope, defers the response, and fires the dispatch. Command handling runs in
GitHub Actions. A confirmed 4xx dispatch rejection updates the original Discord
interaction. A timeout, network exception, or 5xx response writes an explicit
unconfirmed-status marker through the interaction webhook. If the handler later
completes, it detects that marker and sends its result as a separate message
instead of overwriting the warning.

## How it works

```
Discord user types /redeem-status
        │
        ▼
Discord API  ──POST──►  Cloudflare Worker (this)
                                │
                    1. Verify Ed25519 signature
                    2. Respond {type:5} in <3s   ──►  Discord: "Bot is thinking..."
                    3. ctx.waitUntil(GH dispatch)
                                │
                rejected 4xx → PATCH original interaction
                ambiguous failure → marker on original response
                handler result → separate follow-up after marker
                                │
                                ▼
                    GitHub Actions (repository_dispatch: discord-command)
                                │
                    Handler workflow does the work
                                │
                                ▼
                    PATCH /webhooks/{app_id}/{token}/messages/@original
                                │
                                ▼
                    Discord: final reply appears
```

## Secrets

Three Worker bindings are required. Set the secrets with wrangler — **never** commit values to source:

```bash
# Ed25519 hex public key from Discord Developer Portal > your app > General Information
wrangler secret put DISCORD_PUBLIC_KEY

# GitHub PAT with fine-grained permissions: contents:write
# (metadata:read is automatically enforced by GitHub for fine-grained PATs)
# (or classic PAT with `repo` scope)
wrangler secret put GH_DISPATCH_TOKEN

# REQUIRED for /game-state: comma-separated guild snowflakes allowed to use the command.
# Fail-closed: if unset or empty, /game-state responds with an ephemeral error in every server.
# To find a Guild ID: Discord > Server Settings > Widget > Server ID
# Example: "123456789012345678" or "123456789012345678,987654321098765432" for multiple guilds.
wrangler secret put ALLOWED_GUILD_IDS
```

The non-secret `GH_REPO` variable (`Jamula/stfc`) is already set in `wrangler.toml`.

The GitHub Actions handler also needs the same guild allowlist and R2 repository
secrets:

```bash
gh secret set ALLOWED_GUILD_IDS --repo Jamula/stfc
gh secret set CLOUDFLARE_ACCOUNT_ID --repo Jamula/stfc
gh secret set CLOUDFLARE_R2_ACCESS_KEY_ID --repo Jamula/stfc
gh secret set CLOUDFLARE_R2_SECRET_ACCESS_KEY --repo Jamula/stfc
```

The manual authorized roster-sync workflow uses a separate read-credential
set; configure it only after the #158 R2 authorization gate is complete:

```bash
gh secret set STFC_R2_ENDPOINT --repo Jamula/stfc
gh secret set STFC_R2_ACCESS_KEY_ID --repo Jamula/stfc
gh secret set STFC_R2_SECRET_ACCESS_KEY --repo Jamula/stfc
```

`STFC_R2_ENDPOINT` must be an absolute HTTPS R2 endpoint without embedded
credentials. These `STFC_R2_*` secrets are read/download credentials for
`roster-sync.yml`; they are separate from the `CLOUDFLARE_*` upload
credentials used by the `/game-state` Discord handler. The workflow fails
closed if the read credentials are missing. `STFC_GAME_STATE_R2_BUCKET` is
optional and defaults to `stfc-game-state`; set it only to override the bucket.

Provision the R2 bucket as `stfc-game-state` with Cloudflare's automatic region
placement. Game-state objects are private; committed manifests record
`access: "signed-url-required"` and `retention: "owner-decision-pending"`. That field
is metadata, not R2 configuration: explicitly disable public bucket access,
the `r2.dev` development URL, and custom domains in the Cloudflare dashboard
before live uploads.

## Deploy

```bash
cd worker
npm install

# First deploy — wrangler provisions the Worker and sets the route
wrangler deploy

# Set secrets (prompted for value; nothing echoed to terminal)
wrangler secret put DISCORD_PUBLIC_KEY
wrangler secret put GH_DISPATCH_TOKEN
wrangler secret put ALLOWED_GUILD_IDS
```

After deploy, copy the Worker URL (`https://stfc-discord-bridge.<your-subdomain>.workers.dev`) and paste it into:

**Discord Developer Portal → your app → General Information → Interactions Endpoint URL**

Discord will immediately send a PING (type 1) to verify the endpoint. The Worker responds with PONG (type 1) and Discord marks the URL valid.

## Local development

```bash
cd worker
wrangler dev     # starts local dev server with hot reload
```

For local dev, create a `.dev.vars` file (gitignored) with your secrets:

```
DISCORD_PUBLIC_KEY=<your-hex-public-key>
GH_DISPATCH_TOKEN=<your-github-pat>
GH_REPO=Jamula/stfc
```

## Deployment

This Worker is automatically deployed to Cloudflare via GitHub Actions when `worker/**` files change on the `main` branch.

**Automatic deployment:**
- Trigger: `git push` to `main` with changes to `worker/` (or the workflow itself)
- Checks: `npm test` and `npm run typecheck` run first — code that fails tests does not deploy
- Action: `wrangler deploy` is invoked from `.github/workflows/deploy-cloudflare-worker.yml`

**Manual redeploy:**
- GitHub → Actions tab → **Deploy Cloudflare Worker** → **Run workflow**

**Required secrets (set once per repo, persists):**
- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with **Workers Scripts:Edit** permission (create at https://dash.cloudflare.com/profile/api-tokens)
- `CLOUDFLARE_ACCOUNT_ID` — Your Cloudflare account ID (find at https://dash.cloudflare.com — bottom-left sidebar)

Set both from your local terminal using `gh`:
```bash
gh secret set CLOUDFLARE_API_TOKEN --repo Jamula/stfc
gh secret set CLOUDFLARE_ACCOUNT_ID --repo Jamula/stfc
```

**After deploy:**
- Open the workflow run in GitHub Actions
- Scroll to **Deploy Cloudflare Worker** job → final step
- Copy the deployed URL from the job summary
- Paste it into [Discord Developer Portal](https://discord.com/developers/applications) → Your Application → **General Information** → **Interactions Endpoint URL**
- Discord will verify the endpoint immediately (PING/PONG handshake)

## Tests

```bash
cd worker
npm test          # runs the Worker Vitest suite
npm run typecheck # tsc --noEmit
```

Tests cover:
- PING → PONG (type 1)
- Missing signature/timestamp headers → 401
- Stale timestamp (>5 min skew) → 401
- Corrupted Ed25519 signature → 401
- APPLICATION_COMMAND (type 2) → deferred type 5 + correct GH dispatch payload
- Confirmed GH 4xx rejections → original interaction updated with bounded 404 retry
- Ambiguous GH 5xx failures and exceptions → durable interaction marker posted
- Dispatch and Discord reporting requests use bounded deadlines
- `/game-state` allowlist, CDN attachment, note, and payload validation
- Unknown interaction type → 400

## Environment

| Binding | Type | Value |
|---|---|---|
| `DISCORD_PUBLIC_KEY` | Secret | Ed25519 hex public key from Developer Portal |
| `GH_DISPATCH_TOKEN` | Secret | GitHub PAT (contents:write; metadata:read auto-enforced) |
| `ALLOWED_GUILD_IDS` | Secret | Comma-separated guild snowflakes allowed to use `/game-state`. Fail-closed: unset = deny all. |
| `GH_REPO` | Var | `Jamula/stfc` |

## Related issues

- **#143** — Epic: Discord slash command infrastructure
- **#146** — This Worker (code only)
- **#147** — GH Actions handler workflow that processes the dispatch
- **#148** — Deploy workflow
- **#149** — Operator runbook
