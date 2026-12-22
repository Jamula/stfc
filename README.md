# stfc-gift-redeemer (`Jamula/stfc`)

An automation and player-companion toolkit for **Star Trek Fleet Command**
(`0.1.0` MVP baseline). Built for a mobile-first operator so daily web-store
gift claims, ephemeral community promo codes, crew and progression planning,
game-state capture, and token renewal do not depend on repetitive manual store
logins.

**Origin:** Created on `2026-01-14` for a mobile-first (iPhone) *Star Trek Fleet
Command* player to automate daily web-store gift claims and time-sensitive
community promo codes after an initial browser/iframe prototype hit cross-origin
isolation, evolving across four phases into the six-subsystem `0.1.0` MVP
platform below (see
[docs/ARCHITECTURE.md §0](docs/ARCHITECTURE.md#0-repository-origin--evolution)).

### What lives in this repository

| Subsystem | Paths | Purpose |
| --- | --- | --- |
| **Store gift & promo-code redeemer** | `src/`, `.github/workflows/redeem.yml` | Headless Node 26 TypeScript CLI targeting the STFC Web Store v2 API with truthful `Outcome` exit codes (`0` ok/partial, `1` infra error, `2` all tokens rejected), persisting run history and dead-code caches to the orphan `automation-state` branch. GitHub Actions requests a run every 10 minutes (best-effort schedule delivery, not a hard interval guarantee). |
| **Private token store & browser relay** | `pwa-token-api/`, `pwa-browser/`, [docs/STFC-TOKEN-PWA.md](docs/STFC-TOKEN-PWA.md) | Stores account JWTs in private Azure Blob Storage read via GitHub OIDC (`STFC_ACCOUNTS_FILE`), refreshed from an owner-only PWA tab backed by isolated Container Apps rather than long-lived GitHub secrets. |
| **Discord community monitor & digest** | `src/discord/`, `src/digest/`, `.github/workflows/discord-monitor.yml` | Operator-dispatched read-only scanner extracting candidate promo codes and classifying player tips/tricks into daily digests persisted on `automation-state`; manual-only until Azure OIDC is configured. |
| **Discord slash-command & capture bridge** | `worker/`, [`discord/RUNBOOK.md`](discord/RUNBOOK.md) | Cloudflare Worker and GitHub Actions bridge handling `/redeem-status`, `/trigger-redeem`, and `/game-state` media uploads to private R2 storage. |
| **Offline crew optimizer & RAG knowledge engine** | `src/crew/`, `data/crew/`, [docs/CREW-OPTIMIZER.md](docs/CREW-OPTIMIZER.md) | Zero-credential CLI (`skill:optimize-crew`, `skill:progression`, `skill:roster`), local MiniLM embedding RAG engine (`src/crew/knowledge.ts`), and read-only `!crew` queries over curated officer/task data and link-only community references ([docs/stfc-knowledge/README.md](docs/stfc-knowledge/README.md)). |
| **Operator web control panel** | `web/`, `api/`, [docs/SWA-SETUP.md](docs/SWA-SETUP.md) | Lit 3 + Vite dashboard and Azure Functions API on Azure Static Web Apps with two-layer operator/owner authentication. |

**Release status:** Current product version is **`0.1.0`** (see
[CHANGELOG.md](CHANGELOG.md); the earlier `v1.0.0` tag predates the 2026-11-08
reset to the `0.1.0` MVP baseline and is preserved as historical).

---

## Architecture overview

```mermaid
flowchart TB
  subgraph Triggers["Triggers & Operator Entrypoints"]
    Cron[("⏰ GitHub Actions Cron")]
    Slash[("⚡ Discord Slash Commands")]
    Chan[("💬 Curated Discord Channels")]
    CLI_In[("💻 Local Operator CLI")]
    Web_In[("🌐 Operator Browser / PWA")]
  end

  subgraph Compute["0.1.0 Product Runtimes"]
    Orch["Gift & Promo Redeemer<br/>src/skills/runAll.ts"]
    Mon["Discord Monitor & Digest<br/>src/discord/ + src/digest/"]
    Crew["Offline Crew Optimizer & RAG<br/>src/crew/"]
    CFW["Discord Interaction Bridge<br/>worker/ (Cloudflare Worker)"]
    SWA["Web Control Panel<br/>web/ (Lit 3) + api/ (Azure Functions)"]
    TokenAPI["Token API Container App<br/>pwa-token-api/"]
    Relay["Chromium Login Relay<br/>pwa-browser/ (internal ingress)"]
  end

  subgraph External["External & Persistence Planes"]
    STFC["STFC Web Store v2 API"]
    AutoState[("origin/automation-state<br/>history, digests, dead-code & streak state")]
    Blob[("Private Azure Blob<br/>accounts.json via OIDC")]
    R2[("Cloudflare R2<br/>/game-state media")]
  end

  Cron --> Orch
  CLI_In --> Orch
  CLI_In --> Mon
  CLI_In --> Crew
  Chan --> Mon
  Mon -->|new codes| AutoState
  Mon -->|!crew queries| Crew
  Slash --> CFW
  CFW -->|repository_dispatch| Orch
  CFW -->|/game-state dispatch| R2
  Orch -->|OIDC STFC_ACCOUNTS_FILE<br/>or recovery secret fallback| Blob
  Mon -->|OIDC STFC_ACCOUNTS_FILE| Blob
  Orch -->|GET/POST claims & codes| STFC
  Orch -->|worktree restore & push| AutoState
  Web_In --> SWA
  SWA -->|approved reads| AutoState
  SWA -->|owner-gated /api/token-session| TokenAPI
  TokenAPI -->|HTTPS internal relay| Relay
  Relay -->|email OTP sign-in| STFC
  TokenAPI -->|validate & ETag write| Blob
```

For full subsystem boundaries, sequence flows, operational verification limits,
and the proposed runtime/hosting consolidation direction (`#453`, `#455`), see
**[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** (especially
[§1.1 Runtime & cloud boundaries](docs/ARCHITECTURE.md#11-runtime--cloud-boundaries-current-010-vs-proposed-consolidation)).

---

## Versioning and release status

**Current STFC product version: `0.1.0`.** The root package is the product
version source of truth. We use Semantic Versioning and `vX.Y.Z` GitHub tags,
but keep `0.1.0` until the STFC MVP has verified end-to-end acceptance and
the owner explicitly approves a later product version. Subpackage and Node
runtime versions are independent. Historical `v1.0.0` and `v0.1.0` releases
are preserved; the later `v0.1.0` is the agreed current baseline.

See [product versioning and release policy](docs/VERSIONING.md),
[release history](CHANGELOG.md) and [contribution rules](CONTRIBUTING.md).
A documentation PR, green CI job or skipped deployment does not publish a
release or establish MVP acceptance.

---

## Quick start

1. **Configure the private account-token store.** Follow
   [docs/STFC-TOKEN-PWA.md](docs/STFC-TOKEN-PWA.md) to provision the owner-only
   PWA services, private Azure Blob container, and GitHub OIDC reader identity.
   `Discord monitor` cannot ingest until those external resources and settings
   exist. `Redeem gifts` may use its bounded legacy recovery fallback only while
   the six Azure variables are all absent; partial or invalid Azure
   configuration fails closed.
2. **Initialize the token store once.** Set the legacy `STFC_ACCOUNTS` secret
   temporarily, then manually dispatch **Migrate token store**. The workflow
   uploads it only if the canonical Blob does not already exist. Remove the
   legacy secret after confirming migration.
3. **Enable the `Redeem gifts` workflow** under the Actions tab. Scheduled
   delivery is best-effort; you can also trigger it manually.

> **Token expiry:** after the PWA is deployed and configured, sign in through
> its **STFC token update** tab to replace a token in the private store. The
> `refresh-token.yml` workflow no longer performs a provider login; **Migrate
> token store** is only the one-time migration path.

> **Local development:** run `npm run recover-auth` for the
> guided, identity-bound recovery. With a prepared local `.env`, you can also
> run the capture script directly:

   ```bash
   npm run capture-token
   ```

   The flow requires independently verifying the account identifier and writes
   only to a local `.env`; hosted token updates use the owner-only PWA.
   See [docs/SETUP.md](docs/SETUP.md) for local CLI instructions.

> **Optional Discord monitor:** to harvest promo codes and tips from configured
> STFC Discord channels, configure Azure OIDC and the allow-list, then manually
> dispatch the **`Discord monitor` workflow**. It has no automatic schedule. See
> [docs/DISCORD-BOT-SETUP.md](docs/DISCORD-BOT-SETUP.md) (and historical feature
> notes in [specs/001-discord-monitor/quickstart.md](specs/001-discord-monitor/quickstart.md)).

---

## How it works

The orchestrator talks to the official STFC web-store API at:

```
https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2
```

For each account it performs:

- `GET  /auth/me`             — verify the JWT is still valid and identify the player.
- `GET  /offers/gifts`        — list pending gifts (daily login, mail attachments, etc).
- `POST /offers/gifts/claim`  — claim each pending gift.
- `POST /redeem/claim`        — submit each promo code from `promo-codes.txt`.

The bearer token is sent in the `Authorization` header. The scheduled redeemer
can read the account list from private Azure Blob Storage using GitHub OIDC
(`STFC_ACCOUNTS_FILE`). The owner-only PWA is an unprovisioned hosted option for
updating that store after validating a real STFC login; local recovery is the
current zero-cost path for local CLI `.env` tokens only.

---

## Discord monitor (optional)

When Azure OIDC is configured, a manual `discord-monitor.yml` dispatch can:

- Ingest messages from a curated list of STFC Discord channels
- Extract candidate promo codes using pattern matching
- De-duplicate codes against `promo-codes.txt` and prior run history
- Feed new codes into the existing redeem orchestrator
- Classify non-code messages as "tips/tricks/hacks" vs chatter
- Produce a daily digest summarizing: codes attempted + outcomes, classified guidance, ingestion health

Discord slash-command interactions are handled separately by the Worker and
GitHub Actions bridge; see [`discord/RUNBOOK.md`](discord/RUNBOOK.md).

For bot creation, privileged-intent toggles, install URL, and token rotation,
see [docs/DISCORD-BOT-SETUP.md](docs/DISCORD-BOT-SETUP.md). This feature is
optional — the core redemption workflow runs independently without it.

## Discord slash commands

Discord slash commands are bridged by a Cloudflare Worker and handled by
GitHub Actions. See the [operator runbook](discord/RUNBOOK.md) for setup and
[`worker/README.md`](worker/README.md) for Worker details.

---

## Crew optimizer

Two local CLI skills help inspect crew readiness from `data/crew/` inputs without touching store credentials:

```bash
# Best crew for a task
npm run skill:optimize-crew -- --account main --task mining-g3 --top 3

# Progression recommendations
npm run skill:progression -- --account main
```

`skill:optimize-crew` writes ranked crews to `docs/crew/{account}-optimize.md`; `skill:progression` writes upgrade recommendations to `docs/crew/{account}-progression.md`.

A roster maintenance family (`skill:roster status|add|promote|rankup|validate`) keeps `data/crew/roster/{account}.yaml` up to date.

The CLI writes reports under `docs/crew/`; there is no automatic crew-report workflow in this repository. Read-only `!crew` commands are also supported through the Discord monitor.

Full operator guide: **[docs/CREW-OPTIMIZER.md](docs/CREW-OPTIMIZER.md)**.

---

## CLI skills & diagnostics

The scheduled redemption workflow runs:

```bash
npm run skill:run-all
```

which iterates every configured account (`STFC_ACCOUNTS_FILE` in hosted
workflows, or `STFC_ACCOUNTS` in local `.env` runs) through the full pipeline
(check auth → list gifts → claim gifts → redeem codes) and prints a per-account
summary with explicit outcome classification.

For local diagnostics you can run individual steps:

| Skill                       | Purpose                                                  |
| --------------------------- | -------------------------------------------------------- |
| `npm run skill:check-auth`  | Decode the JWT and confirm `/auth/me` accepts it.        |
| `npm run skill:list-gifts`  | List pending gifts without claiming them.                |
| `npm run skill:claim-gifts` | Claim pending gifts.                                     |
| `npm run skill:redeem-codes`| Submit every code in `promo-codes.txt`.                  |

For system design, deployment, and workflow details, see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Setup guides live in `docs/`,
`discord/`, and `worker/`.

---

## Multi-account support

The orchestrator accepts a JSON array from `STFC_ACCOUNTS` for local runs or
`STFC_ACCOUNTS_FILE` for hosted runs. The canonical hosted account-token source
for scheduled redemption and the manual Discord monitor is private Azure Blob
Storage through GitHub OIDC.
`redeem.yml` can use the legacy `STFC_ACCOUNTS` GitHub secret only while all six
Azure settings are absent or empty; partial or invalid Azure configuration
never falls back. `discord-monitor.yml` has no secret fallback. The same legacy
secret can seed the one-time migration, but it is not the canonical store:

```json
[
  {"name": "main",  "token": "<JWT-1>"},
  {"name": "alt",   "token": "<JWT-2>"},
  {"name": "farm",  "token": "<JWT-3>"}
]
```

The local capture utility opens a fresh browser context for each account.

---

## Promo codes and automation state

Maintain seed codes in `promo-codes.txt`. Scheduled runs merge them with
operational state on the `automation-state` branch; removing a code from the
seed does not remove its operational copy. Invalid or expired codes are cached
to avoid repeated API requests. Transient failures retry twice, with 1s and 2s
delays. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for merge, recovery,
and serialization behavior.

---

## Token expiry

Expired tokens are reported per account without stopping other accounts.
Interactive re-capture requires the identity-bound procedure in the setup guide.
`run-all` exits `2` when every account is expired and `1` for infrastructure errors.

---

## Notifications

By design this tool is **summary-only**: it does not send emails, push
notifications, or Discord webhooks. Everything you need is on the workflow run
page (Actions tab → Redeem gifts → latest run → job summary), plus automated
issue alerts when all tokens fail or a gift bundle degrades repeatedly.

If you want to be notified when a run fails, enable
*Settings → Notifications → Actions → Send notifications for failed workflows
only* in your personal GitHub settings.

---

## Local development

Node.js comes from `.nvmrc` (currently Node 26 LTS; `api/.nvmrc` uses Node 22 for
Azure Static Web Apps Functions). `npm test` strips TypeScript types without
checking them, so run both gates locally:

```bash
npm ci
npm --prefix api ci && npm --prefix web ci && npm --prefix pwa-token-api ci && npm --prefix pwa-browser ci && npm --prefix worker ci
npm test
npm run typecheck
```

The dashboard's Playwright test exercises real Chromium, including mobile and
keyboard navigation. Install it with `npm run playwright:install`; the PR gate
requires Chromium rather than skipping the browser test when it is missing.

For an opt-in local Aspire dashboard, install the .NET 10 SDK and run
`dotnet run --project dev/AppHost/AppHost.csproj` after `npm --prefix web ci`.
The host starts only the Vite frontend; it does not start the Functions API,
authenticate users, deploy anything, or redeem gifts. The Vite proxy still
expects a separately started local API on port 7071. Local OpenTelemetry
exports request counts and spans to the Aspire dashboard without request URLs,
headers, or bodies; it is disabled by default outside this host. This does not enable
production telemetry or populate the control panel's telemetry tab.

To run skills locally against your own account, copy your `STFC_ACCOUNTS` JSON
into a `.env` file in the repo root:

```
STFC_ACCOUNTS=[{"name":"main","token":"<JWT>"}]
```

then run e.g. `npm run skill:check-auth`. The `.env` file is gitignored and
must never be committed or read by automated agents.

---

## Contributing, security, sponsorship & license

- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md) for test-first bug
  fixes, test registration (`tests/index.test.ts`), cross-platform rules, and PR
  gates.
- **Security:** see [SECURITY.md](SECURITY.md) to report vulnerabilities
  privately via GitHub Security Advisories. Never paste live tokens, OTPs, or
  account data into issues or pull requests.
- **Sponsorship:** support ongoing maintenance via
  [GitHub Sponsors (@cyrusjamula)](https://github.com/sponsors/cyrusjamula) (configured in
  [`.github/FUNDING.yml`](.github/FUNDING.yml)).
- **License & notices:** original project code is licensed under the
  [Apache License 2.0](LICENSE) (`Copyright 2026 Jamula, Inc.`). See
  [NOTICE](NOTICE) for Apache-2.0 §4(d) attribution and trademark notices and
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the evidence-based
  third-party provenance inventory and unresolved items tracked under
  [#402](https://github.com/Jamula/stfc/issues/402). Third-party materials and
  linked external publisher and community references remain subject to their
  own license terms and attribution requirements.

---

## Disclaimer

Automating interactions with the STFC web store may be against the
**Scopely** / **Star Trek Fleet Command** Terms of Service. Use at your own
risk — you, the operator, assume all responsibility for any consequences,
including but not limited to account suspension. This project is provided
for educational purposes and is not affiliated with or endorsed by Scopely,
Digit Game Studios, CBS, or Paramount.

---

## Control panel

The operator dashboard lives in `web/` (frontend) and `api/` (Azure
Functions). See [docs/SWA-SETUP.md](docs/SWA-SETUP.md) for deployment and
operator setup.
