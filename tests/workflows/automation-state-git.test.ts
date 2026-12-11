import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  publishAutomationStateCommit,
  rejectRemoteReservationReplayOnRoot,
} from "../../scripts/discord-handler.ts";
import { isAutomationStateCommitPublished, reconcileAutomationStateAfterPushFailure } from "../../scripts/automation-state-retry.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SCRATCH_ROOT = path.resolve(REPO_ROOT, "..");

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitResult(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveGitCommonDir(cwd: string): string {
  const commonDir = git(cwd, "rev-parse", "--git-common-dir");
  return path.isAbsolute(commonDir) ? commonDir : path.resolve(cwd, commonDir);
}

describe("automation-state linked-worktree bootstrap", () => {
  it("inherits checkout-local auth config and creates an allowlisted root commit", () => {
    const scratch = mkdtempSync(path.join(SCRATCH_ROOT, "automation-state-git-test-"));
    try {
      const repo = path.join(scratch, "repo");
      const state = path.join(scratch, "state");
      mkdirSync(repo);
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.name", "Test");
      git(repo, "config", "user.email", "test@example.invalid");
      git(
        repo,
        "config",
        "http.https://github.com/.extraheader",
        "AUTHORIZATION: basic inherited-test-value",
      );
      writeFileSync(path.join(repo, "main-only.txt"), "main\n");
      git(repo, "add", "main-only.txt");
      git(repo, "commit", "--no-verify", "-m", "main seed");

      git(repo, "worktree", "add", "--detach", state, "HEAD");
      assert.equal(
        git(
          state,
          "config",
          "--local",
          "--get",
          "http.https://github.com/.extraheader",
        ),
        "AUTHORIZATION: basic inherited-test-value",
      );

      git(state, "switch", "--orphan", "automation-state");
      git(state, "rm", "-rf", "--cached", "--ignore-unmatch", ".");
      mkdirSync(path.join(state, "docs"), { recursive: true });
      writeFileSync(path.join(state, "docs", "redeem-history.md"), "# history\n");
      git(state, "add", "-A", "--", "docs/redeem-history.md");
      git(state, "commit", "--no-verify", "-m", "state seed");

      const commitLine = git(state, "rev-list", "--parents", "-n", "1", "HEAD");
      assert.equal(commitLine.split(/\s+/).length, 1, "bootstrap must be a root commit");
      assert.deepEqual(
        git(state, "ls-tree", "-r", "--name-only", "HEAD").split(/\r?\n/),
        ["docs/redeem-history.md"],
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("replays a losing orphan bootstrap onto the winning remote root", async () => {
    const scratch = mkdtempSync(path.join(SCRATCH_ROOT, "automation-state-git-test-"));
    try {
      const remote = path.join(scratch, "remote.git");
      const seed = path.join(scratch, "seed");
      const writerA = path.join(scratch, "writer-a");
      const writerB = path.join(scratch, "writer-b");
      const stateA = path.join(scratch, "state-a");
      const stateB = path.join(scratch, "state-b");

      mkdirSync(remote);
      git(remote, "init", "--bare");

      mkdirSync(seed);
      git(seed, "init", "-b", "main");
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.invalid");
      writeFileSync(path.join(seed, "seed.txt"), "seed\n");
      git(seed, "add", "seed.txt");
      git(seed, "commit", "--no-verify", "-m", "seed");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "origin", "HEAD:main");

      git(scratch, "clone", remote, writerA);
      git(scratch, "clone", remote, writerB);
      git(writerA, "config", "user.name", "Writer A");
      git(writerA, "config", "user.email", "a@example.invalid");
      git(writerB, "config", "user.name", "Writer B");
      git(writerB, "config", "user.email", "b@example.invalid");

      git(writerA, "worktree", "add", "--detach", stateA, "origin/main");
      git(writerB, "worktree", "add", "--detach", stateB, "origin/main");

      git(stateA, "switch", "--orphan", "automation-state");
      git(stateA, "rm", "-rf", "--cached", "--ignore-unmatch", ".");
      mkdirSync(path.join(stateA, "docs"), { recursive: true });
      writeFileSync(path.join(stateA, "docs", "redeem-history.md"), "# writer A\n");
      git(stateA, "add", "-A", "--", "docs/redeem-history.md");
      git(stateA, "commit", "--no-verify", "-m", "writer a state");

      git(stateB, "switch", "--orphan", "automation-state");
      git(stateB, "rm", "-rf", "--cached", "--ignore-unmatch", ".");
      mkdirSync(path.join(stateB, "data", "discord", "game-state", "2026-08-24"), { recursive: true });
      writeFileSync(
        path.join(stateB, "data", "discord", "game-state", "2026-08-24", "snapshot.txt"),
        "writer-b\n",
      );
      const exclusions = path.join(scratch, "exclude");
      writeFileSync(exclusions, "data/discord/command-acks.json\n");
      git(stateB, "config", "core.excludesFile", exclusions);
      writeFileSync(path.join(stateB, "data", "discord", "command-acks.json"), '{"channel":["message"]}\n');
      git(stateB, "add", "-A", "--", "data/discord/game-state");
      git(stateB, "add", "-f", "-A", "--", "data/discord/command-acks.json");
      git(stateB, "commit", "--no-verify", "-m", "writer b state");

      git(stateA, "push", "origin", "HEAD:automation-state");
      assert.throws(() => git(stateB, "push", "origin", "HEAD:automation-state"));
      assert.equal(await isAutomationStateCommitPublished({
        stateDir: stateB, ref: "automation-state", commit: git(stateB, "rev-parse", "HEAD"),
      }), false, "the losing orphan commit is confirmed unpublished");

      git(stateB, "config", "--local", "--unset-all", "user.name");
      git(stateB, "config", "--local", "--unset-all", "user.email");
      const inheritedGitVariables = new Map(
        [
          "GIT_DIR",
          "GIT_CONFIG_COUNT",
          "GIT_CONFIG_KEY_0",
          "GIT_CONFIG_VALUE_0",
          "GIT_CONFIG_KEY_1",
          "GIT_CONFIG_VALUE_1",
          "GIT_INDEX_FILE",
          "GIT_AUTHOR_NAME",
          "GIT_AUTHOR_EMAIL",
          "GIT_COMMITTER_NAME",
          "GIT_COMMITTER_EMAIL",
        ].map((key) => [key, process.env[key]]),
      );
      for (const key of [
        "GIT_AUTHOR_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_NAME",
        "GIT_COMMITTER_EMAIL",
      ]) {
        delete process.env[key];
      }
      process.env.GIT_DIR = remote;
      process.env.GIT_INDEX_FILE = path.join(stateB, ".git", "index");
      process.env.GIT_CONFIG_COUNT = "2";
      process.env.GIT_CONFIG_KEY_0 = "user.name";
      process.env.GIT_CONFIG_VALUE_0 = "Retry Bot";
      process.env.GIT_CONFIG_KEY_1 = "user.email";
      process.env.GIT_CONFIG_VALUE_1 = "retry@example.invalid";
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;
      let mode: Awaited<ReturnType<typeof reconcileAutomationStateAfterPushFailure>>;
      try {
        mode = await reconcileAutomationStateAfterPushFailure({
          stateDir: stateB,
          ref: "automation-state",
          relativePaths: ["data/discord/game-state", "data/discord/command-acks.json"],
        });
      } finally {
        for (const [key, value] of inheritedGitVariables) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      assert.equal(mode, "replayed");
      assert.equal(
        git(stateB, "show", "HEAD:data/discord/command-acks.json"),
        '{"channel":["message"]}',
        "root bootstrap retry preserves the ignored acknowledgement file",
      );
      assert.equal(git(stateB, "show", "-s", "--format=%an <%ae>", "HEAD"), "Retry Bot <retry@example.invalid>");
      git(stateB, "push", "origin", "HEAD:automation-state");
      assert.equal(await isAutomationStateCommitPublished({
        stateDir: stateB, ref: "automation-state", commit: git(stateB, "rev-parse", "HEAD"),
      }), true, "the replayed commit is published");
      await assert.rejects(isAutomationStateCommitPublished({
        stateDir: stateB, ref: "automation-state", commit: git(stateB, "rev-parse", "HEAD"), remote: "missing-remote",
      }), /missing-remote/, "transport failures must not masquerade as confirmed absence");
      git(writerA, "fetch", "origin", "refs/heads/automation-state:refs/remotes/origin/automation-state");

      assert.deepEqual(
        git(writerA, "ls-tree", "-r", "--name-only", "origin/automation-state").split(/\r?\n/).sort(),
        [
          "data/discord/command-acks.json",
          "data/discord/game-state/2026-08-24/snapshot.txt",
          "docs/redeem-history.md",
        ],
      );
      assert.equal(
        git(stateB, "rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/).length,
        2,
        "replayed commit must sit on top of the winning remote root",
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("recovers a non-fast-forward reservation commit with a real remote race", async () => {
    const scratch = mkdtempSync(path.join(SCRATCH_ROOT, "automation-state-publish-test-"));
    try {
      const remote = path.join(scratch, "remote.git");
      const seed = path.join(scratch, "seed");
      const writer = path.join(scratch, "writer");
      const peer = path.join(scratch, "peer");

      git(scratch, "init", "--bare", remote);
      mkdirSync(seed);
      git(seed, "init", "-b", "automation-state");
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.invalid");
      writeFileSync(path.join(seed, "seed.txt"), "seed\n");
      git(seed, "add", "seed.txt");
      git(seed, "commit", "--no-verify", "-m", "seed");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "origin", "HEAD:automation-state");

      git(scratch, "clone", "--branch", "automation-state", remote, writer);
      git(scratch, "clone", "--branch", "automation-state", remote, peer);
      for (const [repo, name] of [[writer, "Writer"], [peer, "Peer"]] as const) {
        git(repo, "config", "user.name", name);
        git(repo, "config", "user.email", `${name.toLowerCase()}@example.invalid`);
      }

      mkdirSync(path.join(writer, "data", "discord", "game-state"), { recursive: true });
      writeFileSync(
        path.join(writer, "data", "discord", "game-state", "_verification-reservations.json"),
        '{"version":1,"reservations":[{"r2_key":"2026-06-02/state.png"}]}\n',
      );
      git(writer, "add", "data/discord/game-state/_verification-reservations.json");
      git(writer, "commit", "--no-verify", "-m", "reserve upload");

      writeFileSync(path.join(peer, "concurrent.txt"), "peer state\n");
      git(peer, "add", "concurrent.txt");
      git(peer, "commit", "--no-verify", "-m", "peer state");
      git(peer, "push", "origin", "HEAD:automation-state");

      let pushAttempts = 0;
      const runGit: Parameters<typeof publishAutomationStateCommit>[0]["runGit"] =
        async (args) => {
          const normalized =
            args[0] === "-C" && path.resolve(args[1] ?? "") === path.resolve(writer)
              ? args.slice(2)
              : args;
          if (normalized[0] === "push") pushAttempts += 1;
          try {
            return git(writer, ...normalized);
          } catch (error: unknown) {
            if (
              normalized[0] === "merge-base" &&
              error &&
              typeof error === "object" &&
              "status" in error &&
              error.status === 1
            ) {
              throw Object.assign(new Error("not published"), { code: 1 });
            }
            throw error;
          }
        };

      const publication = await publishAutomationStateCommit({
        stateDir: writer,
        ref: "automation-state",
        relativePaths: ["data/discord/game-state/_verification-reservations.json"],
        runGit,
      });

      assert.equal(publication.attempts, 2);
      assert.equal(publication.confirmedAfterPushFailure, false);
      assert.equal(pushAttempts, 2);
      assert.equal(
        git(
          scratch,
          "--git-dir",
          remote,
          "show",
          "refs/heads/automation-state:concurrent.txt",
        ),
        "peer state",
      );
      assert.equal(
        git(
          scratch,
          "--git-dir",
          remote,
          "show",
          "refs/heads/automation-state:data/discord/game-state/_verification-reservations.json",
        ),
        '{"version":1,"reservations":[{"r2_key":"2026-06-02/state.png"}]}',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a winning remote reservation during orphan replay", async () => {
    const scratch = mkdtempSync(path.join(SCRATCH_ROOT, "automation-state-root-reservation-"));
    try {
      const remote = path.join(scratch, "remote.git");
      const seed = path.join(scratch, "seed");
      const writer = path.join(scratch, "writer");
      const registryPath = "data/discord/game-state/_verification-reservations.json";

      git(scratch, "init", "--bare", remote);
      mkdirSync(seed);
      git(seed, "init", "-b", "automation-state");
      git(seed, "config", "user.name", "Peer");
      git(seed, "config", "user.email", "peer@example.invalid");
      mkdirSync(path.join(seed, "data", "discord", "game-state"), { recursive: true });
      writeFileSync(
        path.join(seed, registryPath),
        '{"version":1,"reservations":[{"r2_key":"2026-06-02/peer.png"}]}\n',
      );
      git(seed, "add", registryPath);
      git(seed, "commit", "--no-verify", "-m", "peer reservation root");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "origin", "HEAD:automation-state");

      mkdirSync(writer);
      git(writer, "init", "-b", "automation-state");
      git(writer, "config", "user.name", "Writer");
      git(writer, "config", "user.email", "writer@example.invalid");
      git(writer, "remote", "add", "origin", remote);
      mkdirSync(path.join(writer, "data", "discord", "game-state"), { recursive: true });
      writeFileSync(
        path.join(writer, registryPath),
        '{"version":1,"reservations":[{"r2_key":"2026-06-02/local.png"}]}\n',
      );
      git(writer, "add", registryPath);
      git(writer, "commit", "--no-verify", "-m", "local reservation root");

      let pushAttempts = 0;
      const runGit: Parameters<typeof publishAutomationStateCommit>[0]["runGit"] =
        async (args) => {
          const normalized =
            args[0] === "-C" && path.resolve(args[1] ?? "") === path.resolve(writer)
              ? args.slice(2)
              : args;
          if (normalized[0] === "push") pushAttempts += 1;
          try {
            return git(writer, ...normalized);
          } catch (error: unknown) {
            if (
              normalized[0] === "merge-base" &&
              error &&
              typeof error === "object" &&
              "status" in error &&
              error.status === 1
            ) {
              throw Object.assign(new Error("not published"), { code: 1 });
            }
            throw error;
          }
        };

      await assert.rejects(
        publishAutomationStateCommit({
          stateDir: writer,
          ref: "automation-state",
          relativePaths: [registryPath],
          runGit,
          validateRemoteStateImpl: ({ remoteCommit }) =>
            rejectRemoteReservationReplayOnRoot({
              ref: "automation-state",
              runGit,
              remoteCommit,
            }),
        }),
        /refusing orphan registry replay before R2 upload/,
      );

      assert.equal(pushAttempts, 1);
      assert.equal(
        git(
          scratch,
          "--git-dir",
          remote,
          "show",
          `refs/heads/automation-state:${registryPath}`,
        ),
        '{"version":1,"reservations":[{"r2_key":"2026-06-02/peer.png"}]}',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("fails a linked-worktree push on the shared pre-push hook and succeeds with --no-verify", () => {
    const scratch = mkdtempSync(path.join(SCRATCH_ROOT, "automation-state-hook-test-"));
    try {
      const remote = path.join(scratch, "remote.git");
      const writer = path.join(scratch, "writer");
      const state = path.join(scratch, "state");

      mkdirSync(remote);
      git(remote, "init", "--bare");
      git(scratch, "clone", remote, writer);
      git(writer, "config", "user.name", "Fixture User");
      git(writer, "config", "user.email", "fixture@example.invalid");
      writeFileSync(path.join(writer, "seed.txt"), "seed\n");
      git(writer, "add", "seed.txt");
      git(writer, "commit", "--no-verify", "-m", "seed");
      git(writer, "branch", "-M", "main");
      git(writer, "push", "origin", "HEAD:main");

      git(writer, "worktree", "add", "--detach", state, "HEAD");
      git(state, "switch", "--orphan", "automation-state");
      git(state, "rm", "-rf", "--cached", "--ignore-unmatch", ".");
      mkdirSync(path.join(state, "docs"), { recursive: true });
      writeFileSync(path.join(state, "docs", "redeem-history.md"), "# history\n");
      git(state, "add", "docs/redeem-history.md");
      git(state, "commit", "--no-verify", "-m", "state seed");

      const hookPath = path.join(resolveGitCommonDir(writer), "hooks", "pre-push");
      writeFileSync(hookPath, "#!/bin/sh\nnode scripts/pre-push.ts\n");
      chmodSync(hookPath, 0o755);
      git(writer, "config", "core.hooksPath", path.dirname(hookPath));

      const rejected = gitResult(state, "push", "origin", "HEAD:automation-state");
      assert.notEqual(
        rejected.status,
        0,
        `push without --no-verify must fail; stdout=${rejected.stdout}; stderr=${rejected.stderr}`,
      );
      assert.match(
        `${rejected.stdout}${rejected.stderr}`,
        /MODULE_NOT_FOUND|Cannot find module/,
      );
      assert.match(
        `${rejected.stdout}${rejected.stderr}`,
        /scripts[\\/]+pre-push\.ts/,
      );

      const bypassed = gitResult(state, "push", "--no-verify", "origin", "HEAD:automation-state");
      assert.equal(bypassed.status, 0, bypassed.stderr);

      git(writer, "fetch", "origin", "refs/heads/automation-state:refs/remotes/origin/automation-state");
      assert.deepEqual(
        git(writer, "ls-tree", "-r", "--name-only", "origin/automation-state").split(/\r?\n/),
        ["docs/redeem-history.md"],
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
