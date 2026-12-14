# Hosting, CI & Token-Service TCO and Target Topology (`#455`)

> Evidence-based monthly and annual total-cost-of-ownership (TCO) inventory and
> consolidation analysis for `Jamula/stfc` (`0.1.0` baseline). Strictly
> separates **verified actual** measurements, **free-within-caps** provider
> allowances, **estimated** costs from published rates, and **unknowns**
> requiring separately approved provider billing read access (GitHub, Azure,
> or Cloudflare).
>
> **Status:** The repository-owned Phase A baseline from `M03.01` / `#455`
> removes unattended workflows that are known to no-op or fail, hardens the
> redacted telemetry helper, and keeps hosted token-recovery services
> unprovisioned. No provider resources, paid subscriptions, secrets, retention
> policies, or account settings are changed. Phase B single-plane runtime
> consolidation remains a gated roadmap evaluation alongside `#453` (read-only
> companion MCP server) and `#416` (structured vision extraction).

---

## 1. Data sources, measurement windows & billing API probes

Read-only repository and GitHub telemetry was refreshed against `Jamula/stfc`
on `2026-12-12`; the latest authorized Azure Resource Manager inventory remains
the time-bounded `2026-12-11` snapshot. A repeat Azure read on `2026-12-12` was
blocked because credentials were unavailable, so that prior inventory is not
silently treated as current provider truth. The repository remains on the
post-Squad-removal, Node 26 LTS, TypeScript-scripts baseline:

| Probe / data source | Window / timestamp | Result / HTTP status | Measured value |
|---|---|---|---|
| `gh api repos/Jamula/stfc` | `2026-12-12T20:14Z` | `HTTP 200 OK` | `visibility: "public"` (`private: false`), `size: 13,042 KB` (`12.74 MiB`), default branch `main` |
| `gh api repos/Jamula/stfc/actions/cache/usage` | `2026-12-12T20:14Z` | `HTTP 200 OK` | **`10,802,775,013` bytes (`10.80 GB` / `10.06 GiB`) across `39` active caches** — above the repository's `8.5 GB` warning threshold. Cache billing is **unknown**: GitHub cache eviction is configurable and paid cache storage is supported, but measured usage and the API do not reveal the repository's effective allowance, eviction policy, or billing treatment |
| `gh api 'repos/Jamula/stfc/actions/artifacts?per_page=1'` | `2026-12-12T20:14Z` | `HTTP 200 OK` | `0` stored Actions artifacts (`0` bytes) |
| `gh api 'repos/Jamula/stfc/actions/runs?per_page=1'` | `2026-12-12T20:14Z` | `HTTP 200 OK` | **`2,710` retained workflow runs** — above the repository's `1,000` warning threshold |
| `git ls-tree -r -l origin/automation-state` | `2026-12-12T20:14Z` | Exit `0` | `137` tracked blobs totaling **`243,156` bytes (`237.5 KiB`)**; `data/discord/game-state` remains below the `100 MB` alert threshold |
| Local `.github/workflows/*.yml` inventory + `collectWorkflowInventory()` | `2026-12-12T20:14Z` | Exit `0` | **`19` active workflow files**; repository-owned Phase A leaves only `2` scheduled workflows (`redeem.yml`, `storage-size-monitor.yml`) |
| `gh variable list --repo Jamula/stfc --json name` | `2026-12-11T03:48Z` | Exit `0` | `0` repository Actions variables (`AZURE_*` OIDC variables and `AUTO_MERGE_APP_CLIENT_ID` unset) |
| `gh secret list --repo Jamula/stfc --json name` | `2026-12-11T03:48Z` | Exit `0` | `8` secret names; `AZURE_STATIC_WEB_APPS_API_TOKEN` and GitHub App private key remain absent. `discord-monitor.yml`'s last `9` scheduled runs failed Azure preflight, and the current target preserves manual dispatch only until owner configuration exists |
| Read-only Azure Resource Manager inventory | `2026-12-11T03:38Z` | Accessible subscription/resource-group probes completed | No `stfc-control-panel-rg`, STFC Static Web App, Container App, Storage account, or ACR was present across the accessible enabled subscriptions; the only discovered resource group held unrelated website Static Web Apps |
| Repeat read-only Azure subscription inventory | `2026-12-12T20:14Z` | `CredentialUnavailableException` | Azure credentials were unavailable in the current session; `2026-12-11` resource observations were retained as historical evidence, and Azure actual/forecast spend remains **unknown** |
| `gh api orgs/Jamula/settings/billing/{actions,shared-storage}` | `2026-11-28` & `2026-12-06` | `HTTP 410 Gone` / `HTTP 403 Forbidden` | Legacy GitHub billing v1 endpoints are retired (`410`); org enhanced billing (`/organizations/{org}/settings/billing/usage`) requires `admin:org` / billing-manager scope unavailable to session/integration tokens |
| `gh api users/Jamula/settings/billing/actions` & `user/settings/billing/actions` | `2026-11-28` & `2026-12-06` | `HTTP 403 Forbidden` / `HTTP 404 Not Found` | User-scoped billing endpoints do not cover org-owned `Jamula/stfc` |
| Azure Cost Management invoice / usage history | Not exposed in the resource inventory | Unmeasured | **Unknown** — resource absence does not prove there were no historical or shared-subscription charges; requires separately approved Cost Management read access |
| Cloudflare Workers & R2 analytics / billing | Not connected | Unmeasured | **Unknown** — requires separately approved owner Cloudflare Analytics / R2 read access |

Reproduce the local active workflow inventory (files, triggers, and cron
schedules) at any time without touching cloud APIs (threshold evaluation and
redacted summary formatting are exported library functions in
`scripts/tco-monitor.ts`, verified by unit tests and not yet wired to a live
telemetry fetcher):

```bash
node scripts/tco-monitor.ts --workflows-only
```

---

## 2. Active service, identity, storage & workflow inventory

### 2.1 Compute, storage, and identity surfaces (`0.1.0` baseline)

Owner/cost center for every service below is the repository owner (`Jamula`
GitHub org / owner personal Azure subscription / owner Cloudflare account);
external subscription and account IDs are intentionally omitted from version
control.

| # | Service / runtime | Source / config | Identity & auth boundary | Region / SKU (where known) | Measurable usage unit | Owner / cost center | Observed live state (latest authorized probe) | Cost classification |
|---|---|---|---|---|---|---|---|---|
| 1 | **GitHub Actions** (`ubuntu-latest` 4-vCPU public / 2-vCPU private Linux runners) | `.github/workflows/*.yml` (`19` workflows) + dynamic CodeQL, Dependabot, Copilot | Job-scoped `GITHUB_TOKEN`, optional `azure/login` OIDC (`id-token: write`), optional `AUTO_MERGE_APP_*` | GitHub-hosted Linux (`public` repo) | Runner minutes, Actions cache bytes (`10.80 GB`), artifact bytes (`0 B`), retained runs (`2,710`) | `Jamula` GitHub org | Active on `2026-12-12`; cache and run-history warning thresholds reached | **Verified actual `$0.00/mo` runner compute** while public. The `10.80 GB` cache measurement does **not** verify a `$0` cache cost; storage billing remains **unknown** without verified eviction/policy and billing access |
| 2 | **Git operational store** (`origin/automation-state`) | Orphan branch updated via detached worktrees (`redeem.yml`, `discord-monitor.yml`, `discord-command-handler.yml`) | `GITHUB_TOKEN` (`contents: write`), `stfc-gift-redeemer` `queue: max` (`100` pending cap) | GitHub Git hosting | Repo size (`12.74 MiB` total; `237.5 KiB` across `137` blobs on `automation-state`) | `Jamula` GitHub org | Active on `2026-12-12` (`data/discord/game-state` remains below `100 MB`) | **Verified actual `$0.00/mo`** (included in GitHub hosting; ~`0.5–1 MiB/yr` text growth) |
| 3 | **Azure Static Web Apps + Managed Functions** (`stfc-control-panel`) | `web/` (Lit 3 + Vite SPA, `80 KiB` gzipped JS budget), `api/` (Azure Functions v4, Node 22 via `api/.nvmrc`), `staticwebapp.config.json`, `scripts/azure/create-swa.sh` | Two-gate auth: SWA `stfc_operator` role + `requireAllowedUser` (`STFC_ALLOWED_USERS`) / `requireOwner` (`STFC_OWNER`); deploy via `AZURE_STATIC_WEB_APPS_API_TOKEN` | Intended `eastus` default / Free SKU; **not deployed in the `2026-12-11` accessible inventory** | Egress bandwidth (`100 GB/mo` free), app size (`0.5 GB` free), `25` invited users, Functions calls | Owner Azure sub (`#112`) | CI validation exists; `deploy` skips because the token is unset and no STFC resource was found | **Verified no active STFC SWA resource (`$0.00/mo`)**; future Free-SKU posture is `$0` within caps |
| 4 | **Token API Container App** (`pwa-token-api/`) | `pwa-token-api/Dockerfile` (Node 26 HTTP server), `docs/STFC-TOKEN-PWA.md` | Shared bearer `PWA_TOKEN_API_KEY` from SWA gateway + System-Assigned Managed Identity (`Storage Blob Data Contributor` scoped to token container) | Owner Azure sub, Consumption candidate (future region to be selected) | vCPU-seconds, GiB-seconds, HTTP requests, image registry storage | Owner Azure sub | **Not provisioned** in the `2026-12-11` accessible Azure inventory | **Verified `$0.00/mo` active posture**; estimated `$8–$35/mo` if a future app is kept warm |
| 5 | **Browser Relay Container App** (`pwa-browser/`) | `pwa-browser/Dockerfile` (Node 26 + headless Chromium Playwright), `docs/STFC-TOKEN-PWA.md` | Internal-only Container Apps ingress + shared `PWA_BROWSER_KEY`; **zero** Blob identity and **zero** public ingress (`maxReplicas: 1` required) | Owner Azure sub, Consumption candidate (future region to be selected) | vCPU-seconds, GiB-seconds during OTP capture (~`60–120s`/login) | Owner Azure sub | **Not provisioned** in the `2026-12-11` accessible Azure inventory; local `npm run recover-auth` is the zero-cost local-CLI recovery path and does not update hosted tokens | **Verified `$0.00/mo` active posture**; future scale-to-zero requires validated session persistence because the current relay holds OTP state in memory for 10 minutes |
| 6 | **Azure Blob Storage + Entra OIDC** (`accounts.json`) | Read by `redeem.yml` & manual `discord-monitor.yml` via `scripts/azure-token-preflight.ts`; migrated by `refresh-token.yml`; future writes by `pwa-token-api/` | Entra Federated Credential (`Storage Blob Data Reader` on `repo:Jamula/stfc:ref:refs/heads/main`) + separate `AZURE_MIGRATION_CLIENT_ID` (`Storage Blob Data Contributor`) | Owner Azure Storage account, Hot LRS if enabled (future region unknown) | Stored GB (`<10 KiB` JSON), read/write txns (`~100–4,500` reads/mo), outbound egress GB | Owner Azure sub | No STFC storage account found; `redeem.yml` uses `STFC_ACCOUNTS` fallback; monitor is manual until OIDC is configured | **Verified no active STFC Blob resource (`$0.00/mo`)**; estimated `$0.01–$0.03/mo` when enabled |
| 7 | **Cloudflare Worker** (`stfc-discord-bridge`) | `worker/` (`wrangler.toml`, `@noble/ed25519` Web Crypto), `deploy-cloudflare-worker.yml` | Discord Ed25519 signature verification + `ALLOWED_GUILD_IDS` fail-closed + fine-grained `GH_DISPATCH_TOKEN` (`contents:write`) | Cloudflare global edge (Workers Free assumed) | Requests/day (`100,000/day` free), CPU ms (`10 ms/invocation` free) | Owner Cloudflare account | `CLOUDFLARE_ACCOUNT_ID` & `CLOUDFLARE_API_TOKEN` present; deploy workflow configured | **Free within caps (`$0.00/mo`)** at `<100` slash commands/mo; account plan tier **unknown** |
| 8 | **Cloudflare R2** (`stfc-game-state`) | `scripts/discord-handler.ts` (`/game-state` S3 SigV4 `PUT`/`GET`/`DELETE`), daily `manifest.json` + `.lineage.json` + `_index.json` on `automation-state` | Scoped `CLOUDFLARE_R2_ACCESS_KEY_ID` / `CLOUDFLARE_R2_SECRET_ACCESS_KEY`, `access: "signed-url-required"`, daily cap `20` files / `100 MiB` | Cloudflare R2 (`auto` region), `retention: "owner-decision-pending"` | Stored GB-month (`10 GB/mo` free), Class A ops (`1M/mo` free), Class B ops (`10M/mo` free), `$0` egress | Owner Cloudflare account (`#158`, `#164`) | Active code path; live bucket byte count & object count **unknown** without R2 API read access | **Free within caps (`$0.00/mo`)** up to `10 GB`; `$0.015/GB-mo` beyond `10 GB`; live spend **unknown** |

### 2.2 External non-billed upstream dependencies

- **Scopely STFC Web Store v2 API** (`cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2`, `home.startrekfleetcommand.com`): player-authenticated HTTPS store endpoints (`$0` direct fee; rate limits and token expiry governed by `src/api/client.ts` bounded retries, `data/promo-code-dead.json` dead-code cache, and `data/redeem-degraded-state.json` 24-hour transient-claim backoff).
- **Discord REST & Interactions API v10** (`discord.com/api/v10`): free bot/webhook API (`src/discord/` enforces page caps and `!crew` rolling-window limits: `10/min` per channel, `5/min` per user).
- **Reddit public Atom/RSS feed** (`www.reddit.com/r/startrekfleetcommand/new/.rss`): read-only public feed (`src/discord/redditFeed.ts`).
- **`spocks.club` manual export import** (`src/crew/spocksClub.ts`): offline local file import (`$0`, zero runtime network calls).
- **HuggingFace / npmjs artifacts**: `@huggingface/transformers` (`Xenova/all-MiniLM-L6-v2`) local ONNX embeddings rebuilt only when watched knowledge/officer/task files change (`knowledge-rebuild.yml`).

### 2.3 Complete active GitHub Actions workflow inventory (`19` workflows on `main`)

GitHub bills private-repository Linux runner minutes **rounded up to the next
whole minute per job** (`$0.006/min` standard 2-vCPU Linux overage beyond
included quotas). Public `ubuntu-latest` runners have **4 vCPUs** while
standard private-repository Linux runners have **2 vCPUs**, so the observed
public wall-clock durations below are **proxies**, not measured private-runner
timings, when projecting private-repository costs. While `Jamula/stfc` is
**public**, all standard `ubuntu-latest` compute is **`$0.00/mo`**. All `11`
former Squad workflows are already retired on `main`.

| Workflow file | Trigger(s) | Nominal runs / mo | Avg wall-clock (`2026-12-06` sample) | Private-repo billable min / run | Observed est. min / mo | Nominal ceiling min / mo | Retention / operational notes |
|---|---|---:|---:|---:|---:|---:|---|
| `redeem.yml` | `schedule: */10 * * * *`, `workflow_dispatch` | `4,320` | `39s` (`11/11` ok) | `1 min` | `90 – 1,120` (cron underdelivery per `#184`) | `4,320` | Restores & pushes `automation-state`; shared `stfc-gift-redeemer` `queue: max` |
| `auto-merge.yml` | `pull_request_target`, `workflow_dispatch` | Activity-driven | `8s` no-op when credentials are absent | `1 min` when dispatched | `0 – 10` | Activity-driven | Periodic no-op schedule removed; event/manual paths retained |
| `discord-monitor.yml` | `workflow_dispatch` | Manual only | `35s` (`0/9` pre-pause scheduled runs passed Azure preflight) | `1 min` | `0 – 10` | Manual | Periodic failure schedule removed; owner must configure `AZURE_*` and dispatch explicitly |
| `storage-size-monitor.yml` | `schedule: 0 6 * * *`, `workflow_dispatch` | `30` | `9s` (`6/7` ok) | `1 min` | `30` | `30` | Checks `automation-state:data/discord/game-state` against `100 MB` |
| `test-gate.yml` | `pull_request` | Activity-driven | `121s` (`3/3` ok) | `3 min` | `90` (steady) / `900` (burst) | Activity-driven | Root + worker tests & typechecks + `pwa-browser` & `pwa-token-api` typechecks |
| `swa-deploy.yml` | `push` (`main`), `pull_request` (`main`) | Activity-driven | `preflight` (~`5s`) + `validate` (~`12s`), `deploy` skipped (`4/5` ok) | `2 – 3+ min` *(per-job rounded: `2` without deploy, `3+` with deploy)* | `60 – 300` | Activity-driven | Runs separate `preflight` and `validate-api-node-22` jobs; `deploy` & `teardown` skip while token unset |
| `protected-paths.yml` | `push`, `pull_request` | Activity-driven | `10s` (`3/4` ok) | `1 min` | `20 – 150` | Activity-driven | Protects workflow/contract paths |
| `artifact-hygiene.yml` | `pull_request` | Activity-driven | `13s` (`3/3` ok) | `1 min` | `20 – 150` | Activity-driven | Runs `scripts/check-artifact-hygiene.ts` on PR diff |
| `deploy-cloudflare-worker.yml` | `push` (`worker/**`), `workflow_dispatch` | Path-filtered | `20s` | `1 min` | `2 – 10` | On-demand | Runs worker vitest + typecheck + `wrangler deploy` |
| `knowledge-rebuild.yml` | `push` (`docs/stfc-knowledge/**`, `data/crew/{officers.json,tasks/**}`), `workflow_dispatch` | Path-filtered | `~60s` | `1 – 2 min` | `2 – 10` | On-demand | Rebuilds local MiniLM `knowledge-embeddings.json` |
| `discord-command-handler.yml` | `repository_dispatch` (`discord-command`) | On-demand | `~25s` | `1 min` | `5 – 30` | On-demand | `/game-state` joins `stfc-gift-redeemer` `queue: max`; `/redeem-status` & `/trigger-redeem` isolated |
| `cleanup-old-runs.yml` | `workflow_dispatch` | Manual | `11s` | `1 min` | `1 – 4` | On-demand | Deletes workflow runs older than `older_than_days` (default `3`) or `older_than_hours` |
| `check-recovery-auth.yml` | `workflow_dispatch` | Manual | `~30s` | `1 min` | `0 – 5` | On-demand | Validates recovery override + baseline account inventory |
| `refresh-token.yml` | `workflow_dispatch` | Manual (one-time) | `72s` | `2 min` | `0 – 2` | On-demand | One-time migration of legacy `STFC_ACCOUNTS` secret to Azure Blob |
| `release.yml` | `workflow_dispatch` | Manual | `~30s` | `1 min` | `0 – 2` | On-demand | Tagged release automation |
| `secrets-check.yml` | `workflow_dispatch` | Manual | `~15s` | `1 min` | `0 – 2` | On-demand | Manual secret configuration check |
| `discord-ops.yml` | `workflow_dispatch` | Manual | `~25s` | `1 min` | `0 – 2` | On-demand | Discord application metadata operations |
| `discord-register-commands.yml` | `workflow_dispatch` | Manual | `~20s` | `1 min` | `0 – 2` | On-demand | Registers `discord/commands.json` slash commands |
| `roster-sync.yml` | `workflow_dispatch` | Manual | `~15s` (gate-bound) | `1 – 3 min` (OCR/R2 dependent) | `0 – 5` | On-demand | Draft-only R2-backed OCR roster sync; fail-closed on POC, R2 authorization, and capture-contract variables |
| **Dynamic GitHub workflows** | CodeQL (`code-scanning`, `code-quality`), Dependabot (`7` weekly groups), Copilot code review | Weekly + PR/push | `31–86s` (`1–2m`); review `~5m` | `1 – 6 min` | `90` (steady) / `600` (burst) | Activity-driven | Weekly Dependabot groups already pinned in `.github/dependabot.yml` |

### 2.4 Bandwidth & data retention inventory

| Surface | Bandwidth / egress policy | Current retention policy | Accumulation risk |
|---|---|---|---|
| **GitHub Actions** | Runner checkout/npm traffic included (`$0`) | Default GitHub log/artifact retention (`90` days); manual `cleanup-old-runs.yml` (`default: 3d`); `10.80 GB` Actions cache measured, with allowance/paid-policy **unknown** | Cost unknown for cache storage; zero retained artifacts (`0 B`), but cache and run-count warnings require operator review |
| **`origin/automation-state` Git branch** | Git fetch/push included (`$0`) | Permanent Git history (`237.5 KiB` current tree; `108+` daily digests + `redeem-history.md`) | Low (~`0.5–1 MiB/yr` text); guarded by `storage-size-monitor.yml` at `100 MB` |
| **Azure Static Web Apps (Free)** | `100 GB/mo` free outbound egress | Static bundle (`<80 KiB` gzipped JS) + docs | Very low (`<0.5 GB/mo` for 1–2 operators) |
| **Azure Blob Storage (`accounts.json`)** | `100 GB/mo` free Azure internet egress, then `~$0.087/GB` | Single overwritten JSON blob (`<10 KiB`) | Negligible (`<50 MiB/mo` even at `4,320` reads/mo) |
| **Cloudflare Worker (`stfc-discord-bridge`)** | Included in Workers request allowance | Stateless (zero persistence) | None |
| **Cloudflare R2 (`stfc-game-state`)** | **`$0.00/GB` egress** (R2 zero-egress model) | **`retention: "owner-decision-pending"`** in `scripts/discord-handler.ts`; daily upload cap `20` files / `100 MiB` | **Primary storage-growth vector**: sustained daily captures (`10–100 MiB/day`) cross the `10 GB` free cap in `3–36` months without an R2 lifecycle expiration rule (`#164`) |

---

## 3. Monthly & annual TCO matrix and sensitivity analysis

### 3.1 Monthly & annual cost matrix

| Cost component | Verified actual (`Jamula/stfc` public) | Free within caps | Estimated (expected active posture) | Unknown (needs cloud read access) | Annualized expected range |
|---|---:|---|---:|---|---:|
| **GitHub Actions compute** | **`$0.00/mo`** (`$0.00/yr`) | Unlimited standard Linux min on public repos | `$0.00/mo` | Org-wide private-repo minute consumption across sibling repos | `$0.00/yr` |
| **GitHub Actions cache & artifacts** | **Usage measured:** `10.80 GB` cache, `0 B` artifacts, `2,710` runs; no cache cost is verified | Artifact allowance is plan-dependent; the repository's `10 GB` cache warning is only a local reference, not a verified provider allowance | **None — cache cost is unknown**, not `$0`; paid cache storage and configurable eviction must be evaluated using owner billing/policy access | Counts are measured via API; effective allowance, eviction behavior, and billing attribution are not | **Unknown** |
| **Azure Static Web Apps + Functions** | **No STFC resource found (`$0.00/mo` active resource cost)** | Future Free SKU: `$0.00/mo`, `100 GB` egress, `0.5 GB` app, `25` users | `$0.00/mo` | Historical/shared-subscription invoice attribution | `$0.00/yr` active |
| **Azure Container Apps (`pwa-token-api` + `pwa-browser`)** | **No Container Apps found (`$0.00/mo` active resource cost)** | Future Consumption grant: `180k` vCPU-s, `360k` GiB-s, `2M` req/mo per Azure sub | `$0.00/mo` *(unprovisioned/local recovery)* | Future scale policy and approved spend if hosted | `$0.00/yr` active |
| **Container Registry (GHCR vs ACR)** | **No STFC ACR resource found** | `ghcr.io` container image storage & bandwidth currently free | `$0.00/mo` *(using `ghcr.io` if later deployed)* | Historical/shared registry charges | `$0.00/yr` active |
| **Azure Blob Storage + Entra OIDC** | **No STFC Storage account found (`$0.00/mo` active resource cost)** | Entra OIDC `$0.00/mo` | `$0.01 – $0.03/mo` *(future Hot LRS when enabled)* | Historical/shared storage billing | `$0.00/yr` active |
| **Cloudflare Worker (`stfc-discord-bridge`)** | — | `100,000` req/day, `10 ms` CPU/req free | `$0.00/mo` | Whether owner account is on Workers Free or Workers Paid (`$5/mo`) | `$0.00/yr` *(Free)* |
| **Cloudflare R2 (`stfc-game-state`)** | — | `10 GB-mo`, `1M` Class A, `10M` Class B, `$0` egress | `$0.00/mo` *(under `10 GB`)* | Actual R2 bucket bytes, object count, and lifecycle policy (`#158`, `#164`) | `$0.00/yr` *(under `10 GB`)* |
| **Total baseline** | **No verified aggregate TCO:** public-runner compute and active STFC Azure resource cost were observed as `$0.00/mo`, but cache cost is unknown | — | **Partial component estimate only:** `$0.00 – $0.03/mo` under stated allowances, excluding GitHub cache cost and other unknowns; this is not a verified or complete total | **GitHub cache, Cloudflare, and historical/shared Azure billing unknown** | **Unknown**; `$0.00 – $0.36/yr` is only the annualized estimate for the known/estimated non-cache subset |

### 3.2 Sensitivity analysis (storage, CI runs, bandwidth, idle compute)

| Sensitivity axis | Scenario / driver | Monthly delta | Annual delta | Mitigation |
|---|---|---:|---:|---|
| **CI runs (visibility & cron)** | Repo stays **public** (current state) | `$0.00/mo` | `$0.00/yr` | None required |
| **CI runs (private repo, untuned redeem cron)** | Repo switches to **private**; `redeem.yml` (`4,320` min) + CI (`~300` min) = `~4,620` min/mo vs `2,000` Free / `3,000` Pro included, `$0.006/min` Linux overage. No-op `auto-merge.yml` and failing `discord-monitor.yml` schedules are now removed | `+$9.72 – $15.72/mo` *(nominal)*; lower with cron underdelivery | `+$116.64 – $188.64/yr` *(nominal)* | Before a private-repo switch, set `redeem.yml` to `*/30` (`1,440` min/mo), keeping expected total near `1,850` min/mo |
| **Storage (Cloudflare R2 `retention: "owner-decision-pending"`)** | `stfc-game-state` grows to `25 GB` / `100 GB` / `500 GB` at `$0.015/GB-mo` beyond `10 GB` free | `+$0.23` / `+$1.35` / `+$7.35/mo` | `+$2.70` / `+$16.20` / `+$88.20/yr` | Enable free R2 object-lifecycle expiration (`90–180` days) before hitting `8 GB` (`#164`) |
| **Storage (GitHub Actions cache / Git)** | Actions cache is `10.80 GB` and remains above the local `10 GB` reference threshold; configurable eviction does not establish free storage | **Unknown** without verified cache allowance, eviction policy, and paid-storage billing | **Unknown** | Verify repository cache policy and billing; prune stale caches above `8.5 GB` only with owner approval while protecting CI hit rates |
| **Bandwidth / egress** | Operator SWA dashboard (`<1 GB/mo`) + Azure Blob `accounts.json` (`<50 MiB/mo`) + R2 (`$0` egress) vs 10× traffic spike | `$0.00/mo` *(about `<11%` of `100 GB` free caps)*; SWA Standard upgrade if forced = `+$9.00/mo` | `$0.00/yr` *(or `+$108/yr` if Standard SKU)* | Keep SWA on Free SKU (`<80 KiB` gzipped bundle); keep game-state media on R2 (`$0` egress) |
| **Future idle compute & registry (deployment risk)** | Future `pwa-token-api` + `pwa-browser` left warm at `minReplicas: 1` (0.5–1.0 vCPU / 1–2 GiB 24/7) + ACR Basic (`$5/mo`) | **`+$29.00 – $75.00/mo`** | **`+$348 – $900/yr`** | Keep both unprovisioned; use local `npm run recover-auth` for local CLI recovery only. If hosted later, use GHCR, `maxReplicas: 1`, and a separately validated 10-minute OTP-session scaling policy before considering `minReplicas: 0` |

> **Key finding:** The repository-owned target now has no active Azure hosting
> resource and no known Azure TCO. Accidental future always-on Container Apps or
> an unused ACR Basic registry (`$29–$75/mo`) remains the dominant *deployment
> risk*. The current measured GitHub warnings cover cache and run history; public
> runner compute is free, while cache cost remains unknown.

---

## 4. Consolidation options & tradeoff assessment

This section compares the **zero-service-change baseline (Option 0)** against
three concrete consolidation paths across all six required evaluation
dimensions:

| Dimension | Option 0: Zero-Service-Change Baseline (Status Quo) | Option 1: Bounded Simplification — **Phase A (Recommended Now)** | Option 2A: Consolidated Cloudflare Edge Host — **Phase B Variant** | Option 2B: Consolidated `.NET LTS` Aspire Host — **Phase B Variant** |
|---|---|---|---|---|
| **Topology** | `19` workflow definitions, `2` scheduled (`redeem.yml`, storage monitor) + `automation-state` Git branch + CF Worker/R2; SWA/Functions, 2 Container Apps and Blob are repository-defined but unprovisioned | Keep `src/` CLI, CF Worker + R2, manual Discord monitor/auto-merge sweep, and local token recovery; remove provider resources instead of keeping warm containers; re-enable a hosted surface only through an approved deployment with an OTP-safe scale policy | Single Cloudflare Worker (`fetch` + `scheduled` Cron Triggers) + **D1 / KV** state + **R2** media + Worker Secrets/KV for tokens + read-only MCP endpoint (`#453`) | Single **C# `.NET LTS` Aspire** host (Azure Container Apps Consumption or Functions Isolated) + **Azure Table Storage** + **Key Vault / Blob** + read-only MCP endpoint (`#453`) |
| **Expected TCO** | **Unknown total**; `$0.00–$0.03/mo` is only the estimated non-cache component subset under stated allowances, and measured usage does not establish a zero GitHub cache cost | **Unknown total** on the repository-owned baseline; the `$0.00–$0.03/mo` partial estimate excludes GitHub cache and other provider-billing unknowns (`$0.00–$0.36/yr` for that subset only) | **Unknown complete total**; target-plane estimate **`$0.00–$5.00/mo` (`$0–$60/yr`)** for Workers Free/Paid + D1/KV/R2 caps, excluding any residual GitHub cache/storage charges | **Unknown complete total**; target-plane estimate **`$0.00–$15.00/mo` (`$0–$180/yr`)** for Azure Consumption free grant vs timer/warm compute, excluding any residual GitHub cache/storage charges |
| **Security & owner-only privacy boundary** | Strong credential isolation (OIDC/legacy fallback split, `requireOwner`, internal-only browser relay when deployed, Ed25519 Discord verify), **but** `automation-state` history & digests are publicly readable | **Preserves existing boundaries**, keeps the browser relay absent, removes repeated failing/no-op jobs, and hardens structured-secret redaction in operator summaries | **Improves data privacy**: moves `redeem-history`, cursors, and digests off public `automation-state` into private D1/KV; collapses cross-cloud token fan-out | **Improves data privacy & single-cloud IAM**: moves operational state into private Azure Table/Blob under Entra Managed Identity; removes Cloudflare/GitHub cross-cloud secrets |
| **Uptime & schedule reliability** | GitHub cron underdelivery remains for `redeem.yml`; Discord monitoring no longer runs unattended until OIDC is configured; `stfc-gift-redeemer` `queue: max` (`100` cap) remains for event/manual writers | Removes `9/9` Azure-preflight failures and `*/15` auto-merge no-ops while preserving manual remediation/event enrollment; GitHub cron jitter remains acceptable for daily gifts | **Highest schedule determinism**: Cloudflare Cron Triggers execute on-time without GitHub runner queue lag; Discord slash commands answer in `<200 ms` directly (no `repository_dispatch`) | **High schedule determinism**: native Azure Timer Triggers + direct HTTPS Discord endpoint without `repository_dispatch` queuing |
| **Recovery (RPO / RTO & token refresh)** | Forward-only `git revert` on `automation-state`; local `.env` recovery via `npm run recover-auth`, or an optional hosted PWA whose current in-memory OTP state is cancelled by restart/scale-to-zero. Local recovery does not update an expired hosted source. `scripts/refresh-account.ts --publish` is a separate, owner-authorized hosted recovery-secret operation, not local recovery | Identical RPO/RTO; local `npm run recover-auth` is the zero-cost local-CLI path. Updating hosted tokens remains a separate owner-approved PWA/source operation. A future hosted relay needs 10-minute session persistence before scale-to-zero or owner-approved warm compute | D1 point-in-time recovery; **R2 lacks native object versioning**, so media recovery requires a tested backup/restore policy (cost and retention assessed before adopting Option 2A); token refresh via local CLI pushing Worker secret/KV, or Cloudflare Browser Rendering (`10` browser min/day & `3` concurrent browsers included on Workers Free; Workers Paid `$5/mo` only if exceeding free limits) | **Azure Table Storage has no native point-in-time restore** (and geo-replication does not protect against deletions or overwrites), so adopting Option 2B requires a tested Table backup/restore policy and separately configured Blob recovery (retention, RPO/RTO, and costs assessed beforehand); any Playwright sidecar must persist the OTP session before scale-to-zero, otherwise use local `npm run recover-auth` for local CLI recovery only |
| **Operational complexity** | **High surface area** (`6` runtimes across GitHub, Azure, Cloudflare), though low day-to-day churn once configured | **Moderate-Low** — eliminates unverified warm-container risk and failing preflight noise with zero runtime rewrite; preserves single-repo test & typecheck gates | **Low runtime surface** (`1` cloud plane for automation + Discord + MCP), but adds WinterCG runtime constraints (no Node `fs`, no Playwright, ONNX RAG needs external/edge adaptation) | **Low runtime surface** (`1` cloud plane, single Entra IAM, aligned with repo preference for `.NET LTS` on new systems), but introduces a second language stack if `src/` is partially retained |
| **Migration effort** | None | **Low (hours, zero rewrite)** — operator verification checklist + zero-cost alerts + optional cron/schedule cleanup | **Medium-High (1–2 weeks)** — port `src/` redeem/discord skills off Node `fs`, replace Git-branch state with D1/KV, adapt SWA dashboard readers | **High (2–3 weeks)** — rewrite TypeScript automation skills in C# `.NET LTS` + migrate `automation-state` history/digests to Azure Table Storage |
| **Reversibility** | Baseline | **Immediate** (`git revert`; zero data migration) | **Moderate** — export D1/KV state back to `automation-state` Markdown/JSON and re-enable Actions crons | **Moderate** — export Azure Table/Blob state back to `automation-state` Markdown/JSON and re-enable Actions crons |

---

## 5. Written recommendation, prioritized savings & acceptance gates

### 5.1 Zero-service-change baseline

The **zero-service-change baseline** before #455's repository-owned Phase A:
- Verified public-runner compute cost remained **`$0.00/mo`** while
  `Jamula/stfc` stayed public; cache cost remained unverified.
- No STFC Azure resource was found in the current accessible inventory; a
  future always-on Container App or ACR deployment would create the main cost
  risk.
- `discord-monitor.yml` failed `9/9` scheduled runs on missing `AZURE_*`
  variables and `auto-merge.yml` ran periodic no-op sweeps without its App
  credentials. The current Phase A target removes those schedules while
  preserving manual recovery and PR-event enrollment.

### 5.2 Prioritized recommendations & expected savings range

| Priority | Action | Expected monthly savings / risk avoidance | Annualized impact | Owner prerequisite / gate |
|---|---|---:|---:|---|
| **P0 (Phase A — verified repository baseline)** | **Keep `pwa-token-api` / `pwa-browser` unprovisioned. Use local `npm run recover-auth` only for local CLI `.env` recovery, not to update an expired hosted source.** Any future hosted browser relay requires either 10-minute session persistence before scale-to-zero or explicit owner approval for a warm replica; use GHCR + `maxReplicas: 1` for deployment | **`$29.00 – $75.00/mo` risk avoided** (`$0.00/mo` active cost) | **`$348 – $900/yr` risk avoided** | The `2026-12-11` read-only Azure inventory found no STFC resources; deployment and hosted token-store updates remain external owner gates |
| **P1 (Phase A)** | **Enable zero-cost budget & storage alerts** (Azure `$1/$5` Cost Management budget email alert on `stfc-control-panel-rg`, Cloudflare R2 `8 GB` check + `90–180d` lifecycle rule once `#164` approves retention, plus wiring `scripts/tco-monitor.ts` alert evaluation for cache/runs/storage) | **`$0.00/mo` monitoring cost**; limits R2 storage growth (`$0.23–$7.35/mo` avoided once lifecycle expires objects) & alerts on Azure spend drift within 24h | Early warning for operator response (Azure budget emails notify only — they do not enforce a hard spending cap; charges continue until remediated) | Owner portal setup (Azure Cost Management + Cloudflare R2 lifecycle) |
| **P2 (Phase A — repository-owned work complete)** | Removed unattended `discord-monitor.yml` and `auto-merge.yml` schedules; retained manual dispatch and trusted PR-event enrollment. Tune `redeem.yml` to `*/30` only if repository visibility is approved to become private | `$0.00/mo` public / **`$18.36/mo` removed from the prior private-repo nominal estimate** | `$0/yr` public / **`$220.32/yr` risk removed** | Workflow edit + pinning tests in this issue; private-repo change remains owner-gated |
| **P3 (Phase B — Deferred)** | **Defer single-plane runtime consolidation (Option 2A Cloudflare Edge or Option 2B C# `.NET LTS` Aspire)** until an explicit gate below triggers | `$0` immediate cash savings vs Phase A (pays back in privacy, cron determinism, and `#453` MCP hosting) | Architecture & ops consolidation | **Do not start** until one of the Phase B acceptance gates below is approved |

### 5.3 Explicit assumptions

1. `Jamula/stfc` remains a **public** GitHub repository under the `Jamula` org.
2. Provider published free-tier allowances remain as documented (GitHub public
   unlimited standard Linux minutes; the repository's `10 GB` cache threshold is
   an alerting reference, not a verified allowance, and cache eviction does not
   establish free storage; Azure SWA Free `100 GB` egress; Azure Container Apps
   Consumption `180k` vCPU-s / `360k` GiB-s free grant per subscription;
   Cloudflare Workers `100k` req/day; Cloudflare R2 `10 GB` storage + `$0`
   egress).
3. The `2026-12-11` accessible Azure inventory found no STFC resources, but
   historical/shared-subscription invoices and all Cloudflare actuals remain
   **unknown** until owner-authorized cost reads are connected.
4. No paid third-party APM, log aggregator, or cloud monitoring agent is
   introduced.

### 5.4 Acceptance gates

- **Phase A completion gate:**
  1. **Repository baseline complete:** the read-only inventory found no STFC
     Azure resources; future deployment must not assume `minReplicas: 0` for
     the in-memory browser relay.
  2. **External gate:** Owner verifies Cloudflare `stfc-game-state` R2 size /
     retention (`#158`, `#164`) and separately decides whether to configure an
     Azure `$1 / $5` budget email or any provider lifecycle policy.
  3. Workflow schedule edits retain structural pinning tests; no cron is
     restored without an operational precondition and evidence.
- **Phase B trigger gate (only start Option 2A or 2B when at least one holds):**
  1. **Privacy gate:** Owner decides to make `Jamula/stfc` **private** or
     remove `redeem-history.md` / Discord digests from a public Git branch.
  2. **Capability gate (`#453` / `#416`):** Owner authorizes building the
     always-reachable authenticated read-only MCP companion server (`#453`) or
     live multimodal screenshot vision pipeline (`#416`). At that point:
     - Choose **Option 2A (Cloudflare Edge)** if keeping minimal `$0–$5/mo` edge
       hosting and TypeScript/Worker parity with `worker/` is paramount.
     - Choose **Option 2B (C# `.NET LTS` Aspire + Azure Table Storage)** if
       consolidating everything into the owner's single Azure Entra boundary
       and following the repository's `.NET LTS` preference for net-new systems
       is preferred.

---

## 6. Zero-cost operator cost & storage alert thresholds

Only the daily `automation-state` game-state monitor is currently running in
GitHub Actions; the remaining thresholds below are defined in the exported,
test-verified evaluator (`TCO_ALERT_THRESHOLDS` / `evaluateTcoAlerts()` in
`scripts/tco-monitor.ts`) and proposed free provider controls requiring owner
setup — **zero paid infrastructure** and **zero billing IDs, tokens, or private
STFC account details in logs or summaries**:

| Surface | Metric | Warning threshold | Clear / cap | Status & automated / operator control |
|---|---|---:|---:|---|
| **`automation-state` Git tree** | `data/discord/game-state` size | **`>= 100 MB`** | `75 MB` clear target | **Active daily workflow:** `.github/workflows/storage-size-monitor.yml` (`0 6 * * *`), opening `[storage] data/discord/game-state exceeds threshold` |
| **GitHub Actions cache** | `active_caches_size_in_bytes` | **`>= 8.5 GB`** (`85%`) | `10 GB` reference threshold; actual policy **unknown** | **Warning at audit:** `10.80 GB` / `39` caches on `2026-12-12`; verify allowance/billing policy and inspect/prune stale branch caches only with owner approval |
| **GitHub Actions run history** | Retained `workflow_runs` count | **`>= 1,000` runs** | Manual prune | **Warning at audit:** `2,710` runs on `2026-12-12`; `cleanup-old-runs.yml` remains manual (`older_than_days: 7`) |
| **Azure subscription** (owner portal) | Monthly actual / forecasted spend | **`>= $1.00` actual / `>= $5.00` forecast** | Notification only (no hard cap) | **Proposed / owner-configured:** Free **Azure Cost Management Budget** email alert on `stfc-control-panel-rg` (notifies on `minReplicas: 1` or Standard SKU drift within 24h; requires operator action to stop charges) |
| **Cloudflare R2** (owner dashboard) | `stfc-game-state` storage / Class A ops | **`>= 8 GB`** (`80%`) / **`>= 800,000` Class A ops/mo** | `10 GB` / `1M` free caps | **Proposed / owner-configured:** Free **Cloudflare R2 bucket lifecycle expiration rule** (`90–180` days) once `#164` archive policy is approved |

### Redaction & reproducibility guarantees

`scripts/tco-monitor.ts` and `tests/scripts/tcoMonitor.test.ts` verify that:
- Every active `.github/workflows/*.yml` file on `main` is structurally parsed
  and documented in this file.
- `TCO_ALERT_THRESHOLDS.gameStateWarnMb` stays pinned to
  `storage-size-monitor.yml`'s `THRESHOLD=100`.
- Unmeasured Azure/Cloudflare metrics remain explicitly reported as **unknown**
  and are never silently coerced to `$0` or `0 GB`.
- All rendered summaries pass through `redactTcoText()`, stripping JWTs,
  Bearer tokens, GitHub PATs, Azure subscription/tenant/client GUIDs, Storage
  keys/SAS signatures, Cloudflare account IDs, email addresses, structured or
  multiline private keys/`STFC_ACCOUNTS` JSON, and private STFC
  account/alliance/player/balance fields before stdout or step summary output.
