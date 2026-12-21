import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { main, type CaptureMainDependencies } from "../../scripts/capture-token.ts";

type LaunchBrowser = NonNullable<CaptureMainDependencies["launchBrowser"]>;

function asLaunchBrowser(launch: () => Promise<unknown>): LaunchBrowser {
  return launch as unknown as LaunchBrowser;
}

const FAKE_TOKEN = "header.payload.signature";
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function silentConsole() {
  const priorLog = console.log;
  const priorError = console.error;
  const lines: string[] = [];
  console.log = (...parts: unknown[]) => lines.push(parts.join(" "));
  console.error = (...parts: unknown[]) => lines.push(parts.join(" "));
  return {
    lines,
    restore() {
      console.log = priorLog;
      console.error = priorError;
    },
  };
}

function frozenBrowser(options: { emitToken?: boolean; screenshotFails?: boolean } = {}) {
  const context = new EventEmitter();
  const page = {
    goto: async () => {
      if (options.emitToken) {
        context.emit("request", {
          url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
          headers: () => ({ authorization: `Bearer ${FAKE_TOKEN}` }),
        });
      }
    },
    locator: () => {
      throw new Error("no login form in fixture");
    },
    screenshot: async () => {
      if (options.screenshotFails) throw new Error("screenshot unavailable");
    },
    frames: () => [
      {
        url: () => "https://home.startrekfleetcommand.com/store",
        evaluate: async () => ({ url: "https://example.invalid/login", inputs: [], buttons: [] }),
      },
    ],
    evaluate: async () => ({ localStorage: {}, sessionStorage: {} }),
  };
  const fakeContext = Object.assign(context, {
    newPage: async () => page,
    cookies: async () => [
      {
        name: "session",
        domain: "example.invalid",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        expires: -1,
        value: "not-a-token",
      },
    ],
  });
  let closed = false;
  return {
    browser: {
      newContext: async () => fakeContext,
      close: async () => {
        closed = true;
      },
    },
    closed: () => closed,
  };
}

describe("capture-token CLI seams", () => {
  const priorFetch = globalThis.fetch;
  const priorExit = process.exitCode;
  const envBackup = {
    email: process.env.STFC_EMAIL,
    password: process.env.STFC_PASSWORD,
    otp: process.env.STFC_OTP,
    debugDir: process.env.STFC_DEBUG_DIR,
  };

  afterEach(() => {
    globalThis.fetch = priorFetch;
    process.exitCode = priorExit;
    for (const [key, value] of Object.entries({
      STFC_EMAIL: envBackup.email,
      STFC_PASSWORD: envBackup.password,
      STFC_OTP: envBackup.otp,
      STFC_DEBUG_DIR: envBackup.debugDir,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("prints usage for help and rejects invalid arguments before launching a browser", async () => {
    const help = silentConsole();
    process.exitCode = 1;
    await main(["--help"]);
    assert.equal(process.exitCode, 0);
    assert.match(help.lines.join("\n"), /npm run capture-token/);
    help.restore();

    const invalid = silentConsole();
    await main(["--timeout", "0"]);
    assert.equal(process.exitCode, 2);
    assert.match(invalid.lines.join("\n"), /Invalid --timeout/);
    invalid.restore();

    const unknown = silentConsole();
    await main(["--not-a-flag"]);
    assert.equal(process.exitCode, 2);
    assert.match(unknown.lines.join("\n"), /Unknown arg: --not-a-flag/);
    unknown.restore();
  });

  it("emits CI JSON only after identity validation and does not write the local backup", async () => {
    process.env.STFC_EMAIL = "fixture@example.invalid";
    process.env.STFC_PASSWORD = "not-a-password";
    delete process.env.STFC_OTP;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      seen.push(String(url));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const browser = frozenBrowser({ emitToken: true });
    const logs = silentConsole();
    const stdout: string[] = [];
    const priorWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await main(["--ci", "--timeout", "2"], { launchBrowser: asLaunchBrowser(async () => browser.browser) });
      assert.equal(process.exitCode ?? 0, 0);
      assert.equal(browser.closed(), true);
      assert.deepEqual(JSON.parse(stdout.join("")), { name: "main", token: FAKE_TOKEN });
      assert.match(seen.join("\n"), /\/auth\/me$/);
      assert.doesNotMatch(logs.lines.join("\n"), new RegExp(FAKE_TOKEN));
    } finally {
      process.stdout.write = priorWrite;
      logs.restore();
    }
  });

  it("writes redacted diagnostics and a failure screenshot when CI capture times out", async () => {
    process.env.STFC_EMAIL = "fixture@example.invalid";
    delete process.env.STFC_PASSWORD;
    const shotDir = mkdtempSync(path.join(tmpdir(), "stfc-capture-debug-"));
    process.env.STFC_DEBUG_DIR = shotDir;
    const browser = frozenBrowser();
    const logs = silentConsole();
    try {
      await main(["--ci", "--debug", "--timeout", "1"], { launchBrowser: asLaunchBrowser(async () => browser.browser) });
      assert.equal(process.exitCode, 1);
      assert.match(logs.lines.join("\n"), /Timed out after 1s/);
      assert.match(logs.lines.join("\n"), /Diagnostics written to/);
      assert.match(logs.lines.join("\n"), /Failure screenshot written/);
      assert.match(logs.lines.join("\n"), /DOM input inventory written/);
      const diagDir = path.join(REPO_ROOT, "playwright-diagnostics");
      const diagFiles = readdirSync(diagDir).filter((name) => name.startsWith("diag-"));
      assert.ok(diagFiles.length > 0);
      const diag = JSON.parse(readFileSync(path.join(diagDir, diagFiles.at(-1)!), "utf8"));
      assert.equal(diag.cookies[0].valueLength, "not-a-token".length);
      assert.equal(diag.cookies[0].value, undefined);
      assert.equal(readFileSync(path.join(shotDir, "dom-inputs.json"), "utf8").includes("not-a-token"), false);
    } finally {
      logs.restore();
      rmSync(shotDir, { recursive: true, force: true });
      const diagDir = path.join(REPO_ROOT, "playwright-diagnostics");
      for (const name of readdirSync(diagDir).filter((entry) => entry.startsWith("diag-"))) {
        rmSync(path.join(diagDir, name), { force: true });
      }
    }
  });

  it("reports a browser launch failure without attempting capture", async () => {
    process.env.STFC_EMAIL = "fixture@example.invalid";
    const logs = silentConsole();
    await main(["--ci", "--timeout", "1"], {
      launchBrowser: async () => {
        throw new Error("chromium missing");
      },
    });
    assert.equal(process.exitCode, 1);
    assert.match(logs.lines.join("\n"), /Failed to launch Chromium/);
    assert.match(logs.lines.join("\n"), /playwright:install/);
    logs.restore();
  });
});
