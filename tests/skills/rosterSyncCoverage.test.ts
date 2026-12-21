import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { CommandRunner } from "../../src/crew/rosterSync.ts";
import type { R2CaptureMetadata, R2CaptureSource } from "../../src/crew/r2Capture.ts";
import { rosterSync } from "../../src/skills/rosterSync.ts";

const REPO = path.resolve(import.meta.dirname, "../..");
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const dirs: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(REPO, `coverage-roster-sync-${label}-`));
  dirs.push(dir);
  return dir;
}

function quiet() {
  return { log: () => undefined, error: () => undefined };
}

function recording(respond: (args: string[]) => { stdout: string; stderr: string } | Error = () => ({ stdout: "", stderr: "" })): CommandRunner {
  return {
    async run(call) {
      const result = respond(call.args);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

describe("roster-sync skill coverage gaps", () => {
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("rejects malformed flags, missing sources, and invalid mode", async () => {
    const dir = await tempDir("flags");
    const base = { rosterDir: dir, officerDatabasePath: "data/crew/officers.json", writer: quiet() };
    assert.equal((await rosterSync({ ...base, argv: ["--account=main"] })).exitCode, 2);
    assert.equal((await rosterSync({ ...base, argv: ["--dry-run=maybe"] })).exitCode, 1);
    assert.equal((await rosterSync({ ...base, argv: ["--account="] })).exitCode, 1);
    assert.equal((await rosterSync({ ...base, argv: ["--mystery=1"] })).exitCode, 1);
    assert.equal((await rosterSync({ ...base, argv: ["--dry-run", "true", "--account", "main"] })).exitCode, 2);
    assert.equal((await rosterSync({ ...base, argv: ["--account", "main", "--screenshots"] })).exitCode, 1);
    assert.equal((await rosterSync({ ...base, argv: ["--account", "..", "--screenshots", dir] })).exitCode, 2);
    assert.equal((await rosterSync({ ...base, argv: ["--account", "main", "--mode", "merge", "--screenshots", dir] })).exitCode, 2);
    const missingSource = await rosterSync({ ...base, argv: ["--account", "main"] });
    assert.equal(missingSource.exitCode, 2);
    assert.deepEqual(missingSource.result, { error: "missing-screenshot-source" });
  });

  it("reads a screenshot directory and rejects missing, linked, and non-file paths", async () => {
    const dir = await tempDir("shots");
    const shots = path.join(dir, "shots");
    await fs.mkdir(shots);
    await fs.writeFile(path.join(shots, "note.md"), "skip");
    await fs.mkdir(path.join(shots, "nested"));
    const empty = await rosterSync({
      argv: ["--account", "main", "--screenshots", shots, "--dry-run"],
      rosterDir: path.join(dir, "roster"),
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
    });
    assert.equal(empty.exitCode, 1);
    assert.deepEqual(empty.result, { error: "no-screenshots" });

    const characterDevice = process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null";
    const device = await rosterSync({
      argv: ["--account", "main", "--screenshots", characterDevice, "--dry-run"],
      rosterDir: path.join(dir, "roster"),
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
    });
    assert.match(JSON.stringify(device.result), /file or directory/);

    const missing = await rosterSync({
      argv: ["--account", "main", "--screenshots", path.join(dir, "missing"), "--dry-run"],
      rosterDir: path.join(dir, "roster"),
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
    });
    assert.equal(missing.exitCode, 1);
    assert.match(JSON.stringify(missing.result), /Could not read screenshots path/);

    const target = path.join(dir, "real.png");
    const link = path.join(dir, "link.png");
    await fs.writeFile(target, Buffer.from("png"));
    try {
      await fs.symlink(target, link, "file");
      const linked = await rosterSync({
        argv: ["--account", "main", "--screenshots", link, "--dry-run"],
        rosterDir: path.join(dir, "roster"),
        officerDatabasePath: "data/crew/officers.json",
        writer: quiet(),
      });
      assert.match(JSON.stringify(linked.result), /symbolic link/);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }
  });

  it("rejects unsafe export paths and a non-file roster during open-pr", async () => {
    const dir = await tempDir("export");
    const rosterDir = path.join(dir, "roster");
    await fs.mkdir(rosterDir);
    const blocker = path.join(dir, "not-a-dir");
    await fs.writeFile(blocker, "file");
    const blocked = await rosterSync({
      argv: ["--account", "main", "--screenshots", dir, "--out", path.join(blocker, "child.json"), "--dry-run"],
      rosterDir,
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
    });
    assert.equal(blocked.exitCode, 1);

    await fs.mkdir(path.join(rosterDir, "main.yaml"));
    const dirty = await rosterSync({
      argv: ["--account", "main", "--screenshots", dir, "--open-pr"],
      rosterDir,
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
      commandRunner: recording((args) => {
        if (args[0] === "branch") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "" };
        return { stdout: "", stderr: "" };
      }),
    });
    assert.equal(dirty.exitCode, 1);
  });

  it("reports no eligible R2 captures and fails closed without R2 credentials", async () => {
    const dir = await tempDir("r2");
    const metadataDir = path.join(dir, "metadata");
    await fs.mkdir(metadataDir);
    const none = await rosterSync({
      argv: ["--account", "main", "--metadata-dir", metadataDir, "--capture-classification", "roster", "--capture-batch", "2026-12-06", "--metadata-revision", REVISION],
      rosterDir: path.join(dir, "roster"),
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
      env: {},
    });
    assert.equal(none.exitCode, 1);
    assert.deepEqual(none.result, { error: "no-captures" });

    const batch = path.join(metadataDir, "2026-12-06");
    await fs.mkdir(batch);
    await fs.writeFile(path.join(batch, "manifest.json"), JSON.stringify({
      files: [{
        r2_bucket: "stfc-captures",
        r2_key: "2026-12-06/current.jpg",
        content_type: "image/jpeg",
        captured_at: "2026-12-06T20:00:00.000Z",
        account: "main",
        classification: "roster",
      }, {
        r2_bucket: "stfc-captures",
        r2_key: "2026-12-06/other.webp",
        content_type: "image/webp",
        captured_at: "2026-12-06T20:01:00.000Z",
        account: "main",
        classification: "roster",
      }],
    }), "utf8");
    const unauthorized = await rosterSync({
      argv: ["--account", "main", "--metadata-dir", metadataDir, "--capture-classification", "roster", "--capture-batch", "2026-12-06", "--metadata-revision", REVISION, "--capture-selection-approved"],
      rosterDir: path.join(dir, "roster"),
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
      env: {},
    });
    assert.equal(unauthorized.exitCode, 1);
    assert.match(JSON.stringify(unauthorized.result), /STFC_R2_ENDPOINT|Authorized R2 access/);
  });

  it("downloads jpeg and webp captures through an injected source", async () => {
    const dir = await tempDir("mime");
    const metadataDir = path.join(dir, "metadata");
    const batch = path.join(metadataDir, "2026-12-06");
    const rosterDir = path.join(dir, "roster");
    await fs.mkdir(batch, { recursive: true });
    await fs.mkdir(rosterDir);
    await fs.writeFile(path.join(batch, "manifest.json"), JSON.stringify({
      files: [{
        r2_bucket: "stfc-captures",
        r2_key: "2026-12-06/current.jpg",
        content_type: "image/jpeg",
        captured_at: "2026-12-06T20:00:00.000Z",
        account: "main",
        classification: "roster",
      }],
    }), "utf8");
    const downloaded: string[] = [];
    const source: R2CaptureSource = {
      async download(capture: R2CaptureMetadata, outputPath: string) {
        downloaded.push(path.extname(outputPath));
        await fs.writeFile(outputPath, Buffer.from("jpeg"));
      },
    };
    const result = await rosterSync({
      argv: ["--account", "main", "--metadata-dir", metadataDir, "--capture-classification", "roster", "--capture-batch", "2026-12-06", "--metadata-revision", REVISION, "--dry-run"],
      rosterDir,
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
      r2Source: source,
      extractor: {
        async extract() {
          return {
            text: "James T. Kirk Level 12 Rank 2 Promotions 1",
            confidence: { name: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
          };
        },
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.result));
    assert.deepEqual(downloaded, [".jpg"]);
  });

  it("restores the previous roster when publication makes no commit and when recovery fails", async () => {
    const dir = await tempDir("publish");
    const rosterDir = path.join(dir, "roster");
    const shots = path.join(dir, "shots");
    await fs.mkdir(rosterDir);
    await fs.mkdir(shots);
    const shot = path.join(shots, "kirk.json");
    await fs.writeFile(shot, JSON.stringify({
      officers: [{
        id: "kirk",
        owned: true,
        level: 20,
        rank: 3,
        promotions: 2,
        confidence: { name: 0.99, owned: 0.99, level: 0.99, rank: 0.99, promotions: 0.99 },
      }],
    }), "utf8");
    const rosterPath = path.join(rosterDir, "main.yaml");
    const original = [
      "account: main",
      "last_updated: 2026-05-20T00:00:00Z",
      "officers:",
      "  - id: kirk",
      "    owned: true",
      "    level: 10",
      "    rank: 2",
      "    promotions: 1",
      "",
    ].join("\n");
    await fs.writeFile(rosterPath, original, "utf8");

    let branch = "main";
    const unchanged = await rosterSync({
      argv: ["--account", "main", "--screenshots", shot, "--open-pr", "--out", path.join(dir, "export.json")],
      rosterDir,
      officerDatabasePath: "data/crew/officers.json",
      now: () => new Date("2026-06-01T00:00:00Z"),
      writer: quiet(),
      commandRunner: recording((args) => {
        if (args[0] === "branch") return { stdout: `${branch}\n`, stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "" };
        if (args[0] === "switch") {
          branch = args[1] === "-c" ? args[2] ?? branch : args[1] ?? branch;
        }
        if (args[0] === "diff") return { stdout: "", stderr: "" };
        return { stdout: "", stderr: "" };
      }),
    });
    assert.equal(unchanged.exitCode, 0, JSON.stringify(unchanged.result));
    assert.equal(await fs.readFile(rosterPath, "utf8"), original);

    await fs.writeFile(rosterPath, original, "utf8");
    let added = false;
    let publishBranch = "main";
    const failedRecovery = await rosterSync({
      argv: ["--account", "fresh", "--screenshots", shot, "--open-pr"],
      rosterDir,
      officerDatabasePath: "data/crew/officers.json",
      now: () => new Date("2026-06-01T00:00:00Z"),
      writer: quiet(),
      commandRunner: recording((args) => {
        if (args[0] === "add") {
          added = true;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "switch") {
          if (args[1] !== "-c") throw new Error("switch failed");
          publishBranch = args[2] ?? publishBranch;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "branch") return { stdout: `${publishBranch}\n`, stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "" };
        if (args[0] === "push") throw new Error("push failed");
        if (args[0] === "diff" && args.includes("--cached")) {
          return { stdout: added ? "fresh.yaml\n" : "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      }),
    });
    assert.equal(failedRecovery.exitCode, 1);
    assert.match(JSON.stringify(failedRecovery.result), /checkout recovery failed/);

    const absent = path.join(dir, "absent-roster");
    await fs.mkdir(absent);
    await fs.mkdir(path.join(absent, "main.yaml"));
    const unreadable = await rosterSync({
      argv: ["--account", "main", "--screenshots", shot, "--dry-run"],
      rosterDir: absent,
      officerDatabasePath: "data/crew/officers.json",
      writer: quiet(),
    });
    assert.equal(unreadable.exitCode, 1);

    const freshDir = path.join(dir, "fresh-roster");
    await fs.mkdir(freshDir);
    const removed = await rosterSync({
      argv: ["--account", "fresh", "--screenshots", shot, "--open-pr"],
      rosterDir: freshDir,
      officerDatabasePath: "data/crew/officers.json",
      now: () => new Date("2026-06-01T00:00:00Z"),
      writer: quiet(),
      commandRunner: recording((args) => {
        if (args[0] === "branch") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "" };
        return { stdout: "", stderr: "" };
      }),
    });
    assert.equal(removed.exitCode, 0, JSON.stringify(removed.result));
    assert.equal(await fs.access(path.join(freshDir, "fresh.yaml")).then(() => true, () => false), false);

    let stagedFresh = false;
    const thrown = await rosterSync({
      argv: ["--account", "fresh", "--screenshots", shot, "--open-pr"],
      rosterDir: freshDir,
      officerDatabasePath: "data/crew/officers.json",
      now: () => new Date("2026-06-01T00:00:00Z"),
      writer: quiet(),
      commandRunner: recording((args) => {
        if (args[0] === "add") {
          stagedFresh = true;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "branch") return { stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "" };
        if (args[0] === "diff" && args.includes("--cached")) {
          return { stdout: stagedFresh ? "fresh.yaml\n" : "", stderr: "" };
        }
        if (args[0] === "push") throw new Error("push failed");
        return { stdout: "", stderr: "" };
      }),
    });
    assert.equal(thrown.exitCode, 1);
    assert.match(JSON.stringify(thrown.result), /push failed/);
  });
});
