import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";
import {
  beginEmailLogin,
  captureToken,
  clickFirstAvailable,
  fillOtp,
  findOtpEntry,
  promptAndSubmitOtp,
  verifyAccountId,
  type OtpEntry,
} from "../../scripts/capture-token.ts";

const FAKE_TOKEN = "header.payload.signature";

function element(options: { visible?: boolean; enabled?: boolean; click?: () => Promise<void>; text?: string } = {}) {
  return {
    isVisible: async () => options.visible ?? true,
    isEnabled: async () => options.enabled ?? true,
    click: options.click ?? (async () => {}),
    fill: async () => {},
    textContent: async () => options.text ?? "",
  };
}

function loginPage(options: { cookie?: boolean; signIn?: boolean; continueButton?: boolean; otp?: "single" | "split" | "none"; otpError?: string } = {}) {
  const clicks: string[] = [];
  const frame = {
    $: async (selector: string) => (options.otp === "single" && selector.includes("one-time-code") ? element() : null),
    locator: () => ({
      count: async () => (options.otp === "split" ? 6 : 0),
      first: () => ({ isVisible: async () => options.otp === "split" }),
      nth: (index: number) => ({
        click: async () => {},
        fill: async () => {
          if (index === 1) throw new Error("fill rejected");
        },
      }),
    }),
  };
  const page = {
    waitForTimeout: async () => {},
    keyboard: { type: async () => {} },
    $: async (selector: string) => {
      if (selector.includes("onetrust") && options.cookie) return element({ click: async () => { clicks.push("cookie"); } });
      if (selector.includes("email")) return element();
      if ((selector.includes("Continue") || selector.includes("submit") || selector.includes("ant-btn")) && options.continueButton !== false) return element();
      if (selector.includes("Verify") && options.continueButton !== false) return element();
      if (selector.includes("alert") && options.otpError) return element({ text: options.otpError });
      return null;
    },
    locator: (selector: string) => {
      const missing = selector.includes("log-in-button") && options.signIn === false;
      const node = {
        waitFor: async () => {
          if (missing) throw new Error("sign-in missing");
        },
        click: async () => {},
        first: () => node,
        last: () => node,
      };
      return node;
    },
    frames: () => [frame],
  };
  return { page, clicks };
}

describe("capture-token branch coverage", () => {
  const priorOtp = process.env.STFC_OTP;
  afterEach(() => {
    if (priorOtp === undefined) delete process.env.STFC_OTP;
    else process.env.STFC_OTP = priorOtp;
  });

  it("covers capture abort, request, and response branches", async () => {
    assert.deepEqual(
      await captureToken({ context: new EventEmitter(), timeoutMs: 50, signal: AbortSignal.abort() }),
      { token: null, source: "aborted" },
    );
    const context = new EventEmitter();
    const request = {
      method: () => "POST",
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
      headers: () => ({ authorization: "Bearer " }),
    };
    const capture = captureToken({ context, timeoutMs: 1000, closeAfterCapture: async () => {} });
    context.emit("request", { url: () => "http://insecure.example/api", headers: () => ({}) });
    context.emit("request", { url: () => { throw new Error("bad url"); }, headers: () => ({}) });
    context.emit("request", request);
    context.emit("requestfinished", {});
    context.emit("requestfailed", {});
    context.emit("response", { url: () => { throw new Error("bad response"); }, request: () => request });
    context.emit("response", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
      request: () => ({ method: () => "GET" }),
    });
    context.emit("response", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/other",
      request: () => request,
    });
    context.emit("response", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
      request: () => request,
      json: async () => { throw new Error("bad json"); },
    });
    context.emit("response", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
      request: () => request,
      json: async () => ({ accessToken: 12 }),
    });
    context.emit("response", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/login",
      request: () => request,
      json: async () => ({ accessToken: FAKE_TOKEN }),
    });
    context.emit("request", {
      url: () => "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/auth/me",
      headers: () => ({ authorization: "Bearer not-a-jwt" }),
    });
    context.emit("requestfinished", request);
    await assert.rejects(capture, /ambiguous/);
  });

  it("accepts a positive bigint account id and a redirected identity response", async () => {
    assert.equal(await verifyAccountId(FAKE_TOKEN, "7", async () => new Response("{\"payload\":{\"accountId\":7}}", { status: 200 })), true);
    const redirected = new Response("{\"payload\":{\"accountId\":\"7\"}}", { status: 200 });
    Object.defineProperty(redirected, "redirected", { value: true });
    assert.equal(await verifyAccountId(FAKE_TOKEN, "7", async () => redirected), false);
    assert.equal(await verifyAccountId(FAKE_TOKEN, "7", async () => { throw new Error("down"); }), false);
  });

  it("drives email and OTP controls without a browser", async () => {
    const direct = loginPage({ cookie: true, otp: "single" });
    assert.equal(await beginEmailLogin(direct.page as never, "fixture@example.invalid", () => {}), true);
    assert.ok(direct.clicks.includes("cookie"));
    assert.equal(await beginEmailLogin(loginPage({ signIn: false }).page as never, "fixture@example.invalid"), false);
    assert.equal(await beginEmailLogin(loginPage({ continueButton: false }).page as never, "fixture@example.invalid"), false);

    const page = {
      $: async (selector: string) => {
        if (selector === "hidden") return element({ visible: false });
        if (selector === "disabled") return element({ enabled: false });
        if (selector === "throws") return element({ click: async () => { throw new Error("click failed"); } });
        if (selector === "missing") return Promise.reject(new Error("gone"));
        if (selector === "ok") return element();
        return null;
      },
    };
    assert.equal(await clickFirstAvailable(page as never, ["hidden", "disabled", "throws", "missing", "ok"]), true);
    assert.equal(await clickFirstAvailable(page as never, ["hidden"]), false);

    const split = loginPage({ otp: "split" });
    const found = await findOtpEntry(split.page as never);
    assert.equal(found?.kind, "split");
    const single = await findOtpEntry(loginPage({ otp: "single" }).page as never);
    assert.equal(single?.kind, "single");
    assert.equal(await findOtpEntry(loginPage({}).page as never), null);
    if (found?.kind === "split") await fillOtp(split.page as never, found, "19");
    if (single) await fillOtp(loginPage({ otp: "single" }).page as never, single, "123456");

    process.env.STFC_OTP = "123456";
    const rejected = loginPage({ otp: "single", otpError: "Invalid code" });
    const entry = { kind: "single", el: element() as never, frame: rejected.page.frames()[0] as never } satisfies OtpEntry;
    assert.equal(await promptAndSubmitOtp({ page: rejected.page as never, entry, log: () => {}, headless: true, maxAttempts: 2 }), false);
    assert.equal(await promptAndSubmitOtp({ page: loginPage({ otp: "single" }).page as never, entry: single as OtpEntry, log: () => {}, headless: true }), true);
  });
});
