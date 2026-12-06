/**
 * Read-only MCP tool: `get_redeem_codes`
 *
 * Aggregates promo codes from existing repository/state artifacts:
 *   - `promo-codes.txt` (including inline Ops restriction comments, e.g. `# Ops 55+`)
 *   - `data/promo-code-dead.json` (confirmed invalid/expired dead-code cache)
 *   - `data/discord/candidates.jsonl` (Discord candidate extraction & attempt history)
 *   - `data/discord/cooldowns.json` (failed-code cooldown telemetry)
 *   - `data/discord/suppression.json` (operator allow/deny rules)
 *   - `data/digests/YYYY-MM-DD.md` (`DIGEST_STATE_V1` code buckets)
 *
 * Truthfulness invariant:
 *   Explicitly distinguishes *reported* vs *attempted* vs *successfully redeemed*
 *   vs *dead_invalid_or_expired* vs *suppressed*. A code present only in
 *   `promo-codes.txt` with no attempt record MUST report `attempted: false`,
 *   `successfullyRedeemed: false`, `validationStatus: "unverified_not_attempted"`.
 */

import { z } from "zod";
import {
  CandidateCodeSchema,
  CooldownMapSchema,
  OperatorSuppressionMapSchema,
  type CandidateCode,
  type CooldownEntry,
  type DailyDigest,
  type OperatorSuppressionRule,
} from "../../discord/schemas.ts";
import type { McpDataSource } from "../dataSource.ts";
import { sanitizeProvenanceUrl } from "../redact.ts";
import {
  MCP_SCHEMA_VERSION,
  type CodeLifecycleState,
  type CodeSourceRecord,
  type CodeValidationStatus,
  type McpToolDescriptor,
  type OpsRestriction,
  type ProvenanceRef,
  type RedeemCodeRecord,
  type RedeemCodesResult,
} from "../types.ts";

export const GetRedeemCodesInputSchema = z
  .object({
    status: z
      .enum([
        "all",
        "reported_only",
        "attempted_not_redeemed",
        "successfully_redeemed",
        "dead_invalid_or_expired",
        "suppressed",
        "active_candidates",
      ])
      .optional(),
    code: z.string().trim().min(1).max(32).optional(),
    includeDead: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

export type GetRedeemCodesInput = z.infer<typeof GetRedeemCodesInputSchema>;

export const GET_REDEEM_CODES_DESCRIPTOR: McpToolDescriptor = {
  name: "get_redeem_codes",
  description:
    "Read-only catalog of STFC promo codes with normalized code, first/last seen timestamps, provenance URLs, reported Ops restrictions, deduplication metadata, and last known attempt outcome. Explicitly distinguishes reported, attempted, successfully redeemed, dead, and suppressed codes without triggering redemption.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      status: {
        type: "string",
        enum: [
          "all",
          "reported_only",
          "attempted_not_redeemed",
          "successfully_redeemed",
          "dead_invalid_or_expired",
          "suppressed",
          "active_candidates",
        ],
        description: "Filter by lifecycle state (default 'all').",
      },
      code: {
        type: "string",
        minLength: 1,
        maxLength: 32,
        description: "Optional exact code filter (case-insensitive).",
      },
      includeDead: {
        type: "boolean",
        description: "Include confirmed invalid/expired dead codes (default true).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Maximum number of codes to return (default 50, max 100).",
      },
      offset: {
        type: "integer",
        minimum: 0,
        maximum: 10000,
        description: "Pagination offset (default 0).",
      },
    },
  },
  annotations: {
    title: "Get STFC Redeem Codes",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export interface ParsedPromoFileLine {
  code: string;
  reportedOpsRestriction: OpsRestriction | null;
  note: string | null;
}

/**
 * Parse `promo-codes.txt` preserving inline comment Ops restrictions (e.g.
 * `FCP2 # Ops 55+`, `CNTCT # Ops 51-54`) while following the same CRLF +
 * uppercase normalization rules as `src/lib/promoCodes.ts`.
 */
export function parsePromoCodesWithMetadata(content: string): {
  entries: ParsedPromoFileLine[];
  duplicateCount: number;
} {
  const entries: ParsedPromoFileLine[] = [];
  const seen = new Set<string>();
  let duplicateCount = 0;

  for (const line of content.split(/\r?\n/)) {
    const hashIdx = line.indexOf("#");
    const rawCode = (hashIdx === -1 ? line : line.slice(0, hashIdx)).trim();
    if (rawCode.length === 0) continue;
    const code = rawCode.toUpperCase();
    const rawComment = hashIdx === -1 ? "" : line.slice(hashIdx + 1).trim();
    const ops = rawComment ? parseOpsRestriction(rawComment) : null;
    const note = rawComment.length > 0 ? rawComment : null;

    if (seen.has(code)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(code);
    entries.push({ code, reportedOpsRestriction: ops, note });
  }

  return { entries, duplicateCount };
}

export function parseOpsRestriction(comment: string): OpsRestriction | null {
  const rangeMatch = /\bOps\s+(\d{1,3})\s*[-–]\s*(\d{1,3})\b/i.exec(comment);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const minOps = Number.parseInt(rangeMatch[1], 10);
    const maxOps = Number.parseInt(rangeMatch[2], 10);
    return { raw: `Ops ${minOps}-${maxOps}`, minOps, maxOps };
  }
  const plusMatch = /\bOps\s+(\d{1,3})\s*\+/i.exec(comment);
  if (plusMatch?.[1]) {
    const minOps = Number.parseInt(plusMatch[1], 10);
    return { raw: `Ops ${minOps}+`, minOps, maxOps: null };
  }
  const exactMatch = /\bOps\s+(\d{1,3})\b/i.exec(comment);
  if (exactMatch?.[1]) {
    const ops = Number.parseInt(exactMatch[1], 10);
    return { raw: `Ops ${ops}`, minOps: ops, maxOps: ops };
  }
  return null;
}

interface DeadCodeRecord {
  markedDeadAt: string;
  firstSeenOutcome: string;
  accountCount: number;
}

function parseDeadCodeJson(raw: string): Map<string, DeadCodeRecord> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out = new Map<string, DeadCodeRecord>();
    for (const [key, value] of Object.entries(parsed)) {
      if (!key.trim() || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (
        typeof entry.marked_dead_at !== "string" ||
        !Number.isFinite(Date.parse(entry.marked_dead_at)) ||
        typeof entry.first_seen_outcome !== "string" ||
        !Array.isArray(entry.accounts_tried)
      ) {
        continue;
      }
      out.set(key.trim().toUpperCase(), {
        markedDeadAt: new Date(entry.marked_dead_at).toISOString(),
        firstSeenOutcome: entry.first_seen_outcome,
        accountCount: entry.accounts_tried.length,
      });
    }
    return out;
  } catch {
    return null;
  }
}

function parseCandidatesJsonl(raw: string): {
  latestByCode: Map<string, CandidateCode>;
  latestAttemptByCode: Map<string, CandidateCode>;
  mentionCounts: Map<string, number>;
  firstSeenByCode: Map<string, string>;
  urlsByCode: Map<string, Set<string>>;
  malformedLines: number;
} {
  const latestByCode = new Map<string, CandidateCode>();
  const latestAttemptByCode = new Map<string, CandidateCode>();
  const mentionCounts = new Map<string, number>();
  const firstSeenByCode = new Map<string, string>();
  const urlsByCode = new Map<string, Set<string>>();
  let malformedLines = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = CandidateCodeSchema.safeParse(JSON.parse(trimmed));
      if (!parsed.success) {
        malformedLines += 1;
        continue;
      }
      const c = parsed.data;
      const code = c.value.toUpperCase();
      latestByCode.set(code, c);
      if (isAttemptedCandidate(c)) {
        // Preserve prior attempt/redemption records when later duplicate/already-known mentions arrive.
        const prevAttempt = latestAttemptByCode.get(code);
        if (!prevAttempt || prevAttempt.status !== "redeemed" || c.status === "redeemed") {
          latestAttemptByCode.set(code, c);
        }
      }
      mentionCounts.set(code, (mentionCounts.get(code) ?? 0) + 1);
      const prevFirst = firstSeenByCode.get(code);
      if (!prevFirst || Date.parse(c.firstSeen) < Date.parse(prevFirst)) {
        firstSeenByCode.set(code, c.firstSeen);
      }
      const urlSet = urlsByCode.get(code) ?? new Set<string>();
      const safeUrl = sanitizeProvenanceUrl(c.source.jumpLink);
      if (safeUrl) urlSet.add(safeUrl);
      urlsByCode.set(code, urlSet);
    } catch {
      malformedLines += 1;
    }
  }
  return { latestByCode, latestAttemptByCode, mentionCounts, firstSeenByCode, urlsByCode, malformedLines };
}

function isAttemptedCandidate(c: CandidateCode): boolean {
  return (
    c.lastAttempted !== null ||
    c.perAccountOutcome.length > 0 ||
    c.status === "redeemed" ||
    c.status === "code-already-used" ||
    c.status === "invalid-or-expired" ||
    c.status === "transient-failure"
  );
}

function parseDigestBlock(markdown: string): DailyDigest | null {
  const match = /<!--\s*\nDIGEST_STATE_V1\b[^\n]*\n([^\n]+)\n-->/m.exec(markdown);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as DailyDigest;
  } catch {
    return null;
  }
}

function minIso(values: Array<string | null | undefined>): string | null {
  let bestMs = Infinity;
  let best: string | null = null;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      best = new Date(ms).toISOString();
    }
  }
  return best;
}

function maxIso(values: Array<string | null | undefined>): string | null {
  let bestMs = -Infinity;
  let best: string | null = null;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = new Date(ms).toISOString();
    }
  }
  return best;
}

interface DigestCodeObservation {
  bucket: "redeemed" | "failed" | "alreadyKnown" | "deferredCap";
  outcome: string | null;
  accountCount: number | null;
  timestamp: string | null;
  jumpLink: string | null;
  digestDate: string;
}

export async function runGetRedeemCodes(
  input: GetRedeemCodesInput,
  deps: { dataSource: McpDataSource; now: () => Date },
): Promise<RedeemCodesResult> {
  const nowDate = deps.now();
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;
  const includeDead = input.includeDead !== false;
  const statusFilter = input.status ?? "all";
  const exactCode = input.code?.trim().toUpperCase();

  const [promoFile, deadFile, candidatesFile, cooldownsFile, suppressionFile, digestsDir] =
    await Promise.all([
      deps.dataSource.readTextFile("promo-codes.txt", "automation-state"),
      deps.dataSource.readTextFile("data/promo-code-dead.json", "automation-state"),
      deps.dataSource.readTextFile("data/discord/candidates.jsonl", "automation-state"),
      deps.dataSource.readTextFile("data/discord/cooldowns.json", "automation-state"),
      deps.dataSource.readTextFile("data/discord/suppression.json", "main"),
      deps.dataSource.listDirectory("data/digests", "automation-state"),
    ]);

  const provenance: ProvenanceRef[] = [
    promoFile.provenance,
    deadFile.provenance,
    candidatesFile.provenance,
    cooldownsFile.provenance,
    suppressionFile.provenance,
    digestsDir.provenance,
  ];
  const notes: string[] = [];

  const promoMap = new Map<string, ParsedPromoFileLine>();
  let promoFileDuplicates = 0;
  if (promoFile.status === "available" && promoFile.content !== undefined) {
    const parsed = parsePromoCodesWithMetadata(promoFile.content);
    promoFileDuplicates = parsed.duplicateCount;
    for (const entry of parsed.entries) promoMap.set(entry.code, entry);
  }

  let deadMap = new Map<string, DeadCodeRecord>();
  if (deadFile.status === "available" && deadFile.content !== undefined) {
    const parsed = parseDeadCodeJson(deadFile.content);
    if (parsed) {
      deadMap = parsed;
    } else {
      notes.push("data/promo-code-dead.json could not be parsed; dead-code status may be incomplete.");
    }
  }

  const candidateData =
    candidatesFile.status === "available" && candidatesFile.content !== undefined
      ? parseCandidatesJsonl(candidatesFile.content)
      : {
          latestByCode: new Map<string, CandidateCode>(),
          latestAttemptByCode: new Map<string, CandidateCode>(),
          mentionCounts: new Map<string, number>(),
          firstSeenByCode: new Map<string, string>(),
          urlsByCode: new Map<string, Set<string>>(),
          malformedLines: 0,
        };
  if (candidateData.malformedLines > 0) {
    notes.push(
      `Skipped ${candidateData.malformedLines} malformed line(s) in data/discord/candidates.jsonl.`,
    );
  }

  let cooldownMap: Record<string, CooldownEntry> = {};
  if (cooldownsFile.status === "available" && cooldownsFile.content !== undefined) {
    try {
      const parsed = CooldownMapSchema.safeParse(JSON.parse(cooldownsFile.content));
      if (parsed.success) {
        for (const [k, v] of Object.entries(parsed.data)) {
          cooldownMap[k.toUpperCase()] = v;
        }
      }
    } catch {
      notes.push("data/discord/cooldowns.json could not be parsed.");
    }
  }

  let suppressionMap: Record<string, OperatorSuppressionRule> = {};
  if (suppressionFile.status === "available" && suppressionFile.content !== undefined) {
    try {
      const parsed = OperatorSuppressionMapSchema.safeParse(JSON.parse(suppressionFile.content));
      if (parsed.success) {
        for (const [k, v] of Object.entries(parsed.data)) {
          suppressionMap[k.toUpperCase()] = v;
        }
      }
    } catch {
      notes.push("data/discord/suppression.json could not be parsed.");
    }
  }

  // Read up to the 5 most recent daily digests for code provenance & outcomes.
  const digestObservations = new Map<string, DigestCodeObservation[]>();
  if (digestsDir.status === "available" && digestsDir.files.length > 0) {
    const recentFiles = digestsDir.files.slice(-5);
    const digestReads = await Promise.all(
      recentFiles.map((name) =>
        deps.dataSource.readTextFile(`data/digests/${name}`, "automation-state"),
      ),
    );
    for (const read of digestReads) {
      provenance.push(read.provenance);
      if (read.status !== "available" || !read.content) continue;
      const digest = parseDigestBlock(read.content);
      if (!digest) continue;
      const pushObs = (codeRaw: string, obs: DigestCodeObservation) => {
        const code = codeRaw.trim().toUpperCase();
        const arr = digestObservations.get(code) ?? [];
        arr.push(obs);
        digestObservations.set(code, arr);
      };
      for (const r of digest.codes.redeemed) {
        pushObs(r.code, {
          bucket: "redeemed",
          outcome: "CODE_REDEEMED",
          accountCount: r.accounts.length,
          timestamp: r.source.timestamp,
          jumpLink: sanitizeProvenanceUrl(r.source.jumpLink),
          digestDate: digest.date,
        });
      }
      for (const f of digest.codes.failed) {
        pushObs(f.code, {
          bucket: "failed",
          outcome: f.outcome,
          accountCount: null,
          timestamp: f.source.timestamp,
          jumpLink: sanitizeProvenanceUrl(f.source.jumpLink),
          digestDate: digest.date,
        });
      }
      for (const a of digest.codes.alreadyKnown) {
        // `alreadyKnown` in DailyDigest means Discord dedup matched promo-codes.txt
        // and skipped submitting the code — NOT that redemption was attempted.
        pushObs(a.code, {
          bucket: "alreadyKnown",
          outcome: null,
          accountCount: null,
          timestamp: a.source.timestamp,
          jumpLink: sanitizeProvenanceUrl(a.source.jumpLink),
          digestDate: digest.date,
        });
      }
      for (const d of digest.codes.deferredCap) {
        pushObs(d.code, {
          bucket: "deferredCap",
          outcome: "DEFERRED_CAP",
          accountCount: null,
          timestamp: d.source.timestamp,
          jumpLink: sanitizeProvenanceUrl(d.source.jumpLink),
          digestDate: digest.date,
        });
      }
    }
  }

  const allSourcesUnavailable =
    promoFile.status === "unavailable" &&
    deadFile.status === "unavailable" &&
    candidatesFile.status === "unavailable";
  const anySourceUnavailable =
    promoFile.status === "unavailable" ||
    deadFile.status === "unavailable" ||
    candidatesFile.status === "unavailable";

  if (allSourcesUnavailable) {
    return {
      schemaVersion: MCP_SCHEMA_VERSION,
      generatedAt: nowDate.toISOString(),
      readOnly: true,
      availability: "unavailable",
      totalMatched: 0,
      returned: 0,
      limit,
      offset,
      truncated: false,
      codes: [],
      provenance,
      notes: ["All promo-code data sources are currently unavailable."],
    };
  }

  const allCodes = new Set<string>([
    ...promoMap.keys(),
    ...deadMap.keys(),
    ...candidateData.latestByCode.keys(),
    ...Object.keys(cooldownMap),
    ...Object.keys(suppressionMap),
    ...digestObservations.keys(),
  ]);

  if (promoFileDuplicates > 0) {
    notes.push(`Collapsed ${promoFileDuplicates} duplicate entry(ies) inside promo-codes.txt.`);
  }

  const records: RedeemCodeRecord[] = [];
  for (const code of [...allCodes].sort()) {
    const promo = promoMap.get(code);
    const dead = deadMap.get(code);
    const candidate = candidateData.latestByCode.get(code);
    const attemptedCandidate = candidateData.latestAttemptByCode.get(code);
    const effectiveCandidate = attemptedCandidate ?? candidate;
    const cooldown = cooldownMap[code];
    const suppression = suppressionMap[code];
    const digestObs = digestObservations.get(code) ?? [];

    const sources: CodeSourceRecord[] = [];
    const urls = new Set<string>();

    if (promo) {
      sources.push({
        kind: "promo_codes_file",
        ref: promoFile.provenance.ref ?? "automation-state",
        observedAt: promoFile.observedAt,
      });
      const safe = sanitizeProvenanceUrl(promoFile.provenance.url);
      if (safe) urls.add(safe);
    }
    if (candidate) {
      sources.push({
        kind: "discord_candidate",
        ref: candidate.source.channelLabel,
        observedAt: candidate.source.timestamp,
      });
      for (const u of candidateData.urlsByCode.get(code) ?? []) urls.add(u);
    }
    for (const obs of digestObs) {
      sources.push({
        kind: "digest",
        ref: `data/digests/${obs.digestDate}.md`,
        observedAt: obs.timestamp,
      });
      if (obs.jumpLink) urls.add(obs.jumpLink);
    }
    if (dead) {
      sources.push({
        kind: "dead_code_cache",
        ref: "data/promo-code-dead.json",
        observedAt: dead.markedDeadAt,
      });
      const safe = sanitizeProvenanceUrl(deadFile.provenance.url);
      if (safe) urls.add(safe);
    }
    if (cooldown) {
      sources.push({
        kind: "cooldown",
        ref: "data/discord/cooldowns.json",
        observedAt: cooldown.lastFailedAt,
      });
    }
    if (suppression) {
      sources.push({
        kind: "suppression",
        ref: "data/discord/suppression.json",
        observedAt: suppression.addedAt,
      });
    }

    const reported = Boolean(promo || candidate || digestObs.length > 0);
    const suppressedByOperator = suppression?.action === "deny";
    const inCooldown = Boolean(cooldown && Date.parse(cooldown.suppressedUntil) > nowDate.getTime());

    // Determine attempted vs redeemed vs dead truthfully (never infer from promo-codes.txt or dedup-only alreadyKnown).
    const candidateOutcomes = effectiveCandidate?.perAccountOutcome ?? [];
    const candidateRedeemed =
      effectiveCandidate?.status === "redeemed" ||
      candidateOutcomes.some((o) => o.outcome === "REDEEMED" || o.outcome === "CODE_REDEEMED");
    const digestRedeemed = digestObs.some((o) => o.bucket === "redeemed");
    const successfullyRedeemed = candidateRedeemed || digestRedeemed;

    const candidateAttempted =
      attemptedCandidate !== undefined && isAttemptedCandidate(attemptedCandidate);
    const digestAttempted = digestObs.some(
      (o) => o.bucket === "redeemed" || o.bucket === "failed",
    );
    const attempted = Boolean(dead || cooldown || candidateAttempted || digestAttempted);

    // Inspect newest digest failed observation (digests are loaded in ascending date order).
    const latestDigestFailed = [...digestObs].reverse().find((o) => o.bucket === "failed");
    const digestFailedOutcome = latestDigestFailed?.outcome?.toLowerCase() ?? null;
    const digestFailedInvalid =
      digestFailedOutcome === "invalid-or-expired" ||
      digestFailedOutcome === "code_invalid_or_expired";
    const digestFailedAlreadyUsed =
      digestFailedOutcome === "code-already-used" ||
      digestFailedOutcome === "code_already_used";

    // Derive lastKnownAttempt outcome + validationStatus.
    let lastOutcome: string | null = null;
    let lastAttemptedAt: string | null = null;
    let accountCount: number | null = null;
    let validationStatus: CodeValidationStatus = "unverified_not_attempted";

    if (successfullyRedeemed) {
      lastOutcome = "CODE_REDEEMED";
      const redeemedDigest = [...digestObs].reverse().find((o) => o.bucket === "redeemed");
      lastAttemptedAt = maxIso([
        effectiveCandidate?.lastAttempted,
        ...candidateOutcomes.map((o) => o.attemptedAt),
        redeemedDigest?.timestamp,
      ]);
      accountCount =
        candidateOutcomes.length > 0
          ? candidateOutcomes.length
          : (redeemedDigest?.accountCount ?? null);
      validationStatus = "verified_redeemed";
    } else if (dead) {
      lastOutcome = dead.firstSeenOutcome;
      lastAttemptedAt = dead.markedDeadAt;
      accountCount = dead.accountCount;
      validationStatus = "verified_invalid_or_expired";
    } else if (effectiveCandidate?.status === "invalid-or-expired" || digestFailedInvalid) {
      lastOutcome = "CODE_INVALID_OR_EXPIRED";
      lastAttemptedAt = maxIso([
        effectiveCandidate?.lastAttempted,
        ...candidateOutcomes.map((o) => o.attemptedAt),
        latestDigestFailed?.timestamp,
      ]);
      accountCount = candidateOutcomes.length || null;
      validationStatus = "verified_invalid_or_expired";
    } else if (effectiveCandidate?.status === "code-already-used" || digestFailedAlreadyUsed) {
      lastOutcome = "CODE_ALREADY_USED";
      lastAttemptedAt = maxIso([
        effectiveCandidate?.lastAttempted,
        ...candidateOutcomes.map((o) => o.attemptedAt),
        latestDigestFailed?.timestamp,
      ]);
      accountCount = candidateOutcomes.length || null;
      validationStatus = "verified_already_used";
    } else if (effectiveCandidate?.status === "transient-failure" || cooldown) {
      lastOutcome =
        cooldown?.failureOutcomes[cooldown.failureOutcomes.length - 1] ?? "TRANSIENT";
      lastAttemptedAt = maxIso([effectiveCandidate?.lastAttempted, cooldown?.lastFailedAt]);
      accountCount = candidateOutcomes.length || null;
      validationStatus = "attempt_failed_transient";
    } else if (latestDigestFailed) {
      lastOutcome = latestDigestFailed.outcome;
      lastAttemptedAt = latestDigestFailed.timestamp;
      validationStatus = "attempt_failed_transient";
    } else if (
      suppressedByOperator ||
      candidate?.status === "suppressed-operator-deny" ||
      candidate?.status === "suppressed-cooldown" ||
      candidate?.status === "suppressed-dead-code" ||
      candidate?.status === "deferred-cap"
    ) {
      lastOutcome = candidate?.status ?? "suppressed-operator-deny";
      lastAttemptedAt = candidate?.lastAttempted ?? suppression?.addedAt ?? null;
      validationStatus = "deferred_or_suppressed";
    } else if (reported) {
      validationStatus = "unverified_not_attempted";
    } else {
      validationStatus = "unknown";
    }

    let lifecycleState: CodeLifecycleState;
    if (successfullyRedeemed) {
      lifecycleState = "successfully_redeemed";
    } else if (dead || effectiveCandidate?.status === "invalid-or-expired" || digestFailedInvalid) {
      lifecycleState = "dead_invalid_or_expired";
    } else if (
      suppressedByOperator ||
      candidate?.status === "suppressed-operator-deny" ||
      candidate?.status === "suppressed-cooldown" ||
      candidate?.status === "suppressed-dead-code"
    ) {
      lifecycleState = "suppressed";
    } else if (attempted) {
      lifecycleState = "attempted_not_redeemed";
    } else if (reported) {
      lifecycleState = "reported_only";
    } else {
      lifecycleState = "unknown";
    }

    const firstSeenAt = minIso([
      candidateData.firstSeenByCode.get(code),
      candidate?.firstSeen,
      candidate?.source.timestamp,
      ...digestObs.map((o) => o.timestamp),
      cooldown?.firstFailedAt,
      dead?.markedDeadAt,
      suppression?.addedAt,
    ]);
    const lastSeenAt = maxIso([
      candidate?.source.timestamp,
      candidate?.lastAttempted,
      ...digestObs.map((o) => o.timestamp),
      cooldown?.lastFailedAt,
      dead?.markedDeadAt,
      suppression?.addedAt,
      promo ? promoFile.observedAt : null,
    ]);

    const mentionCount =
      (promo ? 1 : 0) +
      (candidateData.mentionCounts.get(code) ?? 0) +
      digestObs.length;

    records.push({
      code,
      lifecycleState,
      reported,
      attempted,
      successfullyRedeemed,
      firstSeenAt,
      lastSeenAt,
      provenanceUrls: [...urls].sort(),
      sources,
      reportedOpsRestriction: promo?.reportedOpsRestriction ?? null,
      note: promo?.note ?? suppression?.reason ?? null,
      dedup: {
        sourceCount: sources.length,
        duplicateMentionsCollapsed: Math.max(0, mentionCount - 1),
        inPromoCodesFile: Boolean(promo),
        inDeadCodeCache: Boolean(dead),
        suppressedByOperator,
        inCooldown,
      },
      lastKnownAttempt: {
        outcome: lastOutcome,
        attemptedAt: lastAttemptedAt,
        accountCount,
        validationStatus,
      },
    });
  }

  // Apply filters.
  const filtered = records.filter((rec) => {
    if (exactCode && rec.code !== exactCode) return false;
    if (!includeDead && rec.lifecycleState === "dead_invalid_or_expired") return false;
    switch (statusFilter) {
      case "all":
        return true;
      case "active_candidates":
        return (
          rec.lifecycleState === "reported_only" ||
          rec.lifecycleState === "attempted_not_redeemed" ||
          rec.lifecycleState === "successfully_redeemed"
        );
      default:
        return rec.lifecycleState === statusFilter;
    }
  });

  const paged = filtered.slice(offset, offset + limit);
  const truncated = offset + paged.length < filtered.length;

  return {
    schemaVersion: MCP_SCHEMA_VERSION,
    generatedAt: nowDate.toISOString(),
    readOnly: true,
    availability: anySourceUnavailable ? "partial" : "available",
    totalMatched: filtered.length,
    returned: paged.length,
    limit,
    offset,
    truncated,
    codes: paged,
    provenance,
    notes,
  };
}
