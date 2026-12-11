import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  classifyEmailMatches,
  scanReachablePayloadSummary,
  isAgentHistoryPath,
  isNoreplyIdentity,
  getReachableAgentHistoryRefs,
} from "../../scripts/check-personal-data.ts";

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return env;
}

test("classifies agent-history paths without permitting nested variants", () => {
  assert.equal(isAgentHistoryPath(".squad/agents/tuvok/history.md"), true);
  assert.equal(isAgentHistoryPath("agents/tuvok/history.md"), true);
  assert.equal(isAgentHistoryPath(".squad/agents/tuvok/notes.md"), false);
  assert.equal(isAgentHistoryPath("docs/history.md"), false);
});

test("recognizes GitHub noreply identities and reserved email examples", () => {
  assert.equal(isNoreplyIdentity("41898282+github-actions[bot]@users.noreply.github.com"), true);
  assert.equal(isNoreplyIdentity("maintainer@users.noreply.github.com"), true);
  assert.equal(isNoreplyIdentity("noreply@github.com"), true);
  assert.equal(isNoreplyIdentity("noreply@private.example"), false);
  assert.equal(isNoreplyIdentity("maintainer@example.com"), false);

  const summary = classifyEmailMatches(
    "Examples: one@example.com two@example.invalid maintainer@private.example",
  );
  assert.equal(summary.reservedMatches, 2);
  assert.equal(summary.nonReservedMatches, 1);
  assert.equal(summary.distinctCandidates, 3);
});

test("artifact hygiene detects fine-grained GitHub token shaped values", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-fine-grained-token-"));
  const filePath = path.join(tempRoot, "docs-capture.md");
  try {
    writeFileSync(filePath, `github_pat_${"A".repeat(20)}\n`, "utf8");
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), filePath],
      { cwd: repoRoot, encoding: "utf8", env: isolatedGitEnv() },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /GITHUB_TOKEN/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("working-tree personal-data guard passes the real repository", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const run = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--working-tree-only"],
    { cwd: repoRoot, encoding: "utf8", env: isolatedGitEnv() },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /no tracked agent-history paths/);
});

test("artifact hygiene rejects a staged agent-history path", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-personal-data-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    for (const historyPath of [
      ".squad/agents/example/history.md",
      "agents/example/history.md",
    ]) {
      mkdirSync(path.dirname(path.join(tempRoot, historyPath)), { recursive: true });
      writeFileSync(path.join(tempRoot, historyPath), "private session history\n", "utf8");
      execFileSync("git", ["add", "-f", historyPath], { cwd: tempRoot, env });
    }
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), "--staged"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.equal((run.stderr.match(/PERSONAL_AGENT_HISTORY/g) ?? []).length, 2);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("artifact hygiene scans staged package manifests and lockfiles", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-package-hygiene-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    for (const manifest of [
      "package.json",
      "package-lock.json",
      "pwa-token-api/package-lock.json",
      "pwa-browser/package-lock.json",
    ]) {
      mkdirSync(path.dirname(path.join(tempRoot, manifest)), { recursive: true });
      writeFileSync(
        path.join(tempRoot, manifest),
        `{"token":"${`ghp_${"A".repeat(20)}`}"}\n`,
        "utf8",
      );
    }
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), "--staged"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /package\.json:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /package-lock\.json:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /pwa-token-api[\\/]package-lock\.json:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /pwa-browser[\\/]package-lock\.json:1  \[GITHUB_TOKEN\]/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails closed when a non-default branch carries agent history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-public-ref-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "test private state"], {
      cwd: tempRoot,
      env,
    });
    execFileSync(
      "git",
      ["update-ref", "refs/privacy-audit/origin/heads/affected", "HEAD"],
      { cwd: tempRoot, env },
    );
    rmSync(path.join(historyDir, "history.md"), { force: true });
    execFileSync("git", ["add", "-u"], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "remove private state"], {
      cwd: tempRoot,
      env,
    });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Personal-data guard failed/);
    assert.doesNotMatch(run.stderr, /refs\/privacy-audit|affected/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails closed when a reachable tag carries agent history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-public-tag-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "test private state"], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["tag", "private-state-tag"], { cwd: tempRoot, env });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Personal-data guard failed/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails safely on an unresolvable ref", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-broken-ref-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], {
      cwd: tempRoot,
      env,
    });
    const brokenRef = path.join(tempRoot, ".git", "refs", "remotes", "origin", "broken");
    mkdirSync(path.dirname(brokenRef), { recursive: true });
    writeFileSync(brokenRef, "1111111111111111111111111111111111111111\n", "utf8");

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /no audit values were printed/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("reachable history reports agent history that was later deleted", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-add-delete-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    const historyFile = path.join(historyDir, "history.md");
    writeFileSync(historyFile, "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "add private state"], {
      cwd: tempRoot,
      env,
    });
    rmSync(historyFile, { force: true });
    execFileSync("git", ["add", "-u"], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "remove private state"], {
      cwd: tempRoot,
      env,
    });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0);
    assert.ok(getReachableAgentHistoryRefs(tempRoot).length > 0);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("standalone audit rejects shallow history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-shallow-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "first"], { cwd: tempRoot, env });
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    writeFileSync(path.join(tempRoot, ".git", "shallow"), `${head}\n`, "utf8");

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts")],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /checkout history is shallow/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("standalone audit rejects tags that cannot peel to a commit", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-noncommit-tag-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: tempRoot, env });
    const blob = execFileSync("git", ["hash-object", "-w", "clean.txt"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    execFileSync("git", ["tag", "-a", "blob-tag", blob, "-m", "blob tag"], {
      cwd: tempRoot,
      env,
    });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts")],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /cannot be peeled to a commit/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("reachable history includes agent history introduced only by a merge resolution", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-merge-only-history-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "base.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: tempRoot, env });
    execFileSync("git", ["checkout", "--quiet", "-b", "feature"], { cwd: tempRoot, env });
    writeFileSync(path.join(tempRoot, "feature.txt"), "feature\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "feature"], { cwd: tempRoot, env });
    execFileSync("git", ["checkout", "--quiet", "main"], { cwd: tempRoot, env });
    writeFileSync(path.join(tempRoot, "main.txt"), "main\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "main"], { cwd: tempRoot, env });
    execFileSync("git", ["merge", "--no-ff", "--no-commit", "feature"], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, "agents", "merge-only");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "merge-only private state\n", "utf8");
    execFileSync("git", ["add", "-f", "agents/merge-only/history.md"], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["commit", "--quiet", "-m", "merge with private state"], {
      cwd: tempRoot,
      env,
    });
    rmSync(path.join(historyDir, "history.md"), { force: true });
    execFileSync("git", ["add", "-u"], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "remove private state"], {
      cwd: tempRoot,
      env,
    });

    assert.ok(getReachableAgentHistoryRefs(tempRoot).includes("HEAD"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("payload audit counts credential shapes in reachable commit messages", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-payload-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    const jwt = `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`;
    execFileSync(
      "git",
      [
        "commit",
        "--quiet",
        "-m",
        `candidate@example.test ${jwt} AKIA${"A".repeat(16)} -----BEGIN PRIVATE KEY-----`,
      ],
      { cwd: tempRoot, env },
    );

    const summary = scanReachablePayloadSummary(tempRoot);
    assert.equal(summary.commitPayloadEmailMatches, 1);
    assert.equal(summary.commitPayloadJwtMatches, 1);
    assert.equal(summary.commitPayloadAwsKeyMatches, 1);
    assert.equal(summary.commitPayloadPrivateKeyMarkers, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("payload audit scans nested annotated-tag payloads", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-nested-tag-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: tempRoot, env });
    execFileSync(
      "git",
      ["tag", "-a", "inner", "-m", `github_pat_${"A".repeat(20)}`, "HEAD"],
      { cwd: tempRoot, env },
    );
    execFileSync("git", ["tag", "-a", "outer", "-m", "outer", "inner"], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["tag", "-d", "inner"], { cwd: tempRoot, env });

    const summary = scanReachablePayloadSummary(tempRoot);
    assert.equal(summary.tagPayloadGitHubTokenMatches, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("refreshes exact remote heads, tags, pulls, and notes without replacing local tags", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-refresh-refs-"));
  const remoteRoot = path.join(tempRoot, "remote.git");
  const sourceRoot = path.join(tempRoot, "source");
  const auditRoot = path.join(tempRoot, "audit");
  const env = isolatedGitEnv();
  try {
    mkdirSync(sourceRoot);
    mkdirSync(auditRoot);
    execFileSync("git", ["init", "--bare", "--quiet", remoteRoot], { env });
    execFileSync("git", ["init", "--quiet"], { cwd: sourceRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: sourceRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: sourceRoot,
      env,
    });
    writeFileSync(path.join(sourceRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: sourceRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: sourceRoot, env });
    execFileSync("git", ["branch", "-M", "main"], { cwd: sourceRoot, env });
    execFileSync("git", ["tag", "remote-tag"], { cwd: sourceRoot, env });
    execFileSync("git", ["remote", "add", "origin", remoteRoot], { cwd: sourceRoot, env });
    execFileSync("git", ["push", "--quiet", "origin", "main", "refs/tags/remote-tag"], {
      cwd: sourceRoot,
      env,
    });
    execFileSync(
      "git",
      ["notes", "--ref=commits", "add", "-m", "reviewed note", "HEAD"],
      { cwd: sourceRoot, env },
    );
    execFileSync("git", ["push", "--quiet", "origin", "refs/notes/commits"], {
      cwd: sourceRoot,
      env,
    });
    execFileSync("git", ["branch", "pull-fixture"], { cwd: sourceRoot, env });
    execFileSync("git", ["checkout", "--quiet", "pull-fixture"], { cwd: sourceRoot, env });
    const pullHistoryDir = path.join(sourceRoot, "agents", "pull");
    mkdirSync(pullHistoryDir, { recursive: true });
    writeFileSync(path.join(pullHistoryDir, "history.md"), "pull ref state\n", "utf8");
    execFileSync("git", ["add", "-f", "agents/pull/history.md"], {
      cwd: sourceRoot,
      env,
    });
    execFileSync("git", ["commit", "--quiet", "-m", "pull fixture"], {
      cwd: sourceRoot,
      env,
    });
    execFileSync("git", ["push", "--quiet", "origin", "HEAD:refs/pull/7/head"], {
      cwd: sourceRoot,
      env,
    });

    execFileSync("git", ["init", "--quiet"], { cwd: auditRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: auditRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: auditRoot,
      env,
    });
    writeFileSync(path.join(auditRoot, "local.txt"), "local\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: auditRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "local"], { cwd: auditRoot, env });
    execFileSync("git", ["tag", "developer-local-tag"], { cwd: auditRoot, env });
    execFileSync("git", ["remote", "add", "origin", remoteRoot], { cwd: auditRoot, env });

    const run = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--refresh-public-refs",
        "--fail-on-agent-history",
      ],
      { cwd: auditRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    execFileSync("git", ["show-ref", "--verify", "--quiet", "refs/tags/developer-local-tag"], {
      cwd: auditRoot,
      env,
    });
    execFileSync(
      "git",
      ["show-ref", "--verify", "--quiet", "refs/privacy-audit/origin/tags/remote-tag"],
      { cwd: auditRoot, env },
    );

    const report = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--refresh-public-refs"],
      { cwd: auditRoot, encoding: "utf8", env },
    );
    assert.ifError(report.error);
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /Remote branch heads: 1/);
    assert.match(report.stdout, /Tags: 1/);
    assert.match(report.stdout, /Pull refs: 1/);
    assert.match(report.stdout, /Notes refs: 1/);

    execFileSync("git", ["checkout", "--quiet", "-B", "affected", "main"], {
      cwd: sourceRoot,
      env,
    });
    mkdirSync(path.join(sourceRoot, ".squad", "agents", "affected"), { recursive: true });
    writeFileSync(
      path.join(sourceRoot, ".squad", "agents", "affected", "history.md"),
      "affected branch state\n",
      "utf8",
    );
    execFileSync("git", ["add", "-f", "."], { cwd: sourceRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "affected branch"], {
      cwd: sourceRoot,
      env,
    });
    execFileSync("git", ["push", "--quiet", "origin", "affected"], {
      cwd: sourceRoot,
      env,
    });
    const blocked = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--refresh-public-refs",
        "--fail-on-agent-history",
      ],
      { cwd: auditRoot, encoding: "utf8", env },
    );
    assert.ifError(blocked.error);
    assert.equal(blocked.status, 1);
    assert.doesNotMatch(blocked.stderr, /affected/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
