import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  buildRosterSyncPrArgs,
  createAndPushRosterSyncBranch,
  createRosterSyncBranch,
  createSafeRosterSyncTimestamp,
  openRosterSyncDraftPr,
  renderRosterSyncPrBody,
  type CommandResult,
  type CommandRunner,
} from "../../src/crew/rosterSync.ts";
import { loadRoster, saveRoster } from "../../src/crew/roster.ts";
import type { R2CaptureSource } from "../../src/crew/r2Capture.ts";
import { rosterSync } from "../../src/skills/rosterSync.ts";

const TEST_METADATA_REVISION = "0123456789abcdef0123456789abcdef01234567";

type CommandCall = Parameters<CommandRunner["run"]>[0];

function recordingRunner(
  respond: (
    call: CommandCall,
    index: number,
  ) => CommandResult | Promise<CommandResult> = () => ({
    stdout: "",
    stderr: "",
  }),
): { runner: CommandRunner; calls: CommandCall[] } {
  const calls: CommandCall[] = [];
  return {
    calls,
    runner: {
      async run(call) {
        calls.push(call);
        return await respond(call, calls.length - 1);
      },
    },
  };
}

async function rosterSyncTestDirectory(label: string): Promise<string> {
  return fs.mkdtemp(path.join(process.cwd(), `.roster-sync-${label}-`));
}

function skillPublicationRunner(args: {
  rosterPath: string;
  branch?: string;
  originalRoster?: string;
  ghUrl?: string;
  failGh?: boolean;
  rosterStatus?: string;
}): { runner: CommandRunner; calls: CommandCall[] } {
  let branch = args.branch ?? "main";
  let stagedRoster = false;
  return recordingRunner(async (call) => {
    if (call.command === "gh") {
      if (args.failGh) throw new Error("gh authentication failed");
      return {
        stdout: `${args.ghUrl ?? "https://github.com/Jamula/stfc/pull/499"}\n`,
        stderr: "",
      };
    }
    if (call.args[0] === "branch" && call.args[1] === "--show-current") {
      return { stdout: `${branch}\n`, stderr: "" };
    }
    if (call.args[0] === "rev-parse") {
      return { stdout: "main-sha\n", stderr: "" };
    }
    if (call.args[0] === "diff" && call.args.includes("--cached")) {
      return {
        stdout: stagedRoster ? `${args.rosterPath}\n` : "",
        stderr: "",
      };
    }
    if (call.args[0] === "status") {
      return { stdout: args.rosterStatus ?? "", stderr: "" };
    }
    if (call.args[0] === "switch") {
      const previousBranch = branch;
      branch = call.args[1] === "-c" ? call.args[2] ?? "" : call.args[1] ?? "";
      if (
        branch === "main" &&
        previousBranch !== "main" &&
        args.originalRoster !== undefined
      ) {
        await fs.writeFile(args.rosterPath, args.originalRoster, "utf8");
      }
      return { stdout: "", stderr: "" };
    }
    if (call.args[0] === "add") {
      stagedRoster = true;
      return { stdout: "", stderr: "" };
    }
    if (call.args.includes("commit")) {
      stagedRoster = false;
      return { stdout: "", stderr: "" };
    }
    if (call.args[0] === "restore") {
      stagedRoster = false;
      if (args.originalRoster !== undefined) {
        await fs.writeFile(args.rosterPath, args.originalRoster, "utf8");
      }
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });
}

function parsedUrls(text: string): URL[] {
  return text
    .split(/\s+/)
    .filter((token) => URL.canParse(token))
    .map((token) => new URL(token));
}

function assertGitHubPullRequestUrl(value: string | undefined): void {
  assert.ok(value);
  const url = new URL(value);
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, "github.com");
  assert.equal(url.port, "");
  assert.equal(url.pathname, "/Jamula/stfc/pull/499");
}

describe("roster sync PR automation", () => {
  it("requires an explicit bounded R2 batch contract", async () => {
    const dir = await rosterSyncTestDirectory("r2-contract");
    try {
      const writer = {
        log: () => undefined,
        error: () => undefined,
      };
      const missingBatch = await rosterSync({
        argv: ["--account", "main", "--metadata-dir", dir],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer,
      });
      assert.equal(missingBatch.exitCode, 2);
      assert.deepEqual(missingBatch.result, { error: "missing-or-invalid-capture-contract" });

      const invalidDate = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          dir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-02-30",
          "--metadata-revision",
          TEST_METADATA_REVISION,
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer,
      });
      assert.equal(invalidDate.exitCode, 2);
      assert.deepEqual(invalidDate.result, { error: "missing-or-invalid-capture-contract" });

      const missingRevision = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          dir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer,
      });
      assert.equal(missingRevision.exitCode, 2);
      assert.deepEqual(missingRevision.result, { error: "missing-or-invalid-capture-contract" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects typoed boolean flag values instead of enabling them", async () => {
    const dir = await rosterSyncTestDirectory("invalid-boolean");
    try {
      for (const flag of [
        "--capture-selection-approved",
        "--complete-snapshot-approved",
        "--restore-history",
      ]) {
        const result = await rosterSync({
          argv: [
            "--account",
            "main",
            "--screenshots",
            path.join(dir, "screenshots"),
            flag,
            "flase",
            "--dry-run",
          ],
          rosterDir: path.join(dir, "roster"),
          officerDatabasePath: "data/crew/officers.json",
          writer: { log: () => undefined, error: () => undefined },
        });
        assert.equal(result.exitCode, 1);
        assert.match(
          JSON.stringify(result.result),
          new RegExp(`Expected ${flag}=true or ${flag}=false`),
        );
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("requires complete-snapshot approval for every overwrite source", async () => {
    const dir = await rosterSyncTestDirectory("complete-snapshot-approval");
    try {
      const common = [
        "--account",
        "main",
        "--mode",
        "overwrite",
        "--dry-run",
      ];
      const local = await rosterSync({
        argv: [
          ...common,
          "--screenshots",
          path.join(dir, "screenshots"),
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });
      const r2 = await rosterSync({
        argv: [
          ...common,
          "--metadata-dir",
          path.join(dir, "metadata"),
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });
      const restored = await rosterSync({
        argv: [
          ...common,
          "--metadata-dir",
          path.join(dir, "metadata"),
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--restore-history",
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });

      for (const result of [local, r2, restored]) {
        assert.equal(result.exitCode, 2);
        assert.deepEqual(
          result.result,
          { error: "missing-complete-snapshot-approval" },
        );
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown flags and unexpected positional arguments", async () => {
    const dir = await rosterSyncTestDirectory("unknown-flags");
    try {
      for (const tail of [
        ["--dru-run=true"],
        ["--dry-rnu"],
        ["unexpected"],
      ]) {
        const result = await rosterSync({
          argv: [
            "--account",
            "main",
            "--screenshots",
            path.join(dir, "screenshots"),
            ...tail,
          ],
          rosterDir: path.join(dir, "roster"),
          officerDatabasePath: "data/crew/officers.json",
          writer: { log: () => undefined, error: () => undefined },
        });
        assert.equal(result.exitCode, 1);
        assert.match(
          JSON.stringify(result.result),
          /Unknown roster-sync argument|Unexpected positional argument/,
        );
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("binds R2 provenance to metadata input and rejects mixed sources", async () => {
    const dir = await rosterSyncTestDirectory("capture-provenance");
    try {
      const mixed = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          path.join(dir, "screenshots"),
          "--metadata-dir",
          path.join(dir, "metadata"),
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--dry-run",
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });
      assert.equal(mixed.exitCode, 2);
      assert.deepEqual(mixed.result, { error: "ambiguous-screenshot-source" });

      const claimedLocalProvenance = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          path.join(dir, "screenshots"),
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--dry-run",
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });
      assert.equal(claimedLocalProvenance.exitCode, 2);
      assert.deepEqual(
        claimedLocalProvenance.result,
        { error: "invalid-local-capture-provenance" },
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("processes only the selected producer batch for the account", async () => {
    const dir = await rosterSyncTestDirectory("batch-selection");
    try {
      const rosterDir = path.join(dir, "roster");
      const metadataDir = path.join(dir, "metadata");
      await fs.mkdir(rosterDir, { recursive: true });
      const selectedBatch = path.join(metadataDir, "2026-12-06");
      const olderBatch = path.join(metadataDir, "2026-12-05");
      await fs.mkdir(selectedBatch, { recursive: true });
      await fs.mkdir(olderBatch, { recursive: true });
      for (const [directory, key] of [
        [selectedBatch, "2026-12-06/current.png"],
        [olderBatch, "2026-12-05/old.png"],
      ] as const) {
        await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({
          files: [{
            r2_bucket: "stfc-captures",
            r2_key: key,
            content_type: "image/png",
            captured_at: `${path.posix.dirname(key)}T20:00:00.000Z`,
            account: "main",
            classification: "roster",
          }],
        }), "utf8");
      }

      const downloaded: string[] = [];
      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--capture-selection-approved",
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
          "--dry-run",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T21:00:00Z"),
        r2Source: {
          async download(capture, outputPath) {
            downloaded.push(capture.object_key);
            await fs.writeFile(outputPath, Buffer.from([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]));
          },
        },
        extractor: {
          async extract({ bytes }) {
            assert.ok(bytes.length > 0);
            return {
              text: "James T. Kirk Level 45 Rank 4 Promotions 3",
              confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
            };
          },
        },
      });

      assert.equal(result.exitCode, 0);
      assert.deepEqual(downloaded, ["2026-12-06/current.png"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unlabeled producer captures unless the selection is approved", async () => {
    const dir = await rosterSyncTestDirectory("unapproved-producer-selection");
    try {
      const rosterDir = path.join(dir, "roster");
      const batchDir = path.join(dir, "metadata", "2026-12-06");
      await fs.mkdir(rosterDir, { recursive: true });
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-captures",
          r2_key: "2026-12-06/current.png",
          content_type: "image/png",
          captured_at: "2026-12-06T20:00:00.000Z",
        }],
      }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          path.join(dir, "metadata"),
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 1);
      assert.match(
        JSON.stringify(result.result),
        /explicit approved capture selection/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous unsupported media before complete-snapshot overwrite", async () => {
    const dir = await rosterSyncTestDirectory("unsupported-complete-snapshot");
    try {
      const rosterDir = path.join(dir, "roster");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-06");
      await fs.mkdir(rosterDir, { recursive: true });
      await fs.mkdir(batchDir, { recursive: true });
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-06/current.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:00:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-06/unlabeled.heic",
            content_type: "image/heic",
            captured_at: "2026-12-06T20:01:00.000Z",
          },
        ],
      }), "utf8");

      let downloadAttempted = false;
      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
          "--dry-run",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
        r2Source: {
          async download() {
            downloadAttempted = true;
          },
        },
      });

      assert.equal(result.exitCode, 1);
      assert.match(
        JSON.stringify(result.result),
        /Invalid capture metadata 'manifest\.json files\[1\]'/,
      );
      assert.equal(downloadAttempted, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale R2 replay unless restore-history is explicit", async () => {
    const dir = await rosterSyncTestDirectory("stale-capture");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-05");
      await fs.mkdir(batchDir, { recursive: true });
      await saveRoster({
        account: "main",
        last_updated: "2026-12-06T20:00:00.000Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-05/historical.png",
            content_type: "image/png",
            captured_at: "2026-12-05T20:00:00.250Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");

      const baseArgs = [
        "--account",
        "main",
        "--metadata-dir",
        metadataDir,
        "--capture-classification",
        "roster",
        "--capture-batch",
        "2026-12-05",
        "--metadata-revision",
        TEST_METADATA_REVISION,
        "--mode",
        "overwrite",
        "--complete-snapshot-approved",
      ];
      const r2Source: R2CaptureSource = {
        async download(_capture, outputPath) {
          await fs.writeFile(outputPath, Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          ]));
        },
      };
      const extractor = {
        async extract() {
          return {
            text: "James T. Kirk Level 40 Rank 3 Promotions 2",
            confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
          };
        },
      };

      const rejected = await rosterSync({
        argv: baseArgs,
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
        r2Source,
        extractor,
      });
      assert.equal(rejected.exitCode, 1);
      assert.match(
        JSON.stringify(rejected.result),
        /no capture at or after roster 'main'/,
      );

      const restored = await rosterSync({
        argv: [...baseArgs, "--restore-history"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-08T12:00:00Z"),
        writer: { log: () => undefined, error: () => undefined },
        r2Source,
        extractor,
      });
      assert.equal(restored.exitCode, 0);
      const roster = await loadRoster(rosterPath);
      assert.equal(roster.last_updated, "2026-12-05T20:00:00.250Z");
      assert.deepEqual(roster.officers, [{
        id: "kirk",
        owned: true,
        level: 40,
        rank: 3,
        promotions: 2,
      }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects overwrite when freshness filtering would create a partial snapshot", async () => {
    const dir = await rosterSyncTestDirectory("partial-overwrite");
    try {
      const rosterDir = path.join(dir, "roster");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-06");
      await fs.mkdir(batchDir, { recursive: true });
      await saveRoster({
        account: "main",
        last_updated: "2026-12-06T20:00:30.000Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }, {
          id: "spock",
          owned: true,
          level: 40,
          rank: 4,
          promotions: 3,
        }],
      }, path.join(rosterDir, "main.yaml"));
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-06/spock.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:00:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-06/kirk.png",
            content_type: "image/png",
            captured_at: "2026-12-06T20:01:00.000Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-06",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
          "--dry-run",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
        r2Source: {
          async download() {
            throw new Error("partial overwrite must fail before download");
          },
        },
      });
      assert.equal(result.exitCode, 1);
      assert.match(
        JSON.stringify(result.result),
        /freshness filtering would omit 1 capture/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("processes only new captures from an incremental manifest", async () => {
    const dir = await rosterSyncTestDirectory("incremental-r2");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-07");
      await fs.mkdir(batchDir, { recursive: true });
      await saveRoster({
        account: "main",
        last_updated: "2026-12-06T20:00:00.000Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-05/already-accepted.png",
            content_type: "image/png",
            captured_at: "2026-12-05T20:00:00.000Z",
            account: "main",
            classification: "roster",
          },
          {
            r2_bucket: "stfc-captures",
            r2_key: "2026-12-07/new.png",
            content_type: "image/png",
            captured_at: "2026-12-07T20:00:00.000Z",
            account: "main",
            classification: "roster",
          },
        ],
      }), "utf8");
      const downloaded: string[] = [];

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-07",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--mode",
          "diff",
          "--dry-run",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        r2Source: {
          async download(capture, outputPath) {
            downloaded.push(capture.object_key);
            await fs.writeFile(outputPath, Buffer.from([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]));
          },
        },
        extractor: {
          async extract({ captureRef }) {
            assert.equal(captureRef, "new.png");
            return {
              text: "James T. Kirk Level 46 Rank 4 Promotions 3",
              confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
            };
          },
        },
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 0);
      assert.deepEqual(downloaded, ["2026-12-07/new.png"]);
      assert.equal(
        (result.result as { extraction: { screenshotCount: number } })
          .extraction.screenshotCount,
        1,
      );
      assert.equal(
        (result.result as { spocksExport: { officers: Array<{ level: number }> } })
          .spocksExport.officers[0]?.level,
        46,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("treats an equal-freshness R2 manifest as a no-change retry", async () => {
    const dir = await rosterSyncTestDirectory("equal-freshness-r2");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-07");
      await fs.mkdir(batchDir, { recursive: true });
      await saveRoster({
        account: "main",
        last_updated: "2026-12-07T20:00:00.000Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      const before = await fs.readFile(rosterPath, "utf8");
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-captures",
          r2_key: "2026-12-07/already-accepted.png",
          content_type: "image/png",
          captured_at: "2026-12-07T20:00:00.000Z",
          account: "main",
          classification: "roster",
        }],
      }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-07",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        r2Source: {
          async download(_capture, outputPath) {
            await fs.writeFile(outputPath, Buffer.from([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]));
          },
        },
        extractor: {
          async extract() {
            return {
              text: "James T. Kirk Level 45 Rank 4 Promotions 3",
              confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
            };
          },
        },
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 0);
      assert.equal((result.result as { changed: boolean }).changed, false);
      assert.equal(await fs.readFile(rosterPath, "utf8"), before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("persists accepted R2 freshness through a timestamp-only PR", async () => {
    const dir = await rosterSyncTestDirectory("r2-timestamp-only");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const metadataDir = path.join(dir, "metadata");
      const batchDir = path.join(metadataDir, "2026-12-07");
      await fs.mkdir(batchDir, { recursive: true });
      await saveRoster({
        account: "main",
        last_updated: "2026-12-06T20:00:00.000Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      await fs.writeFile(path.join(batchDir, "manifest.json"), JSON.stringify({
        files: [{
          r2_bucket: "stfc-captures",
          r2_key: "2026-12-07/current.png",
          content_type: "image/png",
          captured_at: "2026-12-07T20:00:00.250Z",
          account: "main",
          classification: "roster",
        }],
      }), "utf8");
      const { runner, calls } = skillPublicationRunner({ rosterPath });

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--metadata-dir",
          metadataDir,
          "--capture-classification",
          "roster",
          "--capture-batch",
          "2026-12-07",
          "--metadata-revision",
          TEST_METADATA_REVISION,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
          "--open-pr",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-08T12:00:00Z"),
        writer: { log: () => undefined, error: () => undefined },
        commandRunner: runner,
        r2Source: {
          async download(_capture, outputPath) {
            await fs.writeFile(outputPath, Buffer.from([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            ]));
          },
        },
        extractor: {
          async extract() {
            return {
              text: "James T. Kirk Level 45 Rank 4 Promotions 3",
              confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
            };
          },
        },
      });

      assert.equal(result.exitCode, 0);
      assert.equal((result.result as { changed: boolean }).changed, true);
      assert.equal((result.result as { timestampOnly?: boolean }).timestampOnly, true);
      assert.equal(
        (result.result as { captureBatch?: string }).captureBatch,
        "2026-12-07",
      );
      assert.equal(
        (result.result as { metadataRevision?: string }).metadataRevision,
        TEST_METADATA_REVISION,
      );
      assert.equal(
        (await loadRoster(rosterPath)).last_updated,
        "2026-12-07T20:00:00.250Z",
      );
      assert.equal(calls.some((call) => call.args[0] === "add"), true);
      assert.equal(calls.some((call) => call.args.includes("commit")), true);
      assert.equal(calls.some((call) => call.command === "gh"), true);
      const ghCall = calls.find((call) => call.command === "gh");
      const prBody = ghCall?.args[ghCall.args.indexOf("--body") + 1] ?? "";
      assert.match(prBody, /Capture batch: `2026-12-07`/);
      assert.match(prBody, new RegExp(TEST_METADATA_REVISION));
      assertGitHubPullRequestUrl(
        (result.result as { pr?: { url?: string } }).pr?.url,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("creates a safe branch and timestamp", () => {
    const now = new Date("2026-12-06T20:38:36.045Z");
    assert.equal(createSafeRosterSyncTimestamp(now), "2026-12-06T20-38-36Z");
    assert.equal(
      createRosterSyncBranch("main", now),
      "roster-sync/main-2026-12-06T20-38-36Z",
    );
    assert.throws(
      () => createRosterSyncBranch("main..backup", now),
      /Invalid roster account/,
    );
  });

  it("rejects double-dot accounts before open-pr work starts", async () => {
    const dir = await rosterSyncTestDirectory("invalid-pr-account");
    try {
      const { runner, calls } = skillPublicationRunner({
        rosterPath: path.join(dir, "roster", "main..backup.yaml"),
      });

      const result = await rosterSync({
        argv: [
          "--account",
          "main..backup",
          "--screenshots",
          path.join(dir, "missing-capture.json"),
          "--open-pr",
        ],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        commandRunner: runner,
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 2);
      assert.deepEqual(result.result, { error: "missing-or-invalid-account" });
      assert.equal(calls.length, 0);
      await assert.rejects(fs.access(path.join(dir, "missing-capture.json")));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("fetches main, rejects a stale HEAD, and never creates a branch", async () => {
    const { runner, calls } = recordingRunner((call) => ({
      stdout:
        call.args[0] === "rev-parse"
          ? call.args.at(-1) === "HEAD"
            ? "head-sha\n"
            : "main-sha\n"
          : "",
      stderr: "",
    }));

    await assert.rejects(
      createAndPushRosterSyncBranch({
        account: "main",
        rosterPath: "data/crew/roster/main.yaml",
        now: new Date("2026-12-06T20:38:36Z"),
        runner,
      }),
      /HEAD does not match fetched origin\/main/,
    );
    assert.equal(calls.some((call) => call.args[0] === "switch"), false);
    assert.deepEqual(calls[0], {
      command: "git",
      args: [
        "fetch",
        "--no-tags",
        "origin",
        "refs/heads/main:refs/remotes/origin/main",
      ],
      cwd: process.cwd(),
    });
  });

  it("rejects a pre-staged index before staging the generated roster", async () => {
    const { runner, calls } = recordingRunner((call) => {
      if (call.args[0] === "rev-parse") return { stdout: "same-sha\n", stderr: "" };
      if (call.args[0] === "diff") {
        return { stdout: "docs/already-staged.md\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    await assert.rejects(
      createAndPushRosterSyncBranch({
        account: "main",
        rosterPath: "data/crew/roster/main.yaml",
        now: new Date("2026-12-06T20:38:36Z"),
        runner,
      }),
      /index contains staged changes/,
    );
    assert.equal(calls.some((call) => call.args[0] === "switch"), false);
    assert.equal(calls.some((call) => call.args[0] === "add"), false);
  });

  it("creates and pushes a roster-only branch through a recording runner", async () => {
    let diffCalls = 0;
    const { runner, calls } = recordingRunner((call) => {
      if (call.args[0] === "rev-parse") return { stdout: "same-sha\n", stderr: "" };
      if (call.args[0] === "diff") {
        diffCalls++;
        return {
          stdout: diffCalls === 1 ? "" : "data/crew/roster/main.yaml\n",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await createAndPushRosterSyncBranch({
      account: "main",
      rosterPath: "data/crew/roster/main.yaml",
      now: new Date("2026-12-06T20:38:36Z"),
      runner,
      cwd: "C:\\repo",
    });

    assert.deepEqual(result, {
      branch: "roster-sync/main-2026-12-06T20-38-36Z",
      changed: true,
    });
    assert.ok(
      calls.some((call) =>
        call.command === "git" &&
        call.args.join(" ") ===
          "switch -c roster-sync/main-2026-12-06T20-38-36Z"
      ),
    );
    assert.ok(
      calls.some((call) =>
        call.args.join(" ") === "add -- data/crew/roster/main.yaml"
      ),
    );
    assert.ok(
      calls.some((call) =>
        call.args.join(" ") ===
          "push --no-verify -u origin HEAD:roster-sync/main-2026-12-06T20-38-36Z"
      ),
    );
    assert.ok(calls.every((call) => call.cwd === "C:\\repo"));
  });

  it("does not commit or push when the staged roster diff is clean", async () => {
    const { runner, calls } = recordingRunner((call) => ({
      stdout: call.args[0] === "rev-parse" ? "same-sha\n" : "",
      stderr: "",
    }));

    const result = await createAndPushRosterSyncBranch({
      account: "main",
      rosterPath: "data/crew/roster/main.yaml",
      now: new Date("2026-12-06T20:38:36Z"),
      runner,
    });

    assert.equal(result.changed, false);
    assert.equal(calls.some((call) => call.args[0] === "add"), true);
    assert.equal(calls.some((call) => call.args.includes("commit")), false);
    assert.equal(calls.some((call) => call.args[0] === "push"), false);
  });

  it("renders the exact draft PR title inputs and never requests ready or merge", () => {
    const request = buildRosterSyncPrArgs({
      account: "main",
      branch: "roster-sync/main-2026-12-06T20-38-36Z",
      title: "Roster sync (main): 1 changes from 1 screenshots",
      body: "Human review required.",
    });
    assert.deepEqual(request.command, "gh");
    assert.ok(request.args.includes("--draft"));
    assert.ok(request.args.includes("main"));
    assert.doesNotMatch(request.args.join(" "), /--ready|--merge|merge-pull-request/i);
  });

  it("invokes draft PR creation and parses its URL", async () => {
    const { runner, calls } = recordingRunner(() => ({
      stdout: "https://github.com/Jamula/stfc/pull/499\n",
      stderr: "",
    }));

    const result = await openRosterSyncDraftPr({
      account: "main",
      branch: "roster-sync/main-2026-12-06T20-38-36Z",
      title: "Roster sync (main): 1 changes from 1 screenshots",
      body: "Human review required.",
      runner,
    });

    assertGitHubPullRequestUrl(result.url);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, "gh");
    assert.ok(calls[0]?.args.includes("--draft"));
  });

  it("publishes a changed roster through the skill with ordered Git and gh commands", async () => {
    const dir = await rosterSyncTestDirectory("skill-open-pr");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      await saveRoster({
        account: "main",
        last_updated: "2026-12-05T00:00:00Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 40,
          rank: 3,
          promotions: 2,
        }],
      }, rosterPath);
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "James T. Kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        }],
      }), "utf8");
      const { runner, calls } = skillPublicationRunner({ rosterPath });
      const logs: string[] = [];

      const result = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture, "--open-pr"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
        commandRunner: runner,
        writer: {
          log: (...parts) => logs.push(parts.join(" ")),
          error: () => undefined,
        },
      });

      assert.equal(result.exitCode, 0);
      const outcome = result.result as {
        pr?: { url?: string; branch?: string };
      };
      assertGitHubPullRequestUrl(outcome.pr?.url);
      assert.equal(
        outcome.pr?.branch,
        "roster-sync/main-2026-12-06T20-38-36Z",
      );
      const createIndex = calls.findIndex((call) =>
        call.args.join(" ") ===
          "switch -c roster-sync/main-2026-12-06T20-38-36Z"
      );
      const addIndex = calls.findIndex((call) => call.args[0] === "add");
      const commitIndex = calls.findIndex((call) => call.args.includes("commit"));
      const pushIndex = calls.findIndex((call) => call.args[0] === "push");
      const ghIndex = calls.findIndex((call) => call.command === "gh");
      assert.ok(createIndex >= 0);
      assert.ok(createIndex < addIndex);
      assert.ok(addIndex < commitIndex);
      assert.ok(commitIndex < pushIndex);
      assert.ok(pushIndex < ghIndex);
      assert.deepEqual(calls[ghIndex]?.args.slice(0, 2), ["pr", "create"]);
      assert.ok(calls[ghIndex]?.args.includes("--draft"));
      assert.ok(logs.some((line) => {
        const [url] = parsedUrls(line);
        return (
          url?.protocol === "https:" &&
          url.hostname === "github.com" &&
          url.pathname === "/Jamula/stfc/pull/499" &&
          line.includes("roster-sync/main-2026-12-06T20-38-36Z")
        );
      }));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a dirty roster before reading or overwriting it for publication", async () => {
    const dir = await rosterSyncTestDirectory("dirty-roster");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      await fs.mkdir(rosterDir, { recursive: true });
      const dirtyRoster = "not: a valid roster\n";
      await fs.writeFile(rosterPath, dirtyRoster, "utf8");
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "James T. Kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        }],
      }), "utf8");
      const { runner, calls } = skillPublicationRunner({
        rosterPath,
        rosterStatus: ` M ${rosterPath}\n`,
      });

      const result = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture, "--open-pr"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        commandRunner: runner,
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 1);
      assert.match(
        JSON.stringify(result.result),
        /existing roster worktree change/,
      );
      assert.equal(await fs.readFile(rosterPath, "utf8"), dirtyRoster);
      assert.equal(calls.some((call) => call.args[0] === "add"), false);
      assert.equal(calls.some((call) => call.command === "gh"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not create or open a PR when the skill has no roster changes", async () => {
    const dir = await rosterSyncTestDirectory("skill-no-change");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      await saveRoster({
        account: "main",
        last_updated: "2026-12-05T00:00:00Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "James T. Kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        }],
      }), "utf8");
      const { runner, calls } = skillPublicationRunner({ rosterPath });

      const result = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture, "--open-pr"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
        commandRunner: runner,
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 0);
      assert.deepEqual(
        (result.result as { changed: boolean }).changed,
        false,
      );
      assert.equal(calls.some((call) => call.args[0] === "switch"), false);
      assert.equal(calls.some((call) => call.args[0] === "add"), false);
      assert.equal(calls.some((call) => call.command === "gh"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("restores the main checkout after gh failure so skill publication can retry", async () => {
    const dir = await rosterSyncTestDirectory("skill-retry");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      await saveRoster({
        account: "main",
        last_updated: "2026-12-05T00:00:00Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 40,
          rank: 3,
          promotions: 2,
        }],
      }, rosterPath);
      const originalRoster = await fs.readFile(rosterPath, "utf8");
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "James T. Kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        }],
      }), "utf8");
      const failed = skillPublicationRunner({
        rosterPath,
        originalRoster,
        failGh: true,
      });

      const first = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture, "--open-pr"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
        commandRunner: failed.runner,
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(first.exitCode, 1);
      assert.match(
        JSON.stringify(first.result),
        /Could not open draft roster-sync PR/,
      );
      assert.equal(await fs.readFile(rosterPath, "utf8"), originalRoster);
      const ghIndex = failed.calls.findIndex((call) => call.command === "gh");
      const restoreIndex = failed.calls.findIndex((call) =>
        call.args[0] === "restore"
      );
      const recoverMainIndex = failed.calls.findIndex((call, index) =>
        index > restoreIndex &&
        call.args.join(" ") === "switch main"
      );
      assert.ok(ghIndex >= 0);
      assert.ok(restoreIndex > ghIndex);
      assert.ok(recoverMainIndex > restoreIndex);

      await saveRoster({
        account: "main",
        last_updated: "2026-12-06T20:38:36Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      const retried = skillPublicationRunner({
        rosterPath,
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        originalRoster,
      });
      const second = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture, "--open-pr"],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:37Z"),
        commandRunner: retried.runner,
        writer: { log: () => undefined, error: () => undefined },
      });
      assert.equal(second.exitCode, 0);
      assert.equal(
        retried.calls.some((call) => call.command === "gh"),
        true,
      );
      const recoverIndex = retried.calls.findIndex((call) =>
        call.args.join(" ") === "switch main"
      );
      const addIndex = retried.calls.findIndex((call) => call.args[0] === "add");
      assert.ok(recoverIndex >= 0);
      assert.ok(recoverIndex < addIndex);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("propagates Git and gh command failures with context", async () => {
    const gitRecording = recordingRunner(() => {
      throw new Error("git fetch failed");
    });
    await assert.rejects(
      createAndPushRosterSyncBranch({
        account: "main",
        rosterPath: "data/crew/roster/main.yaml",
        now: new Date("2026-12-06T20:38:36Z"),
        runner: gitRecording.runner,
      }),
      /git fetch failed/,
    );

    const ghRecording = recordingRunner(() => {
      throw new Error("gh authentication failed");
    });
    await assert.rejects(
      openRosterSyncDraftPr({
        account: "main",
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        title: "Roster sync",
        body: "Review",
        runner: ghRecording.runner,
      }),
      /Could not open draft roster-sync PR: gh authentication failed/,
    );
  });

  it("PR body includes diff, confidence, stable R2 refs, and no Discord CDN URL", () => {
    const body = renderRosterSyncPrBody({
      account: "main",
      diff: {
        changes: [
          {
            officer_id: "kirk",
            change: "changed",
            before: { id: "kirk", owned: true, level: 40, rank: 3, promotions: 2 },
            after: { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
            deltas: { level_delta: 5, rank_delta: 1, promotions_delta: 1 },
          },
        ],
      },
      screenshotCount: 1,
      captureRefs: [{
        captureId: "capture-001",
        stableRef: "r2:stfc-captures/game-state/2026-12-06/capture-001.png",
      }],
      captureBatch: "2026-12-06",
      metadataRevision: TEST_METADATA_REVISION,
      lowConfidenceFields: [{
        captureRef: "capture-001",
        officerName: "Kirk",
        officerId: "kirk",
        field: "level",
        confidence: 0.4,
      }],
      unmatchedNames: ["Unknown Officer"],
    });
    assert.match(body, /Kirk/);
    assert.match(body, /r2:stfc-captures\/game-state/);
    assert.match(body, /Capture batch: `2026-12-06`/);
    assert.match(
      body,
      /Operator-supplied metadata revision \(not verified by roster-sync\)/,
    );
    assert.match(body, new RegExp(TEST_METADATA_REVISION));
    assert.match(body, /draft-only/);
    const urls = parsedUrls(body);
    assert.equal(
      urls.some((url) =>
        url.hostname === "cdn.discordapp.com" ||
        url.hostname === "discord.com" && url.pathname.startsWith("/api/webhooks")
      ),
      false,
    );
  });

  it("rejects loose PR branches, unexpected repos, and unexpected bases", () => {
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-unexpected",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected branch/,
    );
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        repo: "other/repo",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected repository/,
    );
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        baseBranch: "develop",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected base/,
    );
  });

  it("bootstraps a missing account roster through an OCR fixture", async () => {
    const dir = await rosterSyncTestDirectory("new-account");
    try {
      const rosterDir = path.join(dir, "roster");
      await fs.mkdir(rosterDir, { recursive: true });
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          { name: "James T. Kirk", owned: true, level: 45, rank: 4, promotions: 3,
            confidence: { name: 0.99, level: 0.95, rank: 0.95, promotions: 0.95 } },
        ],
      }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "new-account",
          "--screenshots",
          fixture,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
      });
      assert.equal(result.exitCode, 0);
      const created = await loadRoster(path.join(rosterDir, "new-account.yaml"));
      assert.equal(created.account, "new-account");
      assert.equal(created.officers[0]?.owned, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports OCR warnings when the roster has no data changes", async () => {
    const dir = await rosterSyncTestDirectory("no-change-warnings");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      await saveRoster({
        account: "main",
        last_updated: "2026-12-05T00:00:00Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          {
            name: "James T. Kirk",
            owned: true,
            level: 45,
            rank: 4,
            promotions: 3,
            confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.4 },
          },
          {
            name: "Unknown Officer",
            owned: true,
            level: 10,
            rank: 1,
            promotions: 0,
          },
          {
            name: "Spock",
            owned: true,
            level: 45,
            confidence: {
              name: 0.99,
              level: 0.99,
            },
          },
        ],
      }), "utf8");
      const logs: string[] = [];

      const result = await rosterSync({
        argv: ["--account", "main", "--screenshots", fixture],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
        writer: {
          log: (...parts) => logs.push(parts.join(" ")),
          error: (...parts) => logs.push(parts.join(" ")),
        },
      });

      assert.equal(result.exitCode, 0);
      assert.match(logs.join("\n"), /WARNING unmatched OCR names: Unknown Officer/);
      assert.match(logs.join("\n"), /WARNING low-confidence OCR fields: 2/);
      assert.match(logs.join("\n"), /Spock promotions=0\.00/);
      assert.match(
        logs.join("\n"),
        /WARNING low-confidence OCR field: James T\. Kirk promotions=0\.40 \(capture: capture\.json\)/,
      );
      assert.match(logs.join("\n"), /WARNING incomplete OCR officer cards: 1/);
      assert.match(
        logs.join("\n"),
        /WARNING incomplete OCR officer card: Spock missing rank \(capture: capture\.json\)/,
      );
      assert.match(logs.join("\n"), /found no changes/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("logs extraction diagnostics before a merge failure", async () => {
    const dir = await rosterSyncTestDirectory("diagnostics-before-merge");
    try {
      const rosterDir = path.join(dir, "roster");
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          {
            name: "James T. Kirk",
            owned: true,
            level: 45,
            rank: 4,
            promotions: 3,
            confidence: {
              name: 0.4,
              level: 0.4,
              rank: 0.4,
              promotions: 0.4,
            },
          },
          {
            name: "Unknown Officer",
            owned: true,
            level: 10,
            rank: 1,
            promotions: 0,
          },
        ],
      }), "utf8");
      const logs: string[] = [];

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          fixture,
          "--mode",
          "overwrite",
          "--complete-snapshot-approved",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: {
          log: (...parts) => logs.push(parts.join(" ")),
          error: (...parts) => logs.push(parts.join(" ")),
        },
      });

      assert.equal(result.exitCode, 1);
      assert.match(
        JSON.stringify(result.result),
        /Refusing overwrite: OCR contains unmatched officer cards/,
      );
      assert.match(logs.join("\n"), /WARNING unmatched OCR names: Unknown Officer/);
      assert.match(logs.join("\n"), /WARNING low-confidence OCR fields: \d+/);
      assert.match(
        logs.join("\n"),
        /WARNING low-confidence OCR field: James T\. Kirk name=0\.40 \(capture: capture\.json\)/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("writes the spocks.club export on a no-change roster sync", async () => {
    const dir = await rosterSyncTestDirectory("spocks-export");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const exportPath = path.join(dir, "exports", "spocks-club.json");
      await saveRoster({
        account: "main",
        last_updated: "2026-12-05T00:00:00Z",
        officers: [{
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        }],
      }, rosterPath);
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "James T. Kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
          confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
        }],
      }), "utf8");
      const logs: string[] = [];

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          fixture,
          "--dry-run",
          "--out",
          exportPath,
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
        writer: {
          log: (...parts) => logs.push(parts.join(" ")),
          error: (...parts) => logs.push(parts.join(" ")),
        },
      });

      assert.equal(result.exitCode, 0);
      const exported = JSON.parse(await fs.readFile(exportPath, "utf8")) as {
        officers: Array<{ name: string }>;
      };
      assert.equal(exported.officers.length, 1);
      assert.equal(exported.officers[0]?.name, "James T. Kirk");
      assert.ok(logs.some((line) => line.includes(`to ${exportPath}`)));
      assert.equal(
        (result.result as { outFile?: string }).outFile,
        exportPath,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to write the export over the roster YAML", async () => {
    const dir = await rosterSyncTestDirectory("export-roster-collision");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({ officers: [] }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          fixture,
          "--out",
          rosterPath,
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 2);
      assert.deepEqual(result.result, { error: "invalid-export-output" });
      await assert.rejects(fs.access(rosterPath));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a hard-link export alias for the roster YAML during dry-run", async (t) => {
    const dir = await rosterSyncTestDirectory("export-hardlink-collision");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const exportPath = path.join(dir, "export-alias.json");
      const fixture = path.join(dir, "capture.json");
      await fs.mkdir(rosterDir, { recursive: true });
      const rosterContents =
        "account: main\nlast_updated: 2026-12-05T00:00:00Z\nofficers: []\n";
      await fs.writeFile(rosterPath, rosterContents, "utf8");
      await fs.writeFile(fixture, JSON.stringify({ officers: [] }), "utf8");
      try {
        await fs.link(rosterPath, exportPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (["EPERM", "EACCES", "ENOTSUP", "EXDEV"].includes(String(code))) {
          t.skip(`hard links unavailable: ${code}`);
          return;
        }
        throw err;
      }

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          fixture,
          "--dry-run",
          "--out",
          exportPath,
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 2);
      assert.deepEqual(result.result, { error: "invalid-export-output" });
      assert.equal(await fs.readFile(rosterPath, "utf8"), rosterContents);
      assert.equal(await fs.readFile(exportPath, "utf8"), rosterContents);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a Windows case-variant export path for the roster YAML", async (t) => {
    if (process.platform !== "win32") {
      t.skip("Windows case-insensitive path regression");
      return;
    }
    const dir = await rosterSyncTestDirectory("export-case-collision");
    try {
      const rosterDir = path.join(dir, "roster");
      const fixture = path.join(dir, "capture.json");
      const rosterPathCaseVariant = path.join(
        rosterDir,
        "MAIN.YAML",
      );
      await fs.writeFile(fixture, JSON.stringify({ officers: [] }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "main",
          "--screenshots",
          fixture,
          "--out",
          rosterPathCaseVariant,
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        writer: { log: () => undefined, error: () => undefined },
      });

      assert.equal(result.exitCode, 2);
      assert.deepEqual(result.result, { error: "invalid-export-output" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects direct and parent symlink aliases for roster export paths", async (t) => {
    const dir = await rosterSyncTestDirectory("export-symlink-collision");
    try {
      const rosterDir = path.join(dir, "roster");
      const rosterPath = path.join(rosterDir, "main.yaml");
      const fixture = path.join(dir, "capture.json");
      await fs.mkdir(rosterDir, { recursive: true });
      await fs.writeFile(rosterPath, "account: main\nlast_updated: 2026-01-01T00:00:00Z\nofficers: []\n", "utf8");
      await fs.writeFile(fixture, JSON.stringify({ officers: [] }), "utf8");

      const directAlias = path.join(dir, "direct-export.json");
      const parentAlias = path.join(dir, "roster-alias");
      const exportAliases: string[] = [];
      try {
        await fs.symlink(rosterDir, parentAlias, "junction");
        exportAliases.push(path.join(parentAlias, "main.yaml"));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!["EPERM", "EACCES", "UNKNOWN"].includes(String(code))) throw err;
      }
      try {
        await fs.symlink(rosterPath, directAlias, "file");
        exportAliases.push(directAlias);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!["EPERM", "EACCES", "UNKNOWN"].includes(String(code))) throw err;
      }

      if (exportAliases.length === 0) {
        t.skip("symlink unavailable");
        return;
      }
      for (const exportPath of exportAliases) {
        const result = await rosterSync({
          argv: [
            "--account",
            "main",
            "--screenshots",
            fixture,
            "--out",
            exportPath,
          ],
          rosterDir,
          officerDatabasePath: "data/crew/officers.json",
          writer: { log: () => undefined, error: () => undefined },
        });
        assert.equal(result.exitCode, 2);
        assert.deepEqual(result.result, { error: "invalid-export-output" });
      }
      assert.match(await fs.readFile(rosterPath, "utf8"), /account: main/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
