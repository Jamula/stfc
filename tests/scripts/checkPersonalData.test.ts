import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  classifyEmailMatches,
  isAgentHistoryPath,
  isNoreplyIdentity,
} from "../../scripts/check-personal-data.ts";

test("classifies agent-history paths without permitting nested variants", () => {
  assert.equal(isAgentHistoryPath(".squad/agents/tuvok/history.md"), true);
  assert.equal(isAgentHistoryPath(".squad/agents/tuvok/notes.md"), false);
  assert.equal(isAgentHistoryPath("docs/history.md"), false);
});

test("recognizes GitHub noreply identities and reserved email examples", () => {
  assert.equal(isNoreplyIdentity("41898282+github-actions[bot]@users.noreply.github.com"), true);
  assert.equal(isNoreplyIdentity("maintainer@users.noreply.github.com"), true);
  assert.equal(isNoreplyIdentity("maintainer@example.com"), false);

  const summary = classifyEmailMatches(
    "Examples: one@example.com two@example.invalid maintainer@private.example",
  );
  assert.equal(summary.reservedMatches, 2);
  assert.equal(summary.nonReservedMatches, 1);
  assert.equal(summary.distinctCandidates, 3);
});

test("working-tree personal-data guard passes the real repository", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const run = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--working-tree-only"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /no tracked agent-history paths/);
});

test("artifact hygiene rejects a staged agent-history path", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-personal-data-"));
  const filePath = path.join(tempRoot, ".squad", "agents", "example", "history.md");
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "private session history\n", "utf8");
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), filePath],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /PERSONAL_AGENT_HISTORY/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails closed when a reachable branch carries agent history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-public-ref-audit-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
    });
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot });
    execFileSync("git", ["commit", "--quiet", "-m", "test private state"], {
      cwd: tempRoot,
    });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8" },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Personal-data guard failed/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails closed when a reachable tag carries agent history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-public-tag-audit-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
    });
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot });
    execFileSync("git", ["commit", "--quiet", "-m", "test private state"], {
      cwd: tempRoot,
    });
    execFileSync("git", ["tag", "private-state-tag"], { cwd: tempRoot });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8" },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Personal-data guard failed/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit ignores an unresolvable stale ref", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-broken-ref-audit-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], {
      cwd: tempRoot,
    });
    const brokenRef = path.join(tempRoot, ".git", "refs", "remotes", "origin", "broken");
    mkdirSync(path.dirname(brokenRef), { recursive: true });
    writeFileSync(brokenRef, "1111111111111111111111111111111111111111\n", "utf8");

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8" },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
