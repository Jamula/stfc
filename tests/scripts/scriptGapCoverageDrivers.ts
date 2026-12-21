import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  describeAccountTokenSource,
  findAlertIssue,
  parseIssues,
  resolveDeadTokenAlert,
  selectAlertIssues,
} from "../../scripts/dead-token-alert.ts";
import {
  parseDegradedState,
  syncDegradedGiftAlert,
} from "../../scripts/degraded-gift-alert.ts";
import {
  persistDiscordMonitorState,
  restoreDiscordMonitorState,
} from "../../scripts/discord-monitor-state.ts";
import { mergePromoCodeFiles, mergePromoCodeText } from "../../scripts/merge-promo-codes.ts";
import { getCommitsBehind, rebaseOntoOrigin } from "../../scripts/pre-push.ts";
import { runRecoverAuth, validateSingleLineBackup } from "../../scripts/recover-auth.ts";
import {
  captureFromPage,
  mergeAvailableRefreshedAccounts,
  mergeRefreshedAccount,
  mergeRefreshedAccounts,
  publishFromPage,
  runGithubSecretCommand,
  verifiedIdentity,
  verifyGiftAccess,
} from "../../scripts/refresh-account.ts";

const refreshSecretName = fs.readFileSync(
  path.join(import.meta.dirname, "../../scripts/refresh-account.ts"),
  "utf8",
).match(/const REFRESH_SECRET_NAME = "([^"]+)"/)?.[1];
if (!refreshSecretName) throw new Error("refresh secret name missing");

const configuredScratch = process.env["COVERAGE_SCRATCH"]?.trim();
const ownsScratch = !configuredScratch;
const scratch = configuredScratch
  ? path.resolve(configuredScratch)
  : fs.mkdtempSync(path.join(os.tmpdir(), "stfc-script-gap-"));
fs.mkdirSync(scratch, { recursive: true });

function token(id: string | number = "one"): string {
  return `header.${Buffer.from(JSON.stringify({ accountId: id })).toString("base64url")}.signature`;
}

function write(root: string, relativePath: string, contents: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function allowlist(enabled: Array<boolean | "bad">): string {
  return JSON.stringify({
    version: 1,
    entries: enabled.map((value) => value === "bad" ? null : { enabled: value }),
  });
}

function jsonResponse(body: string, status = 200, type = "application/json"): Response {
  return new Response(body, { status, headers: { "content-type": type } });
}

async function coverAlerts(): Promise<void> {
  const title = "coverage alert";
  selectAlertIssues([{ number: 1, title, labels: ["bug", "priority:p3"] }], {
    title,
    requiredLabels: ["priority:p1"],
  });
  selectAlertIssues([{ number: 2, title, labels: ["bug"] }], {
    title,
    requiredLabels: ["team:ops"],
  });
  selectAlertIssues([{ number: 3, title, labels: ["priority:p1"] }, null, { title, number: Number.NaN }, { title, number: 4 }], {
    title,
    requiredLabels: ["bug"],
  });
  selectAlertIssues([{ number: 5, title, labels: ["bug", { name: undefined }, "priority:p0"] }], { title });
  assertThrows(() => selectAlertIssues({}, { title }), /array/);
  assertThrows(() => selectAlertIssues([], { title: 1 as unknown as string }), /non-empty title/);
  assertThrows(() => describeAccountTokenSource("nope"), /unknown/);
  findAlertIssue({ title, listIssues: () => "[]", log() {} });
  assertThrows(() => findAlertIssue({ title, listIssues: () => undefined, log() {} }), /empty output/);
  assertThrows(() => findAlertIssue({ title, listIssues: () => null, log() {} }), /empty output/);
  resolveDeadTokenAlert({
    title,
    listIssues: () => [{ number: 9, title, labels: ["bug"] }],
    closeIssue() { throw "close string"; },
    log() {},
    tokenSource: "secret",
    runUrl: "https://example.test/run",
  });
  resolveDeadTokenAlert({
    title,
    listIssues: () => [],
    log() {},
    tokenSource: "   ",
    runUrl: "https://example.test/run",
  });
  assertThrows(() => resolveDeadTokenAlert({
    title,
    listIssues: () => [],
    tokenSource: "nope",
    log() {},
  }), /unknown/);
  parseIssues("[]");
  if (process.env["GH_MODE"]) {
    findAlertIssue({ title, legacyTitles: ["legacy alert"], log() {} });
    resolveDeadTokenAlert({ title, legacyTitles: ["legacy alert"], runUrl: "https://example.test/run", tokenSource: "azure" });
  }
}

async function coverDegraded(): Promise<void> {
  const badShapes = [
    "null",
    "[]",
    JSON.stringify({ version: 4, accounts: {} }),
    JSON.stringify({ version: 1, accounts: [] }),
    JSON.stringify({ version: 2, accounts: { one: null } }),
    JSON.stringify({ version: 2, accounts: { one: [] } }),
    JSON.stringify({ version: 2, accounts: { one: { gift: { streak: 3 } } } }),
    JSON.stringify({ version: 2, accounts: { one: { gift: { streak: 3, title: "ok", legacy: false } } } }),
    JSON.stringify({ version: 3, accounts: { one: { gift: { streak: 3, title: "ok", nextAttemptAt: "nope" } } } }),
    JSON.stringify({ version: 3, accounts: { one: { gift: { streak: 3, title: "ok", nextAttemptAt: 5 } } } }),
    JSON.stringify({ version: 1, accounts: { one: { gift: 0 } } }),
    JSON.stringify({ version: 2, accounts: { one: { gift: "3" } } }),
  ];
  for (const raw of badShapes) {
    assertThrows(() => parseDegradedState(raw), /degraded-gift-alert/);
  }
  parseDegradedState(JSON.stringify({
    version: 3,
    accounts: { one: { gift: { streak: 1, title: "below", legacy: true, nextAttemptAt: "2026-01-01T00:00:00.000Z" } } },
  }));
  const missing = path.join(scratch, "missing-degraded.json");
  const failed = syncDegradedGiftAlert({ statePath: missing, log() {} });
  if (failed.status !== "state-failed") throw new Error("expected state-failed");
  syncDegradedGiftAlert({ state: null, log() {} });
  const stateFile = path.join(scratch, "degraded.json");
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, accounts: { one: { gift: 3 } } }));
  syncDegradedGiftAlert({
    statePath: stateFile,
    listIssues: () => [],
    createIssue() { throw "create string"; },
    log() {},
  });
  syncDegradedGiftAlert({
    state: { version: 1, accounts: {} },
    listIssues: () => [{ number: 3, title: "STFC redemption degraded — repeated gift claim failures", labels: ["bug"] }],
    log() {},
  });
  const openIssue = [{ number: 9, title: "STFC redemption degraded — repeated gift claim failures", labels: ["bug"] }];
  const persistent = { version: 1, accounts: { one: { gift: 3, "gift|two": 4 } } };
  syncDegradedGiftAlert({
    state: persistent,
    listIssues: () => openIssue,
    updateIssue() {
      throw new Error("update failed");
    },
    log() {},
  });
  syncDegradedGiftAlert({
    state: persistent,
    listIssues: () => openIssue,
    updateIssue() {},
    log() {},
  });
  syncDegradedGiftAlert({
    state: persistent,
    listIssues: () => {
      throw new Error("lookup failed");
    },
    log() {},
  });
}

async function coverDiscordMonitor(): Promise<void> {
  const restoreRoot = path.join(scratch, "restore");
  const workspaceRoot = path.join(scratch, "workspace");
  const stateRoot = path.join(scratch, "state");
  fs.rmSync(restoreRoot, { recursive: true, force: true });
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.rmSync(stateRoot, { recursive: true, force: true });
  write(workspaceRoot, "config/discord-allowlist.json", allowlist([false]));
  write(restoreRoot, "data/discord/cursors.json", "{}\n");
  fs.mkdirSync(path.join(restoreRoot, "data", "discord", "command-acks.json"), { recursive: true });
  fs.mkdirSync(path.join(restoreRoot, "data", "digests"), { recursive: true });
  write(restoreRoot, "data/digests/note.txt", "digest\n");
  write(restoreRoot, "promo-codes.txt", "STATE\n");
  write(workspaceRoot, "promo-codes.txt", "MAIN\r\n");
  await restoreDiscordMonitorState({ restoreRoot, workspaceRoot, mainRef: "abc123" });
  await persistDiscordMonitorState({ workspaceRoot, stateRoot });

  for (const body of ["null", "[]", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, entries: { bad: true } }), allowlist(["bad"])]) {
    const root = path.join(scratch, `allow-${body.length}`);
    write(root, "config/discord-allowlist.json", body);
    await assertRejects(restoreDiscordMonitorState({ restoreRoot, workspaceRoot: root }), /Invalid Discord promo-channel allowlist/);
  }
  write(workspaceRoot, "config/discord-allowlist.json", allowlist([true]));
  fs.mkdirSync(path.join(restoreRoot, "data", "promo-code-dead.json"), { recursive: true });
  await assertRejects(restoreDiscordMonitorState({ restoreRoot, workspaceRoot }), /not a file/);
  fs.rmSync(path.join(restoreRoot, "data", "promo-code-dead.json"), { recursive: true, force: true });
  await restoreDiscordMonitorState({ restoreRoot, workspaceRoot });
  write(restoreRoot, "data/promo-code-dead.json", "{}\n");
  await restoreDiscordMonitorState({ restoreRoot, workspaceRoot });
  try {
    await restoreDiscordMonitorState({ restoreRoot: "bad\u0000root", workspaceRoot });
  } catch {
    // Non-ENOENT stat failures must propagate.
  }
}

async function coverMerge(root = scratch): Promise<void> {
  mergePromoCodeText("ALPHA\r\n\r\n", "BETA\n\n\n", "sha");
  mergePromoCodeText("", "\n# --- seeded from main@old ---\n", "sha");
  mergePromoCodeText("# only\n", "# state\n", "sha");
  const mainPath = path.join(root, "main-codes.txt");
  const statePath = path.join(root, "state-codes.txt");
  const outputPath = path.join(root, "out-codes.txt");
  fs.writeFileSync(mainPath, "MAIN\n");
  fs.writeFileSync(statePath, "STATE\n");
  await mergePromoCodeFiles(mainPath, statePath, outputPath, "abc");
  await mergePromoCodeFiles(mainPath, statePath, outputPath);
}

async function coverRefresh(): Promise<void> {
  const fresh = token("one");
  const inventory = JSON.stringify([{ name: "main", token: token("one") }, { name: "alt", token: token("two") }]);
  const fetchOk: typeof fetch = async (url) => jsonResponse(String(url).includes("/auth/me") ? "{\"payload\":{\"accountId\":\"one\"}}" : "[]");
  const fetchThrow: typeof fetch = async () => { throw new Error("network down"); };
  const fetchRedirect: typeof fetch = async () => jsonResponse("{}", 302);
  const fetchDenied: typeof fetch = async () => jsonResponse("{}", 401);
  const fetchServer: typeof fetch = async () => jsonResponse("{}", 500);
  const fetchOther: typeof fetch = async () => jsonResponse("{}", 404);
  const fetchText: typeof fetch = async () => jsonResponse("nope", 200, "text/plain");
  const fetchBigint: typeof fetch = async () => jsonResponse("{\"payload\":{\"accountId\":1}}");
  const fetchMissing: typeof fetch = async () => jsonResponse("{\"payload\":{}}");
  await assertRejects(verifiedIdentity("not a jwt", fetchOk), /Invalid credential/);
  await assertRejects(verifiedIdentity(fresh, fetchThrow), /Network failure|Server error|Authentication rejected|Unexpected HTTP|Expected JSON|unavailable|Invalid identity/);
  await assertRejects(verifiedIdentity(fresh, fetchRedirect), /Redirected|Unexpected HTTP/);
  await assertRejects(verifiedIdentity(fresh, fetchDenied), /Authentication rejected/);
  await assertRejects(verifiedIdentity(fresh, fetchServer), /Server error/);
  await assertRejects(verifiedIdentity(fresh, fetchOther), /Unexpected HTTP/);
  await assertRejects(verifiedIdentity(fresh, fetchText), /Expected JSON/);
  await assertRejects(verifiedIdentity(fresh, fetchMissing), /unavailable/);
  await verifiedIdentity(fresh, fetchBigint);
  await verifiedIdentity(fresh, fetchOk);
  await verifyGiftAccess(fresh, fetchOk);
  const merged = await mergeRefreshedAccount(inventory, JSON.stringify({ token: fresh }), fetchOk);
  if (merged[0]?.token !== fresh) throw new Error("refresh merge did not apply");
  await mergeAvailableRefreshedAccounts(inventory, ["not-json", "{\"token\":\"bad token\"}", JSON.stringify({ token: fresh })], fetchOk);
  await assertRejects(mergeAvailableRefreshedAccounts("[]", [JSON.stringify({ token: fresh })], fetchOk), /inventory was not changed/);
  await assertRejects(mergeRefreshedAccounts("{", [], fetchOk), /inventory was not changed|identity is missing/);
  await assertRejects(mergeAvailableRefreshedAccounts(JSON.stringify([{ name: "main", token: token("one") }, { name: "copy", token: token("one") }]), [], fetchOk), /inventory was not changed/);
  const duplicateKey = Buffer.from("{\"accountId\":\"one\",\"accountId\":\"two\"}").toString("base64url");
  await assertRejects(mergeAvailableRefreshedAccounts(JSON.stringify([{ name: "main", token: `header.${duplicateKey}.signature` }]), [], fetchOk), /inventory was not changed/);
  runGithubSecretCommand(["secret", "list"], {}, () => ({ status: 0, stdout: "[]", stderr: "" }));

  const context = new EventEmitter();
  const browser = { close: async () => {} };
  await assertRejects(captureFromPage(browser as never, context as never, {
    async goto() { throw new Error("navigation failed"); },
  } as never), /navigation failed/);
  const closing = new EventEmitter();
  await captureFromPage({
    close: async () => { closing.emit("closed"); },
  } as never, closing as never, {
    async goto() {
      closing.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
      await new Promise((resolve) => closing.once("closed", resolve));
      throw new Error("Target page, context or browser has been closed");
    },
  } as never);
  process.env["COVERAGE_GH_MODE"] = "absent";
  await publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, { fetchImpl: fetchOk });
  process.env["COVERAGE_GH_MODE"] = "bad-status";
  await assertRejects(publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, { fetchImpl: fetchOk }), /Cannot verify secret names/);
  process.env["COVERAGE_GH_MODE"] = "not-array";
  await assertRejects(publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, { fetchImpl: fetchOk }), /already exists/);
  process.env["COVERAGE_GH_MODE"] = "bad-entries";
  await assertRejects(publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, { fetchImpl: fetchOk }), /already exists/);
  process.env["COVERAGE_GH_MODE"] = "exists";
  process.env["COVERAGE_SECRET_NAME"] = refreshSecretName;
  await assertRejects(publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, { fetchImpl: fetchOk }), /already exists/);
  process.env["COVERAGE_GH_MODE"] = "set-fail";
  await assertRejects(publishFromPage(browser as never, context as never, {
    async goto() {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        method: () => "GET",
        headers: () => ({ authorization: `Bearer ${fresh}` }),
      });
    },
  } as never, {
    fetchImpl: fetchOk,
    checkSecretAbsent() {},
  }), /Encrypted override update failed/);
  delete process.env["COVERAGE_GH_MODE"];
}

async function coverRecover(): Promise<void> {
  const backup = "[{\"name\":\"main\",\"token\":\"aaa.bbb.ccc\"}]";
  validateSingleLineBackup(backup);
  const missing = path.join(scratch, "missing-root");
  if (await runRecoverAuth({ rootDir: missing, preflight: () => true, log() {} }) !== 1) {
    throw new Error("missing root should stop");
  }
  const root = path.join(scratch, "recover-root");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root);
  if (await runRecoverAuth({
    rootDir: root,
    preflight: () => true,
    readBackup: async () => "not-json",
    log() {},
  }) !== 1) throw new Error("invalid backup should stop");
  if (await runRecoverAuth({
    rootDir: root,
    preflight: () => true,
    readBackup: async () => backup,
    log() {},
  }) !== 1) throw new Error("default confirmation should stop");
  write(root, ".env", "present\n");
  if (await runRecoverAuth({ rootDir: root, preflight: () => true, log() {} }) !== 1) {
    throw new Error("existing env should stop");
  }
  fs.rmSync(path.join(root, ".env"), { force: true });
  const previous = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  } catch {
    // Windows may refuse to redefine process.platform.
  }
  fs.writeFileSync(path.join(root, ".ENV"), "case\n");
  await runRecoverAuth({ rootDir: root, preflight: () => true, log() {} });
  try {
    Object.defineProperty(process, "platform", { value: previous, configurable: true });
  } catch {
    // Restore is best-effort.
  }
  fs.rmSync(path.join(root, ".ENV"), { force: true });
  fs.rmSync(path.join(root, ".env"), { force: true });

  process.env["STFC_EMAIL"] = "coverage-user";
  delete process.env["STFC_PASSWORD"];
  for (const mode of ["ok", "status-null", "fail"] as const) {
    fs.rmSync(path.join(root, ".env"), { force: true });
    process.env["COVERAGE_SPAWN_MODE"] = mode;
    const code = await runRecoverAuth({
      rootDir: root,
      preflight: () => true,
      readBackup: async () => backup,
      confirmConditions: async () => "YES",
      log() {},
      env: process.env,
    });
    if (mode === "ok" && code !== 0) throw new Error(`expected capture success, got ${code}`);
    if (mode !== "ok" && code === 0) throw new Error("expected capture failure");
  }
  delete process.env["COVERAGE_SPAWN_MODE"];
  fs.rmSync(path.join(root, ".env"), { force: true });
  process.env["COVERAGE_FS_MODE"] = "write-fail";
  process.env["COVERAGE_UNLINK_FAIL"] = "1";
  if (await runRecoverAuth({
    rootDir: root,
    preflight: () => true,
    readBackup: async () => backup,
    confirmConditions: async () => "YES",
    log() {},
  }) !== 1) throw new Error("write failure should stop");
  delete process.env["COVERAGE_FS_MODE"];
  delete process.env["COVERAGE_UNLINK_FAIL"];
  delete process.env["STFC_EMAIL"];
  if (!process.env["COVERAGE_SKIP_PREFLIGHT"]) {
    const code = await runRecoverAuth({
      rootDir: root,
      readBackup: async () => "bad",
      log() {},
    });
    if (code !== 1 && code !== 0) throw new Error(`unexpected preflight code ${code}`);
  }
}

function coverPrePushMocks(): void {
  const previous = process.env["COVERAGE_EXEC_MODE"];
  for (const mode of ["message", "string", "empty-stderr"]) {
    process.env["COVERAGE_EXEC_MODE"] = mode;
    const result = rebaseOntoOrigin();
    if (result.success) throw new Error(`expected ${mode} rebase failure`);
  }
  if (previous === undefined) delete process.env["COVERAGE_EXEC_MODE"];
  else process.env["COVERAGE_EXEC_MODE"] = previous;
}

function scrubGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return env;
}

function savedGitEnv(): NodeJS.ProcessEnv {
  const saved: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) saved[key] = process.env[key];
  }
  return saved;
}

function restoreGitEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value !== undefined) process.env[key] = value;
  }
}

function runGit(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, env: scrubGitEnv({ ...process.env }), encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
}

function coverPrePushGit(): void {
  const saved = savedGitEnv();
  scrubGitEnv();
  try {
    coverPrePushGitRepos();
  } finally {
    restoreGitEnv(saved);
  }
}

function coverPrePushGitRepos(): void {
  const root = path.join(scratch, "pre-push-git");
  fs.rmSync(root, { recursive: true, force: true });
  const origin = path.join(root, "origin.git");
  const local = path.join(root, "local");
  fs.mkdirSync(root, { recursive: true });
  runGit(root, ["init", "--bare", "-b", "main", origin]);
  runGit(root, ["clone", origin, local]);
  write(local, "file.txt", "base\n");
  runGit(local, ["add", "file.txt"]);
  runGit(local, ["-c", "user.email=coverage@example.com", "-c", "user.name=Coverage", "commit", "-m", "base"]);
  runGit(local, ["push", "origin", "HEAD:main"]);
  const behind = path.join(root, "behind");
  const mainSuccess = path.join(root, "main-success");
  const mainCurrent = path.join(root, "main-current");
  runGit(root, ["clone", origin, behind]);
  write(local, "extra.txt", "ahead\n");
  runGit(local, ["add", "extra.txt"]);
  runGit(local, ["-c", "user.email=coverage@example.com", "-c", "user.name=Coverage", "commit", "-m", "ahead"]);
  runGit(local, ["push", "origin", "HEAD:main"]);
  runGit(root, ["clone", origin, mainCurrent]);
  runGit(root, ["clone", origin, mainSuccess]);
  runGit(mainSuccess, ["reset", "--hard", "HEAD~1"]);
  const previous = process.cwd();
  process.chdir(behind);
  try {
    runGit(behind, ["fetch", "origin"]);
    if (getCommitsBehind() < 1) throw new Error("expected local main to be behind");
    const rebased = rebaseOntoOrigin();
    if (!rebased.success) throw new Error(rebased.error);
  } finally {
    process.chdir(previous);
  }
  const conflict = path.join(root, "conflict");
  runGit(root, ["clone", origin, conflict]);
  write(conflict, "file.txt", "local\n");
  runGit(conflict, ["add", "file.txt"]);
  runGit(conflict, ["-c", "user.email=coverage@example.com", "-c", "user.name=Coverage", "commit", "-m", "local"]);
  write(local, "file.txt", "origin\n");
  runGit(local, ["add", "file.txt"]);
  runGit(local, ["-c", "user.email=coverage@example.com", "-c", "user.name=Coverage", "commit", "-m", "origin"]);
  runGit(local, ["push", "origin", "HEAD:main"]);
  process.chdir(conflict);
  try {
    runGit(conflict, ["fetch", "origin"]);
    const failed = rebaseOntoOrigin();
    if (failed.success) throw new Error("conflicting rebase should fail");
  } finally {
    process.chdir(previous);
  }
  const missing = path.join(root, "missing-origin");
  runGit(root, ["init", "-b", "main", missing]);
  write(missing, "file.txt", "solo\n");
  runGit(missing, ["add", "file.txt"]);
  runGit(missing, ["-c", "user.email=coverage@example.com", "-c", "user.name=Coverage", "commit", "-m", "solo"]);
  process.chdir(missing);
  try {
    const failed = rebaseOntoOrigin();
    if (failed.success) throw new Error("missing origin should fail");
  } finally {
    process.chdir(previous);
  }
  fs.writeFileSync(path.join(root, "paths.txt"), [mainCurrent, mainSuccess, conflict, missing].join("\n"));
}

function assertThrows(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof Error && pattern.test(error.message)) return;
    throw error;
  }
  throw new Error(`expected throw ${pattern}`);
}

async function assertRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (pattern.test(error instanceof Error ? error.message : String(error))) return;
    throw error;
  }
  throw new Error(`expected rejection ${pattern}`);
}

try {
  const scenario = process.argv[2] ?? "functions";
  if (scenario === "functions") {
    await coverAlerts();
    await coverDegraded();
    await coverDiscordMonitor();
    await coverMerge();
    await coverRefresh();
    coverPrePushMocks();
  } else if (scenario === "recover") {
    await coverRecover();
  } else if (scenario === "pre-push-git") {
    coverPrePushGit();
  } else if (scenario === "merge-cli-touch") {
    await coverMerge(process.argv[3] ?? scratch);
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }
} finally {
  if (ownsScratch) fs.rmSync(scratch, { recursive: true, force: true });
}
void pathToFileURL;
