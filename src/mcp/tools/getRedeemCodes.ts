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
  type OperatorSuppressionRule,
} from "../../discord/schemas.ts";
import type { McpDataSource } from "../dataSource.ts";
import { parseDailyDigestStateBlock } from "../digest.ts";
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

function isValidIsoUtc(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)
  ) {
    return false;
  }
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

function parseDeadCodeJson(raw: string): Map<string, DeadCodeRecord> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out = new Map<string, DeadCodeRecord>();
    for (const [key, value] of Object.entries(parsed)) {
      if (!key.trim() || !value || typeof value !== "object" || Array.isArray(value)) return null;
      const entry = value as Record<string, unknown>;
      if (
        !isValidIsoUtc(entry.marked_dead_at) ||
        entry.first_seen_outcome !== "CODE_INVALID_OR_EXPIRED" ||
        !Array.isArray(entry.accounts_tried) ||
        entry.accounts_tried.length === 0 ||
        !entry.accounts_tried.every(
          (account: unknown) => typeof account === "string" && account.trim().length > 0,
        )
      ) {
        return null;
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
  redeemedCodes: Set<string>;
  mentionCounts: Map<string, number>;
  firstSeenByCode: Map<string, string>;
  urlsByCode: Map<string, Set<string>>;
  malformedLines: number;
  parsedLines: number;
} {
  const latestByCode = new Map<string, CandidateCode>();
  const latestAttemptByCode = new Map<string, CandidateCode>();
  const redeemedCodes = new Set<string>();
  const mentionCounts = new Map<string, number>();
  const firstSeenByCode = new Map<string, string>();
  const urlsByCode = new Map<string, Set<string>>();
  let malformedLines = 0;
  let parsedLines = 0;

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
      parsedLines += 1;
      const code = c.value.toUpperCase();
      latestByCode.set(code, c);
      if (isAttemptedCandidate(c)) {
        // Track the newest attempted candidate record; trailing non-attempt
        // duplicate/already-known lines never overwrite it.
        latestAttemptByCode.set(code, c);
      }
      const redeemedOutcomes = c.perAccountOutcome.filter(
        (o) => o.outcome === "REDEEMED" || o.outcome === "CODE_REDEEMED",
      );
      if (c.status === "redeemed" || redeemedOutcomes.length > 0) {
        redeemedCodes.add(code);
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
  return {
    latestByCode,
    latestAttemptByCode,
    redeemedCodes,
    mentionCounts,
    firstSeenByCode,
    urlsByCode,
    malformedLines,
    parsedLines,
  };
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
  sourceTimestamp: string | null;
  digestGeneratedAt: string;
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
  let deadParsedOk = false;
  if (deadFile.status === "available" && deadFile.content !== undefined) {
    const parsed = parseDeadCodeJson(deadFile.content);
    if (parsed) {
      deadMap = parsed;
      deadParsedOk = true;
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
          redeemedCodes: new Set<string>(),
          mentionCounts: new Map<string, number>(),
          firstSeenByCode: new Map<string, string>(),
          urlsByCode: new Map<string, Set<string>>(),
          malformedLines: 0,
          parsedLines: 0,
        };
  if (candidateData.malformedLines > 0) {
    notes.push(
      `Skipped ${candidateData.malformedLines} malformed line(s) in data/discord/candidates.jsonl.`,
    );
  }

  let cooldownMap: Record<string, CooldownEntry> = {};
  let cooldownsParsedOk = false;
  if (cooldownsFile.status === "available" && cooldownsFile.content !== undefined) {
    try {
      const parsed = CooldownMapSchema.safeParse(JSON.parse(cooldownsFile.content));
      if (parsed.success) {
        cooldownsParsedOk = true;
        for (const [k, v] of Object.entries(parsed.data)) {
          cooldownMap[k.toUpperCase()] = v;
        }
      } else {
        notes.push("data/discord/cooldowns.json failed schema validation.");
      }
    } catch {
      notes.push("data/discord/cooldowns.json could not be parsed.");
    }
  }

  let suppressionMap: Record<string, OperatorSuppressionRule> = {};
  let suppressionParsedOk = false;
  if (suppressionFile.status === "available" && suppressionFile.content !== undefined) {
    try {
      const parsed = OperatorSuppressionMapSchema.safeParse(JSON.parse(suppressionFile.content));
      if (parsed.success) {
        suppressionParsedOk = true;
        for (const [k, v] of Object.entries(parsed.data)) {
          suppressionMap[k.toUpperCase()] = v;
        }
      } else {
        notes.push("data/discord/suppression.json failed schema validation.");
      }
    } catch {
      notes.push("data/discord/suppression.json could not be parsed.");
    }
  }

  // Read up to the 5 most recent daily digests for code provenance & outcomes.
  const digestObservations = new Map<string, DigestCodeObservation[]>();
  let digestFilesParsed = 0;
  let digestFilesUnavailable = 0;
  let digestFilesInvalid = 0;
  if (digestsDir.status === "available" && digestsDir.files.length > 0) {
    const recentFiles = digestsDir.files.slice(-5);
    const digestReads = await Promise.all(
      recentFiles.map((name) =>
        deps.dataSource.readTextFile(`data/digests/${name}`, "automation-state"),
      ),
    );
    for (const read of digestReads) {
      provenance.push(read.provenance);
      if (read.status === "unavailable") {
        digestFilesUnavailable += 1;
        continue;
      }
      if (read.status !== "available" || !read.content) continue;
      const parsedDigest = parseDailyDigestStateBlock(read.content);
      if (parsedDigest.status !== "valid") {
        digestFilesInvalid += 1;
        notes.push(`Skipped malformed digest artifact for ${read.provenance.source}.`);
        continue;
      }
      const digest = parsedDigest.digest;
      digestFilesParsed += 1;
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
          sourceTimestamp: r.source.timestamp,
          digestGeneratedAt: digest.generatedAt,
          jumpLink: sanitizeProvenanceUrl(r.source.jumpLink),
          digestDate: digest.date,
        });
      }
      for (const f of digest.codes.failed) {
        pushObs(f.code, {
          bucket: "failed",
          outcome: f.outcome,
          accountCount: null,
          sourceTimestamp: f.source.timestamp,
          digestGeneratedAt: digest.generatedAt,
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
          sourceTimestamp: a.source.timestamp,
          digestGeneratedAt: digest.generatedAt,
          jumpLink: sanitizeProvenanceUrl(a.source.jumpLink),
          digestDate: digest.date,
        });
      }
      for (const d of digest.codes.deferredCap) {
        pushObs(d.code, {
          bucket: "deferredCap",
          outcome: "DEFERRED_CAP",
          accountCount: null,
          sourceTimestamp: d.source.timestamp,
          digestGeneratedAt: digest.generatedAt,
          jumpLink: sanitizeProvenanceUrl(d.source.jumpLink),
          digestDate: digest.date,
        });
      }
    }
  }

  // Track availability across ALL contributing sources (never discard valid digest/cooldown/suppression
  // records just because one subset failed, and never report "available" when zero sources exist).
  let availableSources = 0;
  let unavailableSources = 0;
  const countFileStatus = (status: "available" | "missing" | "unavailable", parsedOk: boolean = true) => {
    if (status === "available") {
      if (parsedOk) availableSources += 1;
      else unavailableSources += 1;
    } else if (status === "unavailable") {
      unavailableSources += 1;
    }
  };
  countFileStatus(promoFile.status, true);
  countFileStatus(deadFile.status, deadFile.status !== "available" || deadParsedOk);
  if (candidatesFile.status === "available") {
    if (candidateData.malformedLines === 0 || candidateData.parsedLines > 0) {
      availableSources += 1;
    }
    if (candidateData.malformedLines > 0) {
      unavailableSources += 1;
    }
  } else if (candidatesFile.status === "unavailable") {
    unavailableSources += 1;
  }
  countFileStatus(cooldownsFile.status, cooldownsFile.status !== "available" || cooldownsParsedOk);
  countFileStatus(suppressionFile.status, suppressionFile.status !== "available" || suppressionParsedOk);
  if (digestsDir.status === "unavailable") {
    unavailableSources += 1;
  } else if (digestsDir.status === "available") {
    if (digestFilesParsed > 0) availableSources += 1;
    if (digestFilesUnavailable > 0) unavailableSources += 1;
    if (digestFilesInvalid > 0) unavailableSources += 1;
  }

  if (availableSources === 0) {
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
      notes: [
        unavailableSources > 0
          ? "No promo-code data sources could be loaded (upstream or parse errors)."
          : "No promo-code data sources were found in the configured data source.",
      ],
    };
  }

  const anySourceUnavailable = unavailableSources > 0;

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
        observedAt: obs.sourceTimestamp,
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
    const candidateRedeemed = candidateData.redeemedCodes.has(code);
    const digestRedeemed = digestObs.some(
      (o) => o.bucket === "redeemed" || o.bucket === "deferredCap",
    );
    const successfullyRedeemed = candidateRedeemed || digestRedeemed;

    // Collect every chronological attempt observation across sources so
    // `lastKnownAttempt` and `lifecycleState` always reflect the newest actual
    // evidence while `successfullyRedeemed` preserves historical redemption.
    interface AttemptObservation {
      outcome: string;
      attemptedAt: string | null;
      accountCount: number | null;
      validationStatus: CodeValidationStatus;
      isConfirmedDead: boolean;
      isRedeemed: boolean;
      evidenceOrderAt: string | null;
      /** Higher tie-break priority when timestamps are identical (dead-code cache > per-account > digest > cooldown). */
      specificity: number;
    }

    const attempts: AttemptObservation[] = [];

    if (dead) {
      attempts.push({
        outcome: dead.firstSeenOutcome,
        attemptedAt: dead.markedDeadAt,
        accountCount: dead.accountCount,
        validationStatus: "verified_invalid_or_expired",
        isConfirmedDead: true,
        isRedeemed: false,
        evidenceOrderAt: dead.markedDeadAt,
        specificity: 4,
      });
    }

    if (attemptedCandidate) {
      const outcomes = attemptedCandidate.perAccountOutcome;
      if (outcomes.length > 0) {
        const byRun = new Map<string, CandidateCode["perAccountOutcome"]>();
        for (const outcomeRecord of outcomes) {
          const runOutcomes = byRun.get(outcomeRecord.runId) ?? [];
          runOutcomes.push(outcomeRecord);
          byRun.set(outcomeRecord.runId, runOutcomes);
        }

        for (const runOutcomes of byRun.values()) {
          const normalized = runOutcomes.map((record) => record.outcome.trim().toUpperCase());
          const attemptedAt =
            maxIso(runOutcomes.map((record) => record.attemptedAt)) ??
            attemptedCandidate.lastAttempted;
          const accountCount = new Set(runOutcomes.map((record) => record.accountName)).size;
          const observationBase = {
            attemptedAt,
            accountCount,
            evidenceOrderAt: attemptedAt,
            specificity: 3,
          } as const;

          if (normalized.some((outcome) => outcome === "REDEEMED" || outcome === "CODE_REDEEMED")) {
            attempts.push({
              outcome: "CODE_REDEEMED",
              ...observationBase,
              validationStatus: "verified_redeemed",
              isConfirmedDead: false,
              isRedeemed: true,
            });
          } else if (normalized.every((outcome) => outcome === "CODE_ALREADY_USED")) {
            attempts.push({
              outcome: "CODE_ALREADY_USED",
              ...observationBase,
              validationStatus: "verified_already_used",
              isConfirmedDead: false,
              isRedeemed: false,
            });
          } else {
            const transient = normalized.find(
              (outcome) =>
                outcome === "TRANSIENT" || outcome === "TOKEN_EXPIRED" || outcome === "ERROR",
            );
            const invalid = normalized.find((outcome) => outcome === "CODE_INVALID_OR_EXPIRED");
            const unknown = normalized[0] ?? "UNKNOWN_RESULT";
            attempts.push({
              outcome: transient ?? invalid ?? unknown,
              ...observationBase,
              validationStatus: transient
                ? "attempt_failed_transient"
                : invalid
                  ? "verified_invalid_or_expired"
                  : "unknown",
              isConfirmedDead: !transient && Boolean(invalid),
              isRedeemed: false,
            });
          }
        }
      } else {
        // Fallback only when a candidate row has no perAccountOutcome detail:
        // note that Discord's coarse `invalid-or-expired` status also covers
        // LEVEL_TOO_LOW / TOKEN_EXPIRED / UNKNOWN_RESULT, so never fabricate
        // `verified_invalid_or_expired` without explicit per-account or dead-cache evidence.
        if (attemptedCandidate.status === "redeemed") {
          attempts.push({
            outcome: "CODE_REDEEMED",
            attemptedAt: attemptedCandidate.lastAttempted,
            accountCount: null,
            validationStatus: "verified_redeemed",
            isConfirmedDead: false,
            isRedeemed: true,
            evidenceOrderAt: attemptedCandidate.lastAttempted,
            specificity: 2,
          });
        } else if (attemptedCandidate.status === "code-already-used") {
          attempts.push({
            outcome: "CODE_ALREADY_USED",
            attemptedAt: attemptedCandidate.lastAttempted,
            accountCount: null,
            validationStatus: "verified_already_used",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: attemptedCandidate.lastAttempted,
            specificity: 2,
          });
        } else if (attemptedCandidate.status === "transient-failure") {
          attempts.push({
            outcome: "TRANSIENT",
            attemptedAt: attemptedCandidate.lastAttempted,
            accountCount: null,
            validationStatus: "attempt_failed_transient",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: attemptedCandidate.lastAttempted,
            specificity: 2,
          });
        } else {
          attempts.push({
            outcome: attemptedCandidate.status,
            attemptedAt: attemptedCandidate.lastAttempted,
            accountCount: null,
            validationStatus: "unknown",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: attemptedCandidate.lastAttempted,
            specificity: 1,
          });
        }
      }
    }

    for (const obs of digestObs) {
      if (obs.bucket === "redeemed" || obs.bucket === "deferredCap") {
        attempts.push({
          outcome: "CODE_REDEEMED",
          attemptedAt: null,
          accountCount: obs.accountCount,
          validationStatus: "verified_redeemed",
          isConfirmedDead: false,
          isRedeemed: true,
          evidenceOrderAt: obs.digestGeneratedAt,
          specificity: 2,
        });
      } else if (obs.bucket === "failed") {
        const lower = (obs.outcome ?? "").toLowerCase();
        if (lower === "code-already-used" || lower === "code_already_used") {
          attempts.push({
            outcome: "CODE_ALREADY_USED",
            attemptedAt: null,
            accountCount: null,
            validationStatus: "verified_already_used",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: obs.digestGeneratedAt,
            specificity: 2,
          });
        } else if (lower === "transient-failure" || lower === "transient") {
          attempts.push({
            outcome: "TRANSIENT",
            attemptedAt: null,
            accountCount: null,
            validationStatus: "attempt_failed_transient",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: obs.digestGeneratedAt,
            specificity: 2,
          });
        } else if (lower === "code_invalid_or_expired") {
          attempts.push({
            outcome: "CODE_INVALID_OR_EXPIRED",
            attemptedAt: null,
            accountCount: null,
            validationStatus: "verified_invalid_or_expired",
            isConfirmedDead: true,
            isRedeemed: false,
            evidenceOrderAt: obs.digestGeneratedAt,
            specificity: 2,
          });
        } else {
          // Coarse digest bucket (`invalid-or-expired` lacks per-account outcomes
          // and may represent LEVEL_TOO_LOW / TOKEN_EXPIRED / UNKNOWN_RESULT).
          attempts.push({
            outcome: obs.outcome ?? "UNKNOWN_RESULT",
            attemptedAt: null,
            accountCount: null,
            validationStatus: "unknown",
            isConfirmedDead: false,
            isRedeemed: false,
            evidenceOrderAt: obs.digestGeneratedAt,
            specificity: 1,
          });
        }
      }
    }

    if (cooldown) {
      const lastCooldownOutcome =
        cooldown.failureOutcomes[cooldown.failureOutcomes.length - 1] ?? "TRANSIENT";
      const upper = lastCooldownOutcome.trim().toUpperCase();
      attempts.push({
        outcome: upper,
        attemptedAt: cooldown.lastFailedAt,
        accountCount: null,
        validationStatus:
          upper === "CODE_INVALID_OR_EXPIRED"
            ? "verified_invalid_or_expired"
            : upper === "CODE_ALREADY_USED"
              ? "verified_already_used"
              : upper === "TRANSIENT" || upper === "TOKEN_EXPIRED" || upper === "ERROR"
                ? "attempt_failed_transient"
                : "unknown",
        isConfirmedDead: upper === "CODE_INVALID_OR_EXPIRED",
        isRedeemed: false,
        evidenceOrderAt: cooldown.lastFailedAt,
        specificity: 1,
      });
    }

    const attempted = attempts.length > 0;

    // Pick chronologically newest attempt observation (breaking timestamp ties by specificity).
    let latestAttempt: AttemptObservation | null = null;
    for (const obs of attempts) {
      if (!latestAttempt) {
        latestAttempt = obs;
        continue;
      }
      const latestAttemptMs = latestAttempt.attemptedAt
        ? Date.parse(latestAttempt.attemptedAt)
        : -Infinity;
      const nextAttemptMs = obs.attemptedAt ? Date.parse(obs.attemptedAt) : -Infinity;
      const latestHasAttemptTime = Number.isFinite(latestAttemptMs);
      const nextHasAttemptTime = Number.isFinite(nextAttemptMs);
      if (nextHasAttemptTime !== latestHasAttemptTime) {
        if (nextHasAttemptTime) latestAttempt = obs;
        continue;
      }

      const orderFieldMs = nextHasAttemptTime
        ? [latestAttemptMs, nextAttemptMs] as const
        : [
            latestAttempt.evidenceOrderAt
              ? Date.parse(latestAttempt.evidenceOrderAt)
              : -Infinity,
            obs.evidenceOrderAt ? Date.parse(obs.evidenceOrderAt) : -Infinity,
          ] as const;
      if (
        orderFieldMs[1] > orderFieldMs[0] ||
        (orderFieldMs[1] === orderFieldMs[0] &&
          obs.specificity > latestAttempt.specificity)
      ) {
        latestAttempt = obs;
      }
    }

    let lastOutcome: string | null = null;
    let lastAttemptedAt: string | null = null;
    let accountCount: number | null = null;
    let validationStatus: CodeValidationStatus;

    if (latestAttempt) {
      lastOutcome = latestAttempt.outcome;
      lastAttemptedAt = latestAttempt.attemptedAt;
      accountCount = latestAttempt.accountCount;
      validationStatus = latestAttempt.validationStatus;
    } else if (
      suppressedByOperator ||
      candidate?.status === "suppressed-operator-deny" ||
      candidate?.status === "suppressed-cooldown" ||
      candidate?.status === "suppressed-dead-code" ||
      candidate?.status === "deferred-cap"
    ) {
      lastOutcome = candidate?.status ?? "suppressed-operator-deny";
      lastAttemptedAt = candidate?.lastAttempted ?? null;
      validationStatus = "deferred_or_suppressed";
    } else if (reported) {
      validationStatus = "unverified_not_attempted";
    } else {
      validationStatus = "unknown";
    }

    let lifecycleState: CodeLifecycleState;
    if (latestAttempt?.isConfirmedDead) {
      lifecycleState = "dead_invalid_or_expired";
    } else if (latestAttempt?.isRedeemed) {
      lifecycleState = "successfully_redeemed";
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
      ...digestObs.map((o) => o.sourceTimestamp),
      cooldown?.firstFailedAt,
      dead?.markedDeadAt,
      suppression?.addedAt,
    ]);
    const lastSeenAt = maxIso([
      candidate?.source.timestamp,
      candidate?.lastAttempted,
      ...digestObs.map((o) => o.sourceTimestamp),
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
          !rec.dedup.suppressedByOperator &&
          (rec.lifecycleState === "reported_only" ||
            rec.lifecycleState === "attempted_not_redeemed" ||
            rec.lifecycleState === "successfully_redeemed")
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
