// Read-only Reddit promo-code discovery skill.
//
// Runs a bounded, fail-closed Reddit RSS/Atom or authenticated OAuth Data API
// scan, deduplicates candidates against `promo-codes.txt` and
// `data/promo-code-dead.json`, and outputs reviewable `SafePromoCodeRecord`
// reports. Never triggers automatic promo redemption or mutates local files.

import { promises as fs } from "node:fs";
import {
  DEFAULT_DEAD_CODES_PATH,
  DeadCodeCacheError,
  PromoCodesFileError,
  readDeadCodes,
  readPromoCodes,
} from "../lib/promoCodes.ts";
import { redactForLog } from "../lib/redact.ts";
import type { SummaryWriter } from "../lib/summary.ts";
import {
  DEFAULT_REDDIT_SUBREDDITS,
  REDDIT_SCAN_LIMITS,
  formatRedditScanStatus,
  renderRedditScanSummary,
  runRedditDiscoveryScan,
  type RedditAccessMode,
  type RedditScanReport,
  type RedditScanStatus,
} from "../discord/redditClient.ts";

export const REDDIT_DISCOVER_EXIT_OK = 0;
export const REDDIT_DISCOVER_EXIT_INFRA_FAILURE = 1;
export const REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS = 2;

export interface RedditDiscoverWriter {
  log: (...parts: unknown[]) => void;
  error: (...parts: unknown[]) => void;
}

export interface RedditDiscoverOptions {
  argv?: readonly string[];
  promoCodesPath?: string;
  deadCodesPath?: string;
  summary?: SummaryWriter;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  writer?: RedditDiscoverWriter;
  rssBaseUrl?: string;
  oauthBaseUrl?: string;
  tokenUrl?: string;
  rateLimitRetryCap?: number;
  transientRetryCap?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface RedditDiscoverOutput {
  result: RedditScanReport | { help: true } | { error: string; detail: string };
  exitCode: number;
}

export interface ParsedRedditDiscoverFlags {
  help: boolean;
  json: boolean;
  subreddits: string[];
  mode: RedditAccessMode;
  windowHours: number;
  maxPages: number;
  maxItems: number;
  pageLimit: number;
  includeComments: boolean;
  promoCodesPath?: string;
  deadCodesPath?: string;
}

const USAGE = [
  "Usage: stfc-gift-redeemer reddit-discover [flags]",
  "  --subreddit <name>     Subreddit to scan (repeatable or comma-separated; default: startrekfleetcommand)",
  "  --mode <auto|rss|oauth> Access mode (default: auto)",
  `  --window-hours <N>     Lookback window in hours (${REDDIT_SCAN_LIMITS.minWindowHours}..${REDDIT_SCAN_LIMITS.maxWindowHours}; default: ${REDDIT_SCAN_LIMITS.defaultWindowHours})`,
  `  --max-pages <N>        Page cap per source (${REDDIT_SCAN_LIMITS.minMaxPages}..${REDDIT_SCAN_LIMITS.maxMaxPages}; default: ${REDDIT_SCAN_LIMITS.defaultMaxPages})`,
  `  --max-items <N>        Item cap per source (${REDDIT_SCAN_LIMITS.minMaxItems}..${REDDIT_SCAN_LIMITS.maxMaxItems}; default: ${REDDIT_SCAN_LIMITS.defaultMaxItems})`,
  `  --page-limit <N>       Items per request (${REDDIT_SCAN_LIMITS.minPageLimit}..${REDDIT_SCAN_LIMITS.maxPageLimit}; default: ${REDDIT_SCAN_LIMITS.defaultPageLimit})`,
  "  --include-comments     Also scan subreddit comments feed",
  "  --promo-codes <path>   Override promo-codes.txt path",
  "  --dead-codes <path>    Override data/promo-code-dead.json path",
  "  --json                 Emit structured JSON report to stdout",
  "  --help                 Show this usage message",
].join("\n");

export function parseRedditDiscoverArgs(
  argv: readonly string[],
): { ok: true; flags: ParsedRedditDiscoverFlags } | { ok: false; error: string } {
  const subreddits: string[] = [];
  let help = false;
  let json = false;
  let mode: RedditAccessMode = "auto";
  let windowHours: number = REDDIT_SCAN_LIMITS.defaultWindowHours;
  let maxPages: number = REDDIT_SCAN_LIMITS.defaultMaxPages;
  let maxItems: number = REDDIT_SCAN_LIMITS.defaultMaxItems;
  let pageLimit: number = REDDIT_SCAN_LIMITS.defaultPageLimit;
  let includeComments = false;
  let promoCodesPath: string | undefined;
  let deadCodesPath: string | undefined;

  const parseIntFlag = (name: string, raw: string | undefined): number | null => {
    if (raw === undefined || !/^\d+$/.test(raw.trim())) {
      return null;
    }
    return Number.parseInt(raw.trim(), 10);
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--include-comments") {
      includeComments = true;
      continue;
    }
    if (!token.startsWith("--")) {
      return { ok: false, error: `Unexpected positional argument "${token}".` };
    }

    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    let value: string | undefined;
    if (eqIdx >= 0) {
      value = token.slice(eqIdx + 1);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i += 1;
      }
    }

    switch (key) {
      case "subreddit": {
        if (!value || value.trim().length === 0) {
          return { ok: false, error: "--subreddit requires a non-empty subreddit name." };
        }
        for (const part of value.split(",")) {
          const trimmed = part.trim();
          if (trimmed.length > 0) subreddits.push(trimmed);
        }
        break;
      }
      case "mode": {
        if (value !== "auto" && value !== "rss" && value !== "oauth") {
          return { ok: false, error: `--mode must be one of: auto, rss, oauth (got "${value ?? ""}").` };
        }
        mode = value;
        break;
      }
      case "window-hours": {
        const parsed = parseIntFlag(key, value);
        if (parsed === null) {
          return { ok: false, error: `--window-hours requires a positive integer (got "${value ?? ""}").` };
        }
        windowHours = parsed;
        break;
      }
      case "max-pages": {
        const parsed = parseIntFlag(key, value);
        if (parsed === null) {
          return { ok: false, error: `--max-pages requires a positive integer (got "${value ?? ""}").` };
        }
        maxPages = parsed;
        break;
      }
      case "max-items": {
        const parsed = parseIntFlag(key, value);
        if (parsed === null) {
          return { ok: false, error: `--max-items requires a positive integer (got "${value ?? ""}").` };
        }
        maxItems = parsed;
        break;
      }
      case "page-limit": {
        const parsed = parseIntFlag(key, value);
        if (parsed === null) {
          return { ok: false, error: `--page-limit requires a positive integer (got "${value ?? ""}").` };
        }
        pageLimit = parsed;
        break;
      }
      case "promo-codes": {
        if (!value || value.trim().length === 0) {
          return { ok: false, error: "--promo-codes requires a file path." };
        }
        promoCodesPath = value.trim();
        break;
      }
      case "dead-codes": {
        if (!value || value.trim().length === 0) {
          return { ok: false, error: "--dead-codes requires a file path." };
        }
        deadCodesPath = value.trim();
        break;
      }
      default:
        return { ok: false, error: `Unknown flag "--${key}".` };
    }
  }

  return {
    ok: true,
    flags: {
      help,
      json,
      subreddits: subreddits.length > 0 ? subreddits : [...DEFAULT_REDDIT_SUBREDDITS],
      mode,
      windowHours,
      maxPages,
      maxItems,
      pageLimit,
      includeComments,
      ...(promoCodesPath ? { promoCodesPath } : {}),
      ...(deadCodesPath ? { deadCodesPath } : {}),
    },
  };
}

export function exitCodeForRedditScanStatus(status: RedditScanStatus): number {
  if (status === "ok") return REDDIT_DISCOVER_EXIT_OK;
  if (status === "missing_config" || status === "auth_failed" || status === "access_denied") {
    return REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS;
  }
  return REDDIT_DISCOVER_EXIT_INFRA_FAILURE;
}

export async function redditDiscover(
  opts: RedditDiscoverOptions = {},
): Promise<RedditDiscoverOutput> {
  const argv = opts.argv ?? process.argv.slice(3);
  const writer = opts.writer ?? console;
  const nowFn = opts.now ?? (() => new Date());

  const parsedArgs = parseRedditDiscoverArgs(argv);
  if (!parsedArgs.ok) {
    writer.error(`ERROR: ${parsedArgs.error}\n${USAGE}`);
    return {
      result: { error: "invalid-args", detail: parsedArgs.error },
      exitCode: REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS,
    };
  }

  const flags = parsedArgs.flags;
  if (flags.help) {
    writer.log(USAGE);
    return { result: { help: true }, exitCode: REDDIT_DISCOVER_EXIT_OK };
  }

  const promoCodesPath = flags.promoCodesPath ?? opts.promoCodesPath ?? "promo-codes.txt";
  const deadCodesPath = flags.deadCodesPath ?? opts.deadCodesPath ?? DEFAULT_DEAD_CODES_PATH;

  let knownPromoCodes: Set<string>;
  let deadCodes: Set<string>;
  try {
    try {
      await fs.access(promoCodesPath);
    } catch {
      throw new PromoCodesFileError(
        `Promo codes list not found at ${promoCodesPath}. Restore promo-codes.txt from the automation-state branch or pass --promo-codes <path> (see docs/REDDIT-DISCOVERY-SETUP.md).`,
      );
    }
    try {
      await fs.access(deadCodesPath);
    } catch {
      throw new DeadCodeCacheError(
        `Dead-code cache not found at ${deadCodesPath}. Restore data/promo-code-dead.json from the automation-state branch or pass --dead-codes <path> (see docs/REDDIT-DISCOVERY-SETUP.md).`,
      );
    }
    const [knownList, deadSet] = await Promise.all([
      readPromoCodes(promoCodesPath),
      readDeadCodes(deadCodesPath),
    ]);
    knownPromoCodes = new Set(knownList.map((code) => code.trim().toUpperCase()));
    deadCodes = deadSet;
  } catch (err) {
    const nowDate = nowFn();
    const verifiedAt = nowDate.toISOString();
    const windowStart = new Date(nowDate.getTime() - flags.windowHours * 3600_000).toISOString();
    const detail = redactForLog(err);
    const isDeadCacheErr = err instanceof DeadCodeCacheError;
    const isPromoErr = err instanceof PromoCodesFileError;
    const status: RedditScanStatus = isDeadCacheErr
      ? "dead_code_cache_unavailable"
      : isPromoErr
        ? "missing_config"
        : "network_error";
    const report: RedditScanReport = {
      status,
      verifiedAt,
      accessMethod: flags.mode === "oauth" ? "reddit-api" : "reddit-rss",
      windowStart,
      windowEnd: verifiedAt,
      bounds: {
        windowHours: flags.windowHours,
        maxPages: flags.maxPages,
        maxItems: flags.maxItems,
        pageLimit: flags.pageLimit,
        includeComments: flags.includeComments,
      },
      sources: [],
      totals: {
        sourcesRequested: flags.subreddits.length * (flags.includeComments ? 2 : 1),
        sourcesSucceeded: 0,
        sourcesFailed: flags.subreddits.length * (flags.includeComments ? 2 : 1),
        pagesFetched: 0,
        itemsFetched: 0,
        itemsInWindow: 0,
        itemsOutOfWindow: 0,
        droppedModeration: 0,
        rawCandidates: 0,
        freshCandidates: 0,
        alreadyKnownCandidates: 0,
        deadCachedCandidates: 0,
      },
      candidates: { fresh: [], alreadyKnown: [], deadCached: [] },
      errorMessage: isDeadCacheErr || isPromoErr ? detail : `Failed to load local promo code state: ${detail}`,
      remediation: isDeadCacheErr
        ? "Restore data/promo-code-dead.json from the automation-state branch (or pass --dead-codes <path>) and ensure it is valid JSON before running discovery so dead codes are not re-proposed."
        : "Restore promo-codes.txt from the automation-state branch (or pass an explicit file via --promo-codes <path>) before running discovery so known codes are not reported as fresh.",
    };
    await emitReport(report, flags.json, writer, opts.summary);
    return { result: report, exitCode: REDDIT_DISCOVER_EXIT_INFRA_FAILURE };
  }

  const report = await runRedditDiscoveryScan({
    subreddits: flags.subreddits,
    mode: flags.mode,
    windowHours: flags.windowHours,
    maxPages: flags.maxPages,
    maxItems: flags.maxItems,
    pageLimit: flags.pageLimit,
    includeComments: flags.includeComments,
    knownPromoCodes,
    deadCodes,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
    now: nowFn,
    rssBaseUrl: opts.rssBaseUrl,
    oauthBaseUrl: opts.oauthBaseUrl,
    tokenUrl: opts.tokenUrl,
    rateLimitRetryCap: opts.rateLimitRetryCap,
    transientRetryCap: opts.transientRetryCap,
    baseBackoffMs: opts.baseBackoffMs,
    maxBackoffMs: opts.maxBackoffMs,
  });

  await emitReport(report, flags.json, writer, opts.summary);
  return {
    result: report,
    exitCode: exitCodeForRedditScanStatus(report.status),
  };
}

async function emitReport(
  report: RedditScanReport,
  asJson: boolean,
  writer: RedditDiscoverWriter,
  summary?: SummaryWriter,
): Promise<void> {
  if (asJson) {
    writer.log(JSON.stringify(report, null, 2));
  } else {
    const statusLine = formatRedditScanStatus(report);
    if (report.status === "ok") {
      writer.log(statusLine);
    } else {
      writer.error(statusLine);
    }
    writer.log(renderRedditScanSummary(report));
  }

  if (summary) {
    try {
      await summary.append(renderRedditScanSummary(report));
    } catch (err) {
      writer.error(`WARNING: could not append Reddit discovery summary: ${redactForLog(err)}`);
    }
  }
}
