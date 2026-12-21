import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  deleteR2Object,
  uploadR2Object,
  getR2Object,
  R2ExistingObjectError,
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
  account_id: string;
  lifecycle_registry_path: string;
  threshold_exceeded: boolean;
  rolled_back: boolean;
  repository_applied: boolean;
  apply_state:
    | "idle"
    | "applying"
    | "applied"
    | "restored"
    | "restore-required"
    | "rolling-back";
  backup_dir: string | undefined;
  attempted_r2_keys: string[];
  unresolved_r2_keys: string[];
  rejected_r2_keys: string[];
  cleanup_failures: string[];
  plan_sha256: string;
  uploaded_sha256: string;
  execution_sha256: string;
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
  if (thresholdExceeded && env[MIGRATION_THRESHOLD_ENV] !== "1") {
    throw new Error(
      "historical migration threshold trigger requires STFC_GAME_STATE_MIGRATION_THRESHOLD_EXCEEDED=1",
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
    ifNoneMatch?: "*";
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

interface RemoteVerifyImpl {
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
    raw = (await readRegularMigrationFile(filePath)).toString("utf8");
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
  await writeBufferAtomic(filePath, Buffer.from(stableJson(value), "utf8"));
}

async function writeBufferAtomic(filePath: string, value: Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempDir = await mkdtemp(path.join(path.dirname(filePath), ".migration-tmp-"));
  const tempPath = path.join(tempDir, "payload.json");
  try {
    const tempHandle = await open(tempPath, "wx", 0o600);
    try {
      await tempHandle.writeFile(value);
      await tempHandle.sync();
    } finally {
      await tempHandle.close();
    }
    await rename(tempPath, filePath);
    await syncPublishedDirectoryChain(path.dirname(filePath));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function syncPublishedFile(filePath: string): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncPublishedDirectoryChain(path.dirname(filePath));
}

// Linux directory fsync cannot be forced to fail by spoofing process.platform,
// and Windows fails every directory sync, so tests cannot selectively reach
// the source-tree failure branch without this seam. Unset in production.
let historicalDirectorySyncForTests:
  | ((directoryPath: string) => Promise<void>)
  | undefined;

export function setHistoricalDirectorySyncForTests(
  syncDirectory: ((directoryPath: string) => Promise<void>) | undefined,
): void {
  historicalDirectorySyncForTests = syncDirectory;
}

async function syncPublishedDirectoryChain(directoryPath: string): Promise<void> {
  if (historicalDirectorySyncForTests) {
    await historicalDirectorySyncForTests(directoryPath);
    return;
  }
  if (process.platform === "win32") return;
  let directory = path.resolve(directoryPath);
  while (true) {
    const directoryHandle = await open(directory, fsConstants.O_RDONLY);
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

async function copyFileDurable(sourcePath: string, destinationPath: string): Promise<void> {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  await copyFile(sourcePath, destinationPath);
  await syncPublishedFile(destinationPath);
}

async function readRegularMigrationFile(filePath: string): Promise<Buffer> {
  const flags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // codeql[js/insecure-temporary-file] - O_RDONLY/O_NOFOLLOW open of an existing migration blob; no temporary file is created.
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

async function verifyRegularMigrationFile({
  filePath,
  expectedSha256,
  expectedSize,
}: {
  filePath: string;
  expectedSha256: string;
  expectedSize: number;
}): Promise<void> {
  const flags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  const handle = await open(filePath, flags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== expectedSize) {
      throw new Error(`historical migration file verification failed: ${filePath}`);
    }
    let pathInfo: Awaited<ReturnType<typeof lstat>> | undefined;
    if (process.platform === "win32") {
      pathInfo = await lstat(filePath);
      if (
        !pathInfo.isFile() ||
        pathInfo.isSymbolicLink() ||
        pathInfo.dev !== info.dev ||
        pathInfo.ino !== info.ino ||
        pathInfo.size !== info.size ||
        pathInfo.mtimeMs !== info.mtimeMs
      ) {
        throw new Error(`historical migration file changed while opening: ${filePath}`);
      }
    }
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      size += buffer.length;
    }
    if (size !== expectedSize || hash.digest("hex") !== expectedSha256) {
      throw new Error(`historical migration file verification failed: ${filePath}`);
    }
    if (process.platform === "win32") {
      const finalPathInfo = await lstat(filePath);
      if (
        !finalPathInfo.isFile() ||
        finalPathInfo.isSymbolicLink() ||
        !pathInfo ||
        finalPathInfo.dev !== pathInfo.dev ||
        finalPathInfo.ino !== pathInfo.ino ||
        finalPathInfo.size !== pathInfo.size ||
        finalPathInfo.mtimeMs !== pathInfo.mtimeMs
      ) {
        throw new Error(`historical migration file changed while verifying: ${filePath}`);
      }
    }
  } finally {
    await handle.close();
  }
}

async function copyVerifiedMigrationFileAtomic({
  sourcePath,
  destinationPath,
  expectedSha256,
  expectedSize,
}: {
  sourcePath: string;
  destinationPath: string;
  expectedSha256: string;
  expectedSize: number;
}): Promise<void> {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  const tempDir = await mkdtemp(
    path.join(path.dirname(destinationPath), ".migration-restore-"),
  );
  const tempPath = path.join(tempDir, "payload");
  try {
    await copyFile(sourcePath, tempPath);
    await verifyRegularMigrationFile({
      filePath: tempPath,
      expectedSha256,
      expectedSize,
    });
    await syncPublishedFile(tempPath);
    await link(tempPath, destinationPath);
    await syncPublishedFile(destinationPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

interface VerifiedMigrationRestoreBlob {
  absolute: string;
  relativePath: string;
  stagedPath: string;
  sha256: string;
  sizeBytes: number;
  needsRestore: boolean;
}

async function withVerifiedMigrationRestoreStaging<T>({
  backupDir,
  resolvedSource,
  files,
  operation,
}: {
  backupDir: string;
  resolvedSource: string;
  files: HistoricalMigrationFile[];
  operation: (payloads: VerifiedMigrationRestoreBlob[]) => Promise<T>;
}): Promise<T> {
  const stagingDir = await mkdtemp(
    path.join(backupDir, ".migration-restore-staging-"),
  );
  const payloads: VerifiedMigrationRestoreBlob[] = [];
  try {
    for (const file of files) {
      const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
      const backupPath = path.join(backupDir, "blobs", ...file.relative_path.split("/"));
      const stagedPath = path.join(stagingDir, ...file.relative_path.split("/"));
      await mkdir(path.dirname(stagedPath), { recursive: true });
      try {
        await copyFile(backupPath, stagedPath);
        await verifyRegularMigrationFile({
          filePath: stagedPath,
          expectedSha256: file.sha256,
          expectedSize: file.size_bytes,
        });
      } catch (error: unknown) {
        throw new Error(
          `restore blob preflight failed ${file.relative_path}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      let destinationMatches = false;
      try {
        await verifyRegularMigrationFile({
          filePath: absolute,
          expectedSha256: file.sha256,
          expectedSize: file.size_bytes,
        });
        destinationMatches = true;
      } catch (error: unknown) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          // The removed blob is expected after repository application.
        } else {
          throw new Error(
            `restore destination changed after migration backup: ${file.relative_path}`,
            { cause: error },
          );
        }
      }
      payloads.push({
        absolute,
        relativePath: file.relative_path,
        stagedPath,
        sha256: file.sha256,
        sizeBytes: file.size_bytes,
        needsRestore: !destinationMatches,
      });
    }
    return await operation(payloads);
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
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
  const sourceInfo = await lstat(resolvedSource);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error(`historical migration source is not a real directory: ${resolvedSource}`);
  }

  async function walk(directory: string): Promise<void> {
    const directoryInfo = await lstat(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error(`historical migration directory is not real: ${directory}`);
    }
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`historical migration inventory contains a symlink: ${normalizeRelativePath(path.relative(resolvedSource, absolute))}`);
      }
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = normalizeRelativePath(path.relative(resolvedSource, absolute));
      if (
        path.posix.basename(relativePath) === "manifest.json" ||
        path.posix.basename(relativePath) === "_index.json" ||
        path.posix.basename(relativePath) === "_verification-reservations.json" ||
        path.posix.basename(relativePath) === ".gitkeep" ||
        relativePath.includes("/.git/")
      ) {
        continue;
      }
      if (relativePath.endsWith(".lineage.json")) {
        let ownCompanion = false;
        try {
          const ownCompanionInfo = await lstat(`${absolute}.lineage.json`);
          ownCompanion = ownCompanionInfo.isFile();
        } catch (error: unknown) {
          if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
        }
        if (!ownCompanion) {
        const blobPath = absolute.slice(0, -".lineage.json".length);
        try {
          const blobInfo = await lstat(blobPath);
          if (blobInfo.isFile()) continue;
        } catch (error: unknown) {
          if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
        }
        const dayDir = path.dirname(absolute);
        const siblingName = path.posix.basename(relativePath.slice(0, -".lineage.json".length));
        const manifest = await readExistingJson(path.join(dayDir, "manifest.json"));
        const manifestFiles = Array.isArray(manifest?.["files"])
          ? manifest["files"] as Array<Record<string, unknown>>
          : [];
        const index = await readExistingJson(path.join(dayDir, "_index.json"));
        const indexFiles = Array.isArray(index?.["files"])
          ? index["files"] as Array<Record<string, unknown>>
          : [];
        const hasSiblingManifestEntry = manifestFiles.some(
          (entry) => entry["filename"] === siblingName || entry["r2_key"] === `${path.posix.basename(path.dirname(relativePath))}/${siblingName}`,
        );
        const hasSiblingIndexEntry = indexFiles.some(
          (entry) => entry["filename"] === siblingName,
        );
        if (hasSiblingManifestEntry || hasSiblingIndexEntry) continue;
        throw new Error(`orphaned lineage metadata is not a historical blob: ${relativePath}`);
        }
      }
      assertCanonicalMigrationPath(relativePath);

      const parts = relativePath.split("/");
      const day = parts[0];
      if (parts.length < 2 || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new Error(`historical game-state blob is outside a YYYY-MM-DD day folder: ${relativePath}`);
      }

      const buffer = await readRegularMigrationFile(absolute);
      if (buffer.length === 0) {
        throw new Error(`historical game-state blob is empty: ${relativePath}`);
      }
      let contentType = contentTypeForFilename(relativePath);
      const lineage = await readExistingJson(`${absolute}.lineage.json`);
      if (typeof lineage?.["content_type"] === "string" && lineage["content_type"].trim()) {
        contentType = lineage["content_type"];
      }

      files.push({
        relative_path: relativePath,
        filename: path.basename(relativePath),
        r2_bucket: bucket,
        r2_key: relativePath,
        sha256: sha256Hex(buffer),
        size_bytes: buffer.length,
        content_type: contentType,
        access: "signed-url-required",
        retention: "forever",
      });
    }
  }

  await walk(resolvedSource);
  files.sort((a, b) => (
    a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0
  ));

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

export function hashHistoricalMigrationExecution(
  execution: HistoricalMigrationExecution,
): string {
  const { execution_sha256: _executionSha256, ...integrity } = execution;
  return sha256Hex(stableJson(integrity));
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

async function verifyRealMigrationDirectoryChain(
  sourceDir: string,
  relativePath: string,
): Promise<void> {
  assertCanonicalMigrationPath(relativePath);
  const resolvedSource = path.resolve(sourceDir);
  const sourceInfo = await lstat(resolvedSource);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error(`historical migration source is not a real directory: ${resolvedSource}`);
  }
  const day = relativePath.split("/")[0];
  if (!day) throw new Error(`migration file has no day folder: ${relativePath}`);
  const dayDir = path.join(resolvedSource, day);
  const dayInfo = await lstat(dayDir);
  if (!dayInfo.isDirectory() || dayInfo.isSymbolicLink()) {
    throw new Error(`historical migration day folder is not a real directory: ${dayDir}`);
  }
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
    if (!file.content_type.trim()) {
      throw new Error(`migration plan has invalid content type for ${file.relative_path}`);
    }
    if (file.access !== "signed-url-required") {
      throw new Error(`migration plan has invalid access policy for ${file.relative_path}`);
    }
    if (file.retention !== "forever") {
      throw new Error(`migration plan has invalid retention policy for ${file.relative_path}`);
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
    if (existingManifest !== undefined && !Array.isArray(existingManifest["files"])) {
      throw new Error(`invalid files array in ${day}/manifest.json`);
    }

    const existingFiles = Array.isArray(existingManifest?.["files"])
      ? (existingManifest["files"] as Array<Record<string, unknown>>)
      : [];
    for (const existing of existingFiles) {
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        throw new Error(`invalid manifest entry in ${day}/manifest.json`);
      }
      if (existing["r2_bucket"] !== undefined && existing["r2_bucket"] !== plan.bucket) {
        throw new Error(`bucket mismatch for existing manifest entry in ${day}/manifest.json`);
      }
      if (existing["r2_bucket"] === undefined) {
        throw new Error(`existing manifest entry missing r2_bucket in ${day}/manifest.json`);
      }
    }
    const mergedFiles = existingFiles.map((entry) => ({ ...entry }));
    for (const file of dayFiles) {
      const existingIndex = mergedFiles.findIndex((entry) => entry["r2_key"] === file.r2_key);
      const existing = existingIndex >= 0 ? mergedFiles[existingIndex] : undefined;
      const day = file.relative_path.split("/")[0];
      const existingCapturedAt =
        existing && typeof existing["captured_at_utc"] === "string"
          ? existing["captured_at_utc"]
          : existing && typeof existing["captured_at"] === "string"
            ? existing["captured_at"]
            : undefined;
      const capturedAt =
        existingCapturedAt && existingCapturedAt.trim()
          ? existingCapturedAt
          : `${day ?? "1970-01-01"}T00:00:00Z`;
      const entry: Record<string, unknown> = {
        filename:
          existing && typeof existing["filename"] === "string"
            ? existing["filename"]
            : file.filename,
        r2_bucket: file.r2_bucket,
        r2_key: file.r2_key,
        sha256: file.sha256,
        size_bytes: file.size_bytes,
        content_type: file.content_type,
        captured_at: capturedAt,
        captured_at_utc: capturedAt,
        access: file.access,
        retention: file.retention,
        migration_source: "historical-automation-state-git",
      };
      if (existingIndex >= 0) {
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
    if (existingIndex !== undefined && !Array.isArray(existingIndex["files"])) {
      throw new Error(`invalid files array in ${day}/_index.json`);
    }
    const existingEntries = Array.isArray(existingIndex?.["files"])
      ? (existingIndex?.["files"] as Array<Record<string, unknown>>)
      : [];
    for (const existing of existingEntries) {
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        throw new Error(`invalid index entry in ${day}/_index.json`);
      }
      if (existing["r2_bucket"] !== undefined && existing["r2_bucket"] !== plan.bucket) {
        throw new Error(`bucket mismatch for existing index entry in ${day}/_index.json`);
      }
    }
    const indexFiles = existingEntries.map((entry) => ({ ...entry }));
    for (const file of dayFiles) {
      const existing = indexFiles.findIndex(
        (entry) => entry["r2_key"] === file.r2_key || entry["filename"] === file.filename,
      );
      const existingEntry = existing >= 0 ? indexFiles[existing] : undefined;
      if (
        existingEntry &&
        existingEntry["sha256"] !== undefined &&
        existingEntry["sha256"] !== file.sha256
      ) {
        throw new Error(`sha256 mismatch for existing index entry ${file.r2_key}`);
      }
      if (
        existingEntry &&
        existingEntry["size_bytes"] !== undefined &&
        existingEntry["size_bytes"] !== file.size_bytes
      ) {
        throw new Error(`size mismatch for existing index entry ${file.r2_key}`);
      }
      const entry: Record<string, unknown> = {
        filename:
          existingEntry && typeof existingEntry["filename"] === "string"
            ? existingEntry["filename"]
            : file.filename,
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
      if (existingLineage?.["size_bytes"] !== undefined && existingLineage["size_bytes"] !== file.size_bytes) {
        throw new Error(`size mismatch for existing lineage entry ${file.r2_key}`);
      }
      if (existingLineage?.["r2_bucket"] !== undefined && existingLineage["r2_bucket"] !== file.r2_bucket) {
        throw new Error(`bucket mismatch for existing lineage entry ${file.r2_key}`);
      }
      await writeJsonAtomic(lineagePath, {
        ...(existingLineage ?? {}),
        filename_original:
          typeof existingLineage?.["filename_original"] === "string"
            ? existingLineage["filename_original"]
            : file.filename,
        filename_stored:
          typeof existingLineage?.["filename_stored"] === "string"
            ? existingLineage["filename_stored"]
            : file.filename,
        sha256: file.sha256,
        size_bytes: file.size_bytes,
        content_type:
          typeof existingLineage?.["content_type"] === "string" &&
          existingLineage["content_type"].trim()
            ? existingLineage["content_type"]
            : file.content_type,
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
      (candidate) => candidate["r2_key"] === file.r2_key,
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
      typeof lineage["filename_original"] !== "string" ||
      typeof lineage["filename_stored"] !== "string" ||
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
  lifecycleDir,
  thresholdExceeded = false,
  fetchImpl,
  uploadImpl = uploadR2Object,
  deleteImpl = deleteR2Object,
  onExecutionUpdate,
  resumeEmptyInitialization = false,
  registryBindingDir,
}: {
  plan: HistoricalMigrationPlan;
  config: R2Config;
  authorization: MigrationMutationAuthorization;
  lifecycleDir: string;
  thresholdExceeded?: boolean;
  fetchImpl?: SignedR2FetchImpl;
  uploadImpl?: UploadImpl;
  deleteImpl?: DeleteImpl;
  onExecutionUpdate: (execution: HistoricalMigrationExecution) => Promise<void>;
  resumeEmptyInitialization?: boolean;
  registryBindingDir?: string;
}): Promise<HistoricalMigrationExecution> {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration upload is not owner-authorized");
  }
  if (!onExecutionUpdate) {
    throw new Error("historical migration upload requires a durable journal writer");
  }
  verifyHistoricalMigrationPlan(plan);
  if (config.bucket !== plan.bucket) {
    throw new Error(`R2 config bucket mismatch: ${config.bucket} !== ${plan.bucket}`);
  }
  await mkdir(lifecycleDir, { recursive: true });
  lifecycleDir = await realpath(lifecycleDir);
  const sourceDir = path.resolve(plan.source_dir);
  const planSha256 = hashHistoricalMigrationPlan(plan);
  const lifecycleRegistryPath = migrationLifecycleStatePath(
    config.accountId,
    planSha256,
    lifecycleDir,
  );
  await claimMigrationRegistryBinding({
    accountId: config.accountId,
    planSha256,
    lifecycleRegistryPath,
    registryBindingDir:
      registryBindingDir ??
      path.join(homedir(), ".stfc", "migration-registry-bindings"),
  });
  const uploaded: HistoricalMigrationExecution["uploaded"] = [];
  const attempted_r2_keys: string[] = [];
  const cleanup_failures: string[] = [];
  const unresolved_r2_keys: string[] = [];
  const rejected_r2_keys: string[] = [];
  const journaledUploadedKeys = new Set<string>();
  let currentUploadKey: string | undefined;
  let journalFailureAfterSuccess = false;
  const makeExecution = (): HistoricalMigrationExecution => {
    const execution: HistoricalMigrationExecution = {
      version: 1,
      account_id: config.accountId,
      lifecycle_registry_path: lifecycleRegistryPath,
      threshold_exceeded: thresholdExceeded,
      rolled_back: false,
      repository_applied: false,
      apply_state: "idle",
      backup_dir: undefined,
      attempted_r2_keys: [...attempted_r2_keys],
      unresolved_r2_keys: [...unresolved_r2_keys],
      rejected_r2_keys: [...rejected_r2_keys],
      cleanup_failures: [...cleanup_failures],
      plan_sha256: planSha256,
      uploaded_sha256: hashHistoricalMigrationUploads(uploaded),
      execution_sha256: "",
      plan,
      uploaded,
    };
    execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
    return execution;
  };

  const existingLifecycle = await readMigrationLifecycleState(
    config.accountId,
    planSha256,
    lifecycleDir,
  );
  const canResumeInitialization =
    existingLifecycle?.execution !== undefined &&
    isEmptyMigrationUploadInitialization(existingLifecycle.execution) &&
    (existingLifecycle.apply_state === "initializing" ||
      (existingLifecycle.apply_state === "idle" && resumeEmptyInitialization));
  if (existingLifecycle && !canResumeInitialization) {
    throw new Error("migration lifecycle registry already exists for this upload plan");
  }
  const initialExecution = makeExecution();
  await writeMigrationLifecycleState(
    config.accountId,
    planSha256,
    {
      apply_state: "initializing",
      repository_applied: false,
      rolled_back: false,
    },
    lifecycleDir,
    initialExecution,
  );
  await onExecutionUpdate(initialExecution);
  await writeMigrationLifecycleState(
    config.accountId,
    planSha256,
    {
      apply_state: "idle",
      repository_applied: false,
      rolled_back: false,
      execution_sha256: initialExecution.execution_sha256,
    },
    lifecycleDir,
    initialExecution,
  );

  try {
    for (const file of plan.files) {
      const absolute = resolveContainedMigrationPath(sourceDir, file.relative_path);
      const buffer = await readRegularMigrationFile(absolute);
      if (buffer.length !== file.size_bytes || sha256Hex(buffer) !== file.sha256) {
        throw new Error(`historical blob changed during migration: ${file.relative_path}`);
      }
      currentUploadKey = file.r2_key;
      if (!attempted_r2_keys.includes(file.r2_key)) {
        attempted_r2_keys.push(file.r2_key);
      }
      if (!unresolved_r2_keys.includes(file.r2_key)) {
        unresolved_r2_keys.push(file.r2_key);
      }
      const pendingExecution = makeExecution();
      await writeMigrationLifecycleState(
        config.accountId,
        planSha256,
        {
          apply_state: "uploading",
          repository_applied: false,
          rolled_back: false,
          execution_sha256: pendingExecution.execution_sha256,
        },
        lifecycleDir,
        pendingExecution,
      );
      await onExecutionUpdate(pendingExecution);
      const result = await uploadImpl({
        config,
        key: file.r2_key,
        buffer,
        contentType: file.content_type,
        ifNoneMatch: "*",
        fetchImpl,
      });
      if (result.bucket !== plan.bucket || result.key !== file.r2_key) {
        throw new Error(`unexpected R2 upload location: ${result.bucket}/${result.key}`);
      }
      if (result.sha256 !== file.sha256 || result.size !== file.size_bytes) {
        throw new Error(`R2 upload verification failed: ${file.r2_key}`);
      }
      uploaded.push({
        r2_key: file.r2_key,
        r2_bucket: result.bucket,
        sha256: result.sha256,
        size_bytes: result.size,
      });
      const unresolvedIndex = unresolved_r2_keys.indexOf(file.r2_key);
      if (unresolvedIndex >= 0) {
        unresolved_r2_keys.splice(unresolvedIndex, 1);
      }
      journalFailureAfterSuccess = true;
      const uploadedExecution = makeExecution();
      await writeMigrationLifecycleState(
        config.accountId,
        planSha256,
        {
          apply_state: "uploading",
          repository_applied: false,
          rolled_back: false,
          execution_sha256: uploadedExecution.execution_sha256,
        },
        lifecycleDir,
        uploadedExecution,
      );
      await onExecutionUpdate(uploadedExecution);
      journalFailureAfterSuccess = false;
      journaledUploadedKeys.add(file.r2_key);
      currentUploadKey = undefined;
    }
  } catch (error: unknown) {
    const cleanupFailures: string[] = [];
    const existingObjectRejection =
      error instanceof R2ExistingObjectError ||
      (error instanceof Error && error.message.startsWith("R2 upload rejected existing object"));
    if (existingObjectRejection && currentUploadKey) {
      const unresolvedIndex = unresolved_r2_keys.indexOf(currentUploadKey);
      if (unresolvedIndex >= 0) {
        unresolved_r2_keys.splice(unresolvedIndex, 1);
      }
      if (!rejected_r2_keys.includes(currentUploadKey)) {
        rejected_r2_keys.push(currentUploadKey);
      }
      try {
        await writeMigrationRejectedKeys(
          config.accountId,
          planSha256,
          lifecycleDir,
          rejected_r2_keys,
        );
      } catch (markerError: unknown) {
        throw new Error(
          `cannot durably classify rejected R2 object ${currentUploadKey}: ${markerError instanceof Error ? markerError.message : String(markerError)}`,
          { cause: markerError },
        );
      }
    }
    if (journalFailureAfterSuccess && currentUploadKey) {
      for (const upload of uploaded) {
        const journalFailure = `${upload.r2_key}: post-upload journal write failed`;
        cleanup_failures.push(journalFailure);
        cleanupFailures.push(journalFailure);
      }
    }
    if (
      currentUploadKey &&
      !existingObjectRejection &&
      !journalFailureAfterSuccess &&
      !unresolved_r2_keys.includes(currentUploadKey)
    ) {
      unresolved_r2_keys.push(currentUploadKey);
    }
    const cleanupKeys = journalFailureAfterSuccess
      ? new Set<string>()
      : new Set([...journaledUploadedKeys]);
    for (const key of cleanupKeys) {
      const originalUpload = uploaded.find((upload) => upload.r2_key === key);
      let deleteSucceeded = false;
      try {
        if (!unresolved_r2_keys.includes(key)) {
          unresolved_r2_keys.push(key);
        }
        const pendingDeleteExecution = makeExecution();
        await writeMigrationLifecycleState(
          config.accountId,
          planSha256,
          {
            apply_state: "uploading",
            repository_applied: false,
            rolled_back: false,
            execution_sha256: pendingDeleteExecution.execution_sha256,
          },
          lifecycleDir,
          pendingDeleteExecution,
        );
        await onExecutionUpdate(pendingDeleteExecution);
        await deleteImpl({ config, key, fetchImpl });
        deleteSucceeded = true;
        const cleanedIndex = uploaded.findIndex((upload) => upload.r2_key === key);
        if (cleanedIndex >= 0) {
          uploaded.splice(cleanedIndex, 1);
        }
        unresolved_r2_keys.splice(unresolved_r2_keys.indexOf(key), 1);
        const cleanedExecution = makeExecution();
        await writeMigrationLifecycleState(
          config.accountId,
          planSha256,
          {
            apply_state: "uploading",
            repository_applied: false,
            rolled_back: false,
            execution_sha256: cleanedExecution.execution_sha256,
          },
          lifecycleDir,
          cleanedExecution,
        );
        await onExecutionUpdate(cleanedExecution);
      } catch (cleanupError: unknown) {
        if (deleteSucceeded && originalUpload && !uploaded.some((upload) => upload.r2_key === key)) {
          uploaded.push(originalUpload);
          uploaded.sort((left, right) =>
            left.r2_key < right.r2_key ? -1 : left.r2_key > right.r2_key ? 1 : 0
          );
        }
        if (!unresolved_r2_keys.includes(key)) {
          unresolved_r2_keys.push(key);
        }
        cleanupFailures.push(
          `${key}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    cleanup_failures.push(...cleanupFailures);
    try {
      const failedExecution = makeExecution();
      await writeMigrationLifecycleState(
        config.accountId,
        planSha256,
        {
          apply_state: "uploading",
          repository_applied: false,
          rolled_back: false,
          execution_sha256: failedExecution.execution_sha256,
        },
        lifecycleDir,
        failedExecution,
      );
      await onExecutionUpdate(failedExecution);
    } catch (journalError: unknown) {
      const journalFailure = `execution journal: ${journalError instanceof Error ? journalError.message : String(journalError)}`;
      cleanup_failures.push(journalFailure);
      cleanupFailures.push(journalFailure);
    }
    if (cleanupFailures.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; confirmed-upload rollback cleanup failed: ${cleanupFailures.join("; ")}`,
        { cause: error },
      );
    }
    throw error;
  }

  const execution = makeExecution();
  await writeMigrationLifecycleState(
    config.accountId,
    planSha256,
    {
      apply_state: "idle",
      repository_applied: false,
      rolled_back: false,
      execution_sha256: execution.execution_sha256,
    },
    lifecycleDir,
    execution,
  );
  await onExecutionUpdate(execution);
  return execution;
}

export function validateHistoricalMigrationExecution(execution: HistoricalMigrationExecution): void {
  if (execution.version !== 1) {
    throw new Error(`unsupported migration execution version: ${String(execution.version)}`);
  }
  if (!execution.account_id.trim()) {
    throw new Error("migration execution account id is empty");
  }
  if (
    typeof execution.lifecycle_registry_path !== "string" ||
    !path.isAbsolute(execution.lifecycle_registry_path)
  ) {
    throw new Error("migration execution lifecycle registry path is invalid");
  }
  if (typeof execution.threshold_exceeded !== "boolean") {
    throw new Error("migration execution threshold state is invalid");
  }
  if (typeof execution.rolled_back !== "boolean" || typeof execution.repository_applied !== "boolean") {
    throw new Error("migration execution lifecycle state is invalid");
  }
  if (!Array.isArray(execution.attempted_r2_keys)) {
    throw new Error("migration execution attempted key list is invalid");
  }
  if (!Array.isArray(execution.cleanup_failures)) {
    throw new Error("migration execution cleanup failure list is invalid");
  }
  if (!Array.isArray(execution.unresolved_r2_keys)) {
    throw new Error("migration execution unresolved key list is invalid");
  }
  if (!Array.isArray(execution.rejected_r2_keys)) {
    throw new Error("migration execution rejected key list is invalid");
  }
  if (
    ![
      "idle",
      "applying",
      "applied",
      "restored",
      "restore-required",
      "rolling-back",
    ].includes(execution.apply_state) ||
    (execution.backup_dir !== undefined && typeof execution.backup_dir !== "string")
  ) {
    throw new Error("migration execution apply state is invalid");
  }
  if (execution.execution_sha256 !== hashHistoricalMigrationExecution(execution)) {
    throw new Error("migration execution integrity hash mismatch");
  }
  verifyHistoricalMigrationPlan(execution.plan);
  if (execution.plan_sha256 !== hashHistoricalMigrationPlan(execution.plan)) {
    throw new Error("migration execution plan hash mismatch");
  }
  const expectedRegistryPath = path.resolve(
    migrationLifecycleStatePath(
      execution.account_id,
      execution.plan_sha256,
      path.dirname(execution.lifecycle_registry_path),
    ),
  );
  if (path.resolve(execution.lifecycle_registry_path) !== expectedRegistryPath) {
    throw new Error("migration execution lifecycle registry binding is invalid");
  }
  if (execution.uploaded_sha256 !== hashHistoricalMigrationUploads(execution.uploaded)) {
    throw new Error("migration execution uploaded records hash mismatch");
  }
  if (execution.uploaded.length > execution.plan.files.length) {
    throw new Error("migration execution contains extra uploaded records");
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
  for (const key of execution.rejected_r2_keys) {
    if (
      !execution.plan.files.some((file) => file.r2_key === key) ||
      execution.uploaded.some((upload) => upload.r2_key === key) ||
      execution.unresolved_r2_keys.includes(key)
    ) {
      throw new Error(`rejected execution key is invalid or still reconciliable: ${key}`);
    }
  }
}

export function reconcileHistoricalMigrationExecution({
  execution,
  key,
  outcome,
}: {
  execution: HistoricalMigrationExecution;
  key: string;
  outcome: "created" | "absent";
}): void {
  validateHistoricalMigrationExecution(execution);
  if (execution.rejected_r2_keys.includes(key)) {
    throw new Error(`R2 key belongs to a pre-existing non-owned object: ${key}`);
  }
  if (!execution.unresolved_r2_keys.includes(key)) {
    throw new Error(`R2 key is not an unresolved migration outcome: ${key}`);
  }
  if (execution.repository_applied) {
    throw new Error("cannot reconcile an applied migration execution");
  }
  const unresolvedIndex = execution.unresolved_r2_keys.indexOf(key);
  execution.unresolved_r2_keys.splice(unresolvedIndex, 1);
  execution.cleanup_failures = execution.cleanup_failures.filter(
    (failure) => !failure.startsWith(`${key}:`),
  );
  execution.attempted_r2_keys = execution.attempted_r2_keys.filter(
    (attemptedKey) => attemptedKey !== key,
  );
  if (outcome === "created") {
    const planned = execution.plan.files.find((file) => file.r2_key === key);
    if (!planned) {
      throw new Error(`cannot reconcile unknown migration R2 key: ${key}`);
    }
    if (!execution.uploaded.some((upload) => upload.r2_key === key)) {
      execution.uploaded.push({
        r2_key: key,
        r2_bucket: execution.plan.bucket,
        sha256: planned.sha256,
        size_bytes: planned.size_bytes,
      });
      execution.uploaded.sort((a, b) => (
        a.r2_key < b.r2_key ? -1 : a.r2_key > b.r2_key ? 1 : 0
      ));
    }
  } else {
    execution.uploaded = execution.uploaded.filter((upload) => upload.r2_key !== key);
  }
  execution.uploaded_sha256 = hashHistoricalMigrationUploads(execution.uploaded);
  execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
}

export async function restoreHistoricalMigrationRepository({
  sourceDir,
  plan,
  execution,
  authorization,
  lifecycleDir,
  onExecutionUpdate,
}: {
  sourceDir: string;
  plan: HistoricalMigrationPlan;
  execution: HistoricalMigrationExecution;
  authorization: MigrationMutationAuthorization;
  lifecycleDir: string;
  onExecutionUpdate: (execution: HistoricalMigrationExecution) => Promise<void>;
}): Promise<{ restored: number }> {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration repository restore is not owner-authorized");
  }
  if (!onExecutionUpdate) {
    throw new Error("historical migration repository restore requires a durable journal writer");
  }
  validateHistoricalMigrationExecution(execution);
  await assertMigrationLifecycleBinding(execution, lifecycleDir);
  const lifecycleState = await readMigrationLifecycleState(
    execution.account_id,
    execution.plan_sha256,
    lifecycleDir,
  );
  assertLifecycleStateAvailable(lifecycleState);
  await adoptAuthoritativeMigrationExecution(execution, lifecycleState, lifecycleDir);
  const finalizationMismatch =
    (lifecycleState.apply_state === "applying" &&
      execution.apply_state === "applied");
  if (
    lifecycleState?.repository_applied &&
    lifecycleState.apply_state !== "restore-required" &&
    !finalizationMismatch
  ) {
    throw new Error("cannot roll back R2 uploads after the repository migration has been applied");
  }
  if (lifecycleState?.rolled_back) {
    throw new Error("migration execution has already been rolled back");
  }
  verifyHistoricalMigrationPlan(plan);
  if (execution.plan_sha256 !== hashHistoricalMigrationPlan(plan)) {
    throw new Error("migration execution does not match the restore plan");
  }
  const plannedSourceDir = normalizeRelativePath(
    path.relative(process.cwd(), path.resolve(sourceDir)),
  );
  if (execution.plan.source_dir !== plannedSourceDir) {
    throw new Error("migration execution source directory differs from the restore source");
  }
  if (!execution.backup_dir) {
    throw new Error("migration execution has no retained backup directory");
  }
  const restoreRequired =
    lifecycleState?.apply_state === "restore-required" ||
    finalizationMismatch;
  if (
    execution.apply_state !== "applying" &&
    execution.apply_state !== "restored" &&
    execution.apply_state !== "restore-required" &&
    !(restoreRequired && execution.apply_state === "applied")
  ) {
    throw new Error("migration execution is not in a recoverable apply state");
  }
  const backupDir = await realpath(execution.backup_dir);
  const snapshotRoot = path.join(backupDir, "metadata");
  const resolvedSource = path.resolve(sourceDir);
  const metadataPaths = new Set<string>();
  for (const file of plan.files) {
    await verifyRealMigrationDirectoryChain(resolvedSource, file.relative_path);
    const day = file.relative_path.split("/")[0];
    if (!day) throw new Error(`migration file has no day folder: ${file.relative_path}`);
    metadataPaths.add(path.join(resolvedSource, day, "manifest.json"));
    metadataPaths.add(path.join(resolvedSource, day, "_index.json"));
    metadataPaths.add(`${resolveContainedMigrationPath(resolvedSource, file.relative_path)}.lineage.json`);
  }
  const backupRecord = await readHistoricalMigrationBackupRecord(backupDir, plan);
  const expectedMetadata = new Set(
    [...metadataPaths].map((metadataPath) =>
      normalizeRelativePath(path.relative(resolvedSource, metadataPath)),
    ),
  );
  const existingMetadata = new Set(backupRecord.existing_metadata);
  const missingMetadata = new Set(backupRecord.missing_metadata);
  if ([...existingMetadata].some((relative) => missingMetadata.has(relative))) {
    throw new Error("historical migration backup metadata presence is contradictory");
  }
  if (
    expectedMetadata.size !== existingMetadata.size + missingMetadata.size ||
    [...expectedMetadata].some(
      (relative) => !existingMetadata.has(relative) && !missingMetadata.has(relative),
    )
  ) {
    throw new Error("historical migration backup metadata inventory does not match the plan");
  }
  const hashEntries = Object.keys(backupRecord.metadata_hashes);
  if (
    hashEntries.length !== existingMetadata.size ||
    hashEntries.some((relative) => !existingMetadata.has(relative))
  ) {
    throw new Error("historical migration backup metadata hashes do not match its inventory");
  }
  await preflightHistoricalMigrationMetadataRestore({
    backupDir,
    resolvedSource,
    plan,
    backupRecord,
    metadataPaths,
  });
  const metadataPayloads: Array<{
    metadataPath: string;
    relativeMetadata: string;
    buffer: Buffer | undefined;
  }> = [];
  for (const metadataPath of metadataPaths) {
    const relativeMetadata = normalizeRelativePath(path.relative(resolvedSource, metadataPath));
    const snapshotPath = path.join(snapshotRoot, ...relativeMetadata.split("/"));
    if (missingMetadata.has(relativeMetadata)) {
      await assertPathMissing(snapshotPath);
      metadataPayloads.push({
        metadataPath,
        relativeMetadata,
        buffer: undefined,
      });
      continue;
    }
    const expectedHash = backupRecord.metadata_hashes[relativeMetadata];
    if (!expectedHash) {
      throw new Error(`historical migration metadata hash is missing: ${relativeMetadata}`);
    }
    const snapshotBuffer = await readRegularMigrationFile(snapshotPath);
    if (sha256Hex(snapshotBuffer) !== expectedHash) {
      throw new Error(`historical metadata snapshot verification failed: ${relativeMetadata}`);
    }
    metadataPayloads.push({
      metadataPath,
      relativeMetadata,
      buffer: snapshotBuffer,
    });
  }
  return withVerifiedMigrationRestoreStaging({
    backupDir,
    resolvedSource,
    files: plan.files,
    operation: async (blobPayloads) => {
      execution.repository_applied = true;
      execution.apply_state = "restore-required";
      execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
      await onExecutionUpdate(execution);
      await writeMigrationLifecycleState(
        execution.account_id,
        execution.plan_sha256,
        {
          apply_state: "restore-required",
          repository_applied: true,
          rolled_back: false,
        },
        lifecycleDir,
        execution,
      );
      const restoreFailures: string[] = [];
      let restoredBlobs = 0;
      for (const payload of blobPayloads) {
        try {
          if (payload.needsRestore) {
            await copyVerifiedMigrationFileAtomic({
              sourcePath: payload.stagedPath,
              destinationPath: payload.absolute,
              expectedSha256: payload.sha256,
              expectedSize: payload.sizeBytes,
            });
            restoredBlobs += 1;
          }
        } catch (error: unknown) {
          restoreFailures.push(
            `restore blob ${payload.relativePath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (restoreFailures.length > 0) {
        throw new Error(
          `historical migration repository restore failed: ${restoreFailures.join("; ")}; retained backup: ${backupDir}`,
        );
      }
      for (const payload of metadataPayloads) {
        try {
          if (payload.buffer === undefined) {
            await rm(payload.metadataPath, { force: true });
            await syncPublishedDirectoryChain(
              path.dirname(payload.metadataPath),
            );
          } else {
            await writeBufferAtomic(payload.metadataPath, payload.buffer);
          }
        } catch (error: unknown) {
          restoreFailures.push(
            `restore metadata ${payload.relativeMetadata}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (restoreFailures.length > 0) {
        throw new Error(
          `historical migration repository restore failed: ${restoreFailures.join("; ")}; retained backup: ${backupDir}`,
        );
      }
      execution.repository_applied = false;
      execution.apply_state = "restored";
      execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
      await onExecutionUpdate(execution);
      await writeMigrationLifecycleState(
        execution.account_id,
        execution.plan_sha256,
        {
          apply_state: "restored",
          repository_applied: false,
          rolled_back: false,
        },
        lifecycleDir,
        execution,
      );
      return { restored: restoredBlobs };
    },
  });
}

interface HistoricalMigrationBackupRecord {
  version: 1;
  plan_sha256: string;
  existing_metadata: string[];
  missing_metadata: string[];
  metadata_hashes: Record<string, string>;
  plan: HistoricalMigrationPlan;
}

async function readHistoricalMigrationBackupRecord(
  backupDir: string,
  plan: HistoricalMigrationPlan,
): Promise<HistoricalMigrationBackupRecord> {
  const raw = await readRegularMigrationFile(
    path.join(backupDir, "historical-migration-backup.json"),
  );
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("historical migration backup record is invalid");
  }
  const record = parsed as Record<string, unknown>;
  const parsePaths = (value: unknown, field: string): string[] => {
    if (
      !Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string")
    ) {
      throw new Error(`historical migration backup ${field} is invalid`);
    }
    const entries = value as string[];
    if (new Set(entries).size !== entries.length) {
      throw new Error(`historical migration backup ${field} contains duplicates`);
    }
    return entries;
  };
  if (record["version"] !== 1) {
    throw new Error("unsupported historical migration backup record version");
  }
  const backupPlan = record["plan"] as HistoricalMigrationPlan;
  verifyHistoricalMigrationPlan(backupPlan);
  if (
    record["plan_sha256"] !== hashHistoricalMigrationPlan(plan) ||
    hashHistoricalMigrationPlan(backupPlan) !== hashHistoricalMigrationPlan(plan)
  ) {
    throw new Error("historical migration backup plan does not match the execution");
  }
  const metadataHashes = record["metadata_hashes"];
  if (!metadataHashes || typeof metadataHashes !== "object" || Array.isArray(metadataHashes)) {
    throw new Error("historical migration backup metadata hashes are invalid");
  }
  for (const [relative, hash] of Object.entries(metadataHashes)) {
    if (!relative || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`historical migration backup metadata hash is invalid: ${relative}`);
    }
  }
  return {
    version: 1,
    plan_sha256: String(record["plan_sha256"]),
    existing_metadata: parsePaths(record["existing_metadata"], "existing metadata"),
    missing_metadata: parsePaths(record["missing_metadata"], "missing metadata"),
    metadata_hashes: metadataHashes as Record<string, string>,
    plan: backupPlan,
  };
}

async function preflightHistoricalMigrationMetadataRestore({
  backupDir,
  resolvedSource,
  plan,
  backupRecord,
  metadataPaths,
}: {
  backupDir: string;
  resolvedSource: string;
  plan: HistoricalMigrationPlan;
  backupRecord: HistoricalMigrationBackupRecord;
  metadataPaths: Set<string>;
}): Promise<void> {
  const changedMetadata: Array<{
    metadataPath: string;
    relativeMetadata: string;
    current: Buffer | undefined;
  }> = [];
  for (const metadataPath of metadataPaths) {
    const relativeMetadata = normalizeRelativePath(
      path.relative(resolvedSource, metadataPath),
    );
    let current: Buffer | undefined;
    try {
      current = await readRegularMigrationFile(metadataPath);
    } catch (error: unknown) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    }
    const backupHash = backupRecord.metadata_hashes[relativeMetadata];
    if (
      (current === undefined && !backupHash) ||
      (current && backupHash && sha256Hex(current) === backupHash)
    ) {
      continue;
    }
    changedMetadata.push({
      metadataPath,
      relativeMetadata,
      current,
    });
  }
  if (changedMetadata.length === 0) return;

  const changedDays = new Set(
    changedMetadata.map(({ relativeMetadata }) =>
      relativeMetadata.split("/")[0],
    ),
  );
  const stagingRoot = await mkdtemp(
    path.join(backupDir, "metadata-destination-preflight-"),
  );
  try {
    for (const relativeMetadata of backupRecord.existing_metadata) {
      if (!changedDays.has(relativeMetadata.split("/")[0])) continue;
      const snapshotPath = path.join(
        backupDir,
        "metadata",
        ...relativeMetadata.split("/"),
      );
      const snapshot = await readRegularMigrationFile(snapshotPath);
      const expectedHash = backupRecord.metadata_hashes[relativeMetadata];
      if (!expectedHash || sha256Hex(snapshot) !== expectedHash) {
        throw new Error(
          `historical metadata snapshot verification failed: ${relativeMetadata}`,
        );
      }
      const stagedPath = path.join(stagingRoot, ...relativeMetadata.split("/"));
      await mkdir(path.dirname(stagedPath), { recursive: true });
      await copyFile(snapshotPath, stagedPath);
    }
    try {
      await writeHistoricalMigrationManifests({
        sourceDir: stagingRoot,
        plan: {
          ...plan,
          files: plan.files.filter((file) =>
            changedDays.has(file.relative_path.split("/")[0]),
          ),
        },
      });
    } catch {
      // A failed apply may leave metadata at an earlier backup/migration state.
    }

    for (const { relativeMetadata, current } of changedMetadata) {
      const appliedPath = path.join(
        stagingRoot,
        ...relativeMetadata.split("/"),
      );
      let applied: Buffer;
      try {
        applied = await readRegularMigrationFile(appliedPath);
      } catch (error: unknown) {
        throw new Error(
          `restore metadata destination changed after migration backup: ${relativeMetadata}`,
          { cause: error },
        );
      }
      if (!current || sha256Hex(current) !== sha256Hex(applied)) {
        throw new Error(
          `restore metadata destination changed after migration backup: ${relativeMetadata}`,
        );
      }
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

async function assertPathMissing(filePath: string): Promise<void> {
  try {
    await lstat(filePath);
    throw new Error(`unexpected historical migration backup snapshot: ${filePath}`);
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

export async function rollbackHistoricalMigrationUpload({
  execution,
  config,
  authorization,
  lifecycleDir,
  fetchImpl,
  deleteImpl = deleteR2Object,
  onExecutionUpdate,
}: {
  execution: HistoricalMigrationExecution;
  config: R2Config;
  authorization: MigrationMutationAuthorization;
  lifecycleDir: string;
  fetchImpl?: SignedR2FetchImpl;
  deleteImpl?: DeleteImpl;
  onExecutionUpdate: (execution: HistoricalMigrationExecution) => Promise<void>;
}): Promise<void> {
  return withMigrationLifecycleLock(
    `execution:${execution.account_id}:${execution.plan_sha256}`,
    async () => {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration rollback is not owner-authorized");
  }
  if (!onExecutionUpdate) {
    throw new Error("historical migration rollback requires a durable journal writer");
  }
  validateHistoricalMigrationExecution(execution);
  await assertMigrationLifecycleBinding(execution, lifecycleDir);
  const lifecycleState = await readMigrationLifecycleState(
    execution.account_id,
    execution.plan_sha256,
    lifecycleDir,
  );
  assertLifecycleStateAvailable(lifecycleState);
  if (!lifecycleState.execution) {
    throw new Error("migration lifecycle registry has no authoritative execution record");
  }
  if (lifecycleState.execution_sha256 !== execution.execution_sha256) {
    await adoptAuthoritativeMigrationExecution(execution, lifecycleState, lifecycleDir);
    await onExecutionUpdate(execution);
    throw new Error("migration execution journal is stale relative to its lifecycle registry");
  }
  if (lifecycleState?.apply_state === "restore-required") {
    throw new Error("cannot rollback while repository recovery is in progress");
  }
  if (lifecycleState?.apply_state === "initializing") {
    throw new Error("cannot rollback while migration upload initialization is in progress");
  }
  if (lifecycleState?.repository_applied) {
    throw new Error("cannot roll back R2 uploads after the repository migration has been applied");
  }
  if (lifecycleState?.apply_state === "applying") {
    throw new Error("cannot rollback while repository application is in progress");
  }
  if (lifecycleState.rolled_back && execution.rolled_back) {
    await onExecutionUpdate(execution);
    return;
  }
  if (lifecycleState?.rolled_back) {
    throw new Error("migration execution has already been rolled back");
  }
  if (execution.unresolved_r2_keys.length > 0) {
    throw new Error(
      `cannot rollback while unresolved R2 keys remain: ${execution.unresolved_r2_keys.join(", ")}`,
    );
  }
  if (config.bucket !== execution.plan.bucket) {
    throw new Error(`R2 config bucket mismatch: ${config.bucket} !== ${execution.plan.bucket}`);
  }
  if (config.accountId !== execution.account_id) {
    throw new Error(
      `R2 account mismatch for migration rollback: execution=${execution.account_id}, requested=${config.accountId}`,
    );
  }
  if (execution.rolled_back) {
    throw new Error("migration execution has already been rolled back");
  }
  if (execution.repository_applied) {
    throw new Error("cannot roll back R2 uploads after the repository migration has been applied");
  }
  if (execution.apply_state === "applying") {
    throw new Error("cannot rollback while repository application is in progress");
  }
  execution.apply_state = "rolling-back";
  execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
  await writeMigrationLifecycleState(
    execution.account_id,
    execution.plan_sha256,
    {
      apply_state: "rolling-back",
      repository_applied: false,
      rolled_back: false,
      execution_sha256: execution.execution_sha256,
    },
    lifecycleDir,
    execution,
  );
  await onExecutionUpdate(execution);
  const deleteFailures: string[] = [];
  const retryKeys = [...execution.uploaded];
  for (const upload of retryKeys) {
    if (!execution.unresolved_r2_keys.includes(upload.r2_key)) {
      execution.unresolved_r2_keys.push(upload.r2_key);
    }
    execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
    await writeMigrationLifecycleState(
      execution.account_id,
      execution.plan_sha256,
      {
        apply_state: "rolling-back",
        repository_applied: false,
        rolled_back: false,
        execution_sha256: execution.execution_sha256,
      },
      lifecycleDir,
      execution,
    );
    await onExecutionUpdate(execution);
    let deleteSucceeded = false;
    try {
      await deleteImpl({
        config,
        key: upload.r2_key,
        fetchImpl,
      });
      deleteSucceeded = true;
      execution.cleanup_failures = execution.cleanup_failures.filter(
        (failure) => !failure.startsWith(`${upload.r2_key}:`)
      );
      execution.uploaded = execution.uploaded.filter(
        (pendingUpload) => pendingUpload.r2_key !== upload.r2_key,
      );
      execution.uploaded_sha256 = hashHistoricalMigrationUploads(execution.uploaded);
      execution.unresolved_r2_keys = execution.unresolved_r2_keys.filter(
        (key) => key !== upload.r2_key,
      );
      execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
      await writeMigrationLifecycleState(
        execution.account_id,
        execution.plan_sha256,
        {
          apply_state: "rolling-back",
          repository_applied: false,
          rolled_back: false,
          execution_sha256: execution.execution_sha256,
        },
        lifecycleDir,
        execution,
      );
      await onExecutionUpdate(execution);
    } catch (deleteError: unknown) {
      if (deleteSucceeded && !execution.uploaded.some((item) => item.r2_key === upload.r2_key)) {
        execution.uploaded.push(upload);
        execution.uploaded.sort((left, right) =>
          left.r2_key < right.r2_key ? -1 : left.r2_key > right.r2_key ? 1 : 0
        );
        execution.uploaded_sha256 = hashHistoricalMigrationUploads(execution.uploaded);
      }
      if (!execution.unresolved_r2_keys.includes(upload.r2_key)) {
        execution.unresolved_r2_keys.push(upload.r2_key);
      }
      deleteFailures.push(
        `${upload.r2_key}: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`,
      );
    }
  }
  if (deleteFailures.length > 0) {
    execution.cleanup_failures = [
      ...execution.cleanup_failures,
      ...deleteFailures,
    ];
    execution.apply_state = "idle";
    execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
    await writeMigrationLifecycleState(
      execution.account_id,
      execution.plan_sha256,
      {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
        execution_sha256: execution.execution_sha256,
      },
      lifecycleDir,
      execution,
    );
    await onExecutionUpdate(execution);
    throw new Error(`R2 rollback delete failures: ${deleteFailures.join("; ")}`);
  }
  execution.cleanup_failures = [];
  execution.rolled_back = true;
  execution.apply_state = "idle";
  execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
  await writeMigrationLifecycleState(
    execution.account_id,
    execution.plan_sha256,
    {
      apply_state: "idle",
      repository_applied: false,
      rolled_back: true,
      execution_sha256: execution.execution_sha256,
    },
    lifecycleDir,
    execution,
  );
  await onExecutionUpdate(execution);
  });
}

export async function applyHistoricalMigrationRepository({
  sourceDir,
  plan,
  authorization,
  execution,
  remoteConfig,
  fetchImpl,
  remoteVerifyImpl = getR2Object,
  backupDir: ownerBackupDir,
  lifecycleDir,
  onExecutionUpdate,
}: {
  sourceDir: string;
  plan: HistoricalMigrationPlan;
  authorization: MigrationMutationAuthorization;
  execution: HistoricalMigrationExecution;
  remoteConfig: R2Config;
  fetchImpl?: SignedR2FetchImpl;
  remoteVerifyImpl?: RemoteVerifyImpl;
  backupDir?: string;
  lifecycleDir: string;
  onExecutionUpdate: (execution: HistoricalMigrationExecution) => Promise<void>;
}): Promise<{ backupDir: string }> {
  return withMigrationLifecycleLock(
    `execution:${execution.account_id}:${execution.plan_sha256}`,
    async () => {
  if (authorization[MIGRATION_MUTATION_AUTH] !== true) {
    throw new Error("historical migration repository application is not owner-authorized");
  }
  if (!onExecutionUpdate) {
    throw new Error("historical migration repository application requires a durable journal writer");
  }
  verifyHistoricalMigrationPlan(plan);
  validateHistoricalMigrationExecution(execution);
  await assertMigrationLifecycleBinding(execution, lifecycleDir);
  const lifecycleState = await readMigrationLifecycleState(
    execution.account_id,
    execution.plan_sha256,
    lifecycleDir,
  );
  assertLifecycleStateAvailable(lifecycleState);
  await adoptAuthoritativeMigrationExecution(execution, lifecycleState, lifecycleDir);
  assertCurrentMigrationRevision(execution, lifecycleState);
  const plannedSourceDir = normalizeRelativePath(
    path.relative(process.cwd(), path.resolve(sourceDir)),
  );
  if (
    execution.plan_sha256 !== hashHistoricalMigrationPlan(plan) ||
    execution.plan.source_dir !== plannedSourceDir
  ) {
    throw new Error("migration execution does not match the apply source and plan");
  }
  if (
    lifecycleState.apply_state === "applied" &&
    execution.apply_state === "applied" &&
    execution.repository_applied
  ) {
    if (!execution.backup_dir) {
      throw new Error("applied migration execution has no retained backup directory");
    }
    await onExecutionUpdate(execution);
    return { backupDir: execution.backup_dir };
  }
  if (execution.apply_state === "applying" || execution.apply_state === "rolling-back") {
    throw new Error("migration lifecycle operation is already in progress");
  }
  if (execution.rolled_back) {
    throw new Error("cannot apply a rolled-back migration execution");
  }
  if (execution.repository_applied) {
    throw new Error("migration execution has already been applied");
  }
  if (
    execution.uploaded.length !== execution.plan.files.length ||
    execution.cleanup_failures.length > 0 ||
    execution.unresolved_r2_keys.length > 0
  ) {
    throw new Error("cannot apply an incomplete or cleanup-failed migration execution");
  }
  if (JSON.stringify(execution.plan.files) !== JSON.stringify(plan.files)) {
    throw new Error("migration execution does not match the current repository plan");
  }
  if (lifecycleState?.repository_applied) {
    throw new Error("migration execution has already been applied");
  }
  if (lifecycleState?.rolled_back) {
    throw new Error("migration execution has already been rolled back");
  }
  if (lifecycleState?.apply_state === "initializing") {
    throw new Error("migration execution upload initialization is incomplete");
  }
  if (!ownerBackupDir) {
    throw new Error(
      "historical migration repository application requires a durable --backup-dir",
    );
  }
  if (remoteConfig.accountId !== execution.account_id) {
    throw new Error(
      `R2 account mismatch for migration apply: execution=${execution.account_id}, requested=${remoteConfig.accountId}`,
    );
  }
  if (remoteConfig.bucket !== plan.bucket) {
    throw new Error(`R2 config bucket mismatch: ${remoteConfig.bucket} !== ${plan.bucket}`);
  }
  for (const file of plan.files) {
    const remote = await remoteVerifyImpl({
      config: remoteConfig,
      key: file.r2_key,
      fetchImpl,
    });
    if (
      remote.bucket !== plan.bucket ||
      remote.key !== file.r2_key ||
      remote.sha256 !== file.sha256 ||
      remote.size !== file.size_bytes
    ) {
      throw new Error(`historical remote object changed before repository apply: ${file.r2_key}`);
    }
  }
  const resolvedSource = path.resolve(sourceDir);
  for (const file of plan.files) {
    await verifyRealMigrationDirectoryChain(resolvedSource, file.relative_path);
  }
  const backupParent = path.resolve(ownerBackupDir);
  await mkdir(backupParent, { recursive: true, mode: 0o700 });
  const realBackupParent = await realpath(backupParent);
  const realResolvedSource = await realpath(resolvedSource);
  const realScriptRoot = await realpath(process.cwd());
  const realSourceWorktree =
    await findGitWorktreeRoot(realResolvedSource);
  const realTempRoot = await realpath(tmpdir());
  if (pathsOverlap(realTempRoot, realBackupParent)) {
    throw new Error("backup directory must not be inside the OS temporary directory");
  }
  if (pathsOverlap(realScriptRoot, realBackupParent)) {
    throw new Error("backup directory must not be inside the script worktree");
  }
  if (
    realSourceWorktree &&
    pathsOverlap(realSourceWorktree, realBackupParent)
  ) {
    throw new Error("backup directory must not be inside the source worktree");
  }
  const parentRelative = path.relative(realResolvedSource, realBackupParent);
  if (
    parentRelative === "" ||
    (!parentRelative.startsWith("..") && !path.isAbsolute(parentRelative))
  ) {
    throw new Error("backup directory must not be inside the migration source worktree");
  }
  if (process.platform !== "win32") {
    const backupParentInfo = await lstat(realBackupParent);
    if (
      !backupParentInfo.isDirectory() ||
      (backupParentInfo.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" &&
        backupParentInfo.uid !== process.getuid())
    ) {
      throw new Error(
        "backup directory must be an owner-controlled private directory",
      );
    }
  }
  const backupDir = await mkdtemp(
    path.join(realBackupParent, "stfc-game-state-migration-"),
  );
  const realBackupDir = await realpath(backupDir);
  const backupRelative = path.relative(realResolvedSource, realBackupDir);
  if (
    backupRelative === "" ||
    (!backupRelative.startsWith("..") && !path.isAbsolute(backupRelative))
  ) {
    await rm(backupDir, { recursive: true, force: true });
    throw new Error("backup directory must not be inside the migration source worktree");
  }
  const existingMetadata: string[] = [];
  const missingMetadata: string[] = [];
  const metadataHashes: Record<string, string> = {};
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
      const metadataInfo = await lstat(metadataPath);
      if (!metadataInfo.isFile() || metadataInfo.isSymbolicLink()) {
        throw new Error(`historical migration metadata is not a regular file: ${relativeMetadata}`);
      }
      await copyFileDurable(metadataPath, snapshotPath);
      const snapshotBuffer = await readFile(snapshotPath);
      metadataHashes[relativeMetadata] = sha256Hex(snapshotBuffer);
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
    existing_metadata: [...existingMetadata].sort(),
    missing_metadata: [...missingMetadata].sort(),
    metadata_hashes: metadataHashes,
    plan,
  });

  try {
    for (const file of plan.files) {
      const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
      const backupPath = path.join(backupDir, "blobs", ...file.relative_path.split("/"));
      await copyFileDurable(absolute, backupPath);
      await verifyRegularMigrationFile({
        filePath: backupPath,
        expectedSha256: file.sha256,
        expectedSize: file.size_bytes,
      });
    }
  } catch (error: unknown) {
    await rm(backupDir, { recursive: true, force: true });
    throw error;
  }

  execution.apply_state = "applying";
  execution.backup_dir = backupDir;
  execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
  try {
    await onExecutionUpdate(execution);
    await writeMigrationLifecycleState(
      execution.account_id,
      execution.plan_sha256,
      {
        apply_state: "applying",
        repository_applied: false,
        rolled_back: false,
      },
      lifecycleDir,
      execution,
    );
  } catch (checkpointError: unknown) {
    throw new Error(
      `unable to durably publish applying checkpoint: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}; retained backup: ${backupDir}`,
      { cause: checkpointError },
    );
  }

  try {
    await writeHistoricalMigrationManifests({ sourceDir: resolvedSource, plan });
    await verifyHistoricalMigrationInvariants({ sourceDir: resolvedSource, plan, requireBlobsRemoved: false });
    for (const file of plan.files) {
      await verifyRealMigrationDirectoryChain(resolvedSource, file.relative_path);
      const absolute = resolveContainedMigrationPath(resolvedSource, file.relative_path);
      const currentBuffer = await readRegularMigrationFile(absolute);
      if (currentBuffer.length !== file.size_bytes || sha256Hex(currentBuffer) !== file.sha256) {
        throw new Error(`historical blob changed immediately before removal: ${file.relative_path}`);
      }
      await rm(absolute, { force: true });
      await syncPublishedDirectoryChain(path.dirname(absolute));
    }
    await verifyHistoricalMigrationInvariants({ sourceDir: resolvedSource, plan, requireBlobsRemoved: true });
    execution.repository_applied = true;
    execution.apply_state = "applied";
    execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
    await onExecutionUpdate(execution);
    await writeMigrationLifecycleState(
      execution.account_id,
      execution.plan_sha256,
      {
        apply_state: "applied",
        repository_applied: true,
        rolled_back: false,
      },
      lifecycleDir,
      execution,
    );
  } catch (error: unknown) {
    execution.repository_applied = true;
    execution.apply_state = "restore-required";
    execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
    try {
      await onExecutionUpdate(execution);
      await writeMigrationLifecycleState(
        execution.account_id,
        execution.plan_sha256,
        {
          apply_state: "restore-required",
          repository_applied: true,
          rolled_back: false,
        },
        lifecycleDir,
        execution,
      );
    } catch (checkpointError: unknown) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; unable to durably record restore intent: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}; retained backup: ${backupDir}`,
        { cause: error },
      );
    }
    try {
      await restoreHistoricalMigrationRepository({
        sourceDir: resolvedSource,
        plan,
        execution,
        authorization,
        lifecycleDir,
        onExecutionUpdate,
      });
    } catch (restoreError: unknown) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; automatic repository restore failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}; retained backup: ${backupDir}`,
        { cause: new AggregateError([error, restoreError]) },
      );
    }
    throw error;
  }
  return { backupDir };
  });
}

const migrationLifecycleLocks = new Map<string, Promise<void>>();

async function withMigrationLifecycleLock<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = migrationLifecycleLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  migrationLifecycleLocks.set(key, gate);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (migrationLifecycleLocks.get(key) === gate) {
      migrationLifecycleLocks.delete(key);
    }
  }
}

async function retireStaleMigrationGuard(guardPath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(guardPath, fsConstants.O_RDONLY);
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return true;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    const parsed = JSON.parse(await handle.readFile("utf8")) as Record<string, unknown>;
    const pid = parsed["pid"];
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return false;
    } catch (error: unknown) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ESRCH"
        )
      ) {
        return false;
      }
    }
    const retiredPath = `${guardPath}.stale-${process.pid}-${randomUUID()}`;
    await rename(guardPath, retiredPath);
    const retiredInfo = await lstat(retiredPath);
    if (retiredInfo.dev !== info.dev || retiredInfo.ino !== info.ino) {
      try {
        await rename(retiredPath, guardPath);
      } catch (error: unknown) {
        if (
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "EEXIST"
          )
        ) {
          throw error;
        }
      }
      return false;
    }
    await rm(retiredPath, { force: true });
    return true;
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return true;
    }
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  } finally {
    await handle.close();
  }
}

async function retireStaleMigrationLock(lockPath: string): Promise<boolean> {
  let ownerInode: { dev: number; ino: number };
  let stale = false;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY);
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return true;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    ownerInode = { dev: info.dev, ino: info.ino };
    try {
      const parsed = JSON.parse(await handle.readFile("utf8")) as Record<string, unknown>;
      const pid = parsed["pid"];
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
        return false;
      }
      try {
        process.kill(pid, 0);
      } catch (error: unknown) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          stale = true;
        }
      }
    } catch {
      stale = Date.now() - info.mtimeMs > 24 * 60 * 60 * 1000;
    }
  } finally {
    await handle.close();
  }
  if (!stale) return false;
  const guardPath = `${lockPath}.retire-${ownerInode.dev}-${ownerInode.ino}`;
  let guardHandle: Awaited<ReturnType<typeof open>>;
  try {
    guardHandle = await open(guardPath, "wx", 0o600);
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      if (!(await retireStaleMigrationGuard(guardPath))) {
        return false;
      }
      try {
        guardHandle = await open(guardPath, "wx", 0o600);
      } catch (guardError: unknown) {
        if (
          guardError &&
          typeof guardError === "object" &&
          "code" in guardError &&
          guardError.code === "EEXIST"
        ) {
          return false;
        }
        throw guardError;
      }
    } else {
      throw error;
    }
  }
  const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    await guardHandle.writeFile(
      stableJson({ version: 1, pid: process.pid }),
    );
    await guardHandle.sync();
    await rename(lockPath, stalePath);
    const retiredInfo = await lstat(stalePath);
    if (
      retiredInfo.dev !== ownerInode.dev ||
      retiredInfo.ino !== ownerInode.ino
    ) {
      try {
        await rename(stalePath, lockPath);
      } catch (error: unknown) {
        if (
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "EEXIST"
          )
        ) {
          throw error;
        }
      }
      return false;
    }
    await rm(stalePath, { force: true });
    return true;
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "EEXIST")
    ) {
      return true;
    }
    throw error;
  } finally {
    await guardHandle.close();
    await rm(guardPath, { force: true });
  }
}

interface AcquiredMigrationLock {
  handle: Awaited<ReturnType<typeof open>>;
  path: string;
  token: string;
}

async function acquireMigrationLock(
  lockPath: string,
  identity: string,
): Promise<AcquiredMigrationLock> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      const token = randomUUID();
      try {
        await handle.writeFile(
          stableJson({
            version: 1,
            pid: process.pid,
            token,
            identity,
            created_at: new Date().toISOString(),
          }),
        );
        await handle.sync();
      } catch (error: unknown) {
        await handle.close();
        await rm(lockPath, { force: true });
        throw error;
      }
      return { handle, path: lockPath, token };
    } catch (error: unknown) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EEXIST" &&
        await retireStaleMigrationLock(lockPath)
      ) {
        continue;
      }
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EEXIST"
      ) {
        throw new Error(
          `migration lifecycle operation already in progress: ${identity}`,
        );
      }
      throw error;
    }
  }
  throw new Error(`migration lifecycle lock remained busy: ${identity}`);
}

async function releaseMigrationLock(
  lock: AcquiredMigrationLock,
): Promise<void> {
  try {
    const owner = JSON.parse(await readFile(lock.path, "utf8")) as Record<string, unknown>;
    if (owner["token"] === lock.token) {
      await rm(lock.path, { force: true });
    }
  } catch (error: unknown) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )
    ) {
      throw error;
    }
  } finally {
    await lock.handle.close();
  }
}

async function withExecutionFileLock<T>(
  executionPath: string,
  operation: () => Promise<T>,
  identityHint?: string,
): Promise<T> {
  const lockPath = `${executionPath}.lock`;
  let identity = identityHint ?? executionPath;
  if (!identityHint) {
    try {
      const existing = await readExistingJson(executionPath);
      if (
        existing &&
        typeof existing["account_id"] === "string" &&
        typeof existing["plan_sha256"] === "string"
      ) {
        identity = `${existing["account_id"]}:${existing["plan_sha256"]}`;
      }
    } catch {
      identity = executionPath;
    }
  }
  const sharedLockPath = path.join(
    path.dirname(executionPath),
    `stfc-migration-lifecycle-${sha256Hex(identity)}.lock`,
  );
  const sharedLock = await acquireMigrationLock(sharedLockPath, identity);
  let executionLock: AcquiredMigrationLock | undefined;
  try {
    executionLock = await acquireMigrationLock(lockPath, identity);
  } catch (error: unknown) {
    await releaseMigrationLock(sharedLock);
    throw error;
  }
  try {
    return await operation();
  } finally {
    await releaseMigrationLock(executionLock);
    await releaseMigrationLock(sharedLock);
  }
}

interface MigrationLifecycleState {
  apply_state:
    | "initializing"
    | "uploading"
    | "idle"
    | "applying"
    | "applied"
    | "restored"
    | "rolling-back"
    | "restore-required";
  repository_applied: boolean;
  rolled_back: boolean;
  execution_sha256?: string;
  execution?: HistoricalMigrationExecution;
}

function migrationLifecycleStatePath(
  accountId: string,
  planSha: string,
  lifecycleDir: string,
): string {
  const filename = `stfc-migration-lifecycle-${sha256Hex(`${accountId}:${planSha}`)}.json`;
  return path.join(path.resolve(lifecycleDir), filename);
}

async function claimMigrationRegistryBinding({
  accountId,
  planSha256,
  lifecycleRegistryPath,
  registryBindingDir,
}: {
  accountId: string;
  planSha256: string;
  lifecycleRegistryPath: string;
  registryBindingDir: string;
}): Promise<void> {
  const bindingPath = path.join(
    path.resolve(registryBindingDir),
    `${sha256Hex(`${accountId}:${planSha256}`)}.json`,
  );
  const binding = {
    version: 1,
    lifecycle_registry_path: path.resolve(lifecycleRegistryPath),
  };
  await mkdir(path.dirname(bindingPath), { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(
    path.join(path.dirname(bindingPath), ".migration-binding-"),
  );
  const tempPath = path.join(tempDir, "binding.json");
  try {
    const handle = await open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(stableJson(binding));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(tempPath, bindingPath);
      await syncPublishedDirectoryChain(path.dirname(bindingPath));
      return;
    } catch (error: unknown) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EEXIST"
      ) {
        // Validate the already-published binding below.
      } else {
        throw error;
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const existing = await readExistingJson(bindingPath);
  if (
    !existing ||
    existing["version"] !== 1 ||
    typeof existing["lifecycle_registry_path"] !== "string" ||
    path.resolve(existing["lifecycle_registry_path"]) !==
      path.resolve(lifecycleRegistryPath)
  ) {
    throw new Error(
      `migration account/plan is already bound to a different lifecycle registry: ${bindingPath}`,
    );
  }
  await syncPublishedFile(bindingPath);
}

function migrationRejectedKeysPath(
  accountId: string,
  planSha: string,
  lifecycleDir: string,
): string {
  const filename = `stfc-migration-rejected-${sha256Hex(`${accountId}:${planSha}`)}.json`;
  return path.join(path.resolve(lifecycleDir), filename);
}

async function readMigrationRejectedKeys(
  accountId: string,
  planSha: string,
  lifecycleDir: string,
): Promise<string[]> {
  const marker = await readExistingJson(
    migrationRejectedKeysPath(accountId, planSha, lifecycleDir),
  );
  if (!marker) return [];
  const keys = marker["keys"];
  if (
    marker["version"] !== 1 ||
    !Array.isArray(keys) ||
    keys.some((key) => typeof key !== "string")
  ) {
    throw new Error("migration rejected-key registry is invalid");
  }
  return keys as string[];
}

async function writeMigrationRejectedKeys(
  accountId: string,
  planSha: string,
  lifecycleDir: string,
  keys: readonly string[],
): Promise<void> {
  await writeJsonAtomic(
    migrationRejectedKeysPath(accountId, planSha, lifecycleDir),
    {
      version: 1,
      keys: [...new Set(keys)].sort(),
    },
  );
}

async function readMigrationLifecycleState(
  accountId: string,
  planSha: string,
  lifecycleDir: string,
): Promise<MigrationLifecycleState | undefined> {
  const state = await readExistingJson(
    migrationLifecycleStatePath(accountId, planSha, lifecycleDir),
  );
  if (!state) return undefined;
  const applyState = state["apply_state"];
  if (
    typeof applyState !== "string" ||
    ![
      "initializing",
      "uploading",
      "idle",
      "applying",
      "applied",
      "restored",
      "rolling-back",
      "restore-required",
    ].includes(applyState) ||
    typeof state["repository_applied"] !== "boolean" ||
    typeof state["rolled_back"] !== "boolean" ||
    (state["execution_sha256"] !== undefined &&
      (typeof state["execution_sha256"] !== "string" ||
        !/^[a-f0-9]{64}$/.test(state["execution_sha256"])))
  ) {
    throw new Error("migration lifecycle registry state is invalid");
  }
  const lifecycleState = state as unknown as MigrationLifecycleState;
  if (lifecycleState.execution) {
    validateHistoricalMigrationExecution(lifecycleState.execution);
    if (
      lifecycleState.execution_sha256 !==
      lifecycleState.execution.execution_sha256
    ) {
      throw new Error("migration lifecycle registry execution revision is invalid");
    }
    if (
      lifecycleState.execution.account_id !== accountId ||
      lifecycleState.execution.plan_sha256 !== planSha
    ) {
      throw new Error("migration lifecycle registry authoritative execution binding is invalid");
    }
    const rejectedKeys = await readMigrationRejectedKeys(
      accountId,
      planSha,
      lifecycleDir,
    );
    if (rejectedKeys.length > 0) {
      if (!Array.isArray(lifecycleState.execution.rejected_r2_keys)) {
        lifecycleState.execution.rejected_r2_keys = [];
      }
      for (const key of rejectedKeys) {
        lifecycleState.execution.unresolved_r2_keys =
          lifecycleState.execution.unresolved_r2_keys.filter(
            (candidate) => candidate !== key,
          );
        lifecycleState.execution.uploaded =
          lifecycleState.execution.uploaded.filter(
            (upload) => upload.r2_key !== key,
          );
        if (!lifecycleState.execution.rejected_r2_keys.includes(key)) {
          lifecycleState.execution.rejected_r2_keys.push(key);
        }
      }
      lifecycleState.execution.uploaded_sha256 =
        hashHistoricalMigrationUploads(lifecycleState.execution.uploaded);
      lifecycleState.execution.execution_sha256 =
        hashHistoricalMigrationExecution(lifecycleState.execution);
      lifecycleState.execution_sha256 =
        lifecycleState.execution.execution_sha256;
    }
    validateHistoricalMigrationExecution(lifecycleState.execution);
  }
  return lifecycleState;
}

function isEmptyMigrationUploadInitialization(
  execution: HistoricalMigrationExecution,
): boolean {
  return (
    execution.attempted_r2_keys.length === 0 &&
    execution.unresolved_r2_keys.length === 0 &&
    execution.cleanup_failures.length === 0 &&
    execution.uploaded.length === 0 &&
    execution.apply_state === "idle" &&
    !execution.backup_dir &&
    !execution.repository_applied &&
    !execution.rolled_back
  );
}

function assertLifecycleStateAvailable(
  state: MigrationLifecycleState | undefined,
): asserts state is MigrationLifecycleState {
  if (!state) {
    throw new Error(
      "migration lifecycle registry is missing; restore the private migration output directory or stop",
    );
  }
}

async function assertMigrationLifecycleBinding(
  execution: HistoricalMigrationExecution,
  lifecycleDir: string,
): Promise<void> {
  const [realLifecycleDir, realRegistryDir] = await Promise.all([
    realpath(lifecycleDir),
    realpath(path.dirname(execution.lifecycle_registry_path)),
  ]);
  if (path.resolve(realLifecycleDir) !== path.resolve(realRegistryDir)) {
    throw new Error(
      "migration execution is bound to a different private lifecycle registry directory",
    );
  }
}

function assertCurrentMigrationRevision(
  execution: HistoricalMigrationExecution,
  lifecycleState: MigrationLifecycleState,
): void {
  if (
    lifecycleState.execution_sha256 &&
    lifecycleState.execution_sha256 !== execution.execution_sha256
  ) {
    throw new Error("migration execution journal is stale relative to its lifecycle registry");
  }
  if (!lifecycleState.execution_sha256) {
    throw new Error("migration lifecycle registry has no published execution revision");
  }
}

async function adoptAuthoritativeMigrationExecution(
  execution: HistoricalMigrationExecution,
  lifecycleState: MigrationLifecycleState,
  lifecycleDir: string,
): Promise<void> {
  if (!lifecycleState.execution) {
    throw new Error("migration lifecycle registry has no authoritative execution record");
  }
  validateHistoricalMigrationExecution(lifecycleState.execution);
  await assertMigrationLifecycleBinding(lifecycleState.execution, lifecycleDir);
  const authoritative = structuredClone(lifecycleState.execution);
  for (const key of Object.keys(execution)) {
    delete (execution as unknown as Record<string, unknown>)[key];
  }
  Object.assign(execution, authoritative);
}

async function writeMigrationLifecycleState(
  accountId: string,
  planSha: string,
  state: MigrationLifecycleState,
  lifecycleDir: string,
  execution?: HistoricalMigrationExecution,
): Promise<void> {
  const record: MigrationLifecycleState = execution
    ? {
        ...state,
        execution_sha256: execution.execution_sha256,
        execution: structuredClone(execution),
      }
    : state;
  await writeJsonAtomic(
    migrationLifecycleStatePath(accountId, planSha, lifecycleDir),
    record,
  );
}

async function findGitWorktreeRoot(
  startPath: string,
): Promise<string | undefined> {
  let current = path.resolve(startPath);
  while (true) {
    try {
      await lstat(path.join(current, ".git"));
      return current;
    } catch (error: unknown) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function pathsOverlap(left: string, right: string): boolean {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  const leftToRight = path.relative(leftResolved, rightResolved);
  const rightToLeft = path.relative(rightResolved, leftResolved);
  const isInside = (relative: string) =>
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative));
  return isInside(leftToRight) || isInside(rightToLeft);
}

interface ParsedMigrationArgs {
  help: boolean;
  mode: "plan" | "upload" | "apply-repo" | "rollback" | "reconcile" | "restore-repo";
  sourceDir: string;
  bucket: string;
  bucketExplicit: boolean;
  outDir: string | undefined;
  backupDir: string | undefined;
  executionFile: string | undefined;
  ownerAuthorized: boolean;
  thresholdExceeded: boolean;
  reconcileKey: string | undefined;
  reconcileOutcome: "created" | "absent" | undefined;
  invalid: string | undefined;
}

function parseMigrationArgs(argv: readonly string[]): ParsedMigrationArgs {
  const out: ParsedMigrationArgs = {
    help: false,
    mode: "plan",
    sourceDir: HISTORICAL_GAME_STATE_DIR,
    bucket: "stfc-game-state",
    bucketExplicit: false,
    outDir: undefined,
    backupDir: undefined,
    executionFile: undefined,
    ownerAuthorized: false,
    thresholdExceeded: false,
    reconcileKey: undefined,
    reconcileOutcome: undefined,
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
    } else if (arg === "--restore-repo") {
      out.mode = "restore-repo";
    } else if (arg === "--reconcile") {
      out.mode = "reconcile";
    } else if (arg === "--reconcile-key") {
      out.reconcileKey = argv[++index] ?? "";
    } else if (arg === "--reconcile-outcome") {
      const value = argv[++index];
      if (value === "created" || value === "absent") {
        out.reconcileOutcome = value;
      } else {
        out.invalid = "--reconcile-outcome requires created or absent";
        break;
      }
    } else if (arg === "--source-dir") {
      out.sourceDir = argv[++index] ?? "";
    } else if (arg === "--bucket") {
      out.bucket = argv[++index] ?? "";
      out.bucketExplicit = true;
    } else if (arg === "--out-dir") {
      out.outDir = argv[++index] ?? "";
    } else if (arg === "--backup-dir") {
      out.backupDir = argv[++index] ?? "";
    } else if (arg === "--execution-file") {
      out.executionFile = argv[++index] ?? "";
    } else {
      out.invalid = `Unknown argument: ${arg}`;
      break;
    }
  }

  if (!out.sourceDir.trim()) out.invalid = "--source-dir requires a path";
  if (!out.bucket.trim()) out.invalid = "--bucket requires a value";
  if (out.mode === "reconcile" && (!out.reconcileKey?.trim() || !out.reconcileOutcome)) {
    out.invalid = "--reconcile requires --reconcile-key and --reconcile-outcome";
  }
  return out;
}

function effectiveMigrationBucket(
  args: ParsedMigrationArgs,
  env: Record<string, string | undefined>,
): string {
  return args.bucketExplicit
    ? args.bucket
    : env["STFC_GAME_STATE_R2_BUCKET"] || args.bucket;
}

function printMigrationUsage(write: (value: string) => unknown): void {
  write(
    [
      "Usage:",
      "  node scripts/migrate-historical-game-state.ts [--source-dir <path>] [--bucket <bucket>] [--out-dir <path>] [--backup-dir <path>] [--owner-authorized]",
      "",
      "Modes:",
      "  (default)               Print a dry-run migration plan; no files or R2 objects change.",
      "  --upload                 Upload planned objects to R2. Requires both --owner-authorized and",
      "                           STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1 plus R2 credentials.",
      "  --apply-repo             Write manifests and remove listed blobs after a matching --upload",
      "                           execution file. Requires --owner-authorized and a durable --backup-dir",
      "                           outside the script and source worktrees.",
      "  --rollback               Delete uploaded R2 objects listed in --execution-file.",
      "                           Requires --owner-authorized and R2 credentials.",
      "  --reconcile              Owner-reconcile an unresolved R2 key in --execution-file.",
      "                           Requires --reconcile-key and --reconcile-outcome created|absent.",
      "  --restore-repo           Restore repository metadata/blobs from the retained backup.",
      "",
      "  --threshold-exceeded    Record the 100 MiB storage-monitor activation trigger.",
      "                          This is evidence only; owner authorization is still required.",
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
  requireDurablePlatform = false,
}: {
  argv?: readonly string[];
  env?: Record<string, string | undefined>;
  stdout?: { write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
  requireDurablePlatform?: boolean;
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
  if (
    requireDurablePlatform &&
    process.platform === "win32" &&
    args.mode !== "plan"
  ) {
    throw new Error(
      "historical migration mutation requires a host with durable directory fsync; run it from Linux or Codespaces",
    );
  }

  if (args.mode === "plan") {
    const plan = await buildHistoricalMigrationPlan({
      sourceDir: args.sourceDir,
      bucket: effectiveMigrationBucket(args, env),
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
      bucket: effectiveMigrationBucket(args, env),
    });
    if (!args.outDir) throw new Error("--upload requires --out-dir");
    const accountId = env["CLOUDFLARE_ACCOUNT_ID"];
    const accessKeyId = env["CLOUDFLARE_R2_ACCESS_KEY_ID"];
    const secretAccessKey = env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
    if (!accountId || !accessKeyId || !secretAccessKey) {
      throw new Error("R2 upload requires Cloudflare account ID and R2 access credentials");
    }
    const resolvedSourceDir = path.resolve(args.sourceDir);
    const resolvedOutDir = path.resolve(args.outDir);
    try {
      const outInfo = await lstat(resolvedOutDir);
      if (!outInfo.isDirectory() || outInfo.isSymbolicLink()) {
        throw new Error("--out-dir must be a real directory, not a file or symlink");
      }
    } catch (error: unknown) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        await mkdir(resolvedOutDir, { recursive: true });
      } else {
        throw error;
      }
    }
    const realSourceDir = await realpath(resolvedSourceDir);
    const realOutDir = await realpath(resolvedOutDir);
    const realScriptRoot = await realpath(process.cwd());
    if (
      pathsOverlap(realSourceDir, realOutDir) ||
      pathsOverlap(realScriptRoot, realOutDir)
    ) {
      throw new Error("--out-dir must not overlap the historical migration source directory");
    }
    const executionPath = path.join(realOutDir, "historical-migration-execution.json");
    let execution: HistoricalMigrationExecution | undefined;
    await withExecutionFileLock(
      executionPath,
      async () => {
    const existingExecution =
      await readExistingJson(executionPath) as HistoricalMigrationExecution | undefined;
    const existingLifecycle = await readMigrationLifecycleState(
      accountId,
      hashHistoricalMigrationPlan(plan),
      realOutDir,
    );
    let resumeEmptyInitialization = false;
    if (existingExecution) {
      if (!existingLifecycle) {
        throw new Error(`execution file already exists: ${executionPath}`);
      }
      validateHistoricalMigrationExecution(existingExecution);
      await assertMigrationLifecycleBinding(existingExecution, realOutDir);
      await adoptAuthoritativeMigrationExecution(
        existingExecution,
        existingLifecycle,
        realOutDir,
      );
      const existingApplyState = existingLifecycle?.apply_state;
      const isEmptyInitialization =
        isEmptyMigrationUploadInitialization(existingExecution);
      if (
        !isEmptyInitialization ||
        (existingApplyState !== "initializing" &&
          existingApplyState !== "idle")
      ) {
        throw new Error(`execution file already exists: ${executionPath}`);
      }
      resumeEmptyInitialization = existingApplyState === "idle";
    } else if (existingLifecycle && existingLifecycle.apply_state !== "initializing") {
      throw new Error("migration lifecycle registry already exists without its execution journal");
    }
    execution = await executeHistoricalMigrationUpload({
      plan,
      authorization,
      lifecycleDir: realOutDir,
      config: {
        accountId,
        accessKeyId,
        secretAccessKey,
        bucket: plan.bucket,
      },
      thresholdExceeded: args.thresholdExceeded,
      resumeEmptyInitialization,
      onExecutionUpdate: async (updatedExecution) => {
        await writeJsonAtomic(executionPath, updatedExecution);
      },
    });
    }, `${accountId}:${hashHistoricalMigrationPlan(plan)}`);
    if (!execution) throw new Error("historical migration upload did not produce an execution record");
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

  if (args.mode === "reconcile") {
    if (!args.reconcileKey || !args.reconcileOutcome) {
      throw new Error("--reconcile requires --reconcile-key and --reconcile-outcome");
    }
    const executionPath = path.resolve(args.executionFile);
    const lifecycleDir = await realpath(path.dirname(executionPath));
    await withExecutionFileLock(executionPath, async () => {
      const lockedExecution = await readExistingJson(executionPath) as HistoricalMigrationExecution | undefined;
      if (!lockedExecution) throw new Error(`execution file not found: ${args.executionFile}`);
      validateHistoricalMigrationExecution(lockedExecution);
      await assertMigrationLifecycleBinding(lockedExecution, lifecycleDir);
      const currentLifecycleState = await readMigrationLifecycleState(
        lockedExecution.account_id,
        lockedExecution.plan_sha256,
        lifecycleDir,
      );
      assertLifecycleStateAvailable(currentLifecycleState);
      await adoptAuthoritativeMigrationExecution(
        lockedExecution,
        currentLifecycleState,
        lifecycleDir,
      );
      reconcileHistoricalMigrationExecution({
        execution: lockedExecution,
        key: args.reconcileKey!,
        outcome: args.reconcileOutcome!,
      });
      await writeMigrationLifecycleState(
        lockedExecution.account_id,
        lockedExecution.plan_sha256,
        {
          ...currentLifecycleState,
          execution_sha256: lockedExecution.execution_sha256,
        },
        lifecycleDir,
        lockedExecution,
      );
      await writeJsonAtomic(executionPath, lockedExecution);
    });
    stdout.write(stableJson({ reconciled: args.reconcileKey, outcome: args.reconcileOutcome }));
    return 0;
  }

  if (args.mode === "restore-repo") {
    const executionPath = path.resolve(args.executionFile);
    const lifecycleDir = await realpath(path.dirname(executionPath));
    const result = await withExecutionFileLock(executionPath, async () => {
      const lockedExecution = await readExistingJson(executionPath) as HistoricalMigrationExecution | undefined;
      if (!lockedExecution) throw new Error(`execution file not found: ${args.executionFile}`);
      const plan = lockedExecution.plan;
      return restoreHistoricalMigrationRepository({
        sourceDir: args.sourceDir,
        plan,
        execution: lockedExecution,
        authorization,
        lifecycleDir,
        onExecutionUpdate: async (updatedExecution) => {
          await writeJsonAtomic(executionPath, updatedExecution);
        },
      });
    });
    stdout.write(stableJson(result));
    return 0;
  }

  if (args.mode === "apply-repo") {
    const executionPath = path.resolve(args.executionFile!);
    const lifecycleDir = await realpath(path.dirname(executionPath));
    let applied = 0;
    const { backupDir } = await withExecutionFileLock(executionPath, async () => {
      const lockedExecution = await readExistingJson(executionPath) as HistoricalMigrationExecution | undefined;
      if (!lockedExecution) throw new Error(`execution file not found: ${args.executionFile}`);
      validateHistoricalMigrationExecution(lockedExecution);
      const lifecycleState = await readMigrationLifecycleState(
        lockedExecution.account_id,
        lockedExecution.plan_sha256,
        lifecycleDir,
      );
      assertLifecycleStateAvailable(lifecycleState);
      await adoptAuthoritativeMigrationExecution(
        lockedExecution,
        lifecycleState,
        lifecycleDir,
      );
      const isFinalized =
        lifecycleState.apply_state === "applied" &&
        lockedExecution.apply_state === "applied" &&
        lockedExecution.repository_applied;
      if (!isFinalized) {
        const plan = await buildHistoricalMigrationPlan({
          sourceDir: args.sourceDir,
          bucket: effectiveMigrationBucket(args, env),
        });
        if (lockedExecution.plan.source_dir !== plan.source_dir) {
          throw new Error("execution file source inventory differs from the current source");
        }
        if (JSON.stringify(lockedExecution.plan.files) !== JSON.stringify(plan.files)) {
          throw new Error("execution file inventory differs from the current source");
        }
      }
      const accountId = env["CLOUDFLARE_ACCOUNT_ID"];
      const accessKeyId = env["CLOUDFLARE_R2_ACCESS_KEY_ID"];
      const secretAccessKey = env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"];
      if ((!accountId || !accessKeyId || !secretAccessKey) && !isFinalized) {
        throw new Error("R2 verification requires Cloudflare account ID and R2 access credentials");
      }
      applied = lockedExecution.plan.files.length;
      return applyHistoricalMigrationRepository({
        sourceDir: args.sourceDir,
        plan: lockedExecution.plan,
        authorization,
        execution: lockedExecution,
        remoteConfig: {
          accountId: accountId ?? "",
          accessKeyId: accessKeyId ?? "",
          secretAccessKey: secretAccessKey ?? "",
          bucket: lockedExecution.plan.bucket,
        },
        backupDir: args.backupDir,
        lifecycleDir,
        onExecutionUpdate: async (updatedExecution) => {
          await writeJsonAtomic(executionPath, updatedExecution);
        },
      });
    });
    stdout.write(
      stableJson({
        applied,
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
  const executionPath = path.resolve(args.executionFile!);
  const lifecycleDir = await realpath(path.dirname(executionPath));
  await withExecutionFileLock(executionPath, async () => {
    const lockedExecution = await readExistingJson(executionPath) as HistoricalMigrationExecution | undefined;
    if (!lockedExecution) throw new Error(`execution file not found: ${args.executionFile}`);
    validateHistoricalMigrationExecution(lockedExecution);
    await rollbackHistoricalMigrationUpload({
      execution: lockedExecution,
      authorization,
      lifecycleDir,
      config: {
        accountId,
        accessKeyId,
        secretAccessKey,
        bucket: lockedExecution.plan.bucket,
      },
      onExecutionUpdate: async (updatedExecution) => {
        await writeJsonAtomic(executionPath, updatedExecution);
      },
    });
  });
  stdout.write(stableJson({ rolled_back: execution.uploaded.length }));
  return 0;
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    path.resolve(process.argv[1]).endsWith("migrate-historical-game-state.ts"));

if (isDirectRun) {
  runHistoricalMigrationCli({ requireDurablePlatform: true }).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
