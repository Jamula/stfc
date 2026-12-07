# Hosting, CI & Token-Service TCO and Target Topology (`#455`)

> Evidence-based monthly and annual total-cost-of-ownership (TCO) inventory and
> consolidation analysis for `Jamula/stfc` (`0.1.0` baseline). Strictly
> separates **verified actual** measurements, **free-within-caps** provider
> allowances, **estimated** costs from published rates, and **unknowns**
> requiring separate Azure or Cloudflare billing read access.
>
> **Status:** Backlog/research deliverable (`M03.01` / `#455`). Zero cloud
> resources are provisioned, no paid subscriptions are enabled, and no secrets
> or account settings are changed by this document. Phase A operational hygiene
> requires `$0` spend; Phase B single-plane runtime consolidation remains a
> gated roadmap evaluation alongside `#453` (read-only companion MCP server) and
> `#416` (structured vision extraction).

---

## 1. Data sources, measurement windows & billing API probes

Read-only repository and GitHub API telemetry was captured across two
documented observation windows against `Jamula/stfc` (current `main` is the
post-Squad-removal, Node 26 LTS, TypeScript-scripts baseline):

| Probe / data source | Window / timestamp | Result / HTTP status | Measured value |
|---|---|---|---|
| `gh api repos/Jamula/stfc` | `2026-12-06T23:07Z` | `HTTP 200 OK` | `visibility: "public"` (`private: false`), `size: 12,690 KB` (`12.39 MiB`), default branch `main`, created `2026-01-14T06:23:04Z` |
| `gh api repos/Jamula/stfc/actions/cache/usage` | `2026-12-06T23:07Z` (`2026-11-28T03:21Z` peak) | `HTTP 200 OK` | **`1,142,752,218` bytes (`1.14 GB` / `1.06 GiB`) across `6` active caches** — `11.4%` of GitHub's `10 GB` per-repo LRU cache cap (prior active-dev peak on `2026-11-28`: `7.58 GB` / `41` caches, `75.8%` of cap) |
| `gh api repos/Jamula/stfc/actions/artifacts?per_page=100` | `2026-12-06T23:07Z` | `HTTP 200 OK` | `0` stored Actions artifacts (`0` bytes) |
| `gh api 'repos/Jamula/stfc/actions/runs?per_page=100'` | `2026-12-06T23:07Z` (and `2026-11-25`–`2026-11-28` pre-cleanup sample) | `HTTP 200 OK` | `104` retained runs on `2026-12-06` (post-cleanup); prior `64.74h` active-dev burst (`2026-11-28`) recorded `300` runs (`~111.2` runs/day pre-Squad removal; `45.6` runs/day = `41.0%` were retired Squad workflows) |
| `git ls-tree -r -l origin/automation-state` | `2026-12-06T23:07Z` | Exit `0` | `137` tracked blobs totaling **`242,521` bytes (`236.8 KiB`)**; `data/discord/game-state` contains `1` placeholder blob (`0` binary bytes in Git vs `100 MB` alert threshold) |
| `ls -1 .github/workflows/*.yml` | `2026-12-06T23:07Z` | Exit `0` | **`19` active workflow files** on `main` (all `11` Squad workflows already retired) |
| `gh variable list --repo Jamula/stfc` | `2026-11-28T03:21Z` (`2026-12-06`: `HTTP 403` integration token scope) | `2026-11-28`: Exit `0`; `2026-12-06`: `403` | `0` repository Actions variables configured on `2026-11-28` (`AZURE_*` OIDC vars and `AUTO_MERGE_APP_CLIENT_ID` unset); confirmed unchanged behavior on `2026-12-06` via `discord-monitor.yml` failing `9/9` recent preflight runs while `redeem.yml` succeeds `11/11` via `STFC_ACCOUNTS` secret fallback |
| `gh secret list --repo Jamula/stfc --json name` | `2026-11-28T03:21Z` (`2026-12-06`: `HTTP 403` integration token scope) | `2026-11-28`: Exit `0`; `2026-12-06`: `403` | `8` secret names observed on `2026-11-28` (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `DISCORD_BOT_TOKEN`, `STFC_ACCOUNTS`, one `STFC_ACCOUNT_REFRESH_*` override, `STFC_EMAIL`, `STFC_PASSWORD`, `STFC_REFRESH_PAT`); `AZURE_STATIC_WEB_APPS_API_TOKEN` absent (`swa-deploy.yml` skips `deploy`) |
| `gh api orgs/Jamula/settings/billing/{actions,shared-storage}` | `2026-11-28` & `2026-12-06` | `HTTP 410 Gone` / `HTTP 403 Forbidden` | Legacy GitHub billing v1 endpoints are retired (`410`); org enhanced billing (`/organizations/{org}/settings/billing/usage`) requires `admin:org` / billing-manager scope unavailable to session/integration tokens |
| `gh api users/Jamula/settings/billing/actions` & `user/settings/billing/actions` | `2026-11-28` & `2026-12-06` | `HTTP 403 Forbidden` / `HTTP 404 Not Found` | User-scoped billing endpoints do not cover org-owned `Jamula/stfc` |
| Azure Cost Management / SWA / Container Apps / Blob metrics | Not connected | Unmeasured | **Unknown** — requires separately approved owner Azure Reader / Cost Management Reader access |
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

| # | Service / runtime | Source / config | Identity & auth boundary | Region / SKU (where known) | Measurable usage unit | Owner / cost center | Observed live state (`2026-12-06`) | Cost classification |
|---|---|---|---|---|---|---|---|---|
| 1 | **GitHub Actions** (`ubuntu-latest` 4-vCPU public / 2-vCPU private Linux runners) | `.github/workflows/*.yml` (`19` workflows) + dynamic CodeQL, Dependabot, Copilot | Job-scoped `GITHUB_TOKEN`, optional `azure/login` OIDC (`id-token: write`), optional `AUTO_MERGE_APP_*` | GitHub-hosted Linux (`public` repo) | Runner minutes, Actions cache bytes (`1.14 GB / 10 GB`), artifact bytes (`0 B`) | `Jamula` GitHub org | Active (`19` repo workflows; `104` retained runs post-cleanup) | **Verified actual `$0.00/mo`** while public (unlimited standard Linux minutes; cache auto-evicts at `10 GB`) |
| 2 | **Git operational store** (`origin/automation-state`) | Orphan branch updated via detached worktrees (`redeem.yml`, `discord-monitor.yml`, `discord-command-handler.yml`) | `GITHUB_TOKEN` (`contents: write`), `stfc-gift-redeemer` `queue: max` (`100` pending cap) | GitHub Git hosting | Repo size (`12.39 MiB` total; `236.8 KiB` across `137` blobs on `automation-state`) | `Jamula` GitHub org | Active (`data/discord/game-state`: `0` binary bytes in Git) | **Verified actual `$0.00/mo`** (included in GitHub hosting; ~`0.5–1 MiB/yr` text growth) |
| 3 | **Azure Static Web Apps + Managed Functions** (`stfc-control-panel`) | `web/` (Lit 3 + Vite SPA, `80 KiB` gzipped JS budget), `api/` (Azure Functions v4, Node 22 via `api/.nvmrc`), `staticwebapp.config.json`, `scripts/azure/create-swa.sh` | Two-gate auth: SWA `stfc_operator` role + `requireAllowedUser` (`STFC_ALLOWED_USERS`) / `requireOwner` (`STFC_OWNER`); deploy via `AZURE_STATIC_WEB_APPS_API_TOKEN` | `eastus` default (`stfc-control-panel-rg`), **Free SKU** | Egress bandwidth (`100 GB/mo` free), app size (`0.5 GB` free), `25` invited users, Functions calls | Owner Azure sub (`#112`) | `validate-api-node-22` runs in CI; `deploy` skips while `AZURE_STATIC_WEB_APPS_API_TOKEN` is unset; Azure resource presence **unknown** | **Free within caps (`$0.00/mo`)** on Free SKU; live Azure state **unknown** |
| 4 | **Token API Container App** (`pwa-token-api/`) | `pwa-token-api/Dockerfile` (Node 26 HTTP server), `docs/STFC-TOKEN-PWA.md` | Shared bearer `PWA_TOKEN_API_KEY` from SWA gateway + System-Assigned Managed Identity (`Storage Blob Data Contributor` scoped to token container) | Owner Azure sub, Container Apps Consumption (region **unknown**) | vCPU-seconds, GiB-seconds, HTTP requests, image registry storage | Owner Azure sub | Provisioning & `minReplicas` **unknown** (`AZURE_*` vars unset in GitHub) | **Free within caps (`$0.00/mo`) if `minReplicas: 0` + GHCR**; **estimated `$8–$35/mo`** if warm (`minReplicas >= 1`) |
| 5 | **Browser Relay Container App** (`pwa-browser/`) | `pwa-browser/Dockerfile` (Node 26 + headless Chromium Playwright), `docs/STFC-TOKEN-PWA.md` | Internal-only Container Apps ingress + shared `PWA_BROWSER_KEY`; **zero** Blob identity and **zero** public ingress (`maxReplicas: 1` required for in-memory OTP session) | Owner Azure sub, Container Apps Consumption (region **unknown**) | vCPU-seconds, GiB-seconds during OTP capture (~`60–120s`/login) | Owner Azure sub | Provisioning & `minReplicas` **unknown** | **Free within caps (`$0.00/mo`) if `minReplicas: 0`**; **estimated `$16–$35/mo`** if kept warm (`minReplicas >= 1`) |
| 6 | **Azure Blob Storage + Entra OIDC** (`accounts.json`) | Read by `redeem.yml` & `discord-monitor.yml` via `scripts/azure-token-preflight.ts`; migrated by `refresh-token.yml`; ETag-written by `pwa-token-api/` | Entra Federated Credential (`Storage Blob Data Reader` on `repo:Jamula/stfc:ref:refs/heads/main`) + separate `AZURE_MIGRATION_CLIENT_ID` (`Storage Blob Data Contributor`) | Owner Azure Storage account, Hot LRS (region **unknown**) | Stored GB (`<10 KiB` JSON), read/write txns (`~100–4,500` reads/mo), outbound egress GB | Owner Azure sub | `redeem.yml` currently uses `STFC_ACCOUNTS` secret fallback; `discord-monitor.yml` fails Azure preflight (`9/9` recent runs) | **Estimated `$0.01–$0.03/mo`** (`<$0.36/yr`) at Hot LRS rates when active; live Azure spend **unknown** |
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
| `auto-merge.yml` | `schedule: */15 * * * *`, `pull_request_target`, `workflow_dispatch` | `2,880+` | `8s` (`26/26` ok) | `1 min` | `300 – 450` | `2,880+` | No-ops in `~8s` when `AUTO_MERGE_APP_CLIENT_ID` is unset |
| `discord-monitor.yml` | `schedule: 15 */4 * * *`, `workflow_dispatch` | `180` | `35s` (`0/9` ok — Azure preflight) | `1 min` | `67 – 180` | `180` | Shares `stfc-gift-redeemer` `queue: max`; requires `AZURE_*` vars |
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
| **GitHub Actions** | Runner checkout/npm traffic included (`$0`) | Default GitHub log/artifact retention (`90` days); manual `cleanup-old-runs.yml` (`default: 3d`); Actions cache `10 GB` LRU auto-eviction (`1.14 GB` used) | Low — zero retained artifacts (`0 B`), cache auto-evicts without overage |
| **`origin/automation-state` Git branch** | Git fetch/push included (`$0`) | Permanent Git history (`236.8 KiB` current tree; `108+` daily digests + `redeem-history.md`) | Low (~`0.5–1 MiB/yr` text); guarded by `storage-size-monitor.yml` at `100 MB` |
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
| **GitHub Actions cache & artifacts** | **`$0.00/mo`** (`1.14 GB` cache, `0 B` artifacts) | `10 GB` cache (LRU auto-evicted); `500 MB–2 GB` artifacts | `$0.00/mo` | None (measured via GitHub API) | `$0.00/yr` |
| **Azure Static Web Apps + Functions** | — (`deploy` skipped) | Free SKU: `$0.00/mo`, `100 GB` egress, `0.5 GB` app, `25` users | `$0.00/mo` | Whether `stfc-control-panel` is provisioned and on Free vs Standard SKU (`#112`) | `$0.00/yr` |
| **Azure Container Apps (`pwa-token-api` + `pwa-browser`)** | — | Consumption free grant: `180k` vCPU-s, `360k` GiB-s, `2M` req/mo per Azure sub | `$0.00/mo` *(only if `minReplicas: 0`)* | Whether Container Apps are deployed and their live `minReplicas` setting | `$0.00/yr` *(scale-to-zero)* |
| **Container Registry (GHCR vs ACR)** | — | `ghcr.io` container image storage & bandwidth currently free (including private images; the `500 MB` private cap applies to other GitHub Packages registries, not GHCR) | `$0.00/mo` *(using `ghcr.io`)* | Whether an Azure Container Registry (`$5.00/mo` Basic) exists in `stfc-control-panel-rg` | `$0.00/yr` *(GHCR)* |
| **Azure Blob Storage + Entra OIDC** | — *(unmeasured; OIDC vars unset in repo)* | Entra OIDC `$0.00/mo` | `$0.01 – $0.03/mo` *(Hot LRS when enabled)* | Live storage account existence, tier, billing, and shared workloads | `$0.12 – $0.36/yr` |
| **Cloudflare Worker (`stfc-discord-bridge`)** | — | `100,000` req/day, `10 ms` CPU/req free | `$0.00/mo` | Whether owner account is on Workers Free or Workers Paid (`$5/mo`) | `$0.00/yr` *(Free)* |
| **Cloudflare R2 (`stfc-game-state`)** | — | `10 GB-mo`, `1M` Class A, `10M` Class B, `$0` egress | `$0.00/mo` *(under `10 GB`)* | Actual R2 bucket bytes, object count, and lifecycle policy (`#158`, `#164`) | `$0.00/yr` *(under `10 GB`)* |
| **Total baseline** | **`$0.00/mo` verified GitHub** | — | **`$0.00 – $0.05/mo`** | **Azure & Cloudflare live billing unknown** | **`$0.00 – $0.60/yr`** |

### 3.2 Sensitivity analysis (storage, CI runs, bandwidth, idle compute)

| Sensitivity axis | Scenario / driver | Monthly delta | Annual delta | Mitigation |
|---|---|---:|---:|---|
| **CI runs (visibility & cron)** | Repo stays **public** (current state) | `$0.00/mo` | `$0.00/yr` | None required |
| **CI runs (private repo, untuned crons)** | Repo switches to **private**; nominal `redeem.yml` (`4,320` min) + `auto-merge.yml` (`2,880` min) + `discord-monitor.yml` (`180` min) + CI (`~300` min) = `~7,680` min/mo vs `2,000` Free / `3,000` Pro included, `$0.006/min` Linux overage | `+$28.08 – $34.08/mo` *(nominal)*; `+$0 – $6/mo` *(with cron underdelivery)* | `+$337 – $409/yr` *(nominal)* | Set `redeem.yml` to `*/30` (`1,440` min/mo) and remove `*/15` cron from `auto-merge.yml` → total `~1,850` min/mo (`$0.00/mo` inside Free `2,000` min cap) |
| **Storage (Cloudflare R2 `retention: "owner-decision-pending"`)** | `stfc-game-state` grows to `25 GB` / `100 GB` / `500 GB` at `$0.015/GB-mo` beyond `10 GB` free | `+$0.23` / `+$1.35` / `+$7.35/mo` | `+$2.70` / `+$16.20` / `+$88.20/yr` | Enable free R2 object-lifecycle expiration (`90–180` days) before hitting `8 GB` (`#164`) |
| **Storage (GitHub Actions cache / Git)** | Actions cache exceeds `10 GB` | `$0.00/mo` | `$0.00/yr` | LRU auto-eviction prevents overage; prune stale caches above `8.5 GB` to protect CI hit rates |
| **Bandwidth / egress** | Operator SWA dashboard (`<1 GB/mo`) + Azure Blob `accounts.json` (`<50 MiB/mo`) + R2 (`$0` egress) vs 10× traffic spike | `$0.00/mo` *(stays `<5%` of `100 GB` free caps)*; SWA Standard upgrade if forced = `+$9.00/mo` | `$0.00/yr` *(or `+$108/yr` if Standard SKU)* | Keep SWA on Free SKU (`<80 KiB` gzipped bundle); keep game-state media on R2 (`$0` egress) |
| **Idle compute & registry (highest risk)** | `pwa-token-api` + `pwa-browser` left warm at `minReplicas: 1` (0.5–1.0 vCPU / 1–2 GiB 24/7) + ACR Basic (`$5/mo`) | **`+$29.00 – $75.00/mo`** | **`+$348 – $900/yr`** | Enforce `minReplicas: 0`, `maxReplicas: 1`, and `ghcr.io` images — or skip hosted PWA containers and use local `npm run recover-auth` |

> **Key finding:** Accidental always-on Container Apps (`minReplicas >= 1`) or
> an unused ACR Basic registry (`$29–$75/mo`) dominates total TCO by **three
> orders of magnitude** over active operational storage and CI (`$0.00–$0.05/mo`).

---

## 4. Consolidation options & tradeoff assessment

This section compares the **zero-service-change baseline (Option 0)** against
three concrete consolidation paths across all six required evaluation
dimensions:

| Dimension | Option 0: Zero-Service-Change Baseline (Status Quo) | Option 1: Bounded Simplification — **Phase A (Recommended Now)** | Option 2A: Consolidated Cloudflare Edge Host — **Phase B Variant** | Option 2B: Consolidated `.NET LTS` Aspire Host — **Phase B Variant** |
|---|---|---|---|---|
| **Topology** | `19` Actions workflows + `automation-state` Git branch + Azure SWA/Functions + 2 Container Apps + Azure Blob + CF Worker + R2 | Keep `src/` CLI, SWA Free, CF Worker + R2; **do not keep warm Container Apps** (enforce `minReplicas: 0` + `ghcr.io`, or use local `npm run recover-auth` / `scripts/refresh-account.ts`); resolve `discord-monitor.yml` Azure preflight drift; add zero-cost alerts & R2 lifecycle policy | Single Cloudflare Worker (`fetch` + `scheduled` Cron Triggers) + **D1 / KV** state + **R2** media + Worker Secrets/KV for tokens + read-only MCP endpoint (`#453`) | Single **C# `.NET LTS` Aspire** host (Azure Container Apps Consumption or Functions Isolated) + **Azure Table Storage** + **Key Vault / Blob** + read-only MCP endpoint (`#453`) |
| **Expected TCO** | `$0.00–$0.05/mo` *(risk of `$29–$75/mo` if CA warm or ACR Basic is enabled)* | **`$0.00–$0.03/mo` (`<$0.36/yr`)** on public repo (`$0.00/mo` if private after cron tuning) | **`$0.00–$5.00/mo` (`$0–$60/yr`)** (Workers Free/Paid + D1/KV/R2 free caps; independent of GitHub repo visibility) | **`$0.00–$15.00/mo` (`$0–$180/yr`)** (Azure Consumption free grant vs timer/warm compute) |
| **Security & owner-only privacy boundary** | Strong credential isolation (OIDC read-only Blob, `requireOwner`, internal-only `pwa-browser`, Ed25519 Discord verify), **but** `automation-state` history & digests are publicly readable while repo is public | **Preserves all existing boundaries** while preventing accidental paid/exposed Container App drift and adding a tested redacted threshold/summary helper (`scripts/tco-monitor.ts`) for operator reporting | **Improves data privacy**: moves `redeem-history`, cursors, and digests off public `automation-state` into private D1/KV; collapses cross-cloud token fan-out | **Improves data privacy & single-cloud IAM**: moves operational state into private Azure Table/Blob under Entra Managed Identity; removes Cloudflare/GitHub cross-cloud secrets |
| **Uptime & schedule reliability** | GitHub cron underdelivery (`#184`: ~`1.55/hr` observed vs `6/hr` nominal); `discord-monitor.yml` currently fails `9/9` preflight runs while `AZURE_*` vars are unset; `stfc-gift-redeemer` `queue: max` (`100` cap) | Fixes `discord-monitor.yml` preflight noise (enable `AZURE_*` vars or pause schedule) and keeps proven `automation-state-race.test.ts` serialization; GitHub cron jitter remains acceptable for daily gifts | **Highest schedule determinism**: Cloudflare Cron Triggers execute on-time without GitHub runner queue lag; Discord slash commands answer in `<200 ms` directly (no `repository_dispatch`) | **High schedule determinism**: native Azure Timer Triggers + direct HTTPS Discord endpoint without `repository_dispatch` queuing |
| **Recovery (RPO / RTO & token refresh)** | Forward-only `git revert` on `automation-state`; token recovery via `npm run recover-auth` / `scripts/refresh-account.ts` or optional hosted PWA (`pwa-browser` restart cancels in-memory OTP cleanly) | Identical RPO/RTO; clarifies local `npm run recover-auth` as zero-cost primary recovery unless mobile OTP capture is actively required (with `minReplicas: 0`) | D1 point-in-time recovery; **R2 lacks native object versioning**, so media recovery requires a tested backup/restore policy (cost and retention assessed before adopting Option 2A); token refresh via local CLI pushing Worker secret/KV, or Cloudflare Browser Rendering (`10` browser min/day & `3` concurrent browsers included on Workers Free; Workers Paid `$5/mo` only if exceeding free limits) | **Azure Table Storage has no native point-in-time restore** (and geo-replication does not protect against deletions or overwrites), so adopting Option 2B requires a tested Table backup/restore policy and separately configured Blob recovery (retention, RPO/RTO, and costs assessed beforehand); native Playwright sidecar (`minReplicas: 0`) in same Aspire deployment or local `npm run recover-auth` |
| **Operational complexity** | **High surface area** (`6` runtimes across GitHub, Azure, Cloudflare), though low day-to-day churn once configured | **Moderate-Low** — eliminates unverified warm-container risk and failing preflight noise with zero runtime rewrite; preserves single-repo test & typecheck gates | **Low runtime surface** (`1` cloud plane for automation + Discord + MCP), but adds WinterCG runtime constraints (no Node `fs`, no Playwright, ONNX RAG needs external/edge adaptation) | **Low runtime surface** (`1` cloud plane, single Entra IAM, aligned with repo preference for `.NET LTS` on new systems), but introduces a second language stack if `src/` is partially retained |
| **Migration effort** | None | **Low (hours, zero rewrite)** — operator verification checklist + zero-cost alerts + optional cron/schedule cleanup | **Medium-High (1–2 weeks)** — port `src/` redeem/discord skills off Node `fs`, replace Git-branch state with D1/KV, adapt SWA dashboard readers | **High (2–3 weeks)** — rewrite TypeScript automation skills in C# `.NET LTS` + migrate `automation-state` history/digests to Azure Table Storage |
| **Reversibility** | Baseline | **Immediate** (`git revert`; zero data migration) | **Moderate** — export D1/KV state back to `automation-state` Markdown/JSON and re-enable Actions crons | **Moderate** — export Azure Table/Blob state back to `automation-state` Markdown/JSON and re-enable Actions crons |

---

## 5. Written recommendation, prioritized savings & acceptance gates

### 5.1 Zero-service-change baseline

If **zero changes** are made today:
- Verified GitHub spend remains **`$0.00/mo`** while `Jamula/stfc` stays public.
- Expected cloud spend remains **`$0.00–$0.05/mo`** **if and only if** no
  always-on Container Apps (`minReplicas >= 1`) or ACR Basic registry are
  currently provisioned in Azure.
- Operational papercuts persist: `discord-monitor.yml` fails every 4 hours on
  missing `AZURE_*` variables (`9/9` recent runs), `auto-merge.yml` executes
  no-op `*/15` sweeps while `AUTO_MERGE_APP_CLIENT_ID` is unset, and live
  Azure/Cloudflare spend remains unmonitored against accidental drift.

### 5.2 Prioritized recommendations & expected savings range

| Priority | Action | Expected monthly savings / risk avoidance | Annualized impact | Owner prerequisite / gate |
|---|---|---:|---:|---|
| **P0 (Phase A)** | **Audit & enforce `minReplicas: 0`, `maxReplicas: 1`, and `ghcr.io` on `pwa-token-api` / `pwa-browser`** (or keep both unprovisioned and rely on local `npm run recover-auth`) | **`$29.00 – $75.00/mo` risk avoided** (`$0.00/mo` active cost) | **`$348 – $900/yr` risk avoided** | Owner Azure CLI/Portal read check (`az containerapp show --query properties.template.scale`) |
| **P1 (Phase A)** | **Enable zero-cost budget & storage alerts** (Azure `$1/$5` Cost Management budget email alert on `stfc-control-panel-rg`, Cloudflare R2 `8 GB` check + `90–180d` lifecycle rule once `#164` approves retention, plus wiring `scripts/tco-monitor.ts` alert evaluation for cache/runs/storage) | **`$0.00/mo` monitoring cost**; limits R2 storage growth (`$0.23–$7.35/mo` avoided once lifecycle expires objects) & alerts on Azure spend drift within 24h | Early warning for operator response (Azure budget emails notify only — they do not enforce a hard spending cap; charges continue until remediated) | Owner portal setup (Azure Cost Management + Cloudflare R2 lifecycle) |
| **P2 (Phase A)** | **Resolve idle/failing cron waste** — either configure the 6 `AZURE_*` OIDC variables (`docs/STFC-TOKEN-PWA.md`) or pause `discord-monitor.yml`'s schedule; remove `*/15` cron from `auto-merge.yml` while `AUTO_MERGE_APP_CLIENT_ID` is unset (and tune `redeem.yml` to `*/30` before any private-repo switch) | `$0.00/mo` public / **`$28–$34/mo` avoided if private** | `$0/yr` public / **`$337–$409/yr` avoided if private** | Explicit PR + pinning-test update for any workflow edit |
| **P3 (Phase B — Deferred)** | **Defer single-plane runtime consolidation (Option 2A Cloudflare Edge or Option 2B C# `.NET LTS` Aspire)** until an explicit gate below triggers | `$0` immediate cash savings vs Phase A (pays back in privacy, cron determinism, and `#453` MCP hosting) | Architecture & ops consolidation | **Do not start** until one of the Phase B acceptance gates below is approved |

### 5.3 Explicit assumptions

1. `Jamula/stfc` remains a **public** GitHub repository under the `Jamula` org.
2. Provider published free-tier allowances remain as documented (GitHub public
   unlimited standard Linux minutes + `10 GB` LRU cache; Azure SWA Free `100 GB`
   egress; Azure Container Apps Consumption `180k` vCPU-s / `360k` GiB-s free
   grant per subscription; Cloudflare Workers `100k` req/day; Cloudflare R2
   `10 GB` storage + `$0` egress).
3. Actual Azure and Cloudflare invoices remain **unknown** until an authorized
   owner session inspects the Azure subscription and Cloudflare account directly.
4. No paid third-party APM, log aggregator, or cloud monitoring agent is
   introduced.

### 5.4 Acceptance gates

- **Phase A completion gate:**
  1. Owner verifies Azure `stfc-control-panel-rg` has zero warm-idle Container
     Apps (`minReplicas: 0` or not provisioned), SWA is on Free SKU (`#112`),
     and no unused ACR Basic registry exists.
  2. Owner verifies Cloudflare `stfc-game-state` R2 bucket size (`#158`) and
     sets an Azure Cost Management `$1 / $5` budget email alert.
  3. Any subsequent workflow cron edit lands with updated structural pinning
     tests (`npm test` + `npm run typecheck` green).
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
| **GitHub Actions cache** | `active_caches_size_in_bytes` | **`>= 8.5 GB`** (`85%`) | `10 GB` LRU cap | **Proposed / library threshold:** `evaluateTcoAlerts()` in `scripts/tco-monitor.ts` (not yet scheduled); manually probe via `gh api repos/Jamula/stfc/actions/cache/usage` and prune stale branch caches with `gh cache delete` |
| **GitHub Actions run history** | Retained `workflow_runs` count | **`>= 1,000` runs** | Manual prune | **Proposed / library threshold + manual cleanup:** `evaluateTcoAlerts()` threshold; dispatch `.github/workflows/cleanup-old-runs.yml` (`older_than_days: 7`) |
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
  keys/SAS signatures, Cloudflare account IDs, email addresses, and private
  STFC account/alliance/player/balance fields before stdout or step summary
  output.
