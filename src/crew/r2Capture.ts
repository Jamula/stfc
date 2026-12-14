import { createHmac, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";

export const R2_CAPTURE_MAX_BYTES = 20 * 1024 * 1024;
export const R2_CAPTURE_MAX_BATCH_FILES = 20;
export const R2_BUCKET_NAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

export type R2CaptureClassification = "roster";

export function validateR2BucketName(rawBucket: string): boolean {
  return R2_BUCKET_NAME_RE.test(rawBucket);
}

export const R2CaptureMetadataSchema = z
  .object({
    capture_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    object_key: z.string().min(1).max(1024),
    bucket: z.string().regex(R2_BUCKET_NAME_RE),
    mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
    created_at: z.string().datetime(),
    account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
    roster_class: z.boolean().optional(),
    classes: z.array(z.enum(["roster", "other"])).optional(),
    checksum_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .passthrough();
export type R2CaptureMetadata = z.infer<typeof R2CaptureMetadataSchema>;

export interface R2CaptureIndex {
  captures: R2CaptureMetadata[];
}

export interface R2CaptureSource {
  download(capture: R2CaptureMetadata, outputPath: string): Promise<void>;
}

export class R2CaptureError extends Error {
  override readonly name = "R2CaptureError";
}

export class R2CaptureAccessError extends R2CaptureError {
}

const SAFE_KEY_SEGMENT_RE = /^[^<>:"/\\|?*\u0000-\u001F]+$/;

export function validateR2ObjectKey(rawKey: string): boolean {
  if (!rawKey || rawKey.startsWith("/") || rawKey.includes("\\")) {
    return false;
  }
  if (/^https?:\/\//i.test(rawKey)) return false;
  const segments = rawKey.split("/");
  return segments.every((segment) =>
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    segment.length <= 255 &&
    SAFE_KEY_SEGMENT_RE.test(segment),
  );
}

const ProducerR2CaptureSchema = z
  .object({
    r2_key: z.string().min(1).max(1024),
    r2_bucket: z.string().regex(R2_BUCKET_NAME_RE),
    content_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
    captured_at: z.string().datetime().optional(),
    captured_at_utc: z.string().datetime().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    filename: z.string().optional(),
    filename_stored: z.string().optional(),
    account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
    classification: z.enum(["roster", "other"]).optional(),
    roster_class: z.boolean().optional(),
    classes: z.array(z.enum(["roster", "other"])).optional(),
  })
  .passthrough()
  .refine((value) => value.captured_at !== undefined || value.captured_at_utc !== undefined);

const HistoricalMigrationProducerR2CaptureSchema = z
  .object({
    r2_key: z.string().min(1).max(1024),
    r2_bucket: z.string().regex(R2_BUCKET_NAME_RE),
    content_type: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    migration_source: z.literal("historical-automation-state-git"),
  })
  .passthrough();

const R2_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function captureIdFromObjectKey(objectKey: string): string {
  const filename = path.posix.basename(objectKey);
  const extension = path.posix.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(stem)) return stem;
  return createHash("sha256").update(objectKey).digest("hex").slice(0, 32);
}

export function isValidR2CaptureBatch(batch: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(batch)) return false;
  const parsed = new Date(`${batch}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === batch;
}

interface ProducerCaptureRecord {
  capture?: R2CaptureMetadata;
  rawProducer: Record<string, unknown>;
  sourceFile: string;
  hasExplicitAccount: boolean;
  hasExplicitClassification: boolean;
  explicitClassification?: boolean;
  allowsSelectionApproval: boolean;
  isMigrationCompanion?: boolean;
}

async function readProducerCaptureFile(
  filePath: string,
): Promise<ProducerCaptureRecord[]> {
  const sourceFile = path.basename(filePath);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    throw new R2CaptureError(
      `Could not read capture metadata file '${sourceFile}': ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new R2CaptureError(
      `Malformed capture metadata JSON in '${sourceFile}': ${(err as Error).message}`,
    );
  }

  const directCapture = R2CaptureMetadataSchema.safeParse(parsed);
  if (directCapture.success) {
    return [{
      capture: directCapture.data,
      rawProducer: {
        r2_bucket: directCapture.data.bucket,
        r2_key: directCapture.data.object_key,
        content_type: directCapture.data.mime_type,
        ...(directCapture.data.account ? { account: directCapture.data.account } : {}),
        ...(directCapture.data.classes ? { classes: directCapture.data.classes } : {}),
        ...(directCapture.data.roster_class !== undefined
          ? { roster_class: directCapture.data.roster_class }
          : {}),
      },
      sourceFile,
      hasExplicitAccount: directCapture.data.account !== undefined,
      hasExplicitClassification:
        directCapture.data.roster_class !== undefined ||
        directCapture.data.classes !== undefined,
      ...classificationFromMetadata(directCapture.data, sourceFile),
      allowsSelectionApproval: false,
    }];
  }

  const directProducer = ProducerR2CaptureSchema.safeParse(parsed);
  if (directProducer.success) {
    return [{
      capture: producerRecord(directProducer.data),
      rawProducer: directProducer.data,
      sourceFile,
      hasExplicitAccount: directProducer.data.account !== undefined,
      hasExplicitClassification:
        directProducer.data.classification !== undefined ||
        directProducer.data.roster_class !== undefined ||
        directProducer.data.classes !== undefined,
      ...classificationFromProducer(directProducer.data, sourceFile),
      allowsSelectionApproval: true,
    }];
  }
  const migrationProducer = HistoricalMigrationProducerR2CaptureSchema.safeParse(parsed);
  if (migrationProducer.success) {
    const labels = labelsFromMigrationCompanion(migrationProducer.data, sourceFile);
    return [{
      rawProducer: migrationProducer.data,
      sourceFile,
      ...labels,
      allowsSelectionApproval: true,
      isMigrationCompanion: true,
    }];
  }
  if (isPotentialProducerRecord(parsed)) {
    return [{
      rawProducer: parsed as Record<string, unknown>,
      sourceFile,
      hasExplicitAccount: false,
      hasExplicitClassification: false,
      allowsSelectionApproval: true,
    }];
  }

  if (!parsed || typeof parsed !== "object") {
    throw new R2CaptureError(
      `Capture metadata file '${sourceFile}' does not contain a capture document.`,
    );
  }
  const filesPresent = "files" in parsed;
  const capturesPresent = "captures" in parsed;
  const entryKind = filesPresent ? "files" : capturesPresent ? "captures" : undefined;
  const entries = filesPresent
    ? (parsed as { files?: unknown }).files
    : capturesPresent
      ? (parsed as { captures?: unknown }).captures
      : undefined;
  if (!entryKind || !Array.isArray(entries)) {
    throw new R2CaptureError(
      `Capture metadata file '${sourceFile}' has no valid ${entryKind ?? "files/captures"} array.`,
    );
  }
  const manifestBucket =
    typeof (parsed as Record<string, unknown>)["bucket"] === "string"
      ? (parsed as Record<string, string>)["bucket"]
      : undefined;
  if (
    "bucket" in (parsed as Record<string, unknown>) &&
    manifestBucket === undefined
  ) {
    throw new R2CaptureError(
      `Capture metadata file '${sourceFile}' has an invalid manifest bucket.`,
    );
  }

  const records: ProducerCaptureRecord[] = [];
  let firstEntryBucket: string | undefined;
  let firstEntryLocation: string | undefined;
  for (const [index, entry] of entries.entries()) {
    const location = `${sourceFile} ${entryKind}[${index}]`;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const entryRecord = entry as Record<string, unknown>;
      const entryBucket = entryRecord["r2_bucket"] ?? entryRecord["bucket"];
      if (typeof entryBucket === "string") {
        if (manifestBucket && entryBucket !== manifestBucket) {
          throw new R2CaptureError(
            `Capture bucket mismatch in '${location}': manifest bucket ` +
            `'${manifestBucket}' does not match entry bucket '${entryBucket}'.`,
          );
        }
        if (firstEntryBucket && entryBucket !== firstEntryBucket) {
          throw new R2CaptureError(
            `Capture bucket mismatch in '${location}': entry bucket '${entryBucket}' ` +
            `does not match '${firstEntryBucket}' from '${firstEntryLocation}'.`,
          );
        }
        firstEntryBucket ??= entryBucket;
        firstEntryLocation ??= location;
      }
    }
    const capture = R2CaptureMetadataSchema.safeParse(entry);
    if (capture.success) {
      records.push({
        capture: capture.data,
        rawProducer: {
          r2_bucket: capture.data.bucket,
          r2_key: capture.data.object_key,
          content_type: capture.data.mime_type,
          ...(capture.data.account ? { account: capture.data.account } : {}),
          ...(capture.data.classes ? { classes: capture.data.classes } : {}),
          ...(capture.data.roster_class !== undefined
            ? { roster_class: capture.data.roster_class }
            : {}),
        },
        sourceFile: location,
        hasExplicitAccount: capture.data.account !== undefined,
        hasExplicitClassification:
          capture.data.roster_class !== undefined ||
          capture.data.classes !== undefined,
        ...classificationFromMetadata(capture.data, location),
        allowsSelectionApproval: false,
      });
      continue;
    }
    const producer = ProducerR2CaptureSchema.safeParse(entry);
    if (producer.success) {
      records.push({
        capture: producerRecord(producer.data),
        rawProducer: producer.data,
        sourceFile: location,
        hasExplicitAccount: producer.data.account !== undefined,
        hasExplicitClassification:
          producer.data.classification !== undefined ||
          producer.data.roster_class !== undefined ||
          producer.data.classes !== undefined,
        ...classificationFromProducer(producer.data, location),
        allowsSelectionApproval: true,
      });
      continue;
    }
    const migrationProducer =
      HistoricalMigrationProducerR2CaptureSchema.safeParse(entry);
    if (migrationProducer.success) {
      const labels = labelsFromMigrationCompanion(migrationProducer.data, location);
      records.push({
        rawProducer: migrationProducer.data,
        sourceFile: location,
        ...labels,
        allowsSelectionApproval: true,
        isMigrationCompanion: true,
      });
      continue;
    }
    if (isPotentialProducerRecord(entry)) {
      records.push({
        rawProducer: entry as Record<string, unknown>,
        sourceFile: location,
        hasExplicitAccount: false,
        hasExplicitClassification: false,
        allowsSelectionApproval: true,
      });
      continue;
    }
    throw new R2CaptureError(
      `Invalid capture entry ${entryKind}[${index}] in '${sourceFile}'.`,
    );
  }
  return records;
}

function isPotentialProducerRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    "r2_key" in record ||
    "r2_bucket" in record ||
    "content_type" in record
  );
}

function isUnselectedProducerRecord(
  value: Record<string, unknown>,
  selection: {
    account: string;
    classification: R2CaptureClassification;
    producerSelectionApproved: boolean;
    completeSnapshotApproved: boolean;
  },
): boolean {
  const record = value;
  let accountMismatch = false;
  if ("account" in record) {
    if (typeof record.account !== "string") return false;
    accountMismatch = record.account !== selection.account;
  }

  const classificationValues: boolean[] = [];
  let malformedClassification = false;
  if ("classification" in record) {
    if (
      record.classification !== "roster" &&
      record.classification !== "other"
    ) {
      malformedClassification = true;
    } else {
      classificationValues.push(record.classification === "roster");
    }
  }
  if ("roster_class" in record) {
    if (typeof record.roster_class !== "boolean") {
      malformedClassification = true;
    } else {
      classificationValues.push(record.roster_class);
    }
  }
  if ("classes" in record) {
    if (!Array.isArray(record.classes)) {
      malformedClassification = true;
    } else {
      for (const classification of record.classes) {
        if (classification !== "roster" && classification !== "other") {
          malformedClassification = true;
          continue;
        }
        classificationValues.push(classification === "roster");
      }
    }
  }
  if (new Set(classificationValues).size > 1) return false;
  if (malformedClassification) return false;

  const classificationSelected =
    classificationValues.length > 0 &&
    classificationValues[0] === (selection.classification === "roster");
  const hasSelectedLabel =
    classificationSelected ||
    ("account" in record && !accountMismatch);
  const classificationMismatch =
    classificationValues.length > 0 && !classificationSelected;
  if (
    typeof record.content_type === "string" &&
    !R2_IMAGE_MIME_TYPES.has(record.content_type)
  ) {
    if (accountMismatch || classificationMismatch) return true;
    if (
      !selection.producerSelectionApproved &&
      !hasSelectedLabel &&
      !selection.completeSnapshotApproved
    ) {
      return true;
    }
  }
  return false;
}

function agreedClassification(
  sourceFile: string,
  values: boolean[],
): { explicitClassification?: boolean } {
  const distinct = [...new Set(values)];
  if (distinct.length > 1) {
    throw new R2CaptureError(
      `Contradictory explicit classifications in capture metadata '${sourceFile}'.`,
    );
  }
  return distinct.length === 1
    ? { explicitClassification: distinct[0] }
    : {};
}

function classificationFromProducer(
  producer: z.infer<typeof ProducerR2CaptureSchema>,
  sourceFile: string,
): { explicitClassification?: boolean } {
  const values: boolean[] = [];
  if (producer.classification !== undefined) {
    values.push(producer.classification === "roster");
  }
  if (producer.roster_class !== undefined) values.push(producer.roster_class);
  if (producer.classes !== undefined) {
    values.push(...producer.classes.map((classification) => classification === "roster"));
  }
  return agreedClassification(sourceFile, values);
}

function classificationFromMetadata(
  capture: R2CaptureMetadata,
  sourceFile: string,
): { explicitClassification?: boolean } {
  const values: boolean[] = [];
  if (capture.roster_class !== undefined) values.push(capture.roster_class);
  if (capture.classes !== undefined) {
    values.push(...capture.classes.map((classification) => classification === "roster"));
  }
  return agreedClassification(sourceFile, values);
}

function labelsFromMigrationCompanion(
  record: Record<string, unknown>,
  sourceFile: string,
): {
  hasExplicitAccount: boolean;
  hasExplicitClassification: boolean;
  explicitClassification?: boolean;
} {
  let hasExplicitAccount = false;
  if ("account" in record) {
    if (
      typeof record["account"] !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(record["account"])
    ) {
      throw new R2CaptureError(
        `Invalid migration account label in capture metadata '${sourceFile}'.`,
      );
    }
    hasExplicitAccount = true;
  }

  const values: boolean[] = [];
  if ("classification" in record) {
    if (
      record["classification"] !== "roster" &&
      record["classification"] !== "other"
    ) {
      throw new R2CaptureError(
        `Invalid migration classification in capture metadata '${sourceFile}'.`,
      );
    }
    values.push(record["classification"] === "roster");
  }
  if ("roster_class" in record) {
    if (typeof record["roster_class"] !== "boolean") {
      throw new R2CaptureError(
        `Invalid migration roster_class in capture metadata '${sourceFile}'.`,
      );
    }
    values.push(record["roster_class"]);
  }
  if ("classes" in record) {
    if (!Array.isArray(record["classes"])) {
      throw new R2CaptureError(
        `Invalid migration classes in capture metadata '${sourceFile}'.`,
      );
    }
    for (const classification of record["classes"]) {
      if (classification !== "roster" && classification !== "other") {
        throw new R2CaptureError(
          `Invalid migration classes in capture metadata '${sourceFile}'.`,
        );
      }
      values.push(classification === "roster");
    }
  }
  const classification = agreedClassification(sourceFile, values);
  return {
    hasExplicitAccount,
    hasExplicitClassification:
      classification.explicitClassification !== undefined,
    ...classification,
  };
}

function producerRecord(
  producer: z.infer<typeof ProducerR2CaptureSchema>,
): R2CaptureMetadata {
  return {
    capture_id: captureIdFromObjectKey(producer.r2_key),
    object_key: producer.r2_key,
    bucket: producer.r2_bucket,
    mime_type: producer.content_type,
    created_at: producer.captured_at ?? producer.captured_at_utc!,
    ...(producer.account ? { account: producer.account } : {}),
    ...(producer.roster_class !== undefined
      ? { roster_class: producer.roster_class }
      : {}),
    ...(producer.classification
      ? {
          roster_class: producer.classification === "roster",
          classes: [producer.classification],
        }
      : producer.classes
        ? { classes: producer.classes }
        : {}),
    ...(producer.sha256 ? { checksum_sha256: producer.sha256 } : {}),
  };
}

export async function loadR2CaptureManifest(args: {
  metadataDir: string;
  account: string;
  classification: R2CaptureClassification;
  batch: string;
  producerSelectionApproved?: boolean;
  completeSnapshotApproved?: boolean;
}): Promise<R2CaptureMetadata[]> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args.account)) {
    throw new R2CaptureError(
      `R2 capture account '${args.account}' is not a 1..64-character portable name.`,
    );
  }
  if (args.classification !== "roster") {
    throw new R2CaptureError(
      `Unsupported R2 capture classification '${String(args.classification)}'.`,
    );
  }
  if (!isValidR2CaptureBatch(args.batch)) {
    throw new R2CaptureError(
      `R2 capture batch '${args.batch}' must be a calendar date in YYYY-MM-DD format.`,
    );
  }

  const records: ProducerCaptureRecord[] = [];
  const batchDirectory = path.join(args.metadataDir, args.batch);
  let entries;
  try {
    entries = await fs.readdir(batchDirectory, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new R2CaptureError(
      `Could not read capture metadata batch '${batchDirectory}': ${(err as Error).message}`,
    );
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    if (entry.name.toLowerCase() === "_index.json") continue;
    records.push(...await readProducerCaptureFile(path.join(batchDirectory, entry.name)));
  }

  const recordsByObject = new Map<string, ProducerCaptureRecord[]>();
  for (const record of records) {
    const bucket = record.rawProducer.r2_bucket;
    const key = record.rawProducer.r2_key;
    if (typeof bucket !== "string" || typeof key !== "string") {
      throw new R2CaptureError(
        `Invalid capture entry in '${record.sourceFile}': producer identity is incomplete.`,
      );
    }
    const identity = `${bucket}\0${key}`;
    const grouped = recordsByObject.get(identity) ?? [];
    grouped.push(record);
    recordsByObject.set(identity, grouped);
  }

  const unique = new Map<string, R2CaptureMetadata>();
  const byCaptureId = new Map<string, string>();
  for (const objectRecords of recordsByObject.values()) {
    const recordGroupsSelected =
      objectRecords.some((record) =>
        isUnselectedProducerRecord(record.rawProducer, {
          account: args.account,
          classification: args.classification,
          producerSelectionApproved: args.producerSelectionApproved === true,
          completeSnapshotApproved: args.completeSnapshotApproved === true,
        }) === false
      );
    if (!recordGroupsSelected) continue;
    const invalidRecords = objectRecords.filter(
      (record) =>
        record.capture === undefined &&
        record.isMigrationCompanion !== true,
    );
    if (invalidRecords.length > 0) {
      throw new R2CaptureError(
        `Invalid capture metadata '${invalidRecords[0]!.sourceFile}' for selected R2 object.`,
      );
    }
    const selectedRecords = objectRecords.filter(
      (record): record is ProducerCaptureRecord & { capture: R2CaptureMetadata } =>
        record.capture !== undefined,
    );
    if (selectedRecords.length === 0) {
      throw new R2CaptureError(
        `Migration capture metadata '${objectRecords[0]!.sourceFile}' has no matching ` +
        "timestamped manifest entry.",
      );
    }
    const newest = selectedRecords.reduce((selected, record) =>
      Date.parse(record.capture.created_at) > Date.parse(selected.capture.created_at)
        ? record
        : selected
    );
    const explicitAccounts = [
      ...new Set(
        objectRecords
          .filter((record) => record.hasExplicitAccount)
          .map((record) => record.rawProducer["account"])
          .filter((account): account is string => typeof account === "string"),
      ),
    ];
    const explicitClassifications = [
      ...new Set(
        objectRecords
          .filter((record) => record.hasExplicitClassification)
          .map((record) => record.explicitClassification!),
      ),
    ];
    const sourceFiles = selectedRecords.map((record) => record.sourceFile).join(", ");
    const allowsSelectionApproval =
      selectedRecords.some((record) => record.allowsSelectionApproval);
    if (explicitAccounts.length > 1 || explicitClassifications.length > 1) {
      throw new R2CaptureError(
        `Conflicting explicit capture labels for R2 object ` +
        `'${newest.capture.bucket}/${newest.capture.object_key}' in ${sourceFiles}.`,
      );
    }
    const hasExplicitAccount = explicitAccounts.length === 1;
    const hasExplicitClassification = explicitClassifications.length === 1;
    if (
      (!hasExplicitAccount || !hasExplicitClassification) &&
      !allowsSelectionApproval
    ) {
      continue;
    }
    const selectedMimeTypes = [
      ...new Set(selectedRecords.map((record) => record.capture.mime_type)),
    ];
    const mimeTypes = [
      ...new Set([
        ...selectedMimeTypes,
        ...objectRecords
          .filter((record) => record.isMigrationCompanion)
          .map((record) => record.rawProducer["content_type"])
          .filter((value): value is string => typeof value === "string"),
      ]),
    ];
    const checksums = [
      ...new Set(
        [
          ...selectedRecords.map((record) => record.capture.checksum_sha256),
          ...objectRecords
            .filter((record) => record.isMigrationCompanion)
            .map((record) => record.rawProducer["sha256"]),
        ]
          .filter((checksum): checksum is string => typeof checksum === "string"),
      ),
    ];
    if (mimeTypes.length > 1 || checksums.length > 1) {
      throw new R2CaptureError(
        `Conflicting capture data for R2 object ` +
        `'${newest.capture.bucket}/${newest.capture.object_key}' in ${sourceFiles}.`,
      );
    }
    const capture: R2CaptureMetadata = {
      ...newest.capture,
      mime_type: selectedMimeTypes[0]!,
      ...(checksums.length === 1 ? { checksum_sha256: checksums[0] } : {}),
      ...(hasExplicitAccount ? { account: explicitAccounts[0] } : {}),
      ...(hasExplicitClassification
        ? {
            roster_class: explicitClassifications[0],
            classes: explicitClassifications[0] ? ["roster"] : ["other"],
          }
        : {}),
    };
    if (!validateR2ObjectKey(capture.object_key)) {
      throw new R2CaptureError(
        `Unsafe R2 object key '${capture.object_key}' in capture '${capture.capture_id}'.`,
      );
    }
    if (!validateR2BucketName(capture.bucket)) {
      throw new R2CaptureError(
        `Invalid R2 bucket name '${capture.bucket}' in capture '${capture.capture_id}'.`,
      );
    }
    if (/^https?:\/\//i.test(capture.object_key)) {
      throw new R2CaptureError(
        `Capture '${capture.capture_id}' exposes a URL instead of an R2 object key.`,
      );
    }
    const accountMatches = !hasExplicitAccount || capture.account === args.account;
    const classificationMatches =
      !hasExplicitClassification ||
      capture.roster_class === true ||
      capture.classes?.includes("roster") === true;
    if (!accountMatches || !classificationMatches) continue;
    if (
      (!hasExplicitAccount || !hasExplicitClassification) &&
      (
        args.producerSelectionApproved !== true ||
        !allowsSelectionApproval
      )
    ) {
      throw new R2CaptureError(
        `Capture metadata '${sourceFiles}' contains an unlabeled producer record; ` +
        "an explicit approved capture selection is required.",
      );
    }
    const identity = `${capture.bucket}\0${capture.object_key}`;
    const priorIdentity = byCaptureId.get(capture.capture_id);
    if (priorIdentity && priorIdentity !== identity) {
      throw new R2CaptureError(
        `Capture id '${capture.capture_id}' collides across distinct R2 objects ` +
        `'${priorIdentity.split("\0")[1]}' and '${capture.object_key}'.`,
      );
    }
    byCaptureId.set(capture.capture_id, identity);
    unique.set(identity, {
      ...capture,
      account: args.account,
      roster_class: true,
      classes: ["roster"],
    });
  }
  if (unique.size > R2_CAPTURE_MAX_BATCH_FILES) {
    throw new R2CaptureError(
      `R2 capture batch '${args.batch}' exceeds ${R2_CAPTURE_MAX_BATCH_FILES} captures.`,
    );
  }
  return [...unique.values()].sort((a, b) =>
    Date.parse(a.created_at) - Date.parse(b.created_at) ||
    a.capture_id.localeCompare(b.capture_id),
  );
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function hasExpectedImageSignature(
  mimeType: R2CaptureMetadata["mime_type"],
  bytes: Buffer,
): boolean {
  if (mimeType === "image/png") {
    return bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff;
  }
  return bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP";
}

function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function r2EndpointUrl(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new R2CaptureAccessError("STFC_R2_ENDPOINT must be an absolute HTTPS URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new R2CaptureAccessError("STFC_R2_ENDPOINT must be HTTPS without embedded credentials.");
  }
  return url;
}

export function createAuthorizedR2CaptureSource(args: {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  bucket: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}): R2CaptureSource {
  const endpoint = r2EndpointUrl(args.endpoint);
  const region = args.region ?? "auto";
  const fetchImpl = args.fetchImpl ?? fetch;
  const timeoutMs = args.timeoutMs ?? 30_000;
  const maxBytes = args.maxBytes ?? R2_CAPTURE_MAX_BYTES;

  if (!args.accessKeyId || !args.secretAccessKey) {
    throw new R2CaptureAccessError(
      "Authorized R2 access requires STFC_R2_ACCESS_KEY_ID and STFC_R2_SECRET_ACCESS_KEY.",
    );
  }
  if (!validateR2BucketName(args.bucket)) {
    throw new R2CaptureAccessError(
      "STFC_GAME_STATE_R2_BUCKET is not a valid R2 bucket name.",
    );
  }

  return {
    async download(capture: R2CaptureMetadata, outputPath: string): Promise<void> {
      if (!validateR2BucketName(capture.bucket)) {
        throw new R2CaptureAccessError(
          `Capture '${capture.capture_id}' has an invalid R2 bucket name.`,
        );
      }
      if (capture.bucket !== args.bucket) {
        throw new R2CaptureAccessError(
          `Capture '${capture.capture_id}' belongs to bucket '${capture.bucket}', not '${args.bucket}'.`,
        );
      }
      if (!validateR2ObjectKey(capture.object_key)) {
        throw new R2CaptureAccessError(
          `Capture '${capture.capture_id}' has an unsafe R2 object key.`,
        );
      }

      const now = new Date();
      const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      const dateStamp = amzDate.slice(0, 8);
      const canonicalPath =
        `/${uriEncode(args.bucket)}/${capture.object_key.split("/").map(uriEncode).join("/")}`;
      const host = endpoint.host;
      const payloadHash = sha256Hex("");
      const canonicalHeaders =
        `host:${host}\n` +
        `x-amz-content-sha256:${payloadHash}\n` +
        `x-amz-date:${amzDate}\n`;
      const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
      const canonicalRequest =
        `GET\n${canonicalPath}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
      const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
      const stringToSign =
        `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
      const kDate = hmacSha256(`AWS4${args.secretAccessKey}`, dateStamp);
      const kRegion = hmacSha256(kDate, region);
      const kService = hmacSha256(kRegion, "s3");
      const kSigning = hmacSha256(kService, "aws4_request");
      const signature = createHmac("sha256", kSigning)
        .update(stringToSign)
        .digest("hex");
      const authorization =
        `AWS4-HMAC-SHA256 Credential=${args.accessKeyId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`;

      const url = new URL(canonicalPath, endpoint);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      const deadline = new Promise<never>((_, reject) => {
        abort.signal.addEventListener("abort", () => {
          reject(new R2CaptureAccessError(
            `R2 download timed out after ${timeoutMs}ms for capture '${capture.capture_id}'.`,
          ));
        }, { once: true });
      });
      const beforeDeadline = <T>(operation: Promise<T>): Promise<T> =>
        Promise.race([operation, deadline]);
      let response: Response | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        response = await beforeDeadline(fetchImpl(url, {
          method: "GET",
          headers: {
            Host: host,
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate,
            Authorization: authorization,
          },
          signal: abort.signal,
        }));

        if (!response.ok) {
          await response.body?.cancel("R2 returned a non-success response");
          throw new R2CaptureAccessError(
            `R2 returned HTTP ${response.status} for capture '${capture.capture_id}'.`,
          );
        }
        const length = response.headers.get("content-length");
        if (length && Number(length) > maxBytes) {
          await response.body?.cancel("R2 capture exceeded the size limit");
          throw new R2CaptureAccessError(
            `R2 capture '${capture.capture_id}' exceeds ${maxBytes} bytes.`,
          );
        }
        if (!response.body) {
          throw new R2CaptureAccessError(
            `R2 returned no body for capture '${capture.capture_id}'.`,
          );
        }

        reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await beforeDeadline(reader.read());
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel("R2 capture exceeded the size limit");
            throw new R2CaptureAccessError(
              `R2 capture '${capture.capture_id}' exceeds ${maxBytes} bytes.`,
            );
          }
          chunks.push(Buffer.from(value));
        }
        const bytes = Buffer.concat(chunks, totalBytes);
        if (!hasExpectedImageSignature(capture.mime_type, bytes)) {
          throw new R2CaptureAccessError(
            `R2 capture '${capture.capture_id}' does not match ${capture.mime_type}.`,
          );
        }
        if (capture.checksum_sha256) {
          const actual = sha256Hex(bytes);
          if (actual !== capture.checksum_sha256) {
            throw new R2CaptureAccessError(
              `SHA-256 mismatch for R2 capture '${capture.capture_id}'.`,
            );
          }
        }
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.writeFile(outputPath, bytes, { flag: "wx", mode: 0o600 });
      } catch (err) {
        if (reader) {
          try {
            await reader.cancel("R2 download rejected");
          } catch {
            // Preserve the original download failure.
          }
        } else if (response?.body && !response.body.locked) {
          try {
            await response.body.cancel("R2 download rejected");
          } catch {
            // Preserve the original download failure.
          }
        }
        if (err instanceof R2CaptureAccessError) throw err;
        throw new R2CaptureAccessError(
          `R2 download failed for capture '${capture.capture_id}': ${(err as Error).message}`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createR2CaptureSourceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): R2CaptureSource {
  const endpoint = env.STFC_R2_ENDPOINT?.trim();
  const accessKeyId = env.STFC_R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.STFC_R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.STFC_GAME_STATE_R2_BUCKET?.trim() || "stfc-game-state";
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new R2CaptureAccessError(
      "Authorized R2 access is missing STFC_R2_ENDPOINT, STFC_R2_ACCESS_KEY_ID, or STFC_R2_SECRET_ACCESS_KEY.",
    );
  }
  return createAuthorizedR2CaptureSource({
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket,
    fetchImpl,
  });
}
