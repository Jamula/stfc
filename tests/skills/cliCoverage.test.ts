import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dirname, "../..");
const SKILLS = [
  "run-all",
  "check-auth",
  "list-gifts",
  "claim-gifts",
  "redeem-codes",
  "discord-monitor",
  "reddit-discover",
  "roster",
  "optimize-crew",
  "progression",
  "bootstrap-roster",
  "roster-sync",
];

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "--import", "./tests/skills/cliCoveragePreload.ts", "src/cli.ts", ...args], {
    cwd: REPO,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

describe("cli coverage", () => {
  it("rejects a missing skill and an unknown skill", () => {
    const missing = runCli([]);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /Usage: stfc-gift-redeemer <skill>/);

    const unknown = runCli(["not-a-skill"]);
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /Unknown skill "not-a-skill"/);
  });

  it("dispatches every skill and returns the skill exit code", () => {
    for (const skill of SKILLS) {
      const result = runCli([skill], { CLI_COVERAGE_EXIT: "0" });
      assert.equal(result.status, 0, `${skill}: ${result.stderr || result.stdout}`);
    }
    const custom = runCli(["roster"], { CLI_COVERAGE_EXIT: "3" });
    assert.equal(custom.status, 3);
  });

  it("reports account configuration errors and summary write failures", async () => {
    const summaryPath = path.join(REPO, "coverage-cli-summary-missing", "summary.md");
    const configured = runCli(["run-all"], {
      CLI_COVERAGE_ACCOUNTS: "config-error",
      GITHUB_STEP_SUMMARY: summaryPath,
    });
    assert.equal(configured.status, 1, configured.stderr);
    assert.match(configured.stderr, /bad accounts config/);
    assert.match(configured.stderr, /could not write summary/);
    await fs.rm(path.join(REPO, "coverage-cli-summary-missing"), { recursive: true, force: true });
  });

  it("redacts uncaught skill failures and exits fatally on unexpected account loader errors", () => {
    const failed = runCli(["redeem-codes"], { CLI_COVERAGE_FAIL: "redeem-codes" });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /uncaught failure in skill "redeem-codes"/);

    const fatal = runCli(["check-auth"], { CLI_COVERAGE_ACCOUNTS: "boom" });
    assert.equal(fatal.status, 1, fatal.stderr);
    assert.match(fatal.stderr, /fatal:/);
    assert.match(fatal.stderr, /accounts exploded/);
  });
});
