// Common safe promo-code candidate record shared across discovery sources
// (Reddit RSS/API, Discord Announcement Follow, Discord channels, manual).
//
// Keeps community reports strictly separated from verified redemption outcomes:
// a discovered code starts as `redemptionStatus: "reported"` and can NEVER be
// marked `verified: true` unless an actual authorized redemption succeeded.

import { createHash } from "node:crypto";
import { z } from "zod";
import { CORE_CODE_REGEX } from "../discord/extractor.ts";
import { redactString } from "../lib/redact.ts";

const IsoUtcSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
    "must be an ISO 8601 UTC timestamp ending in Z",
  );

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

const OPS_RANGE_RE = /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\b/i;
const OPS_MIN_PLUS_RE =
  /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s*(?:\+(?!\w)|and\s+(?:up|above|higher)\b|or\s+(?:higher|above)\b)/i;
const OPS_MIN_PREFIX_RE = /\b(?:min(?:imum)?|at\s+least)\s+ops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\b/i;
const OPS_MAX_RE =
  /\b(?:under|below|max(?:imum)?)\s+ops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\b|\bops(?:\s*(?:level|lvl\.?))?\s*(?:<=|≤)\s*(\d{1,2})\b|\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s+and\s+(?:under|below)\b/i;
const OPS_EXACT_RE = /\bops(?:\s*(?:level|lvl\.?))?\s*(\d{1,2})\s+only\b/i;
const OPS_ALL_RE = /\b(?:all|any)\s+ops(?:\s*(?:levels?|lvls?))?\b/i;

function parseBoundedOps(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) return undefined;
  return parsed;
}

/**
 * Conservatively extract stated Ops eligibility/restrictions from community
 * post text. Returns `{ status: "unknown", summary: "unknown" }` whenever
 * eligibility is not explicitly stated.
 */
export function extractOpsEligibility(text: string): OpsEligibility {
  const rangeMatch = OPS_RANGE_RE.exec(text);
  if (rangeMatch) {
    const minOps = parseBoundedOps(rangeMatch[1]);
    const maxOps = parseBoundedOps(rangeMatch[2]);
    if (minOps !== undefined && maxOps !== undefined && minOps <= maxOps) {
      return { status: "known", minOps, maxOps, summary: `Ops ${minOps}-${maxOps}` };
    }
  }

  const minPlusMatch = OPS_MIN_PLUS_RE.exec(text) ?? OPS_MIN_PREFIX_RE.exec(text);
  if (minPlusMatch) {
    const minOps = parseBoundedOps(minPlusMatch[1]);
    if (minOps !== undefined) {
      return { status: "known", minOps, summary: `Ops ${minOps}+` };
    }
  }

  const maxMatch = OPS_MAX_RE.exec(text);
  if (maxMatch) {
    const rawBound = maxMatch[1] ?? maxMatch[2] ?? maxMatch[3];
    const parsedBound = parseBoundedOps(rawBound);
    if (parsedBound !== undefined) {
      const isStrictUnder = /^\s*(?:under|below)\b/i.test(maxMatch[0]);
      const maxOps = isStrictUnder ? parsedBound - 1 : parsedBound;
      if (maxOps >= 1) {
        return { status: "known", maxOps, summary: `Ops <=${maxOps}` };
      }
    }
  }

  const exactMatch = OPS_EXACT_RE.exec(text);
  if (exactMatch) {
    const exactOps = parseBoundedOps(exactMatch[1]);
    if (exactOps !== undefined) {
      return { status: "known", minOps: exactOps, maxOps: exactOps, summary: `Ops ${exactOps}` };
    }
  }

  if (OPS_ALL_RE.test(text)) {
    return { status: "known", minOps: 1, summary: "All Ops" };
  }

  return { status: "unknown", summary: "unknown" };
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

function mergeProvenance(
  a: readonly SourceProvenance[],
  b: readonly SourceProvenance[],
): SourceProvenance[] {
  const byKey = new Map<string, SourceProvenance>();
  for (const item of [...a, ...b]) {
    const key = `${item.source}|${item.permalink}`;
    const existing = byKey.get(key);
    if (!existing || item.timestamp.localeCompare(existing.timestamp) < 0) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()].sort((left, right) => {
    const ts = left.timestamp.localeCompare(right.timestamp);
    if (ts !== 0) return ts;
    return left.permalink.localeCompare(right.permalink);
  });
}

function comparePrimarySource(a: SafePromoCodeRecord, b: SafePromoCodeRecord): number {
  const ts = a.sourceTimestamp.localeCompare(b.sourceTimestamp);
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
      existing.firstSeenAt.localeCompare(candidate.firstSeenAt) <= 0
        ? existing.firstSeenAt
        : candidate.firstSeenAt;
    const lastSeenAt =
      existing.lastSeenAt.localeCompare(candidate.lastSeenAt) >= 0
        ? existing.lastSeenAt
        : candidate.lastSeenAt;
    const lastCheckedAt =
      existing.lastCheckedAt.localeCompare(candidate.lastCheckedAt) >= 0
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
