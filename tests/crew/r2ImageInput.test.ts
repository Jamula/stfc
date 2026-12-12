import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { writeHistoricalMigrationManifests } from "../../scripts/migrate-historical-game-state.ts";
import {
  createAuthorizedR2CaptureSource,
  createR2CaptureSourceFromEnv,
  loadR2CaptureManifest,
  R2CaptureAccessError,
  validateR2BucketName,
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
      await fs.writeFile(path.join(dir, "2026-12-06", "other.json"), JSON.stringify({
        capture_id: "capture-002",
        object_key: "game-state/2026-12-06/capture-002.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:01:00Z",
        account: "main",
        roster_class: false,
        classes: ["other"],
      }), "utf8");
      await fs.writeFile(path.join(dir, "2026-12-06", "missing-account.json"), JSON.stringify({
        capture_id: "capture-003",
        object_key: "game-state/2026-12-06/capture-003.png",
        bucket: "stfc-captures",
        mime_type: "image/png",
        created_at: "2026-12-06T20:02:00Z",
        roster_class: true,
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });
      assert.deepEqual(captures.map((capture) => capture.capture_id), ["capture-001"]);
      assert.equal(validateR2ObjectKey("game-state/capture.png"), true);
      assert.equal(validateR2ObjectKey("game-state/.hidden/capture.png"), true);
      assert.equal(validateR2ObjectKey("."), false);
      assert.equal(validateR2ObjectKey("./capture.png"), false);
      assert.equal(validateR2ObjectKey("game-state/./capture.png"), false);
      assert.equal(validateR2ObjectKey("game-state/."), false);
      assert.equal(validateR2ObjectKey("../capture.png"), false);
      assert.equal(validateR2ObjectKey("game-state/../capture.png"), false);
      assert.equal(validateR2ObjectKey("https://cdn.discordapp.com/capture.png"), false);
      assert.equal(validateR2BucketName("stfc-game-state"), true);
      assert.equal(validateR2BucketName("a"), false);
      assert.equal(validateR2BucketName("A-game-state"), false);
      assert.equal(validateR2BucketName("-game-state"), false);
      assert.equal(validateR2BucketName("game-state-"), false);
      assert.equal(validateR2BucketName("game/state"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("normalizes a producer-shaped daily manifest under the explicit selection contract", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-producer-metadata-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        version: 1,
        bucket: "stfc-game-state",
        files: [{
          filename: "204500000-roster.png",
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/204500000-roster.png",
          sha256: "a".repeat(64),
          size_bytes: 123,
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          uploader: "operator",
          note: "main roster",
          access: "signed-url-required",
          retention: "forever",
        }],
      }), "utf8");
      await fs.writeFile(path.join(batchDir, "204500000-roster.png.lineage.json"), JSON.stringify({
        discord_message_id: "123",
        captured_at_utc: "2026-12-06T20:45:00.000Z",
        content_type: "image/png",
        sha256: "a".repeat(64),
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/204500000-roster.png",
        filename_stored: "roster.png",
      }), "utf8");
      const oldBatch = path.join(dir, "2026-12-05");
      await fs.mkdir(oldBatch, { recursive: true });
      await fs.writeFile(path.join(oldBatch, "manifest.json"), JSON.stringify({
        files: [{
          filename: "old.png",
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-05/old.png",
          content_type: "image/png",
          captured_at: "2026-12-05T20:45:00.000Z",
        }],
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });

      assert.deepEqual(captures, [{
        capture_id: "204500000-roster",
        object_key: "2026-12-06/204500000-roster.png",
        bucket: "stfc-game-state",
        mime_type: "image/png",
        created_at: "2026-12-06T20:45:00.000Z",
        account: "main",
        roster_class: true,
        classes: ["roster"],
        checksum_sha256: "a".repeat(64),
      }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reconciles sparse migration lineage with timestamped manifest metadata", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-migration-lineage-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const sha256 = "a".repeat(64);
      await writeHistoricalMigrationManifests({
        sourceDir: dir,
        plan: {
          version: 1,
          bucket: "stfc-game-state",
          source_dir: dir,
          files: [{
            relative_path: "2026-12-06/historical.png",
            filename: "historical.png",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/historical.png",
            sha256,
            size_bytes: 8,
            content_type: "image/png",
            access: "signed-url-required",
            retention: "forever",
          }],
        },
      });

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.created_at, "2026-12-06T00:00:00Z");
      assert.equal(captures[0]?.checksum_sha256, sha256);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("honors exclusion labels from sparse migration companions", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-migration-exclusion-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const sha256 = "b".repeat(64);
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        version: 1,
        bucket: "stfc-game-state",
        files: [{
          filename: "historical.png",
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/historical.png",
          sha256,
          content_type: "image/png",
          captured_at: "2026-12-06T20:00:00.000Z",
          migration_source: "historical-automation-state-git",
        }],
      }), "utf8");
      await fs.writeFile(
        path.join(batchDir, "historical.png.lineage.json"),
        JSON.stringify({
          filename_original: "historical.png",
          filename_stored: "historical.png",
          sha256,
          size_bytes: 8,
          content_type: "image/png",
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/historical.png",
          access: "signed-url-required",
          retention: "forever",
          account: "main",
          classification: "other",
          migration_source: "historical-automation-state-git",
        }),
        "utf8",
      );

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });
      assert.deepEqual(captures, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects producer manifests whose entry bucket contradicts the top-level bucket", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-bucket-contract-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        version: 1,
        bucket: "manifest-bucket",
        files: [{
          filename: "capture.png",
          r2_bucket: "entry-bucket",
          r2_key: "2026-12-06/capture.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:00:00.000Z",
          account: "main",
          classification: "roster",
        }],
      }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
        }),
        /manifest bucket 'manifest-bucket' does not match entry bucket 'entry-bucket'/,
      );

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "first-bucket",
            r2_key: "2026-12-06/first.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:00:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "second-bucket",
            r2_key: "2026-12-06/second.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:01:00.000Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");
      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
        }),
        /entry bucket 'second-bucket'.*does not match 'first-bucket'/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reconciles manifest and lineage labels by bucket and object key before filtering", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-reconcile-labels-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          sha256: "a".repeat(64),
          account: "main",
          classification: "roster",
        }],
      }), "utf8");
      await fs.writeFile(path.join(batchDir, "roster.png.lineage.json"), JSON.stringify({
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/roster.png",
        content_type: "image/png",
        captured_at_utc: "2026-12-06T20:46:00.000Z",
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.object_key, "2026-12-06/roster.png");
      assert.equal(captures[0]?.created_at, "2026-12-06T20:46:00.000Z");
      assert.equal(captures[0]?.checksum_sha256, "a".repeat(64));

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          account: "other",
          classification: "roster",
        }],
      }), "utf8");
      const filtered = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.deepEqual(filtered, []);

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          account: "main",
          classification: "other",
        }],
      }), "utf8");
      const classifiedElsewhere = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.deepEqual(classifiedElsewhere, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("filters unrelated PDF and GIF producer entries before image validation", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-unrelated-media-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            filename: "roster.png",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            filename: "notes.pdf",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/notes.pdf",
            content_type: "application/pdf",
          },
          {
            filename: "reaction.gif",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/reaction.gif",
            content_type: "image/gif",
            account: "other",
            classification: "other",
          },
        ],
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.deepEqual(
        captures.map((capture) => capture.object_key),
        ["2026-12-06/roster.png"],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unsupported MIME conflicts for a selected same-object group", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-same-object-media-conflict-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/shared-object",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "main",
            classification: "roster",
            sha256: "a".repeat(64),
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/shared-object",
            content_type: "image/gif",
            captured_at: "2026-12-06T20:46:00.000Z",
            account: "other",
            classification: "other",
            sha256: "b".repeat(64),
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/unrelated.gif",
            content_type: "image/gif",
            captured_at: "2026-12-06T20:47:00.000Z",
            account: "other",
            classification: "other",
          },
        ],
      }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
        }),
        /Conflicting explicit capture labels|Conflicting capture data|Invalid capture metadata/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed non-image producer entries that are explicitly selected", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-selected-non-image-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const manifestPath = path.join(batchDir, "manifest.json");
      await fs.writeFile(manifestPath, JSON.stringify({
        files: [{
          filename: "roster.pdf",
          r2_bucket: "stfc-game-state",
          content_type: "application/pdf",
          captured_at: "2026-12-06T20:45:00.000Z",
          account: "main",
          classification: "roster",
        }],
      }), "utf8");

      const load = () => loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });
      await assert.rejects(load(), /Invalid capture entry in 'manifest\.json files\[0\]'/);

      await fs.writeFile(manifestPath, JSON.stringify({
        files: [{
          filename: "roster.png",
          r2_bucket: "stfc-game-state",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
        }],
      }), "utf8");
      await assert.rejects(load(), /Invalid capture entry in 'manifest\.json files\[0\]'/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects producer capture id collisions across distinct objects", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-capture-id-collision-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/first/shared.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/second/shared.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:46:00.000Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
        }),
        /Capture id 'shared' collides across distinct R2 objects/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects conflicting MIME and checksum data for repeated object metadata", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-data-conflict-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const manifestPath = path.join(batchDir, "manifest.json");
      const lineagePath = path.join(batchDir, "roster.png.lineage.json");
      await fs.writeFile(manifestPath, JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          sha256: "a".repeat(64),
          account: "main",
          classification: "roster",
        }],
      }), "utf8");
      await fs.writeFile(lineagePath, JSON.stringify({
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/roster.png",
        content_type: "image/jpeg",
        captured_at_utc: "2026-12-06T20:46:00.000Z",
      }), "utf8");
      const load = () => loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      await assert.rejects(load(), /Conflicting capture data/);

      await fs.writeFile(lineagePath, JSON.stringify({
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/roster.png",
        content_type: "image/png",
        captured_at_utc: "2026-12-06T20:46:00.000Z",
        sha256: "b".repeat(64),
      }), "utf8");
      await assert.rejects(load(), /Conflicting capture data/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects contradictory explicit account and classification fields", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-label-conflict-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          account: "main",
          classification: "roster",
          roster_class: false,
        }],
      }), "utf8");
      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          producerSelectionApproved: true,
        }),
        /Contradictory explicit classifications/,
      );

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          r2_key: "2026-12-06/roster.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
          account: "main",
          classification: "roster",
          classes: ["other"],
        }],
      }), "utf8");
      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          producerSelectionApproved: true,
        }),
        /Contradictory explicit classifications/,
      );

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "other",
            classification: "roster",
          },
        ],
      }), "utf8");
      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          producerSelectionApproved: true,
        }),
        /Conflicting explicit capture labels/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("sorts captures by parsed timestamp across fractional precision", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-timestamp-order-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/fractional.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:00:00.1Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/whole-second.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:00:00Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.deepEqual(
        captures.map((capture) => capture.capture_id),
        ["whole-second", "fractional"],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("requires verified labels or an explicit approved producer selection", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-selection-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const manifestPath = path.join(batchDir, "manifest.json");
      const unlabeledEntry = {
        r2_bucket: "stfc-game-state",
        r2_key: "2026-12-06/roster.png",
        content_type: "image/png",
        captured_at: "2026-12-06T20:45:00.000Z",
      };
      await fs.writeFile(manifestPath, JSON.stringify({ files: [unlabeledEntry] }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
        }),
        /manifest\.json.*explicit approved capture selection/,
      );

      await fs.writeFile(manifestPath, JSON.stringify({
        files: [{
          ...unlabeledEntry,
          account: "main",
          classification: "roster",
        }],
      }), "utf8");
      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.equal(captures.length, 1);
      assert.equal(captures[0]?.account, "main");
      assert.equal(captures[0]?.roster_class, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not discard unlabeled unsupported media from an approved batch", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-unlabeled-media-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.heic",
            content_type: "image/heic",
            captured_at: "2026-12-06T20:46:00.000Z",
          },
        ],
      }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          producerSelectionApproved: true,
        }),
        /Invalid capture metadata 'manifest\.json files\[1\]'/,
      );

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:45:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-game-state",
            r2_key: "2026-12-06/roster.heic",
            content_type: "image/heic",
            captured_at: "2026-12-06T20:46:00.000Z",
          },
        ],
      }), "utf8");
      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          completeSnapshotApproved: true,
        }),
        /Invalid capture metadata 'manifest\.json files\[1\]'/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed capture JSON and invalid entries with their filenames", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-invalid-json-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      const load = () => loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
        producerSelectionApproved: true,
      });

      await fs.writeFile(path.join(batchDir, "manifest.json"), "{broken", "utf8");
      await assert.rejects(load(), /manifest\.json/);

      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({ files: [] }), "utf8");
      await fs.writeFile(path.join(batchDir, "capture.lineage.json"), "{broken", "utf8");
      await assert.rejects(load(), /capture\.lineage\.json/);

      await fs.rm(path.join(batchDir, "capture.lineage.json"));
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-game-state",
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
        }],
      }), "utf8");
      await assert.rejects(load(), /Invalid capture entry.*manifest\.json files\[0\]/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores unrelated daily index JSON while retaining capture validation", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-index-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "_index.json"), "{not-json", "utf8");
      await fs.writeFile(path.join(batchDir, "capture.json"), JSON.stringify({
        capture_id: "capture-001",
        object_key: "2026-12-06/capture.png",
        bucket: "stfc-game-state",
        mime_type: "image/png",
        created_at: "2026-12-06T20:00:00Z",
        account: "main",
        roster_class: true,
      }), "utf8");

      const captures = await loadR2CaptureManifest({
        metadataDir: dir,
        account: "main",
        classification: "roster",
        batch: "2026-12-06",
      });
      assert.deepEqual(captures.map((capture) => capture.capture_id), ["capture-001"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a capture batch larger than the producer daily cap", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-large-batch-"));
    try {
      const batchDir = path.join(dir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: Array.from({ length: 21 }, (_, index) => ({
          filename: `capture-${index}.png`,
          r2_bucket: "stfc-game-state",
          r2_key: `2026-12-06/capture-${index}.png`,
          content_type: "image/png",
          captured_at: "2026-12-06T20:45:00.000Z",
        })),
      }), "utf8");

      await assert.rejects(
        loadR2CaptureManifest({
          metadataDir: dir,
          account: "main",
          classification: "roster",
          batch: "2026-12-06",
          producerSelectionApproved: true,
        }),
        /exceeds 20 captures/,
      );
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

  it("cancels a body as soon as streamed bytes exceed the limit", async () => {
    let cancelled = false;
    const source = createAuthorizedR2CaptureSource({
      endpoint: "https://account.r2.cloudflarestorage.com",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
      bucket: "stfc-captures",
      maxBytes: 10,
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          ]));
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          cancelled = true;
        },
      }), { status: 200 }),
    });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-stream-limit-"));
    try {
      await assert.rejects(
        source.download({
          capture_id: "capture-001",
          object_key: "game-state/capture-001.png",
          bucket: "stfc-captures",
          mime_type: "image/png",
          created_at: "2026-12-06T20:00:00Z",
        }, path.join(dir, "capture.png")),
        /exceeds 10 bytes/,
      );
      assert.equal(cancelled, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the download deadline active while consuming the body", async () => {
    let cancelled = false;
    const source = createAuthorizedR2CaptureSource({
      endpoint: "https://account.r2.cloudflarestorage.com",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
      bucket: "stfc-captures",
      timeoutMs: 25,
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }), { status: 200 }),
    });
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-stream-timeout-"));
    try {
      await assert.rejects(
        source.download({
          capture_id: "capture-001",
          object_key: "game-state/capture-001.png",
          bucket: "stfc-captures",
          mime_type: "image/png",
          created_at: "2026-12-06T20:00:00Z",
        }, path.join(dir, "capture.png")),
        /timed out after 25ms/,
      );
      assert.equal(cancelled, true);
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
    assert.throws(
      () => createAuthorizedR2CaptureSource({
        endpoint: "https://account.r2.cloudflarestorage.com",
        accessKeyId: "test-access-key",
        secretAccessKey: "test-secret-key",
        bucket: "invalid/bucket",
      }),
      /not a valid R2 bucket name/,
    );
  });

  it("uses the producer bucket setting and default instead of divergent legacy config", async () => {
    const bytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    for (const testCase of [
      { bucket: undefined, expected: "stfc-game-state" },
      { bucket: "custom-game-state", expected: "custom-game-state" },
    ]) {
      const source = createR2CaptureSourceFromEnv({
        STFC_R2_ENDPOINT: "https://account.r2.cloudflarestorage.com",
        STFC_R2_ACCESS_KEY_ID: "test-access-key",
        STFC_R2_SECRET_ACCESS_KEY: "test-secret-key",
        STFC_GAME_STATE_R2_BUCKET: testCase.bucket,
        STFC_R2_BUCKET: "divergent-legacy-bucket",
      }, async (url) => {
        assert.match(String(url), new RegExp(`/${testCase.expected}/capture\\.png$`));
        return new Response(bytes, { status: 200 });
      });
      const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-r2-producer-bucket-"));
      try {
        await source.download({
          capture_id: "capture-001",
          object_key: "capture.png",
          bucket: testCase.expected,
          mime_type: "image/png",
          created_at: "2026-12-06T20:00:00Z",
        }, path.join(dir, "capture.png"));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });
});
