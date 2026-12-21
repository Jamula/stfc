import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const mod = await import("../../scripts/discord-handler.ts");

const REGISTRY = "data/discord/game-state/_verification-reservations.json";
const SHA = "a".repeat(64);
const cliSuffix = process.platform === "win32" ? ".exe" : "";
let fakeBinRoot: string | undefined;

function fakeBin(): string {
  if (!fakeBinRoot) {
    fakeBinRoot = mkdtempSync(path.join(tmpdir(), "stfc-discord-handler-fakes-"));
  }
  return fakeBinRoot;
}

function removeFakeBin(): void {
  if (!fakeBinRoot) return;
  rmSync(fakeBinRoot, { recursive: true, force: true });
  fakeBinRoot = undefined;
}

const r2Config = {
  accountId: "account123",
  accessKeyId: "r2-access-key",
  secretAccessKey: "r2-secret-key",
  bucket: "stfc-game-state",
};

function cliPath(dir: string, name: string): string {
  return path.join(dir, `${name}${cliSuffix}`);
}

function installPublishedCli(bin: string): void {
  const gitExe = cliPath(bin, "git");
  const ghExe = cliPath(bin, "gh");
  if (existsSync(gitExe) && existsSync(ghExe)) return;
  mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    installWindowsCli(bin, gitExe);
  } else {
    installNodeCli(bin, gitExe, "git");
    installNodeCli(bin, ghExe, "gh");
  }
  if (process.platform === "win32") return;
  chmodSync(gitExe, 0o755);
  chmodSync(ghExe, 0o755);
}

function installNodeCli(bin: string, destination: string, role: "git" | "gh"): void {
  const script = path.join(bin, "fake-cli.js");
  if (!existsSync(script)) {
    writeFileSync(script, [
      "const role = String(process.env.FAKE_ROLE || \"\").toLowerCase();",
      "function finish() {",
      "  process.stderr.write(\"fake-cli\\n\");",
      "  if (process.env.FAKE_CLI_EXIT === \"1\") {",
      "    process.stderr.write(\"fake failure\\n\");",
      "    process.exit(1);",
      "  }",
      "  process.stdout.write(role === \"gh\" ? \"{}\\n\" : \"abc123\\n\");",
      "  process.exit(0);",
      "}",
      "if (role === \"git\") {",
      "  process.stdin.on(\"data\", function () {});",
      "  process.stdin.on(\"end\", finish);",
      "} else {",
      "  finish();",
      "}",
      "",
    ].join("\n"));
  }
  writeFileSync(destination, [
    "#!/bin/sh",
    `export FAKE_ROLE=${role}`,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"`,
    "",
  ].join("\n"));
}

function installWindowsCli(bin: string, gitExe: string): void {
  const source = path.join(bin, "FakeCli.cs");
  writeFileSync(source, [
    "using System;",
    "using System.IO;",
    "class Program {",
    "  static int Main() {",
    "    string invoked = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();",
    "    if (invoked == \"git\") {",
    "      using (Stream input = Console.OpenStandardInput()) input.CopyTo(Stream.Null);",
    "    }",
    "    Console.Error.WriteLine(\"fake-cli\");",
    "    if (Environment.GetEnvironmentVariable(\"FAKE_CLI_EXIT\") == \"1\") {",
    "      Console.Error.WriteLine(\"fake failure\");",
    "      return 1;",
    "    }",
    "    Console.Out.WriteLine(invoked == \"gh\" ? \"{}\" : \"abc123\");",
    "    return 0;",
    "  }",
    "}",
    "",
  ].join("\n"));
  const compiler = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!existsSync(compiler)) {
    throw new Error("Windows fake CLI needs the built-in Framework csc.exe, not the .NET SDK");
  }
  const compiled = spawnSync(compiler, ["/nologo", `/out:${gitExe}`, source], { encoding: "utf8" });
  if (compiled.status !== 0) {
    throw new Error(compiled.stdout || compiled.stderr || "csc failed");
  }
  copyFileSync(gitExe, path.join(bin, "gh.exe"));
}

function makeStdout() {
  const chunks: string[] = [];
  return {
    stream: { write: (s: string) => void chunks.push(s) },
    text: () => chunks.join(""),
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

function urlsIn(text: string): URL[] {
  const urls: URL[] = [];
  for (const scheme of ["https://", "http://"]) {
    let from = 0;
    while (from < text.length) {
      const start = text.indexOf(scheme, from);
      if (start < 0) break;
      let end = start + scheme.length;
      while (end < text.length && !" \t\r\n\"'<>".includes(text[end] ?? "")) end += 1;
      const token = text.slice(start, end).replace(/[),.;]+$/g, "");
      if (URL.canParse(token)) urls.push(new URL(token));
      from = start + scheme.length;
    }
  }
  return urls;
}

function createMemFs(initial: Record<string, string> = {}) {
  const files = new Map<string, Buffer | string>();
  for (const [key, value] of Object.entries(initial)) files.set(key, value);
  return {
    files,
    async readFile(filePath: string, _enc: string) {
      if (!files.has(filePath)) throw fsError("ENOENT");
      const value = files.get(filePath)!;
      return Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    },
    async writeFile(filePath: string, data: unknown) {
      files.set(filePath, Buffer.isBuffer(data) ? data : String(data));
    },
    async mkdir(_filePath: string, _opts?: unknown) {
      return;
    },
    async rename(from: string, to: string) {
      if (!files.has(from)) throw fsError("ENOENT");
      const value = files.get(from)!;
      files.delete(from);
      files.set(to, value);
    },
    async rm(filePath: string, _opts?: unknown) {
      files.delete(filePath);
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
    uploader_handle: "captain",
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

function baseEnv(payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}) {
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
    ...extra,
  };
}

function cdnResponse(body = Buffer.from("abcde"), extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    url: "https://cdn.discordapp.com/attachments/1/2/test.png",
    headers: createHeaders({
      "content-length": String(body.length),
      "content-type": "image/png",
    }),
    arrayBuffer: async () => body,
    text: async () => "",
    ...extra,
  };
}

async function silentGit(args: string[]): Promise<string> {
  return args[0] === "rev-parse" ? "abc123\n" : "";
}

async function runGameState(options: {
  payload?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  mem?: ReturnType<typeof createMemFs>;
  fetchImpl: (url: string, init: any) => Promise<any>;
  runGit?: (args: string[], opts?: { stdin?: string }) => Promise<string>;
  writeFileImpl?: (filePath: string, data: any, enc?: BufferEncoding) => Promise<void>;
  readFileImpl?: (filePath: string, enc: BufferEncoding) => Promise<string>;
  extra?: Record<string, unknown>;
}) {
  const mem = options.mem ?? createMemFs();
  const stderr = makeStdout();
  const posts: string[] = [];
  const fetchImpl = async (url: string, init: any) => {
    if (isHost(url, "discord.com") && !isHost(url, "cdn.discordapp.com")) {
      posts.push(String(init?.body ?? ""));
      return { ok: true, status: 200, text: async () => "{}" };
    }
    return options.fetchImpl(url, init);
  };
  const code = await mod.runCli({
    env: options.env ?? baseEnv(options.payload ?? gameStatePayload()),
    nowFn: () => new Date("2026-06-02T06:48:00Z"),
    readFileImpl: options.readFileImpl ?? mem.readFile,
    writeFileImpl: options.writeFileImpl ?? mem.writeFile,
    mkdirImpl: mem.mkdir,
    renameImpl: mem.rename,
    rmImpl: mem.rm,
    runGit: options.runGit ?? silentGit,
    runGh: async () => "",
    runArtifactHygieneImpl: async () => {},
    fetchImpl,
    stdout: makeStdout().stream,
    stderr: stderr.stream,
    ...(options.extra ?? {}),
  });
  return { code, stderr: stderr.text(), posts, mem };
}

function routeTransfer(options: {
  getBody?: Buffer;
  getThrows?: unknown;
  deleteStatus?: number;
  deleteThrows?: unknown;
  onR2?: (method: string) => void;
} = {}) {
  const methods: string[] = [];
  return {
    methods,
    fetchImpl: async (url: string, init: any) => {
      if (isHost(url, "cdn.discordapp.com")) return cdnResponse();
      if (isHost(url, "account123.r2.cloudflarestorage.com")) {
        methods.push(init.method);
        options.onR2?.(init.method);
        if (init.method === "GET") {
          if (options.getThrows) throw options.getThrows;
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => options.getBody ?? Buffer.from("abcde"),
            text: async () => "",
          };
        }
        if (init.method === "DELETE") {
          if (options.deleteThrows) throw options.deleteThrows;
          const status = options.deleteStatus ?? 204;
          return { ok: status < 300, status, text: async () => "denied" };
        }
        return { ok: true, status: 200, text: async () => "" };
      }
      throw new Error(`unexpected host ${new URL(url).hostname}`);
    },
  };
}

function manifestEntry(overrides: Record<string, unknown> = {}) {
  return {
    filename: "state.png",
    r2_bucket: "stfc-game-state",
    r2_key: "2026-06-02/state.png",
    sha256: SHA,
    ...overrides,
  };
}

function installFakeCli(mode: "success" | "failure" | "missing") {
  const root = fakeBin();
  const saved = {
    PATH: process.env.PATH,
    Path: process.env.Path,
    FAKE_CLI_EXIT: process.env.FAKE_CLI_EXIT,
  };
  if (mode === "missing") {
    const empty = path.join(root, "empty");
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    process.env.Path = empty;
    delete process.env.FAKE_CLI_EXIT;
  } else {
    const bin = path.join(root, "bin");
    installPublishedCli(bin);
    process.env.PATH = bin;
    process.env.Path = bin;
    process.env.FAKE_CLI_EXIT = mode === "failure" ? "1" : "0";
  }
  return () => {
    if (saved.PATH === undefined) delete process.env.PATH;
    else process.env.PATH = saved.PATH;
    if (saved.Path === undefined) delete process.env.Path;
    else process.env.Path = saved.Path;
    if (saved.FAKE_CLI_EXIT === undefined) delete process.env.FAKE_CLI_EXIT;
    else process.env.FAKE_CLI_EXIT = saved.FAKE_CLI_EXIT;
  };
}

describe("discord-handler coverage gaps", { concurrency: 1 }, () => {
  after(() => {
    removeFakeBin();
  });

  it("rejects malformed client payloads and game-state attachments before side effects", async () => {
    const cases: Array<{ payload: string; pattern: RegExp }> = [
      { payload: "null", pattern: /client_payload must be a JSON object/ },
      { payload: "[]", pattern: /Missing required client_payload field\(s\): command, interaction_token, application_id/ },
      { payload: "\"text\"", pattern: /client_payload must be a JSON object/ },
      {
        payload: JSON.stringify({ command: "game-state", interaction_token: "tok", application_id: "app" }),
        pattern: /Missing required game-state field\(s\): attachment/,
      },
      {
        payload: JSON.stringify(gameStatePayload({
          attachment: { url: "", filename: "", size: "nope" },
        })),
        pattern: /Missing required game-state field\(s\): attachment.url, attachment.filename, attachment.size/,
      },
      {
        payload: JSON.stringify(gameStatePayload({
          attachment: { url: "https://cdn.discordapp.com/attachments/1/2/test.png", filename: "state.png", size: 0 },
        })),
        pattern: /attachment.size must be a positive integer/,
      },
      {
        payload: JSON.stringify(gameStatePayload({
          attachment: { url: "https://cdn.discordapp.com/attachments/1/2/test.png", filename: "state.png", size: 1.5 },
        })),
        pattern: /attachment.size must be a positive integer/,
      },
    ];

    for (const scenario of cases) {
      let fetched = false;
      const stderr = makeStdout();
      const code = await mod.runCli({
        env: {
          ...baseEnv(gameStatePayload()),
          DISCORD_CLIENT_PAYLOAD: scenario.payload,
        },
        runGh: async () => "",
        runGit: async () => "",
        fetchImpl: async (url: string) => {
          if (!isHost(url, "discord.com")) fetched = true;
          return { ok: true, status: 200, text: async () => "{}" };
        },
        stdout: makeStdout().stream,
        stderr: stderr.stream,
      });
      assert.equal(code, 1, scenario.pattern.source);
      assert.match(stderr.text(), scenario.pattern);
      assert.equal(fetched, false, scenario.pattern.source);
    }
  });

  it("denies game-state and trigger-redeem when guild allowlisting is incomplete", async () => {
    const missingGuild = await mod.runCli({
      env: baseEnv({ command: "trigger-redeem", interaction_token: "tok", application_id: "app" }),
      runGh: async () => {
        throw new Error("gh should not run");
      },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });
    assert.equal(missingGuild, 1);

    const stderr = makeStdout();
    let ghCalled = false;
    const code = await mod.runCli({
      env: baseEnv(gameStatePayload(), { ALLOWED_GUILD_IDS: "" }),
      runGh: async () => {
        ghCalled = true;
        return "";
      },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: stderr.stream,
    });
    assert.equal(code, 1);
    assert.match(stderr.text(), /ALLOWED_GUILD_IDS is required for game-state/);
    assert.equal(ghCalled, false);

    const noGuild = makeStdout();
    const { guild_id: _guildId, ...withoutGuild } = gameStatePayload();
    const gameCode = await mod.runCli({
      env: baseEnv(withoutGuild),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: noGuild.stream,
    });
    assert.equal(gameCode, 1);
    assert.match(noGuild.text(), /game-state requires guild_id/);
  });

  it("fails closed when Discord handler env vars are absent", async () => {
    const missingToken = makeStdout();
    const tokenCode = await mod.runCli({
      env: { DISCORD_CLIENT_PAYLOAD: "{}" },
      runGh: async () => "",
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: missingToken.stream,
    });
    assert.equal(tokenCode, 1);
    assert.match(missingToken.text(), /DISCORD_BOT_TOKEN env var not set/);

    const missingPayload = makeStdout();
    const payloadCode = await mod.runCli({
      env: { DISCORD_BOT_TOKEN: "test-token" },
      runGh: async () => "",
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
      stdout: makeStdout().stream,
      stderr: missingPayload.stream,
    });
    assert.equal(payloadCode, 1);
    assert.match(missingPayload.text(), /DISCORD_CLIENT_PAYLOAD env var not set/);
  });

  it("rejects unusable redeem-history tables and omits oversized rows", async () => {
    const unusable = await runGameState({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => [
        "Date (UTC) | Time (UTC) | Account | Gifts claimed",
        "| --- | --- | --- | --- |",
        "| 2026-12-03 | 03:00 | main | chest |",
      ].join("\n"),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
    });
    assert.equal(unusable.code, 0);
    assert.match(unusable.posts[0] ?? "", /No valid redemption history is available yet/);

    const mismatched = await runGameState({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => [
        "| When | Time | Who | What |",
        "| --- | --- | --- | --- |",
        "| 2026-12-03 | 03:00 | main | chest |",
      ].join("\n"),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
    });
    assert.match(mismatched.posts[0] ?? "", /No valid redemption history is available yet/);

    const gifts = Array.from({ length: 30 }, (_, index) => `gift${index}${"x".repeat(80)}`).join(", ");
    const oversized = await runGameState({
      env: baseEnv({ command: "redeem-status", interaction_token: "tok", application_id: "app" }),
      readFileImpl: async () => [
        "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
        "| --- | --- | --- | --- |",
        `| 2026-12-03 | 03:00 | main | ${gifts} |`,
        `| 2026-12-04 | 03:00 | main | ${gifts} |`,
      ].join("\n"),
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
    });
    const content = JSON.parse(oversized.posts[0] ?? "{}").content as string;
    assert.match(content, /… 2 redemption rows omitted\./);
    assert.doesNotMatch(content, /gift0/);
    assert.ok(content.length <= 2_000);
  });

  it("builds a fallback Actions URL when a discovered run has no url", async () => {
    let posted = "";
    const code = await mod.runCli({
      env: baseEnv({
        command: "trigger-redeem",
        interaction_token: "tok",
        application_id: "app",
        guild_id: "g1",
      }),
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      runGh: async (args) => {
        if (args[0] === "workflow") return "";
        return JSON.stringify([
          { databaseId: "", createdAt: "2026-06-02T06:48:00Z", headBranch: "main" },
          { createdAt: "not-a-date", headBranch: "main", databaseId: 1 },
          { databaseId: 9, createdAt: "2026-06-02T06:48:00Z", headBranch: "other" },
          { databaseId: 42, createdAt: "2026-06-02T06:48:00Z", headBranch: "main", url: "" },
        ]);
      },
      fetchImpl: async (_url, init: any) => {
        posted = String(init.body ?? "");
        return { ok: true, status: 200, text: async () => "{}" };
      },
      stdout: makeStdout().stream,
      stderr: makeStdout().stream,
    });
    assert.equal(code, 0);
    assert.match(posted, /run ID 42/);
    const actionsUrl = urlsIn(posted).find((url) => url.pathname === "/Jamula/stfc/actions/runs/42");
    assert.ok(actionsUrl, posted);
    assert.equal(actionsUrl.protocol, "https:");
    assert.equal(actionsUrl.hostname, "github.com");
    assert.equal(actionsUrl.href, "https://github.com/Jamula/stfc/actions/runs/42");
  });

  it("reports an undiscoverable redeem run without calling GitHub", async () => {
    const restore = installFakeCli("success");
    try {
      const stderr = makeStdout();
      const started = Date.now();
      const code = await mod.runCli({
        env: baseEnv({
          command: "trigger-redeem",
          interaction_token: "tok",
          application_id: "app",
          guild_id: "g1",
        }),
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
        stdout: makeStdout().stream,
        stderr: stderr.stream,
      });
      assert.equal(code, 1);
      assert.match(stderr.text(), /run ID was not discoverable yet/);
      assert.ok(Date.now() - started >= 4_000);
    } finally {
      restore();
    }
  });

  it("surfaces local gh stderr when the dispatcher cannot start", async () => {
    const restore = installFakeCli("failure");
    try {
      const stderr = makeStdout();
      const code = await mod.runCli({
        env: baseEnv({
          command: "trigger-redeem",
          interaction_token: "tok",
          application_id: "app",
          guild_id: "g1",
        }),
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => "{}" }),
        stdout: makeStdout().stream,
        stderr: stderr.stream,
      });
      assert.equal(code, 1);
      const failure = stderr.text();
      assert.equal(failure.includes("gh workflow run redeem.yml"), true, failure);
      assert.equal(failure.includes("fake failure"), true, failure);
      assert.equal(urlsIn(failure).some((url) => url.hostname === "api.github.com"), false, failure);
    } finally {
      restore();
    }
  });

  it("classifies non-Error git push failures before retrying", async () => {
    await assert.rejects(
      mod.publishAutomationStateCommit({
        stateDir: process.cwd(),
        ref: "automation-state",
        relativePaths: ["state.json"],
        maxAttempts: 1,
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw "remote rejected the update";
          if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
          return "";
        },
      }),
      /remote rejected the update/,
    );

    await assert.rejects(
      mod.publishAutomationStateCommit({
        stateDir: process.cwd(),
        ref: "automation-state",
        relativePaths: ["state.json"],
        maxAttempts: 1,
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw 42;
          if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
          return "";
        },
      }),
      /push failed/,
    );

    let reconciliations = 0;
    await assert.rejects(
      mod.publishAutomationStateCommit({
        stateDir: process.cwd(),
        ref: "automation-state",
        relativePaths: ["state.json"],
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw new Error("fetch first");
          if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
          return "";
        },
        reconcileAutomationStateImpl: async () => {
          reconciliations += 1;
          throw 7;
        },
      }),
      /push recovery failed after attempt 1: reconcile failed/,
    );
    assert.equal(reconciliations, 1);
  });

  it("includes Discord error text when the failure body is not JSON", async () => {
    await assert.rejects(
      mod.postDiscordFollowup({
        applicationId: "app",
        interactionToken: "tok",
        content: "result",
        botToken: "test-token",
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          text: async () => "not-json",
        }),
      }),
      /Discord POST failed: status=400 message=not-json/,
    );
  });

  it("rejects unsafe or incomplete Discord attachment downloads", async () => {
    const cases: Array<{ name: string; response: Record<string, unknown>; pattern: RegExp }> = [
      {
        name: "redirect",
        response: { ok: false, status: 302, headers: createHeaders({}), url: "https://cdn.discordapp.com/attachments/1/2/test.png" },
        pattern: /redirects are not allowed/,
      },
      {
        name: "status",
        response: { ok: false, status: 403, headers: createHeaders({}), url: "https://cdn.discordapp.com/attachments/1/2/test.png" },
        pattern: /download failed: status 403/,
      },
      {
        name: "content-length",
        response: {
          ok: true,
          status: 200,
          url: "https://cdn.discordapp.com/attachments/1/2/test.png",
          headers: createHeaders({ "content-type": "image/png" }),
          arrayBuffer: async () => Buffer.from("abcde"),
        },
        pattern: /missing or invalid Content-Length/,
      },
      {
        name: "body-size",
        response: {
          ...cdnResponse(Buffer.from("abcd")),
          headers: createHeaders({ "content-length": "5", "content-type": "image/png" }),
        },
        pattern: /body size does not match attachment.size/,
      },
      {
        name: "response-url",
        response: {
          ...cdnResponse(),
          url: "https://example.test/state.png",
        },
        pattern: /attachment.url must use Discord CDN hostname/,
      },
      {
        name: "timeout",
        response: {},
        pattern: /download failed: request timed out/,
      },
    ];

    for (const scenario of cases) {
      const result = await runGameState({
        fetchImpl: async (url) => {
          if (!isHost(url, "cdn.discordapp.com")) throw new Error(`unexpected host ${new URL(url).hostname}`);
          if (scenario.name === "timeout") {
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          }
          return scenario.response;
        },
      });
      assert.equal(result.code, 1, scenario.name);
      assert.match(result.stderr, scenario.pattern, scenario.name);
      assert.equal(result.mem.files.size, 0, scenario.name);
    }
  });

  it("denies captures when the reservation registry cannot be trusted", async () => {
    const cases: Array<{ name: string; readFile: (filePath: string, enc: BufferEncoding) => Promise<string>; pattern: RegExp }> = [
      {
        name: "malformed",
        readFile: async (filePath) => filePath === REGISTRY ? "{\"reservations\":\"nope\"}" : Promise.reject(fsError("ENOENT")),
        pattern: /reservation registry is malformed/,
      },
      {
        name: "entry",
        readFile: async (filePath) => filePath === REGISTRY ? "{\"reservations\":[null]}" : Promise.reject(fsError("ENOENT")),
        pattern: /malformed entry/,
      },
      {
        name: "key",
        readFile: async (filePath) => filePath === REGISTRY ? "{\"reservations\":[{\"status\":\"verification-preserved\"}]}" : Promise.reject(fsError("ENOENT")),
        pattern: /missing r2_key/,
      },
      {
        name: "read-error",
        readFile: async (filePath) => {
          if (filePath === REGISTRY) throw fsError("EIO", "registry unreadable");
          throw fsError("ENOENT");
        },
        pattern: /registry unreadable/,
      },
    ];
    for (const scenario of cases) {
      let downloaded = false;
      const result = await runGameState({
        readFileImpl: scenario.readFile,
        fetchImpl: async () => {
          downloaded = true;
          return cdnResponse();
        },
      });
      assert.equal(result.code, 1, scenario.name);
      assert.match(result.posts[0] ?? result.stderr, scenario.pattern, scenario.name);
      assert.equal(downloaded, false, scenario.name);
    }
  });

  it("rejects invalid daily index sizes and manifest documents before writing", async () => {
    const mem = createMemFs();
    await assert.rejects(
      mod.updateDailyIndexAtomic({
        indexPath: "data/discord/game-state/2026-06-02/_index.json",
        entry: {
          filename: "state.png",
          size_bytes: 0,
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "fixture",
        },
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
      }),
      /invalid size_bytes/,
    );
    assert.equal(mem.files.size, 0);

    await assert.rejects(
      mod.updateDailyManifestAtomic({
        manifestPath: "manifest.json",
        entry: manifestEntry({ sha256: "not-a-hash" }),
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
      }),
      /invalid file entry/,
    );

    const documents: Array<{ name: string; raw: string; pattern: RegExp }> = [
      { name: "array", raw: "[]", pattern: /expected a files array/ },
      { name: "version", raw: JSON.stringify({ version: 0, bucket: "stfc-game-state", files: [] }), pattern: /invalid version/ },
      { name: "file", raw: JSON.stringify({ version: 1, bucket: "stfc-game-state", files: [null] }), pattern: /invalid file entry/ },
      {
        name: "bucket",
        raw: JSON.stringify({
          version: 1,
          bucket: 1,
          files: [{ filename: "state.png", r2_bucket: "stfc-game-state", r2_key: "2026-06-02/state.png", sha256: SHA }],
        }),
        pattern: /invalid bucket/,
      },
    ];
    for (const scenario of documents) {
      const docs = createMemFs({ "manifest.json": scenario.raw });
      await assert.rejects(
        mod.updateDailyManifestAtomic({
          manifestPath: "manifest.json",
          entry: manifestEntry(),
          readFileImpl: docs.readFile,
          writeFileImpl: docs.writeFile,
          renameImpl: docs.rename,
        }),
        scenario.pattern,
        scenario.name,
      );
      assert.equal(docs.files.has("manifest.json.tmp"), false, scenario.name);
    }
  });

  it("requires R2 configuration and a non-empty bucket before downloading", async () => {
    let fetched = false;
    await assert.rejects(
      mod.resolveResponseText({
        payload: gameStatePayload(),
        repo: "Jamula/stfc",
        workflowRef: "main",
        stateRef: "automation-state",
        serverUrl: "https://github.com",
        historyPath: "docs/redeem-history.md",
        readFileImpl: createMemFs().readFile,
        fetchImpl: async () => {
          fetched = true;
          return cdnResponse();
        },
      }),
      /R2 config is required for game-state uploads/,
    );
    assert.equal(fetched, false);

    await assert.rejects(
      mod.resolveResponseText({
        payload: gameStatePayload(),
        repo: "Jamula/stfc",
        workflowRef: "main",
        stateRef: "automation-state",
        serverUrl: "https://github.com",
        historyPath: "docs/redeem-history.md",
        r2Config: { ...r2Config, bucket: "" },
        readFileImpl: createMemFs().readFile,
        runGit: async () => "",
        fetchImpl: async () => {
          fetched = true;
          return cdnResponse();
        },
      }),
      /daily manifest requires a non-empty bucket/,
    );
    assert.equal(fetched, false);
  });

  it("signs R2 cleanup and upload failures without contacting Cloudflare", async () => {
    await assert.rejects(
      mod.deleteR2Object({
        ...signedOptions(),
        fetchImpl: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      }),
      /R2 cleanup failed: request timed out/,
    );
    await assert.rejects(
      mod.deleteR2Object({
        ...signedOptions(),
        fetchImpl: async () => {
          throw new Error("connection reset");
        },
      }),
      /connection reset/,
    );
    await assert.rejects(
      mod.uploadR2Object({
        ...signedOptions(),
        buffer: Buffer.from("abcde"),
        fetchImpl: async () => {
          throw 42;
        },
      }),
      /R2 upload failed: unknown; outcome uncertain/,
    );
    await assert.rejects(
      mod.getR2Object({
        ...signedOptions(),
        fetchImpl: async () => ({
          ok: false,
          status: 403,
          text: async () => {
            throw new Error("body unavailable");
          },
        }),
      }),
      /R2 verification failed: status 403; object location: stfc-game-state\/spaced key; cleanup: not attempted/,
    );
    await assert.rejects(
      mod.uploadR2Object({
        ...signedOptions(),
        buffer: Buffer.from("abcde"),
        fetchImpl: async () => ({
          ok: false,
          status: 500,
          text: async () => {
            throw new Error("body unavailable");
          },
        }),
      }),
      /upload error response body could not be read; outcome uncertain/,
    );
    await assert.rejects(
      mod.uploadR2Object({
        ...signedOptions(),
        buffer: Buffer.from("abcde"),
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          text: async () => "upstream unavailable",
        }),
      }),
      /status 503 upstream unavailable; outcome uncertain; possible object at stfc-game-state\/spaced key/,
    );
  });

  it("continues reservation prep when the remote fetch fails", async () => {
    const calls: string[][] = [];
    const hasHead = await mod.prepareReservationWorktree(async (args) => {
      calls.push(args);
      if (args[0] === "fetch") throw new Error("origin unavailable");
      return "abc123\n";
    }, "automation-state");
    assert.equal(hasHead, true);
    assert.deepEqual(calls.map((args) => args[0]), ["rev-parse", "reset", "fetch"]);
  });

  it("refuses to replay an orphan reservation registry and accepts an empty one", async () => {
    const calls: string[][] = [];
    await mod.rejectRemoteReservationReplayOnRoot({
      ref: "automation-state",
      runGit: async (args) => {
        calls.push(args);
        if (args[0] === "rev-list") return "abc123 parent\n";
        throw new Error("should return before reading the remote registry");
      },
    });
    assert.deepEqual(calls, [["rev-list", "--parents", "-n", "1", "HEAD"]]);

    await mod.rejectRemoteReservationReplayOnRoot({
      ref: "automation-state",
      runGit: async (args) => {
        if (args[0] === "rev-list") return "abc123\n";
        if (args[0] === "ls-tree") return "\n";
        throw new Error("missing registry should not be shown");
      },
    });

    for (const raw of ["null", "[]", "{\"reservations\":\"nope\"}"]) {
      await assert.rejects(
        mod.rejectRemoteReservationReplayOnRoot({
          ref: "automation-state",
          remoteCommit: "remote-sha",
          runGit: async (args) => {
            if (args[0] === "rev-list") return "abc123\n";
            if (args[0] === "ls-tree") return `${REGISTRY}\n`;
            if (args[0] === "show") return raw;
            throw new Error(args.join(" "));
          },
        }),
        /refusing orphan replay/,
      );
    }

    await assert.rejects(
      mod.rejectRemoteReservationReplayOnRoot({
        ref: "automation-state",
        runGit: async (args) => {
          if (args[0] === "rev-list") return "abc123\n";
          if (args[0] === "ls-tree") {
            assert.equal(args[3], "origin/automation-state");
            return `${REGISTRY}\n`;
          }
          if (args[0] === "show") return JSON.stringify({ reservations: [{ r2_key: "2026-06-02/state.png" }] });
          throw new Error(args.join(" "));
        },
      }),
      /contains 1 reservation\(s\); refusing orphan registry replay/,
    );

    await mod.rejectRemoteReservationReplayOnRoot({
      ref: "automation-state",
      remoteCommit: "remote-sha",
      runGit: async (args) => {
        if (args[0] === "rev-list") return "abc123\n";
        if (args[0] === "ls-tree") return `${REGISTRY}\n`;
        if (args[0] === "show") {
          assert.equal(args[1], `remote-sha:${REGISTRY}`);
          return JSON.stringify({ version: 1, reservations: [] });
        }
        throw new Error(args.join(" "));
      },
    });
  });

  it("wires pre-upload recovery through the orphan replay check", async () => {
    const mem = createMemFs();
    let pushes = 0;
    const remoteChecks: string[] = [];
    const commit = await mod.persistPrePutReservation({
      ...reservationInput(),
      runGit: async (args) => {
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") {
          pushes += 1;
          if (pushes === 1) throw new Error("non-fast-forward");
          return "";
        }
        if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
        if (args[0] === "rev-list") return "abc123\n";
        if (args[0] === "ls-tree") return `${REGISTRY}\n`;
        if (args[0] === "show") {
          remoteChecks.push(args[1] ?? "");
          return JSON.stringify({ reservations: [] });
        }
        return "";
      },
      readFileImpl: mem.readFile,
      writeFileImpl: mem.writeFile,
      renameImpl: mem.rename,
      runArtifactHygieneImpl: async () => {},
      reconcileAutomationStateImpl: async (args) => {
        await args.validateRemoteStateImpl?.({
          stateDir: args.stateDir,
          ref: args.ref,
          remoteCommit: "remote-sha",
        });
        return "rebased";
      },
    });
    assert.equal(commit, "abc123");
    assert.equal(pushes, 2);
    assert.deepEqual(remoteChecks, [`remote-sha:${REGISTRY}`]);

    await assert.rejects(
      mod.persistPrePutReservation({
        ...reservationInput(),
        runGit: async (args) => {
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw new Error("push acknowledgement lost");
          if (args.includes("merge-base")) throw new Error("remote unavailable");
          return "";
        },
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
        runArtifactHygieneImpl: async () => {},
        reconcileAutomationStateImpl: async () => "rebased",
      }),
      /R2 pre-upload reservation publication uncertain/,
    );
  });

  it("preserves the R2 location when reservation publication fails", async () => {
    const mem = createMemFs();
    await assert.rejects(
      mod.persistPreservedR2Reservation({
        ...preservedInput(),
        note: `token ${"a".repeat(32)}`,
        runGit: async (args) => {
          if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("unborn");
          if (args[0] === "rev-parse") return "abc123\n";
          if (args[0] === "push") throw new Error("permission denied");
          if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
          return "";
        },
        readFileImpl: mem.readFile,
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
        runArtifactHygieneImpl: async () => {},
        reconcileAutomationStateImpl: async () => "rebased",
      }),
      /reservation publication failed/,
    );
    const index = JSON.parse(await mem.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8"));
    assert.equal(index.files[0].note.includes("[redacted]"), true);
    assert.equal(index.files[0].note.includes("a".repeat(32)), false);
    assert.equal(index.files[0].status, "verification-preserved");
  });

  it("cleans reservation state when the daily index is missing, unborn, or partially invalid", async () => {
    const unborn = await mod.clearPostOutcomeReservation({
      r2Key: "2026-06-02/state.png",
      ref: "automation-state",
      runGit: async () => {
        throw new Error("HEAD unavailable");
      },
      readFileImpl: createMemFs().readFile,
      writeFileImpl: async () => {},
      renameImpl: async () => {},
      runArtifactHygieneImpl: async () => {},
    });
    assert.equal(unborn, "unborn");

    await assert.rejects(
      mod.clearPostOutcomeReservation({
        r2Key: "2026-06-02/state.png",
        ref: "automation-state",
        runGit: async () => "",
        readFileImpl: async (filePath) => {
          if (filePath === REGISTRY) return JSON.stringify({ reservations: [{ r2_key: "2026-06-02/state.png" }] });
          throw fsError("EIO", "index unreadable");
        },
        writeFileImpl: async () => {},
        renameImpl: async () => {},
      }),
      /index unreadable/,
    );

    const mem = createMemFs({
      [REGISTRY]: JSON.stringify({
        reservations: [{ r2_key: "2026-06-02/state.png", sha256: 12 }],
      }),
      "data/discord/game-state/2026-06-02/_index.json": JSON.stringify({
        files: [{
          filename: "state.png",
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "fixture",
          size_bytes: 5,
          r2_key: "2026-06-02/state.png",
          status: "verification-preserved",
          sha256: SHA,
        }],
      }),
    });
    let indexReads = 0;
    const originalRead = mem.readFile.bind(mem);
    await assert.rejects(
      mod.clearPostOutcomeReservation({
        r2Key: "2026-06-02/state.png",
        ref: "automation-state",
        runGit: silentGit,
        readFileImpl: async (filePath, enc) => {
          if (filePath.endsWith("_index.json")) {
            indexReads += 1;
            if (indexReads > 1) throw fsError("EIO", "index changed under us");
          }
          return originalRead(filePath, enc);
        },
        writeFileImpl: mem.writeFile,
        renameImpl: mem.rename,
        runArtifactHygieneImpl: async () => {},
      }),
      /index changed under us/,
    );

    const fallback = createMemFs({
      [REGISTRY]: JSON.stringify({ reservations: [{ r2_key: "2026-06-02/state.png" }] }),
      "data/discord/game-state/2026-06-02/_index.json": JSON.stringify({
        files: [{
          filename: "state.png",
          captured_at: "2026-06-02T06:48:00Z",
          uploader: "captain",
          note: "fixture",
          size_bytes: 5,
          r2_key: "2026-06-02/state.png",
          status: "verification-preserved",
        }],
      }),
    });
    const cleared = await mod.clearPostOutcomeReservation({
      r2Key: "2026-06-02/state.png",
      ref: "automation-state",
      runGit: silentGit,
      readFileImpl: fallback.readFile,
      writeFileImpl: fallback.writeFile,
      renameImpl: fallback.rename,
      runArtifactHygieneImpl: async () => {},
    });
    assert.equal(cleared, "abc123");
    const index = JSON.parse(await fallback.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8"));
    assert.equal(index.files[0].verified_sha256, undefined);
    assert.equal(index.files[0].status, "captured");
  });

  it("records a jumplink in the published game-state lineage", async () => {
    const transfer = routeTransfer();
    const gitCalls: Array<{ args: string[]; stdin?: string }> = [];
    const result = await runGameState({
      payload: gameStatePayload({ jumplink: "https://discord.com/channels/g1/c1/99" }),
      fetchImpl: transfer.fetchImpl,
      runGit: async (args, opts) => {
        gitCalls.push({ args, stdin: opts?.stdin });
        return silentGit(args);
      },
    });
    assert.equal(result.code, 0, result.stderr);
    const lineage = JSON.parse(await result.mem.readFile(
      "data/discord/game-state/2026-06-02/064800000-state.png.lineage.json",
      "utf8",
    ));
    assert.equal(lineage.source_url, "https://discord.com/channels/g1/c1/99");
    assert.match(gitCalls.find((call) => call.args[0] === "commit")?.stdin ?? "", /channels\/g1\/c1\/99/);
  });

  it("keeps a timed-out upload reserved when reservation publication also fails", async () => {
    const preserveError = Object.assign(new Error("aborted"), { name: "AbortError" });
    const pushFail = routeTransfer({ getThrows: preserveError });
    const pushResult = await runGameState({
      fetchImpl: pushFail.fetchImpl,
      runGit: async (args) => {
        if (args[0] === "rev-parse" && args[1] === "--verify") throw new Error("unborn");
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") throw new Error("permission denied");
        if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
        return "";
      },
    });
    assert.equal(pushResult.code, 1);
    assert.match(pushResult.posts[0] ?? "", /reservation publication failed/);
    assert.match(pushResult.posts[0] ?? "", /cleanup status: not attempted/);
    assert.deepEqual(pushFail.methods, ["PUT", "GET"]);

    const generic = routeTransfer({ getThrows: preserveError });
    const genericResult = await runGameState({
      fetchImpl: generic.fetchImpl,
      writeFileImpl: async () => {
        throw "disk full";
      },
      runGit: async (args) => args[0] === "rev-parse" ? "abc123\n" : "",
    });
    assert.equal(genericResult.code, 1);
    assert.match(genericResult.posts[0] ?? "", /recovery reservation publication failed: disk full/);
  });

  it("preserves a mismatched object when cleanup fails and reservation publication varies", async () => {
    const mismatch = Buffer.from("zzzzz");
    const published = routeTransfer({ getBody: mismatch, deleteStatus: 500 });
    const publishedResult = await runGameState({
      fetchImpl: published.fetchImpl,
      runGit: silentGit,
    });
    assert.equal(publishedResult.code, 1);
    assert.match(publishedResult.posts[0] ?? "", /cleanup failed/);
    assert.match(publishedResult.posts[0] ?? "", /recovery reservation: data\/discord\/game-state\/2026-06-02\/_index.json/);
    assert.deepEqual(published.methods, ["PUT", "GET", "DELETE"]);

    const denied = routeTransfer({ getBody: mismatch, deleteThrows: new Error("delete reset") });
    const deniedResult = await runGameState({
      fetchImpl: denied.fetchImpl,
      runGit: async (args) => {
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") throw new Error("permission denied");
        if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
        return "";
      },
    });
    assert.match(deniedResult.posts[0] ?? "", /cleanup status: failed/);
    assert.match(deniedResult.posts[0] ?? "", /reservation publication failed/);

    const generic = routeTransfer({ getBody: mismatch, deleteStatus: 403 });
    const genericMem = createMemFs();
    const genericResult = await runGameState({
      mem: genericMem,
      fetchImpl: generic.fetchImpl,
      writeFileImpl: async (filePath, data) => {
        if (String(filePath).includes("_index.json") || String(filePath) === REGISTRY) throw new Error("index locked");
        await genericMem.writeFile(filePath, data);
      },
      runGit: silentGit,
    });
    assert.match(genericResult.posts[0] ?? "", /recovery reservation publication failed: index locked/);
    assert.match(genericResult.posts[0] ?? "", /cleanup status: failed/);
  });

  it("does not delete an uploaded object for verification-shaped save failures", async () => {
    for (const message of ["R2 verification failed: disk", "R2 verification failed: status 404 leftover"]) {
      const transfer = routeTransfer();
      const result = await runGameState({
        fetchImpl: transfer.fetchImpl,
        writeFileImpl: async (filePath) => {
          if (String(filePath).endsWith(".lineage.json")) throw new Error(message);
        },
      });
      assert.equal(result.code, 1, message);
      assert.match(result.posts[0] ?? "", new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.deepEqual(transfer.methods, ["PUT", "GET"], message);
    }

    const lost = routeTransfer();
    const lostResult = await runGameState({
      fetchImpl: lost.fetchImpl,
      writeFileImpl: async (filePath) => {
        if (String(filePath).endsWith(".lineage.json")) throw new Error("body stream lost");
      },
    });
    assert.match(lostResult.posts[0] ?? "", /retrieved object body could not be read/);
    assert.match(lostResult.posts[0] ?? "", /cleanup: not attempted/);
    assert.deepEqual(lost.methods, ["PUT", "GET"]);
  });

  it("reports uncertain publication when the follow-up reservation cannot be saved", async () => {
    const transfer = routeTransfer();
    const uncertainMem = createMemFs();
    const result = await runGameState({
      mem: uncertainMem,
      fetchImpl: transfer.fetchImpl,
      runGit: async (args) => {
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") throw new Error("push acknowledgement lost");
        if (args.includes("merge-base")) throw new Error("remote unavailable");
        return "";
      },
      writeFileImpl: async (filePath, data) => {
        if (String(data).includes("verification-preserved")) throw "reservation disk full";
        await uncertainMem.writeFile(filePath, data);
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.posts[0] ?? "", /publication status: uncertain/);
    assert.match(result.posts[0] ?? "", /recovery reservation publication failed: reservation disk full/);
    assert.deepEqual(transfer.methods, ["PUT", "GET"]);
  });

  it("reports reservation publication failure after both save and cleanup fail", async () => {
    const preserved = routeTransfer({ deleteStatus: 500 });
    const preservedMem = createMemFs();
    const preservedResult = await runGameState({
      mem: preservedMem,
      fetchImpl: preserved.fetchImpl,
      runGit: async (args) => {
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "push") throw new Error("permission denied");
        if (args.includes("merge-base")) throw Object.assign(new Error("not published"), { code: 1 });
        return "";
      },
      writeFileImpl: async (filePath, data) => {
        if (String(filePath).endsWith(".lineage.json")) throw new Error("disk write failed");
        await preservedMem.writeFile(filePath, data);
      },
    });
    assert.equal(preservedResult.code, 1);
    assert.match(preservedResult.posts[0] ?? "", /cleanup status: failed/);
    assert.match(preservedResult.posts[0] ?? "", /reservation publication failed/);
    assert.match(preservedResult.posts[0] ?? "", /save\/push error: disk write failed/);
    assert.deepEqual(preserved.methods, ["PUT", "GET", "DELETE"]);

    const generic = routeTransfer({ deleteThrows: new Error("delete reset") });
    const genericResult = await runGameState({
      fetchImpl: generic.fetchImpl,
      writeFileImpl: async (filePath) => {
        if (String(filePath).endsWith(".lineage.json") || String(filePath).includes("_index.json")) {
          throw new Error("index locked");
        }
      },
      runGit: silentGit,
    });
    assert.match(genericResult.posts[0] ?? "", /reservation publication failed: index locked/);
    assert.match(genericResult.posts[0] ?? "", /cleanup status: failed \(delete reset\)/);
  });

  it("uses the built-in git runner only against a local fake when verification times out", async () => {
    const restore = installFakeCli("success");
    try {
      let reconciliations = 0;
      const transfer = routeTransfer({
        getThrows: Object.assign(new Error("aborted"), { name: "AbortError" }),
      });
      const result = await runGameState({
        fetchImpl: transfer.fetchImpl,
        extra: {
          runGit: undefined,
          reconcileAutomationStateImpl: async () => {
            reconciliations += 1;
            return "rebased";
          },
        },
      });
      assert.equal(result.code, 1);
      assert.ok(reconciliations >= 1);
      assert.match(result.posts[0] ?? "", /request timed out/);
      assert.match(result.posts[0] ?? "", /reconciliation required/);
      const index = JSON.parse(await result.mem.readFile("data/discord/game-state/2026-06-02/_index.json", "utf8")) as {
        files: Array<{ status?: string }>;
      };
      assert.equal(index.files.at(-1)?.status, "verification-preserved");
    } finally {
      restore();
    }
  });

  it("reports a missing local git binary without publishing state", async () => {
    const restore = installFakeCli("missing");
    try {
      const transfer = routeTransfer();
      const result = await runGameState({
        fetchImpl: transfer.fetchImpl,
        extra: { runGit: undefined },
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /git /);
      assert.deepEqual(transfer.methods, []);
    } finally {
      restore();
    }
  });

  it("fails a local git command when the fake runner exits non-zero", async () => {
    const restore = installFakeCli("failure");
    try {
      const transfer = routeTransfer();
      const result = await runGameState({
        fetchImpl: transfer.fetchImpl,
        extra: { runGit: undefined },
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /fake failure/);
      assert.deepEqual(transfer.methods, []);
    } finally {
      restore();
    }
  });

  it("exits when the handler is started as the main module without a payload", async () => {
    const childEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (/token|secret|key|password|credential/i.test(key)) continue;
      childEnv[key] = value;
    }
    delete childEnv.DISCORD_BOT_TOKEN;
    delete childEnv.DISCORD_CLIENT_PAYLOAD;
    const child = spawn(process.execPath, ["--import", "tsx", path.resolve("scripts/discord-handler.ts")], {
      cwd: process.cwd(),
      env: childEnv,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("handler main process did not exit"));
      }, 15_000);
      child.on("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode ?? -1);
      });
    });
    assert.equal(code, 1);
    assert.match(stderr, /DISCORD_BOT_TOKEN env var not set/);
  });
});

function signedOptions() {
  return {
    config: r2Config,
    key: "spaced key",
    now: new Date("2026-06-02T06:48:00Z"),
    timeoutMs: 1_000,
  };
}

function reservationInput() {
  return {
    r2Bucket: "stfc-game-state",
    r2Key: "2026-06-02/state.png",
    sha256: SHA,
    size: 5,
    capturedAt: "2026-06-02T06:48:00Z",
    uploader: "captain",
    note: "fixture",
    sourceUrl: "https://discord.com/channels/g1/c1/1",
    filenameOriginal: "state.png",
    contentType: "image/png",
    ref: "automation-state",
  };
}

function preservedInput() {
  return {
    ...reservationInput(),
    indexPath: "data/discord/game-state/2026-06-02/_index.json",
  };
}
