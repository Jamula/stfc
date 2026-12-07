import { createHmac, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";

export const R2_CAPTURE_MAX_BYTES = 20 * 1024 * 1024;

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

async function readCaptureFile(filePath: string): Promise<R2CaptureMetadata | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const direct = R2CaptureMetadataSchema.safeParse(parsed);
  if (direct.success) return direct.data;

  if (parsed && typeof parsed === "object" && "captures" in parsed) {
    return undefined;
  }
  return undefined;
}

export async function loadR2CaptureManifest(args: {
  metadataDir: string;
  account?: string;
}): Promise<R2CaptureMetadata[]> {
  const captures: R2CaptureMetadata[] = [];
  async function visit(directory: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new R2CaptureError(
        `Could not read capture metadata directory '${directory}': ${(err as Error).message}`,
      );
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        const capture = await readCaptureFile(entryPath);
        if (capture && isRosterCapture(capture, args.account)) captures.push(capture);

        let raw: string;
        try {
          raw = await fs.readFile(entryPath, "utf8");
        } catch {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object" || !("captures" in parsed)) continue;
        const capturesValue = (parsed as { captures?: unknown }).captures;
        if (!Array.isArray(capturesValue)) continue;
        for (const item of capturesValue) {
          const result = R2CaptureMetadataSchema.safeParse(item);
          if (result.success && isRosterCapture(result.data, args.account)) {
            captures.push(result.data);
          }
        }
      }
    }
  }

  await visit(args.metadataDir);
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
  return [...unique.values()].sort((a, b) =>
    a.created_at.localeCompare(b.created_at) ||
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
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: {
            Host: host,
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate,
            Authorization: authorization,
          },
          signal: abort.signal,
        });
      } catch (err) {
        throw new R2CaptureAccessError(
          `R2 download failed for capture '${capture.capture_id}': ${(err as Error).message}`,
        );
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        throw new R2CaptureAccessError(
          `R2 returned HTTP ${response.status} for capture '${capture.capture_id}'.`,
        );
      }
      const length = response.headers.get("content-length");
      if (length && Number(length) > maxBytes) {
        throw new R2CaptureAccessError(
          `R2 capture '${capture.capture_id}' exceeds ${maxBytes} bytes.`,
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxBytes) {
        throw new R2CaptureAccessError(
          `R2 capture '${capture.capture_id}' exceeds ${maxBytes} bytes.`,
        );
      }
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
