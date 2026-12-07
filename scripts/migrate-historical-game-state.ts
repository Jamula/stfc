import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  deleteR2Object,
  uploadR2Object,
  type R2Config,
  type SignedR2FetchImpl,
} from "./discord-handler.ts";

export const HISTORICAL_GAME_STATE_DIR = "data/discord/game-state";
export const MIGRATION_OWNER_AUTH_ENV = "STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED";
export const MIGRATION_THRESHOLD_ENV = "STFC_GAME_STATE_MIGRATION_THRESHOLD_EXCEEDED";

export interface HistoricalMigrationFile {
  relative_path: string;
  filename: string;
  r2_bucket: string;
  r2_key: string;
  sha256: string;
  size_bytes: number;
  content_type: string;
  access: "signed-url-required";
  retention: "forever";
}

export interface HistoricalMigrationPlan {
  version: 1;
  bucket: string;
  source_dir: string;
  files: HistoricalMigrationFile[];
}

export interface HistoricalMigrationExecution {
  version: 1;
  plan_sha256: string;
  uploaded_sha256: string;
  plan: HistoricalMigrationPlan;
  uploaded: Array<{
    r2_key: string;
    r2_bucket: string;
    sha256: string;
    size_bytes: number;
  }>;
}

const MIGRATION_MUTATION_AUTH = Symbol("stfc-historical-migration-owner-authorization");

export type MigrationMutationAuthorization = {
  readonly [MIGRATION_MUTATION_AUTH]: true;
};

export function authorizeHistoricalMigrationMutation({
  ownerAuthorized,
  thresholdExceeded,
  env,
}: {
  ownerAuthorized: boolean;
  thresholdExceeded?: boolean;
  env: Record<string, string | undefined>;
}): MigrationMutationAuthorization {
  if (!ownerAuthorized || env[MIGRATION_OWNER_AUTH_ENV] !== "1") {
    throw new Error(
      "historical migration mutation requires --owner-authorized and STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1",
    );
  }
  return { [MIGRATION_MUTATION_AUTH]: true };
}

export interface HistoricalMigrationCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface UploadImpl {
  (options: {
    config: R2Config;
    key: string;
    buffer: Buffer;
    contentType?: string;
    fetchImpl?: SignedR2FetchImpl;
  }): Promise<{ bucket: string; key: string; sha256: string; size: number }>;
}

interface DeleteImpl {
  (options: {
    config: R2Config;
    key: string;
    fetchImpl?: SignedR2FetchImpl;
  }): Promise<{ bucket: string; key: string; sha256: string; size: number }>;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function contentTypeForFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

async function readExistingJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid JSON object: ${normalizeRelativePath(path.relative(process.cwd(), filePath))}`);
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await writeFile(tempPath, stableJson(value), "utf8");
  await rename(tempPath, filePath);
}

async function readRegularMigrationFile(filePath: string): Promise<Buffer> {
  const flags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ELOOP"
    ) {
      throw new Error(`historical migration path is not a regular file: ${filePath}`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`historical migration path is not a regular file: ${filePath}`);
    }
    if (process.platform === "win32") {
      const pathInfo = await lstat(filePath);
      if (!pathInfo.isFile()) {
        throw new Error(`historical migration path is not a regular file: ${filePath}`);
      }
      if (
        pathInfo.dev !== info.dev ||
        pathInfo.ino !== info.ino ||
        pathInfo.size !== info.size ||
        pathInfo.mtimeMs !== info.mtimeMs
      ) {
        throw new Error(`historical migration blob changed while opening: ${filePath}`);
      }
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function buildHistoricalMigrationPlan({
  sourceDir = HISTORICAL_GAME_STATE_DIR,
  bucket = "stfc-game-state",
}: {
  sourceDir?: string;
  bucket?: string;
}): Promise<HistoricalMigrationPlan> {
  if (!bucket.trim()) {
    throw new Error("R2 bucket must be a non-empty string");
  }

  const resolvedSource = path.resolve(sourceDir);
  const files: HistoricalMigrationFile[] = [];

  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = normalizeRelativePath(path.relative(resolvedSource, absolute));
      if (
        relativePath.endsWith(".json") ||
        relativePath.endsWith(".gitkeep") ||
        relativePath.includes("/.git/")
      ) {
        continue;
      }

      const parts = relativePath.split("/");
      const day = parts[0];
      if (parts.length < 2 || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new Error(`historical game-state blob is outside a YYYY-MM-DD day folder: ${relativePath}`);
      }

      const buffer = await readRegularMigrationFile(absolute);
      if (buffer.length === 0) {
        throw new Error(`historical game-state blob is empty: ${relativePath}`);
      }

      files.push({
        relative_path: relativePath,
        filename: path.basename(relativePath),
        r2_bucket: bucket,
        r2_key: relativePath,
        sha256: sha256Hex(buffer),
        size_bytes: buffer.length,
        content_type: contentTypeForFilename(relativePath),
        access: "signed-url-required",
        retention: "forever",
      });
    }
  }

  await walk(resolvedSource);
  files.sort((a, b) => a.relative_path.localeCompare(b.relative_path));

  const seenKeys = new Set<string>();
  for (const file of files) {
    if (seenKeys.has(file.r2_key)) {
      throw new Error(`duplicate historical R2 key: ${file.r2_key}`);
    }
    seenKeys.add(file.r2_key);
  }

  return {
    version: 1,
    bucket,
    source_dir: normalizeRelativePath(path.relative(process.cwd(), resolvedSource)),
    files,
  };
}

export function hashHistoricalMigrationPlan(plan: HistoricalMigrationPlan): string {
  return sha256Hex(stableJson(plan));
}

export function hashHistoricalMigrationUploads(
  uploaded: HistoricalMigrationExecution["uploaded"],
): string {
  return sha256Hex(stableJson(uploaded));
}

function assertCanonicalMigrationPath(relativePath: string): void {
  if (
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    relativePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`invalid historical migration relative path: ${relativePath}`);
  }
  const parts = relativePath.split("/");
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])
  ) {
    throw new Error(`invalid historical migration relative path: ${relativePath}`);
  }
}

function resolveContainedMigrationPath(sourceDir: string, relativePath: string): string {
  assertCanonicalMigrationPath(relativePath);
  const resolvedSource = path.resolve(sourceDir);
  const absolute = path.resolve(resolvedSource, ...relativePath.split("/"));
  const relative = path.relative(resolvedSource, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`historical migration path escapes source: ${relativePath}`);
  }
  return absolute;
}

export function verifyHistoricalMigrationPlan(plan: HistoricalMigrationPlan): void {
  if (plan.version !== 1) {
    throw new Error(`unsupported migration plan version: ${String(plan.version)}`);
  }
  if (!plan.bucket.trim()) {
    throw new Error("migration plan bucket is empty");
  }
  const seen = new Set<string>();
  for (const file of plan.files) {
    assertCanonicalMigrationPath(file.relative_path);
    if (file.r2_key !== file.relative_path) {
      throw new Error(`R2 key does not match relative path: ${file.relative_path}`);
    }
    if (file.filename !== path.posix.basename(file.relative_path)) {
      throw new Error(`filename does not match relative path: ${file.relative_path}`);
    }
    if (file.r2_bucket !== plan.bucket) {
      throw new Error(`migration plan bucket mismatch for ${file.relative_path}`);
    }
    if (!Number.isSafeInteger(file.size_bytes) || file.size_bytes <= 0) {
      throw new Error(`migration plan has invalid size for ${file.relative_path}`);
    }
    if (!/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`migration plan has invalid sha256 for ${file.relative_path}`);
    }
    if (seen.has(file.r2_key)) {
      throw new Error(`duplicate migration R2 key: ${file.r2_key}`);
    }
    seen.add(file.r2_key);
  }
}

export async function writeHistoricalMigrationManifests({
  sourceDir,
  plan,
}: {
  sourceDir: string;
  plan: HistoricalMigrationPlan;
}): Promise<void> {
  verifyHistoricalMigrationPlan(plan);
  const resolvedSource = path.resolve(sourceDir);
  const byDay = new Map<string, HistoricalMigrationFile[]>();
  for (const file of plan.files) {
    const day = file.relative_path.split("/")[0];
    if (!day) {
      throw new Error(`migration file has no day folder: ${file.relative_path}`);
    }
    const dayFiles = byDay.get(day) ?? [];
    dayFiles.push(file);
    byDay.set(day, dayFiles);
  }

  for (const [day, dayFiles] of byDay) {
    const dayDir = path.join(resolvedSource, day);
    await mkdir(dayDir, { recursive: true });
    const manifestPath = path.join(dayDir, "manifest.json");
    const existingManifest = await readExistingJson(manifestPath);
    if (existingManifest?.["version"] !== undefined && existingManifest["version"] !== 1) {
      throw new Error(`unsupported manifest version in ${day}/manifest.json`);
    }
    if (existingManifest?.["bucket"] !== undefined && existingManifest["bucket"] !== plan.bucket) {
      throw new Error(`bucket mismatch in ${day}/manifest.json`);
    }

    const existingFiles = Array.isArray(existingManifest?.["files"])
      ? (existingManifest["files"] as Array<Record<string, unknown>>)
      : [];
    const mergedFiles = existingFiles.map((entry) => ({ ...entry }));
    for (const file of dayFiles) {
      const existingIndex = mergedFiles.findIndex((entry) => entry["r2_key"] === file.r2_key);
      const entry: Record<string, unknown> = {
        filename: file.filename,
        r2_bucket: file.r2_bucket,
        r2_key: file.r2_key,
        sha256: file.sha256,
        size_bytes: file.size_bytes,
        content_type: file.content_type,
        access: file.access,
        retention: file.retention,
        migration_source: "historical-automation-state-git",
      };
      if (existingIndex >= 0) {
        const existing = mergedFiles[existingIndex];
        if (!existing) {
          throw new Error(`existing manifest entry disappeared: ${file.r2_key}`);
        }
        if (existing["r2_bucket"] !== file.r2_bucket) {
          throw new Error(`bucket mismatch for existing manifest entry ${file.r2_key}`);
        }
        if (existing["sha256"] !== undefined && existing["sha256"] !== file.sha256) {
          throw new Error(`sha256 mismatch for existing manifest entry ${file.r2_key}`);
        }
        if (existing["size_bytes"] !== undefined && existing["size_bytes"] !== file.size_bytes) {
          throw new Error(`size mismatch for existing manifest entry ${file.r2_key}`);
        }
        mergedFiles[existingIndex] = { ...existing, ...entry };
      } else {
        mergedFiles.push(entry);
      }
    }

    await writeJsonAtomic(manifestPath, {
      ...(existingManifest ?? {}),
      version: 1,
      bucket: plan.bucket,
      files: mergedFiles,
    });

    const indexPath = path.join(dayDir, "_index.json");
    const existingIndex = await readExistingJson(indexPath);
    if (existingIndex?.["files"] !== undefined && !Array.isArray(existingIndex["files"])) {
      throw new Error(`invalid files array in ${day}/_index.json`);
    }
    const existingEntries = Array.isArray(existingIndex?.["files"])
      ? (existingIndex?.["files"] as Array<Record<string, unknown>>)
      : [];
    const indexFiles = existingEntries.map((entry) => ({ ...entry }));
    for (const file of dayFiles) {
      const existing = indexFiles.findIndex((entry) => entry["filename"] === file.filename);
      const entry: Record<string, unknown> = {
        filename: file.filename,
        size_bytes: file.size_bytes,
        sha256: file.sha256,
        r2_bucket: file.r2_bucket,
        r2_key: file.r2_key,
        migration_source: "historical-automation-state-git",
      };
      if (existing >= 0) {
        indexFiles[existing] = { ...indexFiles[existing], ...entry };
      } else {
        indexFiles.push(entry);
      }
    }
    await writeJsonAtomic(indexPath, {
      ...(existingIndex ?? {}),
      files: indexFiles,
    });

    for (const file of dayFiles) {
      const lineagePath = `${resolveContainedMigrationPath(resolvedSource, file.relative_path)}.lineage.json`;
      const existingLineage = await readExistingJson(lineagePath);
      if (existingLineage?.["sha256"] !== undefined && existingLineage["sha256"] !== file.sha256) {
        throw new Error(`sha256 mismatch for existing lineage entry ${file.r2_key}`);
      }
      await writeJsonAtomic(lineagePath, {
        ...(existingLineage ?? {}),
        filename_original: file.filename,
        filename_stored: file.filename,
        sha256: file.sha256,
        size_bytes: file.size_bytes,
        content_type: file.content_type,
        r2_bucket: file.r2_bucket,
        r2_key: file.r2_key,
        access: file.access,
        retention: file.retention,
        migration_source: "historical-automation-state-git",
      });
    }
  }
}

export async function verifyHistoricalMigrationInvariants({
  sourceDir,
  plan,
  requireBlobsRemoved = false,
}: {
  sourceDir: string;
  plan: HistoricalMigrationPlan;
  requireBlobsRemoved?: boolean;
}): Promise<void> {
  verifyHistoricalMigrationPlan(plan);
  const resolvedSource = path.resolve(sourceDir);
  for (const file of plan.files) {
    const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
    if (requireBlobsRemoved) {
      try {
        await lstat(absolute);
        throw new Error(`historical blob remains after migration: ${file.relative_path}`);
      } catch (error: unknown) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    } else {
      const buffer = await readRegularMigrationFile(absolute);
      if (buffer.length !== file.size_bytes || sha256Hex(buffer) !== file.sha256) {
        throw new Error(`historical blob changed before migration: ${file.relative_path}`);
      }
    }

    const day = file.relative_path.split("/")[0];
    if (!day) {
      throw new Error(`migration file has no day folder: ${file.relative_path}`);
    }
    const manifestPath = path.join(resolvedSource, day, "manifest.json");
    const manifest = await readExistingJson(manifestPath);
    if (!manifest || !Array.isArray(manifest["files"])) {
      throw new Error(`migration manifest missing or invalid: ${file.relative_path.split("/")[0]}/manifest.json`);
    }
    const entry = (manifest["files"] as Array<Record<string, unknown>>).find(
      (candidate) => candidate["r2_key"] === file.r2_key,
    );
    if (
      !entry ||
      entry["r2_bucket"] !== plan.bucket ||
      entry["sha256"] !== file.sha256 ||
      entry["size_bytes"] !== file.size_bytes
    ) {
      throw new Error(`migration manifest entry invariant failed: ${file.r2_key}`);
    }

    const indexPath = path.join(resolvedSource, day, "_index.json");
    const index = await readExistingJson(indexPath);
    if (!index || !Array.isArray(index["files"])) {
      throw new Error(`migration index missing or invalid: ${day}/_index.json`);
    }
    const indexEntry = (index["files"] as Array<Record<string, unknown>>).find(
      (candidate) => candidate["filename"] === file.filename,
    );
    if (
      !indexEntry ||
      indexEntry["size_bytes"] !== file.size_bytes ||
      indexEntry["sha256"] !== file.sha256 ||
      indexEntry["r2_bucket"] !== plan.bucket ||
      indexEntry["r2_key"] !== file.r2_key
    ) {
      throw new Error(`migration index entry invariant failed: ${file.r2_key}`);
    }

    const lineagePath = `${absolute}.lineage.json`;
    const lineage = await readExistingJson(lineagePath);
    if (
      !lineage ||
      lineage["filename_original"] !== file.filename ||
      lineage["filename_stored"] !== file.filename ||
      lineage["r2_key"] !== file.r2_key ||
      lineage["r2_bucket"] !== plan.bucket ||
      lineage["sha256"] !== file.sha256 ||
      lineage["size_bytes"] !== file.size_bytes ||
      lineage["content_type"] !== file.content_type
    ) {
      throw new Error(`migration lineage invariant failed: ${file.r2_key}`);
    }
  }
}

export async function executeHistoricalMigrationUpload({
  plan,
  config,
  authorization,
  fetchImpl,
  uploadImpl = uploadR2Object,
  deleteImpl = deleteR2Object,
}: {
  plan: HistoricalMigrationPlan;
  config: R2Config;
  authorization: MigrationMutationAuthorization;
  fetchImpl?: SignedR2FetchImpl;
  uploadImpl?: UploadImpl;
  deleteImpl?: DeleteImpl;
}): Promise<HistoricalMigrationExecution> {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration upload is not owner-authorized");
  }
  verifyHistoricalMigrationPlan(plan);
  if (config.bucket !== plan.bucket) {
    throw new Error(`R2 config bucket mismatch: ${config.bucket} !== ${plan.bucket}`);
  }
  const sourceDir = path.resolve(plan.source_dir);
  const uploaded: HistoricalMigrationExecution["uploaded"] = [];

  try {
    for (const file of plan.files) {
      const absolute = resolveContainedMigrationPath(sourceDir, file.relative_path);
      const buffer = await readRegularMigrationFile(absolute);
      if (buffer.length !== file.size_bytes || sha256Hex(buffer) !== file.sha256) {
        throw new Error(`historical blob changed during migration: ${file.relative_path}`);
      }
      const result = await uploadImpl({
        config,
        key: file.r2_key,
        buffer,
        contentType: file.content_type,
        fetchImpl,
      });
      if (result.bucket !== plan.bucket || result.key !== file.r2_key) {
        throw new Error(`unexpected R2 upload location: ${result.bucket}/${result.key}`);
      }
      uploaded.push({
        r2_key: file.r2_key,
        r2_bucket: result.bucket,
        sha256: result.sha256,
        size_bytes: result.size,
      });
      if (result.sha256 !== file.sha256 || result.size !== file.size_bytes) {
        throw new Error(`R2 upload verification failed: ${file.r2_key}`);
      }
    }
  } catch (error: unknown) {
    const cleanupFailures: string[] = [];
    for (const upload of uploaded) {
      try {
        await deleteImpl({ config, key: upload.r2_key, fetchImpl });
      } catch (cleanupError: unknown) {
        cleanupFailures.push(
          `${upload.r2_key}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    if (cleanupFailures.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; confirmed-upload rollback cleanup failed: ${cleanupFailures.join("; ")}`,
        { cause: error },
      );
    }
    throw error;
  }

  return {
    version: 1,
    plan_sha256: hashHistoricalMigrationPlan(plan),
    uploaded_sha256: hashHistoricalMigrationUploads(uploaded),
    plan,
    uploaded,
  };
}

export function validateHistoricalMigrationExecution(execution: HistoricalMigrationExecution): void {
  if (execution.version !== 1) {
    throw new Error(`unsupported migration execution version: ${String(execution.version)}`);
  }
  verifyHistoricalMigrationPlan(execution.plan);
  if (execution.plan_sha256 !== hashHistoricalMigrationPlan(execution.plan)) {
    throw new Error("migration execution plan hash mismatch");
  }
  if (execution.uploaded_sha256 !== hashHistoricalMigrationUploads(execution.uploaded)) {
    throw new Error("migration execution uploaded records hash mismatch");
  }
  if (execution.uploaded.length !== execution.plan.files.length) {
    throw new Error("migration execution does not contain every planned upload");
  }

  const seen = new Set<string>();
  for (const upload of execution.uploaded) {
    if (seen.has(upload.r2_key)) {
      throw new Error(`duplicate uploaded R2 key: ${upload.r2_key}`);
    }
    seen.add(upload.r2_key);
    const planned = execution.plan.files.find((file) => file.r2_key === upload.r2_key);
    if (
      !planned ||
      upload.r2_bucket !== execution.plan.bucket ||
      upload.sha256 !== planned.sha256 ||
      upload.size_bytes !== planned.size_bytes
    ) {
      throw new Error(`uploaded execution record does not match plan: ${upload.r2_key}`);
    }
  }
}

export async function rollbackHistoricalMigrationUpload({
  execution,
  config,
  authorization,
  fetchImpl,
  deleteImpl = deleteR2Object,
}: {
  execution: HistoricalMigrationExecution;
  config: R2Config;
  authorization: MigrationMutationAuthorization;
  fetchImpl?: SignedR2FetchImpl;
  deleteImpl?: DeleteImpl;
}): Promise<void> {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration rollback is not owner-authorized");
  }
  validateHistoricalMigrationExecution(execution);
  if (config.bucket !== execution.plan.bucket) {
    throw new Error(`R2 config bucket mismatch: ${config.bucket} !== ${execution.plan.bucket}`);
  }
  const deleteFailures: string[] = [];
  for (const upload of execution.uploaded) {
    try {
      await deleteImpl({
        config,
        key: upload.r2_key,
        fetchImpl,
      });
    } catch (deleteError: unknown) {
      deleteFailures.push(
        `${upload.r2_key}: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
      );
    }
  }
  if (deleteFailures.length > 0) {
    throw new Error(`R2 rollback delete failures: ${deleteFailures.join("; ")}`);
  }
}

export async function applyHistoricalMigrationRepository({
  sourceDir,
  plan,
  authorization,
}: {
  sourceDir: string;
  plan: HistoricalMigrationPlan;
  authorization: MigrationMutationAuthorization;
}): Promise<{ backupDir: string }> {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration repository application is not owner-authorized");
  }
  verifyHistoricalMigrationPlan(plan);
  const resolvedSource = path.resolve(sourceDir);
  const backupDir = await mkdtemp(
    path.join(process.env["TMP"] || process.env["TEMP"] || "/tmp", "stfc-game-state-migration-"),
  );
  const existingMetadata: string[] = [];
  const missingMetadata: string[] = [];
  const metadataPaths = new Set<string>();

  for (const file of plan.files) {
    const day = file.relative_path.split("/")[0];
    if (!day) {
      throw new Error(`migration file has no day folder: ${file.relative_path}`);
    }
    metadataPaths.add(path.join(resolvedSource, day, "manifest.json"));
    metadataPaths.add(path.join(resolvedSource, day, "_index.json"));
    metadataPaths.add(`${resolveContainedMigrationPath(resolvedSource, file.relative_path)}.lineage.json`);
  }

  const snapshotRoot = path.join(backupDir, "metadata");
  for (const metadataPath of metadataPaths) {
    const relativeMetadata = normalizeRelativePath(path.relative(resolvedSource, metadataPath));
    const snapshotPath = path.join(snapshotRoot, ...relativeMetadata.split("/"));
    try {
      await mkdir(path.dirname(snapshotPath), { recursive: true });
      await copyFile(metadataPath, snapshotPath);
      existingMetadata.push(relativeMetadata);
    } catch (error: unknown) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        missingMetadata.push(relativeMetadata);
      } else {
        throw error;
      }
    }
  }

  await writeJsonAtomic(path.join(backupDir, "historical-migration-backup.json"), {
    version: 1,
    plan_sha256: hashHistoricalMigrationPlan(plan),
    plan,
  });

  try {
    await writeHistoricalMigrationManifests({ sourceDir: resolvedSource, plan });
    await verifyHistoricalMigrationInvariants({ sourceDir: resolvedSource, plan, requireBlobsRemoved: false });

    for (const file of plan.files) {
      const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
      const backupPath = path.join(backupDir, "blobs", ...file.relative_path.split("/"));
      await mkdir(path.dirname(backupPath), { recursive: true });
      await copyFile(absolute, backupPath);
      const backupBuffer = await readFile(backupPath);
      if (backupBuffer.length !== file.size_bytes || sha256Hex(backupBuffer) !== file.sha256) {
        throw new Error(`historical blob backup verification failed: ${file.relative_path}`);
      }
    }
    for (const file of plan.files) {
      await rm(resolveContainedMigrationPath(resolvedSource, file.relative_path), { force: true });
    }
    await verifyHistoricalMigrationInvariants({ sourceDir: resolvedSource, plan, requireBlobsRemoved: true });
  } catch (error: unknown) {
    const restoreFailures: string[] = [];
    for (const relativeMetadata of missingMetadata) {
      try {
        await rm(path.join(resolvedSource, ...relativeMetadata.split("/")), { force: true });
      } catch (restoreError: unknown) {
        restoreFailures.push(
          `remove metadata ${relativeMetadata}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      }
    }
    for (const relativeMetadata of existingMetadata) {
      const originalPath = path.join(resolvedSource, ...relativeMetadata.split("/"));
      const snapshotPath = path.join(snapshotRoot, ...relativeMetadata.split("/"));
      try {
        await mkdir(path.dirname(originalPath), { recursive: true });
        await copyFile(snapshotPath, originalPath);
      } catch (restoreError: unknown) {
        restoreFailures.push(
          `restore metadata ${relativeMetadata}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      }
    }
    for (const file of plan.files) {
      const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
      const backupPath = path.join(backupDir, "blobs", ...file.relative_path.split("/"));
      try {
        await mkdir(path.dirname(absolute), { recursive: true });
        await copyFile(backupPath, absolute);
      } catch (restoreError: unknown) {
        restoreFailures.push(
          `restore blob ${file.relative_path}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
        );
      }
    }
    if (restoreFailures.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; rollback restore failures: ${restoreFailures.join("; ")}`,
        { cause: error },
      );
    }
    throw error;
  }
  return { backupDir };
}

interface ParsedMigrationArgs {
  help: boolean;
  mode: "plan" | "upload" | "apply-repo" | "rollback";
  sourceDir: string;
  bucket: string;
  outDir: string | undefined;
  executionFile: string | undefined;
  ownerAuthorized: boolean;
  thresholdExceeded: boolean;
  invalid: string | undefined;
}

function parseMigrationArgs(argv: readonly string[]): ParsedMigrationArgs {
  const out: ParsedMigrationArgs = {
    help: false,
    mode: "plan",
    sourceDir: HISTORICAL_GAME_STATE_DIR,
    bucket: "stfc-game-state",
    outDir: undefined,
    executionFile: undefined,
    ownerAuthorized: false,
    thresholdExceeded: false,
    invalid: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--owner-authorized") {
      out.ownerAuthorized = true;
    } else if (arg === "--threshold-exceeded") {
      out.thresholdExceeded = true;
    } else if (arg === "--upload") {
      out.mode = "upload";
    } else if (arg === "--apply-repo") {
      out.mode = "apply-repo";
    } else if (arg === "--rollback") {
      out.mode = "rollback";
    } else if (arg === "--source-dir") {
      out.sourceDir = argv[++index] ?? "";
    } else if (arg === "--bucket") {
      out.bucket = argv[++index] ?? "";
    } else if (arg === "--out-dir") {
      out.outDir = argv[++index] ?? "";
    } else if (arg === "--execution-file") {
      out.executionFile = argv[++index] ?? "";
    } else {
      out.invalid = `Unknown argument: ${arg}`;
      break;
    }
  }

  if (!out.sourceDir.trim()) out.invalid = "--source-dir requires a path";
  if (!out.bucket.trim()) out.invalid = "--bucket requires a value";
  return out;
}

function printMigrationUsage(write: (value: string) => unknown): void {
  write(
    [
      "Usage:",
      "  node scripts/migrate-historical-game-state.ts [--source-dir <path>] [--bucket <bucket>] [--out-dir <path>] [--owner-authorized]",
      "",
      "Modes:",
      "  (default)               Print a dry-run migration plan; no files or R2 objects change.",
      "  --upload                 Upload planned objects to R2. Requires both --owner-authorized and",
      "                           STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1 plus R2 credentials.",
      "  --apply-repo             Write manifests and remove listed blobs after a matching --upload",
      "                           execution file. Requires --owner-authorized.",
      "  --rollback               Delete uploaded R2 objects listed in --execution-file.",
      "                           Requires --owner-authorized and R2 credentials.",
      "",
      "  --threshold-exceeded    Record the 100 MiB storage-monitor activation trigger.",
      "                          Owner authorization is the explicit-owner equivalent.",
      "",
      "  --execution-file <path>  Upload or rollback execution state.",
      "",
    ].join("\n"),
  );
}

export async function runHistoricalMigrationCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
}: {
  argv?: readonly string[];
  env?: Record<string, string | undefined>;
  stdout?: { write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
} = {}): Promise<number> {
  const args = parseMigrationArgs(argv);
  if (args.help) {
    printMigrationUsage((value) => stdout.write(value));
    return 0;
  }
  if (args.invalid) {
    stderr.write(`${args.invalid}\n`);
    printMigrationUsage((value) => stderr.write(value));
    return 2;
  }

  if (args.mode === "plan") {
    const plan = await buildHistoricalMigrationPlan({
      sourceDir: args.sourceDir,
      bucket: env["STFC_GAME_STATE_R2_BUCKET"] || args.bucket,
    });
    stdout.write(stableJson(plan));
    return 0;
  }

  const authorization = authorizeHistoricalMigrationMutation({
    ownerAuthorized: args.ownerAuthorized,
    thresholdExceeded: args.thresholdExceeded,
    env,
  });

  if (args.mode === "upload") {
    const plan = await buildHistoricalMigrationPlan({
      sourceDir: args.sourceDir,
      bucket: env["STFC_GAME_STATE_R2_BUCKET"] || args.bucket,
    });
    if (!args.outDir) throw new Error("--upload requires --out-dir");
    const accountId = env["CLOUDFLARE_ACCOUNT_ID"];
    const accessKeyId = env["CLOUDFLARE_R2_ACCESS_KEY_ID"];
    const secretAccessKey = env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
    if (!accountId || !accessKeyId || !secretAccessKey) {
      throw new Error("R2 upload requires Cloudflare account ID and R2 access credentials");
    }
    const execution = await executeHistoricalMigrationUpload({
      plan,
      authorization,
      config: {
        accountId,
        accessKeyId,
        secretAccessKey,
        bucket: plan.bucket,
      },
    });
    await mkdir(args.outDir, { recursive: true });
    await writeJsonAtomic(
      path.join(args.outDir, "historical-migration-execution.json"),
      execution,
    );
    stdout.write(
      stableJson({
        uploaded: execution.uploaded.length,
        execution_file: path.join(args.outDir, "historical-migration-execution.json"),
      }),
    );
    return 0;
  }

  if (!args.executionFile) {
    throw new Error(`--${args.mode} requires --execution-file`);
  }
  const execution = await readExistingJson(path.resolve(args.executionFile)) as HistoricalMigrationExecution | undefined;
  if (!execution) throw new Error(`execution file not found: ${args.executionFile}`);
  validateHistoricalMigrationExecution(execution);

  if (args.mode === "apply-repo") {
    const plan = await buildHistoricalMigrationPlan({
      sourceDir: args.sourceDir,
      bucket: env["STFC_GAME_STATE_R2_BUCKET"] || args.bucket,
    });
    if (execution.plan.source_dir !== plan.source_dir) {
      throw new Error("execution file source inventory differs from the current source");
    }
    if (JSON.stringify(execution.plan.files) !== JSON.stringify(plan.files)) {
      throw new Error("execution file inventory differs from the current source");
    }
    const { backupDir } = await applyHistoricalMigrationRepository({
      sourceDir: args.sourceDir,
      plan: execution.plan,
      authorization,
    });
    stdout.write(
      stableJson({
        applied: execution.plan.files.length,
        backup_dir: backupDir,
      }),
    );
    return 0;
  }

  const accountId = env["CLOUDFLARE_ACCOUNT_ID"];
  const accessKeyId = env["CLOUDFLARE_R2_ACCESS_KEY_ID"];
  const secretAccessKey = env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("R2 rollback requires Cloudflare account ID and R2 access credentials");
  }
  await rollbackHistoricalMigrationUpload({
    execution,
    authorization,
    config: {
      accountId,
      accessKeyId,
      secretAccessKey,
      bucket: execution.plan.bucket,
    },
  });
  stdout.write(stableJson({ rolled_back: execution.uploaded.length }));
  return 0;
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    path.resolve(process.argv[1]).endsWith("migrate-historical-game-state.ts"));

if (isDirectRun) {
  runHistoricalMigrationCli().then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
