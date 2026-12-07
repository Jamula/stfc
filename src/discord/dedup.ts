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

function parseInstant(raw: string): number | undefined {
  const match = ISO_UTC_RE.exec(raw);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const fractionMs = fraction
    ? Number(fraction.padEnd(3, "0").slice(0, 3))
    : 0;
  const baseMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const ms = baseMs + fractionMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed === ms ? ms : undefined;
}

function normalizeTimestamp(raw: string): string | undefined {
  const ms = parseInstant(raw);
  return ms === undefined ? undefined : new Date(ms).toISOString();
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
  if (windowStart !== undefined && windowEnd !== undefined && windowStart > windowEnd) {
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
    const timestampMs = parseInstant(sighting.timestamp);
    if (!CORE_CODE_REGEX.test(code) || !permalink || timestamp === undefined || timestampMs === undefined) {
      invalidSightings += 1;
      continue;
    }
    if (
      (windowStart !== undefined && timestampMs < windowStart) ||
      (windowEnd !== undefined && timestampMs > windowEnd)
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

    const existingMs = parseInstant(existing.firstSeenAt)!;
    if (timestampMs < existingMs || (timestampMs === existingMs && permalink < existing.sourcePermalink)) {
      existing.source = sighting.source;
      existing.sourcePermalink = permalink;
      existing.sourceTimestamp = timestamp;
      const evidenceSnippet = sighting.evidenceSnippet
        ? sanitizeEvidenceSnippet(sighting.evidenceSnippet)
        : undefined;
      if (evidenceSnippet) existing.evidenceSnippet = evidenceSnippet;
      else delete existing.evidenceSnippet;
    }
    if (timestampMs < parseInstant(existing.firstSeenAt)!) {
      existing.firstSeenAt = timestamp;
    }
    const lastSeenMs = parseInstant(existing.lastSeenAt)!;
    if (timestampMs > lastSeenMs) existing.lastSeenAt = timestamp;

    const provenanceKey = `${provenance.source}|${provenance.permalink}`;
    const existingProvenance = existing.provenance.find(
      (item) => `${item.source}|${item.permalink}` === provenanceKey,
    );
    if (!existingProvenance) {
      existing.provenance.push(provenance);
    } else if (timestampMs < parseInstant(existingProvenance.timestamp)!) {
      existingProvenance.timestamp = timestamp;
      if (provenance.postId) existingProvenance.postId = provenance.postId;
    } else if (!existingProvenance.postId && provenance.postId) {
      existingProvenance.postId = provenance.postId;
    }
  }

  const candidates = [...byCode.values()].sort((a, b) => {
    const timestampDiff = (parseInstant(a.sourceTimestamp) ?? 0) - (parseInstant(b.sourceTimestamp) ?? 0);
    if (timestampDiff !== 0) return timestampDiff;
    return `${a.source}|${a.sourcePermalink}`.localeCompare(`${b.source}|${b.sourcePermalink}`);
  });

  for (const candidate of candidates) {
    candidate.provenance.sort((a, b) => {
      const timestampDiff = (parseInstant(a.timestamp) ?? 0) - (parseInstant(b.timestamp) ?? 0);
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
