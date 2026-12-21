import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { OUTPUT_DIR, SCHEMAS, generateTypes } from "../../scripts/lib/generate-contracts.ts";

const REPO = resolve(import.meta.dirname, "../..");

function runNode(args: string[], env: NodeJS.ProcessEnv = {}, cwd = REPO) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

describe("contract script entrypoints", () => {
  it("writes generated contract types without touching the checkout", async () => {
    const before = SCHEMAS.map((schema) => readFileSync(join(OUTPUT_DIR, schema.output), "utf8"));
    const result = runNode(["--import", "tsx", "--import", "./tests/scripts/contract-fs-preload.ts", "scripts/build-contracts.ts"]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /shared\/contracts\/ types are up to date/);
    const writes = [...result.stderr.matchAll(/CONTRACT_WRITE (\S+) ([a-f0-9]{64})/g)];
    assert.equal(writes.length, SCHEMAS.length);
    for (const schema of SCHEMAS) {
      const expected = createHash("sha256").update(await generateTypes(schema.file)).digest("hex");
      const match = writes.find((write) => write[1]?.endsWith(`/${schema.output}`));
      assert.ok(match, schema.output);
      assert.equal(match[2], expected);
      assert.match(result.stdout, new RegExp(schema.output));
    }
    const after = SCHEMAS.map((schema) => readFileSync(join(OUTPUT_DIR, schema.output), "utf8"));
    assert.deepEqual(after, before);
  });

  it("accepts committed contract types and fails when they are missing or stale", () => {
    const synced = runNode(["--import", "tsx", "scripts/ci/check-contracts-types.ts"]);
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);
    assert.match(synced.stdout, /All contract types are in sync/);

    const missing = runNode(
      ["--import", "tsx", "--import", "./tests/scripts/contract-fs-preload.ts", "scripts/ci/check-contracts-types.ts"],
      { CONTRACT_FS_MODE: "missing" },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /file missing/);
    assert.match(missing.stderr, /npm run build:contracts/);

    const mismatch = runNode(
      ["--import", "tsx", "--import", "./tests/scripts/contract-fs-preload.ts", "scripts/ci/check-contracts-types.ts"],
      { CONTRACT_FS_MODE: "mismatch" },
    );
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /OUT OF SYNC/);
  });
});

describe("pre-commit entrypoint", () => {
  it("runs hygiene, filename checks, and npm test through stubs", () => {
    const bin = mkdtempSync(join(REPO, "coverage-pwa-web-"));
    const log = join(bin, "npm-log.txt");
    try {
      writeFileSync(join(bin, "node.cmd"), "@echo off\r\nexit /b 0\r\n");
      writeFileSync(join(bin, "git.cmd"), "@echo off\r\n");
      writeFileSync(join(bin, "npm.cmd"), `@echo off\r\nif defined GIT_DIR (echo present> "${log}") else (echo absent> "${log}")\r\nexit /b 0\r\n`);
      const result = runNode(["--import", "tsx", "scripts/pre-commit.ts"], {
        PATH: `${bin};${process.env.PATH ?? ""}`,
        Path: `${bin};${process.env.Path ?? process.env.PATH ?? ""}`,
        GIT_DIR: "should-not-reach-npm",
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(readFileSync(log, "utf8").trim(), "absent");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("stops before npm test when the hygiene command fails", () => {
    const bin = mkdtempSync(join(REPO, "coverage-pwa-web-"));
    const log = join(bin, "npm-log.txt");
    try {
      writeFileSync(join(bin, "node.cmd"), "@echo off\r\nexit /b 3\r\n");
      writeFileSync(join(bin, "git.cmd"), "@echo off\r\n");
      writeFileSync(join(bin, "npm.cmd"), `@echo off\r\necho ran> "${log}"\r\nexit /b 0\r\n`);
      const result = runNode(["--import", "tsx", "scripts/pre-commit.ts"], {
        PATH: `${bin};${process.env.PATH ?? ""}`,
        Path: `${bin};${process.env.Path ?? process.env.PATH ?? ""}`,
      });
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(log), false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

