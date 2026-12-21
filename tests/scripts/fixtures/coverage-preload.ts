import childProcess from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import readline from "node:readline/promises";

const realSpawn = childProcess.spawnSync;
const realExec = childProcess.execSync;
const realExecFile = childProcess.execFileSync;
const realOpen = fs.promises.open.bind(fs.promises);

function ghResult(args: readonly string[]): string {
  const mode = process.env["GH_MODE"] ?? "";
  const values = args.map((value) => String(value));
  if (mode === "throw") throw new Error("gh unavailable");
  if (mode === "throw-string") throw "gh unavailable";
  if (values[0] === "issue" && values[1] === "close" && mode === "close-fail") {
    throw new Error("close failed");
  }
  if (values[0] === "issue" && values[1] === "list") {
    if (mode === "bad-json") return "not-json";
    if (mode === "object") return "{}";
    if (mode === "empty-output") return "   ";
    const search = values[values.indexOf("--search") + 1] ?? "";
    const legacy = process.env["LEGACY_TITLE"];
    if (legacy && search.startsWith(legacy) && process.env["GH_LEGACY"]) {
      return process.env["GH_LEGACY"];
    }
    return process.env["GH_PRIMARY"] ?? process.env["GH_ISSUES"] ?? "[]";
  }
  if (values[0] === "issue") return "";
  if (values[0] === "secret" && values[1] === "list") {
    const secretMode = process.env["COVERAGE_GH_MODE"] ?? "absent";
    if (secretMode === "bad-status") return "";
    if (secretMode === "not-array") return "{}";
    if (secretMode === "bad-entries") return JSON.stringify([null, { name: 1 }, { nope: true }]);
    if (secretMode === "exists") {
      return JSON.stringify([{ name: process.env["COVERAGE_SECRET_NAME"] ?? "PRESENT" }]);
    }
    return JSON.stringify([{ name: "UNRELATED_SECRET" }]);
  }
  return "";
}

childProcess.spawnSync = ((command: string, args?: readonly string[], options?: childProcess.SpawnSyncOptions) => {
  const mode = process.env["COVERAGE_SPAWN_MODE"];
  if (mode === "throw") throw new Error("spawn failed");
  if (mode === "throw-string") throw "spawn failed";
  if (mode === "ok") return { status: 0, stdout: "", stderr: "" };
  if (mode === "status-null") return { status: null, stdout: "", stderr: "" };
  if (mode === "fail") return { status: 4, stdout: "", stderr: "capture failed" };
  if (command === "gh" && (process.env["GH_MODE"] || process.env["COVERAGE_GH_MODE"])) {
    const secretMode = process.env["COVERAGE_GH_MODE"];
    const status = secretMode === "bad-status" || (secretMode === "set-fail" && args?.[1] === "set") ? 1 : 0;
    return { status, stdout: ghResult(args ?? []), stderr: status === 0 ? "" : "gh failed" };
  }
  return realSpawn(command, args, options);
}) as typeof childProcess.spawnSync;

childProcess.execFileSync = ((command: string, args?: readonly string[], options?: childProcess.ExecFileSyncOptions) => {
  if (command === "gh" && (process.env["GH_MODE"] || process.env["COVERAGE_GH_MODE"])) {
    return ghResult(args ?? []);
  }
  return realExecFile(command, args, options);
}) as typeof childProcess.execFileSync;

childProcess.execSync = ((command: string, options?: childProcess.ExecSyncOptions) => {
  const mode = process.env["COVERAGE_EXEC_MODE"];
  if (mode === "message") throw { message: "rebase message only" };
  if (mode === "string") throw "rebase string";
  if (mode === "empty-stderr") {
    const error = new Error("rebase failed");
    (error as { stderr?: string }).stderr = "";
    throw error;
  }
  return realExec(command, options);
}) as typeof childProcess.execSync;

fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
  if (process.env["COVERAGE_FS_MODE"] === "open-fail") throw new Error("open failed");
  const handle = await realOpen(...args);
  if (process.env["COVERAGE_FS_MODE"] === "write-fail") {
    handle.writeFile = async () => {
      throw new Error("write failed");
    };
  }
  return handle;
}) as typeof fs.promises.open;

if (process.env["COVERAGE_UNLINK_FAIL"] === "1") {
  fs.promises.unlink = (async () => {
    throw new Error("unlink failed");
  }) as typeof fs.promises.unlink;
}

if (process.env["COVERAGE_TTY"] === "1") {
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
}

if (process.env["COVERAGE_PROMPT"] !== undefined) {
  readline.createInterface = (() => ({
    question: async () => process.env["COVERAGE_PROMPT"] ?? "NO",
    close() {},
  })) as unknown as typeof readline.createInterface;
}

if (process.env["COVERAGE_STDOUT_THROW"] === "1") {
  process.stdout.write = (() => {
    throw process.env["COVERAGE_STDOUT_THROW_STRING"] === "1" ? "stdout failed" : new Error("stdout failed");
  }) as typeof process.stdout.write;
}

if (process.env["COVERAGE_MOCK_BROWSER"] === "1") {
  const playwright = await import("playwright");
  const token = `header.${Buffer.from(JSON.stringify({ accountId: "one" })).toString("base64url")}.signature`;
  playwright.chromium.launch = (async () => {
    const context = new EventEmitter() as EventEmitter & { newPage(): Promise<unknown> };
    context.newPage = async () => ({
      async goto() {
        if (process.env["COVERAGE_BROWSER_MODE"] === "nav-error") throw new Error("navigation failed");
        context.emit("request", {
          url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
          method: () => "GET",
          headers: () => ({ authorization: `Bearer ${token}` }),
        });
        context.emit("requestfinished", {});
      },
    });
    return {
      async newContext() {
        return context;
      },
      async close() {},
    };
  }) as unknown as typeof playwright.chromium.launch;

  globalThis.fetch = (async (input: unknown) => {
    if (process.env["COVERAGE_FETCH_MODE"] === "throw") throw new Error("network down");
    const href = String(input);
    if (href.includes("/auth/me")) {
      return new Response(process.env["COVERAGE_IDENTITY_BODY"] ?? "{\"payload\":{\"accountId\":\"one\"}}", {
        status: Number(process.env["COVERAGE_IDENTITY_STATUS"] ?? "200"),
        headers: { "content-type": process.env["COVERAGE_IDENTITY_TYPE"] ?? "application/json" },
      });
    }
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

syncBuiltinESMExports();
