import assert from "node:assert/strict";
import { ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadOfficerDatabase, type OfficerDatabase } from "../../src/crew/database.ts";
import {
  assertScreenshotDirectorySafe,
  createCommandExtractorAdapter,
  createDefaultGitGuardrailRunner,
  createJsonPredictionsAdapter,
  findTrackedScreenshotViolations,
  formatIssue85MarkdownReport,
  loadBenchmarkManifest,
  loadJsonPredictionsAdapter,
  OcrBenchmarkCancelledError,
  OcrBenchmarkError,
  runOcrBenchmarkSuite,
  scoreScreenshotSample,
  type OcrBenchmarkManifest,
  type OcrBenchmarkSample,
  type OcrBenchmarkSuiteReport,
  type OcrPredictionsFile,
} from "../../src/crew/ocrBenchmark.ts";
import { runOcrBenchmarkCli } from "../../scripts/ocr-benchmark.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function ownedCard(id: string): OcrBenchmarkSample["groundTruth"][number] {
  return { id, owned: true, level: 45, rank: 4, promotions: 3 };
}

function sampleWith(groundTruth: OcrBenchmarkSample["groundTruth"]): OcrBenchmarkSample {
  return {
    id: "shot-01",
    screenshotFile: "shot-01.png",
    screenType: "officers-grid",
    groundTruth,
  };
}

function batch(count: number): OcrBenchmarkManifest {
  const samples: OcrBenchmarkSample[] = [];
  for (let i = 1; i <= count; i++) {
    const padded = String(i).padStart(2, "0");
    samples.push({
      id: `shot-${padded}`,
      screenshotFile: `shot-${padded}.png`,
      screenType: "officers-grid",
      groundTruth: [ownedCard("kirk"), ownedCard("spock"), ownedCard("t-pring")],
    });
  }
  return {
    schemaVersion: 1,
    datasetKind: "real-screenshots",
    device: "iPhone",
    capturedAt: "2026-12-06T00:00:00.000Z",
    samples,
  };
}

function predictions(
  manifest: OcrBenchmarkManifest,
  overrides: Partial<OcrPredictionsFile> & { perShotElapsedMs?: number } = {},
): OcrPredictionsFile {
  const perShotElapsedMs = overrides.perShotElapsedMs ?? 1000;
  return {
    schemaVersion: 1,
    adapterId: overrides.adapterId ?? "vision-v1",
    label: overrides.label ?? "Vision",
    strategy: overrides.strategy ?? "multimodal-vision",
    compressedModelWeightMb: overrides.compressedModelWeightMb ?? 100,
    cpuOnly: overrides.cpuOnly ?? true,
    runtimeDescription: overrides.runtimeDescription ?? "local CPU",
    coldStartSeconds: "coldStartSeconds" in overrides ? overrides.coldStartSeconds : 5,
    batchReviewSeconds: overrides.batchReviewSeconds ?? 30,
    predictions:
      overrides.predictions ??
      manifest.samples.map((sample) => ({
        sampleId: sample.id,
        elapsedMs: perShotElapsedMs,
        officers: sample.groundTruth.map((gt) => ({
          id: gt.id,
          owned: gt.owned,
          level: gt.level,
          rank: gt.rank,
          promotions: gt.promotions,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        })),
      })),
  };
}

async function writeShots(dir: string, manifest: OcrBenchmarkManifest): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  for (const sample of manifest.samples) {
    await fsp.writeFile(path.join(dir, sample.screenshotFile), `bytes-${sample.id}`);
  }
}

async function withRestoredEnv(keys: readonly string[], fn: () => Promise<void>): Promise<void> {
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withoutGitEnv(fn: () => Promise<void>): Promise<void> {
  const keys = Object.keys(process.env).filter((key) => key.startsWith("GIT_"));
  await withRestoredEnv(keys, async () => {
    for (const key of keys) delete process.env[key];
    await fn();
  });
}

function missingDrivePath(): string {
  for (const letter of "ZYXWVUTSRQPONMLKJIHGFED") {
    if (!existsSync(`${letter}:\\`)) return `${letter}:\\missing-ocr-benchmark\\shot.png`;
  }
  throw new Error("expected an unused drive letter");
}

function repoSampleFromParent(absPath: string): string {
  return path.relative(path.dirname(REPO_ROOT), absPath).split(path.sep).join("/");
}

function killPid(pid: number): void {
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already reaped between the liveness check and the signal.
  }
}

// PIDs invented by installProcMock. They are not processes this test created.
const FABRICATED_PROC_PIDS = new Set([
  900020,
  900021,
  900022,
  900030,
  900031,
  900040,
  900041,
  900042,
  900043,
]);

function installProcessKillGuard(spawnedPids: readonly number[]): () => void {
  const originalKill = process.kill;
  const guarded: typeof process.kill = (pid, signal) => {
    const numericPid = Number(pid);
    const absolutePid = Math.abs(numericPid);
    // Never signal fabricated /proc entries. Forward only to this test's child or its process group.
    if (
      !Number.isSafeInteger(absolutePid) ||
      absolutePid === 0 ||
      FABRICATED_PROC_PIDS.has(absolutePid) ||
      !spawnedPids.includes(absolutePid)
    ) {
      throw Object.assign(new Error("kill ESRCH"), {
        code: "ESRCH",
        errno: "ESRCH",
        syscall: "kill",
      });
    }
    return originalKill(numericPid, signal);
  };
  process.kill = guarded;
  return () => {
    process.kill = originalKill;
  };
}

interface ProcSpec {
  pid: number;
  ppid: number;
  pgrp: number;
  state: string;
  mode?: "noparen-after-first" | "throw-after-first";
}

function installProcMock(pidFile: string, survivingCall: number): () => void {
  const origReaddir = fsp.readdir.bind(fsp);
  const origReadFile = fsp.readFile.bind(fsp);
  const reads = new Map<number, number>();
  let calls = 0;
  let specs: ProcSpec[] = [];

  const restore = (): void => {
    fsp.readdir = origReaddir;
    fsp.readFile = origReadFile;
  };

  fsp.readdir = (async (target: unknown, options?: unknown) => {
    if (String(target).replace(/\\/g, "/") !== "/proc") {
      return origReaddir(target as never, options as never);
    }
    calls += 1;
    let root = 0;
    try {
      root = Number(await origReadFile(pidFile, "utf8"));
    } catch {
      root = 0;
    }
    const includeRoot = calls !== survivingCall;
    specs = [
      { pid: 900022, ppid: 900021, pgrp: root, state: "Z" },
      { pid: 900021, ppid: 900020, pgrp: root, state: "S", mode: "noparen-after-first" },
      { pid: 900020, ppid: root, pgrp: root, state: "S", mode: "throw-after-first" },
      { pid: 900031, ppid: 900030, pgrp: root, state: "S" },
      { pid: 900030, ppid: 900031, pgrp: root, state: "S" },
    ];
    if (includeRoot && root > 0) specs.push({ pid: root, ppid: 1, pgrp: root, state: "S" });
    const names = [
      "cpuinfo",
      "not-a-pid",
      "900040",
      "900041",
      "900042",
      "900043",
      ...specs.map((spec) => String(spec.pid)),
    ];
    return names.map((name) => ({
      name,
      isDirectory: () => name !== "cpuinfo",
      isFile: () => name === "cpuinfo",
    }));
  }) as typeof fsp.readdir;

  fsp.readFile = (async (target: unknown, encoding?: unknown) => {
    const normalized = String(target).replace(/\\/g, "/");
    const match = normalized.match(/\/proc\/(\d+)\/stat$/u);
    if (!match) return origReadFile(target as never, encoding as never);
    const pid = Number(match[1]);
    const seen = (reads.get(pid) ?? 0) + 1;
    reads.set(pid, seen);
    if (pid === 900040) return "no closing paren";
    if (pid === 900041) return `${pid} (node)`;
    if (pid === 900042) return `${pid} (node) S 1 1 0`;
    if (pid === 900043) throw Object.assign(new Error("stat vanished"), { code: "ENOENT" });
    const spec = specs.find((item) => item.pid === pid);
    if (!spec) throw Object.assign(new Error("unknown proc"), { code: "ENOENT" });
    if (spec.mode === "throw-after-first" && seen > 1) {
      throw Object.assign(new Error("exited"), { code: "ENOENT" });
    }
    if (spec.mode === "noparen-after-first" && seen > 1) return "no closing paren";
    return `${spec.pid} (node) ${spec.state} ${spec.ppid} ${spec.pgrp} 0`;
  }) as typeof fsp.readFile;

  return restore;
}

async function withPlatform(platform: string, fn: () => Promise<void>): Promise<void> {
  const previous = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...previous, value: platform });
  try {
    await fn();
  } finally {
    if (previous) Object.defineProperty(process, "platform", previous);
  }
}

describe("ocrBenchmark coverage gaps", () => {
  let dbPromise: Promise<OfficerDatabase> | undefined;
  const getDb = (): Promise<OfficerDatabase> => {
    dbPromise ??= loadOfficerDatabase();
    return dbPromise;
  };

  it("rejects invalid ground truth and scores a missing unowned officer", async () => {
    const db = await getDb();
    await assert.rejects(
      async () =>
        scoreScreenshotSample({
          sample: sampleWith([{ id: "kirk" } as OcrBenchmarkSample["groundTruth"][number]]),
          database: db,
          output: { elapsedMs: 1, officers: [] },
        }),
      /must explicitly set 'owned'/,
    );
    await assert.rejects(
      async () =>
        scoreScreenshotSample({
          sample: sampleWith([{ id: "kirk", owned: true } as OcrBenchmarkSample["groundTruth"][number]]),
          database: db,
          output: { elapsedMs: 1, officers: [] },
        }),
      /must explicitly set 'level'/,
    );
    await assert.rejects(
      async () =>
        scoreScreenshotSample({
          sample: sampleWith([{ id: "kirk", owned: true, level: 0, rank: 1, promotions: 0 }]),
          database: db,
          output: { elapsedMs: 1, officers: [] },
        }),
      /level >= 1/,
    );
    await assert.rejects(
      async () =>
        scoreScreenshotSample({
          sample: sampleWith([{ id: "kirk", owned: true, level: 1, rank: 0, promotions: 0 }]),
          database: db,
          output: { elapsedMs: 1, officers: [] },
        }),
      /rank >= 1/,
    );
    await assert.rejects(
      async () =>
        scoreScreenshotSample({
          sample: sampleWith([ownedCard("kirk"), ownedCard("kirk")]),
          database: db,
          output: { elapsedMs: 1, officers: [] },
        }),
      /duplicate officer 'kirk'/,
    );

    const missingUnowned = scoreScreenshotSample({
      sample: sampleWith([ownedCard("kirk"), { id: "gorkon", owned: false }]),
      database: db,
      output: {
        elapsedMs: 8,
        officers: [{ id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 }],
      },
    });
    assert.ok(missingUnowned.missingOfficers.includes("gorkon"));
    assert.ok(missingUnowned.mismatches.some((item) => item.officerId === "gorkon" && item.expected === false));
  });

  it("rejects unsafe paths, empty screenshots, git failures, and in-repo sample leaks", async () => {
    const origRealpath = fsp.realpath.bind(fsp);
    fsp.realpath = (async (target: unknown, options?: unknown) => {
      if (String(target).includes("eperm-shot")) {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      }
      return origRealpath(target as never, options as never);
    }) as typeof fsp.realpath;
    try {
      await assert.rejects(
        assertScreenshotDirectorySafe({ screenshotDir: path.join(tmpdir(), "eperm-shot") }),
        /Unable to resolve screenshot path/,
      );
    } finally {
      fsp.realpath = origRealpath;
    }

    const origMissingRoot = fsp.realpath.bind(fsp);
    fsp.realpath = (async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }) as typeof fsp.realpath;
    try {
      await assert.rejects(
        assertScreenshotDirectorySafe({ screenshotDir: path.join(tmpdir(), "missing-root-shot") }),
        /Unable to resolve screenshot path/,
      );
    } finally {
      fsp.realpath = origMissingRoot;
    }

    const origStat = fsp.stat.bind(fsp);
    fsp.stat = (async (target: unknown, options?: unknown) => {
      if (String(target).endsWith(`${path.sep}.git`) || String(target).endsWith("/.git")) {
        throw Object.assign(new Error("stat denied"), { code: "EPERM" });
      }
      return origStat(target as never, options as never);
    }) as typeof fsp.stat;
    try {
      await assert.rejects(
        assertScreenshotDirectorySafe({ screenshotDir: path.join(tmpdir(), "ocr-stat-eperm") }),
        /Unable to locate the Git repository/,
      );
    } finally {
      fsp.stat = origStat;
    }

    const tempRoot = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-cov-"));
    try {
      const emptyDir = path.join(tempRoot, "empty");
      await fsp.mkdir(emptyDir, { recursive: true });
      await fsp.writeFile(path.join(emptyDir, "blank.png"), "");
      await fsp.mkdir(path.join(emptyDir, "not-a-file.png"));
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: emptyDir,
          sampleFiles: ["blank.png"],
          requireFilesOnDisk: true,
        }),
        /empty or not a regular file/,
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: emptyDir,
          sampleFiles: ["not-a-file.png"],
          requireFilesOnDisk: true,
        }),
        /empty or not a regular file/,
      );

      const fingerprintDir = path.join(tempRoot, "fingerprint");
      await fsp.mkdir(fingerprintDir);
      const origFingerprintStat = fsp.stat.bind(fsp);
      fsp.stat = (async (target: unknown, options?: unknown) => {
        if (String(target).endsWith("missing-fingerprint.png")) {
          return { isFile: () => true, size: 12, isDirectory: () => false };
        }
        return origFingerprintStat(target as never, options as never);
      }) as typeof fsp.stat;
      try {
        await assert.rejects(
          assertScreenshotDirectorySafe({
            screenshotDir: fingerprintDir,
            sampleFiles: ["missing-fingerprint.png"],
            requireFilesOnDisk: true,
          }),
          /Unable to verify screenshot content/,
        );
      } finally {
        fsp.stat = origFingerprintStat;
      }

      const parentDir = path.dirname(REPO_ROOT);
      await withoutGitEnv(async () => {
        await assert.rejects(
          assertScreenshotDirectorySafe({
            screenshotDir: parentDir,
            repoRoot: REPO_ROOT,
            sampleFiles: [repoSampleFromParent(path.join(REPO_ROOT, "data", "crew", "roster", "demo.yaml"))],
            requireFilesOnDisk: false,
          }),
          /protected repository path/,
        );
        await assert.rejects(
          assertScreenshotDirectorySafe({
            screenshotDir: parentDir,
            repoRoot: REPO_ROOT,
            sampleFiles: [repoSampleFromParent(path.join(REPO_ROOT, "package.json"))],
            requireFilesOnDisk: false,
          }),
          /tracked repository screenshot/,
        );
      });
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: parentDir,
          repoRoot: REPO_ROOT,
          sampleFiles: [repoSampleFromParent(path.join(REPO_ROOT, "package.json"))],
          requireFilesOnDisk: false,
          git: { listTrackedFiles: () => [], checkIgnored: () => false },
        }),
        /not gitignored/,
      );
      await assert.rejects(
        assertScreenshotDirectorySafe({
          screenshotDir: path.join(REPO_ROOT, "data", "crew", "poc-screenshots"),
          repoRoot: REPO_ROOT,
          sampleFiles: ["shot.png"],
          requireFilesOnDisk: false,
          git: {
            listTrackedFiles: () => [],
            checkIgnored: (_repo, rel) => rel.endsWith("/"),
          },
        }),
        /not gitignored/,
      );
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }

    await withoutGitEnv(async () => {
      const runner = createDefaultGitGuardrailRunner();
      const outside = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-nogit-"));
      try {
        await assert.rejects(
          async () => runner.listTrackedFiles(outside, "."),
          /Unable to inspect tracked files/,
        );
      } finally {
        await fsp.rm(outside, { recursive: true, force: true });
      }
      await withRestoredEnv(["PATH", "Path"], async () => {
        process.env.PATH = "";
        process.env.Path = "";
        await assert.rejects(
          async () => runner.checkIgnored(REPO_ROOT, "data/crew/poc-screenshots/"),
          /Unable to verify .gitignore status/,
        );
        await assert.rejects(
          async () => runner.listTrackedFiles(REPO_ROOT, "data/crew"),
          /Unable to inspect tracked files/,
        );
      });
    });

    assert.deepEqual(
      findTrackedScreenshotViolations(REPO_ROOT, ["data/crew"], {
        listTrackedFiles: () => ["data/crew/notes.md", "data/crew/shot.PNG", "clip.mov"],
      }).sort(),
      ["clip.mov", "data/crew/shot.PNG"],
    );
  });

  it("rejects an unused Windows drive as an unresolvable screenshot root", async (t) => {
    if (process.platform !== "win32") {
      t.skip("unused drive letters are relative names off Windows");
      return;
    }
    await assert.rejects(
      assertScreenshotDirectorySafe({ screenshotDir: missingDrivePath() }),
      /Unable to resolve screenshot path/,
    );
  });

  it("ranks passing adapters and formats FAIL reports with missing cold-start and no owned column", async () => {
    const db = await getDb();
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-rank-"));
    try {
      const manifest = batch(20);
      await writeShots(dir, manifest);
      const worse = predictions(manifest, { adapterId: "worse", label: "Worse" });
      worse.predictions[0] = {
        ...worse.predictions[0]!,
        officers: worse.predictions[0]!.officers.map((officer, index) =>
          index === 0 ? { ...officer, level: 1 } : officer,
        ),
      };
      const byAccuracy = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(predictions(manifest, { adapterId: "best-acc", label: "Best Acc" })),
          createJsonPredictionsAdapter(worse),
        ],
        database: db,
        now: () => new Date("2026-12-06T00:00:00.000Z"),
      });
      assert.equal(byAccuracy.recommendedAdapterId, "best-acc");

      const byCpu = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(predictions(manifest, { adapterId: "slow", perShotElapsedMs: 5000 })),
          createJsonPredictionsAdapter(predictions(manifest, { adapterId: "fast", perShotElapsedMs: 1000 })),
        ],
        database: db,
        now: () => new Date("2026-12-06T00:00:00.000Z"),
      });
      assert.equal(byCpu.recommendedAdapterId, "fast");

      const byWeight = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: dir,
        adapters: [
          createJsonPredictionsAdapter(predictions(manifest, { adapterId: "heavy", compressedModelWeightMb: 40 })),
          createJsonPredictionsAdapter(predictions(manifest, { adapterId: "light", compressedModelWeightMb: 10 })),
        ],
        database: db,
        now: () => new Date("2026-12-06T00:00:00.000Z"),
      });
      assert.equal(byWeight.recommendedAdapterId, "light");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }

    await assert.rejects(
      runOcrBenchmarkSuite({
        manifest: batch(1),
        screenshotDir: tmpdir(),
        adapters: [],
        database: db,
      }),
      /At least one OCR/,
    );

    const bare: OcrBenchmarkSuiteReport = {
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      datasetKind: "real-screenshots",
      sampleCount: 1,
      confidenceThreshold: 0.85,
      overallVerdict: "FAIL",
      recommendedAdapterId: null,
      adapters: [
        {
          adapterId: "bare",
          label: "Bare",
          strategy: "crop-ocr",
          runtimeDescription: "none",
          sampleCount: 1,
          correctFields: 0,
          totalFields: 0,
          fieldAccuracyPct: 0,
          byField: {
            officerId: { correct: 0, total: 0, accuracyPct: 100 },
            owned: { correct: 0, total: 0, accuracyPct: 100 },
            level: { correct: 0, total: 0, accuracyPct: 100 },
            rank: { correct: 0, total: 0, accuracyPct: 100 },
            promotions: { correct: 0, total: 0, accuracyPct: 100 },
          },
          totalReviewSeconds: 0,
          batchReviewMinutes: 0,
          avgReviewSecondsPerScreenshot: 0,
          reviewTimeSource: "estimated",
          compressedModelWeightMb: 1,
          cpuOnly: false,
          totalCpuMs: 0,
          avgCpuSecondsPerScreenshot: 0,
          p95CpuSecondsPerScreenshot: 0,
          maxCpuSecondsPerScreenshot: 0,
          lowConfidenceTotal: 0,
          missingOfficerCount: 0,
          extraOfficerCount: 0,
          unmatchedOfficerCount: 0,
          mismatches: [],
          sampleResults: [],
          criteria: {
            realDataset: true,
            minSamples: false,
            fieldAccuracy: false,
            batchReviewTime: false,
            coldStart: false,
            modelWeight: true,
            cpuOnly: false,
            cpuTimePerScreenshot: true,
          },
          verdict: "FAIL",
          unmetCriteria: ["synthetic"],
        },
      ],
    };
    const markdown = formatIssue85MarkdownReport(bare);
    assert.match(markdown, /POC VERDICT: FAIL/);
    assert.match(markdown, /missing \[FAIL\]/);
    assert.match(markdown, /\| Adapter \| `officerId` \| `level` \|/);
  });

  it("loads prediction and manifest files only when they are valid", async () => {
    const db = await getDb();
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-load-"));
    try {
      await assert.rejects(loadJsonPredictionsAdapter(path.join(dir, "missing.json")), /Could not read predictions/);
      await fsp.writeFile(path.join(dir, "bad.json"), "{", "utf8");
      await assert.rejects(loadJsonPredictionsAdapter(path.join(dir, "bad.json")), /Malformed JSON in predictions/);
      await fsp.writeFile(path.join(dir, "null.json"), "null\n", "utf8");
      await assert.rejects(loadJsonPredictionsAdapter(path.join(dir, "null.json")), /\(root\)/);
      await fsp.writeFile(path.join(dir, "partial.json"), "{\"schemaVersion\":2}\n", "utf8");
      await assert.rejects(loadJsonPredictionsAdapter(path.join(dir, "partial.json")), /schemaVersion/);

      await assert.rejects(loadBenchmarkManifest(path.join(dir, "missing-manifest.json")), /Could not read benchmark manifest/);
      await fsp.writeFile(path.join(dir, "bad-manifest.json"), "{", "utf8");
      await assert.rejects(loadBenchmarkManifest(path.join(dir, "bad-manifest.json")), /Malformed JSON in benchmark manifest/);
      await fsp.writeFile(path.join(dir, "null-manifest.json"), "null\n", "utf8");
      await assert.rejects(loadBenchmarkManifest(path.join(dir, "null-manifest.json")), /\(root\)/);
      await fsp.writeFile(path.join(dir, "partial-manifest.json"), "{\"schemaVersion\":1}\n", "utf8");
      await assert.rejects(loadBenchmarkManifest(path.join(dir, "partial-manifest.json")), /datasetKind/);

      const manifest = batch(1);
      const file = predictions(manifest);
      const adapter = createJsonPredictionsAdapter(file);
      await assert.rejects(
        adapter.extract({
          sample: { ...manifest.samples[0]!, id: "missing-shot" },
          screenshotPath: path.join(dir, "missing.png"),
          database: db,
        }),
        /missing sampleId 'missing-shot'/,
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports command spawn, JSON, and payload failures", async () => {
    const db = await getDb();
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-cmd-"));
    const sample = sampleWith([ownedCard("kirk")]);
    try {
      const missing = createCommandExtractorAdapter({
        id: "missing-bin",
        label: "Missing",
        strategy: "crop-ocr",
        command: path.join(dir, "missing-ocr-bin"),
        compressedModelWeightMb: 1,
        cpuOnly: true,
        runtimeDescription: "missing",
      });
      await assert.rejects(
        missing.extract({ sample, screenshotPath: path.join(dir, "shot.png"), database: db }),
        (err: unknown) => err instanceof OcrBenchmarkError && /failed to spawn/.test(err.message),
      );

      await fsp.writeFile(path.join(dir, "bad-json.mjs"), "process.stdout.write(\"not-json\");\n", "utf8");
      const badJson = createCommandExtractorAdapter({
        id: "bad-json",
        label: "Bad JSON",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [path.join(dir, "bad-json.mjs")],
        compressedModelWeightMb: 1,
        cpuOnly: true,
        runtimeDescription: "bad json",
      });
      await assert.rejects(
        badJson.extract({ sample, screenshotPath: path.join(dir, "shot.png"), database: db }),
        /invalid JSON/,
      );

      await fsp.writeFile(
        path.join(dir, "bad-payload.mjs"),
        "process.stdout.write(JSON.stringify({ officers: [{}] }));\n",
        "utf8",
      );
      const badPayload = createCommandExtractorAdapter({
        id: "bad-payload",
        label: "Bad Payload",
        strategy: "crop-ocr",
        command: process.execPath,
        args: [path.join(dir, "bad-payload.mjs")],
        compressedModelWeightMb: 1,
        cpuOnly: true,
        runtimeDescription: "bad payload",
      });
      await assert.rejects(
        badPayload.extract({ sample, screenshotPath: path.join(dir, "shot.png"), database: db }),
        /malformed extraction payload/,
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to child.kill when taskkill cannot be spawned", async () => {
    if (process.platform !== "win32") return;
    const db = await getDb();
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-taskkill-"));
    const pidFile = path.join(dir, "sleeper.pid");
    const sleeper = path.join(dir, "sleeper.mjs");
    await fsp.writeFile(
      sleeper,
      [
        "import { writeFileSync } from \"node:fs\";",
        "const pidFile = process.env[\"STFC_OCR_PID_FILE\"];",
        "if (!pidFile) throw new Error(\"missing pid file\");",
        "writeFileSync(pidFile, String(process.pid));",
        "setInterval(() => undefined, 1000);",
        "",
      ].join("\n"),
      "utf8",
    );
    const signals = new EventEmitter();
    let pid = 0;
    try {
      await withRestoredEnv(["PATH", "Path"], async () => {
        process.env.PATH = "";
        process.env.Path = "";
        const adapter = createCommandExtractorAdapter({
          id: "taskkill-fallback",
          label: "Taskkill fallback",
          strategy: "crop-ocr",
          command: process.execPath,
          args: [sleeper],
          compressedModelWeightMb: 1,
          cpuOnly: true,
          runtimeDescription: "taskkill fallback",
          timeoutMs: 60_000,
          env: { STFC_OCR_PID_FILE: pidFile },
          signalSource: signals,
        });
        const pending = adapter.extract({
          sample: sampleWith([ownedCard("kirk")]),
          screenshotPath: path.join(dir, "shot.png"),
          database: db,
        });
        const started = Date.now();
        while (!existsSync(pidFile)) {
          if (Date.now() - started > 10_000) throw new Error("sleeper did not start");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        pid = Number(await fsp.readFile(pidFile, "utf8"));
        signals.emit("SIGTERM");
        await assert.rejects(pending, (err: unknown) => {
          assert.ok(err instanceof OcrBenchmarkCancelledError);
          assert.equal(err.exitCode, 143);
          return true;
        });
      });
    } finally {
      if (pid > 0) killPid(pid);
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("cleans POSIX process trees on cancellation, timeout, and missing /proc", async () => {
    const db = await getDb();
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "stfc-ocr-posix-"));
    const pidFile = path.join(dir, "sleeper.pid");
    const sleeper = path.join(dir, "sleeper.mjs");
    await fsp.writeFile(
      sleeper,
      [
        "import { writeFileSync } from \"node:fs\";",
        "const pidFile = process.env[\"STFC_OCR_PID_FILE\"];",
        "if (!pidFile) throw new Error(\"missing pid file\");",
        "writeFileSync(pidFile, String(process.pid));",
        "process.on(\"SIGINT\", () => undefined);",
        "process.on(\"SIGTERM\", () => undefined);",
        "setInterval(() => undefined, 1000);",
        "",
      ].join("\n"),
      "utf8",
    );
    const sample = sampleWith([ownedCard("kirk")]);
    const originalKill = ChildProcess.prototype.kill;
    const pids: number[] = [];
    const restoreProcessKill = installProcessKillGuard(pids);
    try {
      await withPlatform("linux", async () => {
        const restore = installProcMock(pidFile, 3);
        ChildProcess.prototype.kill = function noopKill() {
          return true;
        };
        try {
          const signals = new EventEmitter();
          const adapter = createCommandExtractorAdapter({
            id: "posix-cancel",
            label: "POSIX cancel",
            strategy: "crop-ocr",
            command: process.execPath,
            args: [sleeper],
            compressedModelWeightMb: 1,
            cpuOnly: true,
            runtimeDescription: "posix cancel",
            timeoutMs: 60_000,
            env: { STFC_OCR_PID_FILE: pidFile },
            signalSource: signals,
          });
          const pending = adapter.extract({
            sample,
            screenshotPath: path.join(dir, "shot.png"),
            database: db,
          });
          const started = Date.now();
          while (!existsSync(pidFile)) {
            if (Date.now() - started > 10_000) throw new Error("sleeper did not start");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          pids.push(Number(await fsp.readFile(pidFile, "utf8")));
          signals.emit("SIGINT");
          signals.emit("SIGINT");
          await assert.rejects(pending, (err: unknown) => {
            assert.ok(err instanceof OcrBenchmarkCancelledError);
            assert.equal(err.signal, "SIGINT");
            assert.equal(err.exitCode, 130);
            return true;
          });
        } finally {
          ChildProcess.prototype.kill = originalKill;
          restore();
        }

        const restoreThrow = installProcMock(pidFile, 99);
        fsp.readdir = (async () => {
          throw Object.assign(new Error("no proc"), { code: "ENOENT" });
        }) as typeof fsp.readdir;
        try {
          await fsp.rm(pidFile, { force: true });
          let fire: (() => void) | undefined;
          const adapter = createCommandExtractorAdapter({
            id: "posix-noproc",
            label: "POSIX no proc",
            strategy: "crop-ocr",
            command: process.execPath,
            args: [sleeper],
            compressedModelWeightMb: 1,
            cpuOnly: true,
            runtimeDescription: "posix no proc",
            timeoutMs: 60_000,
            env: { STFC_OCR_PID_FILE: pidFile },
            timeoutScheduler: (callback) => {
              fire = callback;
              return setTimeout(callback, 60_000);
            },
          });
          const pending = adapter.extract({
            sample,
            screenshotPath: path.join(dir, "shot.png"),
            database: db,
          });
          const started = Date.now();
          while (!existsSync(pidFile)) {
            if (Date.now() - started > 10_000) throw new Error("sleeper did not start");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          pids.push(Number(await fsp.readFile(pidFile, "utf8")));
          fire?.();
          await assert.rejects(pending, /timed out after 60000ms/);
        } finally {
          restoreThrow();
        }

        const restoreSurvive = installProcMock(pidFile, 2);
        try {
          await fsp.rm(pidFile, { force: true });
          let fire: (() => void) | undefined;
          const adapter = createCommandExtractorAdapter({
            id: "posix-survive",
            label: "POSIX survive",
            strategy: "crop-ocr",
            command: process.execPath,
            args: [sleeper],
            compressedModelWeightMb: 1,
            cpuOnly: true,
            runtimeDescription: "posix survive",
            timeoutMs: 60_000,
            env: { STFC_OCR_PID_FILE: pidFile },
            timeoutScheduler: (callback) => {
              fire = callback;
              return setTimeout(callback, 60_000);
            },
          });
          const pending = adapter.extract({
            sample,
            screenshotPath: path.join(dir, "shot.png"),
            database: db,
          });
          const started = Date.now();
          while (!existsSync(pidFile)) {
            if (Date.now() - started > 10_000) throw new Error("sleeper did not start");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          pids.push(Number(await fsp.readFile(pidFile, "utf8")));
          fire?.();
          await assert.rejects(pending, /timed out after 60000ms/);
        } finally {
          restoreSurvive();
        }
      });
    } finally {
      ChildProcess.prototype.kill = originalKill;
      restoreProcessKill();
      for (const pid of pids) {
        if (Number.isSafeInteger(pid) && pid > 0) await killPid(pid);
      }
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses the default CLI writer and the tsx main-module entry", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const help = await runOcrBenchmarkCli(["--help"]);
      assert.equal(help.exitCode, 0);
      assert.match(stdout.join(""), /Usage:/);
      const bad = await runOcrBenchmarkCli(["--nope"]);
      assert.equal(bad.exitCode, 2);
      assert.match(stderr.join(""), /Unknown argument/);
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }

    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", path.join(REPO_ROOT, "scripts", "ocr-benchmark.ts"), "--help"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /Usage:/);
  });
});
