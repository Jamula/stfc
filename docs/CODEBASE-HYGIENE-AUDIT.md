# Codebase Hygiene & Dead-Code Audit

- **Tracking issue:** [#454](https://github.com/Jamula/stfc/issues/454)
- **Audited `main` baseline:** `f141c67` (post-[PR #474](https://github.com/Jamula/stfc/pull/474) `.squad/` removal and post-[PR #484](https://github.com/Jamula/stfc/pull/484) TypeScript script consolidation & Node 26 LTS upgrade)
- **Scope:** `src/`, `scripts/`, `api/`, `worker/`, `web/`, `pwa-browser/`, `pwa-token-api/`, `shared/`, `fixtures/`, `data/`, `config/`, `docs/`, and `.github/workflows/`
- **Governance boundaries:** Preserves security controls, intentional compatibility shims, independently deployed lockfiles, and all historical/licensing guardrails coordinated under [#400](https://github.com/Jamula/stfc/issues/400), [#401](https://github.com/Jamula/stfc/issues/401), and [#402](https://github.com/Jamula/stfc/issues/402).

---

## 1. Baseline Snapshot & Progress Since Issue #454 Opened

Several hypotheses recorded when `#454` was filed against the 2026-11-23 tree were already resolved before this audit:

| Metric | 2026-11-23 Hypothesis Tree | Current `main` (`f141c67`) | After This Audit PR |
|---|---:|---:|---:|
| Total tracked files (`git ls-files`) | 643 | 406 (3,677,538 B) | 407 (+`docs/CODEBASE-HYGIENE-AUDIT.md`) |
| Tracked `.squad/` files | 141 | 0 (removed in PR #474) | 0 (pinned by invariant test) |
| Tracked `.mjs` / `.d.mts` / `.ps1` files | Multiple + `.d.mts` shims | 0 (consolidated to `.ts` in PR #484) | 0 (pinned by invariant test) |
| Duplicate PR test workflow (`test.yml`) | Present | 0 (retired; single `test-gate.yml`) | 0 (pinned by `workflow-consolidation.test.ts`) |
| Identical SHA-256 blob groups | 11 groups / 26 paths | 1 group / 3 paths (410 dup B) | 1 intentional fixture group (pinned by invariant test) |
| Internal-only script exports & dead local consts pruned | — | 34 candidates identified | 34 pruned across 5 files (`0` behavior regressions) |

### Tracked tree breakdown at baseline (`f141c67`)

| Top-level path | Files | Bytes | Role |
|---|---:|---:|---|
| `tests/` | 133 | 1,210,155 | Root `node:test` suites & fixtures |
| `src/` | 57 | 381,117 | Core CLI, STFC API client, Discord monitor, crew optimizer, digest writer |
| `specs/` | 43 | 478,451 | Feature specifications & canonical JSON Schemas |
| `docs/` | 25 | 169,240 | Architecture, setup guides, STFC knowledge, frozen redeem history |
| `scripts/` | 24 | 212,142 | Standalone Node 26 `.ts` CI/ops/hook scripts + `scripts/azure/create-swa.sh` |
| `.github/` | 23 | 106,068 | 18 workflows + Copilot/Dependabot/PR template/funding config |
| `web/` | 21 | 76,779 | Vite + Lit frontend for SWA control panel & token-update PWA |
| `(root)` | 16 | 281,976 | Manifests, lockfile, seed `promo-codes.txt`, root docs |
| `api/` | 16 | 52,926 | Azure Functions (Node 22 managed SWA runtime) |
| `data/` | 10 | 430,800 | Crew officer database, tasks, knowledge embeddings, example/state seeds |
| `pwa-browser/` | 8 | 29,894 | Headless Chromium login relay container package |
| `worker/` | 8 | 143,413 | Cloudflare Worker Discord interaction bridge |
| `pwa-token-api/` | 7 | 58,807 | Azure Blob private token-store API container package |
| `shared/` | 7 | 12,339 | Generated contracts + shared dashboard/token-account schemas |
| `discord/` | 2 | 29,883 | Slash command definitions + operator runbook |
| `config/` | 2 | 325 | Discord channel allowlist & tier-2 classifier model descriptor |
| `fixtures/` | 1 | 2,324 | Deliberately contaminated fail-fixture for artifact-hygiene scanner |
| `.copilot/`, `.devcontainer/`, `.vscode/` | 3 | 899 | Editor & devcontainer settings |

---

## 2. Reproducible Audit Commands

Run from the repository root on Node 26 (Linux or Windows):

```bash
# 1. Tracked file count, size, and SHA-256 identical-blob groups
node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const byHash = new Map();
let totalBytes = 0;
for (const f of files) {
  const buf = readFileSync(f);
  totalBytes += buf.length;
  const h = createHash("sha256").update(buf).digest("hex");
  byHash.set(h, [...(byHash.get(h) ?? []), { path: f, bytes: buf.length }]);
}
const dups = [...byHash.entries()].filter(([, list]) => list.length > 1);
console.log(JSON.stringify({ files: files.length, totalBytes, duplicateGroups: dups.length, dups }, null, 2));
'

# 2. Verify all CI quality & hygiene invariants (root + all sub-packages)
npm run typecheck
npm test
(cd pwa-browser && npm run typecheck)
(cd pwa-token-api && npm run typecheck)
(cd worker && npm run typecheck && npm test)

# 3. Verify artifact-hygiene scanner end-to-end against both real fixtures
node scripts/check-artifact-hygiene.ts tests/fixtures/artifact-hygiene/clean-spec.md
node scripts/check-artifact-hygiene.ts fixtures/artifact-hygiene/contaminated-spec.md # expected exit 1
```

---

## 3. SHA-256 Identical-Blob Classification

Across all `406` tracked files at baseline `f141c67`, **exactly 1 identical-blob group** exists:

| SHA-256 (prefix) | Size | Paths | Classification | Consumers & Rationale | Decision |
|---|---:|---|---|---|---|
| `d6cb33ddb8df` | 205 B × 3 (410 dup B) | `tests/ci/fixtures/badPosition/_lib/auth.ts`<br>`tests/ci/fixtures/good/_lib/auth.ts`<br>`tests/ci/fixtures/goodTryWrap/_lib/auth.ts` | **Intentional** | `tests/ci/check-api-auth.test.ts` runs `scripts/ci/check-api-auth.ts --api-dir <fixture>` against each isolated directory tree independently; sharing a parent `_lib/` would defeat isolated fixture semantics. | **Keep** (pinned as the sole allowed identical-blob group in `tests/ci/coding-style-invariants.test.ts`) |

No other byte-identical tracked files exist anywhere in the repository.

---

## 4. Import, Reference & Call-Graph Inventory

All `118` tracked code files across `src/`, `scripts/`, `api/`, `worker/`, `web/`, `pwa-browser/`, `pwa-token-api/`, and `shared/` were audited for static/dynamic ESM imports, `@stfc/contracts/*` alias imports, CLI/package scripts, Dockerfile copies, and workflow invocations:

| Surface | Code Files | Prod-Imported | Test-Only Imported | Zero-Importer Entrypoints / Scripts | Notes |
|---|---:|---:|---:|---:|---|
| `src/` | 57 | 54 | 2 (`src/crew/diff.ts`, `src/discord/redditFeed.ts`) | 1 (`src/cli.ts`) | `src/cli.ts` is invoked by 9 `skill:*` npm scripts; `diff.ts` and `redditFeed.ts` are tested library modules (see §7). |
| `scripts/` | 23 `.ts` + 1 `.sh` | 6 | 7 | 10 `.ts` CLI scripts + `scripts/azure/create-swa.sh` | Every CLI-only script has a verified workflow, `package.json`, git-hook, or operator-guard consumer (table below). |
| `api/` | 9 `.ts` | 7 | 1 (`api/_lib/github-raw.ts`) | 1 (`api/src/index.ts`) | `api/src/index.ts` is the Azure Functions v4 entrypoint (`api/package.json` `main`); `api/_lib/github-raw.ts` is a protected compatibility re-export. |
| `web/` | 12 `.ts` + 1 `.js` | 10 | 0 | 3 (`web/src/main.ts`, `web/public/sw.js`, `web/vite.config.ts`) | `web/src/main.ts` loads from `web/index.html` and registers `/sw.js`; `web/vite.config.ts` is Vite's build config. |
| `worker/` | 3 `.ts` | 0 | 1 (`worker/src/index.ts`) | 2 (`worker/src/index.test.ts`, `worker/vitest.config.ts`) | `worker/src/index.ts` is the Wrangler entrypoint (`worker/wrangler.toml`) tested by `worker/src/index.test.ts`. |
| `pwa-browser/` | 4 `.ts` | 3 | 0 | 1 (`pwa-browser/src/main.ts`) | Container entrypoint (`pwa-browser/Dockerfile`); imports `scripts/capture-token.ts` helpers. |
| `pwa-token-api/` | 3 `.ts` | 2 | 0 | 1 (`pwa-token-api/src/main.ts`) | Container entrypoint (`pwa-token-api/Dockerfile`); imports `shared/token-accounts.ts`. |
| `shared/` | 6 `.ts` | 4 | 2 (`shared/contracts/audit-event.ts`, `shared/contracts/chat-tool-call.ts`) | 0 | Generated contracts verified by `npm run check:contracts` and `tests/contracts/types-sync.test.ts`. |

### Complete `scripts/` Consumer Matrix

| Script | Invocation / Consumers | Classification |
|---|---|---|
| `scripts/automation-state-retry.ts` | `redeem.yml`, `discord-monitor.yml`, `scripts/discord-handler.ts`, `tests/workflows/automation-state-git.test.ts` | **Keep** |
| `scripts/azure-token-preflight.ts` | `redeem.yml`, `discord-monitor.yml`, `tests/workflows/automation-state-workflows.test.ts` | **Keep** |
| `scripts/azure/create-swa.sh` | Operator provisioning (`docs/SWA-SETUP.md`, `tests/skills/swaProject.test.ts`) | **Keep** |
| `scripts/build-contracts.ts` | `npm run build:contracts` (`package.json`) | **Keep** |
| `scripts/capture-token.ts` | `npm run capture-token`, `pwa-browser/src/playwright-login.ts`, `scripts/refresh-account.ts`, `scripts/recover-auth.ts`, `tests/scripts/captureToken*.test.ts` | **Keep** (pruned 3 unused exports) |
| `scripts/check-artifact-hygiene.ts` | `artifact-hygiene.yml`, `test-gate.yml`, `scripts/pre-commit.ts`, `tests/ci/coding-style-invariants.test.ts` | **Keep** |
| `scripts/ci/check-api-auth.ts` | `tests/ci/check-api-auth.test.ts`, documented in `api/src/_lib/auth.ts` & `docs/ARCHITECTURE.md` | **Keep** |
| `scripts/ci/check-bundle-budget.ts` | `tests/ci/check-bundle-budget.test.ts`, `tests/web/shell.test.ts` | **Keep** |
| `scripts/ci/check-contracts-types.ts` | `npm run check:contracts` (`package.json`) | **Keep** |
| `scripts/dead-token-alert.ts` | `redeem.yml`, `scripts/degraded-gift-alert.ts`, `tests/scripts/deadTokenAlert.test.ts` | **Keep** |
| `scripts/degraded-gift-alert.ts` | `redeem.yml`, `tests/scripts/degradedGiftAlert.test.ts`, `tests/skills/runAll.test.ts` | **Keep** |
| `scripts/discord-handler.ts` | `discord-command-handler.yml`, `tests/scripts/discordHandler.test.ts` | **Keep** (pruned 13 unused internal exports) |
| `scripts/discord-monitor-state.ts` | `discord-monitor.yml`, `tests/scripts/discordMonitorState.test.ts`, `tests/workflows/automation-state-race.test.ts` | **Keep** (pruned 3 unused internal exports) |
| `scripts/discord-ops/set-discord-app-metadata.ts` | `discord-ops.yml`, `tests/scripts/discord-ops/*.test.ts` (CLI-only per FR-009) | **Keep** (pruned all 14 internal exports) |
| `scripts/fetch-community-sheet.ts` | Intentional fail-closed redistribution guard (`#402`) | **Keep** |
| `scripts/lib/generate-contracts.ts` | `scripts/build-contracts.ts`, `scripts/ci/check-contracts-types.ts`, `tests/contracts/types-sync.test.ts` | **Keep** |
| `scripts/merge-promo-codes.ts` | `redeem.yml`, `scripts/discord-monitor-state.ts`, `tests/scripts/mergePromoCodes.test.ts` | **Keep** |
| `scripts/pre-commit-checks.ts` | `scripts/pre-commit.ts`, `tests/scripts/pre-commit.test.ts` | **Keep** |
| `scripts/pre-commit.ts` | `simple-git-hooks` `pre-commit` (`package.json`) | **Keep** |
| `scripts/pre-push.ts` | `simple-git-hooks` `pre-push` (`package.json`), `tests/scripts/pre-push.test.ts` | **Keep** |
| `scripts/recover-auth.ts` | `npm run recover-auth` (`package.json`), `tests/scripts/captureTokenMerge.test.ts` | **Keep** |
| `scripts/refresh-account.ts` | `redeem.yml`, `check-recovery-auth.yml`, `tests/workflows/refresh-account.test.ts` | **Keep** |
| `scripts/validate-discord-commands.ts` | `discord-register-commands.yml` | **Keep** |
| `scripts/validate-token-accounts.ts` | `refresh-token.yml`, `tests/scripts/validateTokenAccounts.test.ts` | **Keep** |

---

## 5. Generated Files, Provenance & Lockfiles

| Artifact | Source of Truth | Generator / Verification | Provenance Type | Decision |
|---|---|---|---|---|
| `shared/contracts/{audit-event,chat-tool-call,run-result}.ts` | `specs/005-web-control-panel/contracts/*.schema.json` | `npm run build:contracts` / `npm run check:contracts` + `tests/contracts/types-sync.test.ts` | **Generated** (deterministic) | **Keep** |
| `data/crew/knowledge-embeddings.json` | `docs/stfc-game-knowledge.md`, `data/crew/officers.json`, `data/crew/tasks/*.yaml` | `npm run crew:knowledge:rebuild` (`knowledge-rebuild.yml`) | **Generated** (deterministic hash check) | **Keep** |
| `package-lock.json` (234 KB), `api/package-lock.json` (15 KB), `web/package-lock.json` (44 KB), `worker/package-lock.json` (103 KB), `pwa-browser/package-lock.json` (15 KB), `pwa-token-api/package-lock.json` (45 KB) | Respective `package.json` manifests (6 independently deployed packages across Node 26, Node 22 SWA, Vite, Cloudflare Workers, Container Apps) | Dependabot weekly groups + root/`pwa-browser` Playwright lockfile parity pinned in `tests/ci/coding-style-invariants.test.ts` | **Intentional** (distinct deployable roots) | **Keep** |
| `docs/redeem-history.md`, `data/redeem-degraded-state.json`, `promo-codes.txt` | Split between `main` seed/docs and live `automation-state` branch (`docs/ARCHITECTURE.md` §5.2) | `redeem.yml`, `discord-monitor.yml`, `tests/workflows/automation-state-workflows.test.ts` | **Intentional** (seed + state split) | **Keep** |

---

## 6. GitHub Actions Workflow Audit (18 Workflows)

All `19` workflows under `.github/workflows/` were inspected for trigger overlap, duplicate checks, and dead steps:

| Workflow | Triggers | Jobs | Assessment |
|---|---|---|---|
| `test-gate.yml` | `pull_request` (`**`) | `test-gate` (`npm test (required)`) | **Keep** — single canonical PR CI gate (retired `test.yml` is pinned absent by `tests/workflows/workflow-consolidation.test.ts`). Runs read-only `--base-ref` artifact hygiene scan, root + sub-package typechecks, and root + `worker` test suites. |
| `artifact-hygiene.yml` | `pull_request` (path-filtered) | `hygiene-scan` | **Keep** — intentional independent security gate with `pull-requests: write` to post redacted remediation comments; explicitly pinned separate from `test-gate.yml` by `tests/workflows/workflow-consolidation.test.ts`. |
| `protected-paths.yml` | `push` (`main`), `pull_request` (`main`) | `verify` | **Keep** — guards against silent merge-drop of load-bearing files and Windows-illegal filenames. |
| `swa-deploy.yml` | `push` (`main`), `pull_request` (`main`) | `preflight`, `validate-api-node-22`, `deploy`, `teardown` | **Keep** — validates Node 22 Azure Functions build and manages SWA prod/PR preview deployments. |
| `auto-merge.yml` | `pull_request_target`, `workflow_dispatch` | `auto-merge` | **Keep** — event-driven eligible-PR auto-merge enablement plus a manual reconciliation sweep; Dependabot and roster-sync PRs remain excluded. |
| `redeem.yml` | `schedule`, `workflow_dispatch` | `redeem` | **Keep** — core scheduled redemption loop (`stfc-gift-redeemer` queue-max lock). |
| `discord-monitor.yml` | `workflow_dispatch` | `monitor` | **Keep** — manual Discord promo/tip monitor (`stfc-gift-redeemer` queue-max lock) until Azure OIDC is configured. |
| `discord-command-handler.yml` | `repository_dispatch` | `handle` | **Keep** — slash command fulfillment (`/game-state`, `/redeem-status`, `/trigger-redeem`). |
| `discord-ops.yml` | `workflow_dispatch` | `set-metadata` | **Keep** — operator bot avatar/username/description updates. |
| `discord-register-commands.yml` | `workflow_dispatch` | `register` | **Keep** — slash command registration. |
| `deploy-cloudflare-worker.yml` | `push` (`worker/**`), `workflow_dispatch` | `deploy` | **Keep** — Cloudflare Worker deployment. |
| `knowledge-rebuild.yml` | `push`, `workflow_dispatch` | `rebuild` | **Keep** — rebuilds `data/crew/knowledge-embeddings.json`. |
| `storage-size-monitor.yml` | `schedule`, `workflow_dispatch` | `monitor` | **Keep** — monitors `automation-state` repository size. |
| `check-recovery-auth.yml` | `workflow_dispatch` | `check` | **Keep** — operator recovery auth probe. |
| `refresh-token.yml` | `workflow_dispatch` | `migrate` | **Keep** — one-time/manual token-store migration helper. |
| `cleanup-old-runs.yml` | `workflow_dispatch` | `cleanup` | **Keep** — manual Actions run cleanup. |
| `release.yml` | `workflow_dispatch` | `release` | **Keep** — manual release tagging/validation. |
| `secrets-check.yml` | `workflow_dispatch` | `check` | **Keep** — manual secret/config verification. |
| `roster-sync.yml` | `workflow_dispatch` | `sync` | **Keep** — fail-closed, manual R2 OCR roster sync that opens draft PRs only. |

**Conclusion:** Zero duplicate PR workflows remain. All 5 PR-triggered workflows have distinct, non-overlapping responsibilities or explicitly pinned defense-in-depth separation.

---

## 7. Classified Findings (`remove` / `keep` / `investigate`)

### 7.1 `remove` — Verified Safe Prunings Applied in This Change

Every item below was verified to have **zero** runtime, CI, public, test, or operator consumers before removal:

| Path | Change | Symbols / Lines Pruned | Proof of Zero Consumers |
|---|---|---:|---|
| `scripts/discord-ops/set-discord-app-metadata.ts` | Unexported all internal CLI declarations (CLI-only per FR-009) | 14 exports (`ParsedDiscordMetadataArgs`, `SupportedDiscordImageMime`, `LoadedDiscordIcon`, `DISCORD_API_BASE`, `redactString`, `parseArgs`, `detectImageMime`, `probeImageDimensions`, `loadIconAsDataUri`, `validateDescription`, `validateUsername`, `DiscordApiError`, `discordPatch`, `runCli`) | Zero ESM importers across all tracked files; all 3 test files invoke via CLI `spawnSync` or source regex. Now enforced by invariant test. |
| `scripts/discord-handler.ts` | Unexported internal-only helper functions | 13 exports (`validatePayload`, `validateGameStatePayload`, `sanitizeLine`, `parseAllowedGuildIds`, `assertGuildAllowed`, `validateCdnUrl`, `formatRedeemStatus`, `triggerRedeemWorkflow`, `postDiscordFollowup`, `downloadDiscordAttachment`, `r2ConfigFromEnv`, `deleteR2Object`, `handleGameStateCommand`) | Only `sanitizeFilename`, `updateDailyIndexAtomic`, `updateDailyManifestAtomic`, `uploadR2Object`, `resolveResponseText`, and `runCli` are imported by `tests/scripts/discordHandler.test.ts`; zero other importers exist. |
| `scripts/discord-monitor-state.ts` | Unexported internal-only path constants | 3 exports (`DISCORD_MONITOR_STATE_FILES`, `DISCORD_MONITOR_STATE_DIRECTORIES`, `DISCORD_MONITOR_PROMO_CODES`) | Zero external importers; tests import only `restoreDiscordMonitorState` and `persistDiscordMonitorState`. |
| `scripts/capture-token.ts` | Removed unused internal symbols from trailing `export { ... }` list | 3 exports (`OTP_SELECTORS`, `SPLIT_OTP_SELECTOR`, `waitForFirstSelector`) | Zero external importers across `pwa-browser/`, `scripts/`, and `tests/`. |
| `src/digest/index.ts` | Removed dead local constant `STATE_BLOCK_CLOSE` | 1 dead const (`-1` line) | Never referenced anywhere in `src/digest/index.ts` (renderer emits literal `"-->"`). |
| `fixtures/artifact-hygiene/contaminated-spec.md` | Updated stale `.mjs` header comment to `.ts` | 1 stale reference fixed | Aligns fail-fixture usage note with PR #484 TypeScript consolidation; verified end-to-end by new invariant test. |

**Measured reduction:** `33` unnecessary exported script symbols narrowed to module-private scope, `1` dead local constant deleted, `1` stale `.mjs` reference corrected, and `4` new real-repository invariants added in `tests/ci/coding-style-invariants.test.ts`.

### 7.2 `keep` — Verified Intentional Compatibility, Security & Feature Surfaces

| Path | Category | Why Kept |
|---|---|---|
| `api/_lib/github-raw.ts` | Compatibility | 1-line re-export of `api/src/_lib/github-raw.ts`; pinned by `.github/workflows/protected-paths.yml` and `tests/api/github-raw.test.ts`. |
| `scripts/fetch-community-sheet.ts` | Governance / Licensing | Fail-closed redistribution guard for `#402`; must not be deleted without `#402` resolution. |
| `tests/ci/fixtures/{badPosition,good,goodTryWrap}/_lib/auth.ts` | Intentional test isolation | Sole allowed SHA-256 identical-blob group (205 B × 3) for `scripts/ci/check-api-auth.ts`. |
| `fixtures/artifact-hygiene/contaminated-spec.md` & `tests/fixtures/artifact-hygiene/clean-spec.md` | Security test fixtures | Paired PASS/FAIL fixtures for `scripts/check-artifact-hygiene.ts`; `contaminated-spec.md` stays outside `WATCHED_PREFIXES` by design and is now executed by `tests/ci/coding-style-invariants.test.ts`. |
| `src/crew/diff.ts` | Tested library | Deterministic roster diff helper (`diffRosters`) covered by `tests/crew/diff.test.ts`. |
| `src/discord/redditFeed.ts` | Tested library | Reddit Atom/JSON promo discovery module covered by `tests/discord/redditFeed.test.ts` (integration tracked under `#473`). |
| `shared/contracts/{audit-event,chat-tool-call}.ts` | Generated contracts | Generated from `specs/005-web-control-panel/contracts/*.schema.json`; enforced by `npm run check:contracts` and `tests/contracts/types-sync.test.ts`. |
| `worker/package.json` (`@vitest/coverage-v8`) & root `package.json` (`@azure/static-web-apps-cli`) | Developer tooling | Backing `worker`'s `test:coverage` script and root `dev:swa` script respectively. |

### 7.3 `investigate` — Deferred Follow-Up Candidates (No Deletion Without Separate Approval)

| Path / Symbol | Observation | Recommended Follow-Up |
|---|---|---|
| `src/discord/classifier.ts` (`createDefaultClassifier`) | Exported factory has zero callers while tier-2 ONNX weights remain placeholder zeros in `config/classifier-model.json` and `src/skills/discordMonitor.ts` constructs `createHeuristicClassifier()` directly. | Keep until tier-2 model activation either wires `createDefaultClassifier` into `discordMonitor.ts` or formally retires tier-2 classification. |
| `api/_lib/github-raw.ts` | Lightweight compatibility re-export (`29` bytes) currently kept because `protected-paths.yml` and `tests/api/github-raw.test.ts` require it. | If future SWA cleanup confirms no external/historical callers depend on `api/_lib/`, coordinate removal with `protected-paths.yml` and `tests/api/github-raw.test.ts` in a dedicated PR. |
| `specs/` (`43` files, `478,451` B) | Historical feature specifications and schemas. | Retain as design provenance; any archival or pruning requires coordination with `#400`, `#401`, and `#402`. |

---

## 8. Rollback Notes

All changes from this audit are purely non-behavioral visibility narrowings, one dead local constant removal, documentation, and real-repository invariant tests:

- **Full rollback:** `git revert <commit-sha>` cleanly restores every unexported symbol and removes the new invariant assertions without affecting any runtime data, workflows, or external services.
- **Per-file rollback:** Re-adding the `export` keyword on any narrowed helper in `scripts/discord-handler.ts`, `scripts/discord-monitor-state.ts`, `scripts/capture-token.ts`, or `scripts/discord-ops/set-discord-app-metadata.ts` immediately restores module-import visibility (update the CLI-only invariant test in `tests/ci/coding-style-invariants.test.ts` if `set-discord-app-metadata.ts` ever intentionally changes away from CLI-only FR-009).
