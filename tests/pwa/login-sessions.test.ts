import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  LoginSessionError,
  LoginSessionManager,
  type BrowserLoginSession,
} from "../../pwa-browser/src/login-sessions.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function session(overrides: Partial<BrowserLoginSession> = {}): BrowserLoginSession & { closes: number } {
  const state = { closes: 0 };
  return {
    screenshot: async () => Buffer.from("png"),
    submitOtp: async () => "header.payload.signature",
    close: async () => { state.closes++; },
    ...overrides,
    get closes() { return state.closes; },
  };
}

describe("login session manager", { concurrency: 1 }, () => {
  it("starts one session, returns a screenshot, and cancels it", async () => {
    const browser = session();
    const manager = new LoginSessionManager({ open: async (email) => {
      assert.equal(email, "owner@example.com");
      return browser;
    } });
    const started = await manager.start("main", "owner@example.com");
    assert.match(started.id, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(started.screenshot, Buffer.from("png").toString("base64"));
    await manager.cancel(started.id);
    assert.equal(browser.closes, 1);
    await assert.rejects(manager.cancel(started.id), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 404);
  });

  it("rejects invalid names, emails, overlap, and an already aborted caller", async () => {
    let opens = 0;
    const manager = new LoginSessionManager({
      open: async () => {
        opens++;
        return session();
      },
    });
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(manager.start("main", "owner@example.com", aborted.signal), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 410);
    await assert.rejects(manager.start("bad name", "owner@example.com"), /valid account name/);
    await assert.rejects(manager.start("a".repeat(65), "owner@example.com"), /valid account name/);
    await assert.rejects(manager.start("main", "not-an-email"), /valid email/);
    await assert.rejects(manager.start("main", `${"a".repeat(250)}@example.com`), /valid email/);
    await assert.rejects(manager.start("main", 12), /valid email/);
    assert.equal(opens, 0);

    const longEmail = `${"a".repeat(3)}@${"b".repeat(248)}.c`;
    assert.equal(longEmail.length, 254);
    const started = await manager.start("a".repeat(64), longEmail);
    await assert.rejects(manager.start("other", "owner@example.com"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 429);
    await manager.cancel(started.id);
  });

  it("releases the starting slot when the browser fails and when the caller aborts mid-open", async () => {
    const opening = deferred<BrowserLoginSession>();
    let opens = 0;
    const manager = new LoginSessionManager({
      open: async () => {
        opens++;
        if (opens === 1) throw new Error("chromium failed");
        return opening.promise;
      },
    });
    await assert.rejects(manager.start("main", "owner@example.com"), /chromium failed/);
    const controller = new AbortController();
    const pending = manager.start("main", "owner@example.com", controller.signal);
    await assert.rejects(manager.start("other", "owner@example.com"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 429);
    controller.abort();
    const browser = session();
    opening.resolve(browser);
    await assert.rejects(pending, (error: unknown) => error instanceof LoginSessionError && error.status === 410);
    assert.equal(browser.closes, 1);
    const next = await manager.start("main", "owner@example.com");
    await manager.cancel(next.id);
  });

  it("closes a session whose screenshot fails or whose caller disconnects after the page opens", async () => {
    const failedShot = session({ screenshot: async () => { throw new Error("blank page"); } });
    const manager = new LoginSessionManager({ open: async () => failedShot });
    await assert.rejects(manager.start("main", "owner@example.com"), /blank page/);
    assert.equal(failedShot.closes, 1);

    const controller = new AbortController();
    const late = session({
      screenshot: async () => {
        controller.abort();
        return Buffer.from("png");
      },
    });
    const lateManager = new LoginSessionManager({ open: async () => late });
    await assert.rejects(
      lateManager.start("main", "owner@example.com", controller.signal),
      (error: unknown) => error instanceof LoginSessionError && error.status === 410,
    );
    assert.equal(late.closes, 1);
  });

  it("keeps a wrong code retryable until the third rejection, then closes", async () => {
    const browser = session({
      submitOtp: async () => { throw new LoginSessionError("The verification code was not accepted.", 422); },
    });
    const manager = new LoginSessionManager({ open: async () => browser });
    const started = await manager.start("main", "owner@example.com");
    await assert.rejects(manager.verify(started.id, "12"), /6-digit/);
    await assert.rejects(manager.verify(started.id, 123456), /6-digit/);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(manager.verify(started.id, "000000"), /not accepted/);
    }
    await assert.rejects(manager.verify(started.id, "000000"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 429 && /attempt limit/.test(error.message));
    assert.equal(browser.closes, 1);
    await assert.rejects(manager.verify(started.id, "000000"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 404);
  });

  it("rejects a second verification while the first is running and closes on success", async () => {
    const pending = deferred<string>();
    const browser = session({ submitOtp: async () => pending.promise });
    const manager = new LoginSessionManager({ open: async () => browser });
    const started = await manager.start("main", "owner@example.com");
    const first = manager.verify(started.id, "123456");
    await assert.rejects(manager.verify(started.id, "123456"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 409);
    pending.resolve("header.payload.signature");
    assert.deepEqual(await first, { accountName: "main", token: "header.payload.signature" });
    assert.equal(browser.closes, 1);
  });

  it("closes and rethrows unexpected verification failures", async () => {
    const browser = session({
      submitOtp: async () => { throw new LoginSessionError("The email-code challenge is no longer available.", 410); },
    });
    const manager = new LoginSessionManager({ open: async () => browser });
    const started = await manager.start("main", "owner@example.com");
    await assert.rejects(manager.verify(started.id, "123456"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 410);
    assert.equal(browser.closes, 1);

    const generic = session({ submitOtp: async () => { throw "boom"; } });
    const genericManager = new LoginSessionManager({ open: async () => generic });
    const genericSession = await genericManager.start("alt", "owner@example.com");
    await assert.rejects(genericManager.verify(genericSession.id, "123456"), (error: unknown) => error === "boom");
    assert.equal(generic.closes, 1);
    await assert.rejects(genericManager.verify("not-a-session", "123456"), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 404);
  });

  it("expires a session when the clock passes the deadline and ignores a second close", async () => {
    let now = 1_000;
    const browser = session();
    const timers: Array<() => void> = [];
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      timers.push(fn);
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      const manager = new LoginSessionManager({ open: async () => browser }, () => now);
      const started = await manager.start("main", "owner@example.com");
      assert.equal(timers.length, 1);
      now += 10 * 60 * 1000;
      await assert.rejects(manager.verify(started.id, "123456"), (error: unknown) =>
        error instanceof LoginSessionError && error.status === 404);
      assert.equal(browser.closes, 1);
      timers[0]!();
      assert.equal(browser.closes, 1);
    } finally {
      globalThis.setTimeout = original;
    }
  });

  it("closes when the caller aborts and logs browser cleanup failures", async () => {
    const errorLog = mock.method(console, "error", () => {});
    const controller = new AbortController();
    const browser = session({
      close: async () => { throw new Error("browser already closed"); },
    });
    const manager = new LoginSessionManager({ open: async () => browser });
    const started = await manager.start("main", "owner@example.com", controller.signal);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await assert.rejects(manager.cancel(started.id), (error: unknown) =>
      error instanceof LoginSessionError && error.status === 404);
    assert.match(errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n"), /Login browser cleanup failed Error/);

    const stringFailure = session({ close: async () => { throw "nope"; } });
    const second = new LoginSessionManager({ open: async () => stringFailure });
    const again = await second.start("alt", "owner@example.com");
    await second.cancel(again.id);
    assert.match(errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n"), /UnknownError/);
    errorLog.mock.restore();
  });
});
