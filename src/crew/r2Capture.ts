import { createHmac, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";

export const R2_CAPTURE_MAX_BYTES = 20 * 1024 * 1024;
export const R2_CAPTURE_MAX_BATCH_FILES = 20;

export type R2CaptureClassification = "roster";

export const R2CaptureMetadataSchema = z
  .object({
    capture_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    object_key: z.string().min(1).max(1024),
    bucket: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/),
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
  if (!rawKey || rawKey.startsWith("/") || rawKey.includes("\\") || rawKey.includes("..")) {
    return false;
  }
  if (/^https?:\/\//i.test(rawKey)) return false;
  const segments = rawKey.split("/");
  return segments.every((segment) =>
    segment.length > 0 &&
    segment.length <= 255 &&
    SAFE_KEY_SEGMENT_RE.test(segment),
  );
}

function isRosterCapture(capture: R2CaptureMetadata, account?: string): boolean {
  if (account && capture.account !== account) return false;
  return capture.roster_class === true || capture.classes?.includes("roster") === true;
}

const ProducerR2CaptureSchema = z
  .object({
    r2_key: z.string().min(1).max(1024),
    r2_bucket: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/),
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

function captureIdFromObjectKey(objectKey: string): string {
  const filename = path.posix.basename(objectKey);
  const extension = path.posix.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(stem)) return stem;
  return createHash("sha256").update(objectKey).digest("hex").slice(0, 32);
}

function normalizeProducerCapture(
  value: unknown,
  selection: {
    account: string;
    classification: R2CaptureClassification;
    producerSelectionApproved: boolean;
    sourceFile: string;
  },
): R2CaptureMetadata | null | undefined {
  const result = ProducerR2CaptureSchema.safeParse(value);
  if (!result.success) return undefined;
  const producer = result.data;
  if (producer.account !== undefined && producer.account !== selection.account) return null;
  if (
    producer.classification !== undefined &&
    producer.classification !== selection.classification
  ) {
    return null;
  }
  if (producer.roster_class === false) return null;
  if (producer.classes && !producer.classes.includes(selection.classification)) return null;

  const accountVerified = producer.account === selection.account;
  const classificationVerified =
    producer.classification === selection.classification ||
    producer.roster_class === true ||
    producer.classes?.includes(selection.classification) === true;
  if (
    (!accountVerified || !classificationVerified) &&
    !selection.producerSelectionApproved
  ) {
    throw new R2CaptureError(
      `Capture metadata file '${selection.sourceFile}' contains an unlabeled producer record; ` +
      "an explicit approved capture selection is required.",
    );
  }

  return {
    capture_id: captureIdFromObjectKey(producer.r2_key),
    object_key: producer.r2_key,
    bucket: producer.r2_bucket,
    mime_type: producer.content_type,
    created_at: producer.captured_at ?? producer.captured_at_utc!,
    account: selection.account,
    roster_class: selection.classification === "roster",
    classes: [selection.classification],
    ...(producer.sha256 ? { checksum_sha256: producer.sha256 } : {}),
  };
}

export function isValidR2CaptureBatch(batch: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(batch)) return false;
  const parsed = new Date(`${batch}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === batch;
}

async function readCaptureFile(
  filePath: string,
  selection: {
    account: string;
    classification: R2CaptureClassification;
    producerSelectionApproved: boolean;
  },
): Promise<R2CaptureMetadata[]> {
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
  const direct = R2CaptureMetadataSchema.safeParse(parsed);
  if (direct.success) {
    return isRosterCapture(direct.data, selection.account) ? [direct.data] : [];
  }

  const normalizedProducer = normalizeProducerCapture(parsed, {
    ...selection,
    sourceFile,
  });
  if (normalizedProducer) return [normalizedProducer];
  if (normalizedProducer === null) return [];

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
  const normalized: R2CaptureMetadata[] = [];
  for (const [index, entry] of entries.entries()) {
    const capture = R2CaptureMetadataSchema.safeParse(entry);
    if (capture.success) {
      if (isRosterCapture(capture.data, selection.account)) normalized.push(capture.data);
      continue;
    }
    const producerCapture = normalizeProducerCapture(entry, {
      ...selection,
      sourceFile: `${sourceFile} ${entryKind}[${index}]`,
    });
    if (producerCapture) {
      normalized.push(producerCapture);
      continue;
    }
    if (producerCapture === null) continue;
    throw new R2CaptureError(
      `Invalid capture entry ${entryKind}[${index}] in '${sourceFile}'.`,
    );
  }
  return normalized;
}

export async function loadR2CaptureManifest(args: {
  metadataDir: string;
  account: string;
  classification: R2CaptureClassification;
  batch: string;
  producerSelectionApproved?: boolean;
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

  const captures: R2CaptureMetadata[] = [];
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
    captures.push(...await readCaptureFile(path.join(batchDirectory, entry.name), {
      account: args.account,
      classification: args.classification,
      producerSelectionApproved: args.producerSelectionApproved === true,
    }));
  }

  const unique = new Map<string, R2CaptureMetadata>();
  for (const capture of captures) {
    if (!validateR2ObjectKey(capture.object_key)) {
      throw new R2CaptureError(
        `Unsafe R2 object key '${capture.object_key}' in capture '${capture.capture_id}'.`,
      );
    }
    if (/^https?:\/\//i.test(capture.object_key)) {
      throw new R2CaptureError(
        `Capture '${capture.capture_id}' exposes a URL instead of an R2 object key.`,
      );
    }
    unique.set(capture.capture_id, capture);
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
  if (!validateR2ObjectKey(args.bucket)) {
    throw new R2CaptureAccessError("STFC_R2_BUCKET is not a valid R2 bucket name.");
  }

  return {
    async download(capture: R2CaptureMetadata, outputPath: string): Promise<void> {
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
  const bucket = env.STFC_R2_BUCKET?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new R2CaptureAccessError(
      "Authorized R2 access is missing STFC_R2_ENDPOINT, STFC_R2_ACCESS_KEY_ID, STFC_R2_SECRET_ACCESS_KEY, or STFC_R2_BUCKET.",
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
