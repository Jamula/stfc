/**
 * Data minimization, redaction, and payload size bounding for MCP outputs.
 *
 * Extends `src/lib/redact.ts` so the companion MCP server can never expose:
 *   - Bearer tokens, JWTs, GitHub/AWS/API tokens, cookies, or secret env values
 *   - Identifying numeric IDs (account_id, player_id, user_id, alliance_id,
 *     bundle_id, order_id, balances, or 17-20 digit snowflakes in free text)
 *   - Private R2 object URLs / bucket paths (`game-state/...`)
 *   - Confidential store content fields (`price`, `receipt`, `sku_secret`, etc.)
 *   - Unbounded payloads exceeding the configured byte ceiling
 */

import { redactString as baseRedactString } from "../lib/redact.ts";

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
export const MAX_TEXT_FIELD_LEN = 300;
export const MAX_GIFT_TITLE_LEN = 120;

const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const API_KEY_ASSIGN_RE =
  /\b(api[_-]?key|secret|password)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?[^\s"',}]+(?:\\*["'])?/gi;
const COOKIE_HEADER_RE =
  /\b(cookie|set-cookie)(?:\\*["'])?\s*[:=]\s*[^\r\n]+/gi;
const SENSITIVE_ID_ASSIGN_RE =
  /\b(account_id|player_id|user_id|alliance_id|scopely_id|bundle_id|order_id|transaction_id|balance)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?[A-Za-z0-9._-]{3,}(?:\\*["'])?/gi;
const R2_URL_RE = /https?:\/\/[^\s"'<>]*r2\.cloudflarestorage\.com[^\s"'<>]*/gi;
const GAME_STATE_PATH_RE = /\bdata\/discord\/game-state\/[^\s"'<>]+/gi;
const PRIVATE_BLOB_URL_RE = /https?:\/\/[^\s"'<>]*\.blob\.core\.windows\.net[^\s"'<>]*/gi;
const RAW_TOKEN_FIELD_RE =
  /"(access_token|refresh_token|id_token|player_token|session_token|client_secret|bearer)"\s*:\s*"[^"]+"/gi;
const SENSITIVE_ASSIGN_KEY_RE =
  /\b(token|access_token|refresh_token|id_token|player_token|session_token|client_secret|bearer|authorization|api[_-]?key|apikey|password|secret|cookie|set-cookie)(?:\\*["'])?\s*[:=]\s*/gi;
const SNOWFLAKE_RE = /\b\d{17,20}\b/g;

const REDACTED_KEYS_RE =
  /^(?:authorization|token|access_token|refresh_token|id_token|player_token|session_token|client_secret|secret|password|cookie|set-cookie|api_key|apikey|account_id|player_id|user_id|alliance_id|scopely_id|order_id|transaction_id|receipt|sku_secret|price_cents|unit_price|balance)$/i;

const ALLOWED_URL_HOSTS_PREFIXES = [
  "https://github.com/",
  "https://discord.com/channels/",
  "https://www.reddit.com/",
  "https://reddit.com/",
  "https://old.reddit.com/",
];

const SENSITIVE_URL_PATH_RE =
  /(?:\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:api[_-]?key|secret|password|token|cookie|authorization)\s*[:=]\s*[A-Za-z0-9._~!$&'()*+,;=-]+)/i;

function containsSensitiveUrlPath(pathname: string): boolean {
  let candidate = pathname;
  for (let i = 0; i < 4; i += 1) {
    if (SENSITIVE_URL_PATH_RE.test(candidate)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return true;
    }
    if (decoded === candidate) return false;
    candidate = decoded;
  }
  return SENSITIVE_URL_PATH_RE.test(candidate);
}

function assignmentValueEnd(input: string, start: number, key: string): number {
  let cursor = start;
  let openingEscapeDepth = 0;
  while (input[cursor] === "\\") {
    openingEscapeDepth += 1;
    cursor += 1;
  }
  const quote = input[cursor];
  if (quote !== "\"" && quote !== "'") {
    if (key.toLowerCase() === "authorization") {
      const schemeCredential = /^(?:bearer|basic)\s+[^\s,}\]]+/i.exec(input.slice(cursor));
      if (schemeCredential?.[0]) return cursor + schemeCredential[0].length;
    }
    while (cursor < input.length && !/[\s,}\]]/.test(input[cursor]!)) cursor += 1;
    return cursor;
  }

  cursor += 1;
  while (cursor < input.length) {
    if (input[cursor] === quote) {
      let escapeDepth = 0;
      let prior = cursor - 1;
      while (prior >= start && input[prior] === "\\") {
        escapeDepth += 1;
        prior -= 1;
      }
      if (escapeDepth <= openingEscapeDepth) return cursor + 1;
    }
    cursor += 1;
  }
  return cursor;
}

function redactSensitiveAssignments(input: string): string {
  SENSITIVE_ASSIGN_KEY_RE.lastIndex = 0;
  let out = "";
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = SENSITIVE_ASSIGN_KEY_RE.exec(input)) !== null) {
    const key = match[1]!;
    const valueEnd = assignmentValueEnd(input, SENSITIVE_ASSIGN_KEY_RE.lastIndex, key);
    out += input.slice(lastEnd, match.index);
    out += /^(authorization|cookie|set-cookie)$/i.test(key)
      ? `${key}: [REDACTED]`
      : `${key}=[REDACTED]`;
    lastEnd = valueEnd;
    SENSITIVE_ASSIGN_KEY_RE.lastIndex = valueEnd;
  }
  return out + input.slice(lastEnd);
}

/**
 * Scrub secrets, identifying IDs, private blob/R2 URLs, and confidential
 * store tokens from arbitrary text.
 */
export function redactMcpString(input: string, opts?: { preserveProvenanceUrl?: boolean }): string {
  let out = baseRedactString(redactSensitiveAssignments(input))
    .replace(RAW_TOKEN_FIELD_RE, '"$1":"[REDACTED]"')
    .replace(GITHUB_TOKEN_RE, "[REDACTED-GH-TOKEN]")
    .replace(AWS_KEY_RE, "[REDACTED-AWS-KEY]")
    .replace(COOKIE_HEADER_RE, "$1: [REDACTED]")
    .replace(API_KEY_ASSIGN_RE, "$1=[REDACTED]")
    .replace(SENSITIVE_ID_ASSIGN_RE, "$1=[REDACTED-ID]")
    .replace(R2_URL_RE, "[REDACTED-PRIVATE-R2-URL]")
    .replace(PRIVATE_BLOB_URL_RE, "[REDACTED-PRIVATE-BLOB-URL]")
    .replace(GAME_STATE_PATH_RE, "[REDACTED-GAME-STATE-PATH]");
  if (!opts?.preserveProvenanceUrl) {
    out = out.replace(SNOWFLAKE_RE, "[REDACTED-ID]");
  }
  return out;
}

/**
 * Validate and sanitize a provenance URL. Only HTTPS URLs on explicitly
 * approved public provenance hosts (GitHub, Discord jumpLinks, Reddit) are
 * retained; private R2/Azure Blob URLs, credentialed URLs, or arbitrary hosts
 * are stripped.
 */
export function sanitizeProvenanceUrl(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  const normalized = parsed.href;
  if (!ALLOWED_URL_HOSTS_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return null;
  }
  if (containsSensitiveUrlPath(parsed.pathname)) return null;
  // Drop query/fragment that could accidentally carry tokens.
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/**
 * Sanitize an individual gift title from redeem-history.md for safe display.
 */
export function sanitizeGiftTitle(raw: string): string {
  const cleaned = redactMcpString(raw).replace(/\s+/g, " ").trim();
  if (/^\d+$/.test(cleaned)) return "[REDACTED-ID]";
  if (cleaned.length <= MAX_GIFT_TITLE_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_GIFT_TITLE_LEN - 1)}…`;
}

/**
 * Recursively redact all sensitive keys and string values in an MCP payload.
 * Preserves validated provenance URLs under `url` / `provenanceUrls` keys so
 * Discord message jumpLinks (which contain numeric channel/message segments)
 * remain usable while all other free text has snowflakes scrubbed.
 */
export function redactMcpValue<T>(value: T, keyName?: string): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const isUrlField = keyName === "url" || keyName === "provenanceUrls";
    if (isUrlField) {
      const safe = sanitizeProvenanceUrl(value);
      return (safe ?? "[REDACTED-URL]") as T;
    }
    return redactMcpString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMcpValue(item, keyName)) as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_KEYS_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactMcpValue(v, k);
      }
    }
    return out as T;
  }
  return value;
}

export interface BoundedSerializationResult {
  json: string;
  bytes: number;
  truncated: boolean;
  payload: Record<string, unknown>;
}

/**
 * Redact and serialize a structured tool payload, guaranteeing that the
 * complete MCP JSON-RPC response (including BOTH escaped `content[0].text` and
 * `structuredContent` plus JSON-RPC envelope overhead) never exceeds `maxBytes`.
 * If the payload exceeds the cap and has a list field (`entries` or `codes`),
 * items are deterministically trimmed from the tail and `truncated: true` is set.
 */
export function serializeBoundedPayload(
  rawPayload: Record<string, unknown>,
  maxBytes: number = DEFAULT_MAX_PAYLOAD_BYTES,
  responseId: unknown = null,
): BoundedSerializationResult {
  const measureTotalBytes = (candidate: Record<string, unknown>): { json: string; totalBytes: number } => {
    const json = JSON.stringify(candidate);
    const fullRpcEnvelope = JSON.stringify({
      jsonrpc: "2.0",
      id: responseId,
      result: {
        content: [{ type: "text", text: json }],
        structuredContent: candidate,
      },
    });
    return { json, totalBytes: Buffer.byteLength(fullRpcEnvelope, "utf8") };
  };

  const redacted = redactMcpValue(rawPayload);
  let candidate: Record<string, unknown> = structuredClone(redacted);
  let measured = measureTotalBytes(candidate);

  if (measured.totalBytes <= maxBytes) {
    return {
      json: measured.json,
      bytes: measured.totalBytes,
      truncated: Boolean(candidate.truncated),
      payload: candidate,
    };
  }

  // Progressively trim list-based responses (`entries` or `codes`).
  const listKey = Array.isArray(candidate.entries)
    ? "entries"
    : Array.isArray(candidate.codes)
      ? "codes"
      : null;

  if (listKey !== null) {
    const items = [...(candidate[listKey] as unknown[])];
    while (items.length > 0) {
      const nextLen = items.length > 8 ? Math.floor(items.length / 2) : items.length - 1;
      items.length = nextLen;
      candidate = {
        ...candidate,
        [listKey]: items,
        returned: items.length,
        truncated: true,
        notes: appendTruncationNote(candidate.notes, maxBytes),
      };
      measured = measureTotalBytes(candidate);
      if (measured.totalBytes <= maxBytes) {
        return {
          json: measured.json,
          bytes: measured.totalBytes,
          truncated: true,
          payload: candidate,
        };
      }
    }
  }

  // Final fallback for non-list payloads (or if even empty list exceeds very tiny cap).
  const minimal: Record<string, unknown> = {
    schemaVersion: candidate.schemaVersion ?? "1.0.0",
    generatedAt: candidate.generatedAt ?? new Date().toISOString(),
    readOnly: true,
    truncated: true,
    error: `Response exceeded max payload budget (${maxBytes} bytes) and was truncated.`,
  };
  measured = measureTotalBytes(minimal);
  return { json: measured.json, bytes: measured.totalBytes, truncated: true, payload: minimal };
}

function appendTruncationNote(existing: unknown, maxBytes: number): string[] {
  const note = `Response truncated to stay within ${maxBytes}-byte payload limit; use narrower filters or pagination.`;
  const list = Array.isArray(existing)
    ? existing.filter((item): item is string => typeof item === "string")
    : [];
  return list.includes(note) ? list : [...list, note];
}
