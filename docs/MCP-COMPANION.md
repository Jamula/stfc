# STFC Companion Read-Only MCP Server (Phase 1)

> Issue `#453` (`[M04.02 P1]`) thin-slice implementation: an authenticated,
> strictly **read-only** Model Context Protocol (MCP) server exposing existing
> STFC automation artifacts to ChatGPT and GitHub Copilot without duplicating
> game logic, touching private tokens, or enabling any write actions.

---

## 1. Scope & Phase Boundary

### Delivered in Phase 1 (this implementation)

| Tool name | Purpose | Read-only annotations |
|---|---|---|
| `get_system_health` | Timestamped health for `redeem`, `discord`, `dashboard`, and `tokenSource`; explicitly reports `healthy`, `degraded`, `stale`, `skipped`, `unknown`, or `unavailable`. | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` |
| `get_redeem_codes` | Deduplicated promo-code catalog with normalized code, first/last timestamps, provenance URLs, reported Ops restrictions, and last known attempt outcome. Explicitly distinguishes *reported*, *attempted*, *successfully redeemed*, *dead*, and *suppressed*. | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` |
| `get_redeem_history` | Account-scoped, redacted gift-claim history from `docs/redeem-history.md` correlated with `redeem` workflow run provenance. | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` |

### Explicitly Out of Scope for Phase 1 (Phase 2 — Separately Gated)

Phase-2 read-only tools are **not** registered or counted as delivered by Phase 1:

- `get_game_state` — gated by `#158` (game-state ingestion/normalization)
- `recommend_crew` — gated by `#416` (personalized officer dataset & roster extraction)
- `get_progression_plan` — gated by `#416`
- `search_game_knowledge` — Phase-2 read-only follow-up

Write-capable tools (claiming gifts, redeeming codes, modifying files, dispatching workflows, triggering browser login, or mutating tokens) are **permanently excluded** from this server.

---

## 2. Source Ownership & Exact Tool Contracts

All data is read exclusively through `src/mcp/dataSource.ts` (`LocalFilesystemDataSource` or `GitHubReadOnlyDataSource`), which enforces a strict path allowlist (`normalizeAndAssertAllowedPath`) and performs HTTP `GET` / filesystem `readFile` only.

### 2.1 `get_system_health`

- **Owned sources**:
  - `redeem`: `docs/redeem-history.md` (`automation-state`), `data/redeem-degraded-state.json` (`automation-state`), `redeem.yml` workflow runs / `data/runs/*.json`
  - `discord`: `config/discord-allowlist.json` (`main`), `data/discord/cursors.json` (`automation-state`), newest `data/digests/YYYY-MM-DD.md` (`DIGEST_STATE_V1`), `discord-monitor.yml` workflow runs (reuses `formatPromoScanStatus` from `src/discord/scanStatus.ts` and Zod schemas from `src/discord/schemas.ts`)
  - `dashboard`: `swa-deploy.yml` production deployment runs (`push` to `main` only; `pull_request` preview/teardown runs are surfaced separately in `signals` and never degrade or refresh production health)
  - `tokenSource`: remains explicitly `unknown` until a recurring non-secret health signal from `#451` exists (`refresh-token.yml` is a one-time Blob migration workflow and ongoing updates happen in the PWA; MCP **never** accesses `STFC_ACCOUNTS_FILE`, Azure Blob Storage, `.env`, or raw JWTs)
- **Input schema**:
  ```json
  {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "staleThresholdsHours": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "redeem": { "type": "number", "minimum": 0.1, "maximum": 720 },
          "discord": { "type": "number", "minimum": 0.1, "maximum": 720 },
          "dashboard": { "type": "number", "minimum": 0.1, "maximum": 2160 },
          "tokenSource": { "type": "number", "minimum": 0.1, "maximum": 720 }
        }
      },
      "includeSubsystemDetails": { "type": "boolean" }
    }
  }
  ```
- **Output contract (`schemaVersion: "1.0.0"`)**:
  - `overallStatus`: `"healthy" | "degraded" | "stale" | "unknown" | "unavailable"` (worst-of across subsystems; never returns `"healthy"` if any subsystem is `unknown`, `unavailable`, `stale`, or `degraded`)
  - `subsystems.{redeem,discord,dashboard,tokenSource}`: `{ status, observedAt, ageSeconds, staleThresholdSeconds, summary, provenance[], signals }`
  - `provenance[]`, `notes[]`, `readOnly: true`, `generatedAt`

### 2.2 `get_redeem_codes`

- **Owned sources**:
  - `promo-codes.txt` (`automation-state` / local checkout) — parses inline Ops restrictions (`# Ops 55+`, `# Ops 51-54`, etc.)
  - `data/promo-code-dead.json` (`automation-state`)
  - `data/discord/candidates.jsonl` (`automation-state`)
  - `data/discord/cooldowns.json` (`automation-state`)
  - `data/discord/suppression.json` (`main`, operator-curated)
  - Recent `data/digests/YYYY-MM-DD.md` (`DIGEST_STATE_V1`)
- **Input schema**:
  ```json
  {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "status": {
        "type": "string",
        "enum": [
          "all",
          "reported_only",
          "attempted_not_redeemed",
          "successfully_redeemed",
          "dead_invalid_or_expired",
          "suppressed",
          "active_candidates"
        ]
      },
      "code": { "type": "string", "minLength": 1, "maxLength": 32 },
      "includeDead": { "type": "boolean" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
      "offset": { "type": "integer", "minimum": 0, "maximum": 10000 }
    }
  }
  ```
- **Truthful lifecycle distinction**:
  - `reported` vs `attempted` vs `successfullyRedeemed` booleans are returned independently.
  - A code listed only in `promo-codes.txt` reports `lifecycleState: "reported_only"`, `attempted: false`, `successfullyRedeemed: false`, `lastKnownAttempt.validationStatus: "unverified_not_attempted"`.
  - When all upstream sources fail, `availability: "unavailable"` is returned with an empty `codes` array (never fabricated validity).

### 2.3 `get_redeem_history`

- **Owned sources**:
  - `docs/redeem-history.md` (`automation-state` / local checkout)
  - `redeem.yml` workflow runs / `data/runs/*.json` for ±15-minute run correlation
- **Input schema**:
  ```json
  {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "account": { "type": "string", "minLength": 1, "maxLength": 64 },
      "since": { "type": "string" },
      "until": { "type": "string" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
      "offset": { "type": "integer", "minimum": 0, "maximum": 10000 }
    }
  }
  ```
- **Account scope & seed truthfulness**:
  - Account access is verified via `assertAccountAccess(principal, input.account)` **before** reading history files. Non-owner callers requesting an out-of-scope account receive `403 ACCOUNT_SCOPE_DENIED`.
  - When only the frozen `main` seed file is present (zero claim rows + seed banner), `dataFreshness: "seed_empty"` and `availability: "partial"` are returned explicitly.

---

## 3. Security, Privacy & Operational Controls

1. **Read-only boundary (enforced statically & at runtime)**:
   - `tests/mcp/security.test.ts` scans all files under `src/mcp/` to verify zero imports from `src/api/`, `src/skills/`, `src/lib/accounts.ts`, `pwa-token-api/`, or `pwa-browser/`, and zero filesystem write calls.
   - `normalizeAndAssertAllowedPath` blocks `.env`, `accounts.json`, `data/discord/game-state/*`, private R2 objects, and `..` path traversal.
2. **Authentication & authorization (`src/mcp/auth.ts`)**:
   - **Fail-closed**: if `STFC_ALLOWED_USERS` is empty or no auth method is configured, all requests return `401 AUTH_NOT_CONFIGURED`.
   - **Bearer token auth**: `Authorization: Bearer <token>` matched via SHA-256 + `crypto.timingSafeEqual` against `STFC_MCP_TOKENS`; requires allowlisted `principal` and `"mcp:read"` scope. Non-owner tokens cannot escalate to wildcard `"*"` account scope.
   - **Optional SWA principal auth**: `X-MS-CLIENT-PRINCIPAL` (reusing `parsePrincipal` from `api/src/_lib/auth.ts`) is accepted **only** when `STFC_MCP_TRUST_SWA_PRINCIPAL=true` behind Azure SWA / a trusted gateway, and requires both `STFC_ALLOWED_USERS` membership and the `stfc_operator` role.
3. **Data minimization, redaction & payload bounds (`src/mcp/redact.ts`)**:
   - Every tool response passes through `serializeBoundedPayload()` before returning.
   - Scrubs JWTs, `Authorization: Bearer` headers, GitHub/AWS/API tokens, cookies, identifying IDs (`account_id`, `player_id`, `user_id`, `alliance_id`, `order_id`, `balance`, 17–20 digit snowflakes in free text), private R2 URLs, private Azure Blob URLs, `data/discord/game-state/*` paths, and confidential store keys (`receipt`, `price_cents`, `access_token`, etc.).
   - Preserves validated HTTPS provenance URLs (`github.com`, `discord.com/channels`, `reddit.com`) with query strings stripped.
   - Enforces a 64 KiB max response byte budget (`DEFAULT_MAX_PAYLOAD_BYTES`) and caps per-entry gifts to 25 items, deterministically setting `truncated: true` when trimmed.
4. **Rate limiting (`src/mcp/rateLimit.ts`)**:
   - Sliding-window limiter: default **30 requests/minute per principal** and **120 requests/minute global** (`STFC_MCP_RATE_LIMIT_PER_MIN`).
   - Exceeded calls return HTTP `429 Too Many Requests`, `Retry-After` header, and JSON-RPC error `-32029`.
   - HTTP transport rejects request bodies > 64 KiB (`413`) and JSON-RPC batch arrays (`400`) to prevent amplification.
5. **Redacted audit events (`src/mcp/audit.ts`)**:
   - Emits `AuditEvent` v1 JSONL records (`schema_version: "1"`, `ts`, `actor`, `action`, `request_id`, `result`, `latency_ms`, `surface: "chat"`, `workflow: null`, `run_id: null`, `correlation_id: null`, `error_code`, `transport`) to `stderr`.
   - Prompts, raw arguments, tokens, raw error text, and response bodies are **never** logged.

---

## 4. Supported Transports & Client Configuration

MCP protocol versions negotiated: `2025-06-18`, `2025-03-26` (default), `2024-11-05`.

### 4.1 Local Stdio (GitHub Copilot CLI & VS Code Copilot Chat)

Run locally using Node 26 (`npm run mcp:stdio`). Provide credentials via environment variables (never commit tokens to repo files):

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "stfc_mcp_token",
      "description": "STFC companion MCP bearer token",
      "password": true
    }
  ],
  "servers": {
    "stfc-companion": {
      "type": "stdio",
      "command": "npm",
      "args": ["run", "--silent", "mcp:stdio"],
      "env": {
        "STFC_ALLOWED_USERS": "cyrusjamula",
        "STFC_OWNER": "cyrusjamula",
        "STFC_MCP_AUTH_TOKEN": "${input:stfc_mcp_token}",
        "STFC_MCP_TOKENS": "[{\"token\":\"${input:stfc_mcp_token}\",\"principal\":\"cyrusjamula\",\"scopes\":[\"mcp:read\"],\"allowedAccounts\":\"*\"}]",
        "STFC_MCP_DATA_SOURCE": "github",
        "GITHUB_TOKEN": "<REDACTED_READONLY_GITHUB_PAT>"
      }
    }
  }
}
```

For offline/local checkout inspection, set `"STFC_MCP_DATA_SOURCE": "local"` (and optionally `"STFC_MCP_STATE_ROOT": "/path/to/automation-state-worktree"`).

### 4.2 Remote Streamable HTTP (ChatGPT Connectors & Remote Copilot MCP)

Start the Streamable HTTP server (`POST /mcp`, unauthenticated `GET /healthz`):

```bash
STFC_ALLOWED_USERS="cyrusjamula" \
STFC_OWNER="cyrusjamula" \
STFC_MCP_TOKENS='[{"token":"<REDACTED_MCP_TOKEN>","principal":"cyrusjamula","scopes":["mcp:read"],"allowedAccounts":"*"}]' \
STFC_MCP_DATA_SOURCE="github" \
STFC_MCP_ALLOWED_ORIGINS="https://chatgpt.com" \
STFC_MCP_HOST="127.0.0.1" \
STFC_MCP_PORT="8787" \
npm run mcp:http
```

**ChatGPT remote MCP connector compatibility (OAuth 2.1 pending)**:
- OpenAI's documented ChatGPT custom MCP server setup (<https://developers.openai.com/api/docs/guides/custom-mcp-server>) supports **OAuth 2.1 (with PKCE)** or unauthenticated servers, and does **not** expose a static Custom Header / Bearer Token form in the ChatGPT UI.
- Because this Phase-1 server fails closed and requires authenticated credentials (and must never run unauthenticated), **direct ChatGPT custom connector connectivity is pending an OAuth 2.1 authorization front-end** (e.g., an OAuth 2.1 broker in front of `POST /mcp` issuing scoped `mcp:read` access tokens verified by this server) before live ChatGPT verification can be marked complete.
- Static Bearer token auth over Streamable HTTP (`POST /mcp`) is immediately usable by GitHub Copilot remote HTTP MCP clients, API/SDK MCP clients, and authenticated reverse proxies.

**GitHub Copilot remote HTTP MCP config** (`.vscode/mcp.json` or Copilot CLI MCP config):

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "stfc_mcp_token",
      "description": "STFC companion MCP bearer token",
      "password": true
    }
  ],
  "servers": {
    "stfc-companion-remote": {
      "type": "http",
      "url": "https://<deployed-host>/mcp",
      "headers": {
        "Authorization": "Bearer ${input:stfc_mcp_token}"
      }
    }
  }
}
```

---

## 5. Low-Cost Deployment Options & Quantified Hosting Spend

**No cloud resources are provisioned by this change.** Before authorizing deployment, compare the four low-cost hosting options for personal companion traffic (~50–500 MCP tool calls/month):

| Option | Runtime & Auth | Estimated Monthly Spend | Pros / Trade-offs |
|---|---|---|---|
| **A. Local Stdio / Codespace** | Local Node 26 via `npm run mcp:stdio` | **$0.00 / mo** | Zero cloud footprint; ideal for VS Code & Copilot CLI; cannot serve ChatGPT cloud connectors without a tunnel. |
| **B. Cloudflare Workers (Recommended for ChatGPT + remote Copilot)** | Worker serving `POST /mcp` over Streamable HTTP + `GitHubReadOnlyDataSource` (`fetch` only), Bearer token secret via `wrangler secret` | **$0.00 / mo** (Workers Free: 100k req/day, 10 ms CPU/req) or **$5.00 / mo** (Workers Paid if higher CPU/subrequest budgets needed) | Global HTTPS out of the box, zero cold-start latency, co-located with existing `worker/` Cloudflare account; requires thin Worker entry adapter (no Node `fs`). |
| **C. Azure Container Apps (Consumption, scale-to-zero)** | Node 26 container running `npm run mcp:http` with external HTTPS ingress, `minReplicas: 0` | **$0.00 – $2.00 / mo** (within Azure free grant: 180k vCPU-s, 360k GiB-s, 2M HTTP req/mo; minor ACR/log ingestion if enabled) | Runs `src/mcp/main.ts` unmodified; ~2–4s cold start from zero replicas; shares Azure environment with `pwa-token-api/`. |
| **D. Existing Azure Static Web Apps Functions (`api/`)** | Add `/api/mcp` HTTP Function behind SWA auth / Bearer header | **$0.00 / mo** (within existing Free SWA + Consumption Functions grant) | Reuses existing SWA host; constrained by Node 22 Functions runtime (`api/.nvmrc`) and SWA 45s proxy timeout; requires careful SWA routing so Bearer-authenticated ChatGPT clients are not redirected to GitHub OAuth login. |

**Recommendation before provisioning**:
- Use **Option A (`$0/mo`)** immediately for GitHub Copilot CLI / VS Code.
- When ready for remote ChatGPT access, approve **Option B (Cloudflare Workers Free, `$0/mo`)** or **Option C (Azure Container Apps scale-to-zero, `~$0–$2/mo`)** in a dedicated deployment PR after confirming live `automation-state` and `#451` health signals.

---

## 6. Staged Protocol Verification Evidence

Captured on `2026-12-06` against the real repository checkout (`promo-codes.txt`, `config/discord-allowlist.json`, `docs/redeem-history.md`, `data/redeem-degraded-state.json`) using both real Streamable HTTP (`POST /mcp`) and real Stdio (`tsx src/mcp/main.ts --transport=stdio`) transports:

1. **Unauthenticated `POST /mcp` denial**:
   - Request: `POST /mcp` without `Authorization` header
   - Response: HTTP `401`, `WWW-Authenticate: Bearer realm="stfc-companion-mcp"`, JSON-RPC error `-32001` (`UNAUTHENTICATED`), redacted `stderr` audit event (`actor: "anonymous"`, `result: "denied"`, `error_code: "UNAUTHENTICATED"`).
2. **Handshake & tool discovery (`initialize` → `notifications/initialized` → `tools/list`)**:
   - Negotiated `protocolVersion: "2025-03-26"`, `serverInfo: { "name": "stfc-companion-mcp", "version": "0.1.0" }`.
   - `notifications/initialized` returned HTTP `202` with empty body (and zero stdout lines on stdio).
   - `tools/list` returned exactly `["get_system_health", "get_redeem_codes", "get_redeem_history"]`, all with `readOnlyHint: true`, `destructiveHint: false`.
3. **Authorized tool calls**:
   - `get_system_health`: returned `overallStatus: "unknown"`, `discord.status: "skipped"` (0 enabled allowlist channels), `redeem.status: "unknown"` (frozen `main` seed + no live workflow runs), `dashboard.status: "unknown"`, `tokenSource.status: "unknown"` (`secretAccessAttempted: false`).
   - `get_redeem_codes` (`{ "limit": 3 }`): parsed 39 deduplicated codes from `promo-codes.txt`, returned 3 with `truncated: true`, parsed Ops restrictions (e.g. `FCP2` → `Ops 55+`), and truthfully reported `attempted: false`, `successfullyRedeemed: false`, `validationStatus: "unverified_not_attempted"`.
   - `get_redeem_history` (`{ "limit": 5 }`): returned `dataFreshness: "seed_empty"`, `availability: "partial"`, `entries: []`, noting that live history lives on `automation-state`.
4. **Negative security checks**:
   - Calling disallowed tool `claim_gifts` returned JSON-RPC `-32602` (`UNKNOWN_OR_DISALLOWED_TOOL`).
   - Scoped caller querying out-of-scope account returned HTTP `200` with MCP tool error `isError: true`, `ACCOUNT_SCOPE_DENIED` (and redacted `denied` audit event).
   - Exceeding per-principal limit returned HTTP `429`, `Retry-After` header, and JSON-RPC `-32029` (`RATE_LIMITED`).
   - All 6 emitted `AuditEvent` v1 lines on `stderr` contained zero bearer tokens, zero arguments, and zero response payloads.
