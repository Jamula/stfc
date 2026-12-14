import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { tmpdir } from "node:os";
import { DISPATCH_UNCONFIRMED_PREFIX } from "../../shared/discord-interaction.ts";

const execFileAsync = promisify(execFile);

const mod = await import("../../scripts/discord-handler.ts");

function makeStdout() {
  const chunks: string[] = [];
  return {
    stream: { write: (s: string) => void chunks.push(s) },
    text: () => chunks.join(""),
  };
}

function baseEnv(payload: Record<string, unknown>): Record<string, string> {
  return {
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_CLIENT_PAYLOAD: JSON.stringify(payload),
    GITHUB_REPOSITORY: "Jamula/stfc",
    GITHUB_REF_NAME: "main",
    STFC_STATE_BRANCH: "automation-state",
    GITHUB_SERVER_URL: "https://github.com",
    ALLOWED_GUILD_IDS: "g1,g2",
    CLOUDFLARE_ACCOUNT_ID: "account123",
    CLOUDFLARE_R2_ACCESS_KEY_ID: "r2-access-key",
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: "r2-secret-key",
  };
}

function fsError(code: string, message = code) {
  return Object.assign(new Error(message), { code });
}

function createHeaders(values: Record<string, string>) {
  return {
    get(name: string) {
      return values[name.toLowerCase()] ?? values[name] ?? null;
    },
  };
}

function isHost(rawUrl: string, hostname: string): boolean {
  return new URL(rawUrl).hostname === hostname;
}

function createMemFs(initial: Record<string, string> = {}) {
  const files = new Map<string, Buffer | string>();
  for (const [k, v] of Object.entries(initial)) files.set(k, v);

  return {
    files,
    async readFile(path: string, _enc: string) {
      if (!files.has(path)) throw fsError("ENOENT");
      const value = files.get(path)!;
      return Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    },
    async writeFile(path: string, data: any) {
      files.set(path, Buffer.isBuffer(data) ? data : String(data));
    },
    async mkdir(_path: string, _opts?: any) {
      return;
    },
    async rename(from: string, to: string) {
      if (!files.has(from)) throw fsError("ENOENT");
      const value = files.get(from)!;
      files.delete(from);
      files.set(to, value);
    },
    async rm(path: string, _opts?: any) {
      files.delete(path);
    },
  };
}

function gameStatePayload(overrides: Record<string, unknown> = {}) {
  return {
    command: "game-state",
    interaction_token: "tok",
    application_id: "app",
    guild_id: "g1",
    channel_id: "c1",
    uploader: "12345",
    uploader_handle: "captain@enterprise",
    note: "after raid",
    attachment: {
      url: "https://cdn.discordapp.com/attachments/1/2/test.png",
      filename: "state.png",
      size: 5,
      content_type: "image/png",
    },
    ...overrides,
  };
}

describe("scripts/discord-handler.ts", () => {
  it("scans staged game-state artifacts before bypassing commit hooks", () => {
    const source = readFileSync("scripts/discord-handler.ts", "utf8");
    const scanAt = source.indexOf("await runArtifactHygieneImpl();");
    const commitAt = source.indexOf('["commit", "--no-verify"');
    const defaultBindingAt = source.indexOf("runArtifactHygieneImpl = defaultRunArtifactHygiene");
    const defaultFunctionAt = source.indexOf("async function defaultRunArtifactHygiene()");
    const scannerCommandAt = source.indexOf('"check-artifact-hygiene.ts"');
    assert.ok(scanAt >= 0);
    assert.ok(commitAt >= 0);
    assert.ok(defaultBindingAt >= 0);
    assert.ok(defaultFunctionAt >= 0);
    assert.ok(scannerCommandAt >= 0);
    assert.ok(scanAt < commitAt, "artifact hygiene must run before the no-verify commit");
  });

  it("pins the automation-state push hook bypass in source", () => {
    const source = readFileSync("scripts/discord-handler.ts", "utf8");
    assert.ok(source.includes('["push", "--no-verify", "origin", `HEAD:${ref}`]'));
  });

  it("routes every game-state publication through the recovery helper", () => {
    const source = readFileSync("scripts/discord-handler.ts", "utf8");
    assert.equal(
      source.match(/await publishAutomationStateCommit\(\{/g)?.length,
      4,
      "pre-upload, preserved, final, and cleanup commits must share publication recovery",
    );
    assert.equal(
      source.match(/\["push", "--no-verify", "origin", `HEAD:\$\{ref\}`\]/g)?.length,
      1,
      "the hook bypass belongs only to the shared publication helper",
    );
    assert.match(
      source,
      /validateRemoteStateImpl:\s*\(\{\s*remoteCommit:[^}]+\}\) =>\s*rejectRemoteReservationReplayOnRoot/,
      "pre-upload publication must reject destructive orphan registry replay",
    );
  });

  it("classifies retry reasons from full Git stderr", async () => {
    let pushes = 0;
    let reconciliations = 0;
    const publication = await mod.publishAutomationStateCommit({
      stateDir: process.cwd(),
      ref: "automation-state",
      relativePaths: ["state.json"],
      runGit: async (args) => {
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") {
          pushes += 1;
          if (pushes === 1) {
            throw new Error(`${"git preamble ".repeat(80)}fetch first`);
          }
        }
        if (args[0] === "-C" && args[2] === "merge-base") {
          throw Object.assign(new Error("not published"), { code: 1 });
        }
        return "";
      },
      reconcileAutomationStateImpl: async () => {
        reconciliations += 1;
        return "rebased";
      },
    });

    assert.equal(publication.attempts, 2);
    assert.equal(pushes, 2);
    assert.equal(reconciliations, 1);
  });

  it("compacts production Git error prefixes before uncertainty limits", async () => {
    await assert.rejects(
      mod.publishAutomationStateCommit({
        stateDir: process.cwd(),
        ref: "automation-state",
        relativePaths: ["state.json"],
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw new Error("push acknowledgement lost");
          if (args[0] === "-C" && args[2] === "merge-base") {
            throw new Error(
              `git -C ${"long-worktree-path/".repeat(20)} fetch origin refs/heads/automation-state:refs/remotes/origin/automation-state failed: fatal: remote unavailable`,
            );
          }
          return "";
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /fatal: remote unavailable/);
        assert.doesNotMatch(error.message, /long-worktree-path/);
        assert.match(error.message, /automation-state commit abc123 remained uncertain after attempt 1/);
        return true;
      },
    );
  });

  it("surfaces the actionable pre-upload publication cause", async () => {
    const mem = createMemFs();
    await assert.rejects(
      mod.persistPrePutReservation({
        r2Bucket: "stfc-game-state",
        r2Key: "2026-06-02/state.png",
        sha256: "a".repeat(64),
        size: 5,
        capturedAt: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "fixture",
        sourceUrl: "https://discord.com/channels/g1/c1/message",
        filenameOriginal: "state.png",
        contentType: "image/png",
        ref: "automation-state",
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123";
          if (args[0] === "rev-list") return "abc123 parent";
          if (args[0] === "push") throw new Error("non-fast-forward");
          if (args[0] === "-C" && args[2] === "merge-base") {
            throw Object.assign(new Error("not published"), { code: 1 });
          }
          return "";
        },
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
        runArtifactHygieneImpl: async () => {},
        reconcileAutomationStateImpl: async () => {
          throw new Error("permission denied while rebasing");
        },
      }),
      /automation-state push recovery failed after attempt 1: permission denied while rebasing/,
    );
  });

  it("reservation prep allows an orphan automation-state worktree", async () => {
    const calls: string[][] = [];
    const hasHead = await mod.prepareReservationWorktree(
      async (args) => {
        calls.push(args);
        if (args[0] === "rev-parse") throw new Error("HEAD unavailable");
        return "";
      },
      "automation-state",
    );
    assert.equal(hasHead, false);
    assert.deepEqual(calls, [["rev-parse", "--verify", "HEAD"]]);
  });

  it("clearing an absent reservation is a no-op", async () => {
    const mem = createMemFs();
    const calls: string[][] = [];
    const commit = await mod.clearPostOutcomeReservation({
      r2Key: "2026-06-02/064800000-state.png",
      ref: "automation-state",
      runGit: async (args) => {
        calls.push(args);
        if (args[0] === "rev-parse") return "abc123";
        return "";
      },
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      renameImpl: mem.rename,
    });
    assert.equal(commit, "abc123");
    assert.equal(calls.some((args) => args[0] === "commit"), false);
    assert.equal(calls.some((args) => args[0] === "push"), false);
  });

  it("clearing a preserved reservation stages the reconciled daily index", async () => {
    const registryPath = "data/discord/game-state/_verification-reservations.json";
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const r2Key = "2026-06-02/064800000-state.png";
    const mem = createMemFs({
      [registryPath]: JSON.stringify({
        version: 1,
        reservations: [{
          r2_key: r2Key,
          sha256: "abc123",
          status: "verification-preserved",
          reconciliation: "required",
        }],
      }),
      [indexPath]: JSON.stringify({
        files: [{
          filename: "064800000-state.png",
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "fixture",
          size_bytes: 5,
          status: "verification-preserved",
          r2_bucket: "stfc-game-state",
          r2_key: r2Key,
          sha256: "abc123",
          verification: "preserved",
          reconciliation: "required",
        }],
      }),
    });
    const calls: string[][] = [];

    const commit = await mod.clearPostOutcomeReservation({
      r2Key,
      ref: "automation-state",
      runGit: async (args) => {
        calls.push(args);
        if (args[0] === "rev-parse") return "abc123";
        return "";
      },
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      renameImpl: mem.rename,
      runArtifactHygieneImpl: async () => {},
    });

    assert.equal(commit, "abc123");
    assert.deepEqual(
      calls.filter((args) => args[0] === "add"),
      [
        ["add", "--", registryPath],
        ["add", "--", indexPath],
      ],
    );
    assert.equal(calls.some((args) => args[0] === "push"), true);
    assert.deepEqual(
      JSON.parse(await mem.readFile(registryPath, "utf8")),
      { version: 1, reservations: [] },
    );
    const index = JSON.parse(await mem.readFile(indexPath, "utf8"));
    assert.equal(index.files[0].status, "captured");
    assert.equal(index.files[0].reconciliation, "satisfied");
    assert.equal(index.files[0].verification, "retrieved-byte-match");
  });

  it("redeem-status command reads history and posts to Discord", async () => {
    const stdout = makeStdout();
    const stderr = makeStdout();
    let postedBody = "";
    const gitCalls: string[][] = [];

    const code = await mod.runCli({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => [
        "# Redeem history",
        "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
        "| --- | --- | --- | --- |",
        "| 2026-12-03 | 03:00 | main | newest chest |",
        "| 2026-12-02 | 03:00 | main | older chest |",
        "| 2026-12-01 | 03:00 | main | oldest chest |",
      ].join("\n"),
      runGh: async () => "",
      runGit: async (args) => {
        gitCalls.push(args);
        return "";
      },
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () => "{}",
        };
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0, stderr.text());
    assert.match(postedBody, /Latest redeem history:/);
    assert.match(postedBody, /newest chest/);
    assert.ok(postedBody.indexOf("newest chest") < postedBody.indexOf("oldest chest"));
    // /redeem-status may only be exempted from the shared writer lock if it never writes
    // automation-state itself — prove it here instead of just asserting it.
    assert.deepEqual(gitCalls, [], "redeem-status must not touch git at all");
  });

  it("always posts handler success without preflight lookup races", async () => {
    const lookupScenarios = [
      {
        name: "failed lookup",
        response: async () => {
          throw new Error("original lookup failed");
        },
      },
      {
        name: "malformed lookup",
        response: async () => ({
          ok: true,
          status: 200,
          text: async () => "not json",
        }),
      },
      {
        name: "marker-bearing lookup",
        response: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ content: `${DISPATCH_UNCONFIRMED_PREFIX} check Actions first.` }),
        }),
      },
      {
        name: "marker-bearing error lookup",
        response: async () => ({
          ok: false,
          status: 503,
          text: async () =>
            JSON.stringify({
              message: `${DISPATCH_UNCONFIRMED_PREFIX} temporarily unavailable`,
            }),
        }),
      },
    ];

    for (const scenario of lookupScenarios) {
      const discordCalls: Array<{ url: string; method: string; body: string }> = [];
      const code = await mod.runCli({
        env: baseEnv({
          command: "redeem-status",
          interaction_token: "tok",
          application_id: "app",
        }),
        readFileImpl: async () =>
          [
            "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
            "| --- | --- | --- | --- |",
            "| 2026-12-03 | 03:00 | main | newest chest |",
          ].join("\n"),
        runGit: async () => "",
        fetchImpl: async (url: string, init: any) => {
          discordCalls.push({
            url,
            method: init.method,
            body: String(init.body ?? ""),
          });
          if (init.method === "GET") {
            return await scenario.response();
          }
          return { ok: true, status: 200, text: async () => "{}" };
        },
        stdout: makeStdout().stream,
        stderr: makeStdout().stream,
      });

      assert.equal(code, 0, scenario.name);
      assert.deepEqual(discordCalls.map((call) => call.method), ["POST"], scenario.name);
      assert.equal(
        discordCalls[0]?.url,
        "https://discord.com/api/v10/webhooks/app/tok",
        scenario.name,
      );
      assert.match(discordCalls[0]?.body ?? "", /Latest redeem history/, scenario.name);
    }
  });

  it("allowlists and redacts redeem-history rows before posting", async () => {
    const fakeToken = "abcdefgh.abcdefgh.12345678";
    let postedBody = "";
    const code = await mod.runCli({
      env: baseEnv({
        command: "redeem-status",
        interaction_token: "tok",
        application_id: "app",
      }),
      readFileImpl: async () =>
        [
          "TOP SECRET FILE CONTENT",
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          `| 2026-12-03 | 03:00 | main | Daily Chest ${fakeToken}, player_id=999888777, path\\name \\| gift |`,
          "| 2026-02-30 | 03:00 | main | invalid date secret |",
          "| not-a-date | 03:00 | main | invalid row secret |",
        ].join("\n"),
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const content = JSON.parse(postedBody).content as string;
    assert.match(content, /Daily Chest/);
    assert.doesNotMatch(content, /TOP SECRET|invalid date secret|invalid row secret/);
    assert.doesNotMatch(content, /abcdefgh|999888777/);
    assert.match(content, /\[REDACTED-JWT\]/);
    assert.match(content, /player_id=\[REDACTED-ID\]/);
    assert.ok(
      content.includes("path\\\\name \\| gift"),
      "redemption-history Markdown must escape backslashes before embedded pipes",
    );
  });

  it("normalizes fullwidth redeem-history assignments before redaction", async () => {
    let postedBody = "";
    const code = await mod.runCli({
      env: baseEnv({
        command: "redeem-status",
        interaction_token: "tok",
        application_id: "app",
      }),
      readFileImpl: async () =>
        [
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          "| 2026-12-03 | 03:00 | ｍａｉｎ | ｐｌａｙｅｒ＿ｉｄ＝９９９８８８７７７, to`ken=secret-value |",
        ].join("\n"),
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const content = JSON.parse(postedBody).content as string;
    assert.doesNotMatch(content, /999888777|secret-value/);
    assert.match(content, /player_id=\[REDACTED-ID\]/);
    assert.match(content, /token=\[REDACTED\]/);
  });

  it("redacts each numeric-only gift in a comma-separated history field", async () => {
    let postedBody = "";
    const code = await mod.runCli({
      env: baseEnv({
        command: "redeem-status",
        interaction_token: "tok",
        application_id: "app",
      }),
      readFileImpl: async () =>
        [
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          `| 2026-12-03 | 03:00 | main | ${"First Claim ".repeat(12)}, 594507174, 890510351, Final Claim |`,
        ].join("\n"),
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const content = JSON.parse(postedBody).content as string;
    assert.doesNotMatch(content, /594507174|890510351/);
    assert.match(content, /\[REDACTED-ID\], \[REDACTED-ID\], Final Claim/);
  });

  it("fits complete redeem-history rows below the Discord limit", async () => {
    let postedBody = "";
    const historyRows = Array.from({ length: 10 }, (_, index) =>
      `| 2026-12-${String(index + 1).padStart(2, "0")} | 03:00 | account-${index} | claim-${index}-${"x".repeat(108)}, second-${index}-${"y".repeat(108)} |`,
    );
    const code = await mod.runCli({
      env: baseEnv({
        command: "redeem-status",
        interaction_token: "tok",
        application_id: "app",
      }),
      readFileImpl: async () =>
        [
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          ...historyRows,
        ].join("\n"),
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const content = JSON.parse(postedBody).content as string;
    assert.ok(content.length <= 2_000);
    assert.match(content, /… \d+ redemption rows omitted\./);
    assert.match(content, /\n```\n?$/);
    const includedRows = content.split("\n").filter((line) => /^\| 2026-/.test(line));
    assert.ok(includedRows.length > 0 && includedRows.length < historyRows.length);
    assert.ok(includedRows.every((line) => line.endsWith(" |")));
  });

  it("rejects non-successful Discord follow-up POSTs", async () => {
    const calls: Array<{ url: string; method: string; signal: unknown }> = [];
    await assert.rejects(
      mod.postDiscordFollowup({
        applicationId: "app",
        interactionToken: "tok",
        content: "result",
        botToken: "secret",
        fetchImpl: async (url, init) => {
          calls.push({ url, method: init.method, signal: init.signal });
          return {
            ok: false,
            status: 503,
            text: async () => JSON.stringify({ message: "temporarily unavailable", code: 13 }),
          };
        },
      }),
      /Discord POST failed: status=503 code=13 message=temporarily unavailable/,
    );

    assert.deepEqual(calls.map(({ method }) => method), ["POST"]);
    assert.equal(calls[0]?.url, "https://discord.com/api/v10/webhooks/app/tok");
    assert.ok(calls[0]?.signal instanceof AbortSignal);
  });

  it("bounds Discord follow-up response body reads", async () => {
    await assert.rejects(
      mod.postDiscordFollowup({
        applicationId: "app",
        interactionToken: "tok",
        content: "result",
        botToken: "secret",
        timeoutMs: 5,
        fetchImpl: async (_url, init) => ({
          ok: false,
          status: 503,
          text: () => new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              reject(Object.assign(new Error("body read aborted"), { name: "AbortError" }));
            }, { once: true });
          }),
        }),
      }),
      /Discord POST timed out after 5ms/,
    );
  });

  it("does not read successful Discord follow-up response bodies", async () => {
    let bodyReads = 0;
    const result = await mod.postDiscordFollowup({
      applicationId: "app",
      interactionToken: "tok",
      content: "result",
      botToken: "secret",
      timeoutMs: 5,
      fetchImpl: async () => ({
        ok: true,
        status: 204,
        text: async () => {
          bodyReads += 1;
          await new Promise(() => {});
          return "";
        },
      }),
    });

    assert.equal(result, undefined);
    assert.equal(bodyReads, 0);
  });

  it("bounds Discord follow-up payload content", async () => {
    let postedBody = "";
    await mod.postDiscordFollowup({
      applicationId: "app",
      interactionToken: "tok",
      content: "x".repeat(2_001),
      botToken: "secret",
      fetchImpl: async (_url, init) => {
        postedBody = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
    });

    assert.equal((JSON.parse(postedBody).content as string).length, 2_000);
  });

  it("sends a separate failure report after an ambiguous follow-up rejection", async () => {
    const posts: Array<{ url: string; body: string }> = [];
    const code = await mod.runCli({
      env: baseEnv({
        command: "redeem-status",
        interaction_token: "tok",
        application_id: "app",
      }),
      readFileImpl: async () =>
        [
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          "| 2026-12-03 | 03:00 | main | newest chest |",
        ].join("\n"),
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        assert.equal(init.method, "POST");
        posts.push({ url, body: String(init.body ?? "") });
        if (posts.length === 1) {
          throw Object.assign(new Error("connection lost after accepting request"), {
            name: "AbortError",
          });
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map(({ url: postUrl }) => postUrl), [
      "https://discord.com/api/v10/webhooks/app/tok",
      "https://discord.com/api/v10/webhooks/app/tok",
    ]);
    assert.match(posts[0]?.body ?? "", /Latest redeem history/);
    assert.match(posts[1]?.body ?? "", /connection lost after accepting request/);
  });

  it("trigger-redeem command invokes gh and posts run id/link", async () => {
    const stdout = makeStdout();
    const stderr = makeStdout();
    const ghCalls: string[][] = [];
    const gitCalls: string[][] = [];
    let postedBody = "";

    const code = await mod.runCli({
      env: baseEnv({
        command: "trigger-redeem",
        interaction_token: "tok",
        application_id: "app",
        guild_id: "g1",
      }),
      readFileImpl: async () => "",
      runGit: async (args) => {
        gitCalls.push(args);
        return "";
      },
      runGh: async (args) => {
        ghCalls.push(args);
        if (args[0] === "workflow") return "";
        return JSON.stringify([
          {
            databaseId: 111111,
            url: "https://github.com/Jamula/stfc/actions/runs/111111",
            createdAt: "2026-06-01T00:00:00Z",
            headBranch: "main",
          },
          {
            databaseId: 123456,
            url: "https://github.com/Jamula/stfc/actions/runs/123456",
            createdAt: "2026-06-02T06:48:00Z",
            headBranch: "main",
          },
        ]);
      },
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () => "{}",
        };
      },
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0, stderr.text());
    assert.equal(ghCalls.length, 2, `expected workflow run + run list, got ${ghCalls.length}`);
    assert.equal(ghCalls[0]?.[0], "workflow");
    assert.equal(ghCalls[0]?.[1], "run");
    assert.deepEqual(ghCalls[0]?.slice(-2), ["--ref", "main"]);
    assert.equal(ghCalls[1]?.[0], "run");
    assert.equal(ghCalls[1]?.[1], "list");
    assert.match(postedBody, /Redeem triggered — run ID 123456/);
    assert.match(postedBody, /actions\/runs\/123456/);
    // /trigger-redeem may only be exempted from the shared writer lock if it never writes
    // automation-state itself — it only dispatches the scheduled redemption
    // workflow (which is
    // already serialized under that lock) via gh, not git.
    assert.deepEqual(gitCalls, [], "trigger-redeem must not touch git at all");
  });

  it("trigger-redeem rejects non-allowlisted guilds before invoking gh", async () => {
    let ghCalled = false;
    const code = await mod.runCli({
      env: baseEnv({
        command: "trigger-redeem",
        interaction_token: "tok",
        application_id: "app",
        guild_id: "attacker-guild",
      }),
      runGh: async () => {
        ghCalled = true;
        return "";
      },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.equal(ghCalled, false);
  });

  it("game-state happy path downloads, commits, and follows up with link", async () => {
    const stdout = makeStdout();
    const stderr = makeStdout();
    const mem = createMemFs();
    const gitCalls: Array<{ args: string[]; stdin?: string }> = [];
    let discordPatch = "";
    let r2Put: { url: string; init: any } | undefined;
    let r2Get: { url: string; init: any } | undefined;

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args, opts) => {
        gitCalls.push({ args, stdin: opts?.stdin });
        if (args[0] === "rev-parse") return "abc123\n";
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          assert.equal(init.redirect, "manual");
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          if (init.method === "PUT") r2Put = { url, init };
          if (init.method === "GET") {
            r2Get = { url, init };
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0, stderr.text());
    assert.match(discordPatch, /📁 Saved https:\/\/github.com\/Jamula\/stfc\/blob\/abc123\/data\/discord\/game-state\/2026-06-02\/manifest.json/);
    assert.match(discordPatch, /R2 key: 2026-06-02\/064800000-state.png/);
    assert.equal(r2Put?.url, "https://account123.r2.cloudflarestorage.com/stfc-game-state/2026-06-02/064800000-state.png");
    assert.equal(r2Put?.init.method, "PUT");
    assert.equal(
      r2Put?.init.headers.Authorization,
      "AWS4-HMAC-SHA256 Credential=r2-access-key/20260602/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=fc43e1fe994eeb2aef0c73efdfa716df2e383b0b45aba1630e849e5ae7271cea",
    );
    assert.equal(r2Put?.init.headers["x-amz-date"], "20260602T064800Z");
    assert.equal(
      r2Put?.init.headers["x-amz-content-sha256"],
      "36bbe50ed96841d10443bcb670d6554f0a34b761be67ec9c4a8ad2c0c44ca42c",
    );
    assert.ok(r2Put?.init.signal instanceof AbortSignal);
    assert.equal(r2Get?.url, "https://account123.r2.cloudflarestorage.com/stfc-game-state/2026-06-02/064800000-state.png");
    assert.equal(r2Get?.init.method, "GET");
    assert.equal(
      r2Get?.init.headers["x-amz-content-sha256"],
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(r2Get?.init.headers["x-amz-date"], "20260602T064800Z");
    assert.equal(
      r2Get?.init.headers.Authorization,
      "AWS4-HMAC-SHA256 Credential=r2-access-key/20260602/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=f39ec2792c4a76f8f255291c67c9b6b0b2ac36458491056ca6d95056b4599985",
    );
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800000-state.png"), false);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800000-state.png.lineage.json"), true);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/_index.json"), true);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/manifest.json"), true);
    const manifest = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/manifest.json", "utf8"));
    assert.equal(manifest.bucket, "stfc-game-state");
    assert.equal(manifest.files[0].r2_key, "2026-06-02/064800000-state.png");
    assert.equal(manifest.files[0].sha256, "36bbe50ed96841d10443bcb670d6554f0a34b761be67ec9c4a8ad2c0c44ca42c");
    assert.equal(manifest.files[0].access, "signed-url-required");
    assert.equal(manifest.files[0].retention, "owner-decision-pending");
    assert.equal(manifest.files[0].verification, "retrieved-byte-match");
    assert.equal(manifest.files[0].verified_sha256, manifest.files[0].sha256);
    assert.equal(manifest.files[0].verified_size_bytes, 5);
    const lineage = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/064800000-state.png.lineage.json", "utf8"));
    assert.equal(lineage.r2_key, "2026-06-02/064800000-state.png");
    assert.equal(lineage.sha256, manifest.files[0].sha256);
    assert.equal(
      gitCalls.some((c) => c.args[0] === "add" && c.args[2] === "data/discord/game-state/2026-06-02/064800000-state.png"),
      false,
      "binary blob must not be staged",
    );
    assert.deepEqual(
      gitCalls.filter((c) => c.args[0] === "add").map((c) => c.args[2]).sort(),
      [
        "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
        "data/discord/game-state/2026-06-02/_index.json",
        "data/discord/game-state/2026-06-02/manifest.json",
      ],
    );
    const commit = gitCalls.find((c) => c.args[0] === "commit");
    assert.ok(commit?.args.includes("--no-verify"));
    assert.ok(commit?.stdin?.includes("data(game-state): after raid"));
    assert.ok(commit?.stdin?.includes("Manifest: data/discord/game-state/2026-06-02/manifest.json"));
    assert.ok(commit?.stdin?.includes("R2: stfc-game-state/2026-06-02/064800000-state.png"));
    assert.ok(commit?.stdin?.includes("Source: https://discord.com/channels/g1/c1/..."));
    assert.deepEqual(
      gitCalls.find((c) => c.args[0] === "push")?.args,
      ["push", "--no-verify", "origin", "HEAD:automation-state"],
    );
  });

  it("preserves game-state result when follow-up delivery times out", async () => {
    const mem = createMemFs();
    const posts: string[] = [];
    const stderr = makeStdout();

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => args[0] === "rev-parse" ? "abc123\n" : "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }

        posts.push(String(init.body ?? ""));
        if (posts.length === 1) {
          throw new Error("Discord POST timed out after 30000ms");
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 1);
    assert.equal(posts.length, 2);
    assert.match(posts[0] ?? "", /📁 Saved .*\/data\/discord\/game-state\/2026-06-02\/manifest.json/);
    assert.match(posts[0] ?? "", /R2 key: 2026-06-02\/064800000-state.png/);
    assert.match(posts[1] ?? "", /Discord delivery is unconfirmed/);
    assert.match(posts[1] ?? "", /Check Actions before retrying/);
    assert.match(posts[1] ?? "", /data\/discord\/game-state\/2026-06-02\/manifest.json/);
    assert.match(posts[1] ?? "", /R2 key: 2026-06-02\/064800000-state.png/);
    assert.match(stderr.text(), /Discord POST timed out after 30000ms/);
  });

  it("game-state preserves published capture metadata when reservation cleanup fails", async () => {
    const mem = createMemFs();
    const r2Methods: string[] = [];
    const gitCalls: string[][] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => {
        gitCalls.push(args);
        return args[0] === "rev-parse" ? "abc123\n" : "";
      },
      runArtifactHygieneImpl: async () => {},
      persistPrePutReservationImpl: async () => "reservation",
      clearPostOutcomeReservationImpl: async () => {
        throw new Error("reservation clear rejected");
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({
              "content-length": "5",
              "content-type": "image/png",
            }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        if (init.method === "GET") {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ content: "" }),
          };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.equal(gitCalls.some((args) => args[0] === "commit"), true);
    assert.equal(gitCalls.some((args) => args[0] === "push"), true);
    assert.equal(
      mem.files.has("data/discord/game-state/2026-06-02/manifest.json"),
      true,
    );
    assert.equal(
      mem.files.has(
        "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      ),
      true,
    );
    assert.match(
      discordPatch,
      /R2 capture published at stfc-game-state\/2026-06-02\/064800000-state\.png/,
    );
    assert.match(discordPatch, /reservation cleanup failed: reservation clear rejected/);
    assert.match(discordPatch, /manifest: data\/discord\/game-state\/2026-06-02\/manifest.json/);
    assert.match(discordPatch, /reconciliation required/);
  });

  it("game-state reports reservation cleanup failure after a rejected PUT", async () => {
    for (const scenario of [
      {
        status: 403,
        body: "upload denied",
        uploadError: /upload error: R2 upload failed: status 403 upload denied/,
      },
      {
        status: 412,
        body: "Precondition Failed",
        uploadError: /upload error: R2 upload rejected existing object at stfc-game-state\/2026-06-02\/064800000-state\.png/,
      },
    ]) {
      const mem = createMemFs();
      const r2Methods: string[] = [];
      const gitCalls: string[][] = [];
      let discordPatch = "";

      const code = await mod.runCli({
        env: baseEnv(gameStatePayload()),
        nowFn: () => new Date("2026-06-02T06:48:00Z"),
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        mkdirImpl: mem.mkdir,
        renameImpl: mem.rename,
        rmImpl: mem.rm,
        runGit: async (args) => {
          gitCalls.push(args);
          return "";
        },
        runArtifactHygieneImpl: async () => {},
        persistPrePutReservationImpl: async () => "reservation",
        clearPostOutcomeReservationImpl: async () => {
          throw new Error("reservation clear rejected");
        },
        fetchImpl: async (url: string, init: any) => {
          if (isHost(url, "cdn.discordapp.com")) {
            return {
              ok: true,
              status: 200,
              url,
              headers: createHeaders({
                "content-length": "5",
                "content-type": "image/png",
              }),
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          if (isHost(url, "account123.r2.cloudflarestorage.com")) {
            r2Methods.push(init.method);
            return {
              ok: false,
              status: scenario.status,
              text: async () => scenario.body,
            };
          }
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ content: "" }),
            };
          }
          discordPatch = String(init.body ?? "");
          return { ok: true, status: 200, text: async () => "{}" };
        },
        stdout: makeStdout().stream,
        stderr: makeStdout().stream,
      });

      assert.equal(code, 1);
      assert.deepEqual(r2Methods, ["PUT"]);
      assert.equal(mem.files.size, 0);
      assert.equal(gitCalls.some((args) => args[0] === "commit"), false);
      assert.match(
        discordPatch,
        /R2 upload failed for target stfc-game-state\/2026-06-02\/064800000-state\.png/,
      );
      assert.match(discordPatch, /reservation cleanup failed: reservation clear rejected/);
      assert.match(discordPatch, scenario.uploadError);
      assert.match(discordPatch, /reconciliation required/);
      assert.doesNotMatch(discordPatch, /without a confirmed object/);
    }
  });

  it("reloads daily metadata after pre-upload reservation recovery", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const peerEntry = {
      filename: "peer.png",
      captured_at: "2026-06-02T06:47:00Z",
      uploader: "peer",
      note: "peer capture",
      size_bytes: 3,
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/peer.png",
      sha256: "a".repeat(64),
    };
    const mem = createMemFs();
    let reservationPublishes = 0;

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => args[0] === "rev-parse" ? "abc123\n" : "",
      persistPrePutReservationImpl: async () => {
        reservationPublishes += 1;
        mem.files.set(indexPath, JSON.stringify({ files: [peerEntry] }));
        mem.files.set(manifestPath, JSON.stringify({
          version: 1,
          bucket: "stfc-game-state",
          files: [peerEntry],
        }));
        return "peer-reservation";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    assert.equal(reservationPublishes, 1);
    const index = JSON.parse(await mem.readFile(indexPath, "utf8"));
    const manifest = JSON.parse(await mem.readFile(manifestPath, "utf8"));
    assert.deepEqual(index.files.map((file: { filename: string }) => file.filename), [
      "peer.png",
      "064800000-state.png",
    ]);
    assert.deepEqual(manifest.files.map((file: { filename: string }) => file.filename), [
      "peer.png",
      "064800000-state.png",
    ]);
  });

  it("removes the request reservation after pre-PUT revalidation failure", async () => {
    const registryPath = "data/discord/game-state/_verification-reservations.json";
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const r2Key = "2026-06-02/064800000-state.png";

    for (const cleanupFails of [false, true]) {
      const mem = createMemFs();
      let r2Requests = 0;
      let pushes = 0;
      let discordResponse = "";
      const code = await mod.runCli({
        env: baseEnv(gameStatePayload()),
        nowFn: () => new Date("2026-06-02T06:48:00Z"),
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        mkdirImpl: mem.mkdir,
        renameImpl: mem.rename,
        rmImpl: mem.rm,
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") pushes += 1;
          return "";
        },
        persistPrePutReservationImpl: async () => {
          mem.files.set(registryPath, JSON.stringify({
            version: 1,
            reservations: [{ r2_key: r2Key }],
          }));
          mem.files.set(indexPath, JSON.stringify({
            files: Array.from({ length: 20 }, (_, index) => ({
              filename: `peer-${index}.png`,
              captured_at: "2026-06-02T06:47:00Z",
              uploader: "peer",
              note: "peer capture",
              size_bytes: 1,
            })),
          }));
          return "reservation";
        },
        ...(cleanupFails
          ? {
              clearPostOutcomeReservationImpl: async () => {
                throw new Error("cleanup push rejected");
              },
            }
          : {}),
        runArtifactHygieneImpl: async () => {},
        fetchImpl: async (url: string, init: any) => {
          if (isHost(url, "cdn.discordapp.com")) {
            return {
              ok: true,
              status: 200,
              url,
              headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          if (isHost(url, "account123.r2.cloudflarestorage.com")) {
            r2Requests += 1;
            return { ok: true, status: 200, text: async () => "" };
          }
          discordResponse = String(init.body);
          return { ok: true, status: 200, text: async () => "{}" };
        },
        stdout: makeStdout().stream,
        stderr: makeStdout().stream,
      });

      assert.equal(code, 1);
      assert.equal(r2Requests, 0);
      assert.match(discordResponse, /daily file cap exceeded \(20 files\)/);
      if (cleanupFails) {
        assert.match(discordResponse, /reservation cleanup failed: cleanup push rejected/);
      } else {
        assert.match(discordResponse, /reservation cleanup completed/);
        assert.equal(pushes, 1);
        assert.deepEqual(
          JSON.parse(await mem.readFile(registryPath, "utf8")).reservations,
          [],
        );
      }
    }
  });

  it("game-state verifies uploaded R2 bytes before writing git metadata", async () => {
    const mem = createMemFs();
    const r2Methods: string[] = [];
    const sideEffects: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: async (filePath, data) => {
        sideEffects.push(`write:${filePath}`);
        await mem.writeFile(filePath, data);
      },
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => {
        if (args[0] === "add") sideEffects.push(`git:${args[0]}`);
        if (args[0] === "rev-parse") return "abc123\n";
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            sideEffects.push("r2:verified");
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.ok(sideEffects.indexOf("r2:verified") < sideEffects.findIndex((item) => item.startsWith("write:")));
  });

  it("game-state rejects R2 byte mismatches and cleans up the uploaded object", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];
    const gitCalls: string[][] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({
        attachment: {
          url: "https://cdn.discordapp.com/attachments/1/2/test.png",
          filename: `${"long".repeat(25)}.png`,
          size: 5,
          content_type: "image/png",
        },
      })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async (args) => {
        gitCalls.push(args);
        return "";
      },
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("xxxxx"),
              text: async () => "",
            };
          }
          return { ok: true, status: init.method === "DELETE" ? 204 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET", "DELETE"]);
    assert.deepEqual(gitCalls, []);
    assert.match(discordPatch, /R2 verification failed: retrieved object SHA-256 mismatch/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.doesNotMatch(discordPatch, /cleanup: pending/);
    assert.doesNotMatch(discordPatch, /cleanup:/);
  });

  it("game-state rejects R2 size mismatches and cleans up the uploaded object", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcd"),
              text: async () => "",
            };
          }
          return { ok: true, status: init.method === "DELETE" ? 204 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET", "DELETE"]);
    assert.match(discordPatch, /R2 verification failed: retrieved object size mismatch/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.doesNotMatch(discordPatch, /cleanup: pending/);
  });

  it("game-state handles GET 404 and cleanup of a missing R2 object", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return { ok: false, status: 404, text: async () => "not found" };
          }
          return { ok: true, status: init.method === "DELETE" ? 404 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET", "DELETE"]);
    assert.match(discordPatch, /R2 verification failed: status 404/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.doesNotMatch(discordPatch, /cleanup: DELETE attempt may remove/);
  });

  it("game-state preserves an R2 object and records a reservation after GET timeout", async () => {
    const mem = createMemFs();
    const r2Methods: string[] = [];
    const gitCalls: string[][] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => {
        gitCalls.push(args);
        return args[0] === "rev-parse" ? "abc123" : "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            const error = new Error("response lost");
            error.name = "AbortError";
            throw error;
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.match(discordPatch, /R2 verification failed: request timed out/);
    assert.match(discordPatch, /stfc-game-state\/2026-06-02\/064800000-state\.png/);
    assert.match(discordPatch, /reconciliation required/);
    const index = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8"));
    assert.equal(index.files[0].status, "verification-preserved");
    assert.equal(index.files[0].r2_key, "2026-06-02/064800000-state.png");
    assert.equal(index.files[0].reconciliation, "required");
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/manifest.json"), false);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800000-state.png.lineage.json"), false);
    const registry = JSON.parse(await mem.readFile("data/discord/game-state/_verification-reservations.json", "utf8"));
    assert.equal(registry.reservations[0].r2_key, "2026-06-02/064800000-state.png");
    assert.equal(registry.reservations[0].filename_original, undefined);
    assert.equal(registry.reservations[0].guild_id, undefined);
    assert.equal(registry.reservations[0].channel_id, undefined);
    assert.equal(registry.reservations[0].source_url, undefined);
  });

  it("game-state preserves an R2 object after a GET network failure", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") throw new Error("network unavailable");
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.match(discordPatch, /R2 verification failed: network unavailable/);
  });

  it("game-state deletes an R2 object after a verification mismatch", async () => {
    const mem = createMemFs();
    let discordPatch = "";
    const r2Methods: string[] = [];
    let reservationClears = 0;

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      persistPrePutReservationImpl: async () => "reservation",
      clearPostOutcomeReservationImpl: async () => {
        reservationClears += 1;
        return "cleared";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("xxxxx"),
              text: async () => "",
            };
          }
          return { ok: true, status: init.method === "DELETE" ? 204 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET", "DELETE"]);
    assert.match(discordPatch, /R2 verification failed: retrieved object SHA-256 mismatch/);
    assert.match(discordPatch, /stfc-game-state\/2026-06-02\/064800000-state\.png/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.equal(mem.files.size, 0);
    assert.equal(reservationClears, 1);
  });

  it("game-state reports failed reservation cleanup after confirmed R2 deletion", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      persistPrePutReservationImpl: async () => "reservation",
      clearPostOutcomeReservationImpl: async () => {
        throw new Error("reservation push rejected");
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("xxxxx"),
              text: async () => "",
            };
          }
          return { ok: true, status: init.method === "DELETE" ? 204 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET", "DELETE"]);
    assert.match(discordPatch, /stfc-game-state\/2026-06-02\/064800000-state\.png/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.match(discordPatch, /reservation cleanup failed: reservation push rejected/);
    assert.match(discordPatch, /verification error: R2 verification failed/);
    assert.doesNotMatch(discordPatch, /cleanup: pending/);
  });

  it("game-state blocks uploads while a preserved R2 reservation exists", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const mem = createMemFs({
      [indexPath]: JSON.stringify({
        files: [{
          filename: "064800000-state.png",
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "111111111111111111",
          note: "reservation fixture",
          size_bytes: 5,
          status: "verification-preserved",
          r2_key: "2026-06-02/064800000-state.png",
          sha256: "abc",
          reconciliation: "required",
        }],
      }),
    });
    let r2Requests = 0;
    let cdnRequests = 0;
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async () => "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) cdnRequests++;
        if (isHost(url, "account123.r2.cloudflarestorage.com")) r2Requests++;
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.equal(cdnRequests, 0);
    assert.equal(r2Requests, 0);
    assert.match(discordPatch, /R2 reconciliation required before another capture/);
    assert.match(discordPatch, /2026-06-02\/064800000-state\.png/);
  });

  it("game-state blocks captures across midnight while a registry reservation remains", async () => {
    const registryPath = "data/discord/game-state/_verification-reservations.json";
    const mem = createMemFs({
      [registryPath]: JSON.stringify({
        version: 1,
        reservations: [{
          r2_key: "2026-06-02/064800000-state.png",
          filename_original: "state.png",
          reconciliation: "required",
        }],
      }),
    });
    let r2Requests = 0;
    let cdnRequests = 0;
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-03T00:01:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) cdnRequests++;
        if (isHost(url, "account123.r2.cloudflarestorage.com")) r2Requests++;
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.equal(cdnRequests, 0);
    assert.equal(r2Requests, 0);
    assert.match(discordPatch, /R2 reconciliation required before another capture/);
    assert.match(discordPatch, /2026-06-02\/064800000-state\.png/);
  });

  it("game-state preserves R2 objects when retrieval verification is denied", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return { ok: false, status: 403, text: async () => "forbidden" };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.match(discordPatch, /R2 verification failed: status 403 forbidden/);
  });

  it("game-state preserves R2 objects when retrieved bytes cannot be read", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => {
                throw new Error("socket closed before the response body completed");
              },
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.match(discordPatch, /R2 verification failed: retrieved object body could not be read/);
    assert.match(discordPatch, /cleanup: not attempted/);
  });

  it("game-state preserves an R2 object when the verification response has no byte reader", async () => {
    let discordPatch = "";
    const r2Methods: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      mkdirImpl: async () => {},
      renameImpl: async () => {},
      rmImpl: async () => {},
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          if (init.method === "GET") {
            return { ok: true, status: 200, text: async () => "" };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT", "GET"]);
    assert.match(discordPatch, /retrieved object has no byte body/);
    assert.match(discordPatch, /cleanup: not attempted/);
  });

  it("game-state same-second same-name uploads get unique filenames — no collision", async () => {
    const mem = createMemFs();
    const times = [
      new Date("2026-06-02T06:48:00.000Z"),
      new Date("2026-06-02T06:48:00.001Z"),
    ];
    let callIdx = 0;

    const makeUpload = () =>
      mod.runCli({
        env: baseEnv(gameStatePayload()),
        nowFn: () => times[callIdx++]!,
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        mkdirImpl: mem.mkdir,
        renameImpl: mem.rename,
        rmImpl: mem.rm,
        runGh: async () => "",
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          return "";
        },
        fetchImpl: async (url: string, init: any) => {
          if (isHost(url, "cdn.discordapp.com")) {
            return {
              ok: true,
              status: 200,
              url,
              headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          if (isHost(url, "account123.r2.cloudflarestorage.com")) {
            if (init.method === "GET") {
              return {
                ok: true,
                status: 200,
                arrayBuffer: async () => Buffer.from("abcde"),
                text: async () => "",
              };
            }
            return { ok: true, status: 200, text: async () => "" };
          }
          return { ok: true, status: 200, text: async () => "{}" };
        },
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });

    // Run sequentially — shared in-memory FS to test _index accumulation
    const code1 = await makeUpload();
    const code2 = await makeUpload();

    assert.equal(code1, 0);
    assert.equal(code2, 0);

    // Binary blobs are not committed locally — R2 keys differ, so no overwrite.
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800000-state.png"), false);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800001-state.png"), false);

    // Both lineage files exist
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800000-state.png.lineage.json"), true);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/064800001-state.png.lineage.json"), true);

    // _index.json accumulates 2 distinct entries
    const indexContent = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8"));
    assert.equal(indexContent.files.length, 2);
    const names = indexContent.files.map((f: { filename: string }) => f.filename);
    assert.ok(names.includes("064800000-state.png"), `expected 064800000-state.png in index, got: ${JSON.stringify(names)}`);
    assert.ok(names.includes("064800001-state.png"), `expected 064800001-state.png in index, got: ${JSON.stringify(names)}`);
    const manifestContent = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/manifest.json", "utf8"));
    assert.deepEqual(
      manifestContent.files.map((f: { r2_key: string }) => f.r2_key),
      ["2026-06-02/064800000-state.png", "2026-06-02/064800001-state.png"],
    );
  });

  it("game-state honors a bucket override in upload, manifest and lineage", async () => {
    const mem = createMemFs();
    const urls: string[] = [];
    const code = await mod.runCli({
      env: { ...baseEnv(gameStatePayload()), STFC_GAME_STATE_R2_BUCKET: "custom-game-state" },
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      fetchImpl: async (url: string) => {
        urls.push(url);
        return {
          ok: true, status: 200, url,
          headers: createHeaders({ "content-length": "5" }),
          arrayBuffer: async () => Buffer.from("abcde"),
          text: async () => "{}",
        };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });
    assert.equal(code, 0);
    const manifest = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/manifest.json", "utf8"));
    const lineage = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/064800000-state.png.lineage.json", "utf8"));
    assert.equal(manifest.bucket, "custom-game-state");
    assert.equal(manifest.files[0].r2_bucket, manifest.bucket);
    assert.equal(lineage.r2_bucket, manifest.bucket);
    assert.ok(urls.includes(`https://account123.r2.cloudflarestorage.com/${manifest.bucket}/${manifest.files[0].r2_key}`));
  });

  it("game-state lineage prefers member_handle when uploader_handle is absent", async () => {
    const mem = createMemFs();
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({
        uploader_handle: undefined,
        member_handle: "captain-picard",
        member: "12345",
      })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return {
            ok: true,
            status: 200,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const lineage = JSON.parse(await mem.readFile(
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "utf8",
    ));
    assert.equal(lineage.uploader_handle, "captain-picard");
  });

  it("game-state lineage falls back to uploader ID for GitHub-token-shaped handle", async () => {
    const mem = createMemFs();
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({
        uploader_handle: undefined,
        member_handle: "gh" + "p_" + "abcdefghijklmnopqrst",
        member: "12345",
      })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return {
            ok: true,
            status: 200,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const lineage = JSON.parse(await mem.readFile(
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "utf8",
    ));
    assert.equal(lineage.uploader_handle, "12345");
  });

  it("game-state lineage falls back to uploader ID for reserved Discord handle", async () => {
    const mem = createMemFs();
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({
        uploader_handle: undefined,
        member_handle: "discord_bot_token",
        member: "12345",
      })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return {
            ok: true,
            status: 200,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const lineage = JSON.parse(await mem.readFile(
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "utf8",
    ));
    assert.equal(lineage.uploader_handle, "12345");
  });

  it("game-state lineage falls back to uploader ID for GitHub-token-shaped handle", async () => {
    const mem = createMemFs();
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({
        uploader_handle: undefined,
        member_handle: "gh" + "p_" + "abcdefghijklmnopqrst",
        member: "12345",
      })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => args[0] === "rev-parse" ? "abc123" : "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return {
            ok: true,
            status: 200,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 0);
    const lineage = JSON.parse(await mem.readFile(
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "utf8",
    ));
    assert.equal(lineage.uploader_handle, "12345");
  });

  for (const manifest of [
    { bucket: "old-bucket", files: [{ filename: "old.png", r2_bucket: "old-bucket", r2_key: "old.png", sha256: "a".repeat(64) }] },
    { bucket: "stfc-game-state", files: [{ filename: "old.png", r2_bucket: "other-bucket", r2_key: "old.png", sha256: "a".repeat(64) }] },
    { files: [
      { filename: "old.png", r2_bucket: "stfc-game-state", r2_key: "old.png", sha256: "a".repeat(64) },
      { filename: "other.png", r2_bucket: "other-bucket", r2_key: "other.png", sha256: "b".repeat(64) },
    ] },
  ]) {
    it(`game-state rejects conflicting daily buckets before any side effects: ${JSON.stringify(manifest)}`, async () => {
      const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
      const original = JSON.stringify(manifest);
      const mem = createMemFs({ [manifestPath]: original });
      let effects = 0;
      const stderr = makeStdout();
      const code = await mod.runCli({
        env: baseEnv(gameStatePayload()),
        nowFn: () => new Date("2026-06-02T06:48:00Z"),
        readFileImpl: mem.readFile,
        writeFileImpl: async () => { effects++; },
        mkdirImpl: async () => { effects++; },
        runGit: async () => { effects++; return ""; },
        fetchImpl: async (url: string, init: any) => {
          if (isHost(url, "discord.com")) {
            assert.match(String(init.body), /daily manifest bucket mismatch/);
            return { ok: true, status: 200, text: async () => "{}" };
          }
          effects++;
          throw new Error("unexpected upload");
        },
        stdout: makeStdout().stream,
        stderr: stderr.stream,
      });
      assert.equal(code, 1);
      assert.match(stderr.text(), /daily manifest bucket mismatch/);
      assert.equal(effects, 0);
      assert.equal(await mem.readFile(manifestPath, "utf8"), original);
      await assert.rejects(mod.updateDailyManifestAtomic({
        manifestPath,
        entry: { filename: "new.png", r2_bucket: "stfc-game-state", r2_key: "new.png", sha256: "a".repeat(64), size_bytes: 5 },
        readFileImpl: mem.readFile,
        writeFileImpl: async () => { effects++; },
        renameImpl: async () => { effects++; },
      }), /daily manifest bucket mismatch/);
      assert.equal(effects, 0);
    });
  }

  it("game-state rejects unsupported manifest versions before side effects", async () => {
    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const original = JSON.stringify({
      version: 2,
      bucket: "stfc-game-state",
      files: [{ filename: "old.png", r2_bucket: "stfc-game-state", r2_key: "old.png" }],
      future_metadata: { retain: true },
    });
    const mem = createMemFs({ [manifestPath]: original });
    const effects: string[] = [];
    const gitCalls: string[][] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: async (filePath) => { effects.push(`write:${filePath}`); },
      mkdirImpl: async (dirPath) => { effects.push(`mkdir:${dirPath}`); },
      runGit: async (args) => { gitCalls.push(args); return ""; },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          effects.push("download");
          throw new Error("unsupported manifest must reject before download");
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          effects.push(`r2:${init.method}`);
          throw new Error("unsupported manifest must reject before R2 access");
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.match(discordPatch, /daily manifest version 2 is unsupported; supported version is 1/);
    assert.deepEqual(effects, []);
    assert.deepEqual(gitCalls, []);
    assert.equal(await mem.readFile(manifestPath, "utf8"), original);
  });

  for (const scenario of ["lost-ack", "uncertain", "not-published", "retry-lost-ack", "retry-uncertain"]) {
    it(`game-state push outcome ${scenario} preserves potentially published R2 objects`, async () => {
      const scratch = mkdtempSync(path.join(tmpdir(), "stfc-push-outcome-"));
      try {
        const remote = path.join(scratch, "remote.git");
        const writer = path.join(scratch, "writer");
        mkdirSync(writer);
        const git = async (cwd: string, args: string[], stdin?: string) => {
          const env = { ...process.env };
          for (const key of Object.keys(env)) {
            if (key.startsWith("GIT_")) delete env[key];
          }
          const execution = execFileAsync("git", args, { cwd, env, encoding: "utf8" });
          execution.child.stdin?.end(stdin);
          return (await execution).stdout.trim();
        };
        await git(scratch, ["init", "--bare", remote]);
        await git(writer, ["init", "-b", "automation-state"]);
        await git(writer, ["config", "user.name", "Test"]);
        await git(writer, ["config", "user.email", "test@example.invalid"]);
        await git(writer, ["remote", "add", "origin", remote]);
        writeFileSync(path.join(writer, "seed.txt"), "seed");
        await git(writer, ["add", "."]);
        await git(writer, ["commit", "--no-verify", "-m", "seed"]);
        await git(writer, ["push", "--no-verify", "origin", "HEAD:automation-state"]);
        const mem = createMemFs();
        const methods: string[] = [];
        const stderr = makeStdout();
        let attempts = 0;
        let reconciliations = 0;
        let response = "";
        const code = await mod.runCli({
          env: baseEnv(gameStatePayload()),
          nowFn: () => new Date("2026-06-02T06:48:00Z"),
          readFileImpl: mem.readFile,
          writeFileImpl: mem.writeFile,
          mkdirImpl: mem.mkdir,
          renameImpl: mem.rename,
          runGit: async (args, opts) => {
            if (args[0] === "commit") {
              for (const [name, content] of mem.files) {
                const target = path.join(writer, name);
                mkdirSync(path.dirname(target), { recursive: true });
                writeFileSync(target, content);
              }
              await git(writer, ["add", "data"]);
            }
            if (args[0] === "add") return "";
            if (args[0] === "push") {
              attempts++;
              if (scenario.startsWith("retry") && attempts === 1) throw new Error("non-fast-forward");
              if (scenario.endsWith("lost-ack") || scenario.endsWith("uncertain")) await git(writer, args);
              throw new Error("push acknowledgement lost");
            }
            if (args[0] === "-C") {
              if (scenario.endsWith("uncertain") && (!scenario.startsWith("retry") || attempts === 2)) throw new Error("remote unavailable");
              try {
                return await git(writer, args.slice(2));
              } catch (error) {
                if (args[2] === "merge-base" && (error as { code?: number }).code === 1) throw Object.assign(new Error("not published"), { code: 1 });
                throw error;
              }
            }
            return git(writer, args, opts?.stdin);
          },
          reconcileAutomationStateImpl: async () => { reconciliations++; return "rebased"; },
          fetchImpl: async (url: string, init: any) => {
            if (isHost(url, "account123.r2.cloudflarestorage.com")) methods.push(init.method);
            if (isHost(url, "discord.com")) response = String(init.body);
            return {
              ok: true, status: 200, url,
              headers: createHeaders({ "content-length": "5" }),
              arrayBuffer: async () => Buffer.from("abcde"), text: async () => "{}",
            };
          },
          stdout: makeStdout().stream, stderr: stderr.stream,
        });
        assert.equal(code, scenario.endsWith("lost-ack") ? 0 : 1, stderr.text());
        assert.deepEqual(
          methods,
          scenario === "not-published"
            ? ["PUT", "GET", "DELETE"]
            : ["PUT", "GET"],
        );
        assert.equal(
          attempts,
          scenario.endsWith("uncertain")
            ? (scenario.startsWith("retry") ? 3 : 2)
            : (scenario.startsWith("retry") ? 2 : 1),
        );
        assert.equal(reconciliations, scenario.startsWith("retry") ? 1 : 0);
        if (scenario !== "not-published") {
          const manifest = JSON.parse(await git(scratch, ["--git-dir", remote, "show", "refs/heads/automation-state:data/discord/game-state/2026-06-02/manifest.json"]));
          assert.equal(manifest.files[0].r2_key, "2026-06-02/064800000-state.png");
          assert.equal(manifest.files[0].r2_bucket, "stfc-game-state");
        }
        if (scenario.endsWith("uncertain")) {
          assert.match(
            stderr.text(),
            /R2 recovery: (?:possibly remaining at|preserved R2 object) stfc-game-state\/2026-06-02\/064800000-state.png/,
          );
          assert.match(
            response,
            /R2 recovery: (?:possibly remaining at|preserved R2 object) stfc-game-state\/2026-06-02\/064800000-state.png/,
          );
          const index = JSON.parse(await git(scratch, ["--git-dir", remote, "show", "refs/heads/automation-state:data/discord/game-state/2026-06-02/_index.json"]));
          assert.equal(index.files[0].status, "verification-preserved");
          assert.equal(index.files[0].r2_key, "2026-06-02/064800000-state.png");
          const registry = JSON.parse(await git(scratch, ["--git-dir", remote, "show", "refs/heads/automation-state:data/discord/game-state/_verification-reservations.json"]));
          assert.equal(registry.reservations[0].r2_key, "2026-06-02/064800000-state.png");
          assert.match(
            stderr.text(),
            /automation-state commit [0-9a-f]{40} remained uncertain after attempt [12]/,
          );
          assert.match(
            response,
            /automation-state commit [0-9a-f]{40} remained uncertain after attempt [12]/,
          );
          assert.match(stderr.text(), /remote unavailable|push acknowledgement lost/);
          assert.match(response, /remote unavailable|push acknowledgement lost/);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }

  it("game-state path traversal filename is sanitized and stays under target folder", async () => {
    const mem = createMemFs();
    const staged: string[] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({ attachment: { url: "https://cdn.discordapp.com/a", filename: "../../etc/passwd", size: 5 } })),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => {
        if (args[0] === "add") staged.push(args[2]!);
        if (args[0] === "rev-parse") return "abc123\n";
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 0);
    const stagedFile = staged.find((p) => p.endsWith("etcpasswd.lineage.json"));
    assert.ok(stagedFile && stagedFile.startsWith("data/discord/game-state/"));
    assert.equal(staged.some((p) => p.includes("..")), false);
  });

  it("game-state shell metachar filename falls back safely", async () => {
    const clean = mod.sanitizeFilename("';$()<>|\n\r\t");
    assert.equal(clean, "upload.bin");
  });

  it("game-state oversized attachment rejects and does not commit", async () => {
    const gitCalls: string[] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({ attachment: { url: "https://cdn.discordapp.com/a", filename: "x.png", size: 60 * 1024 * 1024 } })),
      runGh: async () => "",
      runGit: async (args) => {
        gitCalls.push(args[0]!);
        return "";
      },
      fetchImpl: async (_url: string, init: any) => {
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.equal(gitCalls.length, 0);
    assert.match(discordPatch, /❌ attachment exceeds 50MB limit/);
  });

  it("game-state missing R2 secrets rejects before download, upload, or git", async () => {
    const env = baseEnv(gameStatePayload());
    delete env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
    const gitCalls: string[] = [];
    const fetchedHosts: string[] = [];
    const discordMethods: string[] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env,
      runGh: async () => "",
      runGit: async (args) => {
        gitCalls.push(args[0]!);
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        fetchedHosts.push(new URL(url).hostname);
        discordMethods.push(init.method);
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.deepEqual(gitCalls, []);
    assert.deepEqual(fetchedHosts, ["discord.com"]);
    assert.deepEqual(discordMethods, ["POST"]);
    assert.match(discordPatch, /❌ Missing required R2 env var\(s\): CLOUDFLARE_R2_SECRET_ACCESS_KEY/);
  });

  it("game-state mismatched Content-Length rejects with follow-up and no commit", async () => {
    const gitCalls: string[] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({ attachment: { url: "https://cdn.discordapp.com/a", filename: "x.png", size: 5 } })),
      runGh: async () => "",
      runGit: async (args) => {
        gitCalls.push(args[0]!);
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "4", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcd"),
            text: async () => "",
          };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.equal(gitCalls.length, 0);
    assert.match(discordPatch, /❌ download failed: Content-Length does not match attachment.size/);
  });

  it("game-state R2 upload failures reject with follow-up and no commit", async () => {
    const gitCalls: string[] = [];
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      runGh: async () => "",
      runGit: async (args) => {
        gitCalls.push(args[0]!);
        return "";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          return { ok: false, status: 403, text: async () => "forbidden" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.equal(gitCalls.length, 0);
    assert.match(discordPatch, /❌ R2 upload failed: status 403 forbidden/);
    assert.match(discordPatch, /object location: stfc-game-state\/2026-06-02\/064800000-state\.png/);
  });

  it("game-state reports the R2 location after an accepted PUT times out without cleanup", async () => {
    const gitCalls: string[][] = [];
    const r2Methods: string[] = [];
    const acceptedObjects = new Set<string>();
    let discordPatch = "";
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => { throw new Error("metadata must not be written"); },
      runGit: async (args) => { gitCalls.push(args); return ""; },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Methods.push(init.method);
          const location = new URL(url).pathname.slice(1);
          acceptedObjects.add(location);
          const error = new Error("response was lost after the object was accepted");
          error.name = "AbortError";
          throw error;
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });

    assert.equal(code, 1);
    assert.deepEqual(r2Methods, ["PUT"], "the possibly persisted object must not be deleted");
    assert.deepEqual([...acceptedObjects], [
      "stfc-game-state/2026-06-02/064800000-state.png",
    ]);
    assert.deepEqual(gitCalls, []);
    assert.match(
      discordPatch,
      /R2 upload failed: request timed out; outcome uncertain; possible object at stfc-game-state\/2026-06-02\/064800000-state\.png/,
    );
    assert.doesNotMatch(discordPatch, /r2-(?:access|secret)-key/);
  });

  it("game-state daily caps are checked before downloading or uploading", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const mem = createMemFs({
      [indexPath]: JSON.stringify({
        files: Array.from({ length: 20 }, (_, index) => ({
          filename: `existing-${index}.png`,
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "existing",
          size_bytes: 1,
        })),
      }),
    });
    let r2Requests = 0;
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async () => "",
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          throw new Error("attachment must not be downloaded after cap rejection");
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          r2Requests += 1;
          return { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.equal(r2Requests, 0);
    assert.match(discordPatch, /daily file cap exceeded \(20 files\)/);
  });

  it("game-state removes an uploaded R2 object if metadata persistence fails", async () => {
    const mem = createMemFs();
    const methods: string[] = [];
    let discordPatch = "";
    const gitCalls: string[][] = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: async (filePath, data) => {
        if (filePath.endsWith(".lineage.json")) {
          throw fsError("EIO", "disk write failed");
        }
        await mem.writeFile(filePath, data);
      },
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async (args) => {
        gitCalls.push(args);
        return "";
      },
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          methods.push(init.method);
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: init.method === "DELETE" ? 204 : 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.deepEqual(methods, ["PUT", "GET", "DELETE"]);
    assert.deepEqual(gitCalls, []);
    assert.match(discordPatch, /R2 recovery: object location stfc-game-state\/2026-06-02\/064800000-state\.png/);
    assert.match(discordPatch, /cleanup status: succeeded/);
    assert.match(discordPatch, /save failed: disk write failed/);
  });

  it("game-state reports both persistence and R2 cleanup failures", async () => {
    const mem = createMemFs();
    let discordPatch = "";
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: async (filePath, data) => {
        if (filePath.endsWith(".lineage.json")) {
          throw fsError("EIO", `disk write failed ${"m".repeat(2400)}`);
        }
        await mem.writeFile(filePath, data);
      },
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGit: async () => "",
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return init.method === "DELETE"
            ? { ok: false, status: 403, text: async () => "delete denied" }
            : { ok: true, status: 200, text: async () => "" };
        }
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.match(discordPatch, /disk write failed/);
    assert.match(discordPatch, /cleanup status: failed/);
    assert.match(
      discordPatch,
      /R2 recovery: possibly remaining at stfc-game-state\/2026-06-02\/064800000-state\.png/,
    );
    assert.match(discordPatch, /reconciliation required/);
    const index = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8"));
    assert.equal(index.files[0].status, "verification-preserved");
    assert.equal(index.files[0].r2_key, "2026-06-02/064800000-state.png");
    const registry = JSON.parse(await mem.readFile("data/discord/game-state/_verification-reservations.json", "utf8"));
    assert.equal(registry.reservations[0].r2_key, "2026-06-02/064800000-state.png");
  });

  it("R2 GET verification signs a bodyless read and hashes response bytes", async () => {
    let captured: any;
    const result = await mod.getR2Object({
      config: {
        accountId: "account123",
        accessKeyId: "r2-access-key",
        secretAccessKey: "r2-secret-key",
        bucket: "stfc-game-state",
      },
      key: "2026-06-02/state.png",
      now: new Date("2026-06-02T06:48:00Z"),
      fetchImpl: async (_url, init) => {
        captured = init;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => Buffer.from("abcde"),
        };
      },
    });
    assert.equal(captured.method, "GET");
    assert.equal(captured.body, undefined);
    assert.equal(result.sha256, "36bbe50ed96841d10443bcb670d6554f0a34b761be67ec9c4a8ad2c0c44ca42c");
    assert.equal(result.size, 5);
  });

  it("R2 conditional PUT signs If-None-Match and rejects an existing object", async () => {
    let capturedHeaders: Record<string, string> | undefined;
    await assert.rejects(
      mod.uploadR2Object({
        config: {
          accountId: "account123",
          accessKeyId: "r2-access-key",
          secretAccessKey: "r2-secret-key",
          bucket: "stfc-game-state",
        },
        key: "2026-06-02/state.png",
        buffer: Buffer.from("abcde"),
        contentType: "image/png",
        ifNoneMatch: "*",
        now: new Date("2026-06-02T06:48:00Z"),
        fetchImpl: async (_url, init) => {
          capturedHeaders = init.headers;
          return { ok: false, status: 412, text: async () => "Precondition Failed" };
        },
      }),
      /rejected existing object/,
    );
    assert.equal(capturedHeaders?.["If-None-Match"], "*");
    assert.match(capturedHeaders?.Authorization ?? "", /SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date/);
  });

  it("game-state R2 uploads time out and abort their network request", async () => {
    await assert.rejects(
      mod.uploadR2Object({
        config: {
          accountId: "account123",
          accessKeyId: "r2-access-key",
          secretAccessKey: "r2-secret-key",
          bucket: "stfc-game-state",
        },
        key: "2026-06-02/state.png",
        buffer: Buffer.from("abcde"),
        contentType: "image/png",
        now: new Date("2026-06-02T06:48:00Z"),
        timeoutMs: 5,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const error = new Error("request aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        }),
      }),
      /R2 upload failed: request timed out/,
    );
  });

  it("game-state rejects non-Discord CDN URL", async () => {
    let discordPatch = "";

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload({ attachment: { url: "https://evil.example.com/a.png", filename: "x.png", size: 5 } })),
      runGh: async () => "",
      runGit: async () => "",
      fetchImpl: async (_url: string, init: any) => {
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.match(discordPatch, /❌ attachment.url must use Discord CDN hostname/);
  });

  it("game-state rejects guilds outside ALLOWED_GUILD_IDS", async () => {
    let discordPatch = "";

    const env = baseEnv(gameStatePayload({ guild_id: "g9" }));
    env.ALLOWED_GUILD_IDS = "g1,g2";

    const code = await mod.runCli({
      env,
      runGh: async () => "",
      runGit: async () => "",
      fetchImpl: async (_url: string, init: any) => {
        discordPatch = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
    assert.match(discordPatch, /❌ guild is not allowlisted for game-state/);
  });

  it("game-state index update is atomic via temp-file rename", async () => {
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];
    const mem = createMemFs({
      "data/discord/game-state/2026-06-02/_index.json": JSON.stringify({ files: [] }),
    });

    const out = await mod.updateDailyIndexAtomic({
      indexPath: "data/discord/game-state/2026-06-02/_index.json",
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 5,
      },
      readFileImpl: mem.readFile,
      writeFileImpl: async (p, d) => {
        writes.push(p);
        await mem.writeFile(p, d);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
        await mem.rename(from, to);
      },
    });

    assert.equal(writes.some((p) => p.endsWith("_index.json.tmp")), true);
    assert.deepEqual(renames, [{ from: "data/discord/game-state/2026-06-02/_index.json.tmp", to: "data/discord/game-state/2026-06-02/_index.json" }]);
    assert.equal(out.files.length, 1);
    assert.equal(mem.files.has("data/discord/game-state/2026-06-02/_index.json.tmp"), false);
  });

  it("game-state index starts fresh when the index is missing", async () => {
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];
    let tempContent = "";
    const entry = {
      filename: "064800-state.png",
      captured_at: "2026-06-02T06:48:00Z",
      uploader: "captain",
      note: "test",
      size_bytes: 5,
    };

    const out = await mod.updateDailyIndexAtomic({
      indexPath: "data/discord/game-state/2026-06-02/_index.json",
      entry,
      readFileImpl: async () => {
        throw fsError("ENOENT");
      },
      writeFileImpl: async (path, data) => {
        writes.push(path);
        tempContent = data;
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    });

    assert.deepEqual(out.files, [entry]);
    assert.deepEqual(writes, ["data/discord/game-state/2026-06-02/_index.json.tmp"]);
    assert.deepEqual(renames, [{
      from: "data/discord/game-state/2026-06-02/_index.json.tmp",
      to: "data/discord/game-state/2026-06-02/_index.json",
    }]);
    assert.deepEqual(JSON.parse(tempContent), { files: [entry] });
  });

  it("game-state manifest starts fresh only when the manifest is missing", async () => {
    let tempContent = "";
    const entry = {
      filename: "064800-state.png",
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/064800-state.png",
      sha256: "a".repeat(64),
      size_bytes: 5,
    };
    const out = await mod.updateDailyManifestAtomic({
      manifestPath: "data/discord/game-state/2026-06-02/manifest.json",
      entry,
      readFileImpl: async () => {
        throw fsError("ENOENT");
      },
      writeFileImpl: async (_path, data) => {
        tempContent = data;
      },
      renameImpl: async () => {},
    });

    assert.deepEqual(out.files, [entry]);
    assert.deepEqual(JSON.parse(tempContent), {
      version: 1,
      bucket: "stfc-game-state",
      files: [entry],
    });
  });

  it("game-state readers preserve sparse historical migration metadata", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const index = {
      files: [{
        filename: "historical.png",
        size_bytes: 5,
        sha256: "a".repeat(64),
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/historical.png",
        migration_source: "historical-automation-state-git",
      }],
    };
    let indexOutput = "";
    const newIndexEntry = {
      filename: "current.png",
      captured_at: "2026-06-02T07:00:00Z",
      uploader: "111111111111111111",
      note: "current",
      size_bytes: 3,
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/current.png",
      sha256: "b".repeat(64),
    };
    const updatedIndex = await mod.updateDailyIndexAtomic({
      indexPath,
      entry: newIndexEntry,
      readFileImpl: async () => JSON.stringify(index),
      writeFileImpl: async (_path, data) => { indexOutput = data; },
      renameImpl: async () => {},
    });
    assert.equal(updatedIndex.files.length, 2);
    assert.equal(JSON.parse(indexOutput).files[0].migration_source, "historical-automation-state-git");

    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const manifest = {
      version: 1,
      bucket: "stfc-game-state",
      files: [{
        filename: "historical.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/historical.png",
      }],
    };
    let manifestOutput = "";
    const updatedManifest = await mod.updateDailyManifestAtomic({
      manifestPath,
      entry: {
        filename: "current.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/current.png",
        sha256: "b".repeat(64),
        size_bytes: 3,
      },
      readFileImpl: async () => JSON.stringify(manifest),
      writeFileImpl: async (_path, data) => { manifestOutput = data; },
      renameImpl: async () => {},
    });
    assert.equal(updatedManifest.files.length, 2);
    assert.equal(JSON.parse(manifestOutput).files[0].sha256, undefined);
  });

  it("game-state manifest rejects unsupported versions without rewriting future fields", async () => {
    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const original = JSON.stringify({
      version: 2,
      bucket: "stfc-game-state",
      files: [],
      future_metadata: { retain: true },
    });
    const writes: string[] = [];
    const renames: string[] = [];

    await assert.rejects(mod.updateDailyManifestAtomic({
      manifestPath,
      entry: {
        filename: "064800-state.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/064800-state.png",
        sha256: "a".repeat(64),
        size_bytes: 5,
      },
      readFileImpl: async () => original,
      writeFileImpl: async (filePath) => { writes.push(filePath); },
      renameImpl: async (from, to) => { renames.push(`${from}:${to}`); },
    }), /daily manifest version 2 is unsupported; supported version is 1/);

    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
    assert.equal(original, JSON.stringify({
      version: 2,
      bucket: "stfc-game-state",
      files: [],
      future_metadata: { retain: true },
    }));
  });

  it("game-state manifest rejects existing entries with malformed SHA-256 before side effects", async () => {
    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const original = JSON.stringify({
      version: 1,
      bucket: "stfc-game-state",
      files: [{
        filename: "old.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/old.png",
        sha256: "abc123",
      }],
    });
    const writes: string[] = [];
    const renames: string[] = [];

    await assert.rejects(mod.updateDailyManifestAtomic({
      manifestPath,
      entry: {
        filename: "064800-state.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/064800-state.png",
        sha256: "a".repeat(64),
        size_bytes: 5,
      },
      readFileImpl: async () => original,
      writeFileImpl: async (filePath) => { writes.push(filePath); },
      renameImpl: async (from, to) => { renames.push(`${from}:${to}`); },
    }), /daily manifest is malformed: invalid file entry/);

    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state manifest preserves unknown fields in supported version 1 documents", async () => {
    const entry = {
      filename: "064800-state.png",
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/064800-state.png",
      sha256: "a".repeat(64),
      size_bytes: 5,
    };
    const original = {
      version: 1,
      bucket: "stfc-game-state",
      files: [{ filename: "old.png", r2_bucket: "stfc-game-state", r2_key: "old.png", sha256: "b".repeat(64), future_file_field: true }],
      future_metadata: { retain: true },
    };
    let tempContent = "";

    await mod.updateDailyManifestAtomic({
      manifestPath: "data/discord/game-state/2026-06-02/manifest.json",
      entry,
      readFileImpl: async () => JSON.stringify(original),
      writeFileImpl: async (_path, data) => { tempContent = data; },
      renameImpl: async () => {},
    });

    assert.deepEqual(JSON.parse(tempContent), {
      ...original,
      files: [...original.files, entry],
    });
  });

  it("game-state manifest preserves malformed content and propagates read errors", async () => {
    const manifestPath = "data/discord/game-state/2026-06-02/manifest.json";
    const original = "{ malformed";
    const writes: string[] = [];
    const renames: string[] = [];
    const entry = {
      filename: "064800-state.png",
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/064800-state.png",
      sha256: "a".repeat(64),
      size_bytes: 5,
    };

    await assert.rejects(mod.updateDailyManifestAtomic({
      manifestPath,
      entry,
      readFileImpl: async () => original,
      writeFileImpl: async (filePath) => {
        writes.push(filePath);
      },
      renameImpl: async (from, to) => {
        renames.push(`${from}:${to}`);
      },
    }), SyntaxError);
    await assert.rejects(mod.updateDailyManifestAtomic({
      manifestPath,
      entry,
      readFileImpl: async () => {
        throw fsError("EIO", "manifest read failed");
      },
      writeFileImpl: async (filePath) => {
        writes.push(filePath);
      },
      renameImpl: async (from, to) => {
        renames.push(`${from}:${to}`);
      },
    }), /manifest read failed/);

    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state manifest rejects a document without a files array", async () => {
    const writes: string[] = [];
    await assert.rejects(mod.updateDailyManifestAtomic({
      manifestPath: "data/discord/game-state/2026-06-02/manifest.json",
      entry: {
        filename: "064800-state.png",
        r2_bucket: "stfc-game-state",
        r2_key: "2026-06-02/064800-state.png",
        sha256: "a".repeat(64),
        size_bytes: 5,
      },
      readFileImpl: async () => JSON.stringify({ entries: [] }),
      writeFileImpl: async (filePath) => {
        writes.push(filePath);
      },
      renameImpl: async () => {},
    }), /daily manifest is malformed: expected a files array/);

    assert.deepEqual(writes, []);
  });

  it("game-state index preserves malformed JSON without writing", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const original = "{ malformed";
    const mem = createMemFs({ [indexPath]: original });
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];

    await assert.rejects(mod.updateDailyIndexAtomic({
      indexPath,
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 5,
      },
      readFileImpl: mem.readFile,
      writeFileImpl: async (path) => {
        writes.push(path);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    }), SyntaxError);

    assert.equal(mem.files.get(indexPath), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state index preserves existing data when reading fails for a reason other than ENOENT", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const original = JSON.stringify({
      files: [{
        filename: "existing.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "existing",
        size_bytes: 5,
      }],
    });
    const mem = createMemFs({ [indexPath]: original });
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];

    await assert.rejects(mod.updateDailyIndexAtomic({
      indexPath,
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 5,
      },
      readFileImpl: async () => {
        throw fsError("EIO", "disk read failed");
      },
      writeFileImpl: async (path) => {
        writes.push(path);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    }), /disk read failed/);

    assert.equal(mem.files.get(indexPath), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state index rejects a valid JSON document without a files array", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const original = JSON.stringify({ entries: [] });
    const mem = createMemFs({ [indexPath]: original });
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];

    await assert.rejects(mod.updateDailyIndexAtomic({
      indexPath,
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 5,
      },
      readFileImpl: mem.readFile,
      writeFileImpl: async (path) => {
        writes.push(path);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    }), /daily index is malformed: expected a files array/);

    assert.equal(mem.files.get(indexPath), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state index file cap uses the existing manifest", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const existingFiles = Array.from({ length: 20 }, (_, index) => ({
      filename: `existing-${index}.png`,
      captured_at: "2026-06-02T06:48:00Z",
      uploader: "captain",
      note: "existing",
      size_bytes: 1,
    }));
    const original = JSON.stringify({ files: existingFiles });
    const mem = createMemFs({ [indexPath]: original });
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];

    await assert.rejects(mod.updateDailyIndexAtomic({
      indexPath,
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 5,
      },
      readFileImpl: mem.readFile,
      writeFileImpl: async (path) => {
        writes.push(path);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    }), /daily file cap exceeded \(20 files\)/);

    assert.equal(mem.files.get(indexPath), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state index byte cap uses the existing manifest", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const original = JSON.stringify({
      files: [{
        filename: "existing.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "existing",
        size_bytes: 100 * 1024 * 1024,
      }],
    });
    const mem = createMemFs({ [indexPath]: original });
    const writes: string[] = [];
    const renames: Array<{ from: string; to: string }> = [];

    await assert.rejects(mod.updateDailyIndexAtomic({
      indexPath,
      entry: {
        filename: "064800-state.png",
        captured_at: "2026-06-02T06:48:00Z",
        uploader: "captain",
        note: "test",
        size_bytes: 1,
      },
      readFileImpl: mem.readFile,
      writeFileImpl: async (path) => {
        writes.push(path);
      },
      renameImpl: async (from, to) => {
        renames.push({ from, to });
      },
    }), /daily byte cap exceeded \(104857600 bytes\)/);

    assert.equal(mem.files.get(indexPath), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(renames, []);
  });

  it("game-state index rejects entries that cannot be counted safely", async () => {
    const indexPath = "data/discord/game-state/2026-06-02/_index.json";
    const malformedManifests = [
      {
        name: "null entries",
        raw: JSON.stringify({ files: Array.from({ length: 20 }, () => null) }),
      },
      {
        name: "missing size_bytes",
        raw: JSON.stringify({
          files: [{
            filename: "missing-size.png",
            captured_at: "2026-06-02T06:48:00Z",
            uploader: "captain",
            note: "existing",
          }],
        }),
      },
      {
        name: "string size_bytes",
        raw: JSON.stringify({
          files: [{
            filename: "string-size.png",
            captured_at: "2026-06-02T06:48:00Z",
            uploader: "captain",
            note: "existing",
            size_bytes: "5",
          }],
        }),
      },
      {
        name: "non-finite size_bytes",
        raw: '{"files":[{"filename":"infinite-size.png","captured_at":"2026-06-02T06:48:00Z","uploader":"captain","note":"existing","size_bytes":1e400}]}',
      },
      {
        name: "negative size_bytes",
        raw: JSON.stringify({
          files: [{
            filename: "negative-size.png",
            captured_at: "2026-06-02T06:48:00Z",
            uploader: "captain",
            note: "existing",
            size_bytes: -1,
          }],
        }),
      },
    ];

    for (const malformed of malformedManifests) {
      const mem = createMemFs({ [indexPath]: malformed.raw });
      const writes: string[] = [];
      const renames: Array<{ from: string; to: string }> = [];

      await assert.rejects(mod.updateDailyIndexAtomic({
        indexPath,
        entry: {
          filename: "064800-state.png",
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "test",
          size_bytes: 5,
        },
        readFileImpl: mem.readFile,
        writeFileImpl: async (path) => {
          writes.push(path);
        },
        renameImpl: async (from, to) => {
          renames.push({ from, to });
        },
      }), /daily index is malformed: invalid file entry/);

      assert.equal(mem.files.get(indexPath), malformed.raw, malformed.name);
      assert.deepEqual(writes, [], malformed.name);
      assert.deepEqual(renames, [], malformed.name);
    }
  });

  it("game-state push race retries and preserves the upload commit", async () => {
    const mem = createMemFs();
    const calls: string[][] = [];
    let pushAttempts = 0;
    const reconcileCalls: Array<{ stateDir: string; ref: string; relativePaths: string[] }> = [];

    const code = await mod.runCli({
      env: baseEnv(gameStatePayload()),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      mkdirImpl: mem.mkdir,
      renameImpl: mem.rename,
      rmImpl: mem.rm,
      runGh: async () => "",
      runGit: async (args) => {
        calls.push(args);
        if (args[2] === "merge-base") throw Object.assign(new Error("not published"), { code: 1 });
        if (args[0] === "push") {
          pushAttempts += 1;
          if (pushAttempts === 1) throw new Error("git push failed: non-fast-forward");
        }
        if (args[0] === "rev-parse") return "abc123\n";
        return "";
      },
      reconcileAutomationStateImpl: async (args) => {
        reconcileCalls.push(args);
        return "replayed";
      },
      fetchImpl: async (url: string, init: any) => {
        if (isHost(url, "cdn.discordapp.com")) {
          return {
            ok: true,
            status: 200,
            url,
            headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
            arrayBuffer: async () => Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (isHost(url, "account123.r2.cloudflarestorage.com")) {
          if (init.method === "GET") {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.from("abcde"),
              text: async () => "",
            };
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 0);
    assert.equal(pushAttempts, 2);
    assert.equal(reconcileCalls.length, 1);
    assert.equal(reconcileCalls[0]?.ref, "automation-state");
    assert.deepEqual(reconcileCalls[0]?.relativePaths.sort(), [
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "data/discord/game-state/2026-06-02/_index.json",
      "data/discord/game-state/2026-06-02/manifest.json",
    ]);
  });

  it("unknown command returns a helpful unknown message", async () => {
    const stdout = makeStdout();
    const stderr = makeStdout();
    let postedBody = "";

    const code = await mod.runCli({
      env: baseEnv({ command: "not-a-real-command", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => "",
      runGh: async () => {
        throw new Error("should not call gh for unknown command");
      },
      runGit: async () => "",
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () => "{}",
        };
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0, stderr.text());
    assert.match(postedBody, /Unknown command: not-a-real-command/);
  });

  it("case-variant game-state over-serializes on the writer lock but still cannot write", async () => {
    // GitHub's `==` and its concurrency group names are case-insensitive, so
    // `GAME-STATE` resolves to the shared stfc-gift-redeemer group (it
    // over-serializes rather than escaping the lock). The handler dispatches
    // on exact lower-case strings, so it must refuse to write for it —
    // that is what makes the over-serialization harmless.
    const stdout = makeStdout();
    const stderr = makeStdout();
    const gitCalls: string[][] = [];
    let postedBody = "";

    const code = await mod.runCli({
      env: baseEnv({ ...gameStatePayload(), command: "GAME-STATE" }),
      readFileImpl: async () => "",
      runGh: async () => {
        throw new Error("should not call gh for an unknown command");
      },
      runGit: async (args) => {
        gitCalls.push(args);
        return "";
      },
      fetchImpl: async (_url, init: any) => {
        postedBody = String(init.body ?? "");
        return {
          ok: true,
          status: 200,
          text: async () => "{}",
        };
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0, stderr.text());
    assert.match(postedBody, /Unknown command: GAME-STATE/);
    assert.deepEqual(gitCalls, [], "a case-variant command must never reach git");
  });

  it("Discord POST 5xx causes non-zero exit", async () => {
    const code = await mod.runCli({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => "line1",
      runGh: async () => "",
      runGit: async () => "",
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ message: "Internal error", code: 50013 }),
      }),
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    assert.equal(code, 1);
  });

  it("missing payload fields fail clearly", async () => {
    const stderr = makeStdout();

    const code = await mod.runCli({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok" }),
      readFileImpl: async () => "",
      runGh: async () => "",
      runGit: async () => "",
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: { write: () => {} },
      stderr: stderr.stream,
    });

    assert.equal(code, 1);
    assert.match(stderr.text(), /Missing required client_payload field\(s\): application_id/);
  });

  it("resolveResponseText defaults readFileImpl when omitted for redeem-status", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "stfc-discord-status-"));
    try {
      const historyPath = path.join(tmpDir, "redeem-history.md");
      writeFileSync(
        historyPath,
        [
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          "| 2026-11-25 | 03:00 | Main | Claimed 2 gifts |",
          "",
        ].join("\n"),
        "utf8",
      );

      const text = await mod.resolveResponseText({
        payload: {
          command: "redeem-status",
          interaction_token: "tok",
          application_id: "app",
        },
        repo: "Jamula/stfc",
        workflowRef: "main",
        stateRef: "automation-state",
        serverUrl: "https://github.com",
        historyPath,
      });

      assert.match(text, /Claimed 2 gifts/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
