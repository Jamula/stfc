import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { R2ExistingObjectError } from "../../scripts/discord-handler.ts";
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
  setHistoricalDirectorySyncForTests,
  validateHistoricalMigrationExecution,
  verifyHistoricalMigrationInvariants,
  verifyHistoricalMigrationPlan,
  writeHistoricalMigrationManifests,
  type HistoricalMigrationExecution,
  type HistoricalMigrationPlan,
  type MigrationMutationAuthorization,
} from "../../scripts/migrate-historical-game-state.ts";

const ownerEnv = { STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED: "1" };

function auth(): MigrationMutationAuthorization {
  return authorizeHistoricalMigrationMutation({
    ownerAuthorized: true,
    env: ownerEnv,
  });
}

function fakeAuth(): MigrationMutationAuthorization {
  return {} as MigrationMutationAuthorization;
}

async function makeRoot(): Promise<string> {
  const testRoot = path.join(os.homedir(), ".stfc-test-migrations");
  await mkdir(testRoot, { recursive: true, mode: 0o700 });
  return mkdtemp(path.join(testRoot, "historical-coverage-"));
}

function directorySyncDenied(): Error & { code: string } {
  const error = new Error("operation not permitted") as Error & { code: string };
  error.code = "EPERM";
  return error;
}

function failDirectorySyncInside(rootDir: string): void {
  const boundary = path.resolve(rootDir);
  setHistoricalDirectorySyncForTests(async (directoryPath) => {
    const relative = path.relative(boundary, path.resolve(directoryPath));
    const inside =
      relative === "" ||
      (!relative.startsWith("..") && !path.isAbsolute(relative));
    if (inside) throw directorySyncDenied();
  });
}

async function writeTree(root: string, files: Record<string, string>): Promise<string> {
  const sourceDir = path.join(root, "data", "discord", "game-state");
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(sourceDir, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
  return sourceDir;
}

function accountIdFor(root: string): string {
  return `coverage-${path.basename(root)}`;
}

function configFor(root: string, bucket = "stfc-game-state") {
  return {
    accountId: accountIdFor(root),
    accessKeyId: "coverage-access",
    secretAccessKey: "coverage-secret",
    bucket,
  };
}

function uploadOk(plan: HistoricalMigrationPlan) {
  return async ({ key, buffer }: { key: string; buffer: Buffer }) => {
    const file = plan.files.find((item) => item.r2_key === key);
    assert.ok(file, `unexpected upload key ${key}`);
    assert.equal(buffer.length, file.size_bytes);
    return {
      bucket: plan.bucket,
      key,
      sha256: file.sha256,
      size: file.size_bytes,
    };
  };
}

function remoteOk(plan: HistoricalMigrationPlan) {
  return async ({ key }: { key: string }) => {
    const file = plan.files.find((item) => item.r2_key === key);
    assert.ok(file, `unexpected remote key ${key}`);
    return {
      bucket: plan.bucket,
      key,
      sha256: file.sha256,
      size: file.size_bytes,
    };
  };
}

function seal(execution: HistoricalMigrationExecution): HistoricalMigrationExecution {
  execution.uploaded_sha256 = hashHistoricalMigrationUploads(execution.uploaded);
  execution.execution_sha256 = hashHistoricalMigrationExecution(execution);
  return execution;
}

async function registryFile(dir: string): Promise<string> {
  const entries = await readdir(dir);
  const name = entries.find(
    (entry) => entry.startsWith("stfc-migration-lifecycle-") && entry.endsWith(".json"),
  );
  assert.ok(name, "lifecycle registry was not published");
  return path.join(dir, name);
}

async function readRegistry(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(await registryFile(dir), "utf8")) as Record<string, unknown>;
}

async function writeRegistry(
  dir: string,
  execution: HistoricalMigrationExecution,
  state: Record<string, unknown>,
): Promise<void> {
  const current = await readRegistry(dir);
  await writeFile(
    await registryFile(dir),
    JSON.stringify({
      ...current,
      ...state,
      execution_sha256: execution.execution_sha256,
      execution,
    }),
    "utf8",
  );
}

async function uploadPlan(options: {
  root: string;
  sourceDir: string;
  plan: HistoricalMigrationPlan;
  lifecycleDir?: string;
}): Promise<HistoricalMigrationExecution> {
  return executeHistoricalMigrationUpload({
    plan: options.plan,
    authorization: auth(),
    lifecycleDir: options.lifecycleDir ?? path.join(options.root, "lifecycle"),
    registryBindingDir: path.join(options.root, "bindings"),
    config: configFor(options.root),
    onExecutionUpdate: async () => {},
    uploadImpl: uploadOk(options.plan),
  });
}

function captureStream(): { write: (chunk: string) => void; text: () => string } {
  let value = "";
  return {
    write: (chunk: string) => {
      value += chunk;
    },
    text: () => value,
  };
}

async function runDirect(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/migrate-historical-game-state.ts", ...args],
      {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH ?? "",
          PATHEXT: process.env.PATHEXT ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("historical migration coverage gaps", { concurrency: 1 }, () => {
  it("rejects empty buckets, non-directories, junctions, and non-blob inventory entries", async () => {
    await assert.rejects(
      buildHistoricalMigrationPlan({ sourceDir: "data/discord/game-state", bucket: "  " }),
      /non-empty string/,
    );
    const root = await makeRoot();
    try {
      const fileSource = path.join(root, "not-a-dir");
      await writeFile(fileSource, "nope", "utf8");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir: fileSource, bucket: "stfc-game-state" }),
        /not a real directory/,
      );
      const real = path.join(root, "real-source");
      await mkdir(path.join(real, "2026-06-02"), { recursive: true });
      await writeFile(path.join(real, "2026-06-02", "capture.png"), "png", "utf8");
      const linked = path.join(root, "linked-source");
      await symlink(real, linked, "junction");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir: linked, bucket: "stfc-game-state" }),
        /not a real directory/,
      );
      const nested = path.join(real, "2026-06-02", "nested-link");
      await symlink(path.join(real, "2026-06-02"), nested, "junction");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir: real, bucket: "stfc-game-state" }),
        /contains a symlink/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("inventories content types, skips reserved metadata, and rejects orphaned lineage", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        ".gitkeep": "",
        "2026-06-02/.git/HEAD": "ref: refs/heads/main\n",
        "2026-06-02/_verification-reservations.json": "{}",
        "2026-06-02/manifest.json": JSON.stringify({ version: 1, files: [] }),
        "2026-06-02/_index.json": JSON.stringify({ files: [] }),
        "2026-06-02/photo.jpg": "jpg",
        "2026-06-02/photo.jpeg": "jpeg",
        "2026-06-02/anim.gif": "gif",
        "2026-06-02/still.webp": "webp",
        "2026-06-02/clip.mp4": "mp4",
        "2026-06-02/clip.webm": "webm",
        "2026-06-02/blob.bin": "bin",
        "2026-06-02/notes.json": "{\"ok\":true}",
        "2026-06-02/typed.png": "typed",
        "2026-06-02/typed.png.lineage.json": JSON.stringify({ content_type: "image/custom" }),
        "2026-06-02/blank.png": "blank",
        "2026-06-02/blank.png.lineage.json": JSON.stringify({ content_type: "   " }),
        "2026-06-02/extra.lineage.json": "lineage-blob",
        "2026-06-02/extra.lineage.json.lineage.json": JSON.stringify({ content_type: "text/plain" }),
      });
      await writeFile(path.join(sourceDir, "loose.txt"), "outside-day", "utf8");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /invalid historical migration relative path: loose.txt/,
      );
      await rm(path.join(sourceDir, "loose.txt"));
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const types = new Map(plan.files.map((file) => [file.filename, file.content_type]));
      assert.equal(types.get("photo.jpg"), "image/jpeg");
      assert.equal(types.get("photo.jpeg"), "image/jpeg");
      assert.equal(types.get("anim.gif"), "image/gif");
      assert.equal(types.get("still.webp"), "image/webp");
      assert.equal(types.get("clip.mp4"), "video/mp4");
      assert.equal(types.get("clip.webm"), "video/webm");
      assert.equal(types.get("blob.bin"), "application/octet-stream");
      assert.equal(types.get("notes.json"), "application/json");
      assert.equal(types.get("typed.png"), "image/custom");
      assert.equal(types.get("blank.png"), "image/png");
      assert.equal(types.get("extra.lineage.json"), "text/plain");
      assert.ok(plan.files.every((file) => file.filename !== ".gitkeep"));
      assert.ok(plan.files.every((file) => !file.relative_path.includes("/.git/")));
      assert.deepEqual(
        plan.files.map((file) => file.relative_path),
        [...plan.files.map((file) => file.relative_path)].sort(),
      );

      await writeFile(path.join(sourceDir, "2026-06-02", "empty.png"), "", "utf8");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /blob is empty/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "empty.png"));
      await writeFile(
        path.join(sourceDir, "2026-06-02", "ghost.png.lineage.json"),
        "{}",
        "utf8",
      );
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /orphaned lineage metadata/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips lineage companions recorded by a sibling blob, manifest, or index", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/kept.png": "kept",
        "2026-06-02/kept.png.lineage.json": "{}",
        "2026-06-02/manifested.png.lineage.json": "{}",
        "2026-06-02/manifest.json": JSON.stringify({
          files: [{ r2_key: "2026-06-02/manifested.png" }],
        }),
        "2026-06-02/indexed.png.lineage.json": "{}",
        "2026-06-02/_index.json": JSON.stringify({
          files: [{ filename: "indexed.png" }],
        }),
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      assert.deepEqual(plan.files.map((file) => file.filename), ["kept.png"]);
      await mkdir(path.join(sourceDir, "2026-06-02", "dir-blob.png"));
      await writeFile(path.join(sourceDir, "2026-06-02", "dir-blob.png.lineage.json"), "{}", "utf8");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /orphaned lineage metadata is not a historical blob: 2026-06-02\/dir-blob.png.lineage.json/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "dir-blob.png"), { recursive: true, force: true });
      await rm(path.join(sourceDir, "2026-06-02", "dir-blob.png.lineage.json"));

      await writeFile(path.join(sourceDir, "2026-06-02", "manifest.json"), "[]", "utf8");
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /invalid JSON object/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"), { recursive: true, force: true });
      await mkdir(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /not a regular file|EISDIR|EPERM/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects every weakened or inconsistent migration plan field", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const file = plan.files[0]!;
      const cases: Array<{ plan: HistoricalMigrationPlan; message: RegExp }> = [
        { plan: { ...plan, version: 2 as 1 }, message: /unsupported migration plan version/ },
        { plan: { ...plan, bucket: " " }, message: /bucket is empty/ },
        {
          plan: { ...plan, files: [{ ...file, r2_key: "2026-06-02/other.png" }] },
          message: /does not match relative path/,
        },
        {
          plan: { ...plan, files: [{ ...file, filename: "other.png" }] },
          message: /filename does not match/,
        },
        {
          plan: { ...plan, files: [{ ...file, r2_bucket: "other-bucket" }] },
          message: /bucket mismatch/,
        },
        {
          plan: { ...plan, files: [{ ...file, size_bytes: 0 }] },
          message: /invalid size/,
        },
        {
          plan: { ...plan, files: [{ ...file, sha256: "abcd" }] },
          message: /invalid sha256/,
        },
        {
          plan: { ...plan, files: [{ ...file, content_type: " " }] },
          message: /invalid content type/,
        },
        {
          plan: { ...plan, files: [{ ...file }, { ...file }] },
          message: /duplicate migration R2 key/,
        },
        {
          plan: { ...plan, files: [{ ...file, relative_path: "2026-06-02\\capture.png", r2_key: "2026-06-02\\capture.png" }] },
          message: /invalid historical migration relative path/,
        },
        {
          plan: { ...plan, files: [{ ...file, relative_path: "/2026-06-02/capture.png", r2_key: "/2026-06-02/capture.png" }] },
          message: /invalid historical migration relative path/,
        },
        {
          plan: { ...plan, files: [{ ...file, relative_path: "2026-06-02/../capture.png", r2_key: "2026-06-02/../capture.png" }] },
          message: /invalid historical migration relative path/,
        },
      ];
      for (const item of cases) {
        assert.throws(() => verifyHistoricalMigrationPlan(item.plan), item.message);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves captured timestamps and rejects corrupt manifest, index, and lineage records", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/utc.png": "utc",
        "2026-06-02/manifest.json": JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            filename: "original-utc.png",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-06-02/utc.png",
            captured_at_utc: "2026-06-02T01:02:03Z",
            future: true,
          }],
        }),
        "2026-06-03/at.png": "at",
        "2026-06-03/manifest.json": JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            r2_bucket: "stfc-game-state",
            r2_key: "2026-06-03/at.png",
            captured_at: "2026-06-03T04:05:06Z",
            filename: 12,
          }],
        }),
        "2026-06-04/blank.png": "blank",
        "2026-06-04/manifest.json": JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            r2_bucket: "stfc-game-state",
            r2_key: "2026-06-04/blank.png",
            captured_at_utc: "   ",
          }],
        }),
        "2026-06-02/_index.json": JSON.stringify({
          files: [{ filename: "utc.png", r2_key: "other", r2_bucket: "stfc-game-state" }],
        }),
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const utc = JSON.parse(await readFile(path.join(sourceDir, "2026-06-02", "manifest.json"), "utf8")) as {
        files: Array<Record<string, unknown>>;
      };
      assert.equal(utc.files[0]?.["captured_at_utc"], "2026-06-02T01:02:03Z");
      assert.equal(utc.files[0]?.["filename"], "original-utc.png");
      const at = JSON.parse(await readFile(path.join(sourceDir, "2026-06-03", "manifest.json"), "utf8")) as {
        files: Array<Record<string, unknown>>;
      };
      assert.equal(at.files[0]?.["captured_at"], "2026-06-03T04:05:06Z");
      assert.equal(at.files[0]?.["filename"], "at.png");
      const blank = JSON.parse(await readFile(path.join(sourceDir, "2026-06-04", "manifest.json"), "utf8")) as {
        files: Array<Record<string, unknown>>;
      };
      assert.equal(blank.files[0]?.["captured_at_utc"], "2026-06-04T00:00:00Z");
      const index = JSON.parse(await readFile(path.join(sourceDir, "2026-06-02", "_index.json"), "utf8")) as {
        files: Array<Record<string, unknown>>;
      };
      assert.equal(index.files[0]?.["r2_key"], "2026-06-02/utc.png");

      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "other-bucket", files: [] }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /bucket mismatch in 2026-06-02\/manifest.json/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [null] }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /invalid manifest entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{ r2_key: "2026-06-02/utc.png" }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /missing r2_bucket/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            r2_bucket: "other-bucket",
            r2_key: "2026-06-02/utc.png",
          }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /bucket mismatch for existing manifest entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [] }),
        "utf8",
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({ files: [null] }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /invalid index entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({
          files: [{
            filename: "utc.png",
            r2_bucket: "other-bucket",
            r2_key: "2026-06-02/utc.png",
          }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /bucket mismatch for existing index entry/,
      );
      const utcFile = plan.files.find((file) => file.filename === "utc.png")!;
      await writeFile(
        path.join(sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({
          files: [{
            filename: "utc.png",
            r2_bucket: "stfc-game-state",
            r2_key: "2026-06-02/utc.png",
            size_bytes: utcFile.size_bytes + 1,
          }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /size mismatch for existing index entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "_index.json"),
        JSON.stringify({ files: [] }),
        "utf8",
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "utc.png.lineage.json"),
        JSON.stringify({ sha256: "f".repeat(64), content_type: "   " }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /sha256 mismatch for existing lineage entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "utc.png.lineage.json"),
        JSON.stringify({ size_bytes: 1, r2_bucket: "other-bucket" }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /size mismatch for existing lineage entry|bucket mismatch for existing lineage entry/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects manifest merge conflicts and invariant drift before any removal", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png-bytes" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const file = plan.files[0]!;
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            r2_bucket: "stfc-game-state",
            r2_key: file.r2_key,
            sha256: "a".repeat(64),
          }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /sha256 mismatch for existing manifest entry/,
      );
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [{
            r2_bucket: "stfc-game-state",
            r2_key: file.r2_key,
            size_bytes: file.size_bytes + 3,
          }],
        }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /size mismatch for existing manifest entry/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"), { force: true });
      await writeHistoricalMigrationManifests({
        sourceDir,
        plan: { ...plan, files: plan.files.map((item) => ({ ...item })) },
      });
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "changed", "utf8");
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /changed before migration/,
      );
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "png-bytes", "utf8");
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /manifest missing or invalid/,
      );
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const manifest = JSON.parse(await readFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        "utf8",
      )) as { files: Array<Record<string, unknown>> };
      manifest.files[0]!["sha256"] = "b".repeat(64);
      await writeFile(
        path.join(sourceDir, "2026-06-02", "manifest.json"),
        JSON.stringify(manifest),
        "utf8",
      );
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /manifest entry invariant failed/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      await rm(path.join(sourceDir, "2026-06-02", "_index.json"));
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /index missing or invalid/,
      );
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const index = JSON.parse(await readFile(
        path.join(sourceDir, "2026-06-02", "_index.json"),
        "utf8",
      )) as { files: Array<Record<string, unknown>> };
      index.files[0]!["r2_bucket"] = "other-bucket";
      await writeFile(path.join(sourceDir, "2026-06-02", "_index.json"), JSON.stringify(index), "utf8");
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /index entry invariant failed/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "_index.json"));
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      await writeFile(
        path.join(sourceDir, "2026-06-02", "capture.png.lineage.json"),
        JSON.stringify({ filename_original: 1 }),
        "utf8",
      );
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan }),
        /lineage invariant failed/,
      );
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan, requireBlobsRemoved: true }),
        /blob remains after migration/,
      );
      await rm(path.join(sourceDir, "2026-06-02", "capture.png"));
      await mkdir(path.join(sourceDir, "2026-06-02", "capture.png"));
      await assert.rejects(
        verifyHistoricalMigrationInvariants({ sourceDir, plan, requireBlobsRemoved: true }),
        /blob remains after migration/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("denies unauthorized uploads and rolls back a verified prefix when a later PUT fails", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/a.png": "alpha",
        "2026-06-02/b.png": "beta",
        "2026-06-02/c.png": "gamma",
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: fakeAuth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          uploadImpl: uploadOk(plan),
        }),
        /not owner-authorized/,
      );
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: undefined as unknown as (execution: HistoricalMigrationExecution) => Promise<void>,
          uploadImpl: uploadOk(plan),
        }),
        /durable journal writer/,
      );
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir,
          config: { ...configFor(root), bucket: "other-bucket" },
          onExecutionUpdate: async () => {},
          uploadImpl: uploadOk(plan),
        }),
        /bucket mismatch/,
      );
      await writeFile(path.join(sourceDir, "2026-06-02", "a.png"), "changed-alpha", "utf8");
      let puts = 0;
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir,
          registryBindingDir: path.join(root, "bindings"),
          config: configFor(root),
          onExecutionUpdate: async () => {},
          uploadImpl: async () => {
            puts += 1;
            return { bucket: plan.bucket, key: "unused", sha256: "", size: 1 };
          },
        }),
        /changed during migration/,
      );
      assert.equal(puts, 0);
      await writeFile(path.join(sourceDir, "2026-06-02", "a.png"), "alpha", "utf8");
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir: path.join(root, "lifecycle-location"),
          registryBindingDir: path.join(root, "bindings-location"),
          config: configFor(root),
          onExecutionUpdate: async () => {},
          uploadImpl: async ({ key, buffer }) => ({
            bucket: "other-bucket",
            key,
            sha256: plan.files.find((file) => file.r2_key === key)?.sha256 ?? "",
            size: buffer.length,
          }),
        }),
        /unexpected R2 upload location/,
      );

      const deleted: string[] = [];
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir: path.join(root, "lifecycle-cleanup"),
          registryBindingDir: path.join(root, "bindings-cleanup"),
          config: configFor(root),
          uploadImpl: async ({ key, buffer }) => {
            if (key.endsWith("c.png")) throw new Error("third put failed");
            const file = plan.files.find((item) => item.r2_key === key)!;
            return { bucket: plan.bucket, key, sha256: file.sha256, size: buffer.length };
          },
          deleteImpl: async ({ key }) => {
            deleted.push(key);
            return { bucket: plan.bucket, key, sha256: "", size: 0 };
          },
          onExecutionUpdate: async () => {},
        }),
        /third put failed/,
      );
      assert.deepEqual(deleted.sort(), ["2026-06-02/a.png", "2026-06-02/b.png"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a confirmed upload when cleanup journaling fails and refuses an undurable rejection marker", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/a.png": "alpha",
        "2026-06-02/b.png": "beta",
        "2026-06-02/c.png": "gamma",
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const journals: HistoricalMigrationExecution[] = [];
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir: path.join(root, "lifecycle-journal"),
          registryBindingDir: path.join(root, "bindings-journal"),
          config: configFor(root),
          uploadImpl: async ({ key, buffer }) => {
            if (key.endsWith("c.png")) throw "string put failure";
            const file = plan.files.find((item) => item.r2_key === key)!;
            return { bucket: plan.bucket, key, sha256: file.sha256, size: buffer.length };
          },
          deleteImpl: async ({ key }) => ({ bucket: plan.bucket, key, sha256: "", size: 0 }),
          onExecutionUpdate: async (execution) => {
            journals.push(structuredClone(execution));
            if (
              execution.attempted_r2_keys.includes("2026-06-02/c.png") &&
              execution.uploaded.length === 1
            ) {
              throw new Error("cleaned journal failed");
            }
          },
        }),
        /string put failure; confirmed-upload rollback cleanup failed: .*cleaned journal failed/,
      );
      assert.ok(journals.some((execution) => execution.uploaded.length === 2));

      const markerDir = path.join(root, "lifecycle-marker");
      await mkdir(markerDir, { recursive: true });
      const planSha = hashHistoricalMigrationPlan(plan);
      const markerName = `stfc-migration-rejected-${createHash("sha256").update(`${accountIdFor(root)}:${planSha}`).digest("hex")}.json`;
      await mkdir(path.join(markerDir, markerName));
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir: markerDir,
          registryBindingDir: path.join(root, "bindings-marker"),
          config: configFor(root),
          uploadImpl: async () => {
            throw new R2ExistingObjectError("pre-existing object");
          },
          deleteImpl: async ({ key }) => {
            throw new Error(`delete should not run for ${key}`);
          },
          onExecutionUpdate: async () => {},
        }),
        /cannot durably classify rejected R2 object/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects tampered execution records and reconciles only unresolved owned keys", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/a.png": "alpha",
        "2026-06-02/b.png": "beta",
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const execution = await uploadPlan({ root, sourceDir, plan });
      const base = structuredClone(execution);
      const invalid = (mutate: (next: HistoricalMigrationExecution) => void, message: RegExp) => {
        const next = structuredClone(base);
        mutate(next);
        assert.throws(() => validateHistoricalMigrationExecution(next), message);
      };
      invalid((next) => {
        next.version = 2 as 1;
      }, /unsupported migration execution version/);
      invalid((next) => {
        next.account_id = " ";
      }, /account id is empty/);
      invalid((next) => {
        next.lifecycle_registry_path = "relative.json";
      }, /registry path is invalid/);
      invalid((next) => {
        next.threshold_exceeded = "yes" as unknown as boolean;
      }, /threshold state is invalid/);
      invalid((next) => {
        next.rolled_back = "no" as unknown as boolean;
      }, /lifecycle state is invalid/);
      invalid((next) => {
        next.attempted_r2_keys = "a" as unknown as string[];
      }, /attempted key list is invalid/);
      invalid((next) => {
        next.cleanup_failures = "bad" as unknown as string[];
      }, /cleanup failure list is invalid/);
      invalid((next) => {
        next.unresolved_r2_keys = "bad" as unknown as string[];
      }, /unresolved key list is invalid/);
      invalid((next) => {
        next.rejected_r2_keys = "bad" as unknown as string[];
      }, /rejected key list is invalid/);
      invalid((next) => {
        next.apply_state = "bogus" as HistoricalMigrationExecution["apply_state"];
      }, /apply state is invalid/);
      invalid((next) => {
        next.backup_dir = 4 as unknown as string;
      }, /apply state is invalid/);
      invalid((next) => {
        next.plan = { ...next.plan, version: 9 as 1 };
        seal(next);
      }, /unsupported migration plan version/);
      invalid((next) => {
        next.lifecycle_registry_path = path.join(root, "other-registry.json");
        seal(next);
      }, /registry binding is invalid/);
      invalid((next) => {
        next.uploaded.push({ ...next.uploaded[0]! });
        seal(next);
      }, /extra uploaded records/);
      invalid((next) => {
        next.uploaded = [next.uploaded[0]!, next.uploaded[0]!];
        seal(next);
      }, /duplicate uploaded R2 key/);
      invalid((next) => {
        next.uploaded = [{ ...next.uploaded[0]!, r2_key: "2026-06-02/missing.png" }];
        seal(next);
      }, /does not match plan/);
      invalid((next) => {
        next.rejected_r2_keys = [next.uploaded[0]!.r2_key];
        seal(next);
      }, /rejected execution key is invalid/);

      const created = structuredClone(base);
      created.unresolved_r2_keys = ["2026-06-02/a.png"];
      created.uploaded = created.uploaded.filter((item) => item.r2_key !== "2026-06-02/a.png");
      seal(created);
      reconcileHistoricalMigrationExecution({
        execution: created,
        key: "2026-06-02/a.png",
        outcome: "created",
      });
      assert.deepEqual(
        created.uploaded.map((item) => item.r2_key),
        ["2026-06-02/a.png", "2026-06-02/b.png"],
      );
      assert.equal(created.execution_sha256, hashHistoricalMigrationExecution(created));

      const absent = structuredClone(base);
      absent.unresolved_r2_keys = ["2026-06-02/b.png"];
      seal(absent);
      reconcileHistoricalMigrationExecution({
        execution: absent,
        key: "2026-06-02/b.png",
        outcome: "absent",
      });
      assert.equal(absent.uploaded.some((item) => item.r2_key === "2026-06-02/b.png"), false);

      const unknown = structuredClone(base);
      unknown.unresolved_r2_keys = ["2026-06-02/missing.png"];
      seal(unknown);
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: unknown,
          key: "2026-06-02/missing.png",
          outcome: "created",
        }),
        /unknown migration R2 key/,
      );
      const applied = structuredClone(base);
      applied.repository_applied = true;
      applied.unresolved_r2_keys = ["2026-06-02/a.png"];
      seal(applied);
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: applied,
          key: "2026-06-02/a.png",
          outcome: "absent",
        }),
        /cannot reconcile an applied/,
      );
      assert.throws(
        () => reconcileHistoricalMigrationExecution({
          execution: structuredClone(base),
          key: "2026-06-02/a.png",
          outcome: "absent",
        }),
        /not an unresolved migration outcome/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses rollback unless the lifecycle and execution are both idle and unresolved-free", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const deleted: string[] = [];
      const deleteImpl = async ({ key }: { key: string }) => {
        deleted.push(key);
        return { bucket: plan.bucket, key, sha256: "", size: 0 };
      };
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: fakeAuth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /not owner-authorized/,
      );
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: undefined as unknown as (execution: HistoricalMigrationExecution) => Promise<void>,
          deleteImpl,
        }),
        /durable journal writer/,
      );

      const registry = await readRegistry(lifecycleDir);
      delete registry["execution"];
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /no authoritative execution record/,
      );

      const cases: Array<{ state: Record<string, unknown>; executionPatch?: Partial<HistoricalMigrationExecution>; message: RegExp }> = [
        { state: { apply_state: "restore-required" }, message: /recovery is in progress/ },
        { state: { apply_state: "initializing" }, message: /initialization is in progress/ },
        { state: { repository_applied: true }, message: /repository migration has been applied/ },
        { state: { apply_state: "applying" }, message: /application is in progress/ },
        { state: { rolled_back: true }, message: /already been rolled back/ },
      ];
      for (const item of cases) {
        await writeRegistry(lifecycleDir, execution, {
          apply_state: "idle",
          repository_applied: false,
          rolled_back: false,
          ...item.state,
        });
        await assert.rejects(
          rollbackHistoricalMigrationUpload({
            execution: structuredClone(execution),
            authorization: auth(),
            lifecycleDir,
            config: configFor(root),
            onExecutionUpdate: async () => {},
            deleteImpl,
          }),
          item.message,
        );
      }

      const unresolved = structuredClone(execution);
      unresolved.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(unresolved);
      await writeRegistry(lifecycleDir, unresolved, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(unresolved),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /unresolved R2 keys remain/,
      );
      await writeRegistry(lifecycleDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: { ...configFor(root), bucket: "other-bucket" },
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /bucket mismatch/,
      );
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: { ...configFor(root), accountId: "other-account" },
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /account mismatch/,
      );

      const already = structuredClone(execution);
      already.rolled_back = true;
      seal(already);
      await writeRegistry(lifecycleDir, already, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(already),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /already been rolled back/,
      );
      const applied = structuredClone(execution);
      applied.repository_applied = true;
      seal(applied);
      await writeRegistry(lifecycleDir, applied, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(applied),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /repository migration has been applied/,
      );
      const applying = structuredClone(execution);
      applying.apply_state = "applying";
      seal(applying);
      await writeRegistry(lifecycleDir, applying, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(applying),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl,
        }),
        /application is in progress/,
      );

      const done = structuredClone(execution);
      done.uploaded = [];
      done.rolled_back = true;
      done.apply_state = "idle";
      seal(done);
      await writeRegistry(lifecycleDir, done, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: true,
      });
      let published = 0;
      await rollbackHistoricalMigrationUpload({
        execution: structuredClone(done),
        authorization: auth(),
        lifecycleDir,
        config: configFor(root),
        onExecutionUpdate: async () => {
          published += 1;
        },
        deleteImpl,
      });
      assert.equal(published, 1);
      assert.deepEqual(deleted, []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restores an upload record when the post-delete rollback journal fails", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, {
        "2026-06-02/a.png": "alpha",
        "2026-06-02/b.png": "beta",
      });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      let deletes = 0;
      let journalFailed = false;
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          deleteImpl: async ({ key }) => {
            deletes += 1;
            return { bucket: plan.bucket, key, sha256: "", size: 0 };
          },
          onExecutionUpdate: async (current) => {
            if (!journalFailed && deletes > 0 && !current.uploaded.some((item) => item.r2_key.endsWith("a.png"))) {
              journalFailed = true;
              throw new Error("rollback journal failed");
            }
          },
        }),
        /R2 rollback delete failures: 2026-06-02\/a.png: rollback journal failed/,
      );
      assert.equal(deletes, 2);
      const recovered = (await readRegistry(lifecycleDir))["execution"] as HistoricalMigrationExecution;
      assert.ok(recovered.uploaded.some((item) => item.r2_key.endsWith("a.png")));
      assert.ok(recovered.cleanup_failures.some((failure) => failure.includes("rollback journal failed")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("denies repository apply for mismatched remote state, backup placement, and metadata", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const base = {
        sourceDir,
        plan,
        authorization: auth(),
        lifecycleDir,
        backupDir: path.join(root, "backup"),
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      };
      await assert.rejects(
        applyHistoricalMigrationRepository({ ...base, authorization: fakeAuth(), execution: structuredClone(execution) }),
        /not owner-authorized/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          onExecutionUpdate: undefined as unknown as (execution: HistoricalMigrationExecution) => Promise<void>,
        }),
        /durable journal writer/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          remoteConfig: { ...configFor(root), accountId: "other-account" },
        }),
        /account mismatch/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          remoteConfig: { ...configFor(root), bucket: "other-bucket" },
        }),
        /bucket mismatch/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          remoteVerifyImpl: async ({ key }) => ({
            bucket: plan.bucket,
            key,
            sha256: "c".repeat(64),
            size: plan.files[0]!.size_bytes,
          }),
        }),
        /remote object changed/,
      );
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          backupDir: process.cwd(),
        }),
        /inside the script worktree/,
      );
      await writeFile(path.join(root, ".git"), "gitdir: fake\n", "utf8");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          backupDir: path.join(root, "backup"),
        }),
        /inside the source worktree/,
      );
      await rm(path.join(root, ".git"));
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          backupDir: sourceDir,
        }),
        /inside the migration source worktree/,
      );

      const publicBackupParent = path.join(
        os.homedir(),
        ".stfc-test-migrations",
        `public-backup-${path.basename(root)}`,
      );
      const originalPlatform = process.platform;
      try {
        await mkdir(publicBackupParent, { recursive: true });
        await chmod(publicBackupParent, 0o755);
        if (originalPlatform !== "win32") {
          const publicInfo = await lstat(publicBackupParent);
          assert.notEqual(publicInfo.mode & 0o077, 0);
        }
        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        await assert.rejects(
          applyHistoricalMigrationRepository({
            ...base,
            execution: structuredClone(execution),
            backupDir: publicBackupParent,
          }),
          /owner-controlled private directory/,
        );
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
        await rm(publicBackupParent, { recursive: true, force: true });
      }

      await writeHistoricalMigrationManifests({ sourceDir, plan });
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await mkdir(path.join(root, "real-source-placeholder"));
      await symlink(path.join(root, "real-source-placeholder"), path.join(sourceDir, "2026-06-02", "manifest.json"), "junction");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          ...base,
          execution: structuredClone(execution),
          backupDir: path.join(os.homedir(), ".stfc-test-migrations", `backup-${path.basename(root)}`),
        }),
        /metadata is not a regular file/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns an already applied backup and refuses in-progress or rolled-back apply states", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = structuredClone(execution);
      applied.apply_state = "applied";
      applied.repository_applied = true;
      applied.backup_dir = path.join(root, "retained-backup");
      seal(applied);
      await writeRegistry(lifecycleDir, applied, {
        apply_state: "applied",
        repository_applied: true,
        rolled_back: false,
      });
      const result = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(applied),
        lifecycleDir,
        remoteConfig: configFor(root),
        remoteVerifyImpl: async () => {
          throw new Error("remote verify must not run for a finalized apply");
        },
        onExecutionUpdate: async () => {},
      });
      assert.equal(result.backupDir, applied.backup_dir);

      const missingBackup = structuredClone(applied);
      missingBackup.backup_dir = undefined;
      seal(missingBackup);
      await writeRegistry(lifecycleDir, missingBackup, {
        apply_state: "applied",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(missingBackup),
          lifecycleDir,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /no retained backup directory/,
      );

      const rolling = structuredClone(execution);
      rolling.apply_state = "rolling-back";
      seal(rolling);
      await writeRegistry(lifecycleDir, rolling, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(rolling),
          lifecycleDir,
          backupDir: path.join(root, "backup"),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /already in progress/,
      );
      const rolled = structuredClone(execution);
      rolled.rolled_back = true;
      seal(rolled);
      await writeRegistry(lifecycleDir, rolled, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(rolled),
          lifecycleDir,
          backupDir: path.join(root, "backup"),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /rolled-back/,
      );
      const markedApplied = structuredClone(execution);
      markedApplied.repository_applied = true;
      seal(markedApplied);
      await writeRegistry(lifecycleDir, markedApplied, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(markedApplied),
          lifecycleDir,
          backupDir: path.join(root, "backup"),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /already been applied/,
      );
      const incomplete = structuredClone(execution);
      incomplete.cleanup_failures = ["2026-06-02/capture.png: leftover"];
      seal(incomplete);
      await writeRegistry(lifecycleDir, incomplete, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(incomplete),
          lifecycleDir,
          backupDir: path.join(root, "backup"),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /incomplete or cleanup-failed/,
      );
      const registry = await readRegistry(lifecycleDir);
      registry["apply_state"] = "initializing";
      registry["execution_sha256"] = execution.execution_sha256;
      registry["execution"] = execution;
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(execution),
          lifecycleDir,
          backupDir: path.join(root, "backup"),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /upload initialization is incomplete|does not match the apply source/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records restore intent when a blob changes after the applying checkpoint", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(execution),
          lifecycleDir,
          backupDir: path.join(os.homedir(), ".stfc-test-migrations", `outside-${path.basename(root)}`),
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async (current) => {
            if (current.apply_state === "applying") {
              await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "tampered", "utf8");
            }
          },
        }),
        /changed before migration: 2026-06-02\/capture.png; automatic repository restore failed/,
      );
      const registry = await readRegistry(lifecycleDir);
      assert.equal(registry["apply_state"], "restore-required");
      assert.equal(await readFile(path.join(sourceDir, "2026-06-02", "capture.png"), "utf8"), "tampered");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(
        path.join(os.homedir(), ".stfc-test-migrations", `outside-${path.basename(root)}`),
        { recursive: true, force: true },
      );
    }
  });

  it("rejects restore when authorization, backup inventory, or destination blobs are unsafe", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(execution),
        lifecycleDir,
        backupDir: path.join(os.homedir(), ".stfc-test-migrations", `restore-${path.basename(root)}`),
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      const restoredExecution = structuredClone(execution);
      restoredExecution.backup_dir = applied.backupDir;
      restoredExecution.apply_state = "applied";
      restoredExecution.repository_applied = true;
      seal(restoredExecution);
      const registry = await readRegistry(lifecycleDir);
      registry["apply_state"] = "restore-required";
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");

      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: fakeAuth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /not owner-authorized/,
      );
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: undefined as unknown as (execution: HistoricalMigrationExecution) => Promise<void>,
        }),
        /durable journal writer/,
      );

      const backupFile = path.join(applied.backupDir, "historical-migration-backup.json");
      const originalBackup = await readFile(backupFile, "utf8");
      const record = JSON.parse(originalBackup) as Record<string, unknown>;
      const rewrite = async (value: unknown) => {
        await writeFile(backupFile, JSON.stringify(value), "utf8");
      };
      await rewrite([]);
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /backup record is invalid/,
      );
      await rewrite({ ...record, existing_metadata: "bad" });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /existing metadata is invalid/,
      );
      await rewrite({
        ...record,
        existing_metadata: ["2026-06-02/manifest.json", "2026-06-02/manifest.json"],
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /contains duplicates/,
      );
      await rewrite({ ...record, version: 2 });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /unsupported historical migration backup record version/,
      );
      await rewrite({ ...record, plan_sha256: "a".repeat(64) });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /backup plan does not match/,
      );
      await rewrite({ ...record, metadata_hashes: ["nope"] });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /metadata hashes are invalid/,
      );
      await rewrite({
        ...record,
        metadata_hashes: { ...record["metadata_hashes"] as Record<string, string>, "": "zz" },
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /metadata hash is invalid/,
      );
      const overlap = "2026-06-02/manifest.json";
      await rewrite({
        ...record,
        existing_metadata: [overlap],
        missing_metadata: [overlap],
        metadata_hashes: { [overlap]: "a".repeat(64) },
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /presence is contradictory|does not match the plan|hashes do not match/,
      );
      await writeFile(backupFile, originalBackup, "utf8");
      const snapshot = path.join(applied.backupDir, "metadata", "2026-06-02", "manifest.json");
      await writeFile(snapshot, JSON.stringify({ version: 2, files: [] }), "utf8");
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(restoredExecution),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /snapshot verification failed|destination changed/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(
        path.join(os.homedir(), ".stfc-test-migrations", `restore-${path.basename(root)}`),
        { recursive: true, force: true },
      );
    }
  });

  it("fails closed when a restore destination already exists and a missing snapshot is present", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const lifecycleDir = path.join(root, "lifecycle");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(execution),
        lifecycleDir,
        backupDir: path.join(os.homedir(), ".stfc-test-migrations", `blob-${path.basename(root)}`),
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "different", "utf8");
      const current = structuredClone(execution);
      current.backup_dir = applied.backupDir;
      current.apply_state = "restore-required";
      current.repository_applied = true;
      seal(current);
      await writeRegistry(lifecycleDir, current, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(current),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /restore destination changed after migration backup: 2026-06-02\/capture.png/,
      );
      assert.equal(await readFile(path.join(sourceDir, "2026-06-02", "capture.png"), "utf8"), "different");
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "png", "utf8");

      const backupFile = path.join(applied.backupDir, "historical-migration-backup.json");
      const record = JSON.parse(await readFile(backupFile, "utf8")) as {
        existing_metadata: string[];
        missing_metadata: string[];
        metadata_hashes: Record<string, string>;
      };
      const relative = "2026-06-02/manifest.json";
      record.missing_metadata = [...record.existing_metadata, ...record.missing_metadata];
      record.existing_metadata = [];
      record.metadata_hashes = {};
      await writeFile(backupFile, JSON.stringify({
        ...(JSON.parse(await readFile(backupFile, "utf8")) as Record<string, unknown>),
        existing_metadata: [],
        missing_metadata: record.missing_metadata,
        metadata_hashes: {},
      }), "utf8");
      assert.ok(relative);
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(current),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /unexpected historical migration backup snapshot|inventory does not match/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(
        path.join(os.homedir(), ".stfc-test-migrations", `blob-${path.basename(root)}`),
        { recursive: true, force: true },
      );
    }
  });

  it("refuses a second registry binding and invalid lifecycle or rejected-key records", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const bindings = path.join(root, "bindings");
      await uploadPlan({
        root,
        sourceDir,
        plan,
        lifecycleDir: path.join(root, "lifecycle-a"),
      });
      await assert.rejects(
        executeHistoricalMigrationUpload({
          plan,
          authorization: auth(),
          lifecycleDir: path.join(root, "lifecycle-b"),
          registryBindingDir: bindings,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          uploadImpl: uploadOk(plan),
        }),
        /already bound to a different lifecycle registry/,
      );

      const lifecycleDir = path.join(root, "lifecycle-a");
      const execution = JSON.parse(JSON.stringify((await readRegistry(lifecycleDir))["execution"])) as HistoricalMigrationExecution;
      const registry = await readRegistry(lifecycleDir);
      registry["apply_state"] = "not-a-state";
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl: async ({ key }) => ({ bucket: plan.bucket, key, sha256: "", size: 0 }),
        }),
        /lifecycle registry state is invalid/,
      );
      registry["apply_state"] = "idle";
      registry["execution_sha256"] = "a".repeat(64);
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution,
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl: async ({ key }) => ({ bucket: plan.bucket, key, sha256: "", size: 0 }),
        }),
        /execution revision is invalid/,
      );
      registry["execution_sha256"] = execution.execution_sha256;
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      const marker = `stfc-migration-rejected-${createHash("sha256").update(`${execution.account_id}:${execution.plan_sha256}`).digest("hex")}.json`;
      await writeFile(path.join(lifecycleDir, marker), JSON.stringify({ version: 2, keys: [1] }), "utf8");
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: structuredClone(execution),
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl: async ({ key }) => ({ bucket: plan.bucket, key, sha256: "", size: 0 }),
        }),
        /rejected-key registry is invalid/,
      );
      await writeFile(
        path.join(lifecycleDir, marker),
        JSON.stringify({ version: 1, keys: [execution.uploaded[0]!.r2_key] }),
        "utf8",
      );
      const adopted = structuredClone(execution);
      await assert.rejects(
        rollbackHistoricalMigrationUpload({
          execution: adopted,
          authorization: auth(),
          lifecycleDir,
          config: configFor(root),
          onExecutionUpdate: async () => {},
          deleteImpl: async ({ key }) => ({ bucket: plan.bucket, key, sha256: "", size: 0 }),
        }),
        /stale relative to its lifecycle registry/,
      );
      assert.deepEqual(adopted.rejected_r2_keys, [execution.uploaded[0]!.r2_key]);
      assert.equal(adopted.uploaded.length, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers stale locks and refuses locks still owned by a live process", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const outDir = path.join(root, "out");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir: outDir });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      execution.uploaded = [];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      const lockPath = `${executionPath}.lock`;
      await writeFile(lockPath, JSON.stringify({ version: 1, pid: process.pid }), "utf8");
      const stderr = captureStream();
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: [
            "--reconcile",
            "--owner-authorized",
            "--execution-file",
            executionPath,
            "--reconcile-key",
            plan.files[0]!.r2_key,
            "--reconcile-outcome",
            "created",
          ],
          env: ownerEnv,
          stdout: captureStream(),
          stderr,
        }),
        /already in progress/,
      );
      assert.equal(JSON.parse(await readFile(executionPath, "utf8")).uploaded.length, 0);

      await writeFile(lockPath, "{", "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /already in progress/,
      );
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(lockPath, old, old);
      const recovered = await runHistoricalMigrationCli({
        argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
        env: ownerEnv,
        stdout: captureStream(),
        stderr: captureStream(),
      });
      assert.equal(recovered, 0);

      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      await writeFile(lockPath, JSON.stringify({ version: 1, pid: 0 }), "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /already in progress/,
      );

      await writeFile(lockPath, JSON.stringify({ version: 1, pid: 2147483647 }), "utf8");
      const info = await lstat(lockPath);
      const guardPath = `${lockPath}.retire-${info.dev}-${info.ino}`;
      await writeFile(guardPath, JSON.stringify({ version: 1, pid: 2147483647 }), "utf8");
      const guarded = await runHistoricalMigrationCli({
        argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "created"],
        env: ownerEnv,
        stdout: captureStream(),
        stderr: captureStream(),
      });
      assert.equal(guarded, 0);
      assert.equal(JSON.parse(await readFile(executionPath, "utf8")).uploaded.length, 1);
      await assert.rejects(lstat(guardPath), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a stale guard and a non-file lock before mutation", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const outDir = path.join(root, "out");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir: outDir });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      const lockPath = `${executionPath}.lock`;
      await writeFile(lockPath, JSON.stringify({ pid: 2147483647 }), "utf8");
      const info = await lstat(lockPath);
      await writeFile(`${lockPath}.retire-${info.dev}-${info.ino}`, "{", "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /already in progress/,
      );
      await rm(lockPath);
      await mkdir(lockPath);
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /EISDIR|EPERM|EEXIST|already in progress/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("covers CLI parsing, empty upload resume, and credential denials without calling R2", async () => {
    const help = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--help"],
      stdout: help,
      stderr: captureStream(),
    }), 0);
    assert.match(help.text(), /Usage:/);
    const shortHelp = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["-h"],
      stdout: shortHelp,
      stderr: captureStream(),
    }), 0);
    assert.match(shortHelp.text(), /--restore-repo/);

    const unknown = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--nope"],
      stdout: captureStream(),
      stderr: unknown,
    }), 2);
    assert.match(unknown.text(), /Unknown argument/);
    const emptySource = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--source-dir", " "],
      stdout: captureStream(),
      stderr: emptySource,
    }), 2);
    assert.match(emptySource.text(), /--source-dir requires a path/);
    const emptyBucket = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--bucket", " "],
      stdout: captureStream(),
      stderr: emptyBucket,
    }), 2);
    assert.match(emptyBucket.text(), /--bucket requires a value/);
    const badOutcome = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--reconcile-outcome", "maybe"],
      stdout: captureStream(),
      stderr: badOutcome,
    }), 2);
    assert.match(badOutcome.text(), /created or absent/);
    const missingReconcile = captureStream();
    assert.equal(await runHistoricalMigrationCli({
      argv: ["--reconcile", "--owner-authorized"],
      env: ownerEnv,
      stdout: captureStream(),
      stderr: missingReconcile,
    }), 2);
    assert.match(missingReconcile.text(), /--reconcile requires/);

    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/.gitkeep": "" });
      const planned = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--source-dir", sourceDir],
        env: { STFC_GAME_STATE_R2_BUCKET: "env-bucket" },
        stdout: planned,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(planned.text()).bucket, "env-bucket");
      const explicit = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--source-dir", sourceDir, "--bucket", "explicit-bucket"],
        env: { STFC_GAME_STATE_R2_BUCKET: "env-bucket" },
        stdout: explicit,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(explicit.text()).bucket, "explicit-bucket");

      const outDir = path.join(root, "out");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /requires --out-dir/,
      );
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", outDir],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /requires Cloudflare account ID/,
      );
      const fileOut = path.join(root, "file-out");
      await writeFile(fileOut, "not-dir", "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", fileOut],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /real directory/,
      );
      const linkOut = path.join(root, "link-out");
      await symlink(root, linkOut, "junction");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", linkOut],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /real directory/,
      );
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", process.cwd()],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /must not overlap/,
      );

      const createdOut = path.join(root, "created-out");
      const uploaded = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: [
          "--upload",
          "--owner-authorized",
          "--threshold-exceeded",
          "--source-dir",
          sourceDir,
          "--out-dir",
          createdOut,
        ],
        env: {
          ...ownerEnv,
          STFC_GAME_STATE_MIGRATION_THRESHOLD_EXCEEDED: "1",
          CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
          CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
          CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
        },
        stdout: uploaded,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(uploaded.text()).uploaded, 0);
      const executionPath = path.join(createdOut, "historical-migration-execution.json");
      const first = JSON.parse(await readFile(executionPath, "utf8")) as HistoricalMigrationExecution;
      assert.equal(first.threshold_exceeded, true);
      const resumed = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", createdOut],
        env: {
          ...ownerEnv,
          CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
          CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
          CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
        },
        stdout: resumed,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(resumed.text()).uploaded, 0);

      const registry = await readRegistry(createdOut);
      registry["apply_state"] = "uploading";
      await writeFile(await registryFile(createdOut), JSON.stringify(registry), "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", createdOut],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /execution file already exists/,
      );
      await rm(executionPath);
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--upload", "--owner-authorized", "--source-dir", sourceDir, "--out-dir", createdOut],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /without its execution journal/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs reconcile, restore, apply, and rollback through the CLI without live R2 calls", async () => {
    const root = await makeRoot();
    const outside = path.join(os.homedir(), ".stfc-test-migrations", `cli-${path.basename(root)}`);
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const outDir = path.join(root, "out");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir: outDir });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      const reconciled = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "created"],
        env: ownerEnv,
        stdout: reconciled,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(reconciled.text()).outcome, "created");

      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--rollback", "--owner-authorized"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /requires --execution-file/,
      );
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--apply-repo", "--owner-authorized", "--source-dir", sourceDir, "--execution-file", executionPath],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /R2 verification requires Cloudflare/,
      );
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "changed", "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--apply-repo", "--owner-authorized", "--source-dir", sourceDir, "--execution-file", executionPath, "--backup-dir", outside],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /inventory differs/,
      );
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "png", "utf8");
      const otherSource = await writeTree(path.join(root, "other"), { "2026-06-02/capture.png": "png" });
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--apply-repo", "--owner-authorized", "--source-dir", otherSource, "--execution-file", executionPath],
          env: {
            ...ownerEnv,
            CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
            CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
            CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
          },
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /source inventory differs/,
      );

      const fresh = JSON.parse(await readFile(executionPath, "utf8")) as HistoricalMigrationExecution;
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(fresh),
        lifecycleDir: outDir,
        backupDir: outside,
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async (current) => {
          await writeFile(executionPath, JSON.stringify(current), "utf8");
        },
      });
      await rm(executionPath);
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--restore-repo", "--owner-authorized", "--source-dir", sourceDir, "--execution-file", executionPath],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /execution file not found/,
      );
      const appliedExecution = structuredClone(fresh);
      appliedExecution.backup_dir = applied.backupDir;
      appliedExecution.apply_state = "applied";
      appliedExecution.repository_applied = true;
      seal(appliedExecution);
      await writeFile(executionPath, JSON.stringify(appliedExecution), "utf8");
      const finalized = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--apply-repo", "--owner-authorized", "--source-dir", sourceDir, "--execution-file", executionPath],
        env: ownerEnv,
        stdout: finalized,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(finalized.text()).backup_dir, applied.backupDir);

      const registry = await readRegistry(outDir);
      registry["apply_state"] = "restore-required";
      await writeFile(await registryFile(outDir), JSON.stringify(registry), "utf8");
      const restored = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--restore-repo", "--owner-authorized", "--source-dir", sourceDir, "--execution-file", executionPath],
        env: ownerEnv,
        stdout: restored,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(restored.text()).restored, 1);
      assert.equal(await readFile(path.join(sourceDir, "2026-06-02", "capture.png"), "utf8"), "png");

      const idle = JSON.parse(await readFile(executionPath, "utf8")) as HistoricalMigrationExecution;
      idle.uploaded = [];
      idle.unresolved_r2_keys = [];
      idle.rolled_back = false;
      idle.repository_applied = false;
      idle.apply_state = "idle";
      seal(idle);
      await writeRegistry(outDir, idle, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await writeFile(executionPath, JSON.stringify(idle), "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--rollback", "--owner-authorized", "--execution-file", executionPath],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /R2 rollback requires Cloudflare/,
      );
      const rolled = captureStream();
      assert.equal(await runHistoricalMigrationCli({
        argv: ["--rollback", "--owner-authorized", "--execution-file", executionPath],
        env: {
          ...ownerEnv,
          CLOUDFLARE_ACCOUNT_ID: accountIdFor(root),
          CLOUDFLARE_R2_ACCESS_KEY_ID: "coverage-access",
          CLOUDFLARE_R2_SECRET_ACCESS_KEY: "coverage-secret",
        },
        stdout: rolled,
        stderr: captureStream(),
      }), 0);
      assert.equal(JSON.parse(rolled.text()).rolled_back, 0);
      assert.equal(JSON.parse(await readFile(executionPath, "utf8")).rolled_back, true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses non-Windows directory fsync on this host and covers direct-run exits", async () => {
    const root = await makeRoot();
    const originalPlatform = process.platform;
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      try {
        const linuxPlan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
        assert.equal(linuxPlan.files[0]?.sha256, plan.files[0]?.sha256);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      }
      failDirectorySyncInside(sourceDir);
      try {
        await assert.rejects(
          writeHistoricalMigrationManifests({ sourceDir, plan }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal("code" in error ? error.code : undefined, "EPERM");
            assert.match(error.message, /operation not permitted/);
            return true;
          },
        );
      } finally {
        setHistoricalDirectorySyncForTests(undefined);
      }
    } finally {
      setHistoricalDirectorySyncForTests(undefined);
      await rm(root, { recursive: true, force: true });
    }

    const help = await runDirect(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
    const invalid = await runDirect(["--nope"]);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /Unknown argument/);
    const denied = await runDirect(["--upload"]);
    assert.equal(denied.code, 1);
    assert.equal(denied.stderr.includes("coverage-secret"), false);
    if (process.platform === "win32") {
      assert.match(denied.stderr, /durable directory fsync/);
    } else {
      assert.doesNotMatch(denied.stderr, /durable directory fsync/);
      assert.match(
        denied.stderr,
        /historical migration mutation requires --owner-authorized and STFC_GAME_STATE_MIGRATION_OWNER_AUTHORIZED=1/,
      );
    }
  });

  it("covers remaining plan, restore, apply, and lock denials without live services", async () => {
    const orphanRoot = await makeRoot();
    try {
      const sourceDir = await writeTree(orphanRoot, {
        "2026-06-02/kept.png": "kept",
        "2026-06-02/orphan.png.lineage.json": "{}",
        "2026-06-02/manifest.json": JSON.stringify({ files: "not-an-array" }),
        "2026-06-02/_index.json": JSON.stringify({ files: "not-an-array" }),
      });
      await assert.rejects(
        buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" }),
        /orphaned lineage metadata/,
      );
    } finally {
      await rm(orphanRoot, { recursive: true, force: true });
    }

    const lineageRoot = await makeRoot();
    try {
      const sourceDir = await writeTree(lineageRoot, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeFile(
        path.join(sourceDir, "2026-06-02", "capture.png.lineage.json"),
        JSON.stringify({ r2_bucket: "other-bucket" }),
        "utf8",
      );
      await assert.rejects(
        writeHistoricalMigrationManifests({ sourceDir, plan }),
        /bucket mismatch for existing lineage entry/,
      );
    } finally {
      await rm(lineageRoot, { recursive: true, force: true });
    }

    const hashRoot = await makeRoot();
    try {
      const sourceDir = await writeTree(hashRoot, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const execution = await uploadPlan({ root: hashRoot, sourceDir, plan });
      const wrongPlan = structuredClone(execution);
      wrongPlan.plan_sha256 = "ab".repeat(32);
      wrongPlan.execution_sha256 = hashHistoricalMigrationExecution(wrongPlan);
      assert.throws(() => validateHistoricalMigrationExecution(wrongPlan), /plan hash mismatch/);
      const wrongUploads = structuredClone(execution);
      wrongUploads.uploaded_sha256 = "cd".repeat(32);
      wrongUploads.execution_sha256 = hashHistoricalMigrationExecution(wrongUploads);
      assert.throws(() => validateHistoricalMigrationExecution(wrongUploads), /uploaded records hash mismatch/);
    } finally {
      await rm(hashRoot, { recursive: true, force: true });
    }

    const root = await makeRoot();
    const outside = path.join(os.homedir(), ".stfc-test-migrations", `remain-${path.basename(root)}`);
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const lifecycleDir = path.join(root, "lifecycle");
      const uploaded = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const day = path.join(sourceDir, "2026-06-02");
      const moved = path.join(root, "moved-day");
      await rm(day, { recursive: true, force: true });
      await mkdir(moved);
      await symlink(moved, day, "junction");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(uploaded),
          lifecycleDir,
          backupDir: outside,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /day folder is not a real directory/,
      );
      await rm(day, { recursive: true, force: true });
      await mkdir(day, { recursive: true });
      await writeFile(path.join(day, "capture.png"), "png", "utf8");
      await writeHistoricalMigrationManifests({ sourceDir, plan });

      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(uploaded),
        lifecycleDir,
        backupDir: outside,
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      const ready = structuredClone(uploaded);
      ready.backup_dir = applied.backupDir;
      ready.apply_state = "applied";
      ready.repository_applied = true;
      seal(ready);
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "applied",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /cannot roll back R2 uploads after the repository migration has been applied/,
      );
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: true,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /already been rolled back/,
      );
      const otherPlan = structuredClone(plan);
      otherPlan.bucket = "other-bucket";
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan: otherPlan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /does not match the restore plan|bucket mismatch|invalid/,
      );
      const otherSource = await writeTree(path.join(root, "other"), { "2026-06-02/capture.png": "png" });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir: otherSource,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /source directory differs/,
      );
      const noBackup = structuredClone(ready);
      noBackup.backup_dir = undefined;
      seal(noBackup);
      await writeRegistry(lifecycleDir, noBackup, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(noBackup),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /no retained backup directory/,
      );
      const idle = structuredClone(ready);
      idle.apply_state = "idle";
      idle.repository_applied = false;
      seal(idle);
      await writeRegistry(lifecycleDir, idle, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(idle),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /not in a recoverable apply state/,
      );

      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      const backupFile = path.join(applied.backupDir, "historical-migration-backup.json");
      const originalBackup = await readFile(backupFile, "utf8");
      const record = JSON.parse(originalBackup) as Record<string, unknown>;
      await writeFile(backupFile, JSON.stringify({
        ...record,
        existing_metadata: [],
        missing_metadata: [],
        metadata_hashes: {},
      }), "utf8");
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /inventory does not match the plan/,
      );
      await writeFile(backupFile, JSON.stringify({
        ...record,
        metadata_hashes: {
          ...(record["metadata_hashes"] as Record<string, string>),
          "2026-06-02/extra.json": "e".repeat(64),
        },
      }), "utf8");
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /hashes do not match its inventory/,
      );
      await writeFile(backupFile, originalBackup, "utf8");
      await rm(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await mkdir(path.join(sourceDir, "2026-06-02", "manifest.json"));
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /not a regular file/,
      );

      const registry = await readRegistry(lifecycleDir);
      delete registry["execution"];
      delete registry["execution_sha256"];
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(uploaded),
          lifecycleDir,
          backupDir: outside,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /no authoritative execution record/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }

    const intentRoot = await makeRoot();
    const intentBackup = path.join(os.homedir(), ".stfc-test-migrations", `intent-${path.basename(intentRoot)}`);
    try {
      const sourceDir = await writeTree(intentRoot, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(intentRoot, "lifecycle");
      const execution = await uploadPlan({ root: intentRoot, sourceDir, plan, lifecycleDir });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(execution),
          lifecycleDir,
          backupDir: intentBackup,
          remoteConfig: configFor(intentRoot),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async (current) => {
            if (current.apply_state === "applying") {
              await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "tampered", "utf8");
            }
            if (current.apply_state === "restore-required") {
              throw new Error("restore intent journal failed");
            }
          },
        }),
        /unable to durably record restore intent: restore intent journal failed/,
      );
    } finally {
      await rm(intentRoot, { recursive: true, force: true });
      await rm(intentBackup, { recursive: true, force: true });
    }

    const lockRoot = await makeRoot();
    try {
      const sourceDir = await writeTree(lockRoot, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const outDir = path.join(lockRoot, "out");
      const execution = await uploadPlan({ root: lockRoot, sourceDir, plan, lifecycleDir: outDir });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      const lockPath = `${executionPath}.lock`;
      await writeFile(lockPath, JSON.stringify({ pid: 2147483647 }), "utf8");
      const info = await lstat(lockPath);
      await writeFile(`${lockPath}.retire-${info.dev}-${info.ino}`, JSON.stringify({ pid: 0 }), "utf8");
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /already in progress/,
      );
      await writeFile(`${lockPath}.retire-${info.dev}-${info.ino}`, JSON.stringify({ pid: 4 }), "utf8");
      const guarded = await runHistoricalMigrationCli({
        argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
        env: ownerEnv,
        stdout: captureStream(),
        stderr: captureStream(),
      }).catch((error: unknown) => error);
      if (guarded instanceof Error) {
        assert.match(guarded.message, /already in progress|EPERM|ESRCH/);
      } else {
        assert.equal(guarded, 0);
        const reconciled = JSON.parse(await readFile(executionPath, "utf8")) as HistoricalMigrationExecution;
        assert.equal(reconciled.unresolved_r2_keys.includes(plan.files[0]!.r2_key), false);
      }
    } finally {
      await rm(lockRoot, { recursive: true, force: true });
    }
  });

  it("fails closed when non-Windows directory fsync is required during restore", async () => {
    const root = await makeRoot();
    const outside = path.join(os.homedir(), ".stfc-test-migrations", `fsync-${path.basename(root)}`);
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const lifecycleDir = path.join(root, "lifecycle");
      const uploaded = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(uploaded),
        lifecycleDir,
        backupDir: outside,
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      const ready = structuredClone(uploaded);
      ready.backup_dir = applied.backupDir;
      ready.apply_state = "restore-required";
      ready.repository_applied = true;
      seal(ready);
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await writeFile(path.join(sourceDir, "2026-06-02", "capture.png"), "png", "utf8");
      failDirectorySyncInside(sourceDir);
      try {
        await assert.rejects(
          restoreHistoricalMigrationRepository({
            sourceDir,
            plan,
            execution: structuredClone(ready),
            authorization: auth(),
            lifecycleDir,
            onExecutionUpdate: async () => {},
          }),
          /historical migration repository restore failed: restore metadata 2026-06-02\/manifest\.json: operation not permitted/,
        );
        await rm(path.join(sourceDir, "2026-06-02", "capture.png"), { force: true });
        await assert.rejects(
          restoreHistoricalMigrationRepository({
            sourceDir,
            plan,
            execution: structuredClone(ready),
            authorization: auth(),
            lifecycleDir,
            onExecutionUpdate: async () => {},
          }),
          /historical migration repository restore failed: restore blob 2026-06-02\/capture\.png: operation not permitted/,
        );
      } finally {
        setHistoricalDirectorySyncForTests(undefined);
      }
    } finally {
      setHistoricalDirectorySyncForTests(undefined);
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("fails restore when a destination reappears or metadata cannot be rewritten", async () => {
    const root = await makeRoot();
    const outside = path.join(os.homedir(), ".stfc-test-migrations", `rewrite-${path.basename(root)}`);
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      await writeHistoricalMigrationManifests({ sourceDir, plan });
      const lifecycleDir = path.join(root, "lifecycle");
      const uploaded = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(uploaded),
        lifecycleDir,
        backupDir: outside,
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      const ready = structuredClone(uploaded);
      ready.backup_dir = applied.backupDir;
      ready.apply_state = "restore-required";
      ready.repository_applied = true;
      seal(ready);
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      const blob = path.join(sourceDir, "2026-06-02", "capture.png");
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {
            await writeFile(blob, "reappeared", "utf8");
          },
        }),
        /restore blob 2026-06-02\/capture.png/,
      );
      assert.equal(await readFile(blob, "utf8"), "reappeared");

      await rm(blob);
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {
            const manifest = path.join(sourceDir, "2026-06-02", "manifest.json");
            await rm(manifest, { force: true });
            await mkdir(manifest);
          },
        }),
        /restore metadata 2026-06-02\/manifest.json/,
      );

      const mismatched = structuredClone(plan);
      mismatched.files = plan.files.map((file) => ({ ...file, content_type: "image/custom" }));
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan: mismatched,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /does not match the restore plan/,
      );

      const sourceProbe = path.join(root, "source-probe");
      const probeSource = await writeTree(sourceProbe, { "2026-06-02/capture.png": "png" });
      const probePlan = await buildHistoricalMigrationPlan({ sourceDir: probeSource, bucket: "stfc-game-state" });
      const probeLifecycle = path.join(sourceProbe, "lifecycle");
      const probeExecution = await uploadPlan({
        root: sourceProbe,
        sourceDir: probeSource,
        plan: probePlan,
        lifecycleDir: probeLifecycle,
      });
      await rm(probeSource, { recursive: true, force: true });
      await writeFile(probeSource, "not-a-directory", "utf8");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir: probeSource,
          plan: probePlan,
          authorization: auth(),
          execution: structuredClone(probeExecution),
          lifecycleDir: probeLifecycle,
          backupDir: path.join(outside, "probe-backup"),
          remoteConfig: configFor(sourceProbe),
          remoteVerifyImpl: remoteOk(probePlan),
          onExecutionUpdate: async () => {},
        }),
        /not a real directory/,
      );

      const flagged = structuredClone(uploaded);
      flagged.repository_applied = false;
      flagged.apply_state = "idle";
      seal(flagged);
      await writeRegistry(lifecycleDir, flagged, {
        apply_state: "idle",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(flagged),
          lifecycleDir,
          backupDir: outside,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /already been applied/,
      );
      await writeRegistry(lifecycleDir, flagged, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: true,
      });
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(flagged),
          lifecycleDir,
          backupDir: outside,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /already been rolled back/,
      );
      const registry = await readRegistry(lifecycleDir);
      delete registry["execution_sha256"];
      await writeFile(await registryFile(lifecycleDir), JSON.stringify(registry), "utf8");
      await assert.rejects(
        applyHistoricalMigrationRepository({
          sourceDir,
          plan,
          authorization: auth(),
          execution: structuredClone(flagged),
          lifecycleDir,
          backupDir: outside,
          remoteConfig: configFor(root),
          remoteVerifyImpl: remoteOk(plan),
          onExecutionUpdate: async () => {},
        }),
        /execution revision is invalid/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a same-size backup blob whose hash no longer matches the plan", async () => {
    const root = await makeRoot();
    const outside = path.join(os.homedir(), ".stfc-test-migrations", `hash-${path.basename(root)}`);
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const lifecycleDir = path.join(root, "lifecycle");
      const uploaded = await uploadPlan({ root, sourceDir, plan, lifecycleDir });
      const applied = await applyHistoricalMigrationRepository({
        sourceDir,
        plan,
        authorization: auth(),
        execution: structuredClone(uploaded),
        lifecycleDir,
        backupDir: outside,
        remoteConfig: configFor(root),
        remoteVerifyImpl: remoteOk(plan),
        onExecutionUpdate: async () => {},
      });
      await writeFile(
        path.join(applied.backupDir, "blobs", "2026-06-02", "capture.png"),
        "xxx",
        "utf8",
      );
      const ready = structuredClone(uploaded);
      ready.backup_dir = applied.backupDir;
      ready.apply_state = "restore-required";
      ready.repository_applied = true;
      seal(ready);
      await writeRegistry(lifecycleDir, ready, {
        apply_state: "restore-required",
        repository_applied: true,
        rolled_back: false,
      });
      await assert.rejects(
        restoreHistoricalMigrationRepository({
          sourceDir,
          plan,
          execution: structuredClone(ready),
          authorization: auth(),
          lifecycleDir,
          onExecutionUpdate: async () => {},
        }),
        /file verification failed|restore blob preflight failed/,
      );
      await assert.rejects(
        readFile(path.join(sourceDir, "2026-06-02", "capture.png"), "utf8"),
        /ENOENT/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a lock guard that is not a readable file", async () => {
    const root = await makeRoot();
    try {
      const sourceDir = await writeTree(root, { "2026-06-02/capture.png": "png" });
      const plan = await buildHistoricalMigrationPlan({ sourceDir, bucket: "stfc-game-state" });
      const outDir = path.join(root, "out");
      const execution = await uploadPlan({ root, sourceDir, plan, lifecycleDir: outDir });
      execution.unresolved_r2_keys = [plan.files[0]!.r2_key];
      seal(execution);
      await writeRegistry(outDir, execution, {
        apply_state: "idle",
        repository_applied: false,
        rolled_back: false,
      });
      const executionPath = path.join(outDir, "historical-migration-execution.json");
      await writeFile(executionPath, JSON.stringify(execution), "utf8");
      const lockPath = `${executionPath}.lock`;
      await writeFile(lockPath, JSON.stringify({ pid: 2147483647 }), "utf8");
      const info = await lstat(lockPath);
      await mkdir(`${lockPath}.retire-${info.dev}-${info.ino}`);
      await assert.rejects(
        runHistoricalMigrationCli({
          argv: ["--reconcile", "--owner-authorized", "--execution-file", executionPath, "--reconcile-key", plan.files[0]!.r2_key, "--reconcile-outcome", "absent"],
          env: ownerEnv,
          stdout: captureStream(),
          stderr: captureStream(),
        }),
        /EISDIR|EPERM|EEXIST|already in progress/,
      );
      const unchanged = JSON.parse(await readFile(executionPath, "utf8")) as HistoricalMigrationExecution;
      assert.equal(unchanged.uploaded.length, execution.uploaded.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
