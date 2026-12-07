import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  isPathInside,
  OCR_POC_ACCEPTANCE_BAR,
  OcrBenchmarkError,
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
    runtimeDescription: overrides.runtimeDescription ?? "local CPU VLM",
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
    await fs.writeFile(path.join(dir, sample.screenshotFile), Buffer.from("fake-image-bytes"));
  }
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
        { id: "t-pring", owned: true, level: 30, rank: 5 }, // promotions defaults to rank - 1 = 4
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

    // 3 owned * 4 fields + 1 unowned * 2 fields = 14 fields
    assert.equal(perfect.totalFields, 14);
    assert.equal(perfect.correctFields, 14);
    assert.equal(perfect.fieldAccuracyPct, 100);
    assert.equal(perfect.rosterDiff.changes.length, 0);
    assert.equal(perfect.mismatches.length, 0);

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
    // Expected 14 fields + 4 hallucinated chen fields + 1 unmatched name = 19 total fields.
    // Correct: kirk (id, rank, promotions = 3), t-pring (4), gorkon (id = 1) => 8/19 = 42.11%.
    assert.equal(noisy.totalFields, 19);
    assert.equal(noisy.correctFields, 8);
    assert.equal(noisy.fieldAccuracyPct, 42.11);
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "kirk" && c.change === "changed"));
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "byr-chkelrer" && c.change === "removed"));
    assert.ok(noisy.rosterDiff.changes.some((c) => c.officer_id === "chen" && c.change === "added"));
  });

  it("scores omitted prediction fields as missing instead of defaulting them", async () => {
    const db = await getDb();
    const sample: OcrBenchmarkSample = {
      id: "shot-incomplete",
      screenshotFile: "shot-incomplete.png",
      screenType: "officers-grid",
      groundTruth: [{ id: "kirk", owned: true, level: 1, rank: 1, promotions: 0 }],
    };

    const incomplete = scoreScreenshotSample({
      sample,
      database: db,
      output: {
        elapsedMs: 100,
        officers: [{ id: "kirk", owned: true }],
      },
    });

    assert.equal(incomplete.correctFields, 1);
    assert.equal(incomplete.totalFields, 4);
    assert.equal(incomplete.fieldAccuracyPct, 25);
    assert.ok(incomplete.mismatches.some((m) => m.field === "level" && m.actual === null));
    assert.ok(incomplete.mismatches.some((m) => m.field === "rank" && m.actual === null));
    assert.ok(incomplete.mismatches.some((m) => m.field === "promotions" && m.actual === null));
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
            groundTruth: [{ id: "not-a-real-officer", owned: true, level: 10, rank: 1 }],
          },
          database: db,
          output: { elapsedMs: 100, officers: [] },
        }),
      OcrBenchmarkError,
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
    assert.equal(report.adapters[0]?.criteria.modelWeight, true);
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
          batchReviewSeconds: 119, // strictly < 120s (< 2 min)
          perShotElapsedMs: 30_000, // exact <= 30s boundary
        }),
      );

      // Build a crop adapter with 13 mismatched fields out of 240 (227/240 = 94.58% < 95%).
      const lowAccPredictions = buildPerfectPredictions(manifest20, {
        adapterId: "crop-low-acc",
        label: "Crop OCR",
        strategy: "crop-ocr",
        compressedModelWeightMb: 45,
        batchReviewSeconds: 90,
        perShotElapsedMs: 2000,
      });
      for (let i = 0; i < 13; i++) {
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

      const failSuite = await runOcrBenchmarkSuite({
        manifest: manifest20,
        screenshotDir: dir,
        adapters: [
          reviewBoundary,
          estimatedReview,
          weightOver,
          createJsonPredictionsAdapter(cpuOutlierPreds),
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

  it("blocks non-gitignored repo paths, tracked screenshots, protected folders, and path traversal", async () => {
    const mockGitUnignored: GitGuardrailRunner = {
      checkIgnored: () => false,
      listTrackedFiles: () => [],
    };
    const mockGitTracked: GitGuardrailRunner = {
      checkIgnored: () => true,
      listTrackedFiles: () => ["data/crew/poc-screenshots/leaked.png"],
    };

    assert.equal(isPathInside(REPO_ROOT, path.join(REPO_ROOT, "..screenshots")), true);
    assert.equal(isPathInside(REPO_ROOT, path.join(path.dirname(REPO_ROOT), "..outside")), false);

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
              groundTruth: [{ id: "kirk", owned: true, level: 1, rank: 1 }],
            },
          ],
        }),
      /unsafe screenshotFile/,
    );
    assert.throws(
      () =>
        OcrBenchmarkManifestSchema.parse({
          schemaVersion: 1,
          datasetKind: "real-screenshots",
          samples: [
            {
              id: "shot-one",
              screenshotFile: "same.png",
              groundTruth: [{ id: "kirk", owned: true, level: 1, rank: 1 }],
            },
            {
              id: "shot-two",
              screenshotFile: "same.png",
              groundTruth: [{ id: "kirk", owned: true, level: 1, rank: 1 }],
            },
          ],
        }),
      /duplicate screenshotFile/,
    );
    await assert.rejects(
      assertScreenshotDirectorySafe({
        screenshotDir: tmpdir(),
        sampleFiles: ["shot:01.png"],
      }),
      ScreenshotGuardrailError,
    );

    const db = await getDb();
    const synthetic = createSyntheticDryRunBundle();
    await assert.rejects(
      runOcrBenchmarkSuite({
        manifest: synthetic.manifest,
        screenshotDir: path.join(REPO_ROOT, "tests", "crew"),
        adapters: synthetic.adapters,
        database: db,
        repoRoot: REPO_ROOT,
      }),
      ScreenshotGuardrailError,
    );

    const symlinkRoot = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-symlink-"));
    try {
      const alias = path.join(symlinkRoot, "protected-alias");
      await fs.symlink(
        path.join(REPO_ROOT, "tests", "crew"),
        alias,
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: alias,
          repoRoot: REPO_ROOT,
          requireFilesOnDisk: false,
          git: { checkIgnored: () => true, listTrackedFiles: () => [] },
        }),
        ScreenshotGuardrailError,
      );
    } finally {
      await fs.rm(symlinkRoot, { recursive: true, force: true });
    }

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

      // 4) Local command extractor adapter executes and fails loudly on bad exit/JSON.
      const db = await getDb();
      const helperScript = path.join(dir, "mock-extractor.mjs");
      await fs.writeFile(
        helperScript,
        `process.stdout.write(JSON.stringify({ officers: [{ name: "KIRK", owned: true, level: 45, rank: 4, promotions: 3 }], reviewSeconds: 5 }));\n`,
        "utf8",
      );
      const cmdAdapter = createCommandExtractorAdapter({
        id: "cmd-test",
        label: "Cmd Test",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [helperScript],
        compressedModelWeightMb: 50,
        runtimeDescription: "node test extractor",
      });
      const out = await cmdAdapter.extract({
        sample: manifest.samples[0]!,
        screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
        database: db,
      });
      assert.equal(out.officers.length, 1);
      assert.equal(out.reviewSeconds, 5);
      assert.ok(out.elapsedMs >= 0);

      const badScript = path.join(dir, "bad-extractor.mjs");
      await fs.writeFile(badScript, `process.stderr.write("boom"); process.exit(3);\n`, "utf8");
      const failingCmd = createCommandExtractorAdapter({
        id: "cmd-fail",
        label: "Cmd Fail",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [badScript],
        compressedModelWeightMb: 50,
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

      const timeoutCmd = createCommandExtractorAdapter({
        id: "cmd-timeout",
        label: "Cmd Timeout",
        strategy: "crop-ocr",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000);"],
        compressedModelWeightMb: 50,
        runtimeDescription: "hung extractor",
        timeoutMs: 50,
      });
      await assert.rejects(
        timeoutCmd.extract({
          sample: manifest.samples[0]!,
          screenshotPath: path.join(dir, manifest.samples[0]!.screenshotFile),
          database: db,
        }),
        /timed out after 50ms/,
      );

      // 5) Direct Node 26 invocation of scripts/ocr-benchmark.ts works without tsx.
      const direct = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "ocr-benchmark.ts"), "--dry-run"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.ifError(direct.error);
      assert.equal(direct.status, 0, direct.stderr);
      assert.match(direct.stdout, /DRY_RUN_ONLY/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
