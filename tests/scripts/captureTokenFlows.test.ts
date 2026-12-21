import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  beginEmailLogin,
  captureToken,
  clickFirstAvailable,
  fillOtp,
  findOtpEntry,
  main,
  promptAndSubmitOtp,
  validateToken,
  verifyAccountId,
  type CaptureMainDependencies,
  type OtpEntry,
} from "../../scripts/capture-token.ts";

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

type FakeEl = {
  isVisible: () => Promise<boolean>;
  isEnabled: () => Promise<boolean>;
  click: (options?: unknown) => Promise<void>;
  fill: (value: string) => Promise<void>;
  textContent: () => Promise<string>;
};

function element(options: { visible?: boolean; enabled?: boolean; click?: () => Promise<void>; fill?: (value: string) => Promise<void>; text?: string } = {}): FakeEl {
  return {
    isVisible: async () => options.visible ?? true,
    isEnabled: async () => options.enabled ?? true,
    click: options.click ?? (async () => {}),
    fill: options.fill ?? (async () => {}),
    textContent: async () => options.text ?? "",
  };
}

function loginPage(options: {
  cookie?: boolean;
  signIn?: boolean;
  email?: boolean;
  continueButton?: boolean;
  otp?: "single" | "split" | "none";
  passwordSwitch?: boolean;
  password?: boolean;
  otpError?: string;
  invokeEvaluate?: boolean;
  evaluateThrows?: boolean;
  screenshotThrows?: boolean;
}) {
  const clicks: string[] = [];
  const filled: string[] = [];
  const frame = {
    url: () => "https://example.invalid/login",
    $: async (selector: string) => {
      if (options.otp === "single" && selector.includes("one-time-code")) return element();
      return null;
    },
    locator: () => ({
      count: async () => (options.otp === "split" ? 6 : 0),
      first: () => ({ isVisible: async () => options.otp === "split" }),
      nth: () => ({
        click: async () => clicks.push("digit"),
        fill: async (digit: string) => {
          if (digit === "9") throw new Error("fill rejected");
          filled.push(digit);
        },
      }),
    }),
    evaluate: async (fn: () => unknown) => {
      if (options.evaluateThrows) throw new Error("frame evaluate failed");
      if (!options.invokeEvaluate) return { url: "https://example.invalid/login", inputs: [], buttons: [] };
      const priorDocument = (globalThis as { document?: unknown }).document;
      const priorLocation = (globalThis as { location?: unknown }).location;
      (globalThis as { document?: unknown }).document = {
        querySelectorAll: (selector: string) => {
          if (selector.includes("input")) {
            return [{
              tagName: "INPUT",
              id: "otp",
              getAttribute: (name: string) => (name === "type" ? "text" : null),
              getClientRects: () => [1],
              shadowRoot: null,
            }];
          }
          if (selector === "button") return [{ textContent: "Verify", getAttribute: () => "submit", disabled: false }];
          return [{ tagName: "DIV", id: "host", shadowRoot: {} }];
        },
      };
      (globalThis as { location?: unknown }).location = { href: "https://example.invalid/login" };
      try {
        return fn();
      } finally {
        (globalThis as { document?: unknown }).document = priorDocument;
        (globalThis as { location?: unknown }).location = priorLocation;
      }
    },
  };
  const page = {
    goto: async () => {},
    waitForTimeout: async () => {
      clicks.push("wait");
      if (clicks.filter((item) => item === "wait").length > 5) throw new Error("login wait exceeded fixture budget");
    },
    keyboard: { type: async (digit: string) => filled.push(`key:${digit}`) },
    $: async (selector: string) => {
      if (selector.includes("onetrust") && options.cookie) return element({ click: async () => { clicks.push("cookie"); } });
      if (selector.includes("email") && options.email !== false) return element({ fill: async (value) => { filled.push(value); } });
      if (selector.includes("password") && options.password) return element({ fill: async () => { filled.push("password"); } });
      if ((selector.includes("Continue") || selector.includes("submit") || selector.includes("ant-btn")) && options.continueButton !== false) {
        return element({ click: async () => { clicks.push("continue"); } });
      }
      if (selector.includes("Verify") && options.continueButton !== false) return element({ click: async () => { clicks.push("verify"); } });
      if (selector.includes("alert") && options.otpError) return element({ text: options.otpError });
      return null;
    },
    locator: (selector: string) => {
      const missing = selector.includes("log-in-button") && options.signIn === false;
      const node = {
        count: async () => (selector.includes("password instead") && options.passwordSwitch ? 1 : 0),
        click: async () => clicks.push(selector),
        waitFor: async () => {
          if (missing) throw new Error("sign-in missing");
        },
        isVisible: async () => !missing,
        first: () => node,
        last: () => node,
      };
      return node;
    },
    frames: () => [frame],
    evaluate: async (fn: () => unknown) => {
      if (options.evaluateThrows) throw new Error("page evaluate failed");
      if (!options.invokeEvaluate) return { localStorage: {}, sessionStorage: {} };
      const priorWindow = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = {
        localStorage: {
          length: 2,
          key: (index: number) => (index === 0 ? null : "session"),
          getItem: () => "abcdefgh.ijklmnop.qrstuvwx",
        },
        sessionStorage: { length: 0, key: () => null, getItem: () => "" },
      };
      try {
        return fn();
      } finally {
        (globalThis as { window?: unknown }).window = priorWindow;
      }
    },
    screenshot: async () => {
      if (options.screenshotThrows) throw new Error("screenshot unavailable");
    },
  };
  return { page, clicks, filled };
}

describe("capture-token remaining flows", { concurrency: 1 }, () => {
  const priorFetch = globalThis.fetch;
  const priorExit = process.exitCode;
  const envBackup = { ...process.env };

  afterEach(() => {
    globalThis.fetch = priorFetch;
    process.exitCode = priorExit;
    for (const key of ["STFC_EMAIL", "STFC_PASSWORD", "STFC_OTP", "STFC_DEBUG_DIR"]) {
      if (envBackup[key] === undefined) delete process.env[key];
      else process.env[key] = envBackup[key];
    }
  });

  it("rejects empty names, bad timeouts, and non-CI flags before launch", async () => {
    const logs = silentConsole();
    await main(["--timeout", "-1", "--name", "alt"]);
    assert.equal(process.exitCode, 2);
    assert.match(logs.lines.join("\n"), /Invalid --timeout/);
    logs.restore();

    const flags = silentConsole();
    let launched = false;
    await main(["--debug"], { launchBrowser: async () => { launched = true; throw new Error("no"); } });
    assert.equal(launched, false);
    assert.equal(process.exitCode, 1);
    assert.match(flags.lines.join("\n"), /Stopped: interactive recovery/);
    flags.restore();
  });

  it("requires an email before CI capture and reports validation failures", async () => {
    delete process.env.STFC_EMAIL;
    const missing = silentConsole();
    await main(["--ci"], { launchBrowser: async () => { throw new Error("should not launch"); } });
    assert.equal(process.exitCode, 2);
    assert.match(missing.lines.join("\n"), /STFC_EMAIL/);
    missing.restore();

    process.env.STFC_EMAIL = "fixture@example.invalid";
    globalThis.fetch = (async () => new Response("no", { status: 401 })) as typeof fetch;
    const context = new EventEmitter();
    const browser = {
      newContext: async () => Object.assign(context, { newPage: async () => ({ goto: async () => { context.emit("request", { url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me", headers: () => ({ authorization: `Bearer ${FAKE_TOKEN}` }) }); } }) }),
      close: async () => {},
    };
    const rejected = silentConsole();
    await main(["--ci", "--timeout", "2"], { launchBrowser: async () => browser });
    assert.equal(process.exitCode, 1);
    assert.match(rejected.lines.join("\n"), /Token validation failed/);
    rejected.restore();

    globalThis.fetch = (async () => { throw new Error("identity offline"); }) as typeof fetch;
    assert.deepEqual(await validateToken(FAKE_TOKEN), { ok: false, status: 0, error: "identity offline" });
    globalThis.fetch = (async () => { throw "offline"; }) as typeof fetch;
    assert.equal((await validateToken(FAKE_TOKEN)).error, "offline");
  });

  it("runs CI auto-login through password and OTP challenges with injected fakes", async () => {
    process.env.STFC_EMAIL = "fixture@example.invalid";
    process.env.STFC_PASSWORD = "not-a-password";
    process.env.STFC_OTP = "123456";
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const context = new EventEmitter();
    const ui = loginPage({ cookie: true, passwordSwitch: true, password: true, otp: "single" });
    const browser = {
      newContext: async () => Object.assign(context, { newPage: async () => ui.page, cookies: async () => [] }),
      close: async () => {},
    };
    ui.page.goto = async () => {
      context.emit("request", {
        url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
        headers: () => ({ authorization: `Bearer ${FAKE_TOKEN}` }),
      });
    };
    const logs = silentConsole();
    const stdout: string[] = [];
    const priorWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await main(["--ci", "--name", "alt", "--timeout", "5"], { launchBrowser: asLaunchBrowser(async () => browser) });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(process.exitCode ?? 0, 0);
      const payload = stdout.join("").match(/\{[^\n]+\}/);
      assert.ok(payload);
      assert.equal(JSON.parse(payload[0]).name, "alt");
      assert.ok(ui.filled.includes("fixture@example.invalid"));
    } finally {
      process.stdout.write = priorWrite;
      logs.restore();
    }
  });

  it("executes diagnostic callbacks and records screenshot or DOM failures", async () => {
    process.env.STFC_EMAIL = "fixture@example.invalid";
    delete process.env.STFC_PASSWORD;
    delete process.env.STFC_OTP;
    const shotDir = mkdtempSync(path.join(tmpdir(), "stfc-capture-flow-"));
    process.env.STFC_DEBUG_DIR = shotDir;
    const context = new EventEmitter();
    const invoked = loginPage({ invokeEvaluate: true, screenshotThrows: true });
    const browser = {
      newContext: async () => Object.assign(context, {
        newPage: async () => invoked.page,
        cookies: async () => [{ name: "sid", domain: "example.invalid", path: "/", httpOnly: true, secure: true, sameSite: "Lax", expires: Math.floor(Date.now() / 1000) + 30, value: "redacted-cookie" }],
      }),
      close: async () => {},
    };
    const logs = silentConsole();
    try {
      await main(["--ci", "--debug", "--timeout", "1"], { launchBrowser: asLaunchBrowser(async () => browser) });
      assert.equal(process.exitCode, 1);
      assert.match(logs.lines.join("\n"), /Failed to write failure screenshot/);
      const diagDir = path.join(REPO_ROOT, "playwright-diagnostics");
      const diag = JSON.parse(readFileSync(path.join(diagDir, readdirSync(diagDir).filter((name) => name.startsWith("diag-")).at(-1)!), "utf8"));
      assert.equal(diag.storage.localStorage.session.jwtShape, true);
      assert.equal(diag.cookies[0].value, undefined);
      assert.ok(readFileSync(path.join(shotDir, "dom-inputs.json"), "utf8").includes("INPUT"));
    } finally {
      logs.restore();
      rmSync(shotDir, { recursive: true, force: true });
    }

    const failing = loginPage({ evaluateThrows: true });
    failing.page.frames = () => {
      throw new Error("frames unavailable");
    };
    const failingBrowser = {
      newContext: async () => Object.assign(new EventEmitter(), { newPage: async () => failing.page, cookies: async () => [] }),
      close: async () => {},
    };
    const failureLogs = silentConsole();
    try {
      await main(["--ci", "--debug", "--timeout", "1"], { launchBrowser: asLaunchBrowser(async () => failingBrowser) });
      assert.match(failureLogs.lines.join("\n"), /Failed to write diagnostics/);
      assert.match(failureLogs.lines.join("\n"), /Failed to write DOM inventory/);
    } finally {
      failureLogs.restore();
      const diagDir = path.join(REPO_ROOT, "playwright-diagnostics");
      for (const name of readdirSync(diagDir).filter((entry) => entry.startsWith("diag-"))) rmSync(path.join(diagDir, name), { force: true });
    }
  });
});
