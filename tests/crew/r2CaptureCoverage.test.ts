import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  createAuthorizedR2CaptureSource,
  createR2CaptureSourceFromEnv,
  isValidR2CaptureBatch,
  loadR2CaptureManifest,
  R2CaptureAccessError,
  type R2CaptureMetadata,
  validateR2ObjectKey,
} from "../../src/crew/r2Capture.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_D = "d".repeat(64);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.alloc(4),
  Buffer.from("WEBP", "ascii"),
]);
const ENDPOINT = "https://account.r2.cloudflarestorage.com";
const ACCESS_KEY = "test-access-key";
const SECRET_KEY = "test-secret-key";

function load(
  metadataDir: string,
  overrides: {
    account?: string;
    classification?: string;
    batch?: string;
    producerSelectionApproved?: boolean;
  } = {},
) {
  return loadR2CaptureManifest({
    metadataDir,
    account: overrides.account ?? "main",
    classification: (overrides.classification ?? "roster") as "roster",
    batch: overrides.batch ?? "2026-12-06",
    producerSelectionApproved: overrides.producerSelectionApproved,
  });
}

async function withBatch(
  prefix: string,
  run: (dir: string, batchDir: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix));
  const batchDir = path.join(dir, "2026-12-06");
  await fs.mkdir(batchDir, { recursive: true });
  try {
    await run(dir, batchDir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function migrationCompanion(extra: Record<string, unknown> = {}) {
  return {
    r2_key: "2026-12-06/historical.png",
    r2_bucket: "stfc-game-state",
    content_type: "image/png",
    sha256: SHA_A,
    migration_source: "historical-automation-state-git",
    ...extra,
  };
}

function downloadCapture(
  overrides: Partial<R2CaptureMetadata> = {},
): R2CaptureMetadata {
  return {
    capture_id: "capture-001",
    object_key: "game-state/capture-001.png",
    bucket: "stfc-captures",
    mime_type: "image/png",
    created_at: "2026-12-06T20:00:00Z",
    ...overrides,
  };
}

function authorizedSource(
  fetchImpl: typeof fetch,
  overrides: { bucket?: string; region?: string; maxBytes?: number; timeoutMs?: number } = {},
) {
  return createAuthorizedR2CaptureSource({
    endpoint: ENDPOINT,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    bucket: overrides.bucket ?? "stfc-captures",
    region: overrides.region,
    maxBytes: overrides.maxBytes,
    timeoutMs: overrides.timeoutMs,
    fetchImpl,
  });
}

describe("r2 capture coverage", () => {
  it("rejects empty, absolute, and backslash object keys", () => {
    assert.equal(validateR2ObjectKey(""), false);
    assert.equal(validateR2ObjectKey("/leading.png"), false);
    assert.equal(validateR2ObjectKey("folder\\file.png"), false);
    assert.equal(validateR2ObjectKey("ok/"), false);
    assert.equal(validateR2ObjectKey("a".repeat(256)), false);
    assert.equal(validateR2ObjectKey(`${"a".repeat(255)}/${"b".repeat(255)}`), true);
    assert.equal(validateR2ObjectKey("bad*.png"), false);
    assert.equal(validateR2ObjectKey("quote\".png"), false);
    assert.equal(isValidR2CaptureBatch("2026-02-31"), false);
    assert.equal(isValidR2CaptureBatch("2026-13-40"), false);
    assert.equal(isValidR2CaptureBatch("not-a-date"), false);
    assert.equal(isValidR2CaptureBatch("2026-12-06"), true);
  });

  it("rejects invalid account, classification, and batch arguments", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-args-"));
    try {
      await assert.rejects(
        load(dir, { account: "bad account" }),
        /portable name/,
      );
      await assert.rejects(
        load(dir, { account: "" }),
        /portable name/,
      );
      await assert.rejects(
        load(dir, { classification: "other" }),
        /Unsupported R2 capture classification 'other'/,
      );
      await assert.rejects(
        load(dir, { batch: "2026-02-31" }),
        /YYYY-MM-DD/,
      );
      await assert.rejects(
        load(dir, { batch: "2026/12/06" }),
        /YYYY-MM-DD/,
      );
      assert.deepEqual(await load(dir, { batch: "2026-01-02" }), []);
      await fs.writeFile(path.join(dir, "2026-12-08"), "not-a-directory", "utf8");
      await assert.rejects(
        load(dir, { batch: "2026-12-08" }),
        /Could not read capture metadata batch/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a direct capture that classifies only through classes", async () => {
    await withBatch("stfc-r2-cov-direct-", async (dir, batchDir) => {
      await fs.writeFile(path.join(batchDir, "capture.json"), JSON.stringify({
        capture_id: "direct-classes",
        object_key: "2026-12-06/direct-classes.png",
        bucket: "stfc-game-state",
        mime_type: "image/png",
        created_at: "2026-12-06T20:00:00Z",
        account: "main",
        classes: ["roster"],
        checksum_sha256: SHA_A,
      }), "utf8");

      const captures = await load(dir);
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.capture_id, "direct-classes");
      assert.equal(captures[0]?.roster_class, true);
      assert.deepEqual(captures[0]?.classes, ["roster"]);
    });
  });

  it("rejects non-documents, unlabeled producer shapes, and invalid manifest envelopes", async () => {
    await withBatch("stfc-r2-cov-envelope-", async (dir, batchDir) => {
      const manifest = path.join(batchDir, "manifest.json");
      const write = (value: unknown) => fs.writeFile(manifest, JSON.stringify(value), "utf8");

      await write(null);
      await assert.rejects(load(dir), /does not contain a capture document/);

      await write("plain-text");
      await assert.rejects(load(dir), /does not contain a capture document/);

      await write({
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/malformed.png",
        content_type: "image/png",
        captured_at: "2026-12-06T20:00:00.000Z",
        classification: "nope",
        roster_class: "yes",
        classes: ["roster", "nope"],
      });
      await assert.rejects(load(dir), /Invalid capture metadata 'manifest.json'/);

      await write({
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/malformed.png",
        content_type: "image/png",
        captured_at: "2026-12-06T20:00:00.000Z",
        classes: "roster",
      });
      await assert.rejects(load(dir), /Invalid capture metadata 'manifest.json'/);

      await write({ version: 1 });
      await assert.rejects(load(dir), /no valid files\/captures array/);

      await write({ captures: { not: "an array" } });
      await assert.rejects(load(dir), /no valid captures array/);

      await write({ files: "not-an-array" });
      await assert.rejects(load(dir), /no valid files array/);

      await write({ bucket: 12, files: [] });
      await assert.rejects(load(dir), /invalid manifest bucket/);

      await write({ bucket: null, files: [] });
      await assert.rejects(load(dir), /invalid manifest bucket/);

      await write({ files: [null] });
      await assert.rejects(load(dir), /Invalid capture entry files\[0\]/);

      await write({ captures: [{ note: "not a capture" }] });
      await assert.rejects(load(dir), /Invalid capture entry captures\[0\]/);
    });
  });

  it("accepts metadata documents stored under captures and sorts equal timestamps by id", async () => {
    await withBatch("stfc-r2-cov-captures-", async (dir, batchDir) => {
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        captures: [
          {
            capture_id: "with-roster",
            object_key: "2026-12-06/with-roster.png",
            bucket: "stfc-game-state",
            mime_type: "image/png",
            created_at: "2026-12-06T20:00:00.000Z",
            account: "main",
            roster_class: true,
            classes: ["roster"],
            checksum_sha256: SHA_A,
          },
          {
            capture_id: "classes-only",
            object_key: "2026-12-06/classes-only.png",
            bucket: "stfc-game-state",
            mime_type: "image/jpeg",
            created_at: "2026-12-06T20:00:00.000Z",
            account: "main",
            classes: ["roster"],
          },
          {
            capture_id: "b-capture",
            object_key: "2026-12-06/b-capture.png",
            bucket: "stfc-game-state",
            mime_type: "image/webp",
            created_at: "2026-12-06T19:00:00Z",
            account: "main",
            roster_class: true,
          },
          {
            capture_id: "a-capture",
            object_key: "2026-12-06/a-capture.png",
            bucket: "stfc-game-state",
            mime_type: "image/webp",
            created_at: "2026-12-06T19:00:00Z",
            account: "main",
            roster_class: true,
          },
        ],
      }), "utf8");

      const captures = await load(dir);
      assert.deepEqual(
        captures.map((capture) => capture.capture_id),
        ["a-capture", "b-capture", "classes-only", "with-roster"],
      );
      assert.equal(captures.find((capture) => capture.capture_id === "classes-only")?.checksum_sha256, undefined);
    });
  });

  it("reconciles migration companions embedded in a files array", async () => {
    await withBatch("stfc-r2-cov-migration-array-", async (dir, batchDir) => {
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          migrationCompanion({
            account: "main",
            roster_class: true,
            classes: ["roster"],
          }),
          {
            r2_key: "2026-12-06/historical.png",
            r2_bucket: "stfc-game-state",
            content_type: "image/png",
            captured_at: "2026-12-06T18:00:00.000Z",
            account: "main",
            classification: "roster",
            sha256: SHA_A,
          },
        ],
      }), "utf8");

      const captures = await load(dir);
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.checksum_sha256, SHA_A);
      assert.equal(captures[0]?.created_at, "2026-12-06T18:00:00.000Z");
    });
  });

  it("rejects invalid migration labels and companions without a timestamped entry", async () => {
    await withBatch("stfc-r2-cov-migration-labels-", async (dir, batchDir) => {
      const lineage = path.join(batchDir, "historical.png.lineage.json");
      const cases: Array<{ extra: Record<string, unknown>; pattern: RegExp }> = [
        { extra: { account: "bad account" }, pattern: /Invalid migration account label/ },
        { extra: { account: 12 }, pattern: /Invalid migration account label/ },
        { extra: { classification: "ship" }, pattern: /Invalid migration classification/ },
        { extra: { roster_class: "yes" }, pattern: /Invalid migration roster_class/ },
        { extra: { roster_class: false }, pattern: /no matching timestamped manifest entry/ },
        { extra: { classes: "roster" }, pattern: /Invalid migration classes/ },
        { extra: { classes: ["nope"] }, pattern: /Invalid migration classes/ },
        { extra: { classes: ["other"] }, pattern: /no matching timestamped manifest entry/ },
        {
          extra: { account: "main", classification: "roster" },
          pattern: /no matching timestamped manifest entry/,
        },
      ];
      for (const testCase of cases) {
        await fs.writeFile(lineage, JSON.stringify(migrationCompanion(testCase.extra)), "utf8");
        await assert.rejects(load(dir), testCase.pattern);
      }
    });
  });

  it("keeps a classes-only producer and rejects an unsafe object key", async () => {
    await withBatch("stfc-r2-cov-producer-edges-", async (dir, batchDir) => {
      const manifest = path.join(batchDir, "manifest.json");
      await fs.writeFile(manifest, JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/classes-only.webp",
          content_type: "image/webp",
          captured_at_utc: "2026-12-06T21:00:00.000Z",
          account: "main",
          classes: ["roster"],
          sha256: SHA_D,
        }],
      }), "utf8");
      const captures = await load(dir);
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.mime_type, "image/webp");
      assert.equal(captures[0]?.checksum_sha256, SHA_D);
      assert.deepEqual(captures[0]?.classes, ["roster"]);

      await fs.writeFile(manifest, JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "../escape.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:00:00.000Z",
          account: "main",
          classification: "roster",
        }],
      }), "utf8");
      await assert.rejects(load(dir), /Unsafe R2 object key '\.\.\/escape\.png'/);
    });
  });

  it("reports a metadata file that cannot be read", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-lock-"));
    const batchDir = path.join(dir, "2026-12-06");
    await fs.mkdir(batchDir, { recursive: true });
    const locked = path.join(batchDir, "locked.json");
    await fs.writeFile(locked, "{}", "utf8");
    if (process.platform !== "win32") {
      await fs.chmod(locked, 0);
      try {
        await assert.rejects(
          load(dir),
          /Could not read capture metadata file 'locked\.json'/,
        );
      } finally {
        await fs.chmod(locked, 0o600);
        await fs.rm(dir, { recursive: true, force: true });
      }
      return;
    }
    const child: ChildProcess = spawn("powershell.exe", [
      "-NoProfile",
      "-Command",
      "$fs = [System.IO.File]::Open($env:STFC_LOCK_PATH, 'Open', 'Read', 'None'); while ($true) { Start-Sleep -Seconds 30 }",
    ], {
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        STFC_LOCK_PATH: locked,
      },
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const started = Date.now();
      let lockedFile = false;
      while (Date.now() - started < 8000) {
        try {
          await fs.readFile(locked, "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EBUSY") {
            lockedFile = true;
            break;
          }
        }
        if (child.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(lockedFile, true);
      await assert.rejects(
        load(dir),
        /Could not read capture metadata file 'locked\.json'/,
      );
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 2000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve(undefined);
          });
        });
      }
      if (child.exitCode === null && child.pid !== undefined) {
        spawn("powershell.exe", [
          "-NoProfile",
          "-Command",
          `Stop-Process -Id ${child.pid} -Force`,
        ], { stdio: "ignore", windowsHide: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects bad endpoints and capture targets before signing a download", async () => {
    assert.throws(
      () => createAuthorizedR2CaptureSource({
        endpoint: "not-a-url",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        bucket: "stfc-captures",
      }),
      /absolute HTTPS URL/,
    );
    assert.throws(
      () => createAuthorizedR2CaptureSource({
        endpoint: "http://account.r2.cloudflarestorage.com",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        bucket: "stfc-captures",
      }),
      /HTTPS without embedded credentials/,
    );
    assert.throws(
      () => createAuthorizedR2CaptureSource({
        endpoint: "https://user:pass@account.r2.cloudflarestorage.com",
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
        bucket: "stfc-captures",
      }),
      /HTTPS without embedded credentials/,
    );

    const source = authorizedSource(async () => {
      throw new Error("fetch should not run");
    });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-guard-"));
    try {
      const output = path.join(dir, "capture.png");
      await assert.rejects(
        source.download(downloadCapture({ bucket: "bad_bucket" }), output),
        /invalid R2 bucket name/,
      );
      await assert.rejects(
        source.download(downloadCapture({ bucket: "other-bucket" }), output),
        /belongs to bucket 'other-bucket'/,
      );
      await assert.rejects(
        source.download(downloadCapture({ object_key: "../capture.png" }), output),
        /unsafe R2 object key/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("signs downloads and verifies jpeg and webp payloads", async () => {
    const source = authorizedSource(async (url, init) => {
      const href = String(url);
      const headers = init?.headers as Record<string, string>;
      const authorization = headers.Authorization;
      const signedAt = headers["x-amz-date"];
      assert.ok(authorization);
      assert.ok(signedAt);
      assert.match(authorization, new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/\\d{8}/wnam/s3/aws4_request, ` +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$",
      ));
      assert.equal(
        headers["x-amz-content-sha256"],
        createHash("sha256").update("").digest("hex"),
      );
      assert.match(signedAt, /^\d{8}T\d{6}Z$/);
      if (href.endsWith("/photo.jpg")) return new Response(JPEG, { status: 200 });
      if (href.endsWith("/anim.webp")) return new Response(WEBP, { status: 200 });
      if (href.includes("cap%21%28name%29.png")) return new Response(PNG, { status: 200 });
      throw new Error(`unexpected url ${href}`);
    }, { region: "wnam" });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-sign-"));
    try {
      await source.download(downloadCapture({
        capture_id: "photo",
        object_key: "roster/photo.jpg",
        mime_type: "image/jpeg",
      }), path.join(dir, "photo.jpg"));
      await source.download(downloadCapture({
        capture_id: "anim",
        object_key: "roster/anim.webp",
        mime_type: "image/webp",
      }), path.join(dir, "anim.webp"));
      const signed = path.join(dir, "nested", "signed.png");
      await source.download(downloadCapture({
        capture_id: "signed",
        object_key: "roster/cap!(name).png",
      }), signed);
      assert.deepEqual(await fs.readFile(signed), PNG);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on http errors, size limits, empty bodies, and checksum mismatches", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-http-"));
    try {
      const output = path.join(dir, "capture.png");
      const httpError = authorizedSource(async () => new Response("denied", { status: 403 }));
      await assert.rejects(
        httpError.download(downloadCapture(), output),
        /HTTP 403/,
      );

      let lengthCancelled = false;
      const tooLarge = authorizedSource(async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(PNG);
        },
        cancel() {
          lengthCancelled = true;
        },
      }), {
        status: 200,
        headers: { "content-length": "50" },
      }), { maxBytes: 10 });
      await assert.rejects(
        tooLarge.download(downloadCapture(), output),
        /exceeds 10 bytes/,
      );
      assert.equal(lengthCancelled, true);

      const empty = authorizedSource(async () => new Response(null, { status: 200 }));
      await assert.rejects(
        empty.download(downloadCapture(), output),
        /no body/,
      );

      const mismatch = authorizedSource(async () => new Response(PNG, { status: 200 }));
      await assert.rejects(
        mismatch.download(downloadCapture({ checksum_sha256: SHA_B }), output),
        /SHA-256 mismatch/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves the original download failure when cancellation also fails", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-cov-cancel-"));
    try {
      const output = path.join(dir, "capture.png");
      const readerCancel = authorizedSource(async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        },
        cancel() {
          throw new Error("reader cancel failed");
        },
      }), { status: 200 }), { timeoutMs: 30 });
      await assert.rejects(
        readerCancel.download(downloadCapture(), output),
        /timed out after 30ms/,
      );

      const bodyCancel = authorizedSource(async () => {
        const response = new Response(new ReadableStream({
          cancel() {
            throw new Error("body cancel failed");
          },
        }), { status: 200 });
        response.headers.get = () => {
          throw new Error("header failed");
        };
        return response;
      });
      await assert.rejects(
        bodyCancel.download(downloadCapture(), output),
        /header failed/,
      );

      const network = authorizedSource(async () => {
        throw new Error("socket closed");
      });
      await assert.rejects(
        network.download(downloadCapture(), output),
        /R2 download failed for capture 'capture-001': socket closed/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an env source that is missing authorized credentials", () => {
    assert.throws(
      () => createR2CaptureSourceFromEnv({}),
      R2CaptureAccessError,
    );
    assert.throws(
      () => createR2CaptureSourceFromEnv({
        STFC_R2_ENDPOINT: ` ${ENDPOINT} `,
        STFC_R2_ACCESS_KEY_ID: ` ${ACCESS_KEY} `,
        STFC_R2_SECRET_ACCESS_KEY: " ",
      }),
      /missing STFC_R2_ENDPOINT, STFC_R2_ACCESS_KEY_ID, or STFC_R2_SECRET_ACCESS_KEY/,
    );
  });
});
