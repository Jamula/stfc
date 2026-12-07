import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyHistoricalMigrationRepository,
  authorizeHistoricalMigrationMutation,
  buildHistoricalMigrationPlan,
  executeHistoricalMigrationUpload,
  hashHistoricalMigrationPlan,
  rollbackHistoricalMigrationUpload,
  runHistoricalMigrationCli,
  validateHistoricalMigrationExecution,
  verifyHistoricalMigrationPlan,
  verifyHistoricalMigrationInvariants,
  writeHistoricalMigrationManifests,
} from "../../scripts/migrate-historical-game-state.ts";

async function makeMigrationFixture(): Promise<{ root: string; sourceDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "stfc-historical-migration-"));
  const sourceDir = path.join(root, "data", "discord", "game-state");
  await mkdir(path.join(sourceDir, "2026-06-02"), { recursive: true });
  await writeFile(path.join(sourceDir, ".gitkeep"), "", "utf8");
  await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "historical-png", "utf8");
  return { root, sourceDir };
}

describe("historical game-state migration", () => {
  it("rejects canonical-path escape plans before repository or R2 mutation", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const crafted = {
        ...plan,
        files: plan.files.map((file) => ({
          ...file,
          relative_path: "../outside.png",
          r2_key: "../outside.png",
        })),
      };
      assert.throws(
        () => verifyHistoricalMigrationPlan(crafted),
        /invalid historical migration relative path/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("dry-run inventory is empty for the current repository placeholder", async () => {
    const plan = await buildHistoricalMigrationPlan({
      sourceDir: "data/discord/game-state",
      bucket: "stfc-game-state",
    });
    assert.deepEqual(plan.files, []);
  });

  it("builds a stable SHA-256-backed plan and ignores JSON and gitkeep files", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [], future_field: true }),
        "utf8",
      );
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({ files: [], unknown_index_field: "kept" }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      assert.equal(plan.files.length, 1);
      assert.equal(plan.files[0]?.r2_key, "2026-06-02/capture.png");
      assert.match(plan.files[0]?.sha256 ?? "", /^[a-f0-9]{64}$/);
      assert.match(hashHistoricalMigrationPlan(plan), /^[a-f0-9]{64}$/);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects symbolic-link blobs before verification", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const captured = path.join(fixture.sourceDir, "2026-06-02", "capture.png");
      const outside = path.join(fixture.root, "outside.png");
      await writeFile(outside, "outside-data", "utf8");
      await rm(captured);
      await symlink(outside, captured, "file");

      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir: fixture.sourceDir, plan }),
        /not a regular file/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects unsupported existing manifest versions before metadata writes", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 2, bucket: "stfc-game-state", files: [] }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan }),
        /unsupported manifest version/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("writes manifests, lineage, and index while preserving unknown fields", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [], future_field: true }),
        "utf8",
      );
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({ files: [], unknown_index_field: "kept" }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      await writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan });
      await verifyHistoricalMigrationInvariants({ sourceDir: fixture.sourceDir, plan });

      const manifest = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(manifest["future_field"], true);
      const manifestFiles = manifest["files"] as Array<Record<string, unknown>>;
      assert.equal(manifestFiles[0]?.["r2_key"], "2026-06-02/capture.png");
      assert.equal(manifestFiles[0]?.["retention"], "forever");

      const index = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "_index.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(index["unknown_index_field"], "kept");

      await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture.png.lineage.json"),
        "utf8",
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("can apply manifests and remove blobs only in a staged worktree, with backup", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const result = await applyHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
      });
      await verifyHistoricalMigrationInvariants({
        sourceDir: fixture.sourceDir,
        plan,
        requireBlobsRemoved: true,
      });
      await assert.rejects(
        readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
        /ENOENT/,
      );
      const backupFiles = await readdir(path.join(result.backupDir, "blobs", "2026-06-02"));
      assert.deepEqual(backupFiles, ["capture.png"]);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("uploads execute verified objects and rollback deletes only uploaded keys", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const uploadedKeys: string[] = [];
      const deletedKeys: string[] = [];
      const config = {
        accountId: "account",
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
        config,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      uploadedKeys.push(...execution.uploaded.map((entry) => entry.r2_key));
      assert.deepEqual(uploadedKeys, ["2026-06-02/capture.png"]);

      await rollbackHistoricalMigrationUpload({
        execution,
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
        config,
        deleteImpl: async ({ key }) => {
          deletedKeys.push(key);
          return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
        },
      });
      assert.deepEqual(deletedKeys, ["2026-06-02/capture.png"]);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("continues R2 rollback after one delete fails and reports every key", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture-2.png"),
        "second-historical-png",
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        config: {
          accountId: "account",
          accessKeyId: "access",
          secretAccessKey: "secret",
          bucket: "stfc-game-state",
        },
        uploadImpl: async ({ key, buffer }) => {
          const planned = plan.files.find((file) => file.r2_key === key);
          return {
            bucket: "stfc-game-state",
            key,
            sha256: planned?.sha256 ?? "",
            size: buffer.length,
          };
        },
      });
      const deleted: string[] = [];
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization,
          config: {
            accountId: "account",
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          deleteImpl: async ({ key }) => {
            deleted.push(key);
            if (deleted.length === 1) throw new Error("synthetic delete failure");
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /synthetic delete failure/,
      );
      assert.equal(deleted.length, 2);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects execution records whose uploaded list or hash is tampered", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        config: {
          accountId: "account",
          accessKeyId: "access",
          secretAccessKey: "secret",
          bucket: "stfc-game-state",
        },
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      execution.uploaded[0]!.r2_key = "2026-06-02/other.png";
      assert.throws(
        () => validateHistoricalMigrationExecution(execution),
        /uploaded records hash mismatch|does not match plan/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("CLI refuses upload or repository mutation without both owner authorization guards", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--upload",
            "--owner-authorized",
            "--source-dir",
            fixture.sourceDir,
            "--out-dir",
            fixture.root,
          ],
          env: {
            CLOUDFLARE_ACCOUNT_ID: "account",
            CLOUDFLARE_R2_ACCESS_KEY_ID: "access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "secret",
          },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
        /owner-authorized/,
      );
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--apply-repo",
            "--source-dir",
            fixture.sourceDir,
            "--execution-file",
            path.join(fixture.root, "missing.json"),
          ],
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
        /owner-authorized/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("CLI plan mode performs no mutation", async () => {
    const fixture = await makeMigrationFixture();
    try {
      let output = "";
      const code = await runHistoricalMigrationCli({
        argv: ["--source-dir", fixture.sourceDir],
        env: {},
        stdout: { write: (value) => { output += value; } },
        stderr: { write: () => {} },
      });
      assert.equal(code, 0);
      const plan = JSON.parse(output) as { files: unknown[] };
      assert.equal(plan.files.length, 1);
      await readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
