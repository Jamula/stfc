import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  createAuthorizedR2CaptureSource,
  loadR2CaptureManifest,
  R2CaptureAccessError,
  validateR2ObjectKey,
} from "../../src/crew/r2Capture.ts";

describe("crew R2 image input", () => {
  it("selects roster-class metadata for the account and rejects unsafe keys", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-metadata-"));
    try {
      await fs.mkdir(path.join(dir, "2026-12-06"), { recursive: true });
      await fs.writeFile(path.join(dir, "2026-12-06", "capture.json"), JSON.stringify({
        capture_id: "capture-001",
        object_key: "game-state/2026-12-06/capture-001.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:00:00Z",
        account: "main",
        roster_class: true,
      }), "utf8");
      await fs.writeFile(path.join(dir, "other.json"), JSON.stringify({
        capture_id: "capture-002",
        object_key: "game-state/2026-12-06/capture-002.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:01:00Z",
        account: "main",
        roster_class: false,
        classes: ["other"],
      }), "utf8");
      await fs.writeFile(path.join(dir, "missing-account.json"), JSON.stringify({
        capture_id: "capture-003",
        object_key: "game-state/2026-12-06/capture-003.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:02:00Z",
        roster_class: true,
      }), "utf8");

      const captures = await loadR2CaptureManifest({ metadataDir: dir, account: "main" });
      assert.deepEqual(captures.map((capture) => capture.capture_id), ["capture-001"]);
      assert.equal(validateR2ObjectKey("game-state/capture.png"), true);
      assert.equal(validateR2ObjectKey("../capture.png"), false);
      assert.equal(validateR2ObjectKey("https://cdn.discordapp.com/capture.png"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses an injected authorized fetch and verifies an optional SHA-256", async () => {
    const bytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const { createHash } = await import("node:crypto");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const source = createAuthorizedR2CaptureSource({
      endpoint: "https://account.r2.cloudflarestorage.com",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
      bucket: "stfc-captures",
      fetchImpl: async (url, init) => {
        assert.match(String(url), /stfc-captures\/game-state\/capture-001\.png$/);
        assert.equal(init?.method, "GET");
        assert.ok(init?.headers && typeof init.headers === "object");
        return new Response(bytes, {
          status: 200,
          headers: { "content-length": String(bytes.length) },
        });
      },
    });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-download-"));
    try {
      const output = path.join(dir, "capture.png");
      await source.download({
        capture_id: "capture-001",
        object_key: "game-state/capture-001.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:00:00Z",
        account: "main",
        roster_class: true,
        checksum_sha256: checksum,
      }, output);
      assert.deepEqual(await fs.readFile(output), bytes);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects network bytes that do not match the declared image type", async () => {
    const source = createAuthorizedR2CaptureSource({
      endpoint: "https://account.r2.cloudflarestorage.com",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
      bucket: "stfc-captures",
      fetchImpl: async () => new Response("not a PNG", { status: 200 }),
    });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-invalid-"));
    try {
      const output = path.join(dir, "capture.png");
      await assert.rejects(
        source.download({
          capture_id: "capture-001",
          object_key: "game-state/capture-001.png",
          bucket: "stfc-captures",
          mime_type: "image/png",
          created_at: "2026-12-06T20:00:00Z",
        }, output),
        /does not match image\/png/,
      );
      await assert.rejects(fs.access(output), /ENOENT/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on missing credentials and mismatched buckets", async () => {
    assert.throws(
      () => createAuthorizedR2CaptureSource({
        endpoint: "https://account.r2.cloudflarestorage.com",
        accessKeyId: "",
        secretAccessKey: "",
        bucket: "stfc-captures",
      }),
      R2CaptureAccessError,
    );
  });
});
