// The orchestrator. Iterates every account: validate token, claim every
// claimable gift, redeem every promo code, classify every outcome.
// Returns its exit code to the caller (cli.ts) — never calls process.exit
// itself, so it stays fully unit-testable.
//
// Result shape (consumed by tests/skills/runAll.test.ts):
//   {
//     result: {
//       accounts: Array<{
//         name: string,
//         expiryHuman: string,
//         tokenStatus: Outcome,
//         items: Array<{ id: string, outcome: Outcome, detail?: string }>,
//         promoCodes: Array<{ code: string, outcome: Outcome, detail?: string }>,
//         ok: boolean,
//       }>,
//       errors: Array<{ account?: string, message: string }>,
//     },
//     exitCode: number,  // 0 ok/partial account success, 1 infra error, 2 all tokens expired
//   }

import type { Account } from "../lib/accounts.ts";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { decodeJwt, describeExpiry, JwtParseError } from "../lib/jwt.ts";
import { createLogger } from "../lib/logger.ts";
import {
  classifyGiftSkip,
  classifyHttpError,
  classifyRedeemResult,
  isExpectedOutcome,
  Outcomes,
  type Outcome,
} from "../lib/outcomes.ts";
import { DEFAULT_DEAD_CODES_PATH, PromoCodesFileError, readPromoCodes } from "../lib/promoCodes.ts";
import { redactForLog } from "../lib/redact.ts";
import { heading, table, type SummaryWriter } from "../lib/summary.ts";
import { AmbiguousResponseError, ApiClient, ApiError, SchemaMismatchError, TokenExpiredError, TransientError } from "../api/client.ts";
import { claimGift, getMe, listGifts, redeemCode } from "../api/endpoints.ts";
import type { Gift } from "../api/schemas.ts";

const log = createLogger("runAll");
const PERSISTENT_TRANSIENT_RUNS = 3;
const GIFT_CLAIM_BACKOFF_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [1000, 2000] as const;
const TRANSIENT_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

interface DeadCodeEntry {
  marked_dead_at: string;
  first_seen_outcome: typeof Outcomes.CODE_INVALID_OR_EXPIRED;
  accounts_tried: string[];
}

type DeadCodeCache = Record<string, DeadCodeEntry>;
type SleepFn = (ms: number) => Promise<void>;

export interface ItemResult {
  id: string;
  stateKey?: string;
  outcome: Outcome;
  detail?: string;
  deferred?: true;
  retainedFailure?: true;
  transientAt?: string;
}

export interface PromoResult {
  code: string;
  outcome: Outcome;
  detail?: string;
}

export interface RunErrorEntry {
  account?: string;
  message: string;
}

export interface AccountReport {
  name: string;
  expiryHuman: string;
  tokenStatus: Outcome;
  items: ItemResult[];
  promoCodes: PromoResult[];
  retainedFailures?: RetainedGiftFailure[];
  ok: boolean;
}

export interface RetainedGiftFailure {
  gift: string;
  stateKey: string;
  streak: number;
  nextAttemptAt?: string;
}

export interface RunAllReport {
  accounts: AccountReport[];
  errors: RunErrorEntry[];
}

export interface RunAllOutput {
  result: RunAllReport;
  exitCode: number;
}

export interface RunAllOptions {
  accounts: Account[];
  promoCodesPath?: string;
  deadCodesPath?: string;
  degradedStatePath?: string;
  summary?: SummaryWriter;
  /** Path to the redeem-history Markdown table (e.g. docs/redeem-history.md).
   *  When set, a row is appended for every account that successfully claimed
   *  at least one gift in this run. No row is appended when there's nothing
   *  to log (avoids spamming the file with hourly empties). */
  historyPath?: string;
  /** Override clock for tests. */
  now?: () => Date;
  /** Test seam: build a custom client per account. */
  clientFactory?: (account: Account) => ApiClient;
  /** Test seam: override fetch globally. */
  fetchImpl?: typeof fetch;
  /** Test seam: override sleeping between retry attempts. */
  sleep?: SleepFn;
}

export async function runAll(opts: RunAllOptions): Promise<RunAllOutput> {
  const report: RunAllReport = { accounts: [], errors: [] };
  const clock = opts.now ?? (() => new Date());
  const runAt = clock();
  const factory =
    opts.clientFactory ?? ((account: Account) => new ApiClient({ token: account.token, fetchImpl: opts.fetchImpl }));
  const sleep = opts.sleep ?? defaultSleep;

  let promoCodes: string[] = [];
  if (opts.promoCodesPath) {
    try {
      promoCodes = await readPromoCodes(opts.promoCodesPath);
    } catch (err) {
      if (err instanceof PromoCodesFileError) {
        report.errors.push({ message: redactForLog(err) });
        return finalize(report, opts.summary, opts.historyPath, runAt, undefined, undefined, false, false);
      }
      throw err;
    }
  }

  let degradedState: DegradedGiftState | undefined;
  let degradedStateReady = !opts.degradedStatePath;
  if (opts.degradedStatePath) {
    try {
      degradedState = await readDegradedGiftState(opts.degradedStatePath, runAt);
      // Validate both the current schema and the actual persistence path before
      // issuing side-effecting claims. This also commits any legacy migration.
      await writeDegradedGiftState(opts.degradedStatePath, degradedState);
      degradedStateReady = true;
    } catch (err) {
      const detail = redactForLog(err);
      log.error(`could not load persistent degraded-gift state: ${detail}`);
      report.errors.push({ message: `could not load persistent degraded-gift state: ${detail}` });
    }
  }

  const deadCodesPath = opts.deadCodesPath ?? DEFAULT_DEAD_CODES_PATH;
  const deadCodeCache = await readDeadCodeCache(deadCodesPath);
  const deadCodes = new Set(Object.keys(deadCodeCache));
  const skippedDeadCount = promoCodes.filter((code) => deadCodes.has(code)).length;
  if (skippedDeadCount > 0) {
    log.info(`skipping ${skippedDeadCount} dead promo code(s) from ${deadCodesPath}`);
  }

  for (const account of opts.accounts) {
    const activeCodes = promoCodes.filter((code) => !deadCodes.has(code));
    const accountReport = await processAccount(
      account,
      activeCodes,
      factory,
      report,
      deadCodesPath,
      deadCodeCache,
      sleep,
      degradedState,
      Boolean(opts.degradedStatePath),
      degradedStateReady,
      runAt,
      clock,
    );
    report.accounts.push(accountReport);
  }

  return finalize(
    report,
    opts.summary,
    opts.historyPath,
    runAt,
    opts.degradedStatePath,
    degradedState,
    degradedStateReady,
    true,
  );
}

async function processAccount(
  account: Account,
  promoCodes: string[],
  factory: (account: Account) => ApiClient,
  report: RunAllReport,
  deadCodesPath: string,
  deadCodeCache: DeadCodeCache,
  sleep: SleepFn,
  degradedState: DegradedGiftState | undefined,
  stateRequired: boolean,
  stateReady: boolean,
  runAt: Date,
  clock: () => Date,
): Promise<AccountReport> {
  const expiryHuman = describeAccountExpiry(account.token);
  const items: ItemResult[] = [];
  const codes: PromoResult[] = [];
  let retainedFailures: RetainedGiftFailure[] = [];
  const client = factory(account);

  log.info(`account "${account.name}" — ${expiryHuman}`);

  const tokenStatus = await checkAuth(client, account.name, report);
  let effectiveTokenStatus = tokenStatus;

  if (tokenStatus === Outcomes.TOKEN_VALID) {
    const giftsResult = await processGifts(
      client,
      account.name,
      report,
      degradedState,
      stateRequired,
      stateReady,
      runAt,
      clock,
    );
    items.push(...giftsResult.items);
    retainedFailures = giftsResult.retainedFailures;
    // /auth/me can answer 200 with a JWT the store itself rejects. Trust the
    // endpoint that does the real work, so the run reports "rotate the
    // secret" instead of a healthy token that silently claims nothing.
    if (items.some((i) => i.outcome === Outcomes.TOKEN_EXPIRED)) {
      effectiveTokenStatus = Outcomes.TOKEN_EXPIRED;
      log.error(`[${account.name}] token passed /auth/me but was rejected by the store — update it in the STFC token PWA`);
    } else if (!giftsResult.schemaMismatch) {
      codes.push(...(await processCodes(client, promoCodes, account.name, report, deadCodesPath, deadCodeCache, sleep)));
    }
  }

  const ok =
    effectiveTokenStatus === Outcomes.TOKEN_VALID &&
    items.every((i) => isExpectedOutcome(i.outcome) && i.retainedFailure !== true) &&
    retainedFailures.length === 0 &&
    codes.every((c) => isExpectedOutcome(c.outcome));

  const claimed = items.filter((i) => i.outcome === Outcomes.CLAIMED).length;
  log.info(
    `[${account.name}] token=${effectiveTokenStatus} claimed=${claimed}/${items.length} gift(s), ` +
      `${codes.length} promo code(s) — ${ok ? "ok" : "DEGRADED"}`,
  );

  return {
    name: account.name,
    expiryHuman,
    tokenStatus: effectiveTokenStatus,
    items,
    promoCodes: codes,
    ...(retainedFailures.length > 0 ? { retainedFailures } : {}),
    ok,
  };
}

function describeAccountExpiry(token: string): string {
  try {
    return describeExpiry(decodeJwt(token)).human;
  } catch (err) {
    if (err instanceof JwtParseError) return "(could not decode)";
    return "(could not decode)";
  }
}

async function checkAuth(client: ApiClient, accountName: string, report: RunAllReport): Promise<Outcome> {
  try {
    await getMe(client);
    return Outcomes.TOKEN_VALID;
  } catch (err) {
    if (err instanceof TokenExpiredError) {
      log.error(`[${accountName}] auth/me rejected the token — update it in the STFC token PWA`);
      return Outcomes.TOKEN_EXPIRED;
    }
    if (err instanceof SchemaMismatchError) {
      report.errors.push({ account: accountName, message: `auth/me schema mismatch: ${redactForLog(err)}` });
      return Outcomes.UNKNOWN_RESULT;
    }
    log.error(`[${accountName}] auth/me failed: ${redactForLog(err)}`);
    report.errors.push({ account: accountName, message: `auth/me failed: ${redactForLog(err)}` });
    return Outcomes.UNKNOWN_RESULT;
  }
}

async function processGifts(
  client: ApiClient,
  accountName: string,
  report: RunAllReport,
  degradedState: DegradedGiftState | undefined,
  stateRequired: boolean,
  stateReady: boolean,
  runAt: Date,
  clock: () => Date,
): Promise<{
  items: ItemResult[];
  schemaMismatch: boolean;
  retainedFailures: RetainedGiftFailure[];
}> {
  let gifts: Gift[];
  try {
    gifts = await listGifts(client);
  } catch (err) {
    if (err instanceof SchemaMismatchError) {
      const detail = redactForLog(err);
      log.error(`[${accountName}] gifts/list schema mismatch: ${detail}`);
      report.errors.push({ account: accountName, message: `gifts/list schema mismatch: ${detail}` });
      return {
        items: [{ id: "(list)", outcome: Outcomes.UNKNOWN_RESULT, detail: "gifts/list schema mismatch" }],
        schemaMismatch: true,
        retainedFailures: [],
      };
    }
    const outcome = classifyHttpError(err);
    const detail = redactForLog(err);
    log.error(`[${accountName}] gifts/list FAILED (${outcome}): ${detail}`);
    // A 401 here means the stored JWT is no longer accepted by the store,
    // even when /auth/me still answers 200. That is a credential problem,
    // reported via tokenStatus (-> exit code 2 / "rotate the secret"),
    // not an infrastructure error. TRANSIENT resolves itself next cycle.
    // Anything else is a real breakage and must fail the workflow.
    if (outcome !== Outcomes.TOKEN_EXPIRED && outcome !== Outcomes.TRANSIENT) {
      report.errors.push({ account: accountName, message: `gifts/list failed: ${detail}` });
    }
    return { items: [{ id: "(list)", outcome, detail }], schemaMismatch: false, retainedFailures: [] };
  }

  log.info(`[${accountName}] gifts/list returned ${gifts.length} gift(s)`);

  const accountKey = createHash("sha256").update(accountName).digest("hex");
  const previous = degradedState?.accounts[accountKey] ?? {};
  if (gifts.length === 0) {
    const retainedFailures = describeRetainedFailures(accountName, previous, new Set());
    return {
      items: [{ id: "(none)", outcome: Outcomes.NO_GIFTS_AVAILABLE }],
      schemaMismatch: false,
      retainedFailures,
    };
  }

  // Bind once before claims so same-title bundles cannot share a legacy cooldown.
  for (const [legacyKey, prior] of Object.entries(previous)) {
    if (!prior.legacy) continue;
    const gift = gifts.find((gift) => {
      const bundleId = gift.bundleId ?? gift.bundle_id ?? gift.id;
      return bundleId !== undefined && String(bundleId) === legacyKey;
    })
      ?? gifts.find((gift) => {
        const bundleId = gift.bundleId ?? gift.bundle_id ?? gift.id;
        return bundleId !== undefined && previous[String(bundleId)] === undefined && describeGift(gift) === prior.title;
      });
    if (!gift) continue;
    const stateKey = String(gift.bundleId ?? gift.bundle_id ?? gift.id);
    delete previous[legacyKey];
    previous[stateKey] = withoutLegacyMarker(prior);
  }

  const items: ItemResult[] = [];
  for (const gift of gifts) {
    const result = await processOneGift(
      client,
      gift,
      accountName,
      report,
      degradedState,
      stateRequired,
      stateReady,
      runAt,
      clock,
    );
    if (result.deferred) {
      log.warn(`[${accountName}] skipped gift "${result.id}": ${result.detail}`);
    } else {
      log.info(`[${accountName}] gift "${result.id}" → ${result.outcome}${result.detail ? ` (${result.detail})` : ""}`);
    }
    items.push(result);
  }
  const observedGiftKeys = new Set(
    items
      .map((item) => item.stateKey)
      .filter((stateKey): stateKey is string => stateKey !== undefined),
  );
  return {
    items,
    schemaMismatch: false,
    retainedFailures: describeRetainedFailures(accountName, previous, observedGiftKeys),
  };
}

function describeRetainedFailures(
  accountName: string,
  previous: Record<string, PersistedGiftStreak>,
  observedGiftKeys: Set<string>,
): RetainedGiftFailure[] {
  const failures = Object.entries(previous)
    .filter(([stateKey]) => !observedGiftKeys.has(stateKey))
    .map(([stateKey, entry]) => ({
      gift: entry.title,
      stateKey,
      streak: entry.streak,
      ...(entry.nextAttemptAt === undefined ? {} : { nextAttemptAt: entry.nextAttemptAt }),
    }));
  for (const failure of failures) {
    log.warn(
      `[${accountName}] retained ${failure.streak} prior transient failure${failure.streak === 1 ? "" : "s"} ` +
        `for omitted gift "${failure.gift}" (${failure.stateKey})`,
    );
  }
  return failures;
}

async function processOneGift(
  client: ApiClient,
  gift: Gift,
  accountName: string,
  report: RunAllReport,
  degradedState: DegradedGiftState | undefined,
  stateRequired: boolean,
  stateReady: boolean,
  runAt: Date,
  clock: () => Date,
): Promise<ItemResult> {
  const id = describeGift(gift);
  const bundleId = gift.bundleId ?? gift.bundle_id ?? gift.id;
  const stateKey = bundleId === undefined ? undefined : String(bundleId);
  const itemIdentity = stateKey === undefined ? { id } : { id, stateKey };
  const accountKey = createHash("sha256").update(accountName).digest("hex");
  const previous = degradedState?.accounts[accountKey] ?? {};
  const prior =
    (stateKey === undefined ? undefined : previous[stateKey]) ??
    Object.values(previous).find((entry) => entry.legacy && entry.title === id);
  const skip = classifyGiftSkip(gift);
  if (skip !== null) {
    if (skip === Outcomes.NOT_CLAIMABLE && prior !== undefined) {
      return {
        ...itemIdentity,
        outcome: skip,
        retainedFailure: true,
        detail: `not currently claimable; retaining ${prior.streak} prior transient failure${prior.streak === 1 ? "" : "s"}`,
      };
    }
    return { ...itemIdentity, outcome: skip };
  }

  if (bundleId === undefined || stateKey === undefined) {
    return { ...itemIdentity, outcome: Outcomes.UNKNOWN_RESULT, detail: "no bundleId/bundle_id/id field" };
  }

  if (stateRequired && !stateReady) {
    return {
      ...itemIdentity,
      outcome: Outcomes.UNKNOWN_RESULT,
      detail: "persistent degraded-gift state is unavailable; claim not attempted",
    };
  }

  if (prior?.nextAttemptAt && Date.parse(prior.nextAttemptAt) > runAt.getTime()) {
    return {
      ...itemIdentity,
      outcome: Outcomes.TRANSIENT,
      detail: `claim deferred until ${prior.nextAttemptAt} after ${prior.streak} consecutive transient failures`,
      deferred: true,
    };
  }

  try {
    await claimGift(client, bundleId);
    return { ...itemIdentity, outcome: Outcomes.CLAIMED };
  } catch (err) {
    if (err instanceof AmbiguousResponseError) {
      const detail = redactForLog(err);
      log.error(`[${accountName}] gifts/claim response ambiguous: ${detail}`);
      report.errors.push({ account: accountName, message: `gifts/claim response ambiguous: ${detail}` });
      return { ...itemIdentity, outcome: Outcomes.UNKNOWN_RESULT, detail };
    }
    if (err instanceof SchemaMismatchError) {
      report.errors.push({ account: accountName, message: `gifts/claim schema mismatch: ${redactForLog(err)}` });
      return { ...itemIdentity, outcome: Outcomes.UNKNOWN_RESULT, detail: "schema mismatch" };
    }
    // The API returns HTTP 404 with body "Bundle not available." for gifts
    // that have already been claimed in the current cycle (or are otherwise
    // no longer redeemable for this player). That's an expected outcome,
    // not an error.
    if (err instanceof ApiError && err.status === 404 && /not available/i.test(err.message)) {
      return { ...itemIdentity, outcome: Outcomes.ALREADY_CLAIMED };
    }
    if (err instanceof TransientError) {
      // We do not replay ambiguous gift-claim POSTs inside the same run
      // without stronger idempotency evidence. The scheduled workflow will
      // naturally re-attempt claimable gifts on the next cycle.
      return {
        ...itemIdentity,
        outcome: Outcomes.TRANSIENT,
        detail: redactForLog(err),
        transientAt: clock().toISOString(),
      };
    }
    return { ...itemIdentity, outcome: classifyHttpError(err), detail: redactForLog(err) };
  }
}

function describeGift(gift: Gift): string {
  if (gift.title && gift.title.length > 0) return gift.title;
  if (gift.name && gift.name.length > 0) return gift.name;
  if (gift.bundleId !== undefined) return String(gift.bundleId);
  if (gift.bundle_id !== undefined) return String(gift.bundle_id);
  if (gift.id !== undefined) return String(gift.id);
  return "(unnamed)";
}

async function processCodes(
  client: ApiClient,
  codes: string[],
  accountName: string,
  report: RunAllReport,
  deadCodesPath: string,
  deadCodeCache: DeadCodeCache,
  sleep: SleepFn,
): Promise<PromoResult[]> {
  const items: PromoResult[] = [];
  for (const code of codes) {
    const result = await processOneCode(client, code, accountName, report, sleep);
    items.push(result);
    if (result.outcome === Outcomes.CODE_INVALID_OR_EXPIRED) {
      await markCodeDead(deadCodesPath, deadCodeCache, code, accountName);
    }
  }
  return items;
}

async function processOneCode(
  client: ApiClient,
  code: string,
  accountName: string,
  report: RunAllReport,
  sleep: SleepFn,
): Promise<PromoResult> {
  let lastTransientError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await redeemCode(client, code);
      // Live API uses `redeem_result` (numeric); fall back to legacy `code`.
      const resultCode = res.redeem_result ?? res.code;
      return {
        code,
        outcome: classifyRedeemResult({ code: resultCode, message: res.message }),
        detail: res.message ?? (resultCode !== undefined ? `redeem_result=${resultCode}` : undefined),
      };
    } catch (err) {
      if (err instanceof AmbiguousResponseError) {
        const detail = redactForLog(err);
        log.error(`[${accountName}] redeem/claim response ambiguous: ${detail}`);
        report.errors.push({ account: accountName, message: `redeem/claim response ambiguous: ${detail}` });
        return { code, outcome: Outcomes.UNKNOWN_RESULT, detail };
      }
      if (err instanceof SchemaMismatchError) {
        report.errors.push({ account: accountName, message: `redeem/claim schema mismatch: ${redactForLog(err)}` });
        return { code, outcome: Outcomes.UNKNOWN_RESULT, detail: "schema mismatch" };
      }

      if (!isTransientRedeemError(err)) {
        return { code, outcome: classifyHttpError(err), detail: redactForLog(err) };
      }

      lastTransientError = err;
      if (attempt >= 3) break;
      await sleep(getRetryDelayMs(err, attempt));
    }
  }

  return { code, outcome: Outcomes.TRANSIENT, detail: redactForLog(lastTransientError) };
}

async function finalize(
  report: RunAllReport,
  summary: SummaryWriter | undefined,
  historyPath: string | undefined,
  now: Date,
  degradedStatePath: string | undefined,
  degradedState: DegradedGiftState | undefined,
  degradedStateReady: boolean,
  pruneMissingAccounts: boolean,
): Promise<RunAllOutput> {
  if (degradedStatePath && degradedStateReady && degradedState) {
    try {
      await updateDegradedGiftState(degradedStatePath, degradedState, report, pruneMissingAccounts, now);
    } catch (err) {
      report.errors.push({
        message: `could not update persistent degraded-gift state: ${redactForLog(err)}`,
      });
    }
  }

  const exitCode = determineExitCode(report);
  if (summary) {
    try {
      await summary.append(renderSummary(report, exitCode));
    } catch (err) {
      log.warn("could not write summary:", redactForLog(err));
    }
  }
  if (historyPath) {
    try {
      await appendHistory(historyPath, report, now);
    } catch (err) {
      log.warn("could not append history:", redactForLog(err));
    }
  }
  if (exitCode === 1) {
    // One static annotation. Error text can carry account names or payloads;
    // those stay in the step summary, not this line.
    process.stdout.write(
      "::error::STFC redemption failed with infrastructure error(s); see the step summary for details.\n",
    );
  } else if (exitCode === 0 && report.accounts.some((account) => !account.ok)) {
    process.stdout.write(
      `::warning::STFC redemption completed with degraded account(s) (claimed=${formatRunClaimRatio(report)}); see the step summary for outcomes.\n`,
    );
  }
  return { result: report, exitCode };
}

/**
 * Insert one row per account that successfully claimed at least one gift,
 * directly under the markdown table header (newest at the top). No-op when
 * nothing was claimed in this run (avoids spamming the log with hourly
 * empty entries). Writes UTC date + time so cron rows are stable regardless
 * of runner timezone.
 */
async function appendHistory(filePath: string, report: RunAllReport, now: Date): Promise<void> {
  const date = now.toISOString().slice(0, 10);          // YYYY-MM-DD
  const time = now.toISOString().slice(11, 16);         // HH:MM
  const rows: string[] = [];
  for (const account of report.accounts) {
    const claimed = account.items
      .filter((i) => i.outcome === Outcomes.CLAIMED)
      .map((i) => i.id);
    if (claimed.length === 0) continue;
    const list = claimed.map(escapeMd).join(", ");
    rows.push(`| ${date} | ${time} | ${escapeMd(account.name)} | ${list} |`);
  }
  if (rows.length === 0) return;

  // Lazy import so test runs that don't pass historyPath have zero fs cost.
  const fs = await import("node:fs/promises");

  let existing: string;
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    // File missing entirely — write a fresh header + the new rows. This
    // shouldn't happen in normal operation (the file is committed to the
    // repo) but the orchestrator must never lose claim records.
    const header =
      "# Redeem history\n\n" +
      "Auto-appended log of every successful gift claim. Rows are inserted at\n" +
      "the top so the most recent run is always visible first.\n\n" +
      "| Date (UTC) | Time (UTC) | Account | Gifts claimed |\n" +
      "| --- | --- | --- | --- |\n";
    await fs.writeFile(filePath, header + rows.join("\n") + "\n", "utf8");
    return;
  }

  // Find the markdown table separator line `| --- | --- | --- | --- |` and
  // splice the new rows in immediately after it. Falls back to appending at
  // the end if the structure is unrecognized, so we never lose data.
  const lines = existing.split("\n");
  const sepIdx = lines.findIndex((l) => /^\s*\|\s*-{3,}\s*(\|\s*-{3,}\s*)+\|\s*$/.test(l));
  if (sepIdx === -1) {
    await fs.appendFile(filePath, rows.join("\n") + "\n", "utf8");
    return;
  }
  lines.splice(sepIdx + 1, 0, ...rows);
  await fs.writeFile(filePath, lines.join("\n"), "utf8");
}

function renderSummary(report: RunAllReport, exitCode: number): string {
  const degraded = report.accounts.some((account) => !account.ok);
  const status = exitCode !== 0 ? "❌" : degraded ? "⚠️" : "✅";
  const parts: string[] = [];
  const label = exitCode === 0 && degraded ? "STFC Gift Redeemer — DEGRADED" : "STFC Gift Redeemer";
  parts.push(heading(1, `${status} ${label}`));

  if (exitCode === 0 && degraded) {
    parts.push(
      "One or more accounts had an unexpected outcome or unresolved retained gift failure. The run remains partial success; " +
        "inspect the account details below.\n",
    );
  }

  if (exitCode === 2) {
    parts.push(heading(2, "Secret rotation needed"));
    parts.push("All accounts returned TOKEN_EXPIRED. Sign in again in the STFC token PWA to update the private token store.\n");
  }

  if (report.errors.length > 0) {
    parts.push(heading(2, "Infrastructure errors"));
    for (const e of report.errors) {
      const prefix = e.account ? `[${e.account}] ` : "";
      parts.push(`- ${escapeMd(prefix + e.message)}\n`);
    }
  }

  for (const account of report.accounts) {
    const accStatus = account.ok ? "✅" : "⚠️";
    parts.push(heading(2, `${accStatus} ${account.name}`));
    parts.push(`Token: ${escapeMd(account.expiryHuman)} — ${account.tokenStatus}\n\n`);
    parts.push(`Gift claims: ${formatClaimRatio(account)}\n\n`);

    if (account.items.length > 0) {
      parts.push(heading(3, "Gifts"));
      const rows = account.items.map((i) => [i.id, i.outcome, i.detail ? redactForLog(i.detail) : ""]);
      parts.push(table(["Gift", "Outcome", "Detail"], rows));
    }

    if (account.promoCodes.length > 0) {
      parts.push(heading(3, "Promo codes"));
      const rows = account.promoCodes.map((c) => [c.code, c.outcome, c.detail ? redactForLog(c.detail) : ""]);
      parts.push(table(["Code", "Outcome", "Detail"], rows));
    }

    if (account.retainedFailures && account.retainedFailures.length > 0) {
      parts.push(heading(3, "Retained gift failures"));
      const rows = account.retainedFailures.map((failure) => [
        failure.gift,
        failure.stateKey,
        String(failure.streak),
        failure.nextAttemptAt ?? "not scheduled",
      ]);
      parts.push(table(["Gift", "Bundle", "Prior transient failures", "Next attempt"], rows));
    }
  }

  return parts.join("\n");
}

function formatClaimRatio(account: AccountReport): string {
  if (account.items.some((item) => item.id === "(list)")) return "unavailable (gift list failed)";
  if (account.items.length === 0) return "unavailable (no gift results)";
  if (account.items.every((item) => item.id === "(none)")) return "0/0 (no gifts available)";

  const gifts = getReportedGifts(account.items);
  return `${gifts.filter((item) => item.outcome === Outcomes.CLAIMED).length}/${gifts.length}`;
}

function formatRunClaimRatio(report: RunAllReport): string {
  if (
    report.accounts.length === 0 ||
    report.accounts.some(
      (account) =>
        account.tokenStatus !== Outcomes.TOKEN_VALID ||
        account.items.length === 0 ||
        account.items.some((item) => item.id === "(list)"),
    )
  ) {
    return "unavailable";
  }

  const gifts = report.accounts.flatMap((account) => getReportedGifts(account.items));
  return `${gifts.filter((item) => item.outcome === Outcomes.CLAIMED).length}/${gifts.length}`;
}

function getReportedGifts(items: ItemResult[]): ItemResult[] {
  return items.filter((item) => item.id !== "(list)" && item.id !== "(none)");
}

interface DegradedGiftState {
  version: 3;
  accounts: Record<string, Record<string, PersistedGiftStreak>>;
}

interface PersistedGiftStreak {
  streak: number;
  title: string;
  nextAttemptAt?: string;
  legacy?: true;
}

async function updateDegradedGiftState(
  filePath: string,
  state: DegradedGiftState,
  report: RunAllReport,
  pruneMissingAccounts: boolean,
  now: Date,
): Promise<void> {
  let observedAccount = false;
  const configuredAccountKeys = new Set(
    report.accounts.map((account) => createHash("sha256").update(account.name).digest("hex")),
  );

  for (const account of report.accounts) {
    if (account.tokenStatus !== Outcomes.TOKEN_VALID || account.items.some((item) => item.id === "(list)")) {
      continue;
    }

    const gifts = account.items.filter((item) => item.id !== "(none)");
    const giftListWasObserved = account.items.length > 0;
    if (!giftListWasObserved) continue;

    observedAccount = true;
    // Persist an opaque account key instead of account names from the secret.
    const accountKey = createHash("sha256").update(account.name).digest("hex");
    const previous = state.accounts[accountKey] ?? {};
    const current: Record<string, PersistedGiftStreak> = {};
    const observedGiftKeys = new Set<string>();
    for (const gift of gifts) {
      if (gift.stateKey === undefined) continue;
      observedGiftKeys.add(gift.stateKey);
      const legacyKey = Object.keys(previous).find(
        (key) => previous[key]!.legacy && previous[key]!.title === gift.id,
      );
      if (legacyKey !== undefined) observedGiftKeys.add(legacyKey);
      const prior = previous[gift.stateKey] ?? (legacyKey === undefined ? undefined : previous[legacyKey]);
      if (gift.deferred) {
        if (prior) current[gift.stateKey] = withoutLegacyMarker(prior);
        continue;
      }
      if (gift.outcome === Outcomes.NOT_CLAIMABLE) {
        if (prior) current[gift.stateKey] = withoutLegacyMarker(prior);
        continue;
      }
      const previousStreak = prior?.streak;
      if (gift.outcome === Outcomes.TRANSIENT) {
        const streak = (previousStreak ?? 0) + 1;
        const failureAt = gift.transientAt ? new Date(gift.transientAt) : now;
        current[gift.stateKey] = {
          streak,
          title: gift.id,
          ...(streak >= PERSISTENT_TRANSIENT_RUNS
            ? { nextAttemptAt: new Date(failureAt.getTime() + GIFT_CLAIM_BACKOFF_MS).toISOString() }
            : {}),
        };
      } else if (
        prior !== undefined &&
        prior.streak >= PERSISTENT_TRANSIENT_RUNS &&
        !isExpectedOutcome(gift.outcome)
      ) {
        current[gift.stateKey] = withoutLegacyMarker(prior);
      }
    }

    for (const [giftKey, prior] of Object.entries(previous)) {
      if (!observedGiftKeys.has(giftKey)) {
        current[giftKey] = prior;
      }
    }

    if (Object.keys(current).length === 0) delete state.accounts[accountKey];
    else state.accounts[accountKey] = current;
  }

  let prunedAccount = false;
  if (pruneMissingAccounts) {
    for (const accountKey of Object.keys(state.accounts)) {
      if (configuredAccountKeys.has(accountKey)) continue;
      delete state.accounts[accountKey];
      prunedAccount = true;
    }
  }

  if (!observedAccount && !prunedAccount) return;

  await writeDegradedGiftState(filePath, state);
}

function withoutLegacyMarker(streak: PersistedGiftStreak): PersistedGiftStreak {
  const current = { ...streak };
  delete current.legacy;
  return current;
}

async function readDegradedGiftState(filePath: string, now: Date): Promise<DegradedGiftState> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (isNotFoundError(err)) return { version: 3, accounts: {} };
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("persistent degraded-gift state must be a JSON object");
  }

  const candidate = parsed as { version?: unknown; accounts?: unknown };
  if (
    (candidate.version !== 1 && candidate.version !== 2 && candidate.version !== 3) ||
    !candidate.accounts ||
    typeof candidate.accounts !== "object" ||
    Array.isArray(candidate.accounts)
  ) {
    throw new Error("persistent degraded-gift state has an unsupported or invalid shape");
  }

  const accounts: Record<string, Record<string, PersistedGiftStreak>> = {};
  for (const [accountKey, rawGifts] of Object.entries(candidate.accounts)) {
    if (!rawGifts || typeof rawGifts !== "object" || Array.isArray(rawGifts)) {
      throw new Error("persistent degraded-gift account state must be an object");
    }
    const gifts: Record<string, PersistedGiftStreak> = {};
    for (const [giftKey, rawStreak] of Object.entries(rawGifts)) {
      if (candidate.version === 1) {
        if (typeof rawStreak !== "number" || !Number.isInteger(rawStreak) || rawStreak < 1) {
          throw new Error("persistent degraded-gift streaks must be positive integers");
        }
        const streak = rawStreak;
        gifts[giftKey] = {
          streak,
          title: giftKey,
          ...(streak >= PERSISTENT_TRANSIENT_RUNS
            ? { nextAttemptAt: new Date(now.getTime() + GIFT_CLAIM_BACKOFF_MS).toISOString() }
            : {}),
          legacy: true,
        };
        continue;
      }

      if (!rawStreak || typeof rawStreak !== "object" || Array.isArray(rawStreak)) {
        throw new Error("persistent degraded-gift entry must be an object");
      }
      const entry = rawStreak as {
        streak?: unknown;
        title?: unknown;
        legacy?: unknown;
        nextAttemptAt?: unknown;
      };
      if (typeof entry.streak !== "number" || !Number.isInteger(entry.streak) || entry.streak < 1) {
        throw new Error("persistent degraded-gift streaks must be positive integers");
      }
      if (typeof entry.title !== "string" || (entry.legacy !== undefined && entry.legacy !== true)) {
        throw new Error("persistent degraded-gift entry must include a title");
      }
      let nextAttemptAt: string | undefined;
      if (entry.nextAttemptAt !== undefined) {
        if (typeof entry.nextAttemptAt !== "string" || !Number.isFinite(Date.parse(entry.nextAttemptAt))) {
          throw new Error("persistent degraded-gift retry time must be a valid timestamp");
        }
        nextAttemptAt = entry.nextAttemptAt;
      } else if (entry.streak >= PERSISTENT_TRANSIENT_RUNS) {
        nextAttemptAt = new Date(now.getTime() + GIFT_CLAIM_BACKOFF_MS).toISOString();
      }
      gifts[giftKey] = {
        streak: entry.streak,
        title: entry.title,
        ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
        ...(entry.legacy === true ? { legacy: true } : {}),
      };
    }
    accounts[accountKey] = gifts;
  }

  return { version: 3, accounts };
}

async function writeDegradedGiftState(filePath: string, state: DegradedGiftState): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(temporaryPath, filePath);
}

function determineExitCode(report: RunAllReport): number {
  if (report.errors.length > 0) return 1;

  const hasAccounts = report.accounts.length > 0;
  const allAccountsExpired =
    hasAccounts && report.accounts.every((account) => account.tokenStatus === Outcomes.TOKEN_EXPIRED);

  return allAccountsExpired ? 2 : 0;
}

function escapeMd(s: string): string {
  return s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

async function readDeadCodeCache(filePath: string): Promise<DeadCodeCache> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as DeadCodeCache;
  } catch (err) {
    if (isNotFoundError(err)) return {};
    log.warn(`could not read dead-code cache at ${filePath}:`, redactForLog(err));
    return {};
  }
}

async function markCodeDead(
  filePath: string,
  deadCodeCache: DeadCodeCache,
  code: string,
  accountName: string,
): Promise<void> {
  const existing = deadCodeCache[code];
  if (existing) {
    if (!existing.accounts_tried.includes(accountName)) {
      existing.accounts_tried.push(accountName);
      await writeDeadCodeCacheAtomic(filePath, deadCodeCache);
    }
    return;
  }

  deadCodeCache[code] = {
    marked_dead_at: new Date().toISOString(),
    first_seen_outcome: Outcomes.CODE_INVALID_OR_EXPIRED,
    accounts_tried: [accountName],
  };
  await writeDeadCodeCacheAtomic(filePath, deadCodeCache);
}

async function writeDeadCodeCacheAtomic(filePath: string, deadCodeCache: DeadCodeCache): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(deadCodeCache, null, 2)}\n`, "utf8");
  await fs.rename(tmp, filePath);
}

function dirname(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) return ".";
  return filePath.slice(0, idx);
}

function isNotFoundError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
}

function isTransientRedeemError(err: unknown): boolean {
  if (err instanceof ApiError) {
    // A lone auth rejection on this side-effecting POST is reported by
    // ApiClient as a TransientError (see client.ts's replay policy comment),
    // but it must never be replayed here: the request already had its one
    // and only send. Retrying it would resurrect the exact
    // send-a-side-effecting-request-twice risk #204/#243 rejected — the
    // request has status 401/403 preserved on the error even though its name
    // is "TransientError", so check status before falling through to the
    // name-based check below.
    if (err.status === 401 || err.status === 403) return false;
    if (err.status === 429) return true;
    if (err.status !== undefined && err.status >= 500 && err.status <= 599) return true;
  }

  const name = (err as { name?: string }).name;
  if (name === "TransientError") return true;
  if (err instanceof TypeError) return true; // catches Node fetch's "TypeError: fetch failed" for unreachable hosts

  const code = String((err as { code?: unknown }).code ?? "").toUpperCase();
  return TRANSIENT_NETWORK_CODES.has(code);
}

const MAX_RETRY_AFTER_MS = 60_000; // cap against hostile servers returning large Retry-After values

function getRetryDelayMs(err: unknown, attempt: number): number {
  if (err instanceof ApiError && err.status === 429 && Number.isFinite(err.retryAfterMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, err.retryAfterMs ?? 0));
  }
  return RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]!;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
