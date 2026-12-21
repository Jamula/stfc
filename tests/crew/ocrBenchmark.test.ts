import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadOfficerDatabase, type OfficerDatabase } from "../../src/crew/database.ts";
import {
  assertScreenshotDirectorySafe,
  createCommandExtractorAdapter,
  createJsonPredictionsAdapter,
  createSyntheticDryRunBundle,
  findTrackedScreenshotViolations,
  formatIssue85MarkdownReport,
  OCR_POC_ACCEPTANCE_BAR,
  OcrBenchmarkError,
  OcrBenchmarkCancelledError,
  OcrBenchmarkManifestSchema,
  runOcrBenchmarkSuite,
  scoreScreenshotSample,
  ScreenshotGuardrailError,
  type GitGuardrailRunner,
  type OcrBenchmarkManifest,
  type OcrBenchmarkSample,
  type OcrPredictionsFile,
} from "../../src/crew/ocrBenchmark.ts";
import { runOcrBenchmarkCli } from "../../scripts/ocr-benchmark.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function spawnEnvWithoutV8Coverage(): NodeJS.ProcessEnv {
  // Node re-injects NODE_V8_COVERAGE into child_process spawns when it is
  // absent. Native `node script.ts` coverage uses a different source map than
  // tsx and zeroes merged c8 line hits, so point that variable at a discarded
  // directory instead of c8's temp directory.
  const env = { ...process.env };
  env.NODE_V8_COVERAGE = path.join(tmpdir(), "stfc-ocr-discarded-v8-coverage");
  return env;
}

function buildSampleBatch(
  count: number,
  datasetKind: "real-screenshots" | "synthetic-dry-run",
): OcrBenchmarkManifest {
  const samples: OcrBenchmarkSample[] = [];
  for (let i = 1; i <= count; i++) {
    const padded = String(i).padStart(2, "0");
    samples.push({
      id: `shot-${padded}`,
      screenshotFile: `shot-${padded}.png`,
      screenType: "officers-grid",
      groundTruth: [
        { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
        { id: "spock", owned: true, level: 40, rank: 4, promotions: 3 },
        { id: "t-pring", owned: true, level: 30, rank: 5, promotions: 4 },
      ],
    });
  }
  return {
    schemaVersion: 1,
    datasetKind,
    device: "iPhone 15 Pro (2000x921 OFFICERS 6x2 grid)",
    capturedAt: "2026-12-06T00:00:00.000Z",
    samples,
  };
}

function buildPerfectPredictions(
  manifest: OcrBenchmarkManifest,
  overrides: Partial<OcrPredictionsFile> & {
    perShotElapsedMs?: number;
    perShotReviewSeconds?: number;
  } = {},
): OcrPredictionsFile {
  const perShotElapsedMs = overrides.perShotElapsedMs ?? 4200;
  const perShotReviewSeconds = overrides.perShotReviewSeconds;
  return {
    schemaVersion: 1,
    adapterId: overrides.adapterId ?? "vision-v1",
    label: overrides.label ?? "Multimodal Vision",
    strategy: overrides.strategy ?? "multimodal-vision",
    compressedModelWeightMb: overrides.compressedModelWeightMb ?? 350,
    cpuOnly: overrides.cpuOnly ?? true,
    runtimeDescription: overrides.runtimeDescription ?? "local CPU VLM",
    coldStartSeconds:
      "coldStartSeconds" in overrides ? overrides.coldStartSeconds : 12,
    batchReviewSeconds: overrides.batchReviewSeconds,
    predictions:
      overrides.predictions ??
      manifest.samples.map((sample) => ({
        sampleId: sample.id,
        elapsedMs: perShotElapsedMs,
        reviewSeconds: perShotReviewSeconds,
        officers: sample.groundTruth.map((gt) => ({
          id: gt.id,
          owned: gt.owned,
          level: gt.level,
          rank: gt.rank,
          promotions: gt.promotions,
          confidence: { name: 0.99, level: 0.98, rank: 0.99, promotions: 0.99 },
        })),
      })),
  };
}

async function createPlaceholderFiles(dir: string, manifest: OcrBenchmarkManifest): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  for (const sample of manifest.samples) {
    // Minimal non-empty binary placeholder strictly inside an OS temp dir (never in repo).
    await fs.writeFile(
      path.join(dir, sample.screenshotFile),
      Buffer.from(`fake-image-bytes-${sample.id}`),
    );
  }
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for '${filePath}'.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

}

async function waitForProcessExit(processId: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (process.platform !== "win32") {
      try {
        const stat = await fs.readFile(`/proc/${processId}/stat`, "utf8");
        const closeParenthesis = stat.lastIndexOf(")");
        const state = closeParenthesis < 0
          ? undefined
          : stat.slice(closeParenthesis + 1).trim().split(/\s+/u)[0];
        if (state === "Z") return true;
      } catch {
        // Fall back to process.kill below when /proc is unavailable or inaccessible.
      }
    }
    try {
      process.kill(processId, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe("ocrBenchmark — scorer, diff metrics, guardrails, and #85 report (#85)", () => {
  let dbPromise: Promise<OfficerDatabase> | undefined;
  const getDb = () => {
    dbPromise ??= loadOfficerDatabase();
    return dbPromise;
  };

  it("scores iOS card normalization, mismatches, missing/extra/unmatched officers, low confidence, and rosterDiff", async () => {
    const db = await getDb();
    const sample: OcrBenchmarkSample = {
      id: "shot-01",
      screenshotFile: "shot-01.png",
      screenType: "officers-grid",
      groundTruth: [
        { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
        { id: "t-pring", owned: true, level: 30, rank: 5, promotions: 4 },
        { id: "byr-chkelrer", owned: true, level: 10, rank: 2, promotions: 1 },
        { id: "gorkon", owned: false },
      ],
    };

    const perfect = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 1200,
        officers: [
          { name: "KIRK", owned: true, level: 45, rank: 4, promotions: 3 },
          { name: "TPRING", owned: true, level: 30, rank: 5, promotions: 4 },
          { name: "BYR CHKELRER", owned: true, level: 10, rank: 2, promotions: 1 },
          { name: "GORKON", owned: false },
        ],
      },
    });

    // 3 owned * 5 fields + 1 unowned * 2 fields = 17 fields
    assert.equal(perfect.totalFields, 17);
    assert.equal(perfect.correctFields, 17);
    assert.equal(perfect.fieldAccuracyPct, 100);
    assert.deepEqual(perfect.byField.owned, {
      correct: 4,
      total: 4,
      accuracyPct: 100,
    });
    assert.equal(perfect.rosterDiff.changes.length, 0);
    assert.equal(perfect.mismatches.length, 0);

    const duplicateCard = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 1200,
        officers: [
          ...sample.groundTruth,
          { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
        ],
      },
    });
    assert.equal(duplicateCard.correctFields, 17);
    assert.equal(duplicateCard.totalFields, 22);
    assert.deepEqual(duplicateCard.extraOfficers, ["kirk (duplicate)"]);

    // Now introduce: level error on kirk (low confidence), missing byr-chkelrer,
    // hallucinated chen (owned -> 4 penalty fields), unmatched OCR noise ("GARBAGE"),
    // and unowned gorkon misclassified as owned.
    const noisy = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 1800,
        officers: [
          {
            name: "KIRK",
            owned: true,
            level: 48,
            rank: 4,
            promotions: 3,
            confidence: { name: 0.99, level: 0.61, rank: 0.95 },
          },
          { name: "T’PRING", owned: true, level: 30, rank: 5, promotions: 4 },
          { name: "GORKON", owned: true, level: 5, rank: 1, promotions: 0 },
          { name: "CHEN", owned: true, level: 30, rank: 5, promotions: 4 },
          { name: "GARBAGE OCR", owned: true, level: 1, rank: 1, promotions: 0 },
        ],
      },
    });

    assert.deepEqual(noisy.missingOfficers, ["byr-chkelrer"]);
    assert.deepEqual(noisy.extraOfficers, ["chen"]);
    assert.deepEqual(noisy.unmatchedOfficers, ["GARBAGE OCR"]);
    assert.equal(noisy.lowConfidenceCount, 1);
    // Expected 17 fields + 5 hallucinated chen fields + 1 unmatched name = 23 total fields.
    // Correct: kirk (4), t-pring (5), gorkon (id only = 1) => 10/23 = 43.48%.
    assert.equal(noisy.totalFields, 23);
    assert.equal(noisy.correctFields, 10);
    assert.equal(noisy.fieldAccuracyPct, 43.48);
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "kirk" && c.change === "changed"));
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "byr-chkelrer" && c.change === "removed"));
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "chen" && c.change === "added"));

    const repeatedGarbage = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [
          ...sample.groundTruth,
          { name: "GARBAGE OCR", owned: true, level: 1, rank: 1, promotions: 0 },
          { name: "GARBAGE OCR", owned: true, level: 1, rank: 1, promotions: 0 },
        ],
      },
    });
    assert.deepEqual(repeatedGarbage.unmatchedOfficers, ["GARBAGE OCR"]);
    assert.equal(
      repeatedGarbage.mismatches.filter((mismatch) => mismatch.officerId === "GARBAGE OCR").length,
      2,
    );
    assert.equal(repeatedGarbage.totalFields, 19);
  });

  it("rejects unknown ground-truth officer IDs loudly", async () => {
    const db = await getDb();
    assert.throws(
      () =>
        scoreScreenshotSample({
          sample: {
            id: "shot-bad",
            screenshotFile: "shot-bad.png",
            screenType: "officers-grid",
            groundTruth: [
              {
                id: "not-a-real-officer",
                owned: true,
                level: 10,
                rank: 1,
                promotions: 0,
              },
            ],
          },
          database: db,
          output: { elapsedMs: 100, officers: [] },
        }),
      OcrBenchmarkError,
    );
  });

  it("scores omitted prediction fields as missing instead of defaulting them", async () => {
    const db = await getDb();
    const sample: OcrBenchmarkSample = {
      id: "shot-missing-fields",
      screenshotFile: "shot-missing-fields.png",
      screenType: "officers-grid",
      groundTruth: [
        { id: "kirk", owned: true, level: 1, rank: 1, promotions: 0 },
      ],
    };

    const score = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "kirk", owned: true }],
      },
    });

    assert.equal(score.correctFields, 2);
    assert.equal(score.totalFields, 5);
    assert.equal(score.fieldAccuracyPct, 40);
    assert.deepEqual(
      score.mismatches.map((mismatch) => mismatch.field),
      ["level", "rank", "promotions"],
    );
    assert.ok(
      score.rosterDiff.changes.some(
        (change) => change.officer_id === "kirk" && change.change === "removed",
      ),
    );

    assert.throws(
      () =>
        scoreScreenshotSample({
          sample: {
            ...sample,
            groundTruth: [{ id: "kirk", owned: true, level: 1, rank: 1 }],
          },
          database: db,
          output: { elapsedMs: 100, officers: [] },
        }),
      /must explicitly set 'promotions'/,
    );

    const ownershipMismatch = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "kirk", owned: false }],
      },
    });
    assert.equal(ownershipMismatch.correctFields, 1);
    assert.equal(ownershipMismatch.totalFields, 5);
    assert.deepEqual(ownershipMismatch.byField.owned, {
      correct: 0,
      total: 1,
      accuracyPct: 0,
    });
    assert.ok(
      ownershipMismatch.mismatches.some(
        (mismatch) =>
          mismatch.field === "owned" &&
          mismatch.expected === true &&
          mismatch.actual === false,
      ),
    );

    const ownershipOmitted = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "kirk" }],
      },
    });
    assert.equal(ownershipOmitted.correctFields, 1);
    assert.equal(ownershipOmitted.totalFields, 5);
    assert.ok(
      ownershipOmitted.mismatches.some(
        (mismatch) =>
          mismatch.field === "owned" &&
          mismatch.expected === true &&
          mismatch.actual === null,
      ),
    );

    const ownershipUnknown = scoreScreenshotSample({
      sample: {
        id: "shot-missing-owned",
        screenshotFile: "shot-missing-owned.png",
        screenType: "officers-grid",
        groundTruth: [{ id: "gorkon", owned: false }],
      },
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "gorkon" }],
      },
    });
    assert.equal(ownershipUnknown.correctFields, 1);
    assert.equal(ownershipUnknown.totalFields, 2);
    assert.equal(ownershipUnknown.mismatches[0]?.field, "owned");
    assert.equal(ownershipUnknown.mismatches[0]?.actual, null);

    const invalidValues = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "kirk", owned: true, level: 0, rank: 0, promotions: 0 }],
      },
    });
    assert.equal(invalidValues.correctFields, 3);
    assert.equal(invalidValues.mismatches.length, 2);
    assert.ok(
      invalidValues.rosterDiff.changes.some(
        (change) => change.officer_id === "kirk" && change.change === "removed",
      ),
    );
  });

  it("never marks synthetic-dry-run fixtures as PASS even when 20 samples clear every numeric bar", async () => {
    const db = await getDb();
    const manifest = buildSampleBatch(20, "synthetic-dry-run");
    const adapter = createJsonPredictionsAdapter(
      buildPerfectPredictions(manifest, {
        adapterId: "perfect-synthetic",
        batchReviewSeconds: 60,
        compressedModelWeightMb: 100,
        perShotElapsedMs: 1000,
      }),
    );

    const report = await runOcrBenchmarkSuite({
      manifest,
      screenshotDir: tmpdir(),
      adapters: [adapter],
      database: db,
      now: () => new Date("2026-12-06T12:00:00.000Z"),
    });

    assert.equal(report.datasetKind, "synthetic-dry-run");
    assert.equal(report.overallVerdict, "DRY_RUN_ONLY");
    assert.equal(report.recommendedAdapterId, null);
    assert.equal(report.adapters[0]?.verdict, "DRY_RUN_ONLY");
    assert.equal(report.adapters[0]?.criteria.realDataset, false);
    assert.equal(report.adapters[0]?.criteria.minSamples, true);
    assert.equal(report.adapters[0]?.criteria.fieldAccuracy, true);
    assert.equal(report.adapters[0]?.criteria.batchReviewTime, true);
    assert.equal(report.adapters[0]?.criteria.coldStart, true);
    assert.equal(report.adapters[0]?.criteria.modelWeight, true);
    assert.equal(report.adapters[0]?.criteria.cpuOnly, true);
    assert.equal(report.adapters[0]?.criteria.cpuTimePerScreenshot, true);
  });

  it("enforces every issue #85 acceptance boundary on real-screenshot datasets", async () => {
    const db = await getDb();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-bar-"));
    try {
      const manifest20 = buildSampleBatch(20, "real-screenshots");
      await createPlaceholderFiles(dir, manifest20);

      // 1) Passing vision adapter + failing crop adapter (accuracy < 95%).
      const passingVision = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "vision-pass",
          label: "Multimodal Vision",
          strategy: "multimodal-vision",
          compressedModelWeightMb: 500, // exact <= 500 MB boundary
          coldStartSeconds: 120, // exact <= 120s boundary
          batchReviewSeconds: 119, // strictly < 120s (< 2 min)
          perShotElapsedMs: 30_000, // exact <= 30s boundary
        }),
      );

      // Build a crop adapter with 16 mismatched fields out of 300 (284/300 = 94.67% < 95%).
      const lowAccPredictions = buildPerfectPredictions(manifest20, {
        adapterId: "crop-low-acc",
        label: "Crop OCR",
        strategy: "crop-ocr",
        compressedModelWeightMb: 45,
        batchReviewSeconds: 90,
        perShotElapsedMs: 2000,
      });
      for (let i = 0; i < 16; i++) {
        lowAccPredictions.predictions[i]!.officers[0]!.level = 99;
      }

      const passSuite = await runOcrBenchmarkSuite({
        manifest: manifest20,
        screenshotDir: dir,
        adapters: [createJsonPredictionsAdapter(lowAccPredictions), passingVision],
        database: db,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
      });

      assert.equal(passSuite.overallVerdict, "PASS");
      assert.equal(passSuite.recommendedAdapterId, "vision-pass");
      assert.equal(passSuite.adapters[0]?.verdict, "FAIL");
      assert.equal(passSuite.adapters[0]?.criteria.fieldAccuracy, false);
      assert.equal(passSuite.adapters[1]?.verdict, "PASS");
      assert.equal(passSuite.adapters[1]?.criteria.coldStart, true);

      // 2) Boundary failures: review = 120s (not < 2 min), estimated review, weight = 500.1 MB,
      //    single CPU outlier = 30.1s (avg still low), and <20 samples.
      const reviewBoundary = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-review-120s",
          batchReviewSeconds: 120,
        }),
      );
      const estimatedReview = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-review-estimated",
          batchReviewSeconds: undefined,
          perShotReviewSeconds: undefined,
        }),
      );
      const weightOver = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-weight",
          compressedModelWeightMb: 500.1,
          batchReviewSeconds: 60,
        }),
      );
      const cpuOutlierPreds = buildPerfectPredictions(manifest20, {
        adapterId: "fail-cpu-outlier",
        batchReviewSeconds: 60,
        perShotElapsedMs: 1000,
      });
      cpuOutlierPreds.predictions[19]!.elapsedMs = 30_100;
      const nonCpu = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-non-cpu",
          batchReviewSeconds: 60,
          cpuOnly: false,
        }),
      );
      const missingColdStart = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-missing-cold-start",
          batchReviewSeconds: 60,
          coldStartSeconds: undefined,
        }),
      );
      const slowColdStart = createJsonPredictionsAdapter(
        buildPerfectPredictions(manifest20, {
          adapterId: "fail-slow-cold-start",
          batchReviewSeconds: 60,
          coldStartSeconds: 120.001,
        }),
      );

      const failSuite = await runOcrBenchmarkSuite({
        manifest: manifest20,
        screenshotDir: dir,
        adapters: [
          reviewBoundary,
          estimatedReview,
          weightOver,
          createJsonPredictionsAdapter(cpuOutlierPreds),
          nonCpu,
          missingColdStart,
          slowColdStart,
        ],
        database: db,
      });

      assert.equal(failSuite.overallVerdict, "FAIL");
      assert.equal(failSuite.recommendedAdapterId, null);
      assert.equal(failSuite.adapters[0]?.criteria.batchReviewTime, false);
      assert.equal(failSuite.adapters[1]?.reviewTimeSource, "estimated");
      assert.equal(failSuite.adapters[1]?.criteria.batchReviewTime, false);
      assert.equal(failSuite.adapters[2]?.criteria.modelWeight, false);
      assert.equal(failSuite.adapters[3]?.criteria.cpuTimePerScreenshot, false);
      assert.ok(failSuite.adapters[3]!.avgCpuSecondsPerScreenshot < 5);
      assert.equal(failSuite.adapters[4]?.criteria.cpuOnly, false);
      assert.equal(failSuite.adapters[5]?.criteria.coldStart, false);
      assert.equal(failSuite.adapters[5]?.coldStartSeconds, undefined);
      assert.equal(failSuite.adapters[6]?.criteria.coldStart, false);

      // 3) 19 samples fails minSamples gate even if all other metrics are perfect.
      const manifest19 = buildSampleBatch(19, "real-screenshots");
      const tooFew = await runOcrBenchmarkSuite({
        manifest: manifest19,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(
            buildPerfectPredictions(manifest19, {
              adapterId: "only-19-shots",
              batchReviewSeconds: 50,
            }),
          ),
        ],
        database: db,
      });
      assert.equal(tooFew.overallVerdict, "FAIL");
      assert.equal(tooFew.adapters[0]?.criteria.minSamples, false);
      assert.equal(OCR_POC_ACCEPTANCE_BAR.minSampleCount, 20);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not reuse manifest review timings across adapters", async () => {
    const db = await getDb();
    const manifest = buildSampleBatch(20, "synthetic-dry-run");
    const adapter = createJsonPredictionsAdapter(
      buildPerfectPredictions(manifest, {
        adapterId: "missing-adapter-review",
      }),
    );

    const report = await runOcrBenchmarkSuite({
      manifest,
      screenshotDir: tmpdir(),
      adapters: [adapter],
      database: db,
      requireFilesOnDisk: false,
      now: () => new Date("2026-12-06T12:00:00.000Z"),
    });

    assert.equal(report.adapters[0]?.reviewTimeSource, "estimated");
    assert.equal(report.adapters[0]?.criteria.batchReviewTime, false);
    assert.equal(report.adapters[0]?.verdict, "DRY_RUN_ONLY");

    const obsoleteManifest = {
      ...manifest,
      samples: manifest.samples.map((sample) => ({ ...sample })),
    };
    obsoleteManifest.samples[0]!.humanReviewSeconds = 1;
    const obsoleteResult = OcrBenchmarkManifestSchema.safeParse(obsoleteManifest);
    assert.equal(obsoleteResult.success, false);
    if (!obsoleteResult.success) {
      assert.match(
        obsoleteResult.error.message,
        /move the measurement to the adapter's prediction reviewSeconds or batchReviewSeconds/,
      );
    }
  });

  it("blocks non-gitignored repo paths, tracked screenshots, protected folders, and path traversal", async () => {
    const mockGitUnignored: GitGuardrailRunner = {
      checkIgnored: () => false,
      listTrackedFiles: () => [],
    };
    const mockGitTracked: GitGuardrailRunner = {
      checkIgnored: () => true,
      listTrackedFiles: () => ["data/crew/poc-screenshots/leaked.png"],
    };
    const extensionOnlyIgnore: GitGuardrailRunner = {
      checkIgnored: (_repoRoot, relativePath) => relativePath.endsWith(".png"),
      listTrackedFiles: () => [],
    };

    // Protected repo paths must always be blocked.
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "tests", "crew"),
        repoRoot: REPO_ROOT,
        git: { checkIgnored: () => true, listTrackedFiles: () => [] },
      }),
      ScreenshotGuardrailError,
    );
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "data", "crew", "roster"),
        repoRoot: REPO_ROOT,
        git: { checkIgnored: () => true, listTrackedFiles: () => [] },
      }),
      ScreenshotGuardrailError,
    );

    const alternateCheckout = await fs.mkdtemp(
      path.join(tmpdir(), "stfc-ocr-alternate-checkout-"),
    );
    try {
      await fs.mkdir(path.join(alternateCheckout, ".git"));
      const checkedRoots: string[] = [];
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: path.join(
            alternateCheckout,
            "data",
            "crew",
            "poc-screenshots",
          ),
          repoRoot: REPO_ROOT,
          git: {
            checkIgnored(root) {
              checkedRoots.push(root);
              return false;
            },
            listTrackedFiles: () => [],
          },
        }),
        /NOT gitignored/,
      );
      assert.ok(
        checkedRoots.some((root) => path.resolve(root) === path.resolve(alternateCheckout)),
        "the repository containing the requested screenshot directory must be checked",
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: path.join(alternateCheckout, "tests", "screenshots"),
          repoRoot: REPO_ROOT,
          git: { checkIgnored: () => true, listTrackedFiles: () => [] },
        }),
        /protected repository path/,
      );
    } finally {
      await fs.rm(alternateCheckout, { recursive: true, force: true });
    }

    // A child directory whose name begins with ".." is still inside the repo and
    // must not bypass the gitignored-path checks.
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "..screenshots"),
        repoRoot: REPO_ROOT,
        git: mockGitUnignored,
      }),
      ScreenshotGuardrailError,
    );

    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.dirname(REPO_ROOT),
        repoRoot: REPO_ROOT,
        sampleFiles: [
          path.relative(
            path.dirname(REPO_ROOT),
            path.join(REPO_ROOT, "tests", "crew", "outside-root-reference.png"),
          ),
        ],
        requireFilesOnDisk: false,
        git: { checkIgnored: () => true, listTrackedFiles: () => [] },
      }),
      /protected repository path/,
    );

    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "data", "crew", "extension-only-ignore"),
        repoRoot: REPO_ROOT,
        git: extensionOnlyIgnore,
      }),
      /directory is inside the repository but NOT gitignored/,
    );

    // Non-gitignored directory inside repo must be blocked.
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "data", "crew", "unignored-shots"),
        repoRoot: REPO_ROOT,
        git: mockGitUnignored,
      }),
      ScreenshotGuardrailError,
    );

    // Tracked files inside screenshot dir must be blocked.
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: path.join(REPO_ROOT, "data", "crew", "poc-screenshots"),
        repoRoot: REPO_ROOT,
        git: mockGitTracked,
      }),
      ScreenshotGuardrailError,
    );

    // Path traversal & Windows-illegal filenames must be rejected by schema & guardrail.
    assert.throws(
      () =>
        OcrBenchmarkManifestSchema.parse({
          schemaVersion: 1,
          datasetKind: "real-screenshots",
          samples: [
            {
              id: "bad-path",
              screenshotFile: "../secret.png",
              groundTruth: [
                {
                  id: "kirk",
                  owned: true,
                  level: 1,
                  rank: 1,
                  promotions: 0,
                },
              ],
            },
          ],
        }),
      /unsafe screenshotFile/,
    );
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: tmpdir(),
        sampleFiles: ["shot:01.png"],
      }),
      ScreenshotGuardrailError,
    );

    const normalizedManifest = OcrBenchmarkManifestSchema.parse({
      schemaVersion: 1,
      datasetKind: "real-screenshots",
      samples: [
        {
          id: "portable-path",
          screenshotFile: "cards\\shot-01.png",
          groundTruth: [
            {
              id: "kirk",
              owned: true,
              level: 1,
              rank: 1,
              promotions: 0,
            },
          ],
        },
      ],
    });
    assert.equal(normalizedManifest.samples[0]?.screenshotFile, "cards/shot-01.png");

    assert.throws(
      () =>
        OcrBenchmarkManifestSchema.parse({
          schemaVersion: 1,
          datasetKind: "real-screenshots",
          samples: [
            {
              id: "shot-01",
              screenshotFile: "same.png",
              groundTruth: [
                {
                  id: "kirk",
                  owned: true,
                  level: 1,
                  rank: 1,
                  promotions: 0,
                },
              ],
            },
            {
              id: "shot-02",
              screenshotFile: "same.png",
              groundTruth: [
                {
                  id: "spock",
                  owned: true,
                  level: 1,
                  rank: 1,
                  promotions: 0,
                },
              ],
            },
          ],
        }),
      /duplicate screenshotFile/,
    );

    const tempRoot = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-symlink-"));
    try {
      const outsideDir = path.join(tempRoot, "outside");
      const screenshotDir = path.join(tempRoot, "screenshots");
      const protectedRepoAlias = path.join(tempRoot, "protected-repo-alias");
      await fs.mkdir(outsideDir);
      await fs.mkdir(screenshotDir);
      const escapeAlias = path.join(screenshotDir, "escape");
      await fs.symlink(
        outsideDir,
        escapeAlias,
        process.platform === "win32" ? "junction" : "dir",
      );

      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir,
          sampleFiles: ["escape"],
          requireFilesOnDisk: false,
        }),
        /resolves outside directory/,
      );

      const sharedTarget = path.join(screenshotDir, "target");
      const sharedAlias = path.join(screenshotDir, "alias");
      await fs.mkdir(sharedTarget);
      await fs.writeFile(path.join(sharedTarget, "shared.png"), "image");
      await fs.symlink(
        sharedTarget,
        sharedAlias,
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir,
          sampleFiles: ["target/shared.png", "alias/shared.png"],
          requireFilesOnDisk: true,
        }),
        /same file as another manifest sample/,
      );

      const duplicateSource = path.join(screenshotDir, "duplicate-source.png");
      const duplicateCopy = path.join(screenshotDir, "duplicate-copy.png");
      const duplicateHardLink = path.join(screenshotDir, "duplicate-hardlink.png");
      await fs.writeFile(duplicateSource, "same image bytes");
      await fs.copyFile(duplicateSource, duplicateCopy);
      await fs.link(duplicateSource, duplicateHardLink);
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir,
          sampleFiles: ["duplicate-source.png", "duplicate-copy.png"],
          requireFilesOnDisk: true,
        }),
        /duplicates .* byte-for-byte/,
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir,
          sampleFiles: ["duplicate-source.png", "duplicate-hardlink.png"],
          requireFilesOnDisk: true,
        }),
        /duplicates .* byte-for-byte/,
      );

      await fs.symlink(
        path.join(REPO_ROOT, "tests"),
        protectedRepoAlias,
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: protectedRepoAlias,
          repoRoot: REPO_ROOT,
          git: { checkIgnored: () => true, listTrackedFiles: () => [] },
        }),
        /protected repository path/,
      );

      const missingFilesManifest = buildSampleBatch(1, "real-screenshots");
      const missingFilesDir = path.join(tempRoot, "missing-files");
      await fs.mkdir(missingFilesDir);
      await assert.rejects(
        runOcrBenchmarkSuite({
          manifest: missingFilesManifest,
          screenshotDir: missingFilesDir,
          adapters: [
            createJsonPredictionsAdapter(buildPerfectPredictions(missingFilesManifest)),
          ],
          database: await getDb(),
          requireFilesOnDisk: false,
        }),
        /Missing screenshot file/,
      );
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }

    await assert.rejects(
      runOcrBenchmarkSuite({
        manifest: buildSampleBatch(1, "synthetic-dry-run"),
        screenshotDir: path.join(REPO_ROOT, "tests", "crew"),
        adapters: [
          createJsonPredictionsAdapter(
            buildPerfectPredictions(buildSampleBatch(1, "synthetic-dry-run")),
          ),
        ],
        database: await getDb(),
        repoRoot: REPO_ROOT,
        requireFilesOnDisk: false,
      }),
      /protected repository path/,
    );

    // Real-checkout invariant: data/crew/poc-screenshots/ is gitignored and no media binaries are tracked.
    assert.deepEqual(findTrackedScreenshotViolations(REPO_ROOT), []);
    await assertScreenshotDirectorySafe({
      screenshotDir: path.join(REPO_ROOT, "data", "crew", "poc-screenshots"),
      repoRoot: REPO_ROOT,
      sampleFiles: ["sample-01.png", "sample-02.heic"],
      requireFilesOnDisk: false,
    });
  });

  it("formats copy-ready issue #85 Markdown reports distinguishing DRY_RUN_ONLY vs PASS vs FAIL", async () => {
    const db = await getDb();
    const dryBundle = createSyntheticDryRunBundle();
    const dryReport = await runOcrBenchmarkSuite({
      manifest: dryBundle.manifest,
      screenshotDir: tmpdir(),
      adapters: dryBundle.adapters,
      database: db,
      now: () => new Date("2026-12-06T12:00:00.000Z"),
    });

    const dryMd = formatIssue85MarkdownReport(dryReport);
    assert.match(dryMd, /DRY-RUN \/ SYNTHETIC FIXTURE ONLY — DOES NOT SATISFY ISSUE #85 ACCEPTANCE GATE/);
    assert.match(dryMd, /`crop-ocr`/);
    assert.match(dryMd, /`multimodal-vision`/);
    assert.match(dryMd, /Field Accuracy \(>=95%\)/);
    assert.match(dryMd, /Batch Review \(<2 min\)/);
    assert.match(dryMd, /Cold Start \(<=120s\)/);
    assert.match(dryMd, /Per-Shot Review/);
    assert.match(dryMd, /Model Weight \(<=500 MB\)/);
    assert.match(dryMd, /CPU Time avg \/ max \(<=30s\)/);
    assert.match(dryMd, /\*\*DRY_RUN_ONLY\*\*/);
    assert.doesNotMatch(dryMd, /POC VERDICT: PASS/);

    // Verify real PASS report formatting.
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-md-"));
    try {
      const manifest = buildSampleBatch(20, "real-screenshots");
      await createPlaceholderFiles(dir, manifest);
      const passReport = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(
            buildPerfectPredictions(manifest, {
              adapterId: "vision-q4",
              label: "Vision Q4",
              batchReviewSeconds: 75,
              compressedModelWeightMb: 320,
              perShotElapsedMs: 6500,
            }),
          ),
        ],
        database: db,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
      });

      const passMd = formatIssue85MarkdownReport(passReport);
      assert.match(passMd, /POC VERDICT: PASS/);
      assert.match(passMd, /Recommended adapter: `vision-q4`/);
      assert.match(passMd, /100\.00%/);
      assert.match(passMd, /1\.25 min \(75\.0s, measured\) \[PASS\]/);
      assert.match(passMd, /320\.0 MB \[PASS\]/);
      assert.match(passMd, /6\.50s \/ 6\.50s/);

      // Verify Markdown table cell escaping handles backslashes before pipes and newlines.
      const escapedReport = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(
            buildPerfectPredictions(manifest, {
              adapterId: "vision\\|id",
              label: "Vision \\| Q4\nCPU",
              batchReviewSeconds: 75,
              compressedModelWeightMb: 320,
              perShotElapsedMs: 6500,
            }),
          ),
        ],
        database: db,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
      });
      const escapedMd = formatIssue85MarkdownReport(escapedReport);
      assert.ok(
        escapedMd.includes("| Vision \\\\\\| Q4 CPU (`vision\\\\\\|id`) |"),
        `Expected backslashes and pipes to be escaped in table cell, got:\n${escapedMd}`,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports CLI --dry-run, --strict-gate, --init-template guardrails, JSON predictions, and command adapter", async () => {
    const captureWriter = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        writer: {
          stdout: (t: string) => out.push(t),
          stderr: (t: string) => err.push(t),
        },
      };
    };

    // 1) --dry-run exits 0 with DRY_RUN_ONLY; --strict-gate turns it into exit 1.
    const dry = captureWriter();
    const dryRes = await runOcrBenchmarkCli(["--dry-run", "--json"], {
      repoRoot: REPO_ROOT,
      writer: dry.writer,
    });
    assert.equal(dryRes.exitCode, 0, dry.err.join(""));
    const dryJson = JSON.parse(dry.out.join("")) as { overallVerdict: string; datasetKind: string };
    assert.equal(dryJson.overallVerdict, "DRY_RUN_ONLY");
    assert.equal(dryJson.datasetKind, "synthetic-dry-run");

    const strictDry = captureWriter();
    const strictRes = await runOcrBenchmarkCli(["--dry-run", "--strict-gate"], {
      repoRoot: REPO_ROOT,
      writer: strictDry.writer,
    });
    assert.equal(strictRes.exitCode, 1);

    // 2) --init-template refuses a tracked repo dir, succeeds in an external temp dir.
    const blockedInit = captureWriter();
    const blockedRes = await runOcrBenchmarkCli(["--init-template", "tests/crew"], {
      repoRoot: REPO_ROOT,
      writer: blockedInit.writer,
    });
    assert.equal(blockedRes.exitCode, 1);
    assert.match(blockedInit.err.join(""), /Refusing to store or read raw OCR screenshots/);

    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-cli-"));
    try {
      const guardrailChecks: Array<{ repoRoot: string; relativePath: string }> = [];
      const childArgDryRun = captureWriter();
      const childArgDryRunResult = await runOcrBenchmarkCli(
        [
          "--dry-run",
          "--crop-arg",
          "--dir",
          "--vision-arg",
          "--officers",
        ],
        {
          repoRoot: REPO_ROOT,
          cwd: dir,
          writer: childArgDryRun.writer,
          git: {
            checkIgnored(repoRoot, relativePath) {
              guardrailChecks.push({ repoRoot, relativePath });
              return true;
            },
            listTrackedFiles() {
              return [];
            },
          },
        },
      );
      assert.equal(
        childArgDryRunResult.exitCode,
        0,
        childArgDryRun.err.join(""),
      );
      assert.ok(
        guardrailChecks.some((check) =>
          check.repoRoot === REPO_ROOT &&
          check.relativePath.startsWith("data/crew/poc-screenshots"),
        ),
      );

      const okInit = captureWriter();
      const initRes = await runOcrBenchmarkCli(["--init-template", dir], {
        repoRoot: REPO_ROOT,
        writer: okInit.writer,
      });
      assert.equal(initRes.exitCode, 0, okInit.err.join(""));
      const templateRaw = await fs.readFile(path.join(dir, "manifest.json"), "utf8");
      const parsedTemplate = OcrBenchmarkManifestSchema.parse(JSON.parse(templateRaw));
      assert.equal(parsedTemplate.datasetKind, "real-screenshots");
      assert.equal(parsedTemplate.samples.length, 20);

      const relativeInit = captureWriter();
      const relativeInitRes = await runOcrBenchmarkCli(
        ["--init-template", "relative-shots"],
        {
          repoRoot: REPO_ROOT,
          cwd: dir,
          writer: relativeInit.writer,
        },
      );
      assert.equal(relativeInitRes.exitCode, 0, relativeInit.err.join(""));
      assert.equal(
        await fs.access(path.join(dir, "relative-shots", "manifest.json"))
          .then(() => true),
        true,
      );

      // Re-running --init-template without --force fails instead of clobbering labels.
      const dupInit = await runOcrBenchmarkCli(["--init-template", dir], {
        repoRoot: REPO_ROOT,
        writer: captureWriter().writer,
      });
      assert.equal(dupInit.exitCode, 1);

      // 3) Real-dir CLI run with precomputed crop + vision JSON predictions + --out report.
      const manifest = buildSampleBatch(20, "real-screenshots");
      await createPlaceholderFiles(dir, manifest);
      await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
      const cropFile = path.join(dir, "crop.json");
      const visionFile = path.join(dir, "vision.json");
      const outReport = path.join(dir, "report.md");

      const failingCrop = buildPerfectPredictions(manifest, {
        adapterId: "crop-v1",
        strategy: "crop-ocr",
        compressedModelWeightMb: 40,
        batchReviewSeconds: 130, // > 2 min -> FAIL
      });
      const passingVision = buildPerfectPredictions(manifest, {
        adapterId: "vision-v1",
        strategy: "multimodal-vision",
        compressedModelWeightMb: 340,
        batchReviewSeconds: 80,
      });
      await fs.writeFile(cropFile, JSON.stringify(failingCrop), "utf8");
      await fs.writeFile(visionFile, JSON.stringify(passingVision), "utf8");

      const realIo = captureWriter();
      const realRes = await runOcrBenchmarkCli(
        [
          "--dir",
          dir,
          "--crop-predictions",
          cropFile,
          "--vision-predictions",
          visionFile,
          "--out",
          outReport,
        ],
        { repoRoot: REPO_ROOT, writer: realIo.writer },
      );
      assert.equal(realRes.exitCode, 0, realIo.err.join(""));
      const writtenReport = await fs.readFile(outReport, "utf8");
      assert.match(writtenReport, /POC VERDICT: PASS/);
      assert.match(writtenReport, /crop-v1/);
      assert.match(writtenReport, /vision-v1/);

      const callerRelativeIo = captureWriter();
      const callerRelativeRes = await runOcrBenchmarkCli(
        [
          "--dir",
          ".",
          "--manifest",
          "manifest.json",
          "--crop-predictions",
          "crop.json",
          "--vision-predictions",
          "vision.json",
          "--out",
          "caller-report.md",
        ],
        {
          repoRoot: REPO_ROOT,
          cwd: dir,
          writer: callerRelativeIo.writer,
        },
      );
      assert.equal(
        callerRelativeRes.exitCode,
        0,
        callerRelativeIo.err.join(""),
      );
      assert.match(
        await fs.readFile(path.join(dir, "caller-report.md"), "utf8"),
        /POC VERDICT: PASS/,
      );

      const overwrite = captureWriter();
      const overwriteRes = await runOcrBenchmarkCli(
        [
          "--dir",
          dir,
          "--crop-predictions",
          cropFile,
          "--vision-predictions",
          visionFile,
          "--out",
          outReport,
        ],
        { repoRoot: REPO_ROOT, writer: overwrite.writer },
      );
      assert.equal(overwriteRes.exitCode, 1);
      assert.match(overwrite.err.join(""), /exist|EEXIST/i);
      assert.equal(await fs.readFile(outReport, "utf8"), writtenReport);

      // 4) Local command extractor adapter executes and fails loudly on bad exit/JSON.
      const db = await getDb();
      const helperScript = path.join(dir, "mock-extractor.mjs");
      await fs.writeFile(
        helperScript,
        `process.stdout.write(JSON.stringify({ officers: [{ name: "KIRK", owned: true, level: 45, rank: 4, promotions: 3 }], reviewSeconds: 5 }));\n`,
        "utf8",
      );
      const commandClock = [0, 30_000.004];
      const cmdAdapter = createCommandExtractorAdapter({
        id: "cmd-test",
        label: "Cmd Test",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [helperScript],
        compressedModelWeightMb: 50,
        cpuOnly: true,
        runtimeDescription: "node test extractor",
        now: () => commandClock.shift()!,
      });
      const out = await cmdAdapter.extract({
        sample: manifest.samples[0]!,
        screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
        database: db,
      });
      assert.equal(out.officers.length, 1);
      assert.equal(out.reviewSeconds, 5);
      assert.equal(out.elapsedMs, 30_000.004);

      if (process.platform === "win32") {
        const batchCmd = createCommandExtractorAdapter({
          id: "cmd-batch",
          label: "Batch command",
          strategy: "crop-ocr",
          command: "unsafe extractor.cmd",
          args: ["&", "echo", "injected"],
          compressedModelWeightMb: 50,
          cpuOnly: true,
          runtimeDescription: "batch wrapper",
        });
        await assert.rejects(
          batchCmd.extract({
            sample: manifest.samples[0]!,
            screenshotPath: path.join(dir, "screenshot with spaces & marker.png"),
            database: db,
          }),
          /without shell interpolation/,
        );
      }

      const badScript = path.join(dir, "bad-extractor.mjs");
      await fs.writeFile(badScript, `process.stderr.write("boom"); process.exit(3);\n`, "utf8");
      const failingCmd = createCommandExtractorAdapter({
        id: "cmd-fail",
        label: "Cmd Fail",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [badScript],
        compressedModelWeightMb: 50,
        cpuOnly: true,
        runtimeDescription: "failing extractor",
      });
      await assert.rejects(
        failingCmd.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        }),
        /exited with code 3/,
      );

      const hungScript = path.join(dir, "hung-extractor.mjs");
      await fs.writeFile(
        hungScript,
        [
          'import { spawn } from "node:child_process";',
          'process.on("SIGTERM", () => {});',
          'spawn(process.execPath, ["-e", "process.on(\\\"SIGTERM\\\",()=>{}); setInterval(()=>{}, 1000);"], { stdio: ["ignore", "inherit", "inherit"] });',
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const hungCmd = createCommandExtractorAdapter({
        id: "cmd-timeout",
        label: "Cmd Timeout",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [hungScript],
        compressedModelWeightMb: 50,
        cpuOnly: true,
        runtimeDescription: "hung extractor",
        timeoutMs: 100,
      });
      const timeoutStart = Date.now();
      await assert.rejects(
        hungCmd.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        }),
        /timed out after 100ms/,
      );
      assert.ok(Date.now() - timeoutStart < 10_000, "timeout should settle independently of close");

      const descendantPidFile = path.join(dir, "hung-descendant.pid");
      const earlyExitScript = path.join(dir, "hung-extractor-early-close.mjs");
      const earlyExitDescendantScript = path.join(dir, "hung-descendant.mjs");
      await fs.writeFile(
        earlyExitDescendantScript,
        [
          'import { writeFileSync } from "node:fs";',
          'const pidFile = process.env["STFC_OCR_TEST_DESCENDANT_PID_FILE"];',
          'if (!pidFile) throw new Error("missing descendant PID file");',
          'writeFileSync(pidFile, String(process.pid));',
          'process.on("SIGTERM", () => {});',
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        earlyExitScript,
        [
          'import { spawn } from "node:child_process";',
          'const descendantScript = process.env["STFC_OCR_TEST_DESCENDANT_SCRIPT"];',
          'if (!descendantScript) throw new Error("missing descendant script");',
          'spawn(process.execPath, [descendantScript], { stdio: "ignore", env: process.env });',
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      let triggerTimeout: (() => void) | undefined;
      const earlyCloseCmd = createCommandExtractorAdapter({
        id: "cmd-timeout-tree",
        label: "Cmd Timeout Tree",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [earlyExitScript],
        compressedModelWeightMb: 50,
        cpuOnly: true,
        runtimeDescription: "extractor with detached-output descendant",
        timeoutMs: 60_000,
        timeoutScheduler: (callback) => {
          triggerTimeout = callback;
          return setTimeout(() => {}, 60_000);
        },
        env: {
          STFC_OCR_TEST_DESCENDANT_PID_FILE: descendantPidFile,
          STFC_OCR_TEST_DESCENDANT_SCRIPT: earlyExitDescendantScript,
        },
      });
      const earlyCloseExtraction = earlyCloseCmd.extract({
        sample: manifest.samples[0]!,
        screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
        database: db,
      });
      await waitForFile(descendantPidFile);
      assert.ok(triggerTimeout);
      triggerTimeout();
      await assert.rejects(earlyCloseExtraction, /timed out after 60000ms/);
      const descendantPid = Number(await fs.readFile(descendantPidFile, "utf8"));
      assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
      const descendantExited = await waitForProcessExit(descendantPid);
      if (!descendantExited) {
        process.kill(descendantPid, "SIGKILL");
      }
      assert.equal(
        descendantExited,
        true,
        "timeout should terminate extractor descendants",
      );

      const cancelledReadyFile = path.join(dir, "cancel-ready.txt");
      const stubbornScript = path.join(dir, "stubborn-extractor.mjs");
      await fs.writeFile(
        stubbornScript,
        [
          'import { writeFileSync } from "node:fs";',
          `process.on("SIGINT", () => {});`,
          `process.on("SIGTERM", () => {});`,
          'const readyFile = process.env["STFC_OCR_TEST_READY_FILE"];',
          'if (!readyFile) throw new Error("missing ready file");',
          'writeFileSync(readyFile, String(process.pid));',
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const cancellationSource = new EventEmitter();
      const stubbornCmd = createCommandExtractorAdapter({
        id: "cmd-stubborn-cancel",
        label: "Cmd Stubborn Cancel",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [stubbornScript],
        compressedModelWeightMb: 50,
        cpuOnly: true,
        runtimeDescription: "stubborn extractor",
        signalSource: cancellationSource,
        timeoutMs: 60_000,
        env: {
          STFC_OCR_TEST_READY_FILE: cancelledReadyFile,
        },
      });
      const stubbornExtraction = stubbornCmd.extract({
        sample: manifest.samples[0]!,
        screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
        database: db,
      });
      await waitForFile(cancelledReadyFile);
      const cancellationStart = Date.now();
      cancellationSource.emit("SIGTERM");
      await assert.rejects(
        stubbornExtraction,
        (err: unknown) =>
          err instanceof OcrBenchmarkCancelledError &&
          err.signal === "SIGTERM",
      );
      assert.ok(
        Date.now() - cancellationStart < 15_000,
        "cancellation should escalate without waiting for the OCR timeout",
      );
      assert.equal(cancellationSource.listenerCount("SIGINT"), 0);
      assert.equal(cancellationSource.listenerCount("SIGTERM"), 0);

      const cancellationTreeDescendantScript =
        path.join(dir, "cancel-descendant.mjs");
      const cancellationTreeWrapperScript =
        path.join(dir, "cancel-wrapper.mjs");
      await fs.writeFile(
        cancellationTreeDescendantScript,
        [
          'import { writeFileSync } from "node:fs";',
          'const pidFile = process.env["STFC_OCR_TEST_DESCENDANT_PID_FILE"];',
          'if (!pidFile) throw new Error("missing descendant PID file");',
          'writeFileSync(pidFile, String(process.pid));',
          'process.on("SIGTERM", () => {});',
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        cancellationTreeWrapperScript,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const descendantScript = process.env["STFC_OCR_TEST_DESCENDANT_SCRIPT"];',
          'if (!descendantScript) throw new Error("missing descendant script");',
          'spawn(process.execPath, [descendantScript], { stdio: "ignore", env: process.env });',
          'process.on("SIGTERM", () => {',
          '  const signalFile = process.env["STFC_OCR_TEST_ROOT_SIGNAL_FILE"];',
          '  if (signalFile) writeFileSync(signalFile, "SIGTERM");',
          '  process.exit(0);',
          "});",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );

      if (process.platform === "win32") {
        const windowsDescendantPidFile = path.join(dir, "windows-cancel-descendant.pid");
        const windowsCancellationSource = new EventEmitter();
        const windowsCancellationCommand = createCommandExtractorAdapter({
          id: "cmd-windows-cancel-tree",
          label: "Cmd Windows Cancel Tree",
          strategy: "crop-ocr",
          command: process.execPath,
          args: [cancellationTreeWrapperScript],
          compressedModelWeightMb: 50,
          cpuOnly: true,
          runtimeDescription: "Windows wrapper with descendant",
          signalSource: windowsCancellationSource,
          timeoutMs: 60_000,
          env: {
            STFC_OCR_TEST_DESCENDANT_PID_FILE: windowsDescendantPidFile,
            STFC_OCR_TEST_DESCENDANT_SCRIPT: cancellationTreeDescendantScript,
          },
        });
        const windowsCancellation = windowsCancellationCommand.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        });
        await waitForFile(windowsDescendantPidFile);
        windowsCancellationSource.emit("SIGTERM");
        await assert.rejects(windowsCancellation, OcrBenchmarkCancelledError);
        const windowsDescendantPid =
          Number(await fs.readFile(windowsDescendantPidFile, "utf8"));
        assert.ok(Number.isSafeInteger(windowsDescendantPid) && windowsDescendantPid > 0);
        const windowsDescendantExited =
          await waitForProcessExit(windowsDescendantPid);
        if (!windowsDescendantExited) {
          process.kill(windowsDescendantPid, "SIGKILL");
        }
        assert.equal(
          windowsDescendantExited,
          true,
          "Windows cancellation should terminate extractor descendants",
        );
      }

      if (process.platform !== "win32") {
        const signalReadyFile = path.join(dir, "signal-ready.txt");
        const signalScript = path.join(dir, "signal-extractor.mjs");
        await fs.writeFile(
          signalScript,
          [
            'import { writeFileSync } from "node:fs";',
            `process.on("SIGTERM", () => process.exit(0));`,
            'const readyFile = process.env["STFC_OCR_TEST_READY_FILE"];',
            'if (!readyFile) throw new Error("missing ready file");',
            'writeFileSync(readyFile, String(process.pid));',
            "setInterval(() => {}, 1000);",
            "",
          ].join("\n"),
          "utf8",
        );
        const signalSource = new EventEmitter();
        const signalCmd = createCommandExtractorAdapter({
          id: "cmd-signal",
          label: "Cmd Signal",
          strategy: "crop-ocr",
          command: process.execPath,
          args: [signalScript],
          compressedModelWeightMb: 50,
          cpuOnly: true,
          runtimeDescription: "signal-aware extractor",
          signalSource,
          timeoutMs: 60_000,
          env: {
            STFC_OCR_TEST_READY_FILE: signalReadyFile,
          },
        });
        const signalExtraction = signalCmd.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        });
        await waitForFile(signalReadyFile);
        signalSource.emit("SIGTERM");
        await assert.rejects(
          signalExtraction,
          (err: unknown) =>
            err instanceof OcrBenchmarkCancelledError &&
            err.signal === "SIGTERM" &&
            err.exitCode === 143,
        );
        assert.equal(signalSource.listenerCount("SIGINT"), 0);
        assert.equal(signalSource.listenerCount("SIGTERM"), 0);

        const descendantPidFile = path.join(dir, "cancel-descendant.pid");
        const rootSignalFile = path.join(dir, "cancel-root-signal.txt");
        const cancellationSource = new EventEmitter();
        const cancellationCommand = createCommandExtractorAdapter({
          id: "cmd-cancel-tree",
          label: "Cmd Cancel Tree",
          strategy: "crop-ocr",
          command: process.execPath,
          args: [cancellationTreeWrapperScript],
          compressedModelWeightMb: 50,
          cpuOnly: true,
          runtimeDescription: "cancellable wrapper with descendant",
          signalSource: cancellationSource,
          timeoutMs: 60_000,
          env: {
            STFC_OCR_TEST_DESCENDANT_PID_FILE: descendantPidFile,
            STFC_OCR_TEST_DESCENDANT_SCRIPT: cancellationTreeDescendantScript,
            STFC_OCR_TEST_ROOT_SIGNAL_FILE: rootSignalFile,
          },
        });
        const cancellation = cancellationCommand.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        });
        await waitForFile(descendantPidFile);
        cancellationSource.emit("SIGTERM");
        await assert.rejects(cancellation, OcrBenchmarkCancelledError);
        const descendantPid = Number(await fs.readFile(descendantPidFile, "utf8"));
        assert.ok(Number.isSafeInteger(descendantPid) && descendantPid > 0);
        const descendantExited = await waitForProcessExit(descendantPid);
        if (!descendantExited) {
          process.kill(descendantPid, "SIGKILL");
        }
        assert.equal(
          descendantExited,
          true,
          "cancellation should terminate extractor descendants",
        );
        await waitForFile(rootSignalFile);
        assert.equal(await fs.readFile(rootSignalFile, "utf8"), "SIGTERM");
      }

      // 5) Direct Node 26 invocation of scripts/ocr-benchmark.ts works without tsx.
      const direct = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "ocr-benchmark.ts"), "--dry-run"],
        { cwd: REPO_ROOT, encoding: "utf8", env: spawnEnvWithoutV8Coverage() },
      );
      assert.ifError(direct.error);
      assert.equal(direct.status, 0, direct.stderr);
      assert.match(direct.stdout, /DRY_RUN_ONLY/);

      const directFromOutside = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "ocr-benchmark.ts"), "--dry-run"],
        { cwd: dir, encoding: "utf8", env: spawnEnvWithoutV8Coverage() },
      );
      assert.ifError(directFromOutside.error);
      assert.equal(directFromOutside.status, 0, directFromOutside.stderr);
      assert.match(directFromOutside.stdout, /DRY_RUN_ONLY/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects incomplete CLI flags and builds local command adapters before a missing manifest fails", async () => {
    const capture = () => {
      const out: string[] = [];
      const err: string[] = [];
      return {
        out,
        err,
        writer: {
          stdout: (text: string) => out.push(text),
          stderr: (text: string) => err.push(text),
        },
      };
    };

    const help = capture();
    const helpRes = await runOcrBenchmarkCli(["-h", "--dir", "explicit-shots"], {
      writer: help.writer,
    });
    assert.equal(helpRes.exitCode, 0);
    assert.match(help.out.join(""), /--dry-run/);

    const unknown = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--nope"], { repoRoot: REPO_ROOT, writer: unknown.writer })).exitCode,
      2,
    );
    assert.match(unknown.err.join(""), /Unknown argument '--nope'/);

    const missingValue = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--officers"], { repoRoot: REPO_ROOT, writer: missingValue.writer })).exitCode,
      2,
    );
    assert.match(missingValue.err.join(""), /--officers requires a value/);

    const blankNumber = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--vision-model-mb", ""], { repoRoot: REPO_ROOT, writer: blankNumber.writer })).exitCode,
      2,
    );
    const negativeNumber = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--crop-model-mb", "-1"], { repoRoot: REPO_ROOT, writer: negativeNumber.writer })).exitCode,
      2,
    );
    assert.match(negativeNumber.err.join(""), /non-negative/);

    const highConfidence = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--confidence-threshold", "1.5"], { repoRoot: REPO_ROOT, writer: highConfidence.writer })).exitCode,
      2,
    );
    assert.match(highConfidence.err.join(""), /between 0 and 1/);

    const noAdapters = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--dir", "missing-shots"], { repoRoot: REPO_ROOT, writer: noAdapters.writer })).exitCode,
      2,
    );
    assert.match(noAdapters.err.join(""), /No adapters configured/);

    const cropMissingModel = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--crop-cmd", "node"], { repoRoot: REPO_ROOT, writer: cropMissingModel.writer })).exitCode,
      2,
    );
    assert.match(cropMissingModel.err.join(""), /--crop-cmd requires --crop-model-mb/);

    const visionMissingModel = capture();
    assert.equal(
      (await runOcrBenchmarkCli(["--vision-cmd", "node"], { repoRoot: REPO_ROOT, writer: visionMissingModel.writer })).exitCode,
      2,
    );
    assert.match(visionMissingModel.err.join(""), /--vision-cmd requires --vision-model-mb/);

    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-cli-flags-"));
    try {
      const forced = capture();
      assert.equal(
        (await runOcrBenchmarkCli(["--init-template", dir], { repoRoot: REPO_ROOT, writer: forced.writer })).exitCode,
        0,
      );
      const forcedAgain = capture();
      assert.equal(
        (await runOcrBenchmarkCli(["--init-template", dir, "--force"], {
          repoRoot: REPO_ROOT,
          writer: forcedAgain.writer,
        })).exitCode,
        0,
        forcedAgain.err.join(""),
      );

      const missingOfficers = capture();
      assert.equal(
        (await runOcrBenchmarkCli(["--dry-run", "--officers", "missing-officers.json", "--confidence-threshold", "0"], {
          repoRoot: REPO_ROOT,
          cwd: dir,
          writer: missingOfficers.writer,
        })).exitCode,
        1,
      );

      const commands = capture();
      const commandRes = await runOcrBenchmarkCli(
        [
          "--dir",
          dir,
          "--crop-cmd",
          process.execPath,
          "--crop-arg",
          "--version",
          "--crop-model-mb",
          "1",
          "--crop-cold-start-seconds",
          "0.5",
          "--crop-review-seconds",
          "2",
          "--crop-cpu-only",
          "--vision-cmd",
          process.execPath,
          "--vision-arg",
          "--version",
          "--vision-model-mb",
          "2",
          "--vision-cold-start-seconds",
          "1",
          "--vision-review-seconds",
          "3",
          "--vision-cpu-only",
        ],
        { repoRoot: REPO_ROOT, writer: commands.writer },
      );
      assert.equal(commandRes.exitCode, 1, commands.err.join(""));
      assert.match(commands.err.join(""), /Missing screenshot file|manifest\.json|ENOENT/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
