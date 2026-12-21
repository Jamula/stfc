import { before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import "./install-playwright-stubs.ts";
import { LoginSessionError } from "../../pwa-browser/src/login-sessions.js";

type Factory = {
  open(email: string, signal?: AbortSignal): Promise<{
    screenshot(): Promise<Buffer>;
    submitOtp(code: string): Promise<string>;
    close(): Promise<void>;
  }>;
};

let PlaywrightLoginFactory: new () => Factory;

before(async () => {
  ({ PlaywrightLoginFactory } = await import("../../pwa-browser/src/playwright-login.ts"));
});

interface FakeControls {
  launchError?: unknown;
  closeError?: unknown;
  contextCloseError?: unknown;
  begin?: (email: string) => Promise<boolean> | boolean;
  findOtp?: () => Promise<boolean>;
  fill?: (code: string) => Promise<void>;
  click?: (selectors: string[]) => Promise<boolean>;
  captured?: Promise<{ token?: string } | null>;
  screenshot?: Buffer;
  gotoError?: unknown;
  onGoto?: () => void;
}

function install(controls: FakeControls) {
  const events: string[] = [];
  const page = {
    async goto(url: string, options: unknown) {
      events.push(`goto:${url}:${JSON.stringify(options)}`);
      controls.onGoto?.();
      if (controls.gotoError) throw controls.gotoError;
    },
    async waitForTimeout(ms: number) {
      events.push(`wait:${ms}`);
      now += ms;
    },
    async screenshot() {
      return controls.screenshot ?? Buffer.from("png");
    },
  };
  const context = {
    async newPage() { return page; },
    async close() {
      events.push("context-close");
      if (controls.contextCloseError) throw controls.contextCloseError;
    },
  };
  const browser = {
    async newContext(options: unknown) {
      events.push(`context:${JSON.stringify(options)}`);
      return context;
    },
    async close() {
      events.push("browser-close");
      if (controls.closeError) throw controls.closeError;
    },
  };
  globalThis.__stfcPlaywright = {
    launch: async (options: unknown) => {
      events.push(`launch:${JSON.stringify(options)}`);
      if (controls.launchError) throw controls.launchError;
      return browser;
    },
  };
  globalThis.__stfcCapture = {
    beginEmailLogin: async (_page: unknown, email: string) => {
      events.push(`begin:${email}`);
      return controls.begin ? controls.begin(email) : true;
    },
    captureToken: () => controls.captured ?? Promise.resolve({ token: "header.payload.signature" }),
    clickFirstAvailable: async (_page: unknown, selectors: string[]) => {
      events.push(`click:${selectors.join("|")}`);
      return controls.click ? controls.click(selectors) : true;
    },
    fillOtp: async (_page: unknown, _entry: unknown, code: string) => {
      events.push(`fill:${code}`);
      if (controls.fill) await controls.fill(code);
    },
    findOtpEntry: async () => {
      events.push("find");
      return controls.findOtp ? controls.findOtp() : true;
    },
  };
  return { events, page };
}

let now = 1_000_000;
const realNow = Date.now;

describe("Playwright login factory", { concurrency: 1 }, () => {
  it("opens a mobile store session and returns the captured token", async () => {
    Date.now = () => now;
    let finds = 0;
    const { events } = install({
      findOtp: async () => {
        finds++;
        return finds < 3;
      },
    });
    try {
      const factory = new PlaywrightLoginFactory();
      const session = await factory.open("owner@example.com");
      assert.deepEqual(await session.screenshot(), Buffer.from("png"));
      assert.equal(await session.submitOtp("123456"), "header.payload.signature");
      await session.close();
      assert.match(events.join("\n"), /launch:\{"headless":true/);
      assert.match(events.join("\n"), /no-sandbox/);
      const storeGoto = events.find((event) => event.startsWith("goto:"));
      assert.ok(storeGoto);
      const storeUrl = new URL(storeGoto.slice("goto:".length, storeGoto.lastIndexOf(":{")));
      assert.equal(storeUrl.protocol, "https:");
      assert.equal(storeUrl.hostname, "home.startrekfleetcommand.com");
      assert.equal(storeUrl.pathname, "/store");
      assert.match(events.join("\n"), /begin:owner@example.com/);
      assert.match(events.join("\n"), /button:has-text\("Verify"\)/);
      assert.match(events.join("\n"), /fill:123456/);
      assert.match(events.join("\n"), /browser-close/);
    } finally {
      Date.now = realNow;
    }
  });

  it("wraps a missing sign-in page and cleans up a failing browser", async () => {
    const errorLog = mock.method(console, "error", () => {});
    Date.now = () => now;
    install({
      begin: () => false,
      contextCloseError: new Error("context gone"),
      closeError: "browser gone",
    });
    try {
      await assert.rejects(new PlaywrightLoginFactory().open("owner@example.com"), (error: unknown) =>
        error instanceof LoginSessionError && error.status === 422 && /could not be opened/.test(error.message));
      const logged = errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
      assert.match(logged, /context cleanup failed Error/);
      assert.match(logged, /browser cleanup failed UnknownError/);
    } finally {
      Date.now = realNow;
      errorLog.mock.restore();
    }
  });

  it("stops when the caller aborts before or during the code challenge", async () => {
    Date.now = () => now;
    const early = new AbortController();
    early.abort();
    install({});
    await assert.rejects(new PlaywrightLoginFactory().open("owner@example.com", early.signal), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 410);

    const duringGoto = new AbortController();
    install({
      onGoto: () => duringGoto.abort(),
    });
    await assert.rejects(
      new PlaywrightLoginFactory().open("owner@example.com", duringGoto.signal),
      (error: unknown) => error instanceof LoginSessionError && error.status === 410,
    );

    const duringLoop = new AbortController();
    let finds = 0;
    install({
      findOtp: async () => {
        finds++;
        if (finds === 1) return false;
        duringLoop.abort();
        return false;
      },
    });
    await assert.rejects(
      new PlaywrightLoginFactory().open("owner@example.com", duringLoop.signal),
      (error: unknown) => error instanceof LoginSessionError && error.status === 410,
    );
    Date.now = realNow;
  });

  it("reports a missing code challenge and an unexpected browser failure", async () => {
    Date.now = () => now;
    install({ findOtp: async () => false });
    await assert.rejects(new PlaywrightLoginFactory().open("owner@example.com"), (error: unknown) =>
      error instanceof LoginSessionError && /did not appear/.test((error as Error).message));

    install({ gotoError: new Error("navigation failed") });
    await assert.rejects(new PlaywrightLoginFactory().open("owner@example.com"), (error: unknown) =>
      error instanceof LoginSessionError && /could not be started/.test((error as Error).message));

    install({ gotoError: new LoginSessionError("The login session is no longer available.", 410) });
    await assert.rejects(new PlaywrightLoginFactory().open("owner@example.com"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 410);
    Date.now = realNow;
  });

  it("rejects an unavailable, unsubmitted, or unaccepted code and a missing token", async () => {
    Date.now = () => now;
    try {
      install({ findOtp: async () => true });
      const opened = await new PlaywrightLoginFactory().open("owner@example.com");
      globalThis.__stfcCapture!.findOtpEntry = async () => false;
      await assert.rejects(opened.submitOtp("123456"), (error: unknown) =>
        error instanceof LoginSessionError && error.status === 410);
      await opened.close();

      install({ findOtp: async () => true, click: async () => false });
      const noClick = await new PlaywrightLoginFactory().open("owner@example.com");
      await assert.rejects(noClick.submitOtp("123456"), /could not be submitted/);
      await noClick.close();

      install({ findOtp: async () => true });
      const rejected = await new PlaywrightLoginFactory().open("owner@example.com");
      globalThis.__stfcCapture!.findOtpEntry = async () => true;
      await assert.rejects(rejected.submitOtp("123456"), /was not accepted/);
      await rejected.close();

      let finds = 0;
      install({
        captured: Promise.resolve({ token: "" }),
        findOtp: async () => {
          finds++;
          return finds < 3;
        },
      });
      const missing = await new PlaywrightLoginFactory().open("owner@example.com");
      await assert.rejects(missing.submitOtp("123456"), /did not return a usable login token/);
      await missing.close();
    } finally {
      Date.now = realNow;
    }
  });

  it("logs an abort cleanup failure and removes the abort listener", async () => {
    const errorLog = mock.method(console, "error", () => {});
    Date.now = () => now;
    const controller = new AbortController();
    install({
      closeError: new Error("close failed"),
      findOtp: async () => {
        controller.abort();
        return true;
      },
    });
    try {
      const session = await new PlaywrightLoginFactory().open("owner@example.com", controller.signal);
      await assert.rejects(session.close(), /close failed/);
      const logged = errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
      assert.match(logged, /Login browser cleanup failed Error/);
    } finally {
      Date.now = realNow;
      errorLog.mock.restore();
    }
  });
});

declare global {
  var __stfcPlaywright: { launch: (options: unknown) => Promise<unknown> } | undefined;
  var __stfcCapture: {
    beginEmailLogin: (page: unknown, email: string) => Promise<boolean>;
    captureToken: (options: unknown) => Promise<{ token?: string } | null>;
    clickFirstAvailable: (page: unknown, selectors: string[]) => Promise<boolean>;
    fillOtp: (page: unknown, entry: unknown, code: string) => Promise<void>;
    findOtpEntry: (page: unknown) => Promise<unknown>;
  } | undefined;
}
