import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { OfficerDatabase } from "./database.ts";
import { diffRosters, type RosterDiff } from "./diff.ts";
import type { Officer, Roster, RosterEntry } from "./schemas.ts";
import {
  buildOfficerLookup,
  normalizeLookupKey,
  resolveOfficerFromLookup,
} from "./spocksClub.ts";

/**
 * Locked POC acceptance bar from GitHub issue #85 and specs/004-crew-optimizer/spec.md.
 *
 * Every numeric criterion AND the real-screenshot dataset requirement must hold
 * simultaneously for a benchmark run to emit PASS.
 */
export const OCR_POC_ACCEPTANCE_BAR = {
  minSampleCount: 20,
  minFieldAccuracyPct: 95,
  /** Strictly < 2 minutes (< 120 seconds) total operator review time per batch. */
  maxBatchReviewMinutes: 2,
  maxColdStartSeconds: 120,
  maxModelWeightMb: 500,
  maxCpuSecondsPerScreenshot: 30,
  defaultConfidenceThreshold: 0.85,
} as const;

export const RAW_SCREENSHOT_MEDIA_RE = /\.(?:png|jpe?g|webp|gif|bmp|heic|heif|mp4|mov)$/i;

const WINDOWS_ILLEGAL_CHARS_RE = /[:*?"<>|]/;

export const OcrStrategySchema = z.enum(["crop-ocr", "multimodal-vision"]);
export type OcrStrategy = z.infer<typeof OcrStrategySchema>;

export const DatasetKindSchema = z.enum(["real-screenshots", "synthetic-dry-run"]);
export type DatasetKind = z.infer<typeof DatasetKindSchema>;

export const FieldConfidenceSchema = z
  .object({
    name: z.number().min(0).max(1).optional(),
    level: z.number().min(0).max(1).optional(),
    rank: z.number().min(0).max(1).optional(),
    promotions: z.number().min(0).max(1).optional(),
  })
  .strict();
export type FieldConfidence = z.infer<typeof FieldConfidenceSchema>;

export const OcrOfficerRecordSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    owned: z.boolean().optional(),
    level: z.number().int().min(0).max(100).optional(),
    rank: z.number().int().min(0).max(5).optional(),
    promotions: z.number().int().min(0).max(20).optional(),
    confidence: FieldConfidenceSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.id && !value.name) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["name"],
        message: "officer record must provide at least 'id' or 'name'",
      });
    }
  });
export type OcrOfficerRecord = z.infer<typeof OcrOfficerRecordSchema>;

export const OcrBenchmarkSampleSchema = z
  .object({
    id: z.string().min(1),
    screenshotFile: z
      .string()
      .min(1)
      .transform((value) => value.replace(/\\/g, "/")),
    screenType: z.enum(["officers-grid", "officer-detail", "other"]).default("officers-grid"),
    groundTruth: z.array(OcrOfficerRecordSchema).min(1),
    /** Optional operator-measured human review seconds for this screenshot. */
    humanReviewSeconds: z.number().min(0).optional(),
  })
  .strict()
  .superRefine((sample, ctx) => {
    if (!isSafeRelativeFilename(sample.screenshotFile)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["screenshotFile"],
        message: `unsafe screenshotFile '${sample.screenshotFile}': must be a relative path without '..' or Windows-illegal characters`,
      });
    }
    if (sample.humanReviewSeconds !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["humanReviewSeconds"],
        message:
          "humanReviewSeconds is no longer valid manifest data; move the measurement to the adapter's prediction reviewSeconds or batchReviewSeconds",
      });
    }
    for (let i = 0; i < sample.groundTruth.length; i++) {
      const record = sample.groundTruth[i]!;
      if (record.owned === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["groundTruth", i, "owned"],
          message: "ground-truth officer records must explicitly set 'owned'",
        });
      } else if (record.owned) {
        for (const field of ["level", "rank", "promotions"] as const) {
          if (record[field] === undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["groundTruth", i, field],
              message: `ground-truth owned officer records must explicitly set '${field}'`,
            });
          }
        }
        if (record.level !== undefined && record.level < 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["groundTruth", i, "level"],
            message: "ground-truth owned officer records must use level >= 1",
          });
        }
        if (record.rank !== undefined && record.rank < 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["groundTruth", i, "rank"],
            message: "ground-truth owned officer records must use rank >= 1",
          });
        }
      }
    }
  });
export type OcrBenchmarkSample = z.infer<typeof OcrBenchmarkSampleSchema>;

export const OcrBenchmarkManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    datasetKind: DatasetKindSchema,
    device: z.string().min(1).optional(),
    capturedAt: z.string().min(1).optional(),
    notes: z.string().optional(),
    samples: z.array(OcrBenchmarkSampleSchema).min(1),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenIds = new Set<string>();
    const seenScreenshotFiles = new Set<string>();
    for (let i = 0; i < manifest.samples.length; i++) {
      const sample = manifest.samples[i]!;
      if (seenIds.has(sample.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["samples", i, "id"],
          message: `duplicate sample id '${sample.id}'`,
        });
      }
      seenIds.add(sample.id);

      const screenshotIdentity = normalizeScreenshotIdentity(sample.screenshotFile);
      if (seenScreenshotFiles.has(screenshotIdentity)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["samples", i, "screenshotFile"],
          message: `duplicate screenshotFile '${sample.screenshotFile}'`,
        });
      }
      seenScreenshotFiles.add(screenshotIdentity);
    }
  });
export type OcrBenchmarkManifest = z.infer<typeof OcrBenchmarkManifestSchema>;

export const OcrSamplePredictionSchema = z
  .object({
    sampleId: z.string().min(1),
    officers: z.array(OcrOfficerRecordSchema),
    elapsedMs: z.number().min(0),
    reviewSeconds: z.number().min(0).optional(),
    warnings: z.array(z.string()).optional(),
  })
  .strict();
export type OcrSamplePrediction = z.infer<typeof OcrSamplePredictionSchema>;

export const OcrPredictionsFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    adapterId: z.string().min(1),
    label: z.string().min(1),
    strategy: OcrStrategySchema,
    compressedModelWeightMb: z.number().min(0),
    cpuOnly: z.boolean(),
    runtimeDescription: z.string().min(1),
    coldStartSeconds: z.number().min(0).optional(),
    /** Optional measured total operator review time for the full batch (seconds). */
    batchReviewSeconds: z.number().min(0).optional(),
    predictions: z.array(OcrSamplePredictionSchema).min(1),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < file.predictions.length; i++) {
      const pred = file.predictions[i]!;
      if (seen.has(pred.sampleId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["predictions", i, "sampleId"],
          message: `duplicate prediction for sampleId '${pred.sampleId}'`,
        });
      }
      seen.add(pred.sampleId);
    }
  });
export type OcrPredictionsFile = z.infer<typeof OcrPredictionsFileSchema>;

const CommandOutputSchema = z
  .object({
    officers: z.array(OcrOfficerRecordSchema),
    reviewSeconds: z.number().min(0).optional(),
    warnings: z.array(z.string()).optional(),
  })
  .passthrough();

export type ScoredFieldName = "officerId" | "owned" | "level" | "rank" | "promotions";

export interface OcrExtractionOutput {
  officers: OcrOfficerRecord[];
  elapsedMs: number;
  reviewSeconds?: number;
  warnings?: string[];
}

export interface OcrExtractorAdapter {
  readonly id: string;
  readonly label: string;
  readonly strategy: OcrStrategy;
  readonly compressedModelWeightMb: number;
  readonly cpuOnly: boolean;
  readonly runtimeDescription: string;
  /** Operator-measured seconds from process/model start to first extraction readiness. */
  readonly coldStartSeconds?: number;
  /** Optional measured batch-level review time (seconds) when timed across the whole batch. */
  readonly batchReviewSeconds?: number;
  extract(input: {
    sample: OcrBenchmarkSample;
    screenshotPath: string;
    database: OfficerDatabase;
  }): Promise<OcrExtractionOutput>;
}

export interface OcrFieldMismatch {
  sampleId: string;
  officerId: string;
  field: ScoredFieldName;
  expected: string | number | boolean | null;
  actual: string | number | boolean | null;
  confidence?: number;
}

export interface FieldAccuracyBucket {
  correct: number;
  total: number;
  accuracyPct: number;
}

export type FieldAccuracyBreakdown = Record<ScoredFieldName, FieldAccuracyBucket>;

export interface SampleScoreResult {
  sampleId: string;
  screenshotFile: string;
  correctFields: number;
  totalFields: number;
  fieldAccuracyPct: number;
  byField: FieldAccuracyBreakdown;
  mismatches: OcrFieldMismatch[];
  missingOfficers: string[];
  extraOfficers: string[];
  unmatchedOfficers: string[];
  lowConfidenceCount: number;
  rosterDiff: RosterDiff;
  elapsedMs: number;
  reviewSeconds?: number;
  warnings: string[];
}

export type BenchmarkVerdict = "PASS" | "FAIL" | "DRY_RUN_ONLY";
export type ReviewTimeSource = "measured" | "estimated";

export interface AcceptanceCriteriaResult {
  realDataset: boolean;
  minSamples: boolean;
  fieldAccuracy: boolean;
  batchReviewTime: boolean;
  coldStart: boolean;
  modelWeight: boolean;
  cpuOnly: boolean;
  cpuTimePerScreenshot: boolean;
}

export interface AdapterBenchmarkResult {
  adapterId: string;
  label: string;
  strategy: OcrStrategy;
  runtimeDescription: string;
  sampleCount: number;
  correctFields: number;
  totalFields: number;
  fieldAccuracyPct: number;
  byField: FieldAccuracyBreakdown;
  totalReviewSeconds: number;
  batchReviewMinutes: number;
  avgReviewSecondsPerScreenshot: number;
  reviewTimeSource: ReviewTimeSource;
  coldStartSeconds?: number;
  compressedModelWeightMb: number;
  cpuOnly: boolean;
  totalCpuMs: number;
  avgCpuSecondsPerScreenshot: number;
  p95CpuSecondsPerScreenshot: number;
  maxCpuSecondsPerScreenshot: number;
  lowConfidenceTotal: number;
  missingOfficerCount: number;
  extraOfficerCount: number;
  unmatchedOfficerCount: number;
  mismatches: OcrFieldMismatch[];
  sampleResults: SampleScoreResult[];
  criteria: AcceptanceCriteriaResult;
  verdict: BenchmarkVerdict;
  unmetCriteria: string[];
}

export interface OcrBenchmarkSuiteReport {
  schemaVersion: 1;
  generatedAt: string;
  datasetKind: DatasetKind;
  device?: string;
  sampleCount: number;
  confidenceThreshold: number;
  overallVerdict: BenchmarkVerdict;
  recommendedAdapterId: string | null;
  adapters: AdapterBenchmarkResult[];
}

export class OcrBenchmarkError extends Error {
  override readonly name: string = "OcrBenchmarkError";
}

export class OcrBenchmarkCancelledError extends OcrBenchmarkError {
  override readonly name = "OcrBenchmarkCancelledError";
  readonly signal: "SIGINT" | "SIGTERM";
  readonly exitCode: number;

  constructor(signal: "SIGINT" | "SIGTERM") {
    super(`Adapter extraction cancelled by ${signal}.`);
    this.signal = signal;
    this.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}

export class ScreenshotGuardrailError extends OcrBenchmarkError {
  override readonly name: string = "ScreenshotGuardrailError";
}

// ── Pure helpers ─────────────────────────────────────────────────────

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isSafeRelativeFilename(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (normalized.length === 0) return false;
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(relPath)) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const segments = normalized.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !WINDOWS_ILLEGAL_CHARS_RE.test(segment),
  );
}

export function isPathInside(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function normalizeScreenshotIdentity(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").normalize("NFC");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  return path.relative(path.resolve(fromDir), path.resolve(targetPath)).split(path.sep).join("/");
}

function emptyFieldBreakdown(): FieldAccuracyBreakdown {
  return {
    officerId: { correct: 0, total: 0, accuracyPct: 100 },
    owned: { correct: 0, total: 0, accuracyPct: 100 },
    level: { correct: 0, total: 0, accuracyPct: 100 },
    rank: { correct: 0, total: 0, accuracyPct: 100 },
    promotions: { correct: 0, total: 0, accuracyPct: 100 },
  };
}

function finalizeBreakdown(raw: FieldAccuracyBreakdown): FieldAccuracyBreakdown {
  const fields: ScoredFieldName[] = ["officerId", "owned", "level", "rank", "promotions"];
  const result = emptyFieldBreakdown();
  for (const field of fields) {
    const bucket = raw[field];
    result[field] = {
      correct: bucket.correct,
      total: bucket.total,
      accuracyPct: bucket.total === 0 ? 100 : round2((bucket.correct / bucket.total) * 100),
    };
  }
  return result;
}

function addFieldResult(
  breakdown: FieldAccuracyBreakdown,
  field: ScoredFieldName,
  matched: boolean,
): void {
  breakdown[field].total += 1;
  if (matched) breakdown[field].correct += 1;
}

interface NormalizedOfficerCard {
  officerId: string;
  owned?: boolean;
  level?: number;
  rank?: number;
  promotions?: number;
  confidence?: FieldConfidence;
}

function normalizeOfficerCard(
  record: OcrOfficerRecord,
  lookup: ReadonlyMap<string, Officer>,
  preserveMissingFields = false,
): { card?: NormalizedOfficerCard; unmatchedLabel?: string } {
  const matched = resolveOfficerFromLookup(lookup, [record.id, record.name]);
  if (!matched) {
    const label = (record.name ?? record.id ?? "(unnamed)").trim();
    return { unmatchedLabel: label };
  }

  if (preserveMissingFields) {
    return {
      card: {
        officerId: matched.id,
        owned: record.owned,
        level: record.level,
        rank: record.rank,
        promotions: record.promotions,
        confidence: record.confidence,
      },
    };
  }

  const owned =
    record.owned !== undefined
      ? record.owned
      : (record.level ?? 0) >= 1 || (record.rank ?? 0) >= 1 || (record.promotions ?? 0) >= 1;

  if (!owned) {
    return {
      card: {
        officerId: matched.id,
        owned: false,
        confidence: record.confidence,
      },
    };
  }

  return {
    card: {
      officerId: matched.id,
      owned: true,
      level: record.level,
      rank: record.rank,
      promotions: record.promotions,
      confidence: record.confidence,
    },
  };
}

function toRosterEntry(card: NormalizedOfficerCard): RosterEntry | undefined {
  if (card.owned === undefined) return undefined;
  if (!card.owned) {
    return { id: card.officerId, owned: false };
  }
  if (
    card.level === undefined ||
    card.level < 1 ||
    card.level > 100 ||
    card.rank === undefined ||
    card.rank < 1 ||
    card.rank > 5 ||
    card.promotions === undefined ||
    card.promotions < 0
  ) {
    return undefined;
  }
  return {
    id: card.officerId,
    owned: true,
    level: card.level,
    rank: card.rank,
    promotions: card.promotions,
  };
}

function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx] ?? 0;
}

async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const suffix: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const existing = await fs.realpath(cursor);
      return path.resolve(existing, ...suffix.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new ScreenshotGuardrailError(
          `Unable to resolve screenshot path '${resolved}': ${(err as Error).message}`,
        );
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new ScreenshotGuardrailError(`Unable to resolve screenshot path '${resolved}'.`);
      }
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function findContainingGitRoot(targetPath: string): Promise<string | undefined> {
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      await fs.stat(path.join(cursor, ".git"));
      return cursor;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new ScreenshotGuardrailError(
          `Unable to locate the Git repository containing '${targetPath}': ${(err as Error).message}`,
        );
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

async function fingerprintFile(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("end", () => resolve(digest.digest("hex")));
    stream.once("error", reject);
  });
}

// ── Guardrails against committing raw screenshots ────────────────────

export interface GitGuardrailRunner {
  checkIgnored: (repoRoot: string, repoRelativePosixPath: string) => boolean;
  listTrackedFiles: (repoRoot: string, repoRelativePosixPath: string) => string[];
}

export function createDefaultGitGuardrailRunner(): GitGuardrailRunner {
  return {
    checkIgnored(repoRoot: string, repoRelativePosixPath: string): boolean {
      const res = spawnSync("git", ["check-ignore", "--no-index", "-q", "--", repoRelativePosixPath], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      if (res.error) {
        throw new ScreenshotGuardrailError(
          `Unable to verify .gitignore status for '${repoRelativePosixPath}': ${res.error.message}`,
        );
      }
      return res.status === 0;
    },
    listTrackedFiles(repoRoot: string, repoRelativePosixPath: string): string[] {
      const res = spawnSync("git", ["ls-files", "-z", "--", repoRelativePosixPath], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      if (res.error || res.status !== 0) {
        const detail = res.error?.message ?? res.stderr.trim();
        throw new ScreenshotGuardrailError(
          `Unable to inspect tracked files under '${repoRelativePosixPath}': ${detail}`,
        );
      }
      return res.stdout.split("\0").filter(Boolean);
    },
  };
}

/**
 * Inspect tracked Git files under protected paths (`data/crew`, `tests`) and
 * return any tracked screenshot/video binaries.
 */
export function findTrackedScreenshotViolations(
  repoRoot: string,
  protectedDirs: readonly string[] = ["data/crew", "tests"],
  git: Pick<GitGuardrailRunner, "listTrackedFiles"> = createDefaultGitGuardrailRunner(),
): string[] {
  const violations: string[] = [];
  for (const dir of protectedDirs) {
    for (const file of git.listTrackedFiles(repoRoot, dir)) {
      if (RAW_SCREENSHOT_MEDIA_RE.test(file)) {
        violations.push(file);
      }
    }
  }
  return violations.sort();
}

export interface ScreenshotSafetyCheckOptions {
  screenshotDir: string;
  repoRoot?: string;
  sampleFiles?: readonly string[];
  requireFilesOnDisk?: boolean;
  git?: GitGuardrailRunner;
}

/**
 * Enforce #85 privacy & repo-hygiene guardrails for local screenshot directories:
 * - Never allow raw screenshots under `tests/` or `data/crew/roster/`.
 * - When `screenshotDir` is inside the Git repository checkout, require that it
 *   and every sample screenshot path are gitignored and have zero tracked files.
 * - Reject any path traversal outside `screenshotDir`.
 * - Optionally verify every referenced screenshot file exists on disk.
 */
export async function assertScreenshotDirectorySafe(
  opts: ScreenshotSafetyCheckOptions,
): Promise<void> {
  const resolvedDir = path.resolve(opts.screenshotDir);
  const canonicalDir = await canonicalizePath(resolvedDir);
  const sampleFiles = opts.sampleFiles ?? [];
  const git = opts.git ?? createDefaultGitGuardrailRunner();
  const samplePaths: Array<{ file: string; canonicalPath: string }> = [];
  const seenScreenshotTargets = new Set<string>();

  for (const file of sampleFiles) {
    if (!isSafeRelativeFilename(file)) {
      throw new ScreenshotGuardrailError(`Unsafe screenshot filename '${file}'.`);
    }
    const lexicalSamplePath = path.resolve(resolvedDir, file);
    const canonicalSamplePath = await canonicalizePath(lexicalSamplePath);
    if (!isPathInside(canonicalDir, canonicalSamplePath)) {
      throw new ScreenshotGuardrailError(
        `Screenshot path '${file}' resolves outside directory '${canonicalDir}'.`,
      );
    }
    const identity = normalizeScreenshotIdentity(canonicalSamplePath);
    if (seenScreenshotTargets.has(identity)) {
      throw new ScreenshotGuardrailError(
        `Screenshot file '${file}' resolves to the same file as another manifest sample; each sample must use a distinct screenshot.`,
      );
    }
    seenScreenshotTargets.add(identity);
    samplePaths.push({ file, canonicalPath: canonicalSamplePath });
  }

  const canonicalRepos = new Set<string>();
  if (opts.repoRoot) {
    canonicalRepos.add(await canonicalizePath(opts.repoRoot));
  }
  const containingRepo = await findContainingGitRoot(canonicalDir);
  if (containingRepo) {
    canonicalRepos.add(await canonicalizePath(containingRepo));
  }

  for (const canonicalRepo of canonicalRepos) {
    if (isPathInside(canonicalRepo, canonicalDir)) {
      const relDir = toPosixRelative(canonicalRepo, canonicalDir);
      if (
        relDir === "" ||
        relDir === "tests" ||
        relDir.startsWith("tests/") ||
        relDir === "data/crew/roster" ||
        relDir.startsWith("data/crew/roster/")
      ) {
        throw new ScreenshotGuardrailError(
          `Refusing to store or read raw OCR screenshots in protected repository path '${relDir || "."}'. ` +
            "Place operator screenshots in a gitignored directory such as data/crew/poc-screenshots/ or outside the repository.",
        );
      }

      const trackedInDir = git.listTrackedFiles(canonicalRepo, relDir);
      if (trackedInDir.length > 0) {
        throw new ScreenshotGuardrailError(
          `Refusing to run on '${relDir}': found tracked files in Git (${trackedInDir.slice(0, 5).join(", ")}). ` +
            "Raw screenshots and local OCR benchmark data must remain untracked and gitignored.",
        );
      }

      const probePath = `${relDir.replace(/\/+$/, "")}/`;
      if (!git.checkIgnored(canonicalRepo, probePath)) {
        throw new ScreenshotGuardrailError(
          `Refusing to run on '${relDir}': directory is inside the repository but NOT gitignored. ` +
            "Move screenshots to data/crew/poc-screenshots/ (or data/crew/ocr-poc/), which are gitignored, or outside the repo.",
        );
      }

      for (const sample of samplePaths) {
        const relSample = toPosixRelative(canonicalRepo, sample.canonicalPath);
        if (!git.checkIgnored(canonicalRepo, relSample)) {
          throw new ScreenshotGuardrailError(
            `Screenshot file '${relSample}' is not gitignored; refusing to process non-ignored in-repo screenshot.`,
          );
        }
      }
    } else {
      for (const sample of samplePaths) {
        if (!isPathInside(canonicalRepo, sample.canonicalPath)) continue;
        const relSample = toPosixRelative(canonicalRepo, sample.canonicalPath);
        if (
          relSample === "" ||
          relSample === "tests" ||
          relSample.startsWith("tests/") ||
          relSample === "data/crew/roster" ||
          relSample.startsWith("data/crew/roster/")
        ) {
          throw new ScreenshotGuardrailError(
            `Refusing to read raw OCR screenshot in protected repository path '${relSample || "."}'.`,
          );
        }
        const trackedSample = git.listTrackedFiles(canonicalRepo, relSample);
        if (trackedSample.length > 0) {
          throw new ScreenshotGuardrailError(
            `Refusing to process tracked repository screenshot '${relSample}'. Raw screenshots must remain untracked.`,
          );
        }
        if (!git.checkIgnored(canonicalRepo, relSample)) {
          throw new ScreenshotGuardrailError(
            `Screenshot file '${relSample}' is not gitignored; refusing to process non-ignored in-repo screenshot.`,
          );
        }
      }
    }
  }

  const seenScreenshotFingerprints = new Map<string, string>();
  for (const sample of samplePaths) {
    if (opts.requireFilesOnDisk) {
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(sample.canonicalPath);
      } catch {
        throw new ScreenshotGuardrailError(
          `Missing screenshot file '${sample.file}' in '${canonicalDir}'. Real #85 evaluation requires all referenced iPhone screenshots on disk.`,
        );
      }
      if (!stat.isFile() || stat.size === 0) {
        throw new ScreenshotGuardrailError(
          `Screenshot file '${sample.file}' in '${canonicalDir}' is empty or not a regular file.`,
        );
      }
      let fingerprint: string;
      try {
        fingerprint = await fingerprintFile(sample.canonicalPath);
      } catch (err) {
        throw new ScreenshotGuardrailError(
          `Unable to verify screenshot content for '${sample.file}': ${(err as Error).message}`,
        );
      }
      const duplicate = seenScreenshotFingerprints.get(fingerprint);
      if (duplicate !== undefined) {
        throw new ScreenshotGuardrailError(
          `Screenshot file '${sample.file}' duplicates '${duplicate}' byte-for-byte; each real sample must contain a distinct screenshot.`,
        );
      }
      seenScreenshotFingerprints.set(fingerprint, sample.file);
    }
  }
}

// ── Scorer & Diff Engine ─────────────────────────────────────────────

export function scoreScreenshotSample(args: {
  sample: OcrBenchmarkSample;
  output: OcrExtractionOutput;
  database: OfficerDatabase;
  lookup?: ReadonlyMap<string, Officer>;
  confidenceThreshold?: number;
}): SampleScoreResult {
  const lookup = args.lookup ?? buildOfficerLookup(args.database);
  const confidenceThreshold =
    args.confidenceThreshold ?? OCR_POC_ACCEPTANCE_BAR.defaultConfidenceThreshold;

  const expectedById = new Map<string, NormalizedOfficerCard>();
  for (const [index, record] of args.sample.groundTruth.entries()) {
    if (record.owned === undefined) {
      throw new OcrBenchmarkError(
        `Ground-truth sample '${args.sample.id}' officer ${index + 1} must explicitly set 'owned'.`,
      );
    }
    if (record.owned) {
      for (const field of ["level", "rank", "promotions"] as const) {
        if (record[field] === undefined) {
          throw new OcrBenchmarkError(
            `Ground-truth sample '${args.sample.id}' owned officer ${index + 1} must explicitly set '${field}'.`,
          );
        }
      }
      if (record.level !== undefined && record.level < 1) {
        throw new OcrBenchmarkError(
          `Ground-truth sample '${args.sample.id}' owned officer ${index + 1} must use level >= 1.`,
        );
      }
      if (record.rank !== undefined && record.rank < 1) {
        throw new OcrBenchmarkError(
          `Ground-truth sample '${args.sample.id}' owned officer ${index + 1} must use rank >= 1.`,
        );
      }
    }
    const normalized = normalizeOfficerCard(record, lookup);
    if (!normalized.card) {
      throw new OcrBenchmarkError(
        `Ground-truth sample '${args.sample.id}' references unknown officer '${normalized.unmatchedLabel}'. ` +
          "Add the officer to data/crew/officers.json or fix the ground-truth label.",
      );
    }
    if (expectedById.has(normalized.card.officerId)) {
      throw new OcrBenchmarkError(
        `Ground-truth sample '${args.sample.id}' contains duplicate officer '${normalized.card.officerId}'.`,
      );
    }
    expectedById.set(normalized.card.officerId, normalized.card);
  }

  const predictedById = new Map<string, NormalizedOfficerCard>();
  const duplicatePredictions: NormalizedOfficerCard[] = [];
  const unmatchedOfficers: string[] = [];
  const unmatchedPredictionLabels: string[] = [];
  const seenUnmatched = new Set<string>();
  let lowConfidenceCount = 0;

  for (const record of args.output.officers) {
    if (record.confidence) {
      for (const score of Object.values(record.confidence)) {
        if (score !== undefined && score < confidenceThreshold) {
          lowConfidenceCount += 1;
        }
      }
    }
    const normalized = normalizeOfficerCard(record, lookup, true);
    if (!normalized.card) {
      const label = normalized.unmatchedLabel ?? "(unnamed)";
      unmatchedPredictionLabels.push(label);
      const key = normalizeLookupKey(label) || label.toLowerCase();
      if (!seenUnmatched.has(key)) {
        seenUnmatched.add(key);
        unmatchedOfficers.push(label);
      }
      continue;
    }
    if (predictedById.has(normalized.card.officerId)) {
      duplicatePredictions.push(normalized.card);
    } else {
      predictedById.set(normalized.card.officerId, normalized.card);
    }
  }

  const breakdown = emptyFieldBreakdown();
  const mismatches: OcrFieldMismatch[] = [];
  const missingOfficers: string[] = [];
  const extraOfficers: string[] = [];

  for (const expected of expectedById.values()) {
    const actual = predictedById.get(expected.officerId);
    if (!actual) {
      missingOfficers.push(expected.officerId);
      addFieldResult(breakdown, "officerId", false);
      mismatches.push({
        sampleId: args.sample.id,
        officerId: expected.officerId,
        field: "officerId",
        expected: expected.officerId,
        actual: null,
      });
      if (expected.owned) {
        addFieldResult(breakdown, "owned", false);
        addFieldResult(breakdown, "level", false);
        addFieldResult(breakdown, "rank", false);
        addFieldResult(breakdown, "promotions", false);
        mismatches.push(
          {
            sampleId: args.sample.id,
            officerId: expected.officerId,
            field: "owned",
            expected: true,
            actual: null,
          },
          {
            sampleId: args.sample.id,
            officerId: expected.officerId,
            field: "level",
            expected: expected.level ?? null,
            actual: null,
          },
          {
            sampleId: args.sample.id,
            officerId: expected.officerId,
            field: "rank",
            expected: expected.rank ?? null,
            actual: null,
          },
          {
            sampleId: args.sample.id,
            officerId: expected.officerId,
            field: "promotions",
            expected: expected.promotions ?? null,
            actual: null,
          },
        );
      } else {
        addFieldResult(breakdown, "owned", false);
        mismatches.push({
          sampleId: args.sample.id,
          officerId: expected.officerId,
          field: "owned",
          expected: false,
          actual: null,
        });
      }
      continue;
    }

    addFieldResult(breakdown, "officerId", true);

    if (!expected.owned) {
      const ownedMatch = actual.owned === false;
      addFieldResult(breakdown, "owned", ownedMatch);
      if (!ownedMatch) {
        mismatches.push({
          sampleId: args.sample.id,
          officerId: expected.officerId,
          field: "owned",
          expected: false,
          actual: actual.owned ?? null,
        });
      }
      continue;
    }

    const ownedMatch = actual.owned === true;
    addFieldResult(breakdown, "owned", ownedMatch);
    if (!ownedMatch) {
      mismatches.push({
        sampleId: args.sample.id,
        officerId: expected.officerId,
        field: "owned",
        expected: true,
        actual: actual.owned ?? null,
      });
    }

    // Expected officer is owned: also score level, rank, and promotions.
    if (!actual.owned) {
      addFieldResult(breakdown, "level", false);
      addFieldResult(breakdown, "rank", false);
      addFieldResult(breakdown, "promotions", false);
      mismatches.push(
        {
          sampleId: args.sample.id,
          officerId: expected.officerId,
          field: "level",
          expected: expected.level ?? null,
          actual: null,
          confidence: actual.confidence?.level,
        },
        {
          sampleId: args.sample.id,
          officerId: expected.officerId,
          field: "rank",
          expected: expected.rank ?? null,
          actual: null,
          confidence: actual.confidence?.rank,
        },
        {
          sampleId: args.sample.id,
          officerId: expected.officerId,
          field: "promotions",
          expected: expected.promotions ?? null,
          actual: null,
          confidence: actual.confidence?.promotions,
        },
      );
      continue;
    }

    const levelMatch = actual.level === expected.level;
    addFieldResult(breakdown, "level", levelMatch);
    if (!levelMatch) {
      mismatches.push({
        sampleId: args.sample.id,
        officerId: expected.officerId,
        field: "level",
        expected: expected.level ?? null,
        actual: actual.level ?? null,
        confidence: actual.confidence?.level,
      });
    }

    const rankMatch = actual.rank === expected.rank;
    addFieldResult(breakdown, "rank", rankMatch);
    if (!rankMatch) {
      mismatches.push({
        sampleId: args.sample.id,
        officerId: expected.officerId,
        field: "rank",
        expected: expected.rank ?? null,
        actual: actual.rank ?? null,
        confidence: actual.confidence?.rank,
      });
    }

    const promotionsMatch = actual.promotions === expected.promotions;
    addFieldResult(breakdown, "promotions", promotionsMatch);
    if (!promotionsMatch) {
      mismatches.push({
        sampleId: args.sample.id,
        officerId: expected.officerId,
        field: "promotions",
        expected: expected.promotions ?? null,
        actual: actual.promotions ?? null,
        confidence: actual.confidence?.promotions,
      });
    }
  }

  // Penalize hallucinated / extra recognized officers not in ground truth.
  for (const predicted of predictedById.values()) {
    if (expectedById.has(predicted.officerId)) continue;
    extraOfficers.push(predicted.officerId);
    addFieldResult(breakdown, "officerId", false);
    mismatches.push({
      sampleId: args.sample.id,
      officerId: predicted.officerId,
      field: "officerId",
      expected: null,
      actual: predicted.officerId,
      confidence: predicted.confidence?.name,
    });
    addFieldResult(breakdown, "owned", false);
    if (predicted.owned) {
      addFieldResult(breakdown, "level", false);
      addFieldResult(breakdown, "rank", false);
      addFieldResult(breakdown, "promotions", false);
    }
  }

  // Penalize duplicate predicted cards for the same officer within a single screenshot.
  for (const dup of duplicatePredictions) {
    extraOfficers.push(`${dup.officerId} (duplicate)`);
    addFieldResult(breakdown, "officerId", false);
    mismatches.push({
      sampleId: args.sample.id,
      officerId: dup.officerId,
      field: "officerId",
      expected: null,
      actual: `${dup.officerId} (duplicate)`,
      confidence: dup.confidence?.name,
    });
    addFieldResult(breakdown, "owned", false);
    if (dup.owned) {
      addFieldResult(breakdown, "level", false);
      addFieldResult(breakdown, "rank", false);
      addFieldResult(breakdown, "promotions", false);
    }
  }

  // Penalize every unmatched prediction even when its diagnostic label is duplicated.
  for (const label of unmatchedPredictionLabels) {
    addFieldResult(breakdown, "officerId", false);
    mismatches.push({
      sampleId: args.sample.id,
      officerId: label,
      field: "officerId",
      expected: null,
      actual: label,
    });
  }

  const finalized = finalizeBreakdown(breakdown);
  const fields: ScoredFieldName[] = ["officerId", "owned", "level", "rank", "promotions"];
  const correctFields = fields.reduce((sum, f) => sum + finalized[f].correct, 0);
  const totalFields = fields.reduce((sum, f) => sum + finalized[f].total, 0);
  const fieldAccuracyPct = totalFields === 0 ? 0 : round2((correctFields / totalFields) * 100);

  const syntheticTimestamp = "1970-01-01T00:00:00.000Z";
  const expectedEntries = [...expectedById.values()]
    .map(toRosterEntry)
    .filter((entry): entry is RosterEntry => entry !== undefined);
  const predictedEntries = [...predictedById.values()]
    .map(toRosterEntry)
    .filter((entry): entry is RosterEntry => entry !== undefined);
  const expectedRoster: Roster = {
    account: "benchmark",
    last_updated: syntheticTimestamp,
    officers: expectedEntries.sort((a, b) => a.id.localeCompare(b.id)),
  };
  const predictedRoster: Roster = {
    account: "benchmark",
    last_updated: syntheticTimestamp,
    officers: predictedEntries.sort((a, b) => a.id.localeCompare(b.id)),
  };

  return {
    sampleId: args.sample.id,
    screenshotFile: args.sample.screenshotFile,
    correctFields,
    totalFields,
    fieldAccuracyPct,
    byField: finalized,
    mismatches,
    missingOfficers: missingOfficers.sort(),
    extraOfficers: extraOfficers.sort(),
    unmatchedOfficers: unmatchedOfficers.sort(),
    lowConfidenceCount,
    rosterDiff: diffRosters(expectedRoster, predictedRoster),
    elapsedMs: args.output.elapsedMs,
    reviewSeconds: args.output.reviewSeconds,
    warnings: args.output.warnings ?? [],
  };
}

export async function evaluateOcrAdapter(args: {
  manifest: OcrBenchmarkManifest;
  screenshotDir: string;
  adapter: OcrExtractorAdapter;
  database: OfficerDatabase;
  confidenceThreshold?: number;
}): Promise<AdapterBenchmarkResult> {
  const lookup = buildOfficerLookup(args.database);
  const confidenceThreshold =
    args.confidenceThreshold ?? OCR_POC_ACCEPTANCE_BAR.defaultConfidenceThreshold;

  const sampleResults: SampleScoreResult[] = [];
  const aggregateBreakdown = emptyFieldBreakdown();
  const allMismatches: OcrFieldMismatch[] = [];

  for (const sample of args.manifest.samples) {
    const screenshotPath = path.resolve(args.screenshotDir, sample.screenshotFile);
    const output = await args.adapter.extract({
      sample,
      screenshotPath,
      database: args.database,
    });
    const scored = scoreScreenshotSample({
      sample,
      output,
      database: args.database,
      lookup,
      confidenceThreshold,
    });
    sampleResults.push(scored);
    allMismatches.push(...scored.mismatches);

    const fields: ScoredFieldName[] = ["officerId", "owned", "level", "rank", "promotions"];
    for (const field of fields) {
      aggregateBreakdown[field].correct += scored.byField[field].correct;
      aggregateBreakdown[field].total += scored.byField[field].total;
    }
  }

  const finalized = finalizeBreakdown(aggregateBreakdown);
  const fields: ScoredFieldName[] = ["officerId", "owned", "level", "rank", "promotions"];
  const correctFields = fields.reduce((sum, f) => sum + finalized[f].correct, 0);
  const totalFields = fields.reduce((sum, f) => sum + finalized[f].total, 0);
  const fieldAccuracyPct = totalFields === 0 ? 0 : round2((correctFields / totalFields) * 100);

  const sampleCount = sampleResults.length;
  const distinctScreenshotCount = new Set(
    args.manifest.samples.map((sample) => normalizeScreenshotIdentity(sample.screenshotFile)),
  ).size;
  const totalCpuMs = sampleResults.reduce((sum, item) => sum + item.elapsedMs, 0);
  const sortedCpuMs = sampleResults.map((item) => item.elapsedMs).sort((a, b) => a - b);
  const maxCpuMs = sortedCpuMs.length === 0 ? 0 : sortedCpuMs[sortedCpuMs.length - 1]!;
  const sortedCpuSeconds = sortedCpuMs.map((ms) => ms / 1000);
  const avgCpuSecondsPerScreenshot =
    sampleCount === 0 ? 0 : round2(totalCpuMs / 1000 / sampleCount);
  const maxCpuSecondsPerScreenshot = round2(maxCpuMs / 1000);
  const p95CpuSecondsPerScreenshot = round2(computePercentile(sortedCpuSeconds, 95));

  const lowConfidenceTotal = sampleResults.reduce((sum, item) => sum + item.lowConfidenceCount, 0);
  const missingOfficerCount = sampleResults.reduce(
    (sum, item) => sum + item.missingOfficers.length,
    0,
  );
  const extraOfficerCount = sampleResults.reduce((sum, item) => sum + item.extraOfficers.length, 0);
  const unmatchedOfficerCount = sampleResults.reduce(
    (sum, item) => sum + item.unmatchedOfficers.length,
    0,
  );

  let rawTotalReviewSeconds: number;
  let reviewTimeSource: ReviewTimeSource;
  if (args.adapter.batchReviewSeconds !== undefined) {
    rawTotalReviewSeconds = args.adapter.batchReviewSeconds;
    reviewTimeSource = "measured";
  } else if (sampleResults.length > 0 && sampleResults.every((s) => s.reviewSeconds !== undefined)) {
    rawTotalReviewSeconds = sampleResults.reduce((sum, item) => sum + (item.reviewSeconds ?? 0), 0);
    reviewTimeSource = "measured";
  } else {
    // Deterministic review estimate when operator timing has not been recorded yet:
    // 2s base glance per screenshot + 4s per flagged low-confidence or mismatched field.
    const flaggedFields = lowConfidenceTotal + allMismatches.length;
    rawTotalReviewSeconds = sampleCount * 2 + flaggedFields * 4;
    reviewTimeSource = "estimated";
  }

  const totalReviewSeconds = round2(rawTotalReviewSeconds);
  const batchReviewMinutes = round2(rawTotalReviewSeconds / 60);
  const avgReviewSecondsPerScreenshot =
    sampleCount === 0 ? 0 : round2(rawTotalReviewSeconds / sampleCount);

  // Evaluate every numeric bar against unrounded values so display rounding
  // cannot turn a near-miss (e.g. 94.996% or 30.004s) into a false PASS.
  const criteria: AcceptanceCriteriaResult = {
    realDataset: args.manifest.datasetKind === "real-screenshots",
    minSamples: distinctScreenshotCount >= OCR_POC_ACCEPTANCE_BAR.minSampleCount,
    fieldAccuracy:
      totalFields > 0 &&
      correctFields * 100 >= totalFields * OCR_POC_ACCEPTANCE_BAR.minFieldAccuracyPct,
    batchReviewTime:
      reviewTimeSource === "measured" &&
      rawTotalReviewSeconds < OCR_POC_ACCEPTANCE_BAR.maxBatchReviewMinutes * 60,
    coldStart:
      args.adapter.coldStartSeconds !== undefined &&
      args.adapter.coldStartSeconds <= OCR_POC_ACCEPTANCE_BAR.maxColdStartSeconds,
    modelWeight:
      args.adapter.compressedModelWeightMb <= OCR_POC_ACCEPTANCE_BAR.maxModelWeightMb,
    cpuOnly: args.adapter.cpuOnly,
    cpuTimePerScreenshot:
      maxCpuMs <= OCR_POC_ACCEPTANCE_BAR.maxCpuSecondsPerScreenshot * 1000,
  };

  const unmetCriteria: string[] = [];
  if (!criteria.realDataset) {
    unmetCriteria.push(
      `Dataset kind is '${args.manifest.datasetKind}' (real operator-provided iPhone screenshots are required for #85 PASS).`,
    );
  }
  if (!criteria.minSamples) {
    unmetCriteria.push(
      `Distinct screenshot count ${distinctScreenshotCount} is below required minimum of ${OCR_POC_ACCEPTANCE_BAR.minSampleCount}.`,
    );
  }
  if (!criteria.fieldAccuracy) {
    unmetCriteria.push(
      `Field accuracy ${fieldAccuracyPct.toFixed(2)}% is below ${OCR_POC_ACCEPTANCE_BAR.minFieldAccuracyPct}% bar.`,
    );
  }
  if (!criteria.batchReviewTime) {
    if (reviewTimeSource !== "measured") {
      unmetCriteria.push(
        `Human review time (${batchReviewMinutes.toFixed(2)} min/batch) is estimated, not operator-measured.`,
      );
    } else {
      unmetCriteria.push(
        `Human review time ${batchReviewMinutes.toFixed(2)} min/batch (${totalReviewSeconds.toFixed(1)}s) must be strictly < ${OCR_POC_ACCEPTANCE_BAR.maxBatchReviewMinutes} min/batch.`,
      );
    }
  }
  if (!criteria.coldStart) {
    unmetCriteria.push(
      args.adapter.coldStartSeconds === undefined
        ? "Cold-start time is missing; measure model initialization before evaluation can PASS."
        : `Cold-start time ${args.adapter.coldStartSeconds.toFixed(2)}s exceeds ${OCR_POC_ACCEPTANCE_BAR.maxColdStartSeconds}s bar.`,
    );
  }
  if (!criteria.modelWeight) {
    unmetCriteria.push(
      `Compressed model weight ${args.adapter.compressedModelWeightMb} MB exceeds ${OCR_POC_ACCEPTANCE_BAR.maxModelWeightMb} MB bar.`,
    );
  }
  if (!criteria.cpuOnly) {
    unmetCriteria.push(
      "Runtime provenance does not certify CPU-only extraction; unknown or GPU-capable runs cannot PASS #85.",
    );
  }
  if (!criteria.cpuTimePerScreenshot) {
    unmetCriteria.push(
      `Max CPU-only time ${maxCpuSecondsPerScreenshot.toFixed(2)}s/screenshot exceeds ${OCR_POC_ACCEPTANCE_BAR.maxCpuSecondsPerScreenshot}s bar.`,
    );
  }

  let verdict: BenchmarkVerdict;
  if (args.manifest.datasetKind !== "real-screenshots") {
    verdict = "DRY_RUN_ONLY";
  } else if (unmetCriteria.length === 0) {
    verdict = "PASS";
  } else {
    verdict = "FAIL";
  }

  return {
    adapterId: args.adapter.id,
    label: args.adapter.label,
    strategy: args.adapter.strategy,
    runtimeDescription: args.adapter.runtimeDescription,
    sampleCount,
    correctFields,
    totalFields,
    fieldAccuracyPct,
    byField: finalized,
    totalReviewSeconds,
    batchReviewMinutes,
    avgReviewSecondsPerScreenshot,
    reviewTimeSource,
    coldStartSeconds:
      args.adapter.coldStartSeconds === undefined
        ? undefined
        : round2(args.adapter.coldStartSeconds),
    compressedModelWeightMb: round2(args.adapter.compressedModelWeightMb),
    cpuOnly: args.adapter.cpuOnly,
    totalCpuMs: round2(totalCpuMs),
    avgCpuSecondsPerScreenshot,
    p95CpuSecondsPerScreenshot,
    maxCpuSecondsPerScreenshot,
    lowConfidenceTotal,
    missingOfficerCount,
    extraOfficerCount,
    unmatchedOfficerCount,
    mismatches: allMismatches,
    sampleResults,
    criteria,
    verdict,
    unmetCriteria,
  };
}

export async function runOcrBenchmarkSuite(args: {
  manifest: OcrBenchmarkManifest;
  screenshotDir: string;
  adapters: readonly OcrExtractorAdapter[];
  database: OfficerDatabase;
  repoRoot?: string;
  confidenceThreshold?: number;
  now?: () => Date;
  requireFilesOnDisk?: boolean;
  git?: GitGuardrailRunner;
}): Promise<OcrBenchmarkSuiteReport> {
  if (args.adapters.length === 0) {
    throw new OcrBenchmarkError("At least one OCR/vision extractor adapter must be configured.");
  }

  const parsedManifest = OcrBenchmarkManifestSchema.parse(args.manifest);
  const confidenceThreshold =
    args.confidenceThreshold ?? OCR_POC_ACCEPTANCE_BAR.defaultConfidenceThreshold;

  await assertScreenshotDirectorySafe({
    screenshotDir: args.screenshotDir,
    repoRoot: args.repoRoot,
    sampleFiles: parsedManifest.samples.map((s) => s.screenshotFile),
    requireFilesOnDisk: parsedManifest.datasetKind === "real-screenshots",
    git: args.git,
  });

  const adapterResults: AdapterBenchmarkResult[] = [];
  for (const adapter of args.adapters) {
    const result = await evaluateOcrAdapter({
      manifest: parsedManifest,
      screenshotDir: args.screenshotDir,
      adapter,
      database: args.database,
      confidenceThreshold,
    });
    adapterResults.push(result);
  }

  let overallVerdict: BenchmarkVerdict;
  let recommendedAdapterId: string | null = null;

  if (parsedManifest.datasetKind !== "real-screenshots") {
    overallVerdict = "DRY_RUN_ONLY";
  } else {
    const passing = adapterResults.filter((r) => r.verdict === "PASS");
    if (passing.length > 0) {
      overallVerdict = "PASS";
      passing.sort((a, b) => {
        if (b.fieldAccuracyPct !== a.fieldAccuracyPct) {
          return b.fieldAccuracyPct - a.fieldAccuracyPct;
        }
        if (a.avgCpuSecondsPerScreenshot !== b.avgCpuSecondsPerScreenshot) {
          return a.avgCpuSecondsPerScreenshot - b.avgCpuSecondsPerScreenshot;
        }
        return a.compressedModelWeightMb - b.compressedModelWeightMb;
      });
      recommendedAdapterId = passing[0]!.adapterId;
    } else {
      overallVerdict = "FAIL";
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: (args.now ?? (() => new Date()))().toISOString(),
    datasetKind: parsedManifest.datasetKind,
    device: parsedManifest.device,
    sampleCount: parsedManifest.samples.length,
    confidenceThreshold,
    overallVerdict,
    recommendedAdapterId,
    adapters: adapterResults,
  };
}

// ── Built-in Adapters ────────────────────────────────────────────────

export function createJsonPredictionsAdapter(
  predictionsFile: OcrPredictionsFile,
): OcrExtractorAdapter {
  const validated = OcrPredictionsFileSchema.parse(predictionsFile);
  const bySampleId = new Map<string, OcrSamplePrediction>(
    validated.predictions.map((p) => [p.sampleId, p]),
  );

  return {
    id: validated.adapterId,
    label: validated.label,
    strategy: validated.strategy,
    compressedModelWeightMb: validated.compressedModelWeightMb,
    cpuOnly: validated.cpuOnly,
    runtimeDescription: validated.runtimeDescription,
    coldStartSeconds: validated.coldStartSeconds,
    batchReviewSeconds: validated.batchReviewSeconds,
    async extract({ sample }): Promise<OcrExtractionOutput> {
      const pred = bySampleId.get(sample.id);
      if (!pred) {
        throw new OcrBenchmarkError(
          `Adapter '${validated.adapterId}' predictions file is missing sampleId '${sample.id}'.`,
        );
      }
      return {
        officers: pred.officers,
        elapsedMs: pred.elapsedMs,
        reviewSeconds: pred.reviewSeconds,
        warnings: pred.warnings,
      };
    },
  };
}

export async function loadJsonPredictionsAdapter(filePath: string): Promise<OcrExtractorAdapter> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    throw new OcrBenchmarkError(
      `Could not read predictions file '${filePath}': ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OcrBenchmarkError(
      `Malformed JSON in predictions file '${filePath}': ${(err as Error).message}`,
    );
  }
  const validated = OcrPredictionsFileSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "(root)";
    throw new OcrBenchmarkError(
      `Invalid predictions file '${filePath}' at ${where}: ${issue?.message ?? validated.error.message}`,
    );
  }
  return createJsonPredictionsAdapter(validated.data);
}

export async function loadBenchmarkManifest(filePath: string): Promise<OcrBenchmarkManifest> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    throw new OcrBenchmarkError(
      `Could not read benchmark manifest '${filePath}': ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OcrBenchmarkError(
      `Malformed JSON in benchmark manifest '${filePath}': ${(err as Error).message}`,
    );
  }
  const validated = OcrBenchmarkManifestSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "(root)";
    throw new OcrBenchmarkError(
      `Invalid benchmark manifest '${filePath}' at ${where}: ${issue?.message ?? validated.error.message}`,
    );
  }
  return validated.data;
}

export interface CommandExtractorConfig {
  id: string;
  label: string;
  strategy: OcrStrategy;
  command: string;
  args?: readonly string[];
  compressedModelWeightMb: number;
  cpuOnly?: boolean;
  runtimeDescription: string;
  coldStartSeconds?: number;
  timeoutMs?: number;
  batchReviewSeconds?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  signalSource?: {
    on: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
    off: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
  };
  timeoutScheduler?: (callback: () => void, timeoutMs: number) => NodeJS.Timeout;
}

function terminateExtractorProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const args = ["/PID", String(pid), "/T", "/F"];
    const result = spawnSync("taskkill", args, {
      encoding: "utf8",
      stdio: "ignore",
      timeout: 1_000,
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return;
    child.kill(signal);
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

interface PosixProcessGroupMember {
  pid: number;
  parentPid: number;
  state: string;
}

async function readPosixProcessGroup(
  groupId: number,
): Promise<PosixProcessGroupMember[] | undefined> {
  if (process.platform === "win32") return undefined;
  let entries;
  try {
    entries = await fs.readdir("/proc", { withFileTypes: true });
  } catch {
    return undefined;
  }

  const members: PosixProcessGroupMember[] = [];
  await Promise.all(entries
    .filter((entry) => entry.isDirectory() && /^\d+$/u.test(entry.name))
    .map(async (entry) => {
      try {
        const stat = await fs.readFile(path.posix.join("/proc", entry.name, "stat"), "utf8");
        const closeParenthesis = stat.lastIndexOf(")");
        if (closeParenthesis < 0) return;
        const fields = stat.slice(closeParenthesis + 1).trim().split(/\s+/u);
        const state = fields[0];
        const parentPid = Number(fields[1]);
        const processGroupId = Number(fields[2]);
        if (
          state &&
          Number.isSafeInteger(parentPid) &&
          processGroupId === groupId
        ) {
          members.push({
            pid: Number(entry.name),
            parentPid,
            state,
          });
        }
      } catch {
        // The process exited between listing /proc and reading its stat file.
      }
    }));
  return members;
}

function sortPosixDescendantsLeavesFirst(
  members: PosixProcessGroupMember[],
  rootPid: number,
): PosixProcessGroupMember[] {
  const byPid = new Map(members.map((member) => [member.pid, member]));
  const depth = (member: PosixProcessGroupMember): number => {
    let current = member;
    let result = 0;
    const seen = new Set<number>();
    while (current.parentPid !== rootPid && byPid.has(current.parentPid)) {
      if (seen.has(current.pid)) break;
      seen.add(current.pid);
      current = byPid.get(current.parentPid)!;
      result++;
    }
    return result;
  };
  return members
    .filter((member) => member.pid !== rootPid)
    .sort((left, right) =>
      depth(right) - depth(left) ||
      right.pid - left.pid
    );
}

async function waitForPosixPidsToExit(
  processIds: readonly number[],
  timeoutMs: number,
): Promise<boolean> {
  if (processIds.length === 0) return true;
  const deadline = Date.now() + timeoutMs;
  do {
    let anyPresent = false;
    for (const processId of processIds) {
      try {
        const stat = await fs.readFile(
          path.posix.join("/proc", String(processId), "stat"),
          "utf8",
        );
        const closeParenthesis = stat.lastIndexOf(")");
        const state = closeParenthesis < 0
          ? undefined
          : stat.slice(closeParenthesis + 1).trim().split(/\s+/u)[0];
        if (state === "Z") continue;
        anyPresent = true;
        break;
      } catch {
        try {
          process.kill(processId, 0);
          anyPresent = true;
          break;
        } catch {
          // Reaped or exited, or its process ID is no longer in use.
        }
      }
    }
    if (!anyPresent) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  return false;
}

async function signalExtractorProcessTree(
  child: ChildProcess,
  signal: "SIGINT" | "SIGTERM",
): Promise<void> {
  const rootPid = child.pid;
  if (rootPid === undefined) return;
  const members = await readPosixProcessGroup(rootPid);
  if (members === undefined) {
    terminateExtractorProcess(child, signal);
    return;
  }

  const descendants = sortPosixDescendantsLeavesFirst(members, rootPid);
  for (const member of descendants) {
    try {
      process.kill(member.pid, signal);
    } catch {
      // The descendant exited before the signal was delivered.
    }
  }
  if (descendants.length > 0) {
    await waitForPosixPidsToExit(
      descendants.map((member) => member.pid),
      100,
    );
  }
  terminateExtractorProcess(child, signal);
}

async function forceTerminateExtractorProcessTree(
  child: ChildProcess,
): Promise<void> {
  const rootPid = child.pid;
  if (rootPid === undefined) return;
  if (process.platform === "win32") {
    terminateExtractorProcess(child, "SIGKILL");
    return;
  }

  const members = await readPosixProcessGroup(rootPid);
  if (members === undefined) {
    terminateExtractorProcess(child, "SIGKILL");
    await waitForPosixPidsToExit([rootPid], 500);
    return;
  }

  const descendants = sortPosixDescendantsLeavesFirst(members, rootPid);
  const deadline = Date.now() + 2_000;
  for (const member of descendants) {
    try {
      process.kill(member.pid, "SIGKILL");
    } catch {
      // The descendant exited before the kill was delivered.
    }
    const remaining = Math.max(0, Math.min(250, deadline - Date.now()));
    await waitForPosixPidsToExit([member.pid], remaining);
  }

  terminateExtractorProcess(child, "SIGKILL");
  const remaining = Math.max(0, deadline - Date.now());
  await waitForPosixPidsToExit(
    [rootPid, ...descendants.map((member) => member.pid)],
    remaining,
  );
  const survivingGroup = await readPosixProcessGroup(rootPid);
  if (survivingGroup && survivingGroup.some((member) => member.pid === rootPid)) {
    terminateExtractorProcess(child, "SIGKILL");
  } else if (survivingGroup && survivingGroup.length > 0) {
    for (const member of survivingGroup) {
      try {
        process.kill(member.pid, "SIGKILL");
      } catch {
        // The process exited before the final group cleanup signal.
      }
    }
  }
}

/**
 * Spawns a local CPU-only extractor command for each screenshot.
 * Passes the screenshot path via the `STFC_OCR_SCREENSHOT_PATH` env var and
 * as the final CLI argument, and parses stdout as `{ officers: [...], reviewSeconds?, warnings? }`.
 */
export function createCommandExtractorAdapter(
  config: CommandExtractorConfig,
): OcrExtractorAdapter {
  const timeoutMs = config.timeoutMs ?? 60_000;
  return {
    id: config.id,
    label: config.label,
    strategy: config.strategy,
    compressedModelWeightMb: config.compressedModelWeightMb,
    cpuOnly: config.cpuOnly === true,
    runtimeDescription: config.runtimeDescription,
    coldStartSeconds: config.coldStartSeconds,
    batchReviewSeconds: config.batchReviewSeconds,
    async extract({ sample, screenshotPath }): Promise<OcrExtractionOutput> {
      if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(config.command)) {
        throw new OcrBenchmarkError(
          `Adapter '${config.id}' cannot use batch command '${config.command}'; configure an executable wrapper so screenshot arguments are passed without shell interpolation.`,
        );
      }
      const now = config.now ?? (() => performance.now());
      const start = now();
      const childArgs = [...(config.args ?? []), screenshotPath];

      const { stdout, stderr, exitCode, timedOut, cancelledSignal } = await new Promise<{
        stdout: string;
        stderr: string;
        exitCode: number | null;
        timedOut: boolean;
        cancelledSignal?: "SIGINT" | "SIGTERM";
      }>((resolve, reject) => {
        const child = spawn(config.command, childArgs, {
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            ...config.env,
            STFC_OCR_SCREENSHOT_PATH: screenshotPath,
            STFC_OCR_SAMPLE_ID: sample.id,
            STFC_OCR_STRATEGY: config.strategy,
          },
        });

        let out = "";
        let err = "";
        let didTimeout = false;
        let settled = false;
        let forceTimer: NodeJS.Timeout | undefined;
        let cancelledSignal: "SIGINT" | "SIGTERM" | undefined;
        let forceTermination: Promise<void> | undefined;
        const signalSource = config.signalSource ?? process;
        const ensureForceTermination = (): Promise<void> => {
          forceTermination ??= forceTerminateExtractorProcessTree(child);
          return forceTermination;
        };
        const scheduleCancellation = (signal: "SIGINT" | "SIGTERM"): void => {
          cancelledSignal ??= signal;
          void signalExtractorProcessTree(child, signal);
          if (forceTimer) return;
          forceTimer = setTimeout(() => {
            void ensureForceTermination().then(() => {
              child.stdout.destroy();
              child.stderr.destroy();
              settle({
                stdout: out,
                stderr: err,
                exitCode: null,
                timedOut: false,
                cancelledSignal,
              });
            });
          }, 500);
        };
        const onSigint = (): void => {
          scheduleCancellation("SIGINT");
        };
        const onSigterm = (): void => {
          scheduleCancellation("SIGTERM");
        };
        const removeSignalHandlers = (): void => {
          signalSource.off("SIGINT", onSigint);
          signalSource.off("SIGTERM", onSigterm);
        };

        const settle = (
          result:
            | {
                stdout: string;
                stderr: string;
                exitCode: number | null;
                timedOut: boolean;
                cancelledSignal?: "SIGINT" | "SIGTERM";
              }
            | OcrBenchmarkError,
        ): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (forceTimer) clearTimeout(forceTimer);
          removeSignalHandlers();
          if (result instanceof OcrBenchmarkError) {
            reject(result);
          } else {
            resolve(result);
          }
        };

        const scheduleTimeout = config.timeoutScheduler ?? setTimeout;
        const timer = scheduleTimeout(() => {
          didTimeout = true;
          void ensureForceTermination().then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            settle({
              stdout: out,
              stderr: err,
              exitCode: null,
              timedOut: true,
              cancelledSignal,
            });
          });
        }, timeoutMs);

        signalSource.on("SIGINT", onSigint);
        signalSource.on("SIGTERM", onSigterm);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          out += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          err += chunk;
        });
        child.on("error", (spawnErr) => {
          settle(
            new OcrBenchmarkError(
              `Adapter '${config.id}' failed to spawn '${config.command}': ${spawnErr.message}`,
            ),
          );
        });
        child.on("close", (code) => {
          if (cancelledSignal || didTimeout) {
            void ensureForceTermination().then(() => {
              settle({
                stdout: out,
                stderr: err,
                exitCode: code,
                timedOut: didTimeout,
                cancelledSignal,
              });
            });
            return;
          }
          settle({
            stdout: out,
            stderr: err,
            exitCode: code,
            timedOut: didTimeout,
            cancelledSignal,
          });
        });
      });

      const elapsedMs = now() - start;
      if (cancelledSignal) {
        throw new OcrBenchmarkCancelledError(cancelledSignal);
      }
      if (timedOut) {
        throw new OcrBenchmarkError(
          `Adapter '${config.id}' timed out after ${timeoutMs}ms on sample '${sample.id}'.`,
        );
      }
      if (exitCode !== 0) {
        throw new OcrBenchmarkError(
          `Adapter '${config.id}' exited with code ${exitCode} on sample '${sample.id}': ${stderr.trim() || "(no stderr)"}`,
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stdout);
      } catch (err) {
        throw new OcrBenchmarkError(
          `Adapter '${config.id}' emitted invalid JSON on sample '${sample.id}': ${(err as Error).message}`,
        );
      }

      const validated = CommandOutputSchema.safeParse(parsedJson);
      if (!validated.success) {
        const issue = validated.error.issues[0];
        throw new OcrBenchmarkError(
          `Adapter '${config.id}' emitted malformed extraction payload on sample '${sample.id}': ${issue?.message ?? validated.error.message}`,
        );
      }

      return {
        officers: validated.data.officers,
        elapsedMs,
        reviewSeconds: validated.data.reviewSeconds,
        warnings: validated.data.warnings,
      };
    },
  };
}

// ── Synthetic Dry-Run Fixture & Starter Template ─────────────────────

/**
 * Deterministic in-memory dry-run bundle for verifying the harness, scorer,
 * and report template end-to-end without any real screenshots or model downloads.
 *
 * Tagged `datasetKind: "synthetic-dry-run"` so it can NEVER produce a #85 PASS.
 */
export function createSyntheticDryRunBundle(): {
  manifest: OcrBenchmarkManifest;
  adapters: OcrExtractorAdapter[];
} {
  const manifest: OcrBenchmarkManifest = {
    schemaVersion: 1,
    datasetKind: "synthetic-dry-run",
    device: "SYNTHETIC DRY-RUN FIXTURE (not real iPhone gameplay screenshots)",
    capturedAt: "2026-01-01T00:00:00.000Z",
    notes: "Dry-run smoke fixture only. Cannot satisfy issue #85 acceptance gate.",
    samples: [
      {
        id: "dry-run-01",
        screenshotFile: "dry-run-01.png",
        screenType: "officers-grid",
        groundTruth: [
          { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
          { id: "spock", owned: true, level: 40, rank: 4, promotions: 3 },
          { id: "t-pring", owned: true, level: 30, rank: 5, promotions: 4 },
        ],
      },
      {
        id: "dry-run-02",
        screenshotFile: "dry-run-02.png",
        screenType: "officers-grid",
        groundTruth: [
          { id: "pike", owned: true, level: 35, rank: 3, promotions: 2 },
          { id: "moreau", owned: true, level: 30, rank: 3, promotions: 2 },
          { id: "chen", owned: true, level: 30, rank: 5, promotions: 4 },
        ],
      },
      {
        id: "dry-run-03",
        screenshotFile: "dry-run-03.png",
        screenType: "officers-grid",
        groundTruth: [
          { id: "khan", owned: true, level: 20, rank: 4, promotions: 3 },
          { id: "stonn", owned: true, level: 30, rank: 5, promotions: 4 },
          { id: "byr-chkelrer", owned: true, level: 10, rank: 2, promotions: 1 },
        ],
      },
    ],
  };

  const cropOcr = createJsonPredictionsAdapter({
    schemaVersion: 1,
    adapterId: "crop-ocr-dry-run",
    label: "Crop OCR (synthetic dry-run)",
    strategy: "crop-ocr",
    compressedModelWeightMb: 42,
    cpuOnly: true,
    runtimeDescription: "crop-grid + template-pips + local-ocr (dry-run simulation)",
    coldStartSeconds: 8,
    predictions: [
      {
        sampleId: "dry-run-01",
        elapsedMs: 1450,
        reviewSeconds: 20,
        officers: [
          { name: "KIRK", owned: true, level: 45, rank: 4, promotions: 3, confidence: { name: 0.98, level: 0.96, rank: 0.99 } },
          { name: "SPOCK", owned: true, level: 40, rank: 4, promotions: 3, confidence: { name: 0.99, level: 0.95, rank: 0.99 } },
          // Typical OCR dropped apostrophe + digit confusion (30 -> 38)
          { name: "TPRING", owned: true, level: 38, rank: 5, promotions: 4, confidence: { name: 0.72, level: 0.68, rank: 0.97 } },
        ],
      },
      {
        sampleId: "dry-run-02",
        elapsedMs: 1380,
        reviewSeconds: 18,
        officers: [
          { name: "PIKE", owned: true, level: 35, rank: 3, promotions: 2, confidence: { name: 0.97, level: 0.95, rank: 0.98 } },
          { name: "MOREAU", owned: true, level: 30, rank: 3, promotions: 2, confidence: { name: 0.95, level: 0.94, rank: 0.98 } },
          { name: "CHEN", owned: true, level: 30, rank: 4, promotions: 3, confidence: { name: 0.96, level: 0.93, rank: 0.74 } },
        ],
      },
      {
        sampleId: "dry-run-03",
        elapsedMs: 1410,
        reviewSeconds: 16,
        officers: [
          { name: "KHAN", owned: true, level: 20, rank: 4, promotions: 3, confidence: { name: 0.98, level: 0.95, rank: 0.97 } },
          { name: "STONN", owned: true, level: 30, rank: 5, promotions: 4, confidence: { name: 0.97, level: 0.94, rank: 0.99 } },
          { name: "BYR CHKELRER", owned: true, level: 10, rank: 2, promotions: 1, confidence: { name: 0.89, level: 0.92, rank: 0.96 } },
        ],
      },
    ],
  });

  const multimodalVision = createJsonPredictionsAdapter({
    schemaVersion: 1,
    adapterId: "multimodal-vision-dry-run",
    label: "Multimodal Vision (synthetic dry-run)",
    strategy: "multimodal-vision",
    compressedModelWeightMb: 380,
    cpuOnly: true,
    runtimeDescription: "local CPU multimodal-vision model (dry-run simulation)",
    coldStartSeconds: 24,
    predictions: [
      {
        sampleId: "dry-run-01",
        elapsedMs: 8400,
        reviewSeconds: 10,
        officers: [
          { name: "KIRK", owned: true, level: 45, rank: 4, promotions: 3, confidence: { name: 0.99, level: 0.98, rank: 0.99 } },
          { name: "SPOCK", owned: true, level: 40, rank: 4, promotions: 3, confidence: { name: 0.99, level: 0.99, rank: 0.99 } },
          { name: "T’PRING", owned: true, level: 30, rank: 5, promotions: 4, confidence: { name: 0.97, level: 0.96, rank: 0.99 } },
        ],
      },
      {
        sampleId: "dry-run-02",
        elapsedMs: 8150,
        reviewSeconds: 9,
        officers: [
          { name: "PIKE", owned: true, level: 35, rank: 3, promotions: 2, confidence: { name: 0.99, level: 0.98, rank: 0.99 } },
          { name: "MOREAU", owned: true, level: 30, rank: 3, promotions: 2, confidence: { name: 0.98, level: 0.97, rank: 0.99 } },
          { name: "CHEN", owned: true, level: 30, rank: 5, promotions: 4, confidence: { name: 0.99, level: 0.98, rank: 0.98 } },
        ],
      },
      {
        sampleId: "dry-run-03",
        elapsedMs: 8620,
        reviewSeconds: 11,
        officers: [
          { name: "KHAN", owned: true, level: 20, rank: 4, promotions: 3, confidence: { name: 0.99, level: 0.98, rank: 0.99 } },
          { name: "STONN", owned: true, level: 30, rank: 5, promotions: 4, confidence: { name: 0.98, level: 0.98, rank: 0.99 } },
          { name: "BYR CHKELRER", owned: true, level: 10, rank: 2, promotions: 1, confidence: { name: 0.96, level: 0.95, rank: 0.97 } },
        ],
      },
    ],
  });

  return { manifest, adapters: [cropOcr, multimodalVision] };
}

export function createStarterManifestTemplate(sampleCount = 20): OcrBenchmarkManifest {
  const count = Math.max(1, sampleCount);
  const samples: OcrBenchmarkSample[] = [];
  for (let i = 1; i <= count; i++) {
    const padded = String(i).padStart(2, "0");
    samples.push({
      id: `shot-${padded}`,
      screenshotFile: `shot-${padded}.png`,
      screenType: "officers-grid",
      groundTruth: [
        {
          id: "kirk",
          owned: true,
          level: 1,
          rank: 1,
          promotions: 0,
        },
      ],
    });
  }
  return {
    schemaVersion: 1,
    datasetKind: "real-screenshots",
    device: "iPhone (replace with model/iOS resolution, e.g. 2000x921 OFFICERS 6x2 grid)",
    capturedAt: new Date().toISOString(),
    notes:
      "Replace placeholder groundTruth entries with the exact officers visible on each operator-provided iPhone screenshot. Keep this directory gitignored and never commit raw screenshots.",
    samples,
  };
}

// ── Copy-ready Issue #85 Markdown Report Formatter ───────────────────

function formatCheck(passed: boolean): string {
  return passed ? "PASS" : "FAIL";
}

function escapeCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

export function formatIssue85MarkdownReport(report: OcrBenchmarkSuiteReport): string {
  const lines: string[] = [];

  lines.push("## Issue #85 OCR Benchmark Report (Multimodal Vision vs. Crop OCR)");
  lines.push("");

  if (report.overallVerdict === "DRY_RUN_ONLY") {
    lines.push(
      "> ⚠️ **DRY-RUN / SYNTHETIC FIXTURE ONLY — DOES NOT SATISFY ISSUE #85 ACCEPTANCE GATE.**",
    );
    lines.push(
      `> Real gameplay acceptance requires at least **${OCR_POC_ACCEPTANCE_BAR.minSampleCount} operator-provided iPhone screenshots** in a gitignored local directory (e.g. \`data/crew/poc-screenshots/\`) with \`datasetKind: "real-screenshots"\`.`,
    );
  } else if (report.overallVerdict === "PASS") {
    lines.push(
      `> ✅ **POC VERDICT: PASS** — Recommended adapter: \`${report.recommendedAdapterId}\` (${report.sampleCount} real screenshots evaluated).`,
    );
  } else {
    lines.push(
      `> ❌ **POC VERDICT: FAIL** — No adapter satisfied every issue #85 acceptance criterion on ${report.sampleCount} real screenshots.`,
    );
  }

  lines.push("");
  lines.push(`- **Dataset kind:** \`${report.datasetKind}\``);
  if (report.device) {
    lines.push(`- **Device / capture profile:** ${report.device}`);
  }
  lines.push(`- **Sample screenshots:** ${report.sampleCount} (bar: >= ${OCR_POC_ACCEPTANCE_BAR.minSampleCount})`);
  lines.push(`- **Generated at:** \`${report.generatedAt}\``);
  lines.push(`- **Low-confidence threshold:** \`${report.confidenceThreshold}\``);
  lines.push("");

  lines.push("### Acceptance Bar Comparison");
  lines.push("");
  lines.push(
    `| Adapter | Strategy | Samples (>=${OCR_POC_ACCEPTANCE_BAR.minSampleCount}) | Cold Start (<=${OCR_POC_ACCEPTANCE_BAR.maxColdStartSeconds}s) | Field Accuracy (>=${OCR_POC_ACCEPTANCE_BAR.minFieldAccuracyPct}%) | Batch Review (<${OCR_POC_ACCEPTANCE_BAR.maxBatchReviewMinutes} min) | Per-Shot Review | Model Weight (<=${OCR_POC_ACCEPTANCE_BAR.maxModelWeightMb} MB) | CPU Time avg / max (<=${OCR_POC_ACCEPTANCE_BAR.maxCpuSecondsPerScreenshot}s) | Verdict |`,
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|");

  for (const adapter of report.adapters) {
    const accuracyCell = `${adapter.fieldAccuracyPct.toFixed(2)}% (${adapter.correctFields}/${adapter.totalFields}) [${formatCheck(adapter.criteria.fieldAccuracy)}]`;
    const reviewCell = `${adapter.batchReviewMinutes.toFixed(2)} min (${adapter.totalReviewSeconds.toFixed(1)}s, ${adapter.reviewTimeSource}) [${formatCheck(adapter.criteria.batchReviewTime)}]`;
    const perShotReviewCell = `${adapter.avgReviewSecondsPerScreenshot.toFixed(1)}s/shot`;
    const coldStartCell =
      adapter.coldStartSeconds === undefined
        ? `missing [${formatCheck(adapter.criteria.coldStart)}]`
        : `${adapter.coldStartSeconds.toFixed(2)}s [${formatCheck(adapter.criteria.coldStart)}]`;
    const weightCell = `${adapter.compressedModelWeightMb.toFixed(1)} MB [${formatCheck(adapter.criteria.modelWeight)}]`;
    const cpuCell = `${adapter.avgCpuSecondsPerScreenshot.toFixed(2)}s / ${adapter.maxCpuSecondsPerScreenshot.toFixed(2)}s (p95 ${adapter.p95CpuSecondsPerScreenshot.toFixed(2)}s) [${formatCheck(adapter.criteria.cpuTimePerScreenshot)}, CPU-only ${formatCheck(adapter.criteria.cpuOnly)}]`;
    const samplesCell = `${adapter.sampleCount} [${formatCheck(adapter.criteria.minSamples)}]`;

    lines.push(
      `| ${escapeCell(adapter.label)} (\`${escapeCell(adapter.adapterId)}\`) | \`${adapter.strategy}\` | ${samplesCell} | ${coldStartCell} | ${accuracyCell} | ${reviewCell} | ${perShotReviewCell} | ${weightCell} | ${cpuCell} | **${adapter.verdict}** |`,
    );
  }

  lines.push("");
  lines.push("### Per-Field Accuracy Breakdown");
  lines.push("");
  const includeOwnedColumn = report.adapters.some((a) => a.byField.owned.total > 0);
  if (includeOwnedColumn) {
    lines.push(
      "| Adapter | `officerId` | `owned` | `level` | `rank` | `promotions` | Missing / Extra / Unmatched | Low-Confidence Flags |",
    );
    lines.push("|---|---|---|---|---|---|---|---|");
  } else {
    lines.push(
      "| Adapter | `officerId` | `level` | `rank` | `promotions` | Missing / Extra / Unmatched | Low-Confidence Flags |",
    );
    lines.push("|---|---|---|---|---|---|---|");
  }

  for (const adapter of report.adapters) {
    const fmtBucket = (b: FieldAccuracyBucket) =>
      b.total === 0 ? "n/a" : `${b.accuracyPct.toFixed(2)}% (${b.correct}/${b.total})`;
    const ownedSegment = includeOwnedColumn ? ` ${fmtBucket(adapter.byField.owned)} |` : "";
    lines.push(
      `| \`${escapeCell(adapter.adapterId)}\` | ${fmtBucket(adapter.byField.officerId)} |${ownedSegment} ${fmtBucket(adapter.byField.level)} | ${fmtBucket(adapter.byField.rank)} | ${fmtBucket(adapter.byField.promotions)} | ${adapter.missingOfficerCount} / ${adapter.extraOfficerCount} / ${adapter.unmatchedOfficerCount} | ${adapter.lowConfidenceTotal} |`,
    );
  }

  for (const adapter of report.adapters) {
    lines.push("");
    lines.push(`### Adapter Details: ${adapter.label} (\`${adapter.adapterId}\`)`);
    lines.push("");
    lines.push(`- **Runtime:** ${adapter.runtimeDescription}`);
    lines.push(`- **Verdict:** **${adapter.verdict}**`);

    if (adapter.unmetCriteria.length > 0) {
      lines.push("- **Unmet criteria:**");
      for (const reason of adapter.unmetCriteria) {
        lines.push(`  - ${reason}`);
      }
    } else {
      lines.push("- **Unmet criteria:** none");
    }

    if (adapter.mismatches.length > 0) {
      const preview = adapter.mismatches.slice(0, 10);
      lines.push(
        `- **Sample field mismatches (${adapter.mismatches.length} total, showing first ${preview.length}):**`,
      );
      for (const m of preview) {
        const confSuffix =
          m.confidence !== undefined ? ` (conf=${m.confidence.toFixed(2)})` : "";
        lines.push(
          `  - \`${m.sampleId}\` / \`${m.officerId}\`.\`${m.field}\`: expected \`${String(m.expected)}\`, got \`${String(m.actual)}\`${confSuffix}`,
        );
      }
    } else {
      lines.push("- **Field mismatches:** 0");
    }
  }

  lines.push("");
  lines.push(
    "_Privacy note: raw gameplay screenshots remain local/gitignored and are never committed or attached to this report._",
  );
  lines.push("");

  return lines.join("\n");
}
