#!/usr/bin/env node
/**
 * Issue #85 local OCR / multimodal-vision benchmark spike runner.
 *
 * Evaluates crop-OCR vs. multimodal-vision extractor adapters against a local
 * gitignored directory of operator-provided iPhone screenshots + ground-truth
 * manifest, and emits a copy-ready Markdown report for GitHub issue #85.
 *
 * USAGE
 *   node scripts/ocr-benchmark.ts --dry-run [--json] [--strict-gate]
 *   node scripts/ocr-benchmark.ts --init-template data/crew/poc-screenshots
 *   node scripts/ocr-benchmark.ts --dir data/crew/poc-screenshots \
 *     --crop-predictions data/crew/poc-screenshots/crop-predictions.json \
 *     --vision-predictions data/crew/poc-screenshots/vision-predictions.json \
 *     [--out data/crew/poc-screenshots/issue-85-report.md]
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_OFFICER_DATABASE_PATH, loadOfficerDatabase } from "../src/crew/database.ts";
import {
  assertScreenshotDirectorySafe,
  createCommandExtractorAdapter,
  createStarterManifestTemplate,
  createSyntheticDryRunBundle,
  formatIssue85MarkdownReport,
  loadBenchmarkManifest,
  loadJsonPredictionsAdapter,
  OCR_POC_ACCEPTANCE_BAR,
  OcrBenchmarkCancelledError,
  runOcrBenchmarkSuite,
  type GitGuardrailRunner,
  type OcrBenchmarkSuiteReport,
  type OcrExtractorAdapter,
} from "../src/crew/ocrBenchmark.ts";

export interface BenchmarkCliWriter {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface BenchmarkCliOptions {
  repoRoot?: string;
  cwd?: string;
  now?: () => Date;
  writer?: BenchmarkCliWriter;
  git?: GitGuardrailRunner;
  requireFilesOnDisk?: boolean;
}

export interface BenchmarkCliResult {
  exitCode: number;
  report?: OcrBenchmarkSuiteReport;
}

interface ParsedCliArgs {
  help: boolean;
  dryRun: boolean;
  strictGate: boolean;
  json: boolean;
  force: boolean;
  initTemplateDir?: string;
  screenshotDir: string;
  screenshotDirExplicit: boolean;
  manifestPath?: string;
  officersPath: string;
  officersPathExplicit: boolean;
  outPath?: string;
  confidenceThreshold?: number;
  cropPredictionsPath?: string;
  visionPredictionsPath?: string;
  cropCmd?: string;
  cropArgs: string[];
  cropModelMb?: number;
  cropColdStartSeconds?: number;
  cropReviewSeconds?: number;
  cropCpuOnly: boolean;
  visionCmd?: string;
  visionArgs: string[];
  visionModelMb?: number;
  visionColdStartSeconds?: number;
  visionReviewSeconds?: number;
  visionCpuOnly: boolean;
}

const DEFAULT_SCREENSHOT_DIR = "data/crew/poc-screenshots";

function formatUsage(): string {
  return [
    "Usage: node scripts/ocr-benchmark.ts [options]",
    "",
    "Modes:",
    "  --dry-run                         Run deterministic synthetic dry-run fixture (NEVER passes #85 gate)",
    "  --init-template <dir>             Write starter 20-shot manifest.json into a gitignored directory",
    "  --dir <dir>                       Local gitignored screenshot directory (default: data/crew/poc-screenshots)",
    "",
    "Adapters (real-screenshot mode requires at least one):",
    "  --crop-predictions <file>         Precomputed JSON predictions for crop-OCR adapter",
    "  --vision-predictions <file>       Precomputed JSON predictions for multimodal-vision adapter",
    "  --crop-cmd <executable>           Local CPU command for crop-OCR (requires --crop-model-mb)",
    "  --crop-arg <arg>                  Extra argument for --crop-cmd (repeatable)",
    "  --crop-model-mb <number>          Compressed model weight in MB for --crop-cmd",
    "  --crop-cold-start-seconds <number> Measured crop-OCR cold-start seconds",
    "  --crop-cpu-only                  Certify the crop-OCR command runs only on CPU",
    "  --crop-review-seconds <number>    Measured batch human review seconds for --crop-cmd",
    "  --vision-cmd <executable>         Local CPU command for multimodal-vision (requires --vision-model-mb)",
    "  --vision-arg <arg>                Extra argument for --vision-cmd (repeatable)",
    "  --vision-model-mb <number>        Compressed model weight in MB for --vision-cmd",
    "  --vision-cold-start-seconds <number> Measured vision cold-start seconds",
    "  --vision-cpu-only                Certify the vision command runs only on CPU",
    "  --vision-review-seconds <number>  Measured batch human review seconds for --vision-cmd",
    "",
    "Other options:",
    "  --manifest <file>                 Override manifest path (default: <dir>/manifest.json)",
    "  --officers <file>                 Override officer DB path (default: data/crew/officers.json)",
    "  --confidence-threshold <0..1>     Low-confidence flag threshold (default: 0.85)",
    "  --out <file>                      Write report output to file in addition to stdout",
    "  --json                            Emit structured JSON instead of Markdown",
    "  --strict-gate                     Exit 1 unless overallVerdict is PASS (fails dry-run too)",
    "  --force                           Overwrite existing manifest.json with --init-template",
    "  -h, --help                        Show this help text",
    "",
    `Issue #85 bar: >=${OCR_POC_ACCEPTANCE_BAR.minSampleCount} real iPhone screenshots, >=${OCR_POC_ACCEPTANCE_BAR.minFieldAccuracyPct}% field accuracy, <${OCR_POC_ACCEPTANCE_BAR.maxBatchReviewMinutes} min review/batch, <=${OCR_POC_ACCEPTANCE_BAR.maxColdStartSeconds}s cold start, <=${OCR_POC_ACCEPTANCE_BAR.maxModelWeightMb} MB model, <=${OCR_POC_ACCEPTANCE_BAR.maxCpuSecondsPerScreenshot}s CPU/shot.`,
  ].join("\n");
}

function parseNumberFlag(flag: string, raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    throw new CliUsageError(`${flag} requires a numeric value.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new CliUsageError(`${flag} must be a non-negative finite number (got '${raw}').`);
  }
  return value;
}

function requireFlagValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.trim() === "") {
    throw new CliUsageError(`${flag} requires a value.`);
  }
  return value;
}

class CliUsageError extends Error {
  override readonly name = "CliUsageError";
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    help: false,
    dryRun: false,
    strictGate: false,
    json: false,
    force: false,
    screenshotDir: DEFAULT_SCREENSHOT_DIR,
    screenshotDirExplicit: false,
    officersPath: DEFAULT_OFFICER_DATABASE_PATH,
    officersPathExplicit: false,
    cropArgs: [],
    visionArgs: [],
    cropCpuOnly: false,
    visionCpuOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    switch (token) {
      case "-h":
      case "--help":
        parsed.help = true;
        break;
      case "--dry-run":
        parsed.dryRun = true;
        break;
      case "--strict-gate":
        parsed.strictGate = true;
        break;
      case "--json":
        parsed.json = true;
        break;
      case "--force":
        parsed.force = true;
        break;
      case "--init-template":
        parsed.initTemplateDir = requireFlagValue(token, argv[++i]);
        break;
      case "--dir":
        parsed.screenshotDir = requireFlagValue(token, argv[++i]);
        parsed.screenshotDirExplicit = true;
        break;
      case "--manifest":
        parsed.manifestPath = requireFlagValue(token, argv[++i]);
        break;
      case "--officers":
        parsed.officersPath = requireFlagValue(token, argv[++i]);
        parsed.officersPathExplicit = true;
        break;
      case "--out":
        parsed.outPath = requireFlagValue(token, argv[++i]);
        break;
      case "--confidence-threshold": {
        const threshold = parseNumberFlag(token, argv[++i]);
        if (threshold > 1) {
          throw new CliUsageError(`${token} must be between 0 and 1 (got ${threshold}).`);
        }
        parsed.confidenceThreshold = threshold;
        break;
      }
      case "--crop-predictions":
        parsed.cropPredictionsPath = requireFlagValue(token, argv[++i]);
        break;
      case "--vision-predictions":
        parsed.visionPredictionsPath = requireFlagValue(token, argv[++i]);
        break;
      case "--crop-cmd":
        parsed.cropCmd = requireFlagValue(token, argv[++i]);
        break;
      case "--crop-arg":
        parsed.cropArgs.push(requireFlagValue(token, argv[++i]));
        break;
      case "--crop-model-mb":
        parsed.cropModelMb = parseNumberFlag(token, argv[++i]);
        break;
      case "--crop-cold-start-seconds":
        parsed.cropColdStartSeconds = parseNumberFlag(token, argv[++i]);
        break;
      case "--crop-review-seconds":
        parsed.cropReviewSeconds = parseNumberFlag(token, argv[++i]);
        break;
      case "--crop-cpu-only":
        parsed.cropCpuOnly = true;
        break;
      case "--vision-cmd":
        parsed.visionCmd = requireFlagValue(token, argv[++i]);
        break;
      case "--vision-arg":
        parsed.visionArgs.push(requireFlagValue(token, argv[++i]));
        break;
      case "--vision-model-mb":
        parsed.visionModelMb = parseNumberFlag(token, argv[++i]);
        break;
      case "--vision-cold-start-seconds":
        parsed.visionColdStartSeconds = parseNumberFlag(token, argv[++i]);
        break;
      case "--vision-review-seconds":
        parsed.visionReviewSeconds = parseNumberFlag(token, argv[++i]);
        break;
      case "--vision-cpu-only":
        parsed.visionCpuOnly = true;
        break;
      default:
        throw new CliUsageError(`Unknown argument '${token}'. Pass --help for usage.`);
    }
  }

  return parsed;
}

export async function runOcrBenchmarkCli(
  argv: readonly string[],
  opts: BenchmarkCliOptions = {},
): Promise<BenchmarkCliResult> {
  const writer: BenchmarkCliWriter = opts.writer ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  const repoRoot = opts.repoRoot ?? path.resolve(import.meta.dirname, "..");
  const callerRoot = opts.cwd ?? process.cwd();
  const resolveExplicitPath = (rawPath: string): string =>
    path.resolve(callerRoot, rawPath);

  let args: ParsedCliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    writer.stderr(`ERROR: ${detail}\n\n${formatUsage()}\n`);
    return { exitCode: 2 };
  }
  const screenshotDir = path.resolve(
    args.screenshotDirExplicit ? callerRoot : repoRoot,
    args.screenshotDir,
  );

  if (args.help) {
    writer.stdout(`${formatUsage()}\n`);
    return { exitCode: 0 };
  }

  try {
    if (args.initTemplateDir) {
      const targetDir = resolveExplicitPath(args.initTemplateDir);
      await assertScreenshotDirectorySafe({
        screenshotDir: targetDir,
        repoRoot,
        requireFilesOnDisk: false,
        git: opts.git,
      });

      const manifestFile = path.join(targetDir, "manifest.json");
      if (!args.force) {
        try {
          await fs.access(manifestFile);
          writer.stderr(
            `ERROR: '${manifestFile}' already exists. Pass --force to overwrite the template.\n`,
          );
          return { exitCode: 1 };
        } catch {
          // Does not exist yet; proceed.
        }
      }

      await fs.mkdir(targetDir, { recursive: true });
      const template = createStarterManifestTemplate(OCR_POC_ACCEPTANCE_BAR.minSampleCount);
      await fs.writeFile(manifestFile, `${JSON.stringify(template, null, 2)}\n`, "utf8");
      writer.stdout(
        `Initialized starter #85 benchmark manifest at ${manifestFile}.\n` +
          "Drop 20 real iPhone screenshots into this gitignored directory, update groundTruth labels, and run without --dry-run.\n",
      );
      return { exitCode: 0 };
    }

    const database = await loadOfficerDatabase(
      args.officersPathExplicit
        ? resolveExplicitPath(args.officersPath)
        : path.resolve(repoRoot, args.officersPath),
    );

    let report: OcrBenchmarkSuiteReport;
    if (args.dryRun) {
      const bundle = createSyntheticDryRunBundle();
      report = await runOcrBenchmarkSuite({
        manifest: bundle.manifest,
        screenshotDir,
        adapters: bundle.adapters,
        database,
        repoRoot,
        confidenceThreshold: args.confidenceThreshold,
        now: opts.now,
        requireFilesOnDisk: false,
        git: opts.git,
      });
    } else {
      const adapters: OcrExtractorAdapter[] = [];
      if (args.cropPredictionsPath) {
        adapters.push(
          await loadJsonPredictionsAdapter(resolveExplicitPath(args.cropPredictionsPath)),
        );
      }
      if (args.visionPredictionsPath) {
        adapters.push(
          await loadJsonPredictionsAdapter(resolveExplicitPath(args.visionPredictionsPath)),
        );
      }
      if (args.cropCmd) {
        if (args.cropModelMb === undefined) {
          throw new CliUsageError("--crop-cmd requires --crop-model-mb <number>.");
        }
        adapters.push(
          createCommandExtractorAdapter({
            id: "crop-ocr-cli",
            label: "Crop OCR (local CLI)",
            strategy: "crop-ocr",
            command: args.cropCmd,
            args: args.cropArgs,
            compressedModelWeightMb: args.cropModelMb,
            cpuOnly: args.cropCpuOnly,
            runtimeDescription: `local CPU command: ${args.cropCmd}`,
            coldStartSeconds: args.cropColdStartSeconds,
            batchReviewSeconds: args.cropReviewSeconds,
          }),
        );
      }
      if (args.visionCmd) {
        if (args.visionModelMb === undefined) {
          throw new CliUsageError("--vision-cmd requires --vision-model-mb <number>.");
        }
        adapters.push(
          createCommandExtractorAdapter({
            id: "multimodal-vision-cli",
            label: "Multimodal Vision (local CLI)",
            strategy: "multimodal-vision",
            command: args.visionCmd,
            args: args.visionArgs,
            compressedModelWeightMb: args.visionModelMb,
            cpuOnly: args.visionCpuOnly,
            runtimeDescription: `local CPU command: ${args.visionCmd}`,
            coldStartSeconds: args.visionColdStartSeconds,
            batchReviewSeconds: args.visionReviewSeconds,
          }),
        );
      }

      if (adapters.length === 0) {
        throw new CliUsageError(
          "No adapters configured. Supply --crop-predictions/--vision-predictions or --crop-cmd/--vision-cmd, or pass --dry-run.",
        );
      }

      const resolvedDir = screenshotDir;
      const manifestPath = args.manifestPath
        ? resolveExplicitPath(args.manifestPath)
        : path.join(resolvedDir, "manifest.json");
      const manifest = await loadBenchmarkManifest(manifestPath);

      report = await runOcrBenchmarkSuite({
        manifest,
        screenshotDir: resolvedDir,
        adapters,
        database,
        repoRoot,
        confidenceThreshold: args.confidenceThreshold,
        now: opts.now,
        git: opts.git,
      });
    }

    const rendered = args.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatIssue85MarkdownReport(report);

    if (args.outPath) {
      const resolvedOut = resolveExplicitPath(args.outPath);
      await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
      await fs.writeFile(resolvedOut, rendered, { encoding: "utf8", flag: "wx" });
    }

    writer.stdout(rendered);

    if (report.overallVerdict === "PASS") {
      return { exitCode: 0, report };
    }
    if (report.overallVerdict === "DRY_RUN_ONLY") {
      return { exitCode: args.strictGate ? 1 : 0, report };
    }
    return { exitCode: 1, report };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    writer.stderr(`ERROR: ${detail}\n`);
    if (err instanceof OcrBenchmarkCancelledError) {
      return { exitCode: err.exitCode };
    }
    return { exitCode: err instanceof CliUsageError ? 2 : 1 };
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runOcrBenchmarkCli(process.argv.slice(2)).then(
    (res) => {
      process.exitCode = res.exitCode;
    },
    (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`FATAL: ${detail}\n`);
      process.exitCode = 1;
    },
  );
}
