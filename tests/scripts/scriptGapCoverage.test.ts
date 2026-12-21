import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repo = path.resolve(import.meta.dirname, "../..");
const driver = path.join(repo, "tests", "scripts", "scriptGapCoverageDrivers.ts");
const preload = pathToFileURL(path.join(repo, "tests", "scripts", "fixtures", "coverage-preload.ts")).href;
const tsxLoader = pathToFileURL(path.join(repo, "node_modules", "tsx", "dist", "loader.mjs")).href;
const fetchStub = path.join(repo, "tests", "scripts", "fixtures", "coverage-fetch-stub.ts");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stfc-script-gap-"));
const refreshSecretName = fs.readFileSync(path.join(repo, "scripts", "refresh-account.ts"), "utf8")
  .match(/const REFRESH_SECRET_NAME = "([^"]+)"/)?.[1];
if (!refreshSecretName) throw new Error("refresh secret name missing");

function removeScratch(): void {
  fs.rmSync(scratch, { recursive: true, force: true });
}

after(removeScratch);
const token = "coverage-bot-token-not-real";
const alertTitle = "coverage alert";
const legacyTitle = "legacy coverage alert";

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function scrubGitEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
}

function childEnv(extra: Record<string, string | undefined> = {}, scrubGit = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  if (scrubGit) scrubGitEnv(env);
  env["COVERAGE_SCRATCH"] = scratch;
  if (process.env["NODE_V8_COVERAGE"]) env["NODE_V8_COVERAGE"] = process.env["NODE_V8_COVERAGE"];
  return env;
}

function runNode(
  args: string[],
  extra: Record<string, string | undefined> = {},
  input?: string,
  cwd = repo,
  scrubGit = cwd !== repo || isInside(scratch, cwd),
) {
  return spawnSync(process.execPath, ["--import", tsxLoader, ...args], {
    cwd,
    encoding: "utf8",
    env: childEnv(extra, scrubGit),
    input,
    timeout: 60_000,
  });
}

function assertOk(result: ReturnType<typeof runNode>, label: string): void {
  assert.equal(result.status, 0, `${label}\n${result.stderr || result.stdout}`);
}

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function gif(kind: "GIF87a" | "GIF89a", width: number, height: number): Buffer {
  const bytes = Buffer.alloc(10);
  bytes.write(kind, 0, "ascii");
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function jpeg(parts: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), ...parts]);
}

describe("script gap coverage", () => {
  it("keeps NODE_V8_COVERAGE when the parent coverage run set it", () => {
    if (process.env["NODE_V8_COVERAGE"]) {
      assert.equal(childEnv().NODE_V8_COVERAGE, process.env["NODE_V8_COVERAGE"]);
    }
  });

  it("keeps scratch outside the repository checkout", () => {
    assert.equal(isInside(repo, scratch), false);
    assert.equal(isInside(os.tmpdir(), scratch), true);
  });

  it("covers imported script branches from a tsx child", () => {
    const result = runNode(["--import", preload, driver, "functions"], {
      GH_MODE: "empty",
      TITLE: alertTitle,
      GH_PRIMARY: "[]",
    });
    assertOk(result, "functions");
  });

  it("covers recover-auth defaults without reading secret material", () => {
    const result = runNode(["--import", preload, driver, "recover"], {}, "NO\n");
    assertOk(result, "recover");
    assert.doesNotMatch(result.stdout + result.stderr, /aaa\.bbb\.ccc/);
  });

  it("covers dead-token, degraded, merge, and discord-monitor entrypoints", () => {
    const stateFile = path.join(scratch, "cli-degraded.json");
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, accounts: { one: { gift: 3 } } }));
    const issue = JSON.stringify([
      { number: 7, title: alertTitle, labels: ["bug", "priority:p0"] },
      { number: 9, title: alertTitle, labels: ["bug", "priority:p1"] },
    ]);
    const commands: Array<[string, string[], Record<string, string | undefined>, number]> = [
      ["dead-usage", [path.join(repo, "scripts", "dead-token-alert.ts")], { GH_MODE: "empty" }, 1],
      ["dead-source-missing", [path.join(repo, "scripts", "dead-token-alert.ts"), "describe-source"], { GH_MODE: "empty" }, 1],
      ["dead-source-blank", [path.join(repo, "scripts", "dead-token-alert.ts"), "describe-source"], { GH_MODE: "empty", TOKEN_SOURCE: "   " }, 1],
      ["dead-source-azure", [path.join(repo, "scripts", "dead-token-alert.ts"), "describe-source"], { GH_MODE: "empty", TOKEN_SOURCE: "azure" }, 0],
      ["dead-source-secret", [path.join(repo, "scripts", "dead-token-alert.ts"), "describe-source"], { GH_MODE: "empty", TOKEN_SOURCE: "secret" }, 0],
      ["dead-find-none", [path.join(repo, "scripts", "dead-token-alert.ts"), "find"], { GH_MODE: "empty", TITLE: alertTitle, REQUIRED_LABELS: ",,bug,", LEGACY_TITLE: "   " }, 0],
      ["dead-find-hit", [path.join(repo, "scripts", "dead-token-alert.ts"), "find"], { GH_MODE: "empty", TITLE: alertTitle, GH_PRIMARY: issue, GH_LEGACY: issue, LEGACY_TITLE: legacyTitle, REQUIRED_LABELS: "bug,priority:p1" }, 0],
      ["dead-resolve-none", [path.join(repo, "scripts", "dead-token-alert.ts"), "resolve"], { GH_MODE: "empty", TITLE: alertTitle, TOKEN_SOURCE: "" }, 0],
      ["dead-resolve-hit", [path.join(repo, "scripts", "dead-token-alert.ts"), "resolve"], { GH_MODE: "empty", TITLE: alertTitle, GH_PRIMARY: issue, RUN_URL: "https://example.test/run", TOKEN_SOURCE: "azure" }, 0],
      ["dead-resolve-throw", [path.join(repo, "scripts", "dead-token-alert.ts"), "resolve"], { GH_MODE: "throw", TITLE: alertTitle }, 0],
      ["dead-resolve-close", [path.join(repo, "scripts", "dead-token-alert.ts"), "resolve"], { GH_MODE: "close-fail", TITLE: alertTitle, GH_PRIMARY: issue, TOKEN_SOURCE: "secret" }, 0],
      ["dead-bad-json", [path.join(repo, "scripts", "dead-token-alert.ts"), "find"], { GH_MODE: "object", TITLE: alertTitle }, 1],
      ["degraded-usage", [path.join(repo, "scripts", "degraded-gift-alert.ts")], { GH_MODE: "empty" }, 1],
      ["degraded-sync", [path.join(repo, "scripts", "degraded-gift-alert.ts"), "sync"], { GH_MODE: "empty", STATE_FILE: stateFile, RUN_URL: "https://example.test/run" }, 0],
      ["degraded-update", [path.join(repo, "scripts", "degraded-gift-alert.ts"), "sync"], { GH_MODE: "empty", STATE_FILE: stateFile, RUN_URL: "https://example.test/run", GH_PRIMARY: JSON.stringify([{ number: 8, title: "STFC redemption degraded — repeated gift claim failures", labels: ["bug"] }]) }, 0],
      ["merge-usage", [path.join(repo, "scripts", "merge-promo-codes.ts")], {}, 1],
      ["monitor-usage", [path.join(repo, "scripts", "discord-monitor-state.ts")], {}, 1],
      ["monitor-unknown", [path.join(repo, "scripts", "discord-monitor-state.ts"), "nope", scratch, scratch], {}, 1],
    ];
    for (const [label, args, env, status] of commands) {
      const result = runNode(["--import", preload, ...args], env);
      assert.equal(result.status, status, `${label}\n${result.stderr || result.stdout}`);
    }

    const mergeMain = path.join(scratch, "cli-main.txt");
    const mergeState = path.join(scratch, "cli-state.txt");
    const mergeOut = path.join(scratch, "cli-out.txt");
    fs.writeFileSync(mergeMain, "MAINCODE\n");
    fs.writeFileSync(mergeState, "STATECODE\n\n");
    const merged = runNode(["--import", preload, path.join(repo, "scripts", "merge-promo-codes.ts"), mergeMain, mergeState, mergeOut, "abc123"]);
    assertOk(merged, "merge");
    assert.match(fs.readFileSync(mergeOut, "utf8"), /MAINCODE/);
    const monitorRestore = path.join(scratch, "monitor-restore");
    const monitorWorkspace = path.join(scratch, "monitor-workspace");
    fs.mkdirSync(path.join(monitorWorkspace, "config"), { recursive: true });
    fs.writeFileSync(path.join(monitorWorkspace, "config", "discord-allowlist.json"), JSON.stringify({ version: 1, entries: [{ enabled: false }] }));
    fs.mkdirSync(path.join(monitorRestore, "data", "discord"), { recursive: true });
    fs.writeFileSync(path.join(monitorRestore, "data", "discord", "cursors.json"), "{}\n");
    const restored = runNode(["--import", preload, path.join(repo, "scripts", "discord-monitor-state.ts"), "restore", monitorRestore, monitorWorkspace]);
    assertOk(restored, "restore");
    const persisted = runNode(["--import", preload, path.join(repo, "scripts", "discord-monitor-state.ts"), "persist", monitorWorkspace, path.join(scratch, "monitor-state")]);
    assertOk(persisted, "persist");
  });

  it("covers pre-push rebase paths in scrubbed temporary repositories", () => {
    const setup = runNode(["--import", preload, driver, "pre-push-git"], {}, undefined, repo, true);
    assertOk(setup, "pre-push-git");
    const [current, success, conflict] = fs.readFileSync(path.join(scratch, "pre-push-git", "paths.txt"), "utf8").split(/\r?\n/);
    const script = path.join(repo, "scripts", "pre-push.ts");
    const feature = runNode(["--import", preload, script], {}, "refs/heads/topic aaa refs/heads/topic bbb\n", current);
    assertOk(feature, "feature push");
    const rebased = runNode(["--import", preload, script], {}, "refs/heads/main aaa refs/heads/main bbb\n", success);
    assertOk(rebased, "rebase");
    assert.match(rebased.stdout, /Rebased successfully|up-to-date/);
    const upToDate = runNode(["--import", preload, script], {}, "refs/heads/main aaa refs/heads/main bbb\n", success);
    assertOk(upToDate, "up to date");
    assert.match(upToDate.stdout, /up-to-date/);
    const failed = runNode(["--import", preload, script], {}, "refs/heads/main aaa refs/heads/main bbb\n", conflict);
    assert.equal(failed.status, 1, failed.stderr || failed.stdout);
    assert.match(failed.stderr, /Rebase failed/);
  });

  it("covers refresh-account and recover-auth process entrypoints", () => {
    const refresh = path.join(repo, "scripts", "refresh-account.ts");
    const recover = path.join(repo, "scripts", "recover-auth.ts");
    const privateRun = runNode([refresh]);
    assert.equal(privateRun.status, 1);
    assert.match(privateRun.stderr, /Secure account refresh failed/);
    const verify = runNode(["--import", preload, refresh, "--verify-only"], {
      COVERAGE_TTY: "1",
      COVERAGE_MOCK_BROWSER: "1",
      COVERAGE_GH_MODE: "absent",
    });
    assertOk(verify, "verify-only");
    assert.match(verify.stdout, /No credential was saved/);
    const declined = runNode(["--import", preload, refresh, "--publish"], {
      COVERAGE_TTY: "1",
      COVERAGE_PROMPT: "NO",
      COVERAGE_MOCK_BROWSER: "1",
    });
    assert.equal(declined.status, 1, declined.stderr);
    const published = runNode(["--import", preload, refresh, "--publish"], {
      COVERAGE_TTY: "1",
      COVERAGE_PROMPT: "YES",
      COVERAGE_MOCK_BROWSER: "1",
      COVERAGE_GH_MODE: "absent",
    });
    assertOk(published, "publish");
    const blocked = runNode(["--import", preload, refresh, "--publish"], {
      COVERAGE_TTY: "1",
      COVERAGE_PROMPT: "YES",
      COVERAGE_MOCK_BROWSER: "1",
      COVERAGE_GH_MODE: "exists",
      COVERAGE_SECRET_NAME: refreshSecretName,
    });
    assert.equal(blocked.status, 1, blocked.stderr);
    const unexpected = runNode(["--import", preload, recover], { COVERAGE_SPAWN_MODE: "throw" });
    assert.equal(unexpected.status, 1);
    assert.match(unexpected.stderr, /Recovery failed unexpectedly/);
    const stopped = runNode([recover], {}, "");
    assert.equal(stopped.status, 1);
    assert.doesNotMatch(stopped.stdout + stopped.stderr, /STFC_ACCOUNTS=/);
  });

  it("covers discord metadata image, validation, and transport branches", () => {
    fs.mkdirSync(scratch, { recursive: true });
    const images = {
      gif87: gif("GIF87a", 600, 10),
      gif89: gif("GIF89a", 8, 8),
      gifShort: Buffer.from("GIF89a", "ascii"),
      pngSmall: png(8, 8),
      pngWide: png(600, 10),
      pngLarge: png(512, 512),
      pngShort: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      text: Buffer.from("not-an-image"),
      jpegOk: jpeg([Buffer.from([0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00])]),
      jpegFill: jpeg([Buffer.concat([Buffer.alloc(6, 0xff), Buffer.from([0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x02, 0x00])])]),
      jpegBad: jpeg([Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])]),
      jpegRst: jpeg([Buffer.from([0xd0, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20, 0x00, 0x20, 0x00, 0x00])]),
      jpegEnd: jpeg([Buffer.alloc(12, 0xff)]),
      jpegTrunc: jpeg([Buffer.concat([Buffer.alloc(8, 0xff), Buffer.from([0xe0])])]),
      jpegSofTrunc: jpeg([Buffer.concat([Buffer.alloc(6, 0xff), Buffer.from([0xc0, 0x00])])]),
    };
    const files = new Map<string, string>();
    for (const [name, bytes] of Object.entries(images)) {
      const filePath = path.join(scratch, `${name}.bin`);
      fs.writeFileSync(filePath, bytes);
      files.set(name, filePath);
    }
    const script = path.join(repo, "scripts", "discord-ops", "set-discord-app-metadata.ts");
    const base = { DISCORD_BOT_TOKEN: token };
    const dry = (args: string[], extra: Record<string, string | undefined> = {}) => runNode(
      ["--import", pathToFileURL(fetchStub).href, script, "--dry-run", ...args],
      { ...base, ...extra },
    );
    assert.equal(runNode([script, "--help"]).status, 0);
    assert.equal(runNode([script, "-h"]).status, 0);
    assert.equal(runNode([script, "--nope"]).status, 1);
    assert.equal(runNode([script]).status, 1);
    const missingToken = runNode([script, "--description", "hello"], {
      DISCORD_BOT_TOKEN: undefined,
    });
    assert.equal(missingToken.status, 1);
    assert.match(missingToken.stderr, /DISCORD_BOT_TOKEN env var not set/);
    assert.equal(dry(["--description", ""]).status, 1);
    assert.equal(dry(["--description", "x".repeat(401)]).status, 1);
    assert.equal(dry(["--username", "a"]).status, 1);
    assert.equal(dry(["--username", "a".repeat(33)]).status, 1);
    assert.equal(dry(["--description", "hello", "--username", "bot"]).status, 0);
    assert.equal(dry(["--icon", files.get("gif87")!]).status, 0);
    assert.equal(dry(["--icon", files.get("gif89")!]).status, 0);
    assert.equal(dry(["--icon", files.get("gifShort")!]).status, 0);
    assert.equal(dry(["--icon", files.get("pngWide")!]).status, 0);
    assert.equal(dry(["--icon", files.get("pngLarge")!]).status, 0);
    assert.equal(dry(["--icon", files.get("pngShort")!]).status, 0);
    assert.equal(dry(["--icon", files.get("text")!]).status, 1);
    assert.equal(dry(["--icon", files.get("jpegOk")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegFill")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegBad")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegRst")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegEnd")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegTrunc")!]).status, 0);
    assert.equal(dry(["--icon", files.get("jpegSofTrunc")!]).status, 0);
    const mismatch = `data:image/png;base64,${images.gif89.toString("base64")}`;
    const matched = `data:image/gif;base64,${images.gif89.toString("base64")}`;
    assert.equal(dry(["--icon", mismatch]).status, 0);
    assert.match(dry(["--icon", mismatch]).stderr, /magic bytes/);
    assert.equal(dry(["--icon", matched, "--username", "bot"]).status, 0);
    assert.doesNotMatch(dry(["--icon", files.get("pngLarge")!]).stdout, new RegExp(token));
    const patched = (mode: string, args: string[], status: number) => {
      const result = runNode(["--import", pathToFileURL(fetchStub).href, script, ...args], { ...base, COVERAGE_FETCH_MODE: mode });
      assert.equal(result.status, status, `${mode}\n${result.stderr}`);
      assert.equal(result.stdout.includes(token) || result.stderr.includes(token), false);
    };
    patched("ok", ["--description", "hello"], 0);
    patched("throw", ["--description", "hello"], 1);
    patched("throw-string", ["--username", "bot"], 1);
    patched("non-string", ["--description", "hello"], 2);
    patched("long", ["--description", "hello"], 2);
    patched("code", ["--description", "hello"], 2);
    patched("no-message", ["--username", "bot", "--description", "hello"], 2);
    const thrown = runNode(["--import", preload, script, "--help"], { COVERAGE_STDOUT_THROW: "1" });
    assert.equal(thrown.status, 1);
    const thrownString = runNode(["--import", preload, script, "--help"], {
      COVERAGE_STDOUT_THROW: "1",
      COVERAGE_STDOUT_THROW_STRING: "1",
    });
    assert.equal(thrownString.status, 1);
  });
});
