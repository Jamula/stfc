import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { TokenAccountStoreError } from "../../shared/token-accounts.js";
import { createTokenApiServer, validateStfcToken } from "../../pwa-token-api/src/http-server.js";

const API_KEY = "k".repeat(32);
const BROWSER_KEY = "b".repeat(32);
const SESSION_ID = "a".repeat(40);
const SCREENSHOT = Buffer.from("png").toString("base64");
const TOKEN = "header.payload.signature";

interface HarnessOptions {
  fetcher?: typeof fetch;
  validateToken?: (token: string) => Promise<boolean>;
  listNames?: () => Promise<string[]>;
  replace?: (name: string, token: string) => Promise<{ accountName: string; added: boolean; updatedAt: string }>;
}

async function withServer(options: HarnessOptions, run: (origin: string) => Promise<void>): Promise<void> {
  const server = createTokenApiServer({
    apiKey: API_KEY,
    browserKey: BROWSER_KEY,
    browserUrl: "https://browser.test/relay/",
    fetcher: options.fetcher ?? (async () => Response.json({})),
    validateToken: options.validateToken ?? (async () => true),
    store: {
      listNames: options.listNames ?? (async () => ["main"]),
      replace: options.replace ?? (async (name) => ({
        accountName: name,
        added: false,
        updatedAt: "2026-11-14T00:00:00.000Z",
      })),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeServer(server);
  }
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function authHeaders(body = false): Record<string, string> {
  return {
    Authorization: `Bearer ${API_KEY}`,
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
}

describe("token API server", { concurrency: 1 }, () => {
  it("rejects a non-HTTPS browser relay before listening", () => {
    assert.throws(
      () => createTokenApiServer({
        apiKey: API_KEY,
        browserKey: BROWSER_KEY,
        browserUrl: "http://browser.test",
        store: { listNames: async () => [], replace: async () => { throw new Error("unused"); } },
      }),
      /Browser relay URL must use HTTPS/,
    );
  });

  it("serves health and account names only to the configured key", async () => {
    await withServer({}, async (origin) => {
      const health = await fetch(`${origin}/healthz`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("cache-control"), "no-store");
      assert.equal(health.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(await health.json(), { status: "ok" });

      const denied = await fetch(`${origin}/accounts`, { headers: { Authorization: "Token nope" } });
      assert.equal(denied.status, 401);

      const wrongLength = await fetch(`${origin}/accounts`, { headers: { Authorization: "Bearer short" } });
      assert.equal(wrongLength.status, 401);

      const wrongSameLength = await fetch(`${origin}/accounts`, {
        headers: { Authorization: `Bearer ${"z".repeat(API_KEY.length)}` },
      });
      assert.equal(wrongSameLength.status, 401);

      const accounts = await fetch(`${origin}/accounts`, { headers: authHeaders() });
      assert.equal(accounts.status, 200);
      assert.deepEqual(await accounts.json(), { accounts: ["main"] });
    });
  });

  it("rejects unsupported methods, unknown routes, and malformed bodies", async () => {
    await withServer({}, async (origin) => {
      const put = await fetch(`${origin}/accounts`, { method: "PUT", headers: authHeaders() });
      assert.equal(put.status, 405);

      const missing = await fetch(`${origin}/sessions/missing`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: "x" }),
      });
      assert.equal(missing.status, 404);

      for (const body of ["{", "[]", "null", "1"]) {
        const response = await fetch(`${origin}/sessions/cancel`, {
          method: "POST",
          headers: authHeaders(true),
          body,
        });
        assert.equal(response.status, 400, body);
        assert.deepEqual(await response.json(), { error: "Invalid request body." });
      }

      const oversized = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers: authHeaders(true),
        body: "x".repeat(8 * 1024 + 1),
      });
      assert.equal(oversized.status, 413);
    });
  });

  it("validates start input and rejects an invalid browser session", async () => {
    const calls: string[] = [];
    await withServer({
      fetcher: async (input) => {
        calls.push(new URL(String(input)).pathname);
        return Response.json({ id: "short", screenshot: SCREENSHOT });
      },
    }, async (origin) => {
      const cases = [
        { accountName: "bad name", email: "owner@example.com" },
        { accountName: "main", email: "not-an-email" },
        { accountName: 1, email: "owner@example.com" },
        { accountName: "main", email: `${"a".repeat(250)}@example.com` },
      ];
      for (const body of cases) {
        const response = await fetch(`${origin}/sessions/start`, {
          method: "POST",
          headers: authHeaders(true),
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 400);
      }
      assert.deepEqual(calls, []);

      const invalid = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
      });
      assert.equal(invalid.status, 502);
      assert.deepEqual(calls, ["/sessions/start"]);
    });
  });

  it("returns a started session and maps browser failures without leaking unexpected statuses", async () => {
    const longError = "e".repeat(180);
    const responses = [
      Response.json({ id: SESSION_ID, screenshot: SCREENSHOT }),
      Response.json({ id: "b".repeat(39), screenshot: SCREENSHOT }),
      Response.json({ id: SESSION_ID, screenshot: "not base64!!" }),
      Response.json({ id: SESSION_ID, screenshot: "A".repeat(5_000_001) }),
      Response.json({ error: longError }, { status: 400 }),
      Response.json({ error: 12 }, { status: 422 }),
      Response.json({ error: "nope" }, { status: 500 }),
      Response.json(["nope"]),
      new Response("not-json", { status: 200, headers: { "Content-Type": "text/plain" } }),
    ];
    await withServer({
      fetcher: async (input, init) => {
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${BROWSER_KEY}`);
        assert.equal(new URL(String(input)).pathname, "/sessions/start");
        const next = responses.shift();
        if (!next) throw new Error("browser down");
        return next;
      },
    }, async (origin) => {
      const ok = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
      });
      assert.deepEqual(await ok.json(), { id: SESSION_ID, screenshot: SCREENSHOT });

      const statuses = [502, 502, 502, 400, 422, 502, 502, 502];
      const errors: string[] = [];
      for (const status of statuses) {
        const response = await fetch(`${origin}/sessions/start`, {
          method: "POST",
          headers: authHeaders(true),
          body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
        });
        assert.equal(response.status, status);
        const payload = await response.json() as { error: string };
        errors.push(payload.error);
        assert.equal(payload.error.length <= 120, true);
        assert.equal(payload.error.includes(TOKEN), false);
      }
      assert.equal(errors[3], longError.slice(0, 120));
      assert.equal(errors[4], "The browser service could not complete the request.");
    });
  });

  it("cancels a session and reports an unavailable browser", async () => {
    let calls = 0;
    await withServer({
      fetcher: async () => {
        calls++;
        if (calls === 1) return Response.json({ cancelled: true });
        throw new Error("connect refused");
      },
    }, async (origin) => {
      const missingId = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: 4 }),
      });
      assert.equal(missingId.status, 400);

      const cancelled = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID }),
      });
      assert.deepEqual(await cancelled.json(), { cancelled: true });

      const down = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID }),
      });
      assert.equal(down.status, 502);
    });
  });

  it("persists only a validated token and surfaces store failures", async () => {
    const stored: string[] = [];
    let validate = true;
    let replaceError: unknown;
    await withServer({
      fetcher: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { otp?: string };
        if (body.otp === "000000") return Response.json({ accountName: "bad name", token: TOKEN });
        if (body.otp === "111111") return Response.json({ accountName: "main", token: "not-a-jwt" });
        return Response.json({ accountName: "main", token: TOKEN });
      },
      validateToken: async (token) => {
        assert.equal(token, TOKEN);
        return validate;
      },
      replace: async (name, token) => {
        if (replaceError) throw replaceError;
        stored.push(`${name}:${token}`);
        return { accountName: name, added: true, updatedAt: "2026-12-01T00:00:00.000Z" };
      },
    }, async (origin) => {
      const badOtp = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "12345" }),
      });
      assert.equal(badOtp.status, 400);

      const badAccount = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "000000" }),
      });
      assert.equal(badAccount.status, 422);

      const badToken = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "111111" }),
      });
      assert.equal(badToken.status, 422);

      validate = false;
      const rejected = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "123456" }),
      });
      assert.equal(rejected.status, 422);
      assert.deepEqual(stored, []);

      validate = true;
      replaceError = new TokenAccountStoreError("The account list changed; reload it and retry.", 409);
      const conflict = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "123456" }),
      });
      assert.equal(conflict.status, 409);

      replaceError = new Error("disk full");
      const generic = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "123456" }),
      });
      assert.equal(generic.status, 503);

      replaceError = undefined;
      const saved = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "123456" }),
      });
      assert.deepEqual(await saved.json(), {
        accountName: "main",
        added: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      assert.deepEqual(stored, [`main:${TOKEN}`]);
    });
  });

  it("logs only the error name when an unexpected failure escapes", async () => {
    const errorLog = mock.method(console, "error", () => {});
    await withServer({
      listNames: async () => { throw new Error("token header.payload.signature"); },
    }, async (origin) => {
      const response = await fetch(`${origin}/accounts`, { headers: authHeaders() });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Token update failed." });
    });
    const logged = errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    assert.match(logged, /Token API request failed Error/);
    assert.equal(logged.includes("header.payload.signature"), false);
    errorLog.mock.restore();

    const unknownLog = mock.method(console, "error", () => {});
    await withServer({
      listNames: async () => { throw "disk"; },
    }, async (origin) => {
      const response = await fetch(`${origin}/accounts`, { headers: authHeaders() });
      assert.equal(response.status, 500);
    });
    assert.match(unknownLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n"), /UnknownError/);
    unknownLog.mock.restore();
  });

  it("stops a disconnected request without writing a late response", async () => {
    let release: (value: Response) => void = () => {};
    let entered = false;
    const server = createTokenApiServer({
      apiKey: API_KEY,
      browserKey: BROWSER_KEY,
      browserUrl: "https://browser.test/",
      fetcher: (_input, init) => new Promise((resolve) => {
        release = resolve;
        entered = true;
        init?.signal?.addEventListener("abort", () => {
          resolve(Response.json({ accountName: "main", token: TOKEN }));
        });
      }),
      validateToken: async () => true,
      store: {
        listNames: async () => ["main"],
        replace: async (name) => ({ accountName: name, added: false, updatedAt: "2026-01-01T00:00:00.000Z" }),
      },
    });
    let response: import("node:http").ServerResponse | undefined;
    server.on("request", (_req, res) => { response = res; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      const pending = fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID, otp: "123456" }),
      });
      for (let attempt = 0; attempt < 20 && !entered; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(response);
      response.end();
      release(Response.json({ accountName: "main", token: TOKEN }));
      const early = await pending;
      assert.equal(early.status, 200);
      assert.equal(await early.text(), "");
      const health = await fetch(`${origin}/healthz`);
      assert.equal(health.status, 200);
    } finally {
      await closeServer(server);
    }
  });

  it("returns without a body when the caller disconnects during a browser failure", async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    await withServer({
      fetcher: (_input, init) => new Promise((_resolve, reject) => {
        entered();
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }, async (origin) => {
      const controller = new AbortController();
      const pending = fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ id: SESSION_ID }),
        signal: controller.signal,
      });
      await ready;
      controller.abort();
      await assert.rejects(pending);
      const health = await fetch(`${origin}/healthz`);
      assert.equal(health.status, 200);
    });
  });
});

describe("validateStfcToken", () => {
  it("accepts only an ok response from the gifts endpoint", async () => {
    let seen = "";
    const ok: typeof fetch = async (input, init) => {
      seen = String(input);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer header.payload.signature");
      assert.equal(init?.method, undefined);
      return new Response(null, { status: 204 });
    };
    assert.equal(await validateStfcToken("header.payload.signature", ok), true);
    assert.equal(seen, "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2/offers/gifts?available=true");

    const denied: typeof fetch = async () => new Response(null, { status: 401 });
    assert.equal(await validateStfcToken("header.payload.signature", denied), false);

    const thrown: typeof fetch = async () => { throw new Error("network"); };
    assert.equal(await validateStfcToken("header.payload.signature", thrown), false);
  });

  it("uses the process fetch when no fetcher is injected", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 200 });
    try {
      assert.equal(await validateStfcToken("header.payload.signature"), true);
      globalThis.fetch = async () => { throw new Error("offline"); };
      assert.equal(await validateStfcToken("header.payload.signature"), false);
    } finally {
      globalThis.fetch = original;
    }
  });
});
