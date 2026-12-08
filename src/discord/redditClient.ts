// Compliant, fail-closed Reddit promo-code discovery client supporting:
//   - Public Reddit Atom/RSS feeds (`/r/<sub >/new/.rss`, `/comments/.rss`)
//   - Authenticated Reddit OAuth Data API (`https://oauth.reddit.com/r/<sub>/new.json`)
//     using approved Reddit Developer App `client_credentials` via env secrets
//
// Compliance & safety invariants:
//   - Never bypasses anti-bot controls, solves JS challenges, or scrapes user sessions.
//   - Fails closed on HTTP 401/403/429, HTML/JS challenges, network errors, invalid
//     payloads, or incomplete OAuth config — never masquerades an unread source as a
//     clean 0-candidate scan.
//   - Never logs, persists, or returns credentials in errors, reports, or summaries.
//   - Never triggers promo-code redemption; discovered codes are strictly `reported`.

import { redactString } from "../lib/redact.ts";
import { bullet, heading, table } from "../lib/summary.ts";
import {
  filterSafePromoCodeRecords,
  mergeSafePromoCodeRecords,
  type PromoDiscoverySource,
  type SafePromoCodeRecord,
} from "../promo/safeCodeRecord.ts";
import {
  extractRedditSafeCodeRecords,
  parseRedditAtomFeedDetailed,
  parseRedditListingPage,
  type RedditPostItem,
} from "./redditFeed.ts";

export const DEFAULT_REDDIT_SUBREDDITS = ["startrekfleetcommand"] as const;
export const DEFAULT_REDDIT_RSS_BASE_URL = "https://www.reddit.com";
export const DEFAULT_REDDIT_OAUTH_BASE_URL = "https://oauth.reddit.com";
export const DEFAULT_REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
export const DEFAULT_REDDIT_RSS_USER_AGENT =
  "node:stfc-gift-redeemer:0.1.0 (read-only promo discovery; https://github.com/Jamula/stfc)";

export const REDDIT_ENV_VARS = {
  clientId: "REDDIT_CLIENT_ID",
  clientSecret: "REDDIT_CLIENT_SECRET",
  userAgent: "REDDIT_USER_AGENT",
} as const;

export const REDDIT_SCAN_LIMITS = {
  defaultWindowHours: 72,
  minWindowHours: 1,
  maxWindowHours: 720,
  defaultMaxPages: 3,
  minMaxPages: 1,
  maxMaxPages: 10,
  defaultMaxItems: 100,
  minMaxItems: 1,
  maxMaxItems: 500,
  defaultPageLimit: 25,
  minPageLimit: 1,
  maxPageLimit: 100,
  defaultTimeoutMs: 10_000,
  defaultRateLimitRetryCap: 2,
  defaultTransientRetryCap: 1,
  defaultBaseBackoffMs: 1_000,
  defaultMaxBackoffMs: 30_000,
} as const;

const SUBREDDIT_NAME_RE = /^[A-Za-z0-9_]{2,21}$/;
const REDDIT_FULLNAME_RE = /^t[13]_[A-Za-z0-9]+$/;
const HTML_MARKER_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const CHALLENGE_MARKER_RE =
  /(whoa there,\s*pardner|blocked by network security|please wait while we verify|enable javascript|just a moment\.\.\.|verify you are human|cf-challenge|reddit\s*-\s*dive into anything)/i;

export type RedditAccessMode = "auto" | "rss" | "oauth";
export type RedditResolvedSource = Extract<PromoDiscoverySource, "reddit-rss" | "reddit-api">;
export type RedditFeedKind = "posts" | "comments";

export type RedditScanStatus =
  | "ok"
  | "partial"
  | "missing_config"
  | "auth_failed"
  | "access_denied"
  | "challenge_blocked"
  | "rate_limited"
  | "invalid_payload"
  | "dead_code_cache_unavailable"
  | "network_error";

export interface RedditRateLimitInfo {
  remaining?: number;
  resetSeconds?: number;
  retryAfterMs?: number;
  retriesAttempted: number;
}

export interface RedditSourceScanCoverage {
  subreddit: string;
  feedKind: RedditFeedKind;
  accessMethod: RedditResolvedSource;
  status: Exclude<RedditScanStatus, "partial" | "dead_code_cache_unavailable">;
  httpStatus?: number;
  pagesFetched: number;
  itemsFetched: number;
  itemsInWindow: number;
  itemsOutOfWindow: number;
  droppedModeration: number;
  truncatedByCap: boolean;
  rateLimit: RedditRateLimitInfo;
  errorMessage?: string;
  remediation?: string;
}

export interface RedditScanBounds {
  windowHours: number;
  maxPages: number;
  maxItems: number;
  pageLimit: number;
  includeComments: boolean;
}

export interface RedditScanTotals {
  sourcesRequested: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  pagesFetched: number;
  itemsFetched: number;
  itemsInWindow: number;
  itemsOutOfWindow: number;
  droppedModeration: number;
  rawCandidates: number;
  freshCandidates: number;
  alreadyKnownCandidates: number;
  deadCachedCandidates: number;
}

export interface RedditScanReport {
  status: RedditScanStatus;
  verifiedAt: string;
  accessMethod: RedditResolvedSource;
  windowStart: string;
  windowEnd: string;
  bounds: RedditScanBounds;
  sources: RedditSourceScanCoverage[];
  totals: RedditScanTotals;
  candidates: {
    fresh: SafePromoCodeRecord[];
    alreadyKnown: SafePromoCodeRecord[];
    deadCached: SafePromoCodeRecord[];
  };
  errorMessage?: string;
  remediation?: string;
}

// ── Typed errors ────────────────────────────────────────────────────────────

export class RedditConfigError extends Error {
  override readonly name = "RedditConfigError";
}

export class RedditAuthError extends Error {
  override readonly name = "RedditAuthError";
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export class RedditAccessDeniedError extends Error {
  override readonly name = "RedditAccessDeniedError";
  readonly httpStatus: number;
  constructor(message: string, httpStatus = 403) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

export class RedditChallengeError extends Error {
  override readonly name = "RedditChallengeError";
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export class RedditRateLimitError extends Error {
  override readonly name = "RedditRateLimitError";
  readonly httpStatus = 429;
  readonly retryAfterMs?: number;
  readonly retriesAttempted: number;
  constructor(message: string, opts: { retryAfterMs?: number; retriesAttempted: number }) {
    super(message);
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    this.retriesAttempted = opts.retriesAttempted;
  }
}

export class RedditInvalidPayloadError extends Error {
  override readonly name = "RedditInvalidPayloadError";
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export class RedditNetworkError extends Error {
  override readonly name = "RedditNetworkError";
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

// ── Auth & secret redaction ─────────────────────────────────────────────────

export interface ResolvedRedditAuthConfig {
  accessMethod: RedditResolvedSource;
  userAgent: string;
  oauth?: {
    clientId: string;
    clientSecret: string;
  };
}

export function resolveRedditAuthConfig(
  mode: RedditAccessMode,
  env: Record<string, string | undefined> = process.env,
): ResolvedRedditAuthConfig {
  const clientId = env[REDDIT_ENV_VARS.clientId]?.trim() ?? "";
  const clientSecret = env[REDDIT_ENV_VARS.clientSecret]?.trim() ?? "";
  const userAgent = env[REDDIT_ENV_VARS.userAgent]?.trim() ?? "";

  if (mode === "rss") {
    return {
      accessMethod: "reddit-rss",
      userAgent: userAgent || DEFAULT_REDDIT_RSS_USER_AGENT,
    };
  }

  const hasId = clientId.length > 0;
  const hasSecret = clientSecret.length > 0;

  if (mode === "oauth") {
    const missing: string[] = [];
    if (!hasId) missing.push(REDDIT_ENV_VARS.clientId);
    if (!hasSecret) missing.push(REDDIT_ENV_VARS.clientSecret);
    if (!userAgent) missing.push(REDDIT_ENV_VARS.userAgent);
    if (missing.length > 0) {
      throw new RedditConfigError(
        `Reddit OAuth mode requires environment variable(s): ${missing.join(", ")}. See docs/REDDIT-DISCOVERY-SETUP.md.`,
      );
    }
    return {
      accessMethod: "reddit-api",
      userAgent,
      oauth: { clientId, clientSecret },
    };
  }

  // mode === "auto"
  if (!hasId && !hasSecret) {
    return {
      accessMethod: "reddit-rss",
      userAgent: userAgent || DEFAULT_REDDIT_RSS_USER_AGENT,
    };
  }

  const missing: string[] = [];
  if (!hasId) missing.push(REDDIT_ENV_VARS.clientId);
  if (!hasSecret) missing.push(REDDIT_ENV_VARS.clientSecret);
  if (!userAgent) missing.push(REDDIT_ENV_VARS.userAgent);
  if (missing.length > 0) {
    throw new RedditConfigError(
      `Incomplete Reddit OAuth configuration; missing: ${missing.join(", ")}. Complete all three variables or run with --mode rss.`,
    );
  }

  return {
    accessMethod: "reddit-api",
    userAgent,
    oauth: { clientId, clientSecret },
  };
}

export function redactRedditSecrets(input: string, secrets: readonly string[]): string {
  let out = redactString(input);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

// ── Header / response inspection ────────────────────────────────────────────

/**
 * Parse the server's required wait delay from `Retry-After` or
 * `X-Ratelimit-Reset` WITHOUT clamping to `maxBackoffMs`, so callers can
 * compare the full required delay against their bounded wait budget and fail
 * closed with `rate_limited` rather than retrying early.
 */
export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  resetHeader: string | null,
  nowMs: number,
): number | undefined {
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return Math.max(0, Math.ceil(Number(trimmed) * 1000));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - nowMs);
    }
  }
  if (resetHeader) {
    const trimmed = resetHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return Math.max(0, Math.ceil(Number(trimmed) * 1000));
    }
  }
  return undefined;
}

function parseOptionalNumber(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isValidJsonPayload(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function isChallengeOrHtmlBlock(contentType: string | null, body: string): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml")) {
    return true;
  }
  const head = body.slice(0, 4096);
  if (HTML_MARKER_RE.test(head)) return true;
  // Exempt valid JSON payloads (validated separately by the OAuth parser) so
  // ordinary Reddit posts discussing CAPTCHAs/JavaScript do not false-positive.
  if ((ct.includes("application/json") || ct.includes("+json") || head.trimStart().startsWith("{")) && isValidJsonPayload(body)) {
    return false;
  }
  if (CHALLENGE_MARKER_RE.test(head) && !/<feed\b/i.test(head)) return true;
  return false;
}

function readTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Request timed out while reading response body."));
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("Request timed out while reading response body."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (text) => {
        signal.removeEventListener("abort", onAbort);
        resolve(text);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function validateRedditAtomDocument(body: string): string | null {
  const withoutBom = body.replace(/^\uFEFF/, "");
  if (withoutBom.trim().length === 0) {
    return "Reddit RSS response was empty.";
  }

  // Verify CDATA sections and XML comments are properly terminated before stripping them.
  let scan = "";
  let i = 0;
  while (i < withoutBom.length) {
    if (withoutBom.startsWith("<![CDATA[", i)) {
      const end = withoutBom.indexOf("]]>", i + 9);
      if (end === -1) {
        return "Reddit RSS Atom document has an unterminated CDATA section.";
      }
      i = end + 3;
      continue;
    }
    if (withoutBom.startsWith("<!--", i)) {
      const end = withoutBom.indexOf("-->", i + 4);
      if (end === -1) {
        return "Reddit RSS Atom document has an unterminated XML comment.";
      }
      i = end + 3;
      continue;
    }
    scan += withoutBom[i];
    i += 1;
  }

  const trimmed = scan
    .replace(/^\s*(?:<\?xml\b[^>]*\?>\s*)*/i, "")
    .trim();

  if (!/^<feed(?:\s[^>]*)?>/i.test(trimmed)) {
    return "Reddit RSS response did not start with a valid Atom <feed> element.";
  }

  const selfClosingRoot = /^<feed(?:\s[^>]*)?\/>\s*$/i.test(trimmed);
  if (selfClosingRoot) {
    return null;
  }

  const openEnd = trimmed.indexOf(">");
  const closeMatch = /<\/feed\s*>\s*$/i.exec(trimmed);
  if (openEnd === -1 || !closeMatch) {
    return "Reddit RSS Atom document is truncated or missing a closing </feed> tag.";
  }

  const inner = trimmed.slice(openEnd + 1, closeMatch.index);
  if (/<feed\b/i.test(inner) || /<\/feed\b/i.test(inner)) {
    return "Reddit RSS Atom document contains unexpected nested or duplicate <feed> tags.";
  }

  const entryTagRe = /<(\/?)entry\b([^>]*)>/gi;
  let depth = 0;
  for (const match of inner.matchAll(entryTagRe)) {
    const isClose = match[1] === "/";
    const attrs = match[2] ?? "";
    const isSelfClosing = !isClose && /\/\s*$/.test(attrs);
    if (isSelfClosing) {
      return "Reddit RSS Atom document contains a self-closing <entry> tag.";
    }
    if (isClose) {
      depth -= 1;
      if (depth < 0) {
        return "Reddit RSS Atom document contains an unmatched </entry> tag.";
      }
    } else {
      depth += 1;
      if (depth > 1) {
        return "Reddit RSS Atom document contains a nested or unclosed <entry> tag.";
      }
    }
  }

  if (depth !== 0) {
    return "Reddit RSS Atom document contains an unclosed <entry> tag.";
  }

  // Catch trailing truncated tags like `<entry` with no closing `>`.
  if (/<[^>]*$/.test(inner)) {
    return "Reddit RSS Atom document is truncated mid-tag.";
  }

  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Scan orchestrator ───────────────────────────────────────────────────────

export interface RedditDiscoveryScanOptions {
  subreddits?: readonly string[];
  mode?: RedditAccessMode;
  includeComments?: boolean;
  windowHours?: number;
  since?: Date;
  until?: Date;
  maxPages?: number;
  maxItems?: number;
  pageLimit?: number;
  knownPromoCodes?: ReadonlySet<string>;
  deadCodes?: ReadonlySet<string>;
  env?: Record<string, string | undefined>;
  rssBaseUrl?: string;
  oauthBaseUrl?: string;
  tokenUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  timeoutMs?: number;
  rateLimitRetryCap?: number;
  transientRetryCap?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

interface HttpAttemptResult {
  status: number;
  contentType: string | null;
  body: string;
  rateLimit: RedditRateLimitInfo;
}

function validateSubreddits(subreddits: readonly string[]): string[] {
  if (subreddits.length === 0) {
    throw new RedditConfigError("At least one subreddit must be specified.");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of subreddits) {
    const cleaned = raw.trim().replace(/^\/?r\//i, "");
    if (!SUBREDDIT_NAME_RE.test(cleaned)) {
      throw new RedditConfigError(
        `Invalid subreddit name "${raw}"; expected 2..21 characters matching [A-Za-z0-9_].`,
      );
    }
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(cleaned);
    }
  }
  return unique;
}

function validateBoundedInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RedditConfigError(`${name} must be an integer between ${min} and ${max} (got ${value}).`);
  }
  return value;
}

function remediationForStatus(
  status: RedditScanStatus,
  accessMethod: RedditResolvedSource,
): string | undefined {
  switch (status) {
    case "ok":
      return undefined;
    case "missing_config":
      return "Configure REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, and REDDIT_USER_AGENT via GitHub secrets (or local .env), or pass --mode rss. See docs/REDDIT-DISCOVERY-SETUP.md.";
    case "auth_failed":
      return "Verify the approved Reddit Developer App credentials (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET / REDDIT_USER_AGENT) and rotate secrets if revoked. See docs/REDDIT-DISCOVERY-SETUP.md.";
    case "access_denied":
      return accessMethod === "reddit-rss"
        ? "Reddit returned HTTP 403 for public RSS from this environment. Configure an approved Reddit OAuth Developer App (--mode oauth) and never bypass anti-bot controls. See docs/REDDIT-DISCOVERY-SETUP.md."
        : "Reddit returned HTTP 403 for the OAuth request. Confirm the subreddit is public and the approved Reddit Developer App has read access. See docs/REDDIT-DISCOVERY-SETUP.md.";
    case "challenge_blocked":
      return "Reddit returned an HTML/JavaScript verification challenge instead of feed data. Do not bypass anti-bot controls; use an approved Reddit OAuth Developer App (--mode oauth). See docs/REDDIT-DISCOVERY-SETUP.md.";
    case "rate_limited":
      return "Reddit returned HTTP 429 after bounded retries. Wait for the reset window, reduce --max-pages / --subreddits, or widen the scan interval.";
    case "invalid_payload":
      return "Reddit returned an unexpected payload that did not match Atom XML or Listing JSON. Inspect the endpoint status and retry later.";
    case "dead_code_cache_unavailable":
      return "Repair data/promo-code-dead.json before running discovery so dead codes are not re-proposed.";
    case "network_error":
      return "Transient network or upstream 5xx error prevented verification. Retry later; do not treat this run as a clean zero-candidate scan.";
    case "partial":
      return "One or more Reddit feeds failed while others succeeded. Inspect per-source statuses below; coverage is incomplete.";
  }
}

export async function runRedditDiscoveryScan(
  opts: RedditDiscoveryScanOptions = {},
): Promise<RedditScanReport> {
  const nowFn = opts.now ?? (() => new Date());
  const nowDate = nowFn();
  const verifiedAt = nowDate.toISOString();
  const mode: RedditAccessMode = opts.mode ?? "auto";
  const includeComments = opts.includeComments ?? false;

  const windowHours = opts.windowHours ?? REDDIT_SCAN_LIMITS.defaultWindowHours;
  const maxPages = opts.maxPages ?? REDDIT_SCAN_LIMITS.defaultMaxPages;
  const maxItems = opts.maxItems ?? REDDIT_SCAN_LIMITS.defaultMaxItems;
  const pageLimit = opts.pageLimit ?? REDDIT_SCAN_LIMITS.defaultPageLimit;

  const defaultEnd = opts.until ?? nowDate;
  const defaultStart =
    opts.since ?? new Date(defaultEnd.getTime() - Math.max(1, windowHours) * 3600_000);

  const bounds: RedditScanBounds = {
    windowHours,
    maxPages,
    maxItems,
    pageLimit,
    includeComments,
  };

  let subreddits: string[];
  let auth: ResolvedRedditAuthConfig;
  try {
    subreddits = validateSubreddits(opts.subreddits ?? DEFAULT_REDDIT_SUBREDDITS);
    validateBoundedInt(
      "windowHours",
      windowHours,
      REDDIT_SCAN_LIMITS.minWindowHours,
      REDDIT_SCAN_LIMITS.maxWindowHours,
    );
    validateBoundedInt(
      "maxPages",
      maxPages,
      REDDIT_SCAN_LIMITS.minMaxPages,
      REDDIT_SCAN_LIMITS.maxMaxPages,
    );
    validateBoundedInt(
      "maxItems",
      maxItems,
      REDDIT_SCAN_LIMITS.minMaxItems,
      REDDIT_SCAN_LIMITS.maxMaxItems,
    );
    validateBoundedInt(
      "pageLimit",
      pageLimit,
      REDDIT_SCAN_LIMITS.minPageLimit,
      REDDIT_SCAN_LIMITS.maxPageLimit,
    );
    if (defaultStart.getTime() >= defaultEnd.getTime()) {
      throw new RedditConfigError("Scan window start must be strictly earlier than window end.");
    }
    auth = resolveRedditAuthConfig(mode, opts.env);
  } catch (err) {
    const accessMethod: RedditResolvedSource = mode === "oauth" ? "reddit-api" : "reddit-rss";
    const msg = redactString(err instanceof Error ? err.message : String(err));
    return buildFailedReport({
      status: "missing_config",
      verifiedAt,
      accessMethod,
      windowStart: defaultStart.toISOString(),
      windowEnd: defaultEnd.toISOString(),
      bounds,
      sourcesRequested: (opts.subreddits ?? DEFAULT_REDDIT_SUBREDDITS).length * (includeComments ? 2 : 1),
      errorMessage: msg,
    });
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const timeoutMs = opts.timeoutMs ?? REDDIT_SCAN_LIMITS.defaultTimeoutMs;
  const rateLimitRetryCap = opts.rateLimitRetryCap ?? REDDIT_SCAN_LIMITS.defaultRateLimitRetryCap;
  const transientRetryCap = opts.transientRetryCap ?? REDDIT_SCAN_LIMITS.defaultTransientRetryCap;
  const baseBackoffMs = opts.baseBackoffMs ?? REDDIT_SCAN_LIMITS.defaultBaseBackoffMs;
  const maxBackoffMs = opts.maxBackoffMs ?? REDDIT_SCAN_LIMITS.defaultMaxBackoffMs;
  const rssBaseUrl = (opts.rssBaseUrl ?? DEFAULT_REDDIT_RSS_BASE_URL).replace(/\/+$/, "");
  const oauthBaseUrl = (opts.oauthBaseUrl ?? DEFAULT_REDDIT_OAUTH_BASE_URL).replace(/\/+$/, "");
  const tokenUrl = opts.tokenUrl ?? DEFAULT_REDDIT_TOKEN_URL;

  const secretsToRedact: string[] = [];
  if (auth.oauth) {
    secretsToRedact.push(
      auth.oauth.clientId,
      auth.oauth.clientSecret,
      Buffer.from(`${auth.oauth.clientId}:${auth.oauth.clientSecret}`, "utf8").toString("base64"),
    );
  }
  let nextPermittedRequestAtMs = 0;

  async function handleRateLimitResponse(
    response: Response,
    nowMs: number,
    retries: number,
  ): Promise<number> {
    const remaining = parseOptionalNumber(response.headers.get("x-ratelimit-remaining"));
    const resetSeconds = parseOptionalNumber(response.headers.get("x-ratelimit-reset"));
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get("retry-after"),
      response.headers.get("x-ratelimit-reset"),
      nowMs,
    );
    const quotaResetDelayMs =
      remaining === 0 && resetSeconds !== undefined && resetSeconds > 0
        ? Math.ceil(resetSeconds * 1000)
        : undefined;
    const requiredDelayMs =
      retryAfterMs !== undefined && quotaResetDelayMs !== undefined
        ? Math.max(retryAfterMs, quotaResetDelayMs)
        : retryAfterMs ?? quotaResetDelayMs;

    if (requiredDelayMs !== undefined && requiredDelayMs > maxBackoffMs) {
      nextPermittedRequestAtMs = Math.max(nextPermittedRequestAtMs, nowMs + requiredDelayMs);
      throw new RedditRateLimitError(
        `Reddit rate-limited request (HTTP 429); server required ${requiredDelayMs}ms wait which exceeds bounded budget (${maxBackoffMs}ms).`,
        {
          retryAfterMs: requiredDelayMs,
          retriesAttempted: retries,
        },
      );
    }
    if (retries < rateLimitRetryCap) {
      const delayMs =
        requiredDelayMs ??
        Math.min(maxBackoffMs, baseBackoffMs * 2 ** retries);
      const quotaResetAtMs =
        quotaResetDelayMs !== undefined ? nowMs + quotaResetDelayMs : undefined;
      nextPermittedRequestAtMs = Math.max(
        nextPermittedRequestAtMs,
        nowMs + delayMs,
        quotaResetAtMs ?? 0,
      );
      retries += 1;
      await sleep(delayMs);
      if (
        quotaResetAtMs === undefined ||
        quotaResetAtMs <= nowMs + delayMs
      ) {
        nextPermittedRequestAtMs = 0;
      }
      return retries;
    }
    const cooldownMs =
      requiredDelayMs ??
      Math.min(maxBackoffMs, baseBackoffMs * 2 ** retries);
    if (cooldownMs > 0) {
      nextPermittedRequestAtMs = Math.max(nextPermittedRequestAtMs, nowMs + cooldownMs);
    }
    throw new RedditRateLimitError(
      `Reddit rate-limited request (HTTP 429) after ${retries} retr${retries === 1 ? "y" : "ies"}.`,
      {
        ...(requiredDelayMs !== undefined ? { retryAfterMs: requiredDelayMs } : {}),
        retriesAttempted: retries,
      },
    );
  }

  async function requestWithBackoff(
    url: string,
    init: RequestInit,
  ): Promise<HttpAttemptResult> {
    let rateLimitRetries = 0;
    let transientRetries = 0;

    for (;;) {
      const preWaitMs = nextPermittedRequestAtMs - nowFn().getTime();
      if (preWaitMs > 0) {
        if (preWaitMs > maxBackoffMs) {
          throw new RedditRateLimitError(
            `Reddit rate-limit reset delay (${preWaitMs}ms) exceeds bounded wait budget (${maxBackoffMs}ms).`,
            {
              retryAfterMs: preWaitMs,
              retriesAttempted: rateLimitRetries,
            },
          );
        }
        await sleep(preWaitMs);
        nextPermittedRequestAtMs = 0;
      }

      let response: Response;
      let responseStatus: number | undefined;
      let body: string;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error(`Reddit request timed out after ${timeoutMs}ms.`)),
        timeoutMs,
      );
      try {
        response = await fetchImpl(url, { ...init, signal: controller.signal });
        responseStatus = response.status;
        if (response.status === 429) {
          const nowMs = nowFn().getTime();
          rateLimitRetries = await handleRateLimitResponse(response, nowMs, rateLimitRetries);
          continue;
        }
        body = await readTextWithAbort(response, controller.signal);
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof RedditRateLimitError) {
          throw err;
        }
        if (transientRetries < transientRetryCap) {
          transientRetries += 1;
          await sleep(Math.min(maxBackoffMs, baseBackoffMs * 2 ** (transientRetries - 1)));
          continue;
        }
        const detail = redactRedditSecrets(
          err instanceof Error ? err.message : String(err),
          secretsToRedact,
        );
        throw new RedditNetworkError(`Reddit request failed: ${detail}`, responseStatus);
      } finally {
        clearTimeout(timer);
      }

      const contentType = response.headers.get("content-type");
      const remaining = parseOptionalNumber(response.headers.get("x-ratelimit-remaining"));
      const resetSeconds = parseOptionalNumber(response.headers.get("x-ratelimit-reset"));
      const nowMs = nowFn().getTime();
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
        response.headers.get("x-ratelimit-reset"),
        nowMs,
      );
      const rateLimit: RedditRateLimitInfo = {
        ...(remaining !== undefined ? { remaining } : {}),
        ...(resetSeconds !== undefined ? { resetSeconds } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        retriesAttempted: rateLimitRetries,
      };

      if (response.status === 429) {
        rateLimitRetries = await handleRateLimitResponse(response, nowMs, rateLimitRetries);
        continue;
      }

      if (remaining === 0 && resetSeconds !== undefined && resetSeconds > 0) {
        const resetAtMs = nowMs + Math.ceil(resetSeconds * 1000);
        nextPermittedRequestAtMs = Math.max(nextPermittedRequestAtMs, resetAtMs);
      }

      if (response.status === 401) {
        throw new RedditAuthError("Reddit rejected credentials (HTTP 401).", 401);
      }

      if (response.status === 403) {
        if (isChallengeOrHtmlBlock(contentType, body)) {
          throw new RedditChallengeError(
            "Reddit blocked request with an HTML/JavaScript challenge (HTTP 403).",
            403,
          );
        }
        throw new RedditAccessDeniedError("Reddit denied access to endpoint (HTTP 403).", 403);
      }

      if (response.status >= 500 && response.status < 600) {
        if (isChallengeOrHtmlBlock(contentType, body) && response.status === 503) {
          throw new RedditChallengeError(
            "Reddit returned an HTML/JavaScript challenge page (HTTP 503).",
            503,
          );
        }
        if (retryAfterMs !== undefined && retryAfterMs > maxBackoffMs) {
          nextPermittedRequestAtMs = Math.max(nextPermittedRequestAtMs, nowMs + retryAfterMs);
          throw new RedditNetworkError(
            `Reddit returned HTTP ${response.status}; server requested ${retryAfterMs}ms wait which exceeds bounded budget (${maxBackoffMs}ms).`,
            response.status,
          );
        }
        if (transientRetries < transientRetryCap) {
          transientRetries += 1;
          const delayMs =
            retryAfterMs ?? Math.min(maxBackoffMs, baseBackoffMs * 2 ** (transientRetries - 1));
          const existingQuotaDeadline = nextPermittedRequestAtMs;
          nextPermittedRequestAtMs = Math.max(existingQuotaDeadline, nowMs + delayMs);
          await sleep(delayMs);
          if (existingQuotaDeadline <= nowMs + delayMs) {
            nextPermittedRequestAtMs = 0;
          }
          continue;
        }
        if (retryAfterMs !== undefined) {
          nextPermittedRequestAtMs = Math.max(nextPermittedRequestAtMs, nowMs + retryAfterMs);
        }
        throw new RedditNetworkError(`Reddit returned upstream HTTP ${response.status}.`, response.status);
      }

      if (!response.ok) {
        throw new RedditNetworkError(`Reddit returned unexpected HTTP ${response.status}.`, response.status);
      }

      if (isChallengeOrHtmlBlock(contentType, body)) {
        throw new RedditChallengeError(
          `Reddit returned an HTML/JavaScript challenge instead of feed data (HTTP ${response.status}).`,
          response.status,
        );
      }

      return {
        status: response.status,
        contentType,
        body,
        rateLimit,
      };
    }
  }

  let bearerToken: string | undefined;
  if (auth.accessMethod === "reddit-api" && auth.oauth) {
    try {
      const basic = Buffer.from(
        `${auth.oauth.clientId}:${auth.oauth.clientSecret}`,
        "utf8",
      ).toString("base64");
      const tokenRes = await requestWithBackoff(tokenUrl, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": auth.userAgent,
          Accept: "application/json",
        },
        body: "grant_type=client_credentials",
      });
      let parsedToken: unknown;
      try {
        parsedToken = JSON.parse(tokenRes.body);
      } catch {
        throw new RedditAuthError("Reddit OAuth token endpoint returned malformed JSON.", tokenRes.status);
      }
      const accessToken =
        parsedToken && typeof parsedToken === "object"
          ? (parsedToken as { access_token?: unknown }).access_token
          : undefined;
      if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
        throw new RedditAuthError("Reddit OAuth token response did not include access_token.", tokenRes.status);
      }
      bearerToken = accessToken.trim();
      secretsToRedact.push(bearerToken);
    } catch (err) {
      const classified = classifyRedditError(err, auth.accessMethod, secretsToRedact);
      return buildFailedReport({
        status: classified.status,
        verifiedAt,
        accessMethod: auth.accessMethod,
        windowStart: defaultStart.toISOString(),
        windowEnd: defaultEnd.toISOString(),
        bounds,
        sourcesRequested: subreddits.length * (includeComments ? 2 : 1),
        errorMessage: classified.message,
      });
    }
  }

  const windowStartMs = defaultStart.getTime();
  const windowEndMs = defaultEnd.getTime();
  const feedKinds: RedditFeedKind[] = includeComments ? ["posts", "comments"] : ["posts"];

  const sources: RedditSourceScanCoverage[] = [];
  const extractedRecords: SafePromoCodeRecord[] = [];

  for (const subreddit of subreddits) {
    for (const feedKind of feedKinds) {
      const coverage = await scanSingleRedditSource({
        subreddit,
        feedKind,
        accessMethod: auth.accessMethod,
        userAgent: auth.userAgent,
        bearerToken,
        rssBaseUrl,
        oauthBaseUrl,
        bounds,
        windowStartMs,
        windowEndMs,
        verifiedAt,
        requestWithBackoff,
        secretsToRedact,
      });
      sources.push(coverage.coverage);
      extractedRecords.push(...coverage.records);
    }
  }

  const sourcesSucceeded = sources.filter((s) => s.status === "ok").length;
  const sourcesFailed = sources.length - sourcesSucceeded;

  let overallStatus: RedditScanStatus;
  let errorMessage: string | undefined;
  if (sourcesFailed === 0) {
    overallStatus = "ok";
  } else if (sourcesSucceeded > 0) {
    overallStatus = "partial";
    errorMessage = `${sourcesFailed}/${sources.length} Reddit source(s) failed; scan coverage is incomplete.`;
  } else {
    const firstFailed = sources.find((s) => s.status !== "ok");
    overallStatus = firstFailed?.status ?? "network_error";
    errorMessage = firstFailed?.errorMessage;
  }

  const mergedRecords = mergeSafePromoCodeRecords(extractedRecords);
  const filtered = filterSafePromoCodeRecords(mergedRecords, {
    knownPromoCodes: opts.knownPromoCodes ?? new Set<string>(),
    deadCodes: opts.deadCodes ?? new Set<string>(),
    checkedAt: verifiedAt,
  });

  const totals: RedditScanTotals = {
    sourcesRequested: sources.length,
    sourcesSucceeded,
    sourcesFailed,
    pagesFetched: sources.reduce((sum, s) => sum + s.pagesFetched, 0),
    itemsFetched: sources.reduce((sum, s) => sum + s.itemsFetched, 0),
    itemsInWindow: sources.reduce((sum, s) => sum + s.itemsInWindow, 0),
    itemsOutOfWindow: sources.reduce((sum, s) => sum + s.itemsOutOfWindow, 0),
    droppedModeration: sources.reduce((sum, s) => sum + s.droppedModeration, 0),
    rawCandidates: mergedRecords.length,
    freshCandidates: filtered.fresh.length,
    alreadyKnownCandidates: filtered.alreadyKnown.length,
    deadCachedCandidates: filtered.deadCached.length,
  };

  const remediation = remediationForStatus(overallStatus, auth.accessMethod);

  return {
    status: overallStatus,
    verifiedAt,
    accessMethod: auth.accessMethod,
    windowStart: defaultStart.toISOString(),
    windowEnd: defaultEnd.toISOString(),
    bounds,
    sources,
    totals,
    candidates: {
      fresh: filtered.fresh,
      alreadyKnown: filtered.alreadyKnown,
      deadCached: filtered.deadCached,
    },
    ...(errorMessage ? { errorMessage } : {}),
    ...(remediation ? { remediation } : {}),
  };
}

interface ScanSingleSourceArgs {
  subreddit: string;
  feedKind: RedditFeedKind;
  accessMethod: RedditResolvedSource;
  userAgent: string;
  bearerToken?: string;
  rssBaseUrl: string;
  oauthBaseUrl: string;
  bounds: RedditScanBounds;
  windowStartMs: number;
  windowEndMs: number;
  verifiedAt: string;
  requestWithBackoff: (url: string, init: RequestInit) => Promise<HttpAttemptResult>;
  secretsToRedact: readonly string[];
}

async function scanSingleRedditSource(args: ScanSingleSourceArgs): Promise<{
  coverage: RedditSourceScanCoverage;
  records: SafePromoCodeRecord[];
}> {
  const inWindowPosts: RedditPostItem[] = [];
  const seenItemIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pagesFetched = 0;
  let itemsFetched = 0;
  let itemsInWindow = 0;
  let itemsOutOfWindow = 0;
  let truncatedByCap = false;
  let lastHttpStatus: number | undefined;
  let lastRateLimit: RedditRateLimitInfo = { retriesAttempted: 0 };

  try {
    for (let page = 0; page < args.bounds.maxPages; page++) {
      const remainingItemBudget = args.bounds.maxItems - itemsFetched;
      if (remainingItemBudget <= 0) {
        truncatedByCap = true;
        break;
      }
      const limit = Math.min(args.bounds.pageLimit, remainingItemBudget);
      const url = buildRedditFeedUrl({
        accessMethod: args.accessMethod,
        rssBaseUrl: args.rssBaseUrl,
        oauthBaseUrl: args.oauthBaseUrl,
        subreddit: args.subreddit,
        feedKind: args.feedKind,
        limit,
        after: cursor,
      });

      const headers: Record<string, string> = {
        "User-Agent": args.userAgent,
        Accept:
          args.accessMethod === "reddit-api"
            ? "application/json"
            : "application/atom+xml, application/xml, text/xml;q=0.9",
      };
      if (args.accessMethod === "reddit-api" && args.bearerToken) {
        headers.Authorization = `Bearer ${args.bearerToken}`;
      }

      const res = await args.requestWithBackoff(url, { method: "GET", headers });
      lastHttpStatus = res.status;
      lastRateLimit = {
        ...res.rateLimit,
        retriesAttempted: lastRateLimit.retriesAttempted + res.rateLimit.retriesAttempted,
      };
      pagesFetched += 1;

      const parsed = parseFeedResponse(args.accessMethod, res.body, res.status, limit);
      if (parsed.after && seenCursors.has(parsed.after)) {
        throw new RedditInvalidPayloadError(
          "Reddit listing returned a repeated non-null pagination cursor; pagination stalled.",
          res.status,
        );
      }
      if (parsed.rawEntries === 0) {
        break;
      }

      let reachedOlderThanWindow = false;
      for (const post of parsed.posts) {
        if (itemsFetched >= args.bounds.maxItems) {
          truncatedByCap = true;
          break;
        }
        if (seenItemIds.has(post.id)) continue;
        seenItemIds.add(post.id);
        itemsFetched += 1;

        const tsMs = Date.parse(post.publishedAt);
        if (!Number.isFinite(tsMs)) {
          itemsOutOfWindow += 1;
          continue;
        }
        if (tsMs > args.windowEndMs) {
          itemsOutOfWindow += 1;
          continue;
        }
        if (tsMs < args.windowStartMs) {
          itemsOutOfWindow += 1;
          reachedOlderThanWindow = true;
          continue;
        }
        itemsInWindow += 1;
        inWindowPosts.push(post);
      }

      if (reachedOlderThanWindow) break;
      if (itemsFetched >= args.bounds.maxItems) {
        if (parsed.after !== null) truncatedByCap = true;
        break;
      }

      const nextCursor = parsed.after;
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        throw new RedditInvalidPayloadError(
          "Reddit listing returned a repeated non-null pagination cursor; pagination stalled.",
          res.status,
        );
      }
      if (page + 1 >= args.bounds.maxPages) {
        truncatedByCap = true;
        break;
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const extraction = extractRedditSafeCodeRecords(inWindowPosts, {
      source: args.accessMethod,
      seenAt: args.verifiedAt,
    });

    return {
      coverage: {
        subreddit: args.subreddit,
        feedKind: args.feedKind,
        accessMethod: args.accessMethod,
        status: "ok",
        ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
        pagesFetched,
        itemsFetched,
        itemsInWindow,
        itemsOutOfWindow,
        droppedModeration: extraction.droppedModeration,
        truncatedByCap,
        rateLimit: lastRateLimit,
      },
      records: extraction.records,
    };
  } catch (err) {
    const classified = classifyRedditError(err, args.accessMethod, args.secretsToRedact);
    const partialExtraction =
      inWindowPosts.length > 0
        ? extractRedditSafeCodeRecords(inWindowPosts, {
            source: args.accessMethod,
            seenAt: args.verifiedAt,
          })
        : { droppedModeration: 0, records: [] as SafePromoCodeRecord[] };

    return {
      coverage: {
        subreddit: args.subreddit,
        feedKind: args.feedKind,
        accessMethod: args.accessMethod,
        status: classified.status,
        ...(classified.httpStatus !== undefined
          ? { httpStatus: classified.httpStatus }
          : lastHttpStatus !== undefined
            ? { httpStatus: lastHttpStatus }
            : {}),
        pagesFetched,
        itemsFetched,
        itemsInWindow,
        itemsOutOfWindow,
        droppedModeration: partialExtraction.droppedModeration,
        truncatedByCap,
        rateLimit: {
          ...lastRateLimit,
          ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
          retriesAttempted:
            lastRateLimit.retriesAttempted + (classified.retriesAttempted ?? 0),
        },
        errorMessage: classified.message,
        ...(classified.remediation ? { remediation: classified.remediation } : {}),
      },
      records: partialExtraction.records,
    };
  }
}

function buildRedditFeedUrl(args: {
  accessMethod: RedditResolvedSource;
  rssBaseUrl: string;
  oauthBaseUrl: string;
  subreddit: string;
  feedKind: RedditFeedKind;
  limit: number;
  after: string | null;
}): string {
  const params = new URLSearchParams();
  params.set("limit", String(args.limit));
  if (args.after) params.set("after", args.after);

  if (args.accessMethod === "reddit-api") {
    params.set("raw_json", "1");
    const suffix = args.feedKind === "comments" ? "comments.json" : "new.json";
    return `${args.oauthBaseUrl}/r/${encodeURIComponent(args.subreddit)}/${suffix}?${params.toString()}`;
  }

  const suffix = args.feedKind === "comments" ? "comments/.rss" : "new/.rss";
  return `${args.rssBaseUrl}/r/${encodeURIComponent(args.subreddit)}/${suffix}?${params.toString()}`;
}

function parseFeedResponse(
  accessMethod: RedditResolvedSource,
  body: string,
  httpStatus: number,
  requestedLimit: number,
): { posts: RedditPostItem[]; after: string | null; rawEntries: number; rejectedEntries: number } {
  if (accessMethod === "reddit-api") {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new RedditInvalidPayloadError("Reddit OAuth response was not valid JSON.", httpStatus);
    }
    let page: ReturnType<typeof parseRedditListingPage>;
    try {
      page = parseRedditListingPage(json);
    } catch (err) {
      throw new RedditInvalidPayloadError(
        err instanceof Error ? err.message : "Reddit OAuth listing payload had an invalid shape.",
        httpStatus,
      );
    }
    if (page.rejectedEntries > 0) {
      throw new RedditInvalidPayloadError(
        `Reddit OAuth listing contained ${page.rejectedEntries}/${page.rawEntries} unreadable or incomplete entries.`,
        httpStatus,
      );
    }
    return page;
  }

  const atomValidationError = validateRedditAtomDocument(body);
  if (atomValidationError) {
    throw new RedditInvalidPayloadError(atomValidationError, httpStatus);
  }
  const parsed = parseRedditAtomFeedDetailed(body);
  if (parsed.rejectedEntries > 0) {
    throw new RedditInvalidPayloadError(
      `Reddit RSS Atom feed contained ${parsed.rejectedEntries}/${parsed.rawEntries} unreadable or untrusted entries.`,
      httpStatus,
    );
  }
  const lastId = parsed.posts.length > 0 ? parsed.posts[parsed.posts.length - 1]!.id : "";
  const after =
    parsed.rawEntries >= requestedLimit && REDDIT_FULLNAME_RE.test(lastId) ? lastId : null;
  return { ...parsed, after };
}

function classifyRedditError(
  err: unknown,
  accessMethod: RedditResolvedSource,
  secretsToRedact: readonly string[],
): {
  status: Exclude<RedditScanStatus, "ok" | "partial" | "dead_code_cache_unavailable">;
  httpStatus?: number;
  retryAfterMs?: number;
  retriesAttempted?: number;
  message: string;
  remediation?: string;
} {
  const message = redactRedditSecrets(
    err instanceof Error ? err.message : String(err),
    secretsToRedact,
  );
  if (err instanceof RedditConfigError) {
    return {
      status: "missing_config",
      message,
      remediation: remediationForStatus("missing_config", accessMethod),
    };
  }
  if (err instanceof RedditAuthError) {
    return {
      status: "auth_failed",
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
      message,
      remediation: remediationForStatus("auth_failed", accessMethod),
    };
  }
  if (err instanceof RedditChallengeError) {
    return {
      status: "challenge_blocked",
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
      message,
      remediation: remediationForStatus("challenge_blocked", accessMethod),
    };
  }
  if (err instanceof RedditAccessDeniedError) {
    return {
      status: "access_denied",
      httpStatus: err.httpStatus,
      message,
      remediation: remediationForStatus("access_denied", accessMethod),
    };
  }
  if (err instanceof RedditRateLimitError) {
    return {
      status: "rate_limited",
      httpStatus: err.httpStatus,
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      retriesAttempted: err.retriesAttempted,
      message,
      remediation: remediationForStatus("rate_limited", accessMethod),
    };
  }
  if (err instanceof RedditInvalidPayloadError) {
    return {
      status: "invalid_payload",
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
      message,
      remediation: remediationForStatus("invalid_payload", accessMethod),
    };
  }
  if (err instanceof RedditNetworkError) {
    return {
      status: "network_error",
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
      message,
      remediation: remediationForStatus("network_error", accessMethod),
    };
  }
  return {
    status: "network_error",
    message,
    remediation: remediationForStatus("network_error", accessMethod),
  };
}

function buildFailedReport(args: {
  status: Exclude<RedditScanStatus, "ok" | "partial">;
  verifiedAt: string;
  accessMethod: RedditResolvedSource;
  windowStart: string;
  windowEnd: string;
  bounds: RedditScanBounds;
  sourcesRequested: number;
  errorMessage: string;
}): RedditScanReport {
  const remediation = remediationForStatus(args.status, args.accessMethod);
  return {
    status: args.status,
    verifiedAt: args.verifiedAt,
    accessMethod: args.accessMethod,
    windowStart: args.windowStart,
    windowEnd: args.windowEnd,
    bounds: args.bounds,
    sources: [],
    totals: {
      sourcesRequested: args.sourcesRequested,
      sourcesSucceeded: 0,
      sourcesFailed: args.sourcesRequested,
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
    candidates: {
      fresh: [],
      alreadyKnown: [],
      deadCached: [],
    },
    errorMessage: args.errorMessage,
    ...(remediation ? { remediation } : {}),
  };
}

// ── Operator formatting ─────────────────────────────────────────────────────

export function formatRedditScanStatus(report: RedditScanReport): string {
  const { totals } = report;
  if (report.status === "ok") {
    return (
      `COMPLETE — ${totals.freshCandidates} new reported candidate(s) ` +
      `(inspected ${totals.itemsInWindow} in-window / ${totals.itemsFetched} total items across ` +
      `${totals.sourcesSucceeded}/${totals.sourcesRequested} source(s); ` +
      `${totals.alreadyKnownCandidates} already known, ${totals.deadCachedCandidates} dead-cached; ` +
      `window ${report.windowStart}..${report.windowEnd})`
    );
  }
  if (report.status === "partial") {
    return (
      `PARTIAL — ${totals.sourcesSucceeded}/${totals.sourcesRequested} source(s) read, ` +
      `${totals.sourcesFailed} failed; coverage is incomplete and 0 candidates does not prove absence of codes`
    );
  }
  return (
    `FAILED (${report.status}) — Reddit source could not be verified ` +
    `(0/${totals.sourcesRequested} source(s) read); this is NOT a clean zero-candidate scan`
  );
}

export function renderRedditScanSummary(report: RedditScanReport): string {
  const lines: string[] = [
    heading(2, "Reddit Promo-Code Discovery"),
    "",
    bullet(`**Status:** ${formatRedditScanStatus(report)}`),
    bullet(`**Verified at:** \`${report.verifiedAt}\``),
    bullet(`**Access method:** \`${report.accessMethod}\``),
    bullet(`**Window:** \`${report.windowStart}\` → \`${report.windowEnd}\``),
    bullet(
      `**Bounds:** maxPages=${report.bounds.maxPages}, maxItems=${report.bounds.maxItems}, pageLimit=${report.bounds.pageLimit}, includeComments=${report.bounds.includeComments}`,
    ),
    bullet("**Redemption:** read-only discovery (no automatic redemption attempted)."),
    "",
  ];

  if (report.errorMessage) {
    lines.push(`> **Error:** ${report.errorMessage}\n`);
  }
  if (report.remediation) {
    lines.push(`> **Next step:** ${report.remediation}\n`);
  }

  if (report.sources.length > 0) {
    lines.push(heading(3, "Source Coverage"));
    lines.push(
      table(
        ["Subreddit", "Feed", "Status", "HTTP", "Pages", "Items (in window)", "Moderation dropped", "Retries"],
        report.sources.map((s) => [
          `r/${s.subreddit}`,
          s.feedKind,
          s.status,
          s.httpStatus !== undefined ? String(s.httpStatus) : "—",
          String(s.pagesFetched),
          `${s.itemsFetched} (${s.itemsInWindow})`,
          String(s.droppedModeration),
          String(s.rateLimit.retriesAttempted),
        ]),
      ),
    );
  }

  const allCandidates = [
    ...report.candidates.fresh,
    ...report.candidates.alreadyKnown,
    ...report.candidates.deadCached,
  ];
  if (allCandidates.length > 0) {
    lines.push(heading(3, "Candidate Reports (community-reported, not verified redeemed)"));
    lines.push(
      table(
        ["Code", "Status", "Reported Ops", "Source Timestamp", "Permalink"],
        allCandidates.map((c) => [
          `\`${c.code}\``,
          c.redemptionStatus,
          c.reportedOpsEligibility.summary,
          c.sourceTimestamp,
          c.sourcePermalink,
        ]),
      ),
    );
  } else if (report.status === "ok") {
    lines.push("_No promo-code candidates found within the inspected window._\n");
  }

  return lines.join("\n");
}
