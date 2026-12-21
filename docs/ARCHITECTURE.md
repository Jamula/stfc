# System Architecture

> Single-source-of-truth overview of how the STFC product suite (`0.1.0` MVP
> six-subsystem baseline) works end-to-end. Reading order: top-down — start with
> repository origin and the topology map, drill into the subsystem you care
> about, and follow the cross-references for per-subsystem detail.

---

## 0. Repository origin & evolution

Created on **`2026-01-14`** for a mobile-first (iPhone) *Star Trek Fleet
Command* player to automate daily web-store gift claims and time-sensitive
community promo codes after an initial browser/iframe prototype hit
cross-origin isolation against Scopely's hosted web store.

From that initial workaround, the repository evolved through four phases into a
six-subsystem **`0.1.0` MVP** automation and companion platform:

1. **Phase 1 — Headless Web Store v2 CLI (`src/`):** Node 26 + TypeScript CLI
   talking directly to Scopely's Web Store v2 API with permissive Zod schemas,
   explicit `Outcome` classification, and truthful exit codes (`0` ok/partial,
   `1` infrastructure error, `2` all tokens rejected), scheduled via GitHub
   Actions (`redeem.yml`).
2. **Phase 2 — Private Token Lifecycle & Community Signal Ingestion (`pwa-token-api/`, `pwa-browser/`, `src/discord/`, `src/digest/`):**
   GitHub OIDC + private Azure Blob account-token storage (`STFC_ACCOUNTS_FILE`)
   with owner-only Container Apps browser/OTP token refresh (`pwa-token-api/`,
   `pwa-browser/`), paired with read-only Discord REST promo/tip ingestion
   (`src/discord/`, `src/digest/`) and runtime state isolated onto the orphan
   `automation-state` branch.
3. **Phase 3 — Offline Crew Intelligence & Discord Bridge (`src/crew/`, `worker/`):**
   Deterministic offline Crew Optimizer and local MiniLM embedding RAG engine
   (`src/crew/`), plus an Ed25519-verified Cloudflare Worker and private R2
   game-state capture bridge (`worker/`).
4. **Phase 4 — Operator Dashboard & CI Hardening (`web/`, `api/`, `.github/workflows/`):**
   Lit 3 + Vite Azure Static Web Apps operator dashboard and Azure Functions v4
   API (`web/`, `api/`) with two-layer operator/owner authentication,
   correlation-ID workflow telemetry, and repository hygiene/contract gates.

---

## 1. Topology at a glance

```mermaid
flowchart LR
  subgraph Triggers
    Cron[("⏰ GitHub Actions cron")]
    Manual[("manual workflow dispatch")]
    Push[("git push / PR")]
    Discord[("💬 Discord channel")]
    Interaction[("⚡ Discord interaction")]
    HTTP[("🌐 SWA HTTP request")]
  end

  subgraph Subsystems
    Redeemer["Gift Redeemer<br/>src/skills/runAll.ts"]
    Monitor["Discord Monitor<br/>src/discord/"]
    Crew["Crew Optimizer<br/>src/crew/"]
    Worker["Interaction Bridge<br/>worker/"]
    SWA["Web Panel<br/>api/ + web/"]
    CI["CI/CD<br/>.github/workflows/"]
  end

  subgraph State
    Repo[("Git repo state<br/>promo-codes.txt, data/, docs/")]
    TokenStore[("Private Azure Blob<br/>accounts.json")]
    Azure[("Azure SWA + Functions")]
  end

  Cron --> Redeemer
  Manual --> Monitor
  Push --> CI
  Discord --> Monitor
  Interaction --> Worker
  Worker -->|repository_dispatch| CI
  Monitor -->|new codes| Repo
  Monitor -->|!crew dispatch| Crew
  Redeemer -->|OIDC read| TokenStore
  Monitor -->|OIDC read| TokenStore
  Redeemer -->|appends redeem-history| Repo
  Push --> SWA
  HTTP --> Azure
  Azure --> SWA
  SWA -. "future owner-approved deployment" .-> TokenAPI["Token API Container App"]
  TokenAPI -. "ETag update when provisioned" .-> TokenStore
  TokenAPI -. "private relay when provisioned" .-> BrowserRelay["Chromium relay Container App"]
  SWA -->|approved data reads| Repo
  CI --> Repo
```

| Subsystem | Lives in | Triggered by | Owns |
|---|---|---|---|
| **Gift Redeemer** | `src/skills/runAll.ts`, `src/api/`, `src/lib/` | `redeem.yml` (`*/10 * * * *`) | STFC web-store API claims, exit-code semantics, `automation-state` history/cache updates |
| **Token Store & Browser Relay** | `pwa-token-api/`, `pwa-browser/` | Future authenticated SWA gateway (`/api/token-session/*`); local `.env` recovery with `npm run recover-auth` today | ETag-conditioned Azure Blob `accounts.json` updates, live gift-endpoint validation, isolated Playwright login/OTP relay; no Azure resource is currently provisioned |
| **Discord Monitor** | `src/discord/`, `src/digest/` | Manual `discord-monitor.yml` until Azure OIDC is configured | Configured-channel ingest, promo codes, digests, `!crew` commands |
| **Crew Optimizer & RAG** | `src/crew/`, `src/skills/` | Local CLI and Discord monitor | Roster, optimization scoring, progression, local embedding RAG |
| **Roster Screenshot Sync** | `src/crew/ocr.ts`, `src/crew/r2Capture.ts`, `src/skills/rosterSync.ts` | Manual `roster-sync.yml` | R2-backed OCR extraction, roster diff/overwrite, and draft-only PR creation |
| **Discord Interaction Bridge** | `worker/`, `scripts/discord-handler.ts`, `discord/` | Discord interactions → `repository_dispatch` | Signature verification, slash-command handling, R2 game-state uploads |
| **Web Control Panel** | `api/`, `web/`, `shared/contracts/` | Azure SWA HTTPS requests | Authenticated operator dashboard |
| **CI/CD** | `.github/workflows/`, `scripts/` | Git events, schedules, manual dispatch | Tests, typecheck, deploy, release, hygiene gates |

### 1.1 Runtime & cloud boundaries (current `0.1.0` vs. proposed consolidation)

The `0.1.0` repository baseline contains six deployable runtime surfaces across
GitHub Actions, Azure, and Cloudflare, using the orphan `automation-state` Git
branch as its mutable operational store. The `2026-12-11` TCO audit found the
SWA, Blob, and Container App surfaces unprovisioned; local token recovery for
the CLI is the active zero-cost path, but it does not update a hosted token
source. Candidate simplification work tracked under `#453`
(read-only companion MCP server) and `#455` (hosting/CI/token-service TCO
consolidation) evaluates collapsing those boundaries into a single edge or
`.NET LTS` host with managed state — **proposed roadmap architecture only, not
an active or implied migration** until separately authorized:

```mermaid
flowchart TB
  subgraph Current["Current 0.1.0 Baseline (2 Scheduled Workflows, Azure Optional/Unprovisioned)"]
    GHA["GitHub Actions Cron + Dispatch<br/>(redeem, manual monitor, command-handler)"]
    GitDB[("origin/automation-state<br/>Linked-Worktree Git State")]
    SWA_C["Azure Static Web Apps + Functions<br/>(web/ Lit SPA + api/ Node 22)"]
    CA1["Azure Container App<br/>pwa-token-api/"]
    CA2["Azure Container App<br/>pwa-browser/ (internal Playwright)"]
    Blob_C[("Private Azure Blob<br/>accounts.json (OIDC / ETag)")]
    CFW_C["Cloudflare Worker<br/>worker/ (Ed25519 bridge)"]
    R2_C[("Cloudflare R2<br/>stfc-game-state")]

    GHA -->|restore & bounded-retry push| GitDB
    GHA -. "future OIDC read or current legacy fallback" .-> Blob_C
    SWA_C -->|cached GitHub reads| GitDB
    SWA_C -. "future owner-approved proxy" .-> CA1
    CA1 -. "future internal HTTPS" .-> CA2
    CA1 -. "future validated ETag write" .-> Blob_C
    CFW_C -->|repository_dispatch| GHA
    GHA -->|/game-state upload| R2_C
  end

  subgraph Target["Proposed Target Consolidation (#453, #455 — Evaluation Only)"]
    Host["Consolidated Runtime<br/>(Cloudflare Worker/Cron OR .NET LTS Aspire Host)"]
    StateDB[("Managed Structured State & Secrets<br/>(Cloudflare D1/KV OR Azure Table + Key Vault)")]
    ObjStore[("Cloudflare R2<br/>(Screenshots & Media)")]
    MCP["Authenticated Read-Only MCP Surface (#453)<br/>(ChatGPT / Copilot Companion)"]
    Vision["Managed Multimodal Vision API (#416)<br/>(Structured Roster Extraction)"]

    Host -->|transactional reads/writes| StateDB
    Host -->|media storage| ObjStore
    Host -->|screenshot parsing| Vision
    MCP -->|authorized read-only tools| StateDB
  end
```

| Boundary concern | Current `0.1.0` baseline | Proposed consolidation target (`#453`, `#455`) |
|---|---|---|
| **Compute runtimes** | Active GitHub Actions (Node 26) + Cloudflare Worker; repository-defined Azure Functions (Node 22), Lit/Vite SWA, and 2 Container Apps are not currently provisioned | Single primary compute plane (Cloudflare Workers/Cron **or** `.NET LTS` Aspire service) |
| **Operational state** | Orphan `automation-state` branch via detached worktrees + `queue: max` serialization | Managed database/KV (Cloudflare D1/KV or Azure Table Storage) without Git push races |
| **Account token storage** | Legacy GitHub secret recovery fallback + local owner capture today; Azure Blob/OIDC and 2 Container Apps are preserved as an unprovisioned future path | Secret Vault / KV with serverless browser rendering or guided local `npm run recover-auth` |
| **Discord slash commands** | Worker Ed25519 verify → `repository_dispatch` → queued Actions runner | Direct sub-second execution in the edge/service host |
| **Operator companion UI** | Custom SWA Lit tabs (`web/`) reading committed artifacts | Read-only MCP server (`#453`) consumed directly from ChatGPT / GitHub Copilot + optional thin web view |

Detailed service-by-service TCO telemetry, published free-tier/overage rates,
sensitivity bounds, alert thresholds, and Phase A vs. Phase B consolidation
tradeoffs live in [`docs/TCO-AND-CONSOLIDATION.md`](TCO-AND-CONSOLIDATION.md).

---

## 2. Repository layout

Only the meaningful top-level directories. Per-subsystem detail lives in §3.

```
.
├── src/                       # All TypeScript runtime code
│   ├── cli.ts                 # Single entrypoint (process.exit only here)
│   ├── api/                   # STFC web-store HTTP client + Zod schemas
│   ├── crew/                  # Crew optimizer domain (officers, roster, tasks)
│   ├── digest/                # Discord digest writers
│   ├── discord/               # Bot client, classifier, parser, state
│   ├── lib/                   # Cross-cutting helpers (accounts, jwt, logger, outcomes)
│   └── skills/                # Top-level "verbs" dispatched from cli.ts
│
├── api/                       # Azure Functions for the web control panel
│   ├── _lib/github-raw.ts     # GitHub data access
│   └── src/_lib/{auth,respond}.ts  # SWA principal auth + JSON response helpers
│
├── web/                       # Vite + Lit 3 SPA shell
│   ├── src/{app.ts,main.ts,components/}
│   ├── bundle-budget.json     # 81 920 B (80 KiB) gzipped JS budget
│   └── vite.config.ts
│
├── shared/contracts/          # AUTO-GENERATED TS types from JSON Schema
│                              # (run `npm run build:contracts`; drift-checked by `check:contracts`)
│
├── tests/                     # node:test suite (run via tsx)
├── scripts/
│   ├── pre-commit.ts          # simple-git-hooks pre-commit (runs npm test)
│   ├── pre-push.ts            # pre-push checks
│   └── ci/{check-api-auth,check-bundle-budget,check-contracts-types}.ts
│
├── data/                      # Seeds on main; live runtime state on automation-state
│   ├── crew/                  # officers.json, roster/, tasks/, knowledge-embeddings.json
│   └── discord/               # Command channel template + game-state placeholder (cursors/digests live on automation-state)
│
├── pwa-token-api/             # Container App API writing ETag-conditioned tokens to private Azure Blob Storage
├── pwa-browser/               # Isolated headless Playwright Container App relay for STFC login/OTP capture
│
├── config/                    # Static config consumed by skills
│   ├── classifier-model.json
│   └── discord-allowlist.json
│
├── promo-codes.txt            # Human seed; operational union is on automation-state
├── docs/                      # User & operator docs (THIS file + per-subsystem)
├── specs/                     # Feature specs and contract references
├── .github/
│   ├── copilot-instructions.md # Repository-wide coding guidance
│   └── workflows/             # GitHub Actions workflows
├── discord/                   # Slash-command manifest (commands.json) + operator runbook
├── worker/                    # Cloudflare Worker for Discord interactions
├── staticwebapp.config.json   # SWA route + role + CSP config
└── package.json               # CLI scripts and root dependencies (`0.1.0` baseline)
```

---

## 3. Subsystem deep-dives

### 3.1 Gift Redeemer — `src/skills/runAll.ts`

The original product. Headless TS CLI that redeems STFC web-store gifts and
promo codes per account on a cron.

**Entrypoint.** Single `src/cli.ts` dispatcher — the ONLY file that calls
`process.exit`. Loads accounts, builds a summary writer, picks a skill by
`argv[2]`, and surfaces infra failures as exit code 1.

```
cli.ts → skills/runAll.ts → for each account: api/endpoints.ts → STFC store
                          → lib/outcomes.ts (classifies each result)
                          → lib/summary.ts (markdown summary for GH UI)
```

**Exit-code contract** (`src/skills/runAll.ts:891-899`):

| Code | Meaning |
|---|---|
| **0** | One or more accounts succeeded — or partial success per account. Per-account outcomes (`CODE_USED`, `ALREADY_CLAIMED`, etc.) do **not** fail the workflow. |
| **1** | Infrastructure error (malformed account-store data, schema mismatch, uncaught crash). `report.errors.length > 0`. |
| **2** | All accounts have `TOKEN_EXPIRED`. Refresh hosted tokens through the owner-only **STFC token update** PWA (`docs/STFC-TOKEN-PWA.md`), or re-capture local `.env` tokens with the local visible-browser flow. |

**Auth flow.** The private Azure Blob `accounts.json` contains the JSON array
of `{name, token}` records. Scheduled workflows use GitHub OIDC and a
read-only Blob identity, passing the downloaded file via `STFC_ACCOUNTS_FILE`
(the legacy `STFC_ACCOUNTS` GitHub secret is retained only for one-time Blob
migration via `refresh-token.yml` or unconfigured recovery fallback; local CLI
runs read `STFC_ACCOUNTS` from `.env`). The owner-only PWA writes through the authenticated
Functions gateway to a separate token API identity using ETag-conditioned
updates. Each `token` is a JWT against the Scopely store API. `src/lib/jwt.ts`
decodes + describes expiry; expired tokens become `TOKEN_EXPIRED` outcomes
(non-fatal per-account).

**Promo-code source.** Humans maintain `promo-codes.txt` on `main`; scheduled
jobs consume and persist its operational union on `automation-state`. Before
both redeem and Discord-monitor runs, `scripts/merge-promo-codes.ts` starts
from the operational `automation-state` file, keys codes by the
comment-stripped `trim().toUpperCase()` token, collapses duplicate normalized
lines within each input, preserves the `automation-state` line on cross-input
duplicates, and appends only `main`-exclusive seed codes beneath
`# --- seeded from main@<sha> ---`. This contract is additive: deleting or
editing a code on `main` does not rewrite or delete the operational line. The
case-sensitive dead-cache lookup is a separate deferred concern.

**Idempotency.** Each promo code attempt is independent; outcomes
(`OK`, `CODE_USED`, `CODE_INVALID`, `RATE_LIMITED`, `TOKEN_EXPIRED`, etc.)
are classified by `src/lib/outcomes.ts`. Re-runs are safe.

**Scheduled by.** `.github/workflows/redeem.yml` — `*/10 * * * *` (every 10
min, 144 runs/day). It restores live history, dead-code cache, degraded-gift
streak state, and promo codes from `automation-state`, then commits changed
state there via `GITHUB_TOKEN`.
The protected `main` tip is never the automation push target.

**Ambiguous gift claims.** `data/redeem-degraded-state.json` stores per-account
(hashed account name) and bundle-ID transient streaks. After three consecutive
transient claim failures, the claim is deferred for 24 hours; one claim is
attempted on the first scheduled run at or after the deadline. Another
transient failure starts a new 24-hour delay. Successful and definitively
benign recovery outcomes clear the streak. Explicitly negative
claimability flags are skips (`NOT_CLAIMABLE`) but do
not erase unresolved transient streaks or close #511; they do not reclassify
an ambiguous HTTP 500 response. Negative claimability checks take
precedence over conflicting benign flags so ambiguous conflicting evidence
fails closed and cannot erase unresolved streak state. Pure
`NOT_CLAIMABLE` results are benign when no failure history exists; a gift with
retained failure history remains degraded in logs and summaries without being
misreported as a new `TRANSIENT` observation. Deferred claims remain
`TRANSIENT` in the logs and step
summary, keeping the account degraded and the existing repeated-failure alert
open. An unresolved streak also remains degraded when its gift is omitted from
the latest list. State is migrated from versions 1 and 2 before claims proceed. Missing
state is initialized; unreadable or unwritable state is surfaced as an
infrastructure error and prevents gift claim POSTs rather than risking
untracked retries. Omitted gifts retain their streak and cooldown state rather
than treating omission as recovery. Claimability is explicit for both boolean
and 0/1 API flags: `false`/`0` is never sent as a claim POST. Claim POSTs are
never replayed within one run.
Server-error diagnostics include only complete, parseable JSON bodies after
recursive redaction. A diagnostic body that exceeds the 500-character cap,
cannot be parsed as JSON, or cannot be read within the one-second diagnostic
deadline is omitted while the HTTP status, method, path, degraded outcome,
and error classification remain visible.

**Loyalty Chest evidence boundary.** The persisted
`automation-state` snapshot shows four known 7-Day/30-Day bundle streaks:
594507174 (7-Day, 10), 890510351 (7-Day, 6), 1292135608 (30-Day, 10), and
2038800365 (30-Day, 106). `docs/redeem-history.md` records a 7-Day Loyalty
Chest claim on 2026-11-10 and again on 2026-12-03, while it does not record a
30-Day claim in the inspected history. This proves only that a 7-Day chest
was claimable for the account on those historical runs. It does not prove the
cause of a later HTTP 500 or establish 30-Day claimability. The scheduled
redeem run at https://github.com/Jamula/stfc/actions/runs/48636269230 completed
an authenticated gift-list request on 2026-12-10: the 7-Day and 30-Day
Loyalty Chest entries were classified `NOT_CLAIMABLE`, no claim POST was
attempted, the account remained degraded, and the persisted streaks and
open health alert were retained. That run used the legacy token-source
fallback, so it is not evidence that the canonical Azure token-store path is
configured; that production acceptance remains tracked by #452. Negative
`is_claimable` fields in the synthetic
`tests/fixtures/loyalty-chests-gated-simulated.json` fixture must skip claim
POSTs, but a 500 response without those fields remains `TRANSIENT` and
preserves the independent #511 health signal (which superseded closed alert
#399 after the state persisted). Giftability flags remain diagnostic only:
their meaning for claim eligibility has not been established by live evidence.

### 3.2 Discord Monitor — `src/discord/`

Read-only Discord bot that ingests promo codes from operator-curated
channels and routes `!crew` chat commands to the crew optimizer.

**Modules** (each file ≤ 430 LoC):

| File | Role |
|---|---|
| `client.ts` | Low-level Discord REST client (auth, rate-limit retry, errors) |
| `ingest.ts` | Per-channel pager — pages `/channels/{id}/messages?after=<cursor>` ≤ 5 pages/run, advances cursor in memory, orchestrator flushes |
| `classifier.ts` | Heuristic + keyword classifier — promo code vs noise |
| `extractor.ts` | Pulls the literal code substring from a matched message |
| `dedup.ts` | Hash-based dedup against `data/discord/` state |
| `moderation.ts` | Stoplist + suspicious-pattern filter |
| `stoplist.ts` | Operator-managed deny list |
| `state.ts` | Per-channel cursor + cooldown persistence |
| `schemas.ts` | Zod schemas (DiscordMessage, RunHealth, IngestionCursorMap, …) |
| `cooldown.ts` | Channel/user rolling-window rate limit |
| `crewCommandParser.ts` | `!crew` command parser + dispatch (see below) |

**Ingest contract.** `specs/003-discord-oauth/data-model.md` is the
authoritative source. On error:

- **401** → re-throw `DiscordAuthError` (orchestrator records `auth_failed`,
  redeemer still runs).
- **403/404** → channel marked errored, others continue, remediation string
  surfaced in `RunHealth.channelsErrored[]`.
- **429** → bounded retry in client (≤ 3×), else channel-errored.
- **5xx** → `DiscordTransientError`, one retry already taken in client.

**`!crew` message commands** (`src/discord/crewCommandParser.ts`):

- Prefix: `!crew`
- Rate limit: **10/min per channel, 5/min per user** (`CHANNEL_LIMIT` /
  `USER_LIMIT` constants; rolling 60-second window via `pruneWindow`).
- Allowlist class + rate-limit class + parser are unit-testable in
  isolation.
- Read-only crew queries are routed to the crew skills; see §3.3 and
  `docs/CREW-OPTIMIZER.md`.

**Secret.** `DISCORD_BOT_TOKEN` is a GitHub Actions secret, **CI-only**.
Codespaces cannot read it (the Codespaces-injected `GITHUB_TOKEN` lacks
repository-secret read scope). Local development uses fixtures + mocked
HTTP — never the real bot token.

**Dispatched by.** `discord-monitor.yml` remains manual-only until the owner
configures the canonical Azure OIDC token store. It still joins the shared
concurrency group `stfc-gift-redeemer`, which serializes workflows that write
`promo-codes.txt`, `data/`, or `docs/redeem-history.md` on `automation-state`.

### 3.3 Crew Optimizer — `src/crew/`

In-game crew assembly optimizer. Computes the highest-scoring 3-officer
crew (captain + 2 bridge + below-deck) for a given task definition, given
a roster.

**Domain model:**

| Concept | File | Notes |
|---|---|---|
| Officers | `data/crew/officers.json` (loaded by `database.ts`) | Master officer list with tags, factions, abilities |
| Roster | `data/crew/roster/` (per-account) | Owned officers + levels |
| Tasks | `data/crew/tasks/` | Task definitions: tag weights, synergy bonus, slot constraints |
| Optimizer | `src/crew/optimizer.ts` (325 LoC) | Scoring + slot allocation |
| Progression | `src/crew/progression.ts` | Level-up planning |
| Staleness | `src/crew/staleness.ts` | Detects when roster needs re-export |
| Diff | `src/crew/diff.ts` | Roster delta reporting |

**Authoritative spec.** `specs/004-crew-optimizer/` (`spec.md`,
`plan.md`, `data-model.md`, `tasks.md`).

**`!crew` Discord handlers.** Read-only message commands route through
`src/discord/crewCommandParser.ts` and `src/skills/crewSkillSupport.ts`.

**Knowledge retrieval** uses the committed `data/crew/knowledge-embeddings.json`
artifact, rebuilt by `knowledge-rebuild.yml` when its source files change.

**Per-account outputs.** Run the optimizer or progression CLI locally to
generate reports under `docs/crew/`; no workflow regenerates these reports.

**Detailed runbook.** `docs/CREW-OPTIMIZER.md`.

### 3.4 Web Control Panel — `api/` + `web/` + `shared/contracts/`

The operator dashboard is an authenticated Lit + Vite SPA backed by
Azure Static Web Apps + Functions.

**Topology:**

```
Browser → Azure SWA edge → /api/* → Linked Azure Function (api/)
                       → /*    → Static asset (web/dist/)
```

**Two-gate authentication** — defence-in-depth model
(`api/src/_lib/auth.ts:1-12`):

1. **SWA edge gate** — `staticwebapp.config.json` requires the
   `stfc_operator` role on every protected route. Edge rejects with the
   CSP-safe 403 page if absent.
2. **Function-side allowlist re-check** — every handler MUST call
   `requireAllowedUser(req)` or `requireOwner(req)` as its first
   non-trivial statement. The principal is decoded from the
   `X-MS-CLIENT-PRINCIPAL` base64 JSON header
   (`api/src/_lib/auth.ts:62-77`), validated for shape, and checked
   against the `STFC_ALLOWED_USERS` env var (comma-separated GitHub
   logins).

   - `requireOwner` re-validates against the allowlist even when given a
     pre-parsed Principal (`auth.ts:115-138`), preventing a synthetic
     principal from bypassing the gate.
   - `requireRole(req, role)` is deliberately **not** accepted by the
     grep gate — forces username allowlist or owner re-check.

**CI gate.** `scripts/ci/check-api-auth.ts` walks `api/src/**.ts`
(excluding `_lib`, `dist`, `node_modules`) and asserts every HTTP handler
calls `requireAllowedUser`/`requireOwner` as its first non-trivial
statement. Opt-out via
`// @auth-anonymous-justification: <reason>`.

**Frontend.** `web/src/app.ts` is the Lit 3 root that hash-routes between
the dashboard sections; each section is implemented as a custom element.

**STFC token update PWA.** The owner-only tab opens a short-lived sign-in
session in a separate self-hosted Chromium relay. The relay has no Blob
identity; the token API validates the captured token against the
non-destructive `/offers/gifts?available=true` endpoint used by redemption,
then updates the private account Blob conditionally. OTPs and tokens are never
returned to the PWA or persisted in browser storage. The relay must use
internal Container Apps ingress; only the token API may call it.

**Bundle budget.** 81 920 bytes (= 80 KiB) gzipped JS,
enforced by `scripts/ci/check-bundle-budget.ts`. The checker excludes
`rag-index.json`.

**Shared contracts.** TypeScript types + Zod schemas auto-generated from
JSON Schema sources via `npm run build:contracts`; drift detected via
`npm run check:contracts`. Three contracts ship today
(`shared/contracts/`): `audit-event.ts`, `chat-tool-call.ts`,
`run-result.ts`. Auto-generated — **do not hand-edit**. Both root
`tsconfig.json` and `api/tsconfig.json` carry the `@stfc/contracts/*`
path alias; either consumer can break independently — verify both when
adding a contract.

**Deploy.** `.github/workflows/swa-deploy.yml`:
- Prod on push to `main`.
- Preview on PR open/sync/reopen targeting `main`.
- Teardown on PR close.
- Auth: `AZURE_STATIC_WEB_APPS_API_TOKEN` repository secret, required by the
  pinned official Azure deploy action. Skips gracefully when it is unset.

**Operator runbooks.**
- Setup: `docs/SWA-SETUP.md`

The API source currently has helpers in both `api/_lib/` and
`api/src/_lib/`; account for both paths when navigating the function code.

### 3.5 CI/CD — `.github/workflows/` + `scripts/`

The repository has several focused workflows. Selected examples:

| Workflow | Purpose | Trigger |
|---|---|---|
| `redeem.yml` | Gift redemption and state persistence | `*/10 * * * *` + manual dispatch |
| `discord-monitor.yml` | Configured-channel ingest, code discovery, and digest | Manual dispatch until Azure OIDC is configured |
| `refresh-token.yml` | One-time migration of the legacy account secret to Blob | Manual dispatch only; no schedule |
| `discord-command-handler.yml` | Handle Discord slash-command dispatches | `repository_dispatch` |
| `deploy-cloudflare-worker.yml` | Deploy the Discord interaction bridge | Worker changes + manual dispatch |
| `knowledge-rebuild.yml` | Rebuild crew knowledge embeddings | Watched source changes + manual dispatch |
| `swa-deploy.yml` | Azure Static Web Apps deploy and PR previews | `main` pushes and pull requests |
| `test-gate.yml` | Root and Worker tests + typechecks (plus `pwa-browser` and `pwa-token-api` typechecks) | Pull requests |

Other automation and maintenance workflows live under
`.github/workflows/`; consult their triggers and conditions before relying on
them. In particular, `refresh-token.yml` no longer performs a provider login
or refresh; token updates happen in the owner-only PWA.

**Pre-commit.** `scripts/pre-commit.ts` (installed by `simple-git-hooks`):

1. Runs `check-artifact-hygiene.ts --staged` on staged content.
2. Parses staged changes via `git diff --cached --name-status -z -M -C`
   (`parseNameStatus` in `scripts/pre-commit-checks.ts`). `-z` emits
   NUL-delimited records so filenames with spaces, unicode, or characters
   Git would otherwise quote parse safely; `-M -C` enable explicit
   rename/copy detection rather than relying on the repo's `diff.renames`
   config. Renames/copies emit `<status>\0<old>\0<new>\0`; every other
   status emits `<status>\0<path>\0`. The parser derives `staged` (every
   touched path, including deletions and rename/copy destinations — this
   matches the old `--name-only` behavior other checks depend on),
   `deleted` (paths removed outright), and `renamedFrom` (rename/copy source
   paths).
3. Runs `checkPortableFilenames` — blocks filenames illegal on Windows.
4. Runs `checkWorkflowPinningTests` when workflow files are staged.
5. Runs `npm test` via `node:test` + `tsx`.

**Bypass.** Prefer fixing failing checks rather than bypassing hooks.

**Test discipline.** `npm test` + `npm run typecheck` are the gates.
Validate at `package.json:20,28`.

**Other CI gates** invoked from workflows (not pre-commit):

- `scripts/ci/check-api-auth.ts` — Function-handler first-statement auth.
- `scripts/ci/check-bundle-budget.ts` — 80 KiB gzipped JS cap.
- `scripts/ci/check-contracts-types.ts` — generated TS vs JSON Schema
  drift.
- `scripts/check-artifact-hygiene.ts` — secret / token redaction,
  also invoked by `artifact-hygiene.yml` and the pre-commit hook.

**Pinning tests.** `tests/skills/discordMonitor.test.ts`,
`tests/workflows/*.test.ts` pin workflow values literally (crons,
`concurrency.group`, permission scopes). Any edit to the workflow
ships in the same commit as the pinning-test update (enforced locally by
`checkWorkflowPinningTests` in `scripts/pre-commit-checks.ts`).
Canonical pattern is **structural parse + assert on object graph**, not
substring grep.

**Deploy auth.** Static Web Apps deployment token. The official pinned deploy
action requires this input; workflow skips gracefully when
`AZURE_STATIC_WEB_APPS_API_TOKEN` is unset.

---

## 4. Data flows

### 4.1 Scheduled gift redemption

```mermaid
sequenceDiagram
  autonumber
  participant Cron as GitHub Actions cron
  participant Runner as Ubuntu runner
  participant CLI as src/cli.ts
  participant Orch as runAll.ts
  participant API as STFC store API
  participant Repo as Git repo

  Cron->>Runner: redeem.yml fires (*/10 * * * *)
  Runner->>Runner: actions/checkout + setup-node + npm ci
  Runner->>CLI: npm run skill:run-all
  CLI->>CLI: loadAccounts(STFC_ACCOUNTS_FILE downloaded from Blob)
  CLI->>Orch: runAll(accounts, summaryWriter)
  loop For each account
    Orch->>Orch: decodeJwt + describeExpiry
    alt token valid
      Orch->>API: GET /auth/me  (validate)
      Orch->>API: GET /offers/gifts?available=true (listGifts)
      loop For each claimable gift
        Orch->>API: POST /offers/gifts/claim
        Orch->>Orch: classifyHttpError / classifyGiftSkip
      end
      Orch->>Repo: read promo-codes.txt
      loop For each promo code
        Orch->>API: POST /redeem/claim (redeemCode)
        Orch->>Orch: classifyRedeemResult
      end
    else token expired
      Orch->>Orch: mark TOKEN_EXPIRED (non-fatal per-account)
    end
  end
  Orch->>CLI: { report, exitCode }
  CLI->>Runner: process.exit(exitCode)
  Runner->>Repo: commit history/cache/promo state
  Runner->>Repo: push to origin/automation-state
```

Exit code semantics: 0 / 1 / 2 per `runAll.ts:891-899` (see §3.1).

### 4.2 `!crew` Discord command dispatch

```mermaid
sequenceDiagram
  autonumber
  participant User as Operator (Discord)
  participant Discord as Discord channel
  participant Dispatch as discord-monitor dispatch
  participant Ingest as ingest.ts
  participant Parser as crewCommandParser.ts
  participant Skill as crewSkillSupport.ts
  participant Crew as src/crew/optimizer.ts
  participant Responder as CrewCommandResponder

  User->>Discord: !crew best mining-g3 --account main
  Dispatch->>Ingest: operator dispatches discord-monitor.yml after OIDC validation
  Ingest->>Discord: GET /channels/{id}/messages?after=<cursor>
  Discord-->>Ingest: messages[]
  Ingest->>Parser: dispatch message if startsWith("!crew")
  Parser->>Parser: rate-limit check (10/ch/min, 5/user/min)
  alt rate-limited
    Parser-->>Responder: post throttle reply
  else allowed
    Parser->>Parser: parse subcommand + args
    Parser->>Skill: dispatch by verb (best / explain / list / …)
    Skill->>Crew: optimizer.score(roster, task)
    Crew-->>Skill: ranked OptimizedCrew[]
    Skill->>Skill: format markdown
    Skill->>Responder: postMessage(channelId, content)
    Responder->>Discord: POST /channels/{id}/messages
  end
```

Detailed verb list + handler routing: `specs/004-crew-optimizer/`.

### 4.3 Web Panel — authenticated read

```mermaid
sequenceDiagram
  autonumber
  participant Browser
  participant Edge as Azure SWA edge
  participant Fn as Azure Function (api/)
  participant Auth as api/src/_lib/auth.ts
  participant Repo as GitHub raw (api/_lib/github-raw.ts)

  Browser->>Edge: GET /api/data/runs
  Edge->>Edge: check stfc_operator role (staticwebapp.config.json)
  alt role missing
    Edge-->>Browser: 403 (CSP-safe page)
  else role present
    Edge->>Fn: forward + inject X-MS-CLIENT-PRINCIPAL header
    Fn->>Auth: requireAllowedUser(req)   // MUST be first non-trivial statement
    Auth->>Auth: parsePrincipal(req)     // base64 → JSON → shape check
    Auth->>Auth: assertInAllowlist(principal)  // STFC_ALLOWED_USERS env
    alt allowlist miss
      Auth-->>Fn: throw ForbiddenError(403)
      Fn-->>Browser: 403
    else allowed
      Fn->>Repo: fetch cached committed artifacts and Actions metadata
      Fn-->>Browser: 200 JSON
    end
  end
```

All five tabs use the read-only `data/{tab}` Function. Redeem history and digests
read `automation-state`; officer reference data and optional run-result artifacts
read `main`. Runs merge cached Actions metadata with validated v1 run results by
correlation ID. Unknown or invalid artifacts fail rather than disappearing.
The telemetry endpoint reports explicitly unavailable because no approved
telemetry artifact producer exists; it does not invent metrics.

---

## 5. Cross-cutting concerns

### 5.1 Secret management

- **Account-token recovery today** uses the guarded `STFC_ACCOUNTS` GitHub
  secret fallback and local owner capture (`npm run recover-auth`). Private
  Azure Blob Storage (`accounts.json`) plus GitHub OIDC
  (`STFC_ACCOUNTS_FILE`) remains the repository-defined future hosted path;
  the `2026-12-11` read-only inventory found it unprovisioned.
- **CI secrets** (`DISCORD_BOT_TOKEN`, legacy `STFC_ACCOUNTS` recovery fallback,
  `AZURE_STATIC_WEB_APPS_API_TOKEN`): set via
  `gh secret set <NAME> --repo Jamula/stfc` from a **LOCAL terminal
  only**. `gh` prompts with hidden input.
- **Codespaces token scopes.** The Codespaces-injected `GITHUB_TOKEN`
  lacks `security_events` (and other) scopes, so calls like
  `gh api repos/{owner}/{repo}/code-scanning/alerts` 403 from inside a
  Codespace. This is a **token-scope** issue, NOT an Advanced Security
  one — diagnose by checking `gh auth status | grep -i scope`.
- **Never paste secrets in chat.** Any credential pasted into a session
  transcript must be treated as compromised and rotated immediately, as
  transcripts persist in the session store.

### 5.2 Automation-state lifecycle

Live automation data is intentionally split from reviewed source:

| Store | Purpose |
|---|---|
| `main:promo-codes.txt` | Human seed and comment/casing authority |
| `automation-state:promo-codes.txt` | Canonical operational additive list |
| Runner working tree | Deterministic merged input for one run |

The state allowlist is `docs/redeem-history.md`,
`data/promo-code-dead.json`, `data/redeem-degraded-state.json`, `promo-codes.txt`, `data/discord`, and
`data/digests`. Missing optional outputs preserve the branch's existing copy,
and each path is staged separately so one missing path cannot suppress another.
`discord-command-handler.yml` runs the current main-branch handler script with
a linked `automation-state` worktree as its working repository:
`/redeem-status` reads current history and `/game-state` reads/writes current
game-state. `storage-size-monitor.yml` checks out that live ref directly.

The Cloudflare Worker replies to Discord with a deferred interaction first, then
dispatches the command through `repository_dispatch` under an 8-second
deadline. A confirmed GitHub 4xx rejection best-effort patches the original
interaction; that update retries the short acknowledgement-availability 404
window. A timeout, network exception, or GitHub 5xx response is ambiguous: the
Worker writes an explicit unconfirmed-dispatch marker through the interaction
webhook. If the handler later runs, it reads that original response and sends
its manifest or failure as a separate follow-up instead of overwriting the
warning. Discord reporting uses bounded requests and intentionally remains
best-effort, while the original deferred response still proves only that the
Worker accepted the interaction, not that the handler or storage write ran.

**Writer serialization.**
`redeem.yml`, `discord-monitor.yml` and the one-time `refresh-token.yml` share one
`stfc-gift-redeemer` concurrency group (`cancel-in-progress: false`) so their
pushes to `automation-state` never interleave.
`discord-command-handler.yml`'s concurrency group is
command-dependent: `/game-state` — the only Discord command that uploads game
state to Cloudflare R2 and commits the small `manifest.json`, `.lineage.json`,
and `_index.json` metadata to `automation-state` directly
(`scripts/discord-handler.ts`) — joins that same `stfc-gift-redeemer` lock,
because the exact interleaving that let a monitor run silently delete a handler
upload (fetch the tip *after* a handler push landed, then fast-forward a
wholesale replace of `data/discord` — a non-conflicting commit the push-retry
loop never notices) applies to it too.
`/redeem-status` (read-only) and `/trigger-redeem` (only dispatches
`redeem.yml`, itself already serialized) never touch git directly, so each
gets an isolated per-command group instead of queuing behind scheduled runs —
proven both by a workflow-level pin of the exact concurrency expression
(`tests/workflows/automation-state-workflows.test.ts`) and by asserting zero
`git` calls for those two commands (`tests/scripts/discordHandler.test.ts`).

**Queue semantics and the overflow contract.** Sharing a group is necessary
but not sufficient. A concurrency group's default `queue: single` holds **at
most one pending run**: whenever a newer run of *any* workflow in the group
arrives, the pending one is cancelled and replaced. With `redeem.yml` on a
`*/10` cron that would routinely evict a pending `/game-state` job *before it
ever executed* — the Worker has already returned Discord's deferred response,
so the upload is lost with no follow-up, trading a post-push deletion race for
pre-execution upload loss. Every workflow that can join `stfc-gift-redeemer`
therefore declares `queue: max`:

- **Bound:** up to **100** runs may sit `pending` in the group, released in
  first-in-first-out order by the time each started waiting on the group (not
  the time it was dispatched); GitHub notes exact ordering is not guaranteed
  when actual start times vary.
- **No silent replacement within the bound.** Below 100 pending runs, a newer
  run never cancels an older pending one — the loss mode above is gone.
- **Overflow is visible, not silent.** The 101st pending run is *cancelled by
  Actions* and shows up as a cancelled run in the Actions UI/API. It is not
  retried automatically: an operator must re-dispatch it (re-run the workflow,
  or re-issue the Discord command). This is a loss-bounded queue, not an
  infinite or durable one — nothing here persists a run across that limit.
- **`queue: max` cannot be combined with `cancel-in-progress: true`** (GitHub
  rejects that combination as a workflow validation error), so shared writers
  keep `cancel-in-progress: false`.
- **Case-insensitivity.** GitHub compares both concurrency group names and the
  `==` operator case-insensitively, so a `GAME-STATE` payload resolves to the
  shared writer group and *over*-serializes. `scripts/discord-handler.ts`
  dispatches on exact lower-case strings, so such a payload answers "Unknown
  command" without touching git — safe in the conservative direction.

`tests/workflows/automation-state-workflows.test.ts` enumerates every parsed
`concurrency:` block under `.github/workflows/` and fails if any workflow that
can resolve to `stfc-gift-redeemer` omits `queue: max`, leaves the default
`single`, or pairs `queue: max` with `cancel-in-progress: true`.

**Game-state storage.** For new captures, `/game-state` stores the binary attachment in the
Cloudflare R2 bucket `stfc-game-state` (or `STFC_GAME_STATE_R2_BUCKET`) using R2's auto-region S3-compatible
endpoint. The handler commits only small, diff-friendly metadata for new uploads under each
daily `data/discord/game-state/YYYY-MM-DD/` folder:

- `manifest.json` — R2 bucket/key, SHA-256, size, content type, signed-access
  requirement, and retention (`owner-decision-pending` until #164 is approved).
- `<filename>.lineage.json` — Discord source, uploader, note, capture time,
  the same R2 integrity fields, and retrieved-byte verification fields.
- `_index.json` — the daily query index used for lightweight browsing. A
  preserved, unverified object may add a
  `status: "verification-preserved"` reservation with R2 key, SHA-256,
  `reconciliation: "required"`; it counts against the daily quota and blocks
  later uploads until reconciled.
- `_verification-reservations.json` — date-independent registry of in-progress
  and preserved R2 uploads. It carries safe capture context and is committed
  with the reservation; reconciliation removes or converts the matching entry
  and index record before later uploads resume. Confirmed verification cleanup
  reports only the final DELETE outcome; if removing the now-stale reservation
  fails, the handler reports the R2 bucket/key, successful DELETE, and
  required reconciliation instead of surfacing an unqualified Git error.

Existing binaries already stored in git are not migrated or removed by this
slice; historical execution remains deferred under #164. The 100 MiB monitor
is an activation signal, not mutation authorization. The
`scripts/migrate-historical-game-state.ts` utility provides a dry-run-first,
owner-authorized staged migration path. Default plan mode only inventories and
hashes historical blobs. Upload, repository application, and R2 rollback each
require explicit CLI and environment authorization, a matching execution
inventory, and R2 credential guards. Repository application writes manifests
and lineage/index JSON, keeps an out-of-repository blob backup, and removes
blobs only after invariant verification.

Game-state blobs are not staged into git after the R2 upload succeeds. Access is
recorded as `signed-url-required`; if R2 spend becomes undesirable, the existing
LFS fallback remains a Plan B rather than the active path.

Each daily manifest declares the effective bucket, and every entry must match
that bucket. Changing buckets within a day fails before download/upload or
metadata writes; existing objects are never relabeled. Keep that day's bucket
or explicitly migrate its objects and metadata before switching. A missing
legacy bucket field is inferred only from consistent entry locations. The
handler supports manifest version 1; a missing legacy version is treated as
version 1, while any explicit unsupported version is rejected before download,
upload, or metadata writes. Unknown fields on supported version 1 manifests are
preserved when a capture is appended.

After a failed git push, the handler fetches the remote state and checks whether
it contains the attempted commit. A lost acknowledgement of a published commit
counts as success. Confirmed unpublished uploads may be rolled back; if remote
publication cannot be determined, the object is preserved and the handler
reports its bucket/key and fails loudly for operator reconciliation. A PUT
timeout, network failure, or server error is also an uncertain outcome: its
failure follow-up includes the possible object's bucket/key, and operators
must inspect that location before retrying or deleting anything. Other PUT
errors also include the bucket/key for diagnosis.

`discord-monitor.yml` additionally never stages `data/discord/game-state`
(`scripts/discord-monitor-state.ts` copies only its own allowlisted files),
which is defense in depth on top of the shared lock, not a substitute for it —
`tests/workflows/automation-state-race.test.ts` exercises the exact git-level
interleaving against real plumbing to prove the ownership exclusion holds even
if serialization were somehow bypassed, and regresses the pre-fix
wholesale-replace pattern to show it actually loses data under that same
interleaving. That suite runs its git plumbing asynchronously and keeps every
scratch directory under `os.tmpdir()`, so it neither blocks the shared
`node:test` event loop nor leaves untracked directories in the working tree.

On first use, a writer adds a detached **linked worktree** from the authenticated
Actions checkout, switches it to orphan branch `automation-state`, clears the
inherited index, and copies only allowlisted state. This preserves
`actions/checkout` credentials without a PAT, deploy key, bypass actor,
standalone `git init`, or remote reconfiguration. Existing state uses
`git worktree add -B` from `origin/automation-state`. Restore publishes a
success output; `if: always()` persistence is gated on it and cannot overwrite
live state after an incomplete restore.

### Issue #241 acceptance evidence boundary

Local verification is not live acceptance. Repository tests prove the
authenticated linked-worktree bootstrap, restore-before-run gate, allowlisted
state ownership, bounded push recovery, orphan-root replay, reservation
publication, and the `queue: max` / `cancel-in-progress: false` contract. They do
not prove that GitHub Actions queues a real Discord upload under contention or
that Discord receives a timely follow-up.

The retained state evidence is
[`38de9d797a359ac68175d158bee74bd5f22c08a4`](https://github.com/Jamula/stfc/commit/38de9d797a359ac68175d158bee74bd5f22c08a4),
an immutable `automation-state` commit whose message records one appended
claim row and whose parent is `19b8bde`. Its producer Actions run is no longer
retrievable, so this record does not rely on that run's logs or claim totals.
A later retrievable scheduled run,
[`49010829283`](https://github.com/Jamula/stfc/actions/runs/49010829283),
restored that branch and completed the no-change persistence path. These are
retained persistence and live restore observations; neither satisfies the
live Discord contention criterion.

The approximately 48 history rows from the original rejected `main` pushes
were explicitly accepted as lost. The claim rows existed only in each failed
runner checkout and no workflow artifact retained them; the surviving logs
showed successful claims but did not preserve a recoverable row set. The
[retained issue evidence](https://github.com/Jamula/stfc/issues/241#issuecomment-5390029893)
records that disposition and the absence of any after-the-fact mitigation.

The current `discord-monitor.yml` is operator-dispatched and fails closed when
its canonical Azure OIDC variables are unavailable. Run
[`48723977045`](https://github.com/Jamula/stfc/actions/runs/48723977045)
demonstrates that boundary: it failed before Discord ingestion with all six
OIDC variables missing, and its `always()` persistence step made no state
change. A failed preflight is not Discord-monitor persistence evidence.

Issue #241 remains open until an authorized operator captures the complete live
Discord sequence in steps 1-5 and the separate closure evidence in steps 6-7.
All seven steps are required. Step 6 requires separate authorized workflow
runs; only step 7 may use deterministic executable tests when they fully
exercise the corresponding failure path.

1. Select one authorized, active automation-state writer for the contention
   check: `Redeem gifts` or `Discord monitor`. Record its run URL plus the
   `automation-state` SHA immediately before the interaction.
2. Send one real `/game-state` interaction from Discord with an approved,
   non-sensitive attachment. Record its interaction time, acknowledgement,
   and `discord-command-handler.yml` run URL. The handler must queue or
   execute without cancellation, and its expected metadata must be published
   to `automation-state`.
3. Confirm the upload metadata survives the next authorized persistence step
   from the same writer selected in step 1 without loss or deletion. If step 1
   selects `Redeem gifts`, use its next naturally scheduled persistence step.
   If it selects `Discord monitor`, explicitly dispatch its next manual
   persistence step; the monitor is currently manual-only. A run from a
   different writer alone does not satisfy this check.
4. Send `/redeem-status` while the upload is queued or running and again after
   the writer completes. Record acknowledgement and final-response times for
   both; a deferred acknowledgement by itself is insufficient.
5. Verify that `main` did not change, then record the final `automation-state`
   SHA and the relevant run/commit identifiers. Do not include attachment
   bytes, signed Discord URLs, interaction tokens, account data, or secrets.
6. Capture authorized successful runs in a documented sequence for both
   `Redeem gifts` and `Discord monitor`. Each run must make a real state
   change; record its run URL, resulting commit, and before/after
   `automation-state` SHAs, and show that the later writer retains the earlier
   writer's change.
   Two no-change or otherwise untraceable runs do not satisfy this evidence.
7. Record failure evidence for all three required paths: missing credentials,
   rejected token, and push conflict/retry. For each, identify the workflow run
   or deterministic executable test, its observable failure output, and the
   resulting state effect. A green run alone or inference from unrelated
   fixtures does not count.

A fabricated `repository_dispatch` is not an acceptable substitute: it bypasses
Discord signature verification, attachment resolution, and the deferred
follow-up path whose responsiveness the live criterion measures. Separately,
the live Discord sequence and the current Azure OIDC prerequisite do not
substitute for the cumulative closure evidence in steps 6 and 7.

Operational rollback is forward-only: revert a bad state commit with
`git revert`, never reset or force-push. To reset the dead cache, commit removal
of `data/promo-code-dead.json` on `automation-state`; deleting the frozen
`main` copy has no effect. To roll back the architecture, first copy live
allowlisted data back through a reviewed `main` PR, then revert this workflow
change. Review the current repository ruleset and run history before making
operational assumptions; their state is not represented by this source tree.

### 5.3 Operating constraints

- **Codespaces idle timeout.** Default 30 min — kills long fleets. Bump
  via `gh codespace edit -c "$CODESPACE_NAME" --idle-timeout 240m`
  (per-session) or set the user-default at
  https://github.com/settings/codespaces. Do **not** install
  `systemd`/`tmux`/cron-keepalive — the runtime is the authority.
- **Automation state diverges from main by design.** Scheduled state commits
  land on `origin/automation-state`; source changes continue through reviewed
  pull requests to `main`.
- **CodeQL scan lag** can reject a push briefly even when the previous
  commit was green. Wait 30-60 s and retry. Never
  amend or `--no-verify` interactive source commits.

### 5.4 Testing & quality gates

- **Unit tests** via `node:test` + `tsx` (`npm test`). The single entrypoint
  `tests/index.test.ts` aggregates the root suite.
- **Typecheck** via `npm run typecheck` (TypeScript 7; strict mode).
- **Pre-commit hook** runs the full suite on every commit
  (`scripts/pre-commit.ts`). Prefer fixing failing tests locally rather than
  bypassing hooks (`--no-verify` is reserved for automated workflow state
  commits on CI runners; see `.github/copilot-instructions.md`).
- **CI checks:** `test-gate.yml` ("npm test (required)") and GitHub
  CodeQL default setup ("Analyze (javascript-typescript)"). Repository
  rules determine whether these checks are required.
- **CodeQL:** one canonical GitHub default-setup workflow analyzes Actions
  workflow files and JavaScript/TypeScript. The two `Analyze (...)` jobs are
  language jobs within that workflow, not duplicate workflows.
- **Coverage:** GitHub Actions coverage upload is intentionally disconnected.
  No repository workflow invokes `test:coverage` or
  `actions/upload-code-coverage`; restoring both is the deliberate re-enable
  path.
- **Bundle budget:** 80 KiB gzipped JS for `web/dist/`
  (`scripts/ci/check-bundle-budget.ts`).
- **Artifact hygiene:** `artifact-hygiene.yml` scans PR diffs for
  JWTs, API keys, account data; redacts to `<REDACTED-TOKEN>` in any
  output.
- **Contract drift:** `npm run check:contracts` against
  `shared/contracts/*.ts`.
- **API auth gate:** `scripts/ci/check-api-auth.ts` (first-statement
  enforcement).

---

### 5.5 Product version and release publishing

Product versioning is governed by [`docs/VERSIONING.md`](VERSIONING.md).
The root `package.json` and root lockfile declare the `0.1.0` product
baseline; subpackage versions and `.nvmrc` describe separate components
and toolchains. Changes are tracked in `CHANGELOG.md` under `[Unreleased]`
until MVP acceptance and a separate owner-approved release decision.

The `.github/workflows/release.yml` pipeline is **manual dispatch only**:
reviewed `main` plus an exact approved version input, independent build/tests,
root metadata/lockfile/changelog validation, and a `v<version>` tag and GitHub
Release only if that tag does not already exist. The release job is actor-gated
to `cyrusjamula`, so other actors cannot execute publication steps. The workflow
does not approve its own invocation, and any release or production deployment
remains a separately authorized action. Historical `v1.0.0` predates the agreed
`v0.1.0` product baseline and is preserved, not silently reinterpreted.

---

## 6. Reference index

| Look up | Where |
|---|---|
| How does subsystem X work? | §3.X |
| Current vs. proposed consolidated runtime boundaries | §1.1 + `docs/TCO-AND-CONSOLIDATION.md` |
| Hosting, CI & token-service TCO and consolidation options | `docs/TCO-AND-CONSOLIDATION.md` |
| Discord `!crew` command end-to-end flow | §4.2 |
| Scheduled gift redemption flow | §4.1 + `redeem.yml` |
| Web panel request auth flow | §4.3 + `api/src/_lib/auth.ts` |
| Exit-code semantics | §3.1 + `src/skills/runAll.ts:399-407` |
| Feature specifications | `specs/NNN-feature-slug/` |
| Repository rules | `.github/copilot-instructions.md` |
| Versioning and release approval | `docs/VERSIONING.md` + `.github/workflows/release.yml` |
| Web panel setup | `docs/SWA-SETUP.md` |
| Web panel invitation and setup | `docs/SWA-SETUP.md` |
| Crew optimizer details | `docs/CREW-OPTIMIZER.md` |
| Discord bot setup | `docs/DISCORD-BOT-SETUP.md` |
| Initial env setup | `docs/SETUP.md` |
| STFC game terminology (canonical) | `docs/stfc-game-knowledge.md` |
| Discord-sourced game knowledge | `docs/stfc-knowledge/` |
| Private token store & browser relay | `docs/STFC-TOKEN-PWA.md` |
| Codebase hygiene & dead-code audit | `docs/CODEBASE-HYGIENE-AUDIT.md` |
| Discord slash-command bridge | `discord/RUNBOOK.md` |

---

## 7. Operational verification limits

Repository files describe intended workflows and application behavior, not
whether external services are currently provisioned or reachable. Before
operating the Azure deployment, Discord bot, or Cloudflare storage, check the
latest workflow runs and the service configuration in its owning console.
Never infer that a workflow ran successfully from its presence in this tree.

---

## 8. How to make changes safely

1. Describe non-trivial work in an issue or pull request and use an isolated
   branch or worktree.
2. Add regression tests for changes in behavior. For bug fixes, record the
   failing-before and passing-after evidence requested by the PR template.
3. Update workflow pinning tests when changing `.github/workflows/*.yml`;
   prefer structural YAML assertions.
4. Run `npm test` and `npm run typecheck` independently, plus the relevant
   sub-package checks. The pre-commit hook runs the root tests.
5. Complete the pull request template and request review. Passing checks and
   approval do not authorize a merge, auto-merge, or marking a PR ready without
   an explicit user request.

---

*Prefer cross-references over duplication — when a
subsystem's behaviour changes, update its own doc and adjust the
**pointer** here, not the body.*
