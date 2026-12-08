// Common safe promo-code candidate record shared across discovery sources
// (Reddit RSS/API, Discord Announcement Follow, Discord channels, manual).
//
// Keeps community reports strictly separated from verified redemption outcomes:
// a discovered code starts as `redemptionStatus: "reported"` and can NEVER be
// marked `verified: true` unless an actual authorized redemption succeeded.

import { createHash } from "node:crypto";
import { z } from "zod";
import { CORE_CODE_REGEX } from "../discord/extractor.ts";
import { Outcomes } from "../lib/outcomes.ts";
import { redactString } from "../lib/redact.ts";

const IsoUtcSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
    "must be an ISO 8601 UTC timestamp ending in Z",
  )
  .superRefine((value, ctx) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
    if (!match) return;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [
      31,
      leapYear ? 29 : 28,
      31,
      30,
      31,
      30,
      31,
      31,
      30,
      31,
      30,
      31,
    ][month - 1];
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > (daysInMonth ?? 0) ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      !Number.isFinite(Date.parse(value))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "must be a valid calendar-aware ISO 8601 UTC timestamp",
      });
    }
  });

export const PromoDiscoverySourceSchema = z.enum([
  "reddit-rss",
  "reddit-api",
  "discord-announcement",
  "discord-channel",
  "manual",
]);
export type PromoDiscoverySource = z.infer<typeof PromoDiscoverySourceSchema>;

export const PromoRedemptionStatusSchema = z.enum([
  "reported",
  "attempted",
  "successful",
  "already-known",
  "dead-cached",
]);
export type PromoRedemptionStatus = z.infer<typeof PromoRedemptionStatusSchema>;

export const OpsEligibilitySchema = z
  .object({
    status: z.enum(["known", "unknown"]),
    minOps: z.number().int().min(1).max(100).optional(),
    maxOps: z.number().int().min(1).max(100).optional(),
    summary: z.string().min(1).max(160),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === "unknown" && (val.minOps !== undefined || val.maxOps !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "unknown Ops eligibility must not include numeric minOps/maxOps bounds",
      });
    }
    if (val.minOps !== undefined && val.maxOps !== undefined && val.minOps > val.maxOps) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "minOps cannot exceed maxOps",
      });
    }
  });
export type OpsEligibility = z.infer<typeof OpsEligibilitySchema>;

export const SourceProvenanceSchema = z
  .object({
    source: PromoDiscoverySourceSchema,
    permalink: z.string().url().startsWith("https://"),
    timestamp: IsoUtcSchema,
    postId: z.string().min(1).max(120).optional(),
  })
  .strict();
export type SourceProvenance = z.infer<typeof SourceProvenanceSchema>;

export const RedemptionEvidenceSchema = z
  .object({
    verified: z.boolean(),
    outcome: z.string().min(1).max(64).optional(),
    checkedAt: IsoUtcSchema,
    note: z.string().min(1).max(200).optional(),
  })
  .strict();
export type RedemptionEvidence = z.infer<typeof RedemptionEvidenceSchema>;

export const SafePromoCodeRecordSchema = z
  .object({
    code: z.string().regex(CORE_CODE_REGEX, "must match ^[A-Z][A-Z0-9]{2,19}$"),
    source: PromoDiscoverySourceSchema,
    sourcePermalink: z.string().url().startsWith("https://"),
    sourceTimestamp: IsoUtcSchema,
    firstSeenAt: IsoUtcSchema,
    lastSeenAt: IsoUtcSchema,
    reportedOpsEligibility: OpsEligibilitySchema,
    dedupHash: z.string().regex(/^[a-f0-9]{64}$/, "must be a 64-char lowercase sha256 hex digest"),
    redemptionStatus: PromoRedemptionStatusSchema,
    redemptionEvidence: RedemptionEvidenceSchema.optional(),
    lastCheckedAt: IsoUtcSchema,
    evidenceSnippet: z.string().min(1).max(160).optional(),
    provenance: z.array(SourceProvenanceSchema).min(1),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.redemptionEvidence?.verified && record.redemptionStatus !== "successful") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "redemptionEvidence.verified may only be true when redemptionStatus is 'successful'",
      });
    }
    if (record.redemptionStatus === "attempted") {
      if (
        !record.redemptionEvidence ||
        !record.redemptionEvidence.outcome ||
        record.redemptionEvidence.outcome.trim().length === 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "redemptionStatus 'attempted' requires dated redemptionEvidence with a recorded outcome",
        });
      }
    } else if (record.redemptionStatus === "successful") {
      if (
        !record.redemptionEvidence ||
        record.redemptionEvidence.verified !== true ||
        record.redemptionEvidence.outcome !== Outcomes.CODE_REDEEMED
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `redemptionStatus 'successful' requires verified, dated redemptionEvidence with outcome '${Outcomes.CODE_REDEEMED}'`,
        });
      }
    }
    const expectedHash = computePromoDedupHash(record.code);
    if (record.dedupHash !== expectedHash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "dedupHash must match sha256 of normalized code",
      });
    }
  });
export type SafePromoCodeRecord = z.infer<typeof SafePromoCodeRecordSchema>;

export function normalizePromoCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Deterministic cross-source dedup hash keyed on the normalized promo code so
 * sightings from Reddit, Discord Announcement Follow, and local lists collapse
 * to one canonical candidate record.
 */
export function computePromoDedupHash(normalizedCode: string): string {
  return createHash("sha256").update(normalizePromoCode(normalizedCode), "utf8").digest("hex");
}

export function sanitizeEvidenceSnippet(raw: string, maxLength = 160): string | undefined {
  const cleaned = redactString(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

const OPS_RANGE_RE = /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\b/gi;
const OPS_MIN_PLUS_RE =
  /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s*(?:\+(?!\w)|and\s+(?:up|above|higher)\b|or\s+(?:higher|above)\b)/gi;
const OPS_MIN_PREFIX_RE = /\b(?:min(?:imum)?|at\s+least)\s+ops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\b/gi;
const OPS_MAX_RE =
  /\b(?:under|below|max(?:imum)?)\s+ops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\b|\bops(?:\s*(?:level|lvl\.?))?\s*(?:<=|≤)\s*(\d{1,2})\b|\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s+and\s+(?:under|below)\b/gi;
const OPS_EXACT_RE = /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s+only\b/gi;
const OPS_ALL_RE = /\b(?:all|any)\s+ops(?:\s*(?:levels?|lvls?))?\b/i;
const NEGATED_OPS_RE =
  /\b(?:does\s+not|doesn't|do\s+not|don't|is\s+not|isn't|not\s+(?:valid|work|eligible|allowed))\b/i;
const CONJUNCTIVE_BOUND_CONNECTOR_RE = /^[\s,;()\-–]*(?:and|&|but|while|yet|to|through|thru)?[\s,;()\-–]*$/i;

function parseBoundedOps(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) return undefined;
  return parsed;
}

/**
 * Conservatively extract stated Ops eligibility/restrictions from community
 * post text. Combines compatible conjunctive min/max bounds (e.g., "Ops 10+ and
 * under Ops 20" -> Ops 10-19) and returns `{ status: "unknown", summary: "unknown" }`
 * when eligibility is absent, disjunctive ("or"), contradictory, or ambiguous.
 */
export function extractOpsEligibility(text: string): OpsEligibility {
  const unknown: OpsEligibility = { status: "unknown", summary: "unknown" };
  if (
    NEGATED_OPS_RE.test(text) &&
    /\b(?:ops|all\s+ops)\b/i.test(text)
  ) {
    return unknown;
  }
  const mins = new Set<number>();
  const maxes = new Set<number>();
  const spans: Array<{ kind: "min" | "max" | "both"; start: number; end: number }> = [];

  for (const match of text.matchAll(OPS_RANGE_RE)) {
    const minOps = parseBoundedOps(match[1]);
    const maxOps = parseBoundedOps(match[2]);
    if (minOps === undefined || maxOps === undefined || minOps > maxOps) {
      return unknown;
    }
    mins.add(minOps);
    maxes.add(maxOps);
    spans.push({ kind: "both", start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }

  for (const match of text.matchAll(OPS_MIN_PLUS_RE)) {
    const minOps = parseBoundedOps(match[1]);
    if (minOps === undefined) return unknown;
    mins.add(minOps);
    spans.push({ kind: "min", start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }

  for (const match of text.matchAll(OPS_MIN_PREFIX_RE)) {
    const minOps = parseBoundedOps(match[1]);
    if (minOps === undefined) return unknown;
    mins.add(minOps);
    spans.push({ kind: "min", start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }

  for (const match of text.matchAll(OPS_MAX_RE)) {
    const rawBound = match[1] ?? match[2] ?? match[3];
    const parsedBound = parseBoundedOps(rawBound);
    if (parsedBound === undefined) return unknown;
    const isStrictUnder = /^\s*(?:under|below)\b/i.test(match[0]);
    const maxOps = isStrictUnder ? parsedBound - 1 : parsedBound;
    if (maxOps < 1) return unknown;
    maxes.add(maxOps);
    spans.push({ kind: "max", start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }

  for (const match of text.matchAll(OPS_EXACT_RE)) {
    const exactOps = parseBoundedOps(match[1]);
    if (exactOps === undefined) return unknown;
    mins.add(exactOps);
    maxes.add(exactOps);
    spans.push({ kind: "both", start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }

  const hasNumeric = mins.size > 0 || maxes.size > 0;
  const hasAllOps = OPS_ALL_RE.test(text);

  if (hasAllOps && hasNumeric) {
    return unknown;
  }

  if (mins.size > 1 || maxes.size > 1) {
    return unknown;
  }

  const minOps = mins.size === 1 ? [...mins][0] : undefined;
  const maxOps = maxes.size === 1 ? [...maxes][0] : undefined;

  if (minOps !== undefined && maxOps !== undefined) {
    if (minOps > maxOps) return unknown;
    const orderedSpans = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
    let hasConjunctivePair = false;
    for (let i = 1; i < orderedSpans.length; i++) {
      const prev = orderedSpans[i - 1]!;
      const curr = orderedSpans[i]!;
      if (prev.kind === curr.kind) continue;
      if (curr.start < prev.end) continue;
      const between = text.slice(prev.end, curr.start);
      if (!CONJUNCTIVE_BOUND_CONNECTOR_RE.test(between)) {
        return unknown;
      }
      hasConjunctivePair = true;
    }
    if (orderedSpans.length > 1 && !hasConjunctivePair) return unknown;
    return {
      status: "known",
      minOps,
      maxOps,
      summary: minOps === maxOps ? `Ops ${minOps}` : `Ops ${minOps}-${maxOps}`,
    };
  }
  if (minOps !== undefined) {
    return { status: "known", minOps, summary: `Ops ${minOps}+` };
  }
  if (maxOps !== undefined) {
    return { status: "known", maxOps, summary: `Ops <=${maxOps}` };
  }
  if (hasAllOps) {
    return { status: "known", minOps: 1, summary: "All Ops" };
  }

  return unknown;
}

export interface CreateSafePromoCodeRecordInput {
  code: string;
  source: PromoDiscoverySource;
  sourcePermalink: string;
  sourceTimestamp: string;
  seenAt: string;
  reportedOpsEligibility?: OpsEligibility;
  evidenceSnippet?: string;
  postId?: string;
}

export function createReportedPromoCodeRecord(
  input: CreateSafePromoCodeRecordInput,
): SafePromoCodeRecord {
  const code = normalizePromoCode(input.code);
  const snippet = input.evidenceSnippet ? sanitizeEvidenceSnippet(input.evidenceSnippet) : undefined;
  const record: SafePromoCodeRecord = {
    code,
    source: input.source,
    sourcePermalink: input.sourcePermalink,
    sourceTimestamp: input.sourceTimestamp,
    firstSeenAt: input.seenAt,
    lastSeenAt: input.seenAt,
    reportedOpsEligibility: input.reportedOpsEligibility ?? { status: "unknown", summary: "unknown" },
    dedupHash: computePromoDedupHash(code),
    redemptionStatus: "reported",
    lastCheckedAt: input.seenAt,
    ...(snippet ? { evidenceSnippet: snippet } : {}),
    provenance: [
      {
        source: input.source,
        permalink: input.sourcePermalink,
        timestamp: input.sourceTimestamp,
        ...(input.postId ? { postId: input.postId } : {}),
      },
    ],
  };
  return SafePromoCodeRecordSchema.parse(record);
}

const STATUS_PRIORITY: Record<PromoRedemptionStatus, number> = {
  reported: 0,
  "already-known": 1,
  "dead-cached": 2,
  attempted: 3,
  successful: 4,
};

function mergeOpsEligibility(a: OpsEligibility, b: OpsEligibility): OpsEligibility {
  if (a.status === "unknown") return b;
  if (b.status === "unknown") return a;
  if (a.minOps === b.minOps && a.maxOps === b.maxOps && a.summary === b.summary) {
    return a;
  }
  const conflictSummary = `conflict: ${a.summary} vs ${b.summary}`.slice(0, 160);
  return {
    status: "known",
    summary: conflictSummary,
  };
}

function compareIsoTimestamps(a: string, b: string): number {
  const diff = Date.parse(a) - Date.parse(b);
  if (Number.isFinite(diff) && diff !== 0) {
    return diff < 0 ? -1 : 1;
  }
  return a.localeCompare(b);
}

function mergeProvenance(
  a: readonly SourceProvenance[],
  b: readonly SourceProvenance[],
): SourceProvenance[] {
  const byKey = new Map<string, SourceProvenance>();
  for (const item of [...a, ...b]) {
    const key = `${item.source}|${item.permalink}`;
    const existing = byKey.get(key);
    if (!existing || compareIsoTimestamps(item.timestamp, existing.timestamp) < 0) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()].sort((left, right) => {
    const ts = compareIsoTimestamps(left.timestamp, right.timestamp);
    if (ts !== 0) return ts;
    return left.permalink.localeCompare(right.permalink);
  });
}

function comparePrimarySource(a: SafePromoCodeRecord, b: SafePromoCodeRecord): number {
  const ts = compareIsoTimestamps(a.sourceTimestamp, b.sourceTimestamp);
  if (ts !== 0) return ts;
  return a.sourcePermalink.localeCompare(b.sourcePermalink);
}

/**
 * Merge candidate records across posts or sources by `dedupHash`, keeping the
 * earliest provenance as primary while preserving all sightings and surfacing
 * Ops-eligibility conflicts without fabricating verification status.
 */
export function mergeSafePromoCodeRecords(
  records: readonly SafePromoCodeRecord[],
): SafePromoCodeRecord[] {
  const merged = new Map<string, SafePromoCodeRecord>();

  for (const candidate of records) {
    const existing = merged.get(candidate.dedupHash);
    if (!existing) {
      merged.set(candidate.dedupHash, {
        ...candidate,
        provenance: mergeProvenance(candidate.provenance, []),
      });
      continue;
    }

    const primary = comparePrimarySource(existing, candidate) <= 0 ? existing : candidate;
    const statusWinner =
      STATUS_PRIORITY[candidate.redemptionStatus] > STATUS_PRIORITY[existing.redemptionStatus]
        ? candidate
        : existing;

    const firstSeenAt =
      compareIsoTimestamps(existing.firstSeenAt, candidate.firstSeenAt) <= 0
        ? existing.firstSeenAt
        : candidate.firstSeenAt;
    const lastSeenAt =
      compareIsoTimestamps(existing.lastSeenAt, candidate.lastSeenAt) >= 0
        ? existing.lastSeenAt
        : candidate.lastSeenAt;
    const lastCheckedAt =
      compareIsoTimestamps(existing.lastCheckedAt, candidate.lastCheckedAt) >= 0
        ? existing.lastCheckedAt
        : candidate.lastCheckedAt;

    const next: SafePromoCodeRecord = {
      code: existing.code,
      source: primary.source,
      sourcePermalink: primary.sourcePermalink,
      sourceTimestamp: primary.sourceTimestamp,
      firstSeenAt,
      lastSeenAt,
      reportedOpsEligibility: mergeOpsEligibility(
        existing.reportedOpsEligibility,
        candidate.reportedOpsEligibility,
      ),
      dedupHash: existing.dedupHash,
      redemptionStatus: statusWinner.redemptionStatus,
      ...(statusWinner.redemptionEvidence
        ? { redemptionEvidence: statusWinner.redemptionEvidence }
        : {}),
      lastCheckedAt,
      ...(primary.evidenceSnippet
        ? { evidenceSnippet: primary.evidenceSnippet }
        : existing.evidenceSnippet
          ? { evidenceSnippet: existing.evidenceSnippet }
          : candidate.evidenceSnippet
            ? { evidenceSnippet: candidate.evidenceSnippet }
            : {}),
      provenance: mergeProvenance(existing.provenance, candidate.provenance),
    };

    merged.set(candidate.dedupHash, SafePromoCodeRecordSchema.parse(next));
  }

  return [...merged.values()].sort(comparePrimarySource);
}

export interface FilterSafePromoCodeRecordsOptions {
  knownPromoCodes: ReadonlySet<string>;
  deadCodes: ReadonlySet<string>;
  checkedAt: string;
}

export interface FilteredSafePromoCodeRecords {
  fresh: SafePromoCodeRecord[];
  alreadyKnown: SafePromoCodeRecord[];
  deadCached: SafePromoCodeRecord[];
  all: SafePromoCodeRecord[];
}

/**
 * Deduplicate and filter candidate records against `promo-codes.txt` and
 * `data/promo-code-dead.json` without mutating either source or triggering any
 * redemption calls.
 */
export function filterSafePromoCodeRecords(
  records: readonly SafePromoCodeRecord[],
  opts: FilterSafePromoCodeRecordsOptions,
): FilteredSafePromoCodeRecords {
  const knownNormalized = new Set([...opts.knownPromoCodes].map(normalizePromoCode));
  const deadNormalized = new Set([...opts.deadCodes].map(normalizePromoCode));
  const merged = mergeSafePromoCodeRecords(records);

  const fresh: SafePromoCodeRecord[] = [];
  const alreadyKnown: SafePromoCodeRecord[] = [];
  const deadCached: SafePromoCodeRecord[] = [];
  const all: SafePromoCodeRecord[] = [];

  for (const record of merged) {
    if (deadNormalized.has(record.code)) {
      const updated = SafePromoCodeRecordSchema.parse({
        ...record,
        redemptionStatus: "dead-cached",
        redemptionEvidence: {
          verified: false,
          outcome: "CODE_INVALID_OR_EXPIRED",
          checkedAt: opts.checkedAt,
          note: "Matched data/promo-code-dead.json; suppressed from re-attempt.",
        },
        lastCheckedAt: opts.checkedAt,
      });
      deadCached.push(updated);
      all.push(updated);
      continue;
    }

    if (knownNormalized.has(record.code)) {
      const updated = SafePromoCodeRecordSchema.parse({
        ...record,
        redemptionStatus: "already-known",
        redemptionEvidence: {
          verified: false,
          checkedAt: opts.checkedAt,
          note: "Already present in promo-codes.txt.",
        },
        lastCheckedAt: opts.checkedAt,
      });
      alreadyKnown.push(updated);
      all.push(updated);
      continue;
    }

    const updated = SafePromoCodeRecordSchema.parse({
      ...record,
      lastCheckedAt: opts.checkedAt,
    });
    fresh.push(updated);
    all.push(updated);
  }

  return { fresh, alreadyKnown, deadCached, all };
}
