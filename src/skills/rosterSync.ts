import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  extractRosterObservations,
  mergeRosterWithOcr,
  type OcrExtractor,
  type OcrExtractionResult,
} from "../crew/ocr.ts";
import { loadOfficerDatabase } from "../crew/database.ts";
import { diffRosters } from "../crew/diff.ts";
import { loadRoster, RosterFileError, saveRoster } from "../crew/roster.ts";
import { exportSpocksClubRoster } from "../crew/spocksClub.ts";
import {
  captureRefsFromMetadata,
  createAndPushRosterSyncBranch,
  openRosterSyncDraftPr,
  prepareRosterSyncBaseCheckout,
  recoverRosterSyncBaseCheckout,
  renderRosterSyncPrBody,
  RosterSyncError,
  type CommandRunner,
} from "../crew/rosterSync.ts";
import {
  createR2CaptureSourceFromEnv,
  isValidR2CaptureBatch,
  loadR2CaptureManifest,
  R2CaptureError,
  type R2CaptureMetadata,
  type R2CaptureSource,
} from "../crew/r2Capture.ts";

type Writer = {
  log: (...parts: unknown[]) => void;
  error: (...parts: unknown[]) => void;
};

export interface RosterSyncOptions {
  argv?: string[];
  rosterDir?: string;
  officerDatabasePath?: string;
  metadataDir?: string;
  captureBatch?: string;
  metadataRevision?: string;
  captureClassification?: "roster";
  captureSelectionApproved?: boolean;
  completeSnapshotApproved?: boolean;
  restoreHistory?: boolean;
  screenshotsDir?: string;
  now?: () => Date;
  writer?: Writer;
  extractor?: OcrExtractor;
  r2Source?: R2CaptureSource;
  commandRunner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
}

interface ParsedFlags {
  values: Record<string, string>;
  bools: Record<string, boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "dry-run",
  "open-pr",
  "capture-selection-approved",
  "complete-snapshot-approved",
  "restore-history",
]);
const VALUE_FLAGS = new Set([
  "account",
  "mode",
  "screenshots",
  "metadata-dir",
  "capture-batch",
  "metadata-revision",
  "capture-classification",
  "out",
]);

function parseFlags(args: string[]): ParsedFlags {
  const values: Record<string, string> = {};
  const bools: Record<string, boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) {
      throw new RosterSyncError(`Unexpected positional argument '${arg}'.`);
    }
    const key = arg.slice(2);
    if (key.includes("=")) {
      const eq = key.indexOf("=");
      const name = key.slice(0, eq);
      const rawValue = key.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(name)) {
        if (rawValue !== "true" && rawValue !== "false") {
          throw new RosterSyncError(`Expected --${name}=true or --${name}=false.`);
        }
        bools[name] = rawValue === "true";
      } else if (VALUE_FLAGS.has(name) && rawValue.length > 0) {
        values[name] = rawValue;
      } else if (VALUE_FLAGS.has(name)) {
        throw new RosterSyncError(`Expected a non-empty value for --${name}.`);
      } else {
        throw new RosterSyncError(`Unknown roster-sync argument '--${name}'.`);
      }
      continue;
    }
    if (!BOOLEAN_FLAGS.has(key) && !VALUE_FLAGS.has(key)) {
      throw new RosterSyncError(`Unknown roster-sync argument '--${key}'.`);
    }
    if (BOOLEAN_FLAGS.has(key)) {
      const next = args[i + 1];
      if (next === "true" || next === "false") {
        bools[key] = next === "true";
        i++;
      } else if (next && !next.startsWith("--")) {
        throw new RosterSyncError(
          `Expected --${key}=true or --${key}=false; received '${next}'.`,
        );
      } else {
        bools[key] = true;
      }
      continue;
    }
    const next = args[i + 1];
    if (next && !next.startsWith("--") && next.length > 0) {
      values[key] = next;
      i++;
    } else {
      throw new RosterSyncError(`Expected a non-empty value for --${key}.`);
    }
  }
  return { values, bools };
}

async function resolveScreenshots(
  screenshotPath: string,
): Promise<string[]> {
  let stat;
  try {
    stat = await fs.lstat(screenshotPath);
  } catch (err) {
    throw new RosterSyncError(
      `Could not read screenshots path '${screenshotPath}': ${(err as Error).message}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new RosterSyncError("Screenshot paths must not be symbolic links.");
  }
  if (stat.isFile()) return [screenshotPath];
  if (!stat.isDirectory()) {
    throw new RosterSyncError("Screenshot path must be a file or directory.");
  }
  const entries = await fs.readdir(screenshotPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .filter((entry) => /\.(?:png|jpe?g|webp|txt|json)$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => path.join(screenshotPath, entry.name));
}

function captureExtension(capture: R2CaptureMetadata): string {
  if (capture.mime_type === "image/jpeg") return ".jpg";
  if (capture.mime_type === "image/webp") return ".webp";
  return ".png";
}

function normalizeCanonicalPath(targetPath: string): string {
  const resolved = path.normalize(path.resolve(targetPath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function canonicalizeExistingPrefix(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const suffix: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      return normalizeCanonicalPath(
        path.join(await fs.realpath(cursor), ...suffix.reverse()),
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw err;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function assertSafeExportPath(
  exportPath: string,
  rosterPath: string,
): Promise<void> {
  const exportResolved = path.resolve(exportPath);
  let exportStat;
  try {
    exportStat = await fs.lstat(exportResolved, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (exportStat?.isSymbolicLink()) {
    throw new RosterSyncError("--out must not be a symbolic link.");
  }

  let cursor = path.dirname(exportResolved);
  const root = path.parse(cursor).root;
  while (true) {
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (stat?.isSymbolicLink()) {
      throw new RosterSyncError("--out must not use a symbolic-link parent.");
    }
    if (cursor === root) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const [canonicalExport, canonicalRoster] = await Promise.all([
    canonicalizeExistingPrefix(exportResolved),
    canonicalizeExistingPrefix(rosterPath),
  ]);
  if (canonicalExport === canonicalRoster) {
    throw new RosterSyncError("--out must not overwrite the generated roster YAML.");
  }

  let rosterStat;
  try {
    rosterStat = await fs.stat(path.resolve(rosterPath), { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (
    exportStat &&
    rosterStat &&
    String(exportStat.dev) === String(rosterStat.dev) &&
    String(exportStat.ino) === String(rosterStat.ino)
  ) {
    throw new RosterSyncError(
      "--out must not reference the generated roster YAML by hard link.",
    );
  }
}

export async function rosterSync(
  opts: RosterSyncOptions = {},
): Promise<{ result: unknown; exitCode: number }> {
  const argv = opts.argv ?? process.argv.slice(3);
  const writer = opts.writer ?? console;
  const rosterDir = opts.rosterDir ?? process.env.STFC_ROSTER_DIR ?? "data/crew/roster";
  const officerDatabasePath =
    opts.officerDatabasePath ?? process.env.STFC_OFFICERS_PATH ?? "data/crew/officers.json";
  const now = opts.now ?? (() => new Date());
  const env = opts.env ?? process.env;

  try {
    const parsed = parseFlags(argv);
    const account = parsed.values.account?.trim();
    if (!account || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(account)) {
      writer.error("roster-sync requires --account <1..64-character-portable-name>");
      return { result: { error: "missing-or-invalid-account" }, exitCode: 2 };
    }
    const mode = parsed.values.mode?.trim() ?? "diff";
    if (mode !== "diff" && mode !== "overwrite") {
      writer.error("--mode must be diff or overwrite");
      return { result: { error: "invalid-mode" }, exitCode: 2 };
    }
    const dryRun = parsed.bools["dry-run"] ?? false;
    const openPr = parsed.bools["open-pr"] ?? false;
    if (openPr && account.includes("..")) {
      writer.error("roster-sync --open-pr requires an account valid for a Git ref");
      return { result: { error: "missing-or-invalid-account" }, exitCode: 2 };
    }
    const screenshots = parsed.values.screenshots?.trim()
      ?? opts.screenshotsDir;
    const metadataDir = parsed.values["metadata-dir"]?.trim()
      ?? opts.metadataDir;
    const captureBatch = parsed.values["capture-batch"]?.trim()
      ?? opts.captureBatch;
    const metadataRevision = parsed.values["metadata-revision"]?.trim()
      ?? opts.metadataRevision;
    const captureClassification = parsed.values["capture-classification"]?.trim()
      ?? opts.captureClassification;
    const captureSelectionApproved =
      parsed.bools["capture-selection-approved"] ??
      opts.captureSelectionApproved ??
      false;
    const completeSnapshotApproved =
      parsed.bools["complete-snapshot-approved"] ??
      opts.completeSnapshotApproved ??
      false;
    const restoreHistory =
      parsed.bools["restore-history"] ??
      opts.restoreHistory ??
      false;
    const exportOutFile = parsed.values.out?.trim();

    if (screenshots && metadataDir) {
      writer.error(
        "roster-sync requires exactly one source: --screenshots or --metadata-dir.",
      );
      return { result: { error: "ambiguous-screenshot-source" }, exitCode: 2 };
    }
    if (!screenshots && !metadataDir) {
      writer.error("roster-sync requires --screenshots <path> or --metadata-dir <path>");
      return { result: { error: "missing-screenshot-source" }, exitCode: 2 };
    }
    if (metadataDir && !screenshots && (
      captureClassification !== "roster" ||
      !captureBatch ||
      !isValidR2CaptureBatch(captureBatch) ||
      !metadataRevision ||
      !/^[0-9a-f]{40}$/i.test(metadataRevision)
    )) {
      writer.error(
        "R2 roster sync requires --capture-classification roster, --capture-batch YYYY-MM-DD, and --metadata-revision <40-character SHA>",
      );
      return { result: { error: "missing-or-invalid-capture-contract" }, exitCode: 2 };
    }
    if (
      screenshots &&
      (
        captureClassification !== undefined ||
        captureBatch !== undefined ||
        metadataRevision !== undefined ||
        captureSelectionApproved ||
        restoreHistory
      )
    ) {
      writer.error(
        "R2 capture provenance flags require --metadata-dir and cannot be used with local screenshots.",
      );
      return { result: { error: "invalid-local-capture-provenance" }, exitCode: 2 };
    }
    if (mode === "overwrite" && !completeSnapshotApproved) {
      writer.error(
        "roster-sync overwrite requires --complete-snapshot-approved=true after the input is reviewed as a complete roster snapshot.",
      );
      return { result: { error: "missing-complete-snapshot-approval" }, exitCode: 2 };
    }

    const selectedCaptureBatch = metadataDir ? captureBatch : undefined;
    const selectedMetadataRevision = metadataDir ? metadataRevision : undefined;

    const rosterPath = path.join(rosterDir, `${account}.yaml`);
    if (exportOutFile) {
      try {
        await assertSafeExportPath(exportOutFile, rosterPath);
      } catch (err) {
        if (!(err instanceof RosterSyncError)) throw err;
        writer.error(err.message);
        return { result: { error: "invalid-export-output" }, exitCode: 2 };
      }
    }
    if (openPr && !dryRun) {
      await prepareRosterSyncBaseCheckout({
        account,
        rosterPath,
        runner: opts.commandRunner,
      });
    }
    let originalRosterContents: string | undefined;
    if (openPr && !dryRun) {
      try {
        originalRosterContents = await fs.readFile(rosterPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    let existingRoster;
    let rosterExists = true;
    try {
      existingRoster = await loadRoster(rosterPath);
    } catch (err) {
      if (
        err instanceof RosterFileError &&
        /\bENOENT\b/.test(err.message)
      ) {
        rosterExists = false;
        existingRoster = {
          account,
          last_updated: now().toISOString(),
          officers: [],
        };
      } else {
        throw err;
      }
    }
    const database = await loadOfficerDatabase(officerDatabasePath);

    let screenshotPaths: string[] = [];
    let captures: R2CaptureMetadata[] = [];
    let temporaryDirectory: string | undefined;

    let extraction: OcrExtractionResult;
    try {
      if (screenshots) {
        screenshotPaths = await resolveScreenshots(screenshots);
      } else if (metadataDir) {
        captures = await loadR2CaptureManifest({
          metadataDir,
          account,
          classification: "roster",
          batch: captureBatch!,
          producerSelectionApproved: captureSelectionApproved,
          completeSnapshotApproved: mode === "overwrite" && completeSnapshotApproved,
        });
        if (captures.length === 0) {
          writer.error(`No eligible roster-class R2 captures found for account '${account}'.`);
          return { result: { error: "no-captures" }, exitCode: 1 };
        }
        const rosterFreshness = Date.parse(existingRoster.last_updated);
        if (rosterExists && !restoreHistory) {
          const freshCaptures = captures.filter(
            (capture) => Date.parse(capture.created_at) >= rosterFreshness,
          );
          if (freshCaptures.length === 0) {
            throw new RosterSyncError(
              `R2 capture batch '${captureBatch}' contains no capture at or after roster ` +
              `'${account}' updated at ${existingRoster.last_updated}; use --restore-history ` +
              "to approve the rollback.",
            );
          }
          if (mode === "overwrite" && freshCaptures.length !== captures.length) {
            throw new RosterSyncError(
              `Refusing overwrite for R2 capture batch '${captureBatch}': freshness ` +
              `filtering would omit ${captures.length - freshCaptures.length} capture(s) ` +
              "from a complete-snapshot replacement; use --restore-history only after " +
              "the full batch has been explicitly reviewed.",
            );
          }
          captures = freshCaptures;
        }
        temporaryDirectory = await fs.mkdtemp(path.join(tmpdir(), "stfc-roster-sync-r2-"));
        const r2Source =
          opts.r2Source ??
          createR2CaptureSourceFromEnv(env);
        for (const capture of captures) {
          const outputPath = path.join(
            temporaryDirectory,
            `${capture.capture_id}${captureExtension(capture)}`,
          );
          await r2Source.download(capture, outputPath);
          screenshotPaths.push(outputPath);
        }
      }

      if (screenshotPaths.length === 0) {
        writer.error("No eligible screenshot files found.");
        return { result: { error: "no-screenshots" }, exitCode: 1 };
      }
      extraction = await extractRosterObservations({
        screenshotPaths,
        database,
        extractor: opts.extractor,
        now: now(),
      });
    } catch (err) {
      if (err instanceof RosterSyncError || err instanceof R2CaptureError) throw err;
      throw err;
    } finally {
      if (temporaryDirectory) {
        await fs.rm(temporaryDirectory, { recursive: true, force: true });
      }
    }

    if (extraction.unmatchedNames.length > 0) {
      writer.log(
        `WARNING unmatched OCR names: ${extraction.unmatchedNames.join(", ")}`,
      );
    }
    if (extraction.lowConfidenceFields.length > 0) {
      writer.log(
        `WARNING low-confidence OCR fields: ${extraction.lowConfidenceFields.length}`,
      );
      for (const field of extraction.lowConfidenceFields) {
        writer.log(
          `WARNING low-confidence OCR field: ${field.officerName || field.officerId || "(unknown)"} ` +
          `${field.field}=${field.confidence.toFixed(2)} (capture: ${field.captureRef})`,
        );
      }
    }
    if (extraction.incompleteOfficerCards.length > 0) {
      writer.log(
        `WARNING incomplete OCR officer cards: ${extraction.incompleteOfficerCards.length}`,
      );
      for (const card of extraction.incompleteOfficerCards) {
        writer.log(
          `WARNING incomplete OCR officer card: ${card.officerName || card.officerId} ` +
          `missing ${card.missingFields.join(", ")} (capture: ${card.captureRef})`,
        );
      }
    }

    const nextRoster = mergeRosterWithOcr({
      before: existingRoster,
      observations: extraction.observations,
      mode,
      now: captures.length > 0
        ? new Date(Math.max(...captures.map((capture) => Date.parse(capture.created_at))))
        : now(),
      unmatchedNames: extraction.unmatchedNames,
    });
    const diff = diffRosters(existingRoster, nextRoster);
    const spocksExport = exportSpocksClubRoster({
      roster: nextRoster,
      database,
      now: now(),
    });
    if (exportOutFile) {
      await fs.mkdir(path.dirname(exportOutFile), { recursive: true });
      await fs.writeFile(
        exportOutFile,
        `${JSON.stringify(spocksExport, null, 2)}\n`,
        "utf8",
      );
      writer.log(
        `Exported ${spocksExport.officers.length} officer(s) to ${exportOutFile}.`,
      );
    }

    const freshnessChanged =
      captures.length > 0 &&
      nextRoster.last_updated !== existingRoster.last_updated;

    if (diff.changes.length === 0) {
      writer.log(`Roster sync '${account}' found no changes.`);
      if (freshnessChanged) {
        writer.log(
          `${dryRun ? "Dry-run would update" : "Updated"} roster freshness to ` +
          `${nextRoster.last_updated} without officer changes.`,
        );
      } else {
        return {
          result: {
            account,
            diff,
            extraction,
            spocksExport,
            ...(selectedCaptureBatch ? { captureBatch: selectedCaptureBatch } : {}),
            ...(selectedMetadataRevision
              ? { metadataRevision: selectedMetadataRevision }
              : {}),
            ...(exportOutFile
              ? { exportedCount: spocksExport.officers.length, outFile: exportOutFile }
              : {}),
            changed: false,
          },
          exitCode: 0,
        };
      }
    }

    if (!dryRun) {
      await saveRoster(nextRoster, rosterPath);
    }

    writer.log(
      `${dryRun ? "Dry-run" : "Updated"} roster '${account}' with ${diff.changes.length} change(s) from ${extraction.screenshotCount} screenshot(s).`,
    );

    let pr:
      | { opened: boolean; branch: string; url?: string; title: string }
      | undefined;
    if (openPr && !dryRun) {
      try {
        const timestamp = now();
        const branchResult = await createAndPushRosterSyncBranch({
          account,
          rosterPath,
          now: timestamp,
          runner: opts.commandRunner,
        });
        if (branchResult.changed) {
          const title =
            `Roster sync (${account}): ${diff.changes.length} changes from ${extraction.screenshotCount} screenshots`;
          const captureRefs = captureRefsFromMetadata(captures);
          const body = renderRosterSyncPrBody({
            account,
            diff,
            screenshotCount: extraction.screenshotCount,
            captureRefs,
            lowConfidenceFields: extraction.lowConfidenceFields,
            incompleteOfficerCards: extraction.incompleteOfficerCards,
            unmatchedNames: extraction.unmatchedNames,
            captureBatch: selectedCaptureBatch,
            metadataRevision: selectedMetadataRevision,
          });
          pr = await openRosterSyncDraftPr({
            account,
            branch: branchResult.branch,
            title,
            body,
            runner: opts.commandRunner,
          });
          writer.log(
            `Opened draft roster-sync PR ${pr.url ?? "(URL unavailable)"} from ${pr.branch}.`,
          );
        } else {
          await recoverRosterSyncBaseCheckout({
            account,
            rosterPath,
            runner: opts.commandRunner,
          });
          if (originalRosterContents !== undefined) {
            await fs.writeFile(rosterPath, originalRosterContents, "utf8");
          } else {
            await fs.rm(rosterPath, { force: true });
          }
        }
      } catch (err) {
        try {
          await recoverRosterSyncBaseCheckout({
            account,
            rosterPath,
            runner: opts.commandRunner,
          });
          if (originalRosterContents !== undefined) {
            await fs.writeFile(rosterPath, originalRosterContents, "utf8");
          } else {
            await fs.rm(rosterPath, { force: true });
          }
        } catch (recoveryError) {
          throw new RosterSyncError(
            `${(err as Error).message}; checkout recovery failed: ${(recoveryError as Error).message}`,
          );
        }
        throw err;
      }
    }

    return {
      result: {
        account,
        rosterPath,
        diff,
        extraction,
        spocksExport,
        ...(selectedCaptureBatch ? { captureBatch: selectedCaptureBatch } : {}),
        ...(selectedMetadataRevision
          ? { metadataRevision: selectedMetadataRevision }
          : {}),
        ...(exportOutFile
          ? { exportedCount: spocksExport.officers.length, outFile: exportOutFile }
          : {}),
        changed: true,
        ...(freshnessChanged && diff.changes.length === 0
          ? { timestampOnly: true }
          : {}),
        dryRun,
        pr,
      },
      exitCode: 0,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    writer.error(`ERROR: ${detail}`);
    return { result: { error: "roster-sync-failed", detail }, exitCode: 1 };
  }
}
