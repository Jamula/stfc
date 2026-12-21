import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  classifyEmailMatches,
  countCredentialMatches,
  isAgentHistoryPath,
  isNoreplyIdentity,
  getReachableAgentHistoryRefs,
} from "../../scripts/check-personal-data.ts";

const tsxLoader = pathToFileURL(
  path.resolve(import.meta.dirname, "../../node_modules/tsx/dist/loader.mjs"),
).href;

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  const loaderFlag = `--import=${tsxLoader}`;
  if (!env.NODE_OPTIONS?.includes(loaderFlag)) {
    env.NODE_OPTIONS = [env.NODE_OPTIONS, loaderFlag].filter(Boolean).join(" ");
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

test("counts credential-shaped values in commit and tag payloads", () => {
  const summary = countCredentialMatches([
    `eyJ${"A".repeat(10)}.${"B".repeat(10)}.${"C".repeat(10)}`,
    `github_pat_${"D".repeat(20)}`,
    `AKIA${"E".repeat(16)}`,
    "-----BEGIN PRIVATE KEY-----",
  ].join("\n"));
  assert.deepEqual(summary, {
    jwtMatches: 1,
    githubTokenMatches: 1,
    awsKeyMatches: 1,
    privateKeyMarkers: 1,
  });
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
    const historyDir = path.join(tempRoot, ".squad", "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "-f", ".squad/agents/example/history.md"], {
      cwd: tempRoot,
      env,
    });
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), "--staged"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /PERSONAL_AGENT_HISTORY/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("artifact hygiene rejects a staged legacy agent-history path", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-legacy-personal-data-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "-f", "agents/example/history.md"], {
      cwd: tempRoot,
      env,
    });
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-artifact-hygiene.ts"), "--staged"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /PERSONAL_AGENT_HISTORY/);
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
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    for (const manifest of [
      "package.json",
      "package-lock.json",
      "pwa-token-api/package-lock.json",
      "pwa-browser/package-lock.json",
      "pwa-token-api/Dockerfile",
      "pwa-browser/Dockerfile",
    ]) {
      mkdirSync(path.dirname(path.join(tempRoot, manifest)), { recursive: true });
      writeFileSync(
        path.join(tempRoot, manifest),
        JSON.stringify({ token: `github_pat_${"A".repeat(20)}` }),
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
    assert.match(
      run.stderr,
      /^VIOLATION  package-lock\.json:1  \[GITHUB_TOKEN\]/m,
    );
    assert.match(run.stderr, /pwa-token-api[\\/]package-lock\.json:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /pwa-browser[\\/]package-lock\.json:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /pwa-token-api[\\/]Dockerfile:1  \[GITHUB_TOKEN\]/);
    assert.match(run.stderr, /pwa-browser[\\/]Dockerfile:1  \[GITHUB_TOKEN\]/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit fails closed when a reachable branch carries agent history", () => {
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

test("strict public-ref audit fails for a non-main branch without printing its ref name", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-public-branch-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet", "--initial-branch=fixture"], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: tempRoot, env });
    const clean = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", clean], {
      cwd: tempRoot,
      env,
    });

    const historyDir = path.join(tempRoot, "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "private session history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "branch private state"], {
      cwd: tempRoot,
      env,
    });
    const privateRef = "refs/remotes/origin/private-owner@example.test";
    execFileSync("git", ["update-ref", privateRef, "HEAD"], { cwd: tempRoot, env });
    execFileSync("git", ["checkout", "--quiet", "--detach", clean], {
      cwd: tempRoot,
      env,
    });

    for (const enforcementFlag of [
      "--fail-on-agent-history",
      "--fail-on-release-refs",
    ]) {
      const strict = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, "scripts", "check-personal-data.ts"),
          enforcementFlag,
          "--ref-summary-only",
        ],
        { cwd: tempRoot, encoding: "utf8", env },
      );
      assert.ifError(strict.error);
      assert.equal(strict.status, 1);
      assert.match(strict.stderr, /Personal-data guard failed/);
      assert.doesNotMatch(strict.stderr, /private-owner@example\.test/);
    }

  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref refresh preserves developer-local refs", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-ref-refresh-"));
  const remoteRoot = path.join(tempRoot, "remote.git");
  const localRoot = path.join(tempRoot, "local");
  const env = isolatedGitEnv();
  try {
    mkdirSync(localRoot, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", remoteRoot], { cwd: tempRoot, env });
    execFileSync("git", ["init", "--quiet"], { cwd: localRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: localRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: localRoot,
      env,
    });
    writeFileSync(path.join(localRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: localRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], {
      cwd: localRoot,
      env,
    });
    execFileSync("git", ["remote", "add", "origin", remoteRoot], {
      cwd: localRoot,
      env,
    });
    execFileSync(
      "git",
      ["config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"],
      { cwd: localRoot, env },
    );
    execFileSync(
      "git",
      ["config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"],
      { cwd: localRoot, env },
    );
    execFileSync("git", ["config", "fetch.pruneTags", "true"], {
      cwd: localRoot,
      env,
    });
    execFileSync("git", ["config", "remote.origin.pruneTags", "true"], {
      cwd: localRoot,
      env,
    });
    execFileSync("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"], {
      cwd: localRoot,
      env,
    });
    execFileSync("git", ["tag", "developer-local"], { cwd: localRoot, env });
    execFileSync("git", ["branch", "developer-local"], { cwd: localRoot, env });
    execFileSync(
      "git",
      ["update-ref", "refs/remotes/origin/automation-state", "HEAD"],
      { cwd: localRoot, env },
    );

    const run = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--refresh-public-refs",
        "--fail-on-agent-history",
        "--ref-summary-only",
      ],
      { cwd: localRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotThrow(() =>
      execFileSync(
        "git",
        ["rev-parse", "--verify", "refs/tags/developer-local"],
        { cwd: localRoot, env },
      ));
    assert.doesNotThrow(() =>
      execFileSync(
        "git",
        ["rev-parse", "--verify", "refs/heads/developer-local"],
        { cwd: localRoot, env },
      ));

    const full = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--refresh-public-refs",
      ],
      { cwd: localRoot, encoding: "utf8", env },
    );
    assert.ifError(full.error);
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, /Automation-state branch: absent/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit rejects reuse of a stale audit namespace without refresh", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-stale-audit-namespace-"));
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
    execFileSync(
      "git",
      ["update-ref", "refs/stfc-privacy-audit/origin/heads/main", "HEAD"],
      { cwd: tempRoot, env },
    );

    const run = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--fail-on-agent-history",
        "--ref-summary-only",
      ],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--refresh-public-refs/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit includes retained pull refs in findings", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-pull-ref-audit-"));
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
    const clean = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", clean], {
      cwd: tempRoot,
      env,
    });
    execFileSync("git", ["checkout", "--quiet", "--detach", clean], {
      cwd: tempRoot,
      env,
    });
    const historyDir = path.join(tempRoot, "agents", "example");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "retained pull history\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "private pull ref"], {
      cwd: tempRoot,
      env,
    });
    execFileSync(
      "git",
      ["update-ref", "refs/remotes/origin/pull/1/head", "HEAD"],
      { cwd: tempRoot, env },
    );
    execFileSync("git", ["checkout", "--quiet", "--detach", clean], {
      cwd: tempRoot,
      env,
    });

    const run = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--ref-summary-only",
      ],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Refs with tracked agent-history paths: 1/);
    assert.match(
      run.stdout,
      /Inventory-only pull refs with tracked agent-history paths: 1/,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref audit rejects an unresolvable ref as incomplete", () => {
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
    assert.equal(run.status, 2);
    assert.match(run.stderr, /could not be inspected/);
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

test("reachable history includes files introduced only by a merge", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-merge-history-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
      cwd: tempRoot,
      env,
    });
    writeFileSync(path.join(tempRoot, "base.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: tempRoot, env });
    const base = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    const baseTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    const left = execFileSync(
      "git",
      ["commit-tree", baseTree, "-p", base],
      { cwd: tempRoot, encoding: "utf8", env, input: "left\n" },
    ).trim();
    const right = execFileSync(
      "git",
      ["commit-tree", baseTree, "-p", base],
      { cwd: tempRoot, encoding: "utf8", env, input: "right\n" },
    ).trim();

    const historyDir = path.join(tempRoot, ".squad", "agents", "merge");
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(path.join(historyDir, "history.md"), "merge-only private state\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    const mergeTree = execFileSync("git", ["write-tree"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    const merge = execFileSync(
      "git",
      ["commit-tree", mergeTree, "-p", left, "-p", right],
      { cwd: tempRoot, encoding: "utf8", env, input: "merge-only history\n" },
    ).trim();
    rmSync(path.join(tempRoot, ".squad"), { recursive: true, force: true });
    execFileSync("git", ["read-tree", mergeTree], { cwd: tempRoot, env });
    execFileSync("git", ["add", "-u"], { cwd: tempRoot, env });
    const removedTree = execFileSync("git", ["write-tree"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    const tip = execFileSync(
      "git",
      ["commit-tree", removedTree, "-p", merge],
      { cwd: tempRoot, encoding: "utf8", env, input: "remove history\n" },
    ).trim();
    execFileSync("git", ["update-ref", "HEAD", tip], { cwd: tempRoot, env });

    assert.ok(getReachableAgentHistoryRefs(tempRoot).includes("HEAD"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("standalone audit rejects annotated tags that do not peel to commits", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-blob-tag-audit-"));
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
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: tempRoot, env });
    const blob = execFileSync("git", ["hash-object", "clean.txt"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    execFileSync(
      "git",
      ["tag", "-a", "blob-target", "-m", "blob target", blob],
      { cwd: tempRoot, env },
    );

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts")],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /tag does not peel to a commit/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("standalone audit scans nested annotated-tag payloads once", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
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
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: tempRoot, env });
    const jwt = `eyJ${"A".repeat(10)}.${"B".repeat(10)}.${"C".repeat(10)}`;
    execFileSync("git", ["tag", "-a", "inner", "-m", jwt], { cwd: tempRoot, env });
    const innerObject = execFileSync("git", ["rev-parse", "inner"], {
      cwd: tempRoot,
      encoding: "utf8",
      env,
    }).trim();
    execFileSync("git", ["tag", "-a", "outer", "-m", "outer", innerObject], {
      cwd: tempRoot,
      env,
    });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts")],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Tag-message email matches: \d+; JWT-shaped matches: 1;/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("enforcement audit rejects shallow history instead of returning after tip checks", () => {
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
      [
        path.join(repoRoot, "scripts", "check-personal-data.ts"),
        "--fail-on-agent-history",
      ],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /checkout history is shallow/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("working-tree guard fails when agent history is tracked", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-tracked-history-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], { cwd: tempRoot, env });
    mkdirSync(path.join(tempRoot, "agents", "example"), { recursive: true });
    writeFileSync(path.join(tempRoot, "agents", "example", "history.md"), "local notes\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "track history"], { cwd: tempRoot, env });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--working-tree-only"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /1 tracked agent-history path/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("refuses a stale public audit namespace until refs are refreshed", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-stale-audit-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], { cwd: tempRoot, env });
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean"], { cwd: tempRoot, env });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tempRoot, encoding: "utf8", env }).trim();
    execFileSync(
      "git",
      ["update-ref", "refs/stfc-privacy-audit/origin/heads/main", head],
      { cwd: tempRoot, env },
    );

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts")],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /prior audit namespace exists/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("fail-on-agent-history rejects a branch that still carries history", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-fail-history-"));
  const env = isolatedGitEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
    execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], { cwd: tempRoot, env });
    mkdirSync(path.join(tempRoot, "agents", "example"), { recursive: true });
    writeFileSync(path.join(tempRoot, "agents", "example", "history.md"), "notes\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "history"], { cwd: tempRoot, env });

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "check-personal-data.ts"), "--fail-on-agent-history"],
      { cwd: tempRoot, encoding: "utf8", env },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /still carry agent-history paths/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

const coverageScript = path.resolve(import.meta.dirname, "../../scripts/check-personal-data.ts");
const coverageShimSource = path.resolve(import.meta.dirname, "coverageCommandShim.cs");
const coverageShimScript = path.resolve(import.meta.dirname, "coverageCommandShim.js");

function findRealGit(): string {
  if (process.platform === "win32") {
    const listed = execFileSync("where.exe", ["git"], { encoding: "utf8" });
    const found = listed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.toLowerCase().endsWith(".exe"));
    if (!found) throw new Error("git.exe was not found");
    return found;
  }
  return execFileSync("which", ["git"], { encoding: "utf8" }).trim();
}

let coverageShimBin: { dir: string; realGit: string } | undefined;

function ensureCoverageShim(): { dir: string; realGit: string } {
  if (coverageShimBin) return coverageShimBin;
  const dir = mkdtempSync(path.join(tmpdir(), "stfc-coverage-shim-"));
  const realGit = findRealGit();
  if (process.platform === "win32") {
    execFileSync(
      "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
      ["/nologo", `/out:${path.join(dir, "git.exe")}`, coverageShimSource],
      { encoding: "utf8" },
    );
    copyFileSync(path.join(dir, "git.exe"), path.join(dir, "gh.exe"));
  } else {
    for (const role of ["git", "gh"]) {
      const wrapper = path.join(dir, role);
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexport FAKE_ROLE=${role}\nexec "$FAKE_NODE" "$FAKE_SHIM" "$@"\n`,
        "utf8",
      );
      chmodSync(wrapper, 0o755);
    }
  }
  coverageShimBin = { dir, realGit };
  return coverageShimBin;
}

function shimAuditEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const shim = ensureCoverageShim();
  const env = isolatedGitEnv();
  const pathValue = `${shim.dir}${path.delimiter}${env.PATH ?? ""}`;
  env.PATH = pathValue;
  env.Path = pathValue;
  env.FAKE_NODE = process.execPath;
  env.FAKE_SHIM = coverageShimScript;
  env.FAKE_ROLE = "git";
  env.REAL_GIT = shim.realGit;
  Object.assign(env, extra);
  return env;
}

function initCoverageRepo(tempRoot: string, env: NodeJS.ProcessEnv): void {
  execFileSync("git", ["init", "--quiet"], { cwd: tempRoot, env });
  execFileSync("git", ["config", "user.name", "Privacy Test"], { cwd: tempRoot, env });
  execFileSync("git", ["config", "user.email", "privacy-test@example.invalid"], {
    cwd: tempRoot,
    env,
  });
}

function runCoverageAudit(
  tempRoot: string,
  env: NodeJS.ProcessEnv,
  args: string[] = [],
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [coverageScript, ...args], {
    cwd: tempRoot,
    encoding: "utf8",
    env,
    timeout: 40000,
  });
}

test("full audit reports automation-state history and blob email candidates", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-automation-audit-"));
  const env = isolatedGitEnv();
  try {
    initCoverageRepo(tempRoot, env);
    mkdirSync(path.join(tempRoot, "docs"), { recursive: true });
    mkdirSync(path.join(tempRoot, "data"), { recursive: true });
    writeFileSync(
      path.join(tempRoot, "docs", "redeem-history.md"),
      "| 2026-12-06 | 12:00 | fixture |\n| not a row |\n",
      "utf8",
    );
    writeFileSync(
      path.join(tempRoot, "data", "redeem-degraded-state.json"),
      "{\"account\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"}\n",
      "utf8",
    );
    writeFileSync(
      path.join(tempRoot, "notes.txt"),
      "person@private.example one@example.com\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "fixture state"], { cwd: tempRoot, env });
    execFileSync("git", ["branch", "automation-state"], { cwd: tempRoot, env });

    const run = runCoverageAudit(tempRoot, env);
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Automation-state branch: present; history rows: 1; stable SHA-256 pseudonyms: 1/);
    assert.match(run.stdout, /distinct non-reserved candidates: [1-9]/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("full audit tolerates an automation-state branch without history files", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-automation-missing-"));
  const env = isolatedGitEnv();
  try {
    initCoverageRepo(tempRoot, env);
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: tempRoot, env });
    execFileSync("git", ["branch", "automation-state"], { cwd: tempRoot, env });

    const run = runCoverageAudit(tempRoot, env);
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Automation-state branch: present; history rows: 0; stable SHA-256 pseudonyms: 0/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("full audit reports zero blob versions for an empty commit", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-empty-blob-audit-"));
  const env = isolatedGitEnv();
  try {
    initCoverageRepo(tempRoot, env);
    execFileSync("git", ["commit", "--quiet", "--allow-empty", "-m", "empty"], {
      cwd: tempRoot,
      env,
    });

    const run = runCoverageAudit(tempRoot, env);
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Blob versions scanned: 0/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public-ref refresh includes notes refs in the inventory", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-notes-audit-"));
  const remoteRoot = path.join(tempRoot, "remote.git");
  const localRoot = path.join(tempRoot, "local");
  const env = isolatedGitEnv();
  try {
    mkdirSync(localRoot, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", remoteRoot], { cwd: tempRoot, env });
    initCoverageRepo(localRoot, env);
    writeFileSync(path.join(localRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: localRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: localRoot, env });
    execFileSync("git", ["remote", "add", "origin", remoteRoot], { cwd: localRoot, env });
    execFileSync("git", ["push", "--quiet", "origin", "HEAD:refs/heads/main"], {
      cwd: localRoot,
      env,
    });
    execFileSync("git", ["notes", "add", "-m", "fixture note"], { cwd: localRoot, env });
    execFileSync("git", ["push", "--quiet", "origin", "refs/notes/commits"], {
      cwd: localRoot,
      env,
    });

    const run = runCoverageAudit(localRoot, env, ["--refresh-public-refs", "--ref-summary-only"]);
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Notes refs: [1-9]/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("blob and ref inspection failures stay incomplete without printing audit values", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-shim-audit-"));
  const env = isolatedGitEnv();
  try {
    initCoverageRepo(tempRoot, env);
    writeFileSync(path.join(tempRoot, "clean.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempRoot, env });
    execFileSync("git", ["commit", "--quiet", "-m", "clean state"], { cwd: tempRoot, env });
    execFileSync("git", ["tag", "-a", "payload", "-m", "annotated"], { cwd: tempRoot, env });

    const cases: Array<{ mode: string; status: number }> = [
      { mode: "batch-fail", status: 1 },
      { mode: "batch-header", status: 1 },
      { mode: "batch-missing", status: 2 },
      { mode: "batch-not-blob", status: 2 },
      { mode: "batch-bad-size", status: 2 },
      { mode: "batch-truncated", status: 2 },
      { mode: "batch-empty", status: 2 },
      { mode: "bad-peel", status: 2 },
      { mode: "short-inventory", status: 2 },
      { mode: "bad-type", status: 2 },
      { mode: "tag-incomplete", status: 2 },
      { mode: "tag-payload-fail", status: 2 },
    ];
    for (const item of cases) {
      const countFile = path.join(tempRoot, `count-${item.mode}.txt`);
      const run = runCoverageAudit(
        tempRoot,
        shimAuditEnv({ FAKE_GIT_MODE: item.mode, FAKE_GIT_COUNT_FILE: countFile }),
      );
      assert.equal(run.error, undefined, run.error?.message);
      assert.equal(run.status, item.status, `${item.mode}\n${run.stderr}`);
      assert.match(run.stderr, /Personal-data audit incomplete/);
      assert.equal(run.stdout, "");
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
