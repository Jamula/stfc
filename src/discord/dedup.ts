// T022 [US1] — candidate dedup against the four sources defined by the
// redeemer-integration contract. Priority (highest first):
//
//   (a) promo-codes.txt           → status: already-known       (NOT fresh)
//   (b) candidates.jsonl prior    → status: duplicate            (NOT fresh)
//   (c) dead-code cache           → status: suppressed-dead-code (NOT fresh)
//   (d) suppression deny rule     → status: suppressed-operator-deny
//   (e) suppression allow rule    → OVERRIDES cooldown → pending (fresh)
//   (f) cooldown.isInCooldown     → status: suppressed-cooldown  (NOT fresh)
//   (g) else                       → status: pending             (fresh)
//
// Returns BOTH lists so the orchestrator can:
//   - submit `fresh` to the redeemer via `redeemCodes({ extraCandidates })`
//   - persist `annotated` (all statuses) to candidates.jsonl for the digest
//
// No I/O — callers fetch the four sources via state.ts.

import { createHash } from "node:crypto";
import { CORE_CODE_REGEX } from "./extractor.ts";
import { isInCooldown } from "./cooldown.ts";
import { redactString } from "../lib/redact.ts";
import type {
  CandidateCode,
  CandidateStatus,
  CooldownMap,
  OperatorSuppressionMap,
} from "./schemas.ts";

export type DiscoverySource =
  | "reddit-rss"
  | "reddit-api"
  | "discord-announcement"
  | "discord-channel"
  | "manual";

export interface DiscoverySighting {
  code: string;
  source: DiscoverySource;
  permalink: string;
  timestamp: string;
  postId?: string;
  evidenceSnippet?: string;
}

export interface DiscoveryProvenance {
  source: DiscoverySource;
  permalink: string;
  timestamp: string;
  postId?: string;
}

export interface MergedDiscoveryCandidate {
  code: string;
  dedupHash: string;
  redemptionStatus: "reported";
  firstSeenAt: string;
  lastSeenAt: string;
  source: DiscoverySource;
  sourcePermalink: string;
  sourceTimestamp: string;
  provenance: DiscoveryProvenance[];
  evidenceSnippet?: string;
}

export interface MergeDiscoverySightingsOptions {
  windowStart?: string;
  windowEnd?: string;
}

export interface MergedDiscoverySightings {
  candidates: MergedDiscoveryCandidate[];
  outOfWindow: number;
  invalidSightings: number;
}

const ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;
const DISCOVERY_SOURCES = new Set<DiscoverySource>([
  "reddit-rss",
  "reddit-api",
  "discord-announcement",
  "discord-channel",
  "manual",
]);

interface ParsedInstant {
  epochSecond: number;
  fraction: string;
}

function parseInstant(raw: string): ParsedInstant | undefined {
  const match = ISO_UTC_RE.exec(raw);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour < 0 || hour > 23 ||
    minute < 0 || minute > 59 ||
    second < 0 || second > 59
  ) {
    return undefined;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return { epochSecond: date.getTime() / 1000, fraction };
}

function normalizeTimestamp(raw: string): string | undefined {
  const parsed = parseInstant(raw);
  if (!parsed) return undefined;
  const match = ISO_UTC_RE.exec(raw);
  if (!match) return undefined;
  const fraction = match[7];
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fraction === undefined ? ".000" : `.${fraction}`}Z`;
}

function compareFractions(a: string, b: string): number {
  const width = Math.max(a.length, b.length);
  const left = a.padEnd(width, "0");
  const right = b.padEnd(width, "0");
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareParsedInstants(a: ParsedInstant, b: ParsedInstant): number {
  if (a.epochSecond !== b.epochSecond) {
    return a.epochSecond < b.epochSecond ? -1 : 1;
  }
  return compareFractions(a.fraction, b.fraction);
}

function compareIsoInstants(a: string, b: string): number {
  const left = parseInstant(a);
  const right = parseInstant(b);
  if (left && right) return compareParsedInstants(left, right);
  return a.localeCompare(b);
}

function normalizePermalink(raw: string, source: DiscoverySource): string | undefined {
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return undefined;
    }
    if (parsed.hash) return undefined;
    const credentialKeyPattern =
      /(?:^|[_-])(access[_-]?token|api[_-]?key|auth(?:entication|orization|[_-]?code)?|bearer|client[_-]?secret|code|credential|key|password|secret|session|sig(?:nature)?|token)(?:$|[_-])/i;
    for (const key of parsed.searchParams.keys()) {
      const normalizedKey = key
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase();
      if (credentialKeyPattern.test(normalizedKey)) return undefined;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      (source === "reddit-rss" || source === "reddit-api") &&
      !["reddit.com", "www.reddit.com", "old.reddit.com"].includes(host)
    ) {
      return undefined;
    }
    if (
      (source === "discord-announcement" || source === "discord-channel") &&
      host !== "discord.com"
    ) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function sanitizeEvidenceSnippet(raw: string): string | undefined {
  const cleaned = redactString(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length <= 160
    ? cleaned
    : `${cleaned.slice(0, 159).trimEnd()}…`;
}

/**
 * Merge normalized sightings reported by any discovery source. This helper
 * never changes redemption status to successful; that requires a separate,
 * authorized actual redemption outcome.
 */
export function mergeDiscoverySightings(
  sightings: readonly DiscoverySighting[],
  opts: MergeDiscoverySightingsOptions = {},
): MergedDiscoverySightings {
  const windowStart = opts.windowStart !== undefined ? parseInstant(opts.windowStart) : undefined;
  const windowEnd = opts.windowEnd !== undefined ? parseInstant(opts.windowEnd) : undefined;
  if (
    (opts.windowStart !== undefined && windowStart === undefined) ||
    (opts.windowEnd !== undefined && windowEnd === undefined)
  ) {
    throw new Error("Discovery merge window timestamps must be valid ISO timestamps.");
  }
  if (
    windowStart !== undefined &&
    windowEnd !== undefined &&
    compareParsedInstants(windowStart, windowEnd) > 0
  ) {
    throw new Error("Discovery merge window start must not follow window end.");
  }

  const byCode = new Map<string, MergedDiscoveryCandidate>();
  let outOfWindow = 0;
  let invalidSightings = 0;

  for (const sighting of sightings) {
    if (!DISCOVERY_SOURCES.has(sighting.source)) {
      invalidSightings += 1;
      continue;
    }
    const code = sighting.code.trim().toUpperCase();
    const permalink = normalizePermalink(sighting.permalink, sighting.source);
    const timestamp = normalizeTimestamp(sighting.timestamp);
    const timestampInstant = parseInstant(sighting.timestamp);
    if (!CORE_CODE_REGEX.test(code) || !permalink || timestamp === undefined || timestampInstant === undefined) {
      invalidSightings += 1;
      continue;
    }
    if (
      (windowStart !== undefined && compareParsedInstants(timestampInstant, windowStart) < 0) ||
      (windowEnd !== undefined && compareParsedInstants(timestampInstant, windowEnd) > 0)
    ) {
      outOfWindow += 1;
      continue;
    }

    const provenance: DiscoveryProvenance = {
      source: sighting.source,
      permalink,
      timestamp,
      ...(sighting.postId ? { postId: sighting.postId } : {}),
    };
    const existing = byCode.get(code);
    if (!existing) {
      const evidenceSnippet = sighting.evidenceSnippet
        ? sanitizeEvidenceSnippet(sighting.evidenceSnippet)
        : undefined;
      byCode.set(code, {
        code,
        dedupHash: createHash("sha256").update(code, "utf8").digest("hex"),
        redemptionStatus: "reported",
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        source: sighting.source,
        sourcePermalink: permalink,
        sourceTimestamp: timestamp,
        provenance: [provenance],
        ...(evidenceSnippet ? { evidenceSnippet } : {}),
      });
      continue;
    }

    const existingInstant = parseInstant(existing.firstSeenAt)!;
    const timestampCmp = compareParsedInstants(timestampInstant, existingInstant);
    if (timestampCmp < 0 || (timestampCmp === 0 && permalink < existing.sourcePermalink)) {
      existing.source = sighting.source;
      existing.sourcePermalink = permalink;
      existing.sourceTimestamp = timestamp;
      const evidenceSnippet = sighting.evidenceSnippet
        ? sanitizeEvidenceSnippet(sighting.evidenceSnippet)
        : undefined;
      if (evidenceSnippet) existing.evidenceSnippet = evidenceSnippet;
      else delete existing.evidenceSnippet;
    }
    if (compareIsoInstants(timestamp, existing.firstSeenAt) < 0) {
      existing.firstSeenAt = timestamp;
    }
    if (compareIsoInstants(timestamp, existing.lastSeenAt) > 0) {
      existing.lastSeenAt = timestamp;
    }

    const provenanceKey = `${provenance.source}|${provenance.permalink}`;
    const existingProvenance = existing.provenance.find(
      (item) => `${item.source}|${item.permalink}` === provenanceKey,
    );
    if (!existingProvenance) {
      existing.provenance.push(provenance);
    } else if (compareIsoInstants(timestamp, existingProvenance.timestamp) < 0) {
      existingProvenance.timestamp = timestamp;
      if (provenance.postId) existingProvenance.postId = provenance.postId;
    } else if (!existingProvenance.postId && provenance.postId) {
      existingProvenance.postId = provenance.postId;
    }
  }

  const candidates = [...byCode.values()].sort((a, b) => {
    const timestampDiff = compareIsoInstants(a.sourceTimestamp, b.sourceTimestamp);
    if (timestampDiff !== 0) return timestampDiff;
    return `${a.source}|${a.sourcePermalink}`.localeCompare(`${b.source}|${b.sourcePermalink}`);
  });

  for (const candidate of candidates) {
    candidate.provenance.sort((a, b) => {
      const timestampDiff = compareIsoInstants(a.timestamp, b.timestamp);
      if (timestampDiff !== 0) return timestampDiff;
      return `${a.source}|${a.permalink}`.localeCompare(`${b.source}|${b.permalink}`);
    });
  }

  return { candidates, outOfWindow, invalidSightings };
}

export interface DedupContext {
  promoCodesTxt: Set<string>;
  priorCandidates: Map<string, CandidateCode>;
  deadCodes?: ReadonlySet<string>;
  suppression: OperatorSuppressionMap;
  cooldowns: CooldownMap;
  now: Date;
}

export interface DedupOutput {
  /** Candidates routed to the redeemer (status: pending). */
  fresh: CandidateCode[];
  /** Every input candidate with its status field updated per the priority order. */
  annotated: CandidateCode[];
}

export function dedup(candidates: CandidateCode[], ctx: DedupContext): DedupOutput {
  const fresh: CandidateCode[] = [];
  const annotated: CandidateCode[] = [];

  for (const candidate of candidates) {
    const status = classify(candidate.value, ctx);
    const next: CandidateCode = { ...candidate, status };
    annotated.push(next);
    if (status === "pending") fresh.push(next);
  }

  return { fresh, annotated };
}

function classify(value: string, ctx: DedupContext): CandidateStatus {
  // (a) Already in promo-codes.txt → already-known.
  if (ctx.promoCodesTxt.has(value)) return "already-known";

  // (b) Seen on a prior run → duplicate, except retryable or cache-suppressed entries.
  const prior = ctx.priorCandidates.get(value);
  if (prior !== undefined && prior.status !== "transient-failure" && prior.status !== "suppressed-dead-code") {
    return "duplicate";
  }

  // (c) A known-invalid code cannot be reattempted, even with an allow rule.
  if (ctx.deadCodes?.has(value)) return "suppressed-dead-code";

  if (prior?.status === "transient-failure") {
    return isInCooldown(ctx.cooldowns, value, ctx.now)
      ? "suppressed-cooldown"
      : "pending";
  }

  // (d)/(e) Operator rules.
  const rule = ctx.suppression[value];
  if (rule !== undefined) {
    if (rule.action === "deny") return "suppressed-operator-deny";
    // allow → fall through to pending, bypassing the cooldown check.
    return "pending";
  }

  // (f) Cooldown still active.
  if (isInCooldown(ctx.cooldowns, value, ctx.now)) return "suppressed-cooldown";

  // (g) Nothing blocks it.
  return "pending";
}
