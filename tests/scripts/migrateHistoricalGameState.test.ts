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
  hashHistoricalMigrationExecution,
  hashHistoricalMigrationPlan,
  hashHistoricalMigrationUploads,
  reconcileHistoricalMigrationExecution,
  restoreHistoricalMigrationRepository,
  rollbackHistoricalMigrationUpload,
  runHistoricalMigrationCli,
  type HistoricalMigrationPlan,
  validateHistoricalMigrationExecution,
  verifyHistoricalMigrationPlan,
  verifyHistoricalMigrationInvariants,
  writeHistoricalMigrationManifests,
} from "../../scripts/migrate-historical-game-state.ts";

async function makeMigrationFixture(): Promise<{ root: string; sourceDir: string }> {
  const testRoot = path.join(os.homedir(), ".stfc-test-migrations");
  await mkdir(testRoot, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(path.join(testRoot, "historical-migration-"));
  const sourceDir = path.join(root, "data", "discord", "game-state");
  await mkdir(path.join(sourceDir, "2026-06-02"), { recursive: true });
  await writeFile(path.join(sourceDir, ".gitkeep"), "", "utf8");
  await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "historical-png", "utf8");
  return { root, sourceDir };
}

function accountIdFor(fixture: { root: string }): string {
  return `account-${path.basename(fixture.root)}`;
}

function lifecycleDirFor(fixture: { root: string }, suffix = "default"): string {
  return path.join(fixture.root, "private-output", suffix);
}

function backupDirFor(fixture: { root: string }, suffix = "default"): string {
  return path.join(fixture.root, "private-backup", suffix);
}

function registryBindingDirFor(fixture: { root: string }): string {
  return path.join(fixture.root, "registry-bindings");
}

const capturePublishedJournal = async (
  _execution: import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution,
): Promise<void> => {};

async function publishLifecycleRevision(
  lifecycleDir: string,
  execution: import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution,
): Promise<void> {
  const entries = await readdir(lifecycleDir);
  const registryEntries = entries.filter(
    (entry) =>
      entry.startsWith("stfc-migration-lifecycle-") &&
      entry.endsWith(".json"),
  );
  assert.equal(registryEntries.length, 1);
  const registryPath = path.join(lifecycleDir, registryEntries[0]!);
  const registry = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>;
  registry["execution_sha256"] = execution.execution_sha256;
  registry["execution"] = execution;
  await writeFile(registryPath, JSON.stringify(registry), "utf8");
}

describe("historical game-state migration", () => {
  it("requires owner authorization even when the storage threshold is recorded", () => {
    const ownerEnv = {
      STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1",
      STFC_GAME_STATE_MIGRATION_THRESHOLD_EXCEEDED: "1",
    };
    assert.throws(
      () =>
        authorizeHistoricalMigrationMutation({
          ownerAuthorized: false,
          thresholdExceeded: true,
          env: ownerEnv,
        }),
      /owner-authorized/,
    );
    assert.throws(
      () =>
        authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          thresholdExceeded: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
      /threshold trigger requires/,
    );
    assert.doesNotThrow(() =>
      authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        thresholdExceeded: true,
        env: ownerEnv,
      }),
    );
  });

  it("rejects nested historical blob layouts during inventory", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await mkdir(path.join(fixture.sourceDir, "2026-06-02", "nested"), { recursive: true });
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "nested", "capture.png"),
        "nested",
        "utf8",
      );
      await assert.rejects(
        buildHistoricalMigrationPlan({
          sourceDir: fixture.sourceDir,
          bucket: "stfc-game-state",
        }),
        /invalid historical migration relative path/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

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

  it("rejects plans that weaken the fixed R2 access or retention policy", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const publicAccess = {
        ...plan,
        files: plan.files.map((file) => ({
          ...file,
          access: "public",
        })),
      };
      assert.throws(
        () => verifyHistoricalMigrationPlan(publicAccess as HistoricalMigrationPlan),
        /invalid access policy/,
      );
      const expiringRetention = {
        ...plan,
        files: plan.files.map((file) => ({
          ...file,
          retention: "90-days",
        })),
      };
      assert.throws(
        () => verifyHistoricalMigrationPlan(expiringRetention as HistoricalMigrationPlan),
        /invalid retention policy/,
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

  it("builds a stable SHA-256-backed plan and excludes only reserved JSON metadata", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture.json"),
        JSON.stringify({ historical: true }),
        "utf8",
      );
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
      assert.equal(plan.files.length, 2);
      assert.ok(plan.files.some((file) => file.r2_key === "2026-06-02/capture.png"));
      const jsonFile = plan.files.find((file) => file.r2_key === "2026-06-02/capture.json");
      assert.equal(jsonFile?.content_type, "application/json");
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

  it("rejects existing indexes without a files array", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({ future_field: true }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan }),
        /invalid files array/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects conflicting existing index integrity fields", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({
          files: [{
            filename: "capture.png",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-06-02/capture.png",
            sha256: "bad",
            size_bytes: 1,
          }],
        }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan }),
        /sha256 mismatch/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects manifests with missing or non-array files before metadata writes", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", future_field: true }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan }),
        /invalid files array/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("writes manifests, lineage, and index while preserving unknown fields", async () => {
    const fixture = await makeMigrationFixture();
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture.png.lineage.json"),
        JSON.stringify({
          filename_original: "original attachment name.png",
          filename_stored: "clean-capture.png",
          content_type: "image/custom",
          future_lineage_field: true,
        }),
        "utf8",
      );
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

      const lineage = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture.png.lineage.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(lineage["filename_original"], "original attachment name.png");
      assert.equal(lineage["filename_stored"], "clean-capture.png");
      assert.equal(lineage["content_type"], "image/custom");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not follow a pre-existing manifest temp symlink", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeMigrationFixture();
    try {
      const dayDir = path.join(fixture.sourceDir, "2026-06-02");
      await writeFile(
        path.join(dayDir, "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [] }),
        "utf8",
      );
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const outside = path.join(fixture.root, "outside-temp-target");
      await writeFile(outside, "unchanged", "utf8");
      await symlink(outside, `${path.join(dayDir, "manifest.json")}.tmp`, "file");
      await writeHistoricalMigrationManifests({ sourceDir: fixture.sourceDir, plan });
      assert.equal(await readFile(outside, "utf8"), "unchanged");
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
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config: {
          accountId: accountIdFor(fixture),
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
      const staleExecution = structuredClone(execution);
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          remoteConfig: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /durable --backup-dir/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: path.join(os.tmpdir(), "unsafe-migration-backup"),
          remoteConfig: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /OS temporary directory/,
      );
      const result = await applyHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        authorization,
        execution,
        lifecycleDir: lifecycleDirFor(fixture),
        backupDir: backupDirFor(fixture),
        remoteConfig: {
          accountId: accountIdFor(fixture),
          accessKeyId: "access",
          secretAccessKey: "secret",
          bucket: "stfc-game-state",
        },
        remoteVerifyImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: plan.files[0]?.size_bytes ?? 0,
        }),
        onExecutionUpdate: capturePublishedJournal,
      });
      await verifyHistoricalMigrationInvariants({
        sourceDir: fixture.sourceDir,
        plan,
        requireBlobsRemoved: true,
      });
      assert.equal(execution.repository_applied, true);
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: staleExecution,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
        }),
        /stale relative to its lifecycle registry/,
      );
      const lifecycleEntries = await readdir(lifecycleDirFor(fixture));
      assert.equal(lifecycleEntries.length, 1);
      await rm(path.join(lifecycleDirFor(fixture), lifecycleEntries[0]!));
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: staleExecution,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
        }),
        /lifecycle registry is missing/,
      );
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

  it("recovers a final applied-journal/applying-registry mismatch", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      let appliedJournal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      let applyingJournal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      await applyHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        authorization,
        execution,
        lifecycleDir: lifecycleDirFor(fixture),
        backupDir: backupDirFor(fixture),
        remoteConfig: config,
        remoteVerifyImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: plan.files[0]?.size_bytes ?? 0,
        }),
        onExecutionUpdate: async (updated) => {
          if (updated.apply_state === "applying") {
            applyingJournal = structuredClone(updated);
          }
          if (updated.apply_state === "applied") {
            appliedJournal = structuredClone(updated);
          }
        },
      });
      assert.ok(appliedJournal);
      assert.ok(applyingJournal);
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: path.join(fixture.root, "different-worktree"),
          plan,
          authorization,
          execution: structuredClone(applyingJournal),
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async () => {
            throw new Error("remote verification must not repeat");
          },
          onExecutionUpdate: capturePublishedJournal,
        }),
        /apply source and plan/,
      );
      (applyingJournal as unknown as Record<string, unknown>)["stale_backup_dir"] =
        "/tmp/stale-backup";
      applyingJournal.execution_sha256 = hashHistoricalMigrationExecution(applyingJournal);
      let republishedJournal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      const finalized = await applyHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        authorization,
        execution: applyingJournal,
        lifecycleDir: lifecycleDirFor(fixture),
        backupDir: backupDirFor(fixture),
        remoteConfig: config,
        remoteVerifyImpl: async () => {
          throw new Error("remote verification must not repeat");
        },
        onExecutionUpdate: async (updated) => {
          republishedJournal = structuredClone(updated);
        },
      });
      assert.equal(finalized.backupDir, execution.backup_dir);
      assert.equal(republishedJournal?.apply_state, "applied");
      assert.equal(
        (republishedJournal as unknown as Record<string, unknown>)["stale_backup_dir"],
        undefined,
      );
      const [registryEntry] = await readdir(lifecycleDirFor(fixture));
      assert.ok(registryEntry);
      const registryPath = path.join(lifecycleDirFor(fixture), registryEntry);
      const registry = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>;
      registry["apply_state"] = "applying";
      registry["repository_applied"] = false;
      registry["execution_sha256"] = applyingJournal.execution_sha256;
      registry["execution"] = applyingJournal;
      await writeFile(registryPath, JSON.stringify(registry), "utf8");
      await restoreHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        execution: appliedJournal,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
      });
      assert.equal(
        await readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
        "historical-png",
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("finalizes an applied migration through the CLI without remaining source blobs or credentials", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const lifecycleDir = lifecycleDirFor(fixture);
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      let applyingJournal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      await applyHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        authorization,
        execution,
        lifecycleDir,
        backupDir: backupDirFor(fixture),
        remoteConfig: config,
        remoteVerifyImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: plan.files[0]?.size_bytes ?? 0,
        }),
        onExecutionUpdate: async (updated) => {
          if (updated.apply_state === "applying") {
            applyingJournal = structuredClone(updated);
          }
        },
      });
      assert.ok(applyingJournal);
      const executionPath = path.join(lifecycleDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(applyingJournal), "utf8");
      let output = "";
      const code = await runHistoricalMigrationCli({
        argv: [
          "--apply-repo",
          "--owner-authorized",
          "--source-dir",
          fixture.sourceDir,
          "--execution-file",
          executionPath,
        ],
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        stdout: { write: (value) => { output += value; } },
        stderr: { write: () => {} },
      });
      assert.equal(code, 0);
      assert.match(output, /"applied": 1/);
      const republished = JSON.parse(
        await readFile(executionPath, "utf8"),
      ) as import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution;
      assert.equal(republished.apply_state, "applied");
      assert.equal(republished.repository_applied, true);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects an applying-journal publication failure before lifecycle mutation", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      const uploadJournal = structuredClone(execution);
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: async () => {
            throw new Error("synthetic applying journal failure");
          },
        }),
        /synthetic applying journal failure; retained backup:/,
      );
      assert.equal(execution.apply_state, "applying");
      const [registryEntry] = await readdir(lifecycleDirFor(fixture));
      assert.ok(registryEntry);
      const registry = JSON.parse(await readFile(
        path.join(lifecycleDirFor(fixture), registryEntry),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(registry["apply_state"], "idle");
      await assert.rejects(
        readFile(path.join(fixture.sourceDir, "2026-06-02", "manifest.json"), "utf8"),
        /ENOENT/,
      );
      await rollbackHistoricalMigrationUpload({
        execution: uploadJournal,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: "",
          size: 0,
        }),
      });
      assert.equal(uploadJournal.rolled_back, true);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a changed blob before the first applying checkpoint and remains rollbackable", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "capture.png"),
        "changed-after-upload",
        "utf8",
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /historical migration file verification failed/,
      );
      assert.equal(execution.apply_state, "idle");
      assert.equal(execution.backup_dir, undefined);
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(execution));
      await assert.rejects(
        readFile(
          path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
          "utf8",
        ),
        /ENOENT/,
      );
      await rollbackHistoricalMigrationUpload({
        execution,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: "",
          size: 0,
        }),
      });
      assert.equal(execution.rolled_back, true);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("keeps failed apply recovery available for restore without allowing R2 rollback", async () => {
    const fixture = await makeMigrationFixture();
    let retainedBackup: string | undefined;
    try {
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [], future: true }),
        "utf8",
      );
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "second.png"),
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => {
          const file = plan.files.find((planned) => planned.r2_key === key);
          assert.ok(file);
          return {
            bucket: "stfc-game-state",
            key,
            sha256: file.sha256,
            size: buffer.length,
          };
        },
      });
      let recoverableJournal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      let failedAppliedPublication = false;
      let restoreIntentObservedBeforeRestoration = false;
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async ({ key }) => {
            const file = plan.files.find((planned) => planned.r2_key === key);
            assert.ok(file);
            return {
              bucket: "stfc-game-state",
              key,
              sha256: file.sha256,
              size: file.size_bytes,
            };
          },
          onExecutionUpdate: async (updated) => {
            if (updated.apply_state === "applied" && !failedAppliedPublication) {
              failedAppliedPublication = true;
              recoverableJournal = structuredClone(updated);
              assert.ok(updated.backup_dir);
              retainedBackup = updated.backup_dir;
              await rm(
                path.join(
                  updated.backup_dir,
                  "blobs",
                  ...plan.files[0]!.relative_path.split("/"),
                ),
              );
              throw new Error("synthetic final journal failure");
            }
            if (updated.apply_state === "restore-required") {
              await assert.rejects(
                readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
                /ENOENT/,
              );
              restoreIntentObservedBeforeRestoration = true;
            }
            recoverableJournal = structuredClone(updated);
          },
        }),
        /synthetic final journal failure.*restore blob preflight failed/,
      );
      assert.ok(recoverableJournal);
      assert.equal(recoverableJournal.apply_state, "restore-required");
      assert.equal(failedAppliedPublication, true);
      assert.equal(restoreIntentObservedBeforeRestoration, true);
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: recoverableJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config,
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async () => {
            throw new Error("rollback must not run");
          },
        }),
        /recovery is in progress/,
      );
      const manifestSnapshot = path.join(
        recoverableJournal.backup_dir!,
        "metadata",
        "2026-06-02",
        "manifest.json",
      );
      const originalManifestSnapshot = await readFile(manifestSnapshot);
      const appliedManifest = await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
      );
      await writeFile(manifestSnapshot, Buffer.from("tampered"), "utf8");
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          execution: recoverableJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /metadata snapshot verification failed/,
      );
      const manifestAfterRejectedRestore = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(manifestAfterRejectedRestore["future"], true);
      await assert.rejects(
        readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
        /ENOENT/,
      );
      const backupBlob = path.join(
        recoverableJournal.backup_dir!,
        "blobs",
        ...plan.files[0]!.relative_path.split("/"),
      );
      await mkdir(path.dirname(backupBlob), { recursive: true });
      await writeFile(backupBlob, "historical-png");
      await writeFile(manifestSnapshot, originalManifestSnapshot);
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, files: [], newer: true }),
        "utf8",
      );
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          execution: recoverableJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /restore metadata destination changed after migration backup/,
      );
      const metadataAfterPreflightRejection = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(metadataAfterPreflightRejection["newer"], true);
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        appliedManifest,
      );
      await writeFile(
        path.join(fixture.sourceDir, "2026-06-02", "second.png"),
        "newer-second-local-bytes",
        "utf8",
      );
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          execution: recoverableJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /restore destination changed after migration backup/,
      );
      assert.equal(
        await readFile(path.join(fixture.sourceDir, "2026-06-02", "second.png"), "utf8"),
        "newer-second-local-bytes",
      );
      const manifestAfterBlobPreflightRejection = JSON.parse(await readFile(
        path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
        "utf8",
      )) as Record<string, unknown>;
      assert.equal(manifestAfterBlobPreflightRejection["future"], true);
      await assert.rejects(
        readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
        /ENOENT/,
      );
      await rm(path.join(fixture.sourceDir, "2026-06-02", "second.png"));
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          execution: recoverableJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: async () => {
            throw new Error("synthetic restore journal failure");
          },
        }),
        /synthetic restore journal failure/,
      );
      const restored = await restoreHistoricalMigrationRepository({
        sourceDir: fixture.sourceDir,
        plan,
        execution: recoverableJournal,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
      });
      assert.equal(restored.restored, 2);
      assert.equal(
        await readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8"),
        "historical-png",
      );
      assert.equal(
        await readFile(path.join(fixture.sourceDir, "2026-06-02", "second.png"), "utf8"),
        "second-historical-png",
      );
      await rollbackHistoricalMigrationUpload({
        execution: recoverableJournal,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: "",
          size: 0,
        }),
      });
      assert.equal(recoverableJournal.rolled_back, true);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
      if (retainedBackup) {
        await rm(retainedBackup, { recursive: true, force: true });
      }
    }
  });

  it("restores unchanged backup metadata when the apply metadata writer itself fails", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const manifestPath = path.join(
        fixture.sourceDir,
        "2026-06-02",
        "manifest.json",
      );
      const original = JSON.stringify({
        version: 2,
        bucket: "stfc-game-state",
        files: [],
        future: true,
      });
      await writeFile(manifestPath, original, "utf8");
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /unsupported manifest version/,
      );
      assert.equal(await readFile(manifestPath, "utf8"), original);
      assert.equal(execution.apply_state, "restored");
      assert.equal(
        await readFile(
          path.join(fixture.sourceDir, "2026-06-02", "capture.png"),
          "utf8",
        ),
        "historical-png",
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("restores a partially written manifest when the saved index is invalid", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const indexPath = path.join(
        fixture.sourceDir,
        "2026-06-02",
        "_index.json",
      );
      const originalIndex = JSON.stringify({ future: true });
      await writeFile(indexPath, originalIndex, "utf8");
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: fixture.sourceDir,
          plan,
          authorization,
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          backupDir: backupDirFor(fixture),
          remoteConfig: config,
          remoteVerifyImpl: async ({ key }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: plan.files[0]?.size_bytes ?? 0,
          }),
          onExecutionUpdate: capturePublishedJournal,
        }),
        /invalid files array/,
      );
      assert.equal(await readFile(indexPath, "utf8"), originalIndex);
      await assert.rejects(
        readFile(
          path.join(fixture.sourceDir, "2026-06-02", "manifest.json"),
          "utf8",
        ),
        /ENOENT/,
      );
      assert.equal(execution.apply_state, "restored");
      assert.equal(
        await readFile(
          path.join(fixture.sourceDir, "2026-06-02", "capture.png"),
          "utf8",
        ),
        "historical-png",
      );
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
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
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

      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          lifecycleDir: lifecycleDirFor(fixture),
          onExecutionUpdate: capturePublishedJournal,
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          config: { ...config, accountId: "other-account" },
          deleteImpl: async ({ key }) => {
            deletedKeys.push(key);
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /R2 account mismatch/,
      );
      assert.deepEqual(deletedKeys, []);

      await rollbackHistoricalMigrationUpload({
        execution,
        lifecycleDir: lifecycleDirFor(fixture),
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => {
          deletedKeys.push(key);
          return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
        },
      });
      assert.deepEqual(deletedKeys, ["2026-06-02/capture.png"]);
      const staleRollback = structuredClone(execution);
      staleRollback.rolled_back = false;
      staleRollback.apply_state = "rolling-back";
      staleRollback.execution_sha256 = hashHistoricalMigrationExecution(staleRollback);
      let repeatedDeleteCount = 0;
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: staleRollback,
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          lifecycleDir: lifecycleDirFor(fixture),
          config,
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async ({ key }) => {
            repeatedDeleteCount += 1;
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /stale relative to its lifecycle registry/,
      );
      assert.equal(staleRollback.rolled_back, true);
      assert.equal(repeatedDeleteCount, 0);
      await rollbackHistoricalMigrationUpload({
        execution: staleRollback,
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
        lifecycleDir: lifecycleDirFor(fixture),
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => {
          repeatedDeleteCount += 1;
          return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
        },
      });
      assert.equal(repeatedDeleteCount, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a second output directory for the same account and plan before PUT", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const registryBindingDir = registryBindingDirFor(fixture);
      let firstPutCount = 0;
      await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture, "first"),
        registryBindingDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => {
          firstPutCount += 1;
          return {
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: buffer.length,
          };
        },
      });
      let secondPutCount = 0;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture, "second"),
          registryBindingDir,
          config,
          onExecutionUpdate: capturePublishedJournal,
          uploadImpl: async ({ key, buffer }) => {
            secondPutCount += 1;
            return {
              bucket: "stfc-game-state",
              key,
              sha256: plan.files[0]?.sha256 ?? "",
              size: buffer.length,
            };
          },
        }),
        /already bound to a different lifecycle registry/,
      );
      assert.equal(firstPutCount, 1);
      assert.equal(secondPutCount, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("binds rollback to the canonical lifecycle registry rather than a copied journal directory", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const lifecycleDir = lifecycleDirFor(fixture);
      const copiedLifecycleDir = lifecycleDirFor(fixture, "copied");
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      await mkdir(copiedLifecycleDir, { recursive: true });
      for (const entry of await readdir(lifecycleDir)) {
        await writeFile(
          path.join(copiedLifecycleDir, entry),
          await readFile(path.join(lifecycleDir, entry)),
        );
      }
      await writeFile(
        path.join(copiedLifecycleDir, "historical-migration-execution.json"),
        JSON.stringify(execution),
      );
      let deleteCount = 0;
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization,
          lifecycleDir: copiedLifecycleDir,
          config,
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async ({ key }) => {
            deleteCount += 1;
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /bound to a different private lifecycle registry directory/,
      );
      assert.equal(deleteCount, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("accepts a symlinked parent for the canonical lifecycle registry", async () => {
    if (process.platform === "win32") return;
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const realLifecycleDir = lifecycleDirFor(fixture, "real");
      const linkedParent = path.join(fixture.root, "linked-private-output");
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: realLifecycleDir,
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      await symlink(realLifecycleDir, linkedParent, "dir");
      const linkedLifecycleDir = path.join(linkedParent);
      await rollbackHistoricalMigrationUpload({
        execution,
        authorization,
        lifecycleDir: linkedLifecycleDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: "",
          size: 0,
        }),
      });
      assert.equal(execution.rolled_back, true);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects coerced lifecycle state values before rollback", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const lifecycleDir = lifecycleDirFor(fixture);
      const authorization = authorizeHistoricalMigrationMutation({
        ownerAuthorized: true,
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
      });
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const execution = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      const [registryEntry] = await readdir(lifecycleDir);
      assert.ok(registryEntry);
      const registryPath = path.join(lifecycleDir, registryEntry);
      const registry = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>;
      registry["apply_state"] = ["applying"];
      await writeFile(registryPath, JSON.stringify(registry), "utf8");
      let deleteCount = 0;
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization,
          lifecycleDir,
          config,
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async ({ key }) => {
            deleteCount += 1;
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /registry state is invalid/,
      );
      assert.equal(deleteCount, 0);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not delete a confirmed PUT when its post-upload journal write fails", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const deletedKeys: string[] = [];
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          lifecycleDir: lifecycleDirFor(fixture),
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          config: {
            accountId: accountIdFor(fixture),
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
          deleteImpl: async ({ key }) => {
            deletedKeys.push(key);
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
          onExecutionUpdate: async (execution) => {
            if (execution.uploaded.length > 0) {
              throw new Error("synthetic execution journal failure");
            }
          },
        }),
        /synthetic execution journal failure|post-upload journal write failed/,
      );
      assert.deepEqual(deletedKeys, []);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("resumes interrupted initialization before any PUT attempt", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      let uploadCount = 0;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config,
          uploadImpl: async ({ key, buffer }) => {
            uploadCount += 1;
            return {
              bucket: "stfc-game-state",
              key,
              sha256: plan.files[0]?.sha256 ?? "",
              size: buffer.length,
            };
          },
          onExecutionUpdate: async () => {
            throw new Error("synthetic initial journal failure");
          },
        }),
        /synthetic initial journal failure/,
      );
      assert.equal(uploadCount, 0);
      const resumed = await executeHistoricalMigrationUpload({
        plan,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config,
        uploadImpl: async ({ key, buffer }) => {
          uploadCount += 1;
          return {
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: buffer.length,
          };
        },
      });
      assert.equal(uploadCount, 1);
      assert.equal(resumed.uploaded.length, 1);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects upload initialization resumption after a PUT phase was published", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      let putCount = 0;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config,
          uploadImpl: async () => {
            putCount += 1;
            throw new Error("synthetic ambiguous PUT failure");
          },
          onExecutionUpdate: capturePublishedJournal,
        }),
        /synthetic ambiguous PUT failure/,
      );
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config,
          resumeEmptyInitialization: true,
          uploadImpl: async ({ key, buffer }) => {
            putCount += 1;
            return {
              bucket: "stfc-game-state",
              key,
              sha256: plan.files[0]?.sha256 ?? "",
              size: buffer.length,
            };
          },
          onExecutionUpdate: capturePublishedJournal,
        }),
        /lifecycle registry already exists/,
      );
      assert.equal(putCount, 1);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("keeps a mismatched PUT result unresolved without journaling an invalid upload", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      let journal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          lifecycleDir: lifecycleDirFor(fixture),
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          uploadImpl: async ({ key, buffer }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: "0".repeat(64),
            size: buffer.length,
          }),
          onExecutionUpdate: async (execution) => {
            journal = execution;
          },
        }),
        /R2 upload verification failed/,
      );
      assert.ok(journal);
      assert.deepEqual(journal.uploaded, []);
      assert.deepEqual(journal.unresolved_r2_keys, ["2026-06-02/capture.png"]);
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(journal!));
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not delete a key rejected as already existing", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const deletedKeys: string[] = [];
      let journal:
        | import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution
        | undefined;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          lifecycleDir: lifecycleDirFor(fixture),
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          uploadImpl: async () => {
            throw new Error("R2 upload rejected existing object at stfc-game-state/key");
          },
          deleteImpl: async ({ key }) => {
            deletedKeys.push(key);
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
          onExecutionUpdate: async (execution) => {
            journal = structuredClone(execution);
            if (execution.rejected_r2_keys.length > 0) {
              throw new Error("synthetic rejected-state journal failure");
            }
          },
        }),
        /rejected existing object/,
      );
      assert.deepEqual(deletedKeys, []);
      assert.deepEqual(journal?.unresolved_r2_keys, []);
      assert.deepEqual(journal?.rejected_r2_keys, ["2026-06-02/capture.png"]);
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: journal!,
          key: "2026-06-02/capture.png",
          outcome: "created",
        }),
        /pre-existing non-owned object/,
      );
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(journal!));
      const [registryEntry] = await readdir(lifecycleDirFor(fixture));
      assert.ok(registryEntry);
      const registry = JSON.parse(await readFile(
        path.join(lifecycleDirFor(fixture), registryEntry),
        "utf8",
      )) as { execution: import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution };
      assert.deepEqual(
        registry.execution.rejected_r2_keys,
        ["2026-06-02/capture.png"],
      );
      assert.deepEqual(registry.execution.unresolved_r2_keys, []);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("journals partial uploads and cleanup failures for later rollback", async () => {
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
      let journal: import("../../scripts/migrate-historical-game-state.ts").HistoricalMigrationExecution | undefined;
      let uploadCount = 0;
      let cleanupCheckpointObserved = false;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          lifecycleDir: lifecycleDirFor(fixture),
          authorization: authorizeHistoricalMigrationMutation({
            ownerAuthorized: true,
            env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
          }),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          uploadImpl: async ({ key, buffer }) => {
            uploadCount += 1;
            if (uploadCount === 2) {
              throw new Error("synthetic second-upload failure");
            }
            return {
              bucket: "stfc-game-state",
              key,
              sha256: plan.files.find((file) => file.r2_key === key)?.sha256 ?? "",
              size: buffer.length,
            };
          },
          deleteImpl: async ({ key }) => {
            assert.ok(journal?.unresolved_r2_keys.includes(key));
            cleanupCheckpointObserved = true;
            throw new Error(`failed cleanup ${key}`);
          },
          onExecutionUpdate: async (execution) => {
            journal = structuredClone(execution);
          },
        }),
        /second-upload failure/,
      );
      assert.ok(journal);
      assert.equal(cleanupCheckpointObserved, true);
      assert.equal(journal.uploaded.length >= 1, true);
      assert.equal(journal.cleanup_failures.length >= 1, true);
      assert.ok(
        journal.unresolved_r2_keys.includes("2026-06-02/capture-2.png") ||
        journal.unresolved_r2_keys.includes("2026-06-02/capture.png"),
      );
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(journal!));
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
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config: {
          accountId: accountIdFor(fixture),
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
      const staleRollbackJournal = structuredClone(execution);
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async ({ key }) => {
            deleted.push(key);
            if (deleted.length === 2) throw new Error("synthetic delete failure");
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /synthetic delete failure/,
      );
      assert.equal(deleted.length, 2);
      assert.equal(execution.apply_state, "idle");
      assert.equal(execution.uploaded.length, 1);
      const failedKey = plan.files[1]!.r2_key;
      assert.deepEqual(execution.unresolved_r2_keys, [failedKey]);
      let staleDeleteCount = 0;
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: staleRollbackJournal,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          onExecutionUpdate: capturePublishedJournal,
          deleteImpl: async ({ key }) => {
            staleDeleteCount += 1;
            return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
          },
        }),
        /unresolved R2 keys|stale relative to its lifecycle registry/,
      );
      assert.equal(staleDeleteCount, 0);
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization,
          lifecycleDir: lifecycleDirFor(fixture),
          config: {
            accountId: accountIdFor(fixture),
            accessKeyId: "access",
            secretAccessKey: "secret",
            bucket: "stfc-game-state",
          },
          onExecutionUpdate: capturePublishedJournal,
        }),
        /unresolved R2 keys/,
      );
      reconcileHistoricalMigrationExecution({
        execution,
        key: failedKey,
        outcome: "created",
      });
      await publishLifecycleRevision(lifecycleDirFor(fixture), execution);
      await rollbackHistoricalMigrationUpload({
        execution,
        authorization,
        lifecycleDir: lifecycleDirFor(fixture),
        config: {
          accountId: accountIdFor(fixture),
          accessKeyId: "access",
          secretAccessKey: "secret",
          bucket: "stfc-game-state",
        },
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => {
          deleted.push(key);
          return { bucket: "stfc-game-state", key, sha256: "", size: 0 };
        },
      });
      assert.equal(execution.rolled_back, true);
      assert.deepEqual(execution.uploaded, []);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("reconciles created and absent uncertain R2 outcomes", async () => {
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
      const config = {
        accountId: accountIdFor(fixture),
        accessKeyId: "access",
        secretAccessKey: "secret",
        bucket: "stfc-game-state",
      };
      const key = plan.files[0]!.r2_key;
      let uncertainRun = 0;
      const makeUncertain = async () => {
        const lifecycleDir = lifecycleDirFor(fixture, `uncertain-${++uncertainRun}`);
        const execution = await executeHistoricalMigrationUpload({
          plan,
          authorization,
          lifecycleDir,
          registryBindingDir: path.join(lifecycleDir, "bindings"),
          onExecutionUpdate: capturePublishedJournal,
          config,
          uploadImpl: async ({ key, buffer }) => ({
            bucket: "stfc-game-state",
            key,
            sha256: plan.files[0]?.sha256 ?? "",
            size: buffer.length,
          }),
        });
        execution.uploaded = [];
        execution.uploaded_sha256 = hashHistoricalMigrationUploads([]);
        execution.attempted_r2_keys = [key];
        execution.unresolved_r2_keys = [key];
        execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
        return { execution, lifecycleDir };
      };

      const createdRun = await makeUncertain();
      const created = createdRun.execution;
      reconcileHistoricalMigrationExecution({
        execution: created,
        key,
        outcome: "created",
      });
      await publishLifecycleRevision(createdRun.lifecycleDir, created);
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(created));
      assert.equal(created.uploaded.length, 1);
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: created,
          key: "missing-key",
          outcome: "absent",
        }),
        /not an unresolved migration outcome/,
      );
      await rollbackHistoricalMigrationUpload({
        execution: created,
        authorization,
        lifecycleDir: createdRun.lifecycleDir,
        config,
        onExecutionUpdate: capturePublishedJournal,
        deleteImpl: async ({ key }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: "",
          size: 0,
        }),
      });

      const absentRun = await makeUncertain();
      const absent = absentRun.execution;
      reconcileHistoricalMigrationExecution({
        execution: absent,
        key,
        outcome: "absent",
      });
      assert.doesNotThrow(() => validateHistoricalMigrationExecution(absent));
      assert.equal(absent.uploaded.length, 0);
      absent.repository_applied = true;
      absent.unresolved_r2_keys = [key];
      absent.attempted_r2_keys = [key];
      absent.execution_sha256 = hashHistoricalMigrationExecution(absent);
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: absent,
          key,
          outcome: "absent",
        }),
        /applied migration execution/,
      );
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
        lifecycleDir: lifecycleDirFor(fixture),
        onExecutionUpdate: capturePublishedJournal,
        config: {
          accountId: accountIdFor(fixture),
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
        /execution integrity hash mismatch|uploaded records hash mismatch|does not match plan/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("CLI rejects upload output that overlaps the source or already has an execution journal", async () => {
    const fixture = await makeMigrationFixture();
    try {
      const env = {
        STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_R2_ACCESS_KEY_ID: "access",
        CLOUDFLARE_R2_SECRET_ACCESS_KEY: "secret",
      };
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--upload",
            "--owner-authorized",
            "--source-dir",
            fixture.sourceDir,
            "--out-dir",
            fixture.sourceDir,
          ],
          env,
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
        /must not overlap/,
      );

      const outDir = path.join(fixture.root, "out");
      await mkdir(outDir, { recursive: true });
      await writeFile(
        path.join(outDir, "historical-migration-execution.json"),
        "{}",
        "utf8",
      );
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--upload",
            "--owner-authorized",
            "--source-dir",
            fixture.sourceDir,
            "--out-dir",
            outDir,
          ],
          env,
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
        /execution file already exists/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("recovers an execution lock whose recorded process is no longer alive", async () => {
    const fixture = await makeMigrationFixture();
    const outDir = lifecycleDirFor(fixture);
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
        lifecycleDir: outDir,
        registryBindingDir: registryBindingDirFor(fixture),
        config: {
          accountId: accountIdFor(fixture),
          accessKeyId: "access",
          secretAccessKey: "secret",
          bucket: "stfc-game-state",
        },
        onExecutionUpdate: capturePublishedJournal,
        uploadImpl: async ({ key, buffer }) => ({
          bucket: "stfc-game-state",
          key,
          sha256: plan.files[0]?.sha256 ?? "",
          size: buffer.length,
        }),
      });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      execution.uploaded = [];
      execution.uploaded_sha256 = hashHistoricalMigrationUploads([]);
      execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
      await publishLifecycleRevision(outDir, execution);
      const executionPath = path.join(
        outDir,
        "historical-migration-execution.json",
      );
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      await writeFile(
        `${executionPath}.lock`,
        JSON.stringify({
          version: 1,
          pid: 2147483647,
          identity: `${execution.account_id}:${execution.plan_sha256}`,
          created_at: "2026-01-01T00:00:00.000Z",
        }),
        "utf8",
      );
      const code = await runHistoricalMigrationCli({
        argv: [
          "--reconcile",
          "--owner-authorized",
          "--execution-file",
          executionPath,
          "--reconcile-key",
          plan.files[0]!.r2_key,
          "--reconcile-outcome",
          "absent",
        ],
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      assert.equal(code, 0);
      await assert.rejects(readFile(`${executionPath}.lock`), /ENOENT/);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("does not create an empty execution journal when its lifecycle registry exists", async () => {
    const fixture = await makeMigrationFixture();
    const outDir = path.join(fixture.root, "private-output");
    try {
      const plan = await buildHistoricalMigrationPlan({
        sourceDir: fixture.sourceDir,
        bucket: "stfc-game-state",
      });
      const accountId = accountIdFor(fixture);
      await executeHistoricalMigrationUpload({
        plan,
        lifecycleDir: outDir,
        onExecutionUpdate: capturePublishedJournal,
        authorization: authorizeHistoricalMigrationMutation({
          ownerAuthorized: true,
          env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        }),
        config: {
          accountId,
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
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--upload",
            "--owner-authorized",
            "--source-dir",
            fixture.sourceDir,
            "--out-dir",
            outDir,
          ],
          env: {
            STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1",
            CLOUDFLARE_ACCOUNT_ID: accountId,
            CLOUDFLARE_R2_ACCESS_KEY_ID: "access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "secret",
          },
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
        /lifecycle registry already exists/,
      );
      await assert.rejects(readFile(executionPath), /ENOENT/);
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
        argv: ["--source-dir", fixture.sourceDir, "--bucket", "explicit-bucket"],
        env: { STFC_GAME_STATE_R2_BUCKET: "environment-bucket" },
        stdout: { write: (value) => { output += value; } },
        stderr: { write: () => {} },
      });
      assert.equal(code, 0);
      const plan = JSON.parse(output) as { bucket: string; files: unknown[] };
      assert.equal(plan.bucket, "explicit-bucket");
      assert.equal(plan.files.length, 1);
      await readFile(path.join(fixture.sourceDir, "2026-06-02", "capture.png"), "utf8");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("refuses direct CLI mutation on Windows without durable directory fsync", async () => {
    if (process.platform !== "win32") return;
    await assert.rejects(
      runHistoricalMigrationCli({
        argv: ["--upload", "--owner-authorized", "--out-dir", "outside"],
        env: { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        requireDurablePlatform: true,
      }),
      /Linux or Codespaces/,
    );
  });
});
