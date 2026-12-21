import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, InvocationContext } from "../../api/node_modules/@azure/functions/types/index.js";
import { handler } from "../../api/src/token-session/index.ts";

const OWNER = {
  identityProvider: "github",
  userId: "owner-id",
  userDetails: "owner",
  userRoles: ["authenticated"],
};

const BACKEND = "https://token-update.example/ignored?x=1";
const KEY = "k".repeat(32);

interface RequestOptions {
  method?: string;
  action?: string;
  body?: unknown;
  jsonThrows?: boolean;
  principal?: Record<string, unknown> | null;
  headerGet?: (name: string) => string | null;
}

function request(options: RequestOptions = {}): HttpRequest {
  return {
    method: options.method ?? "POST",
    params: { action: options.action },
    headers: {
      get: (name: string) => {
        if (options.headerGet) return options.headerGet(name);
        if (name.toLowerCase() !== "x-ms-client-principal" || options.principal === null) return null;
        const principal = options.principal ?? OWNER;
        return Buffer.from(JSON.stringify(principal)).toString("base64");
      },
    },
    json: async () => {
      if (options.jsonThrows) throw new SyntaxError("bad json");
      return options.body;
    },
  } as unknown as HttpRequest;
}

function context(errors: unknown[][] = []): InvocationContext {
  return { error: (...values: unknown[]) => errors.push(values) } as unknown as InvocationContext;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const originalFetch = globalThis.fetch;
const originalEnv = {
  owner: process.env["STFC_OWNER"],
  users: process.env["STFC_ALLOWED_USERS"],
  url: process.env["STFC_PWA_BACKEND_URL"],
  key: process.env["STFC_PWA_BACKEND_KEY"],
};

function restoreEnv(): void {
  for (const [name, value] of [
    ["STFC_OWNER", originalEnv.owner],
    ["STFC_ALLOWED_USERS", originalEnv.users],
    ["STFC_PWA_BACKEND_URL", originalEnv.url],
    ["STFC_PWA_BACKEND_KEY", originalEnv.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  globalThis.fetch = originalFetch;
}

function configureBackend(url = BACKEND, key = KEY): void {
  process.env["STFC_OWNER"] = "owner";
  process.env["STFC_ALLOWED_USERS"] = "owner";
  process.env["STFC_PWA_BACKEND_URL"] = url;
  process.env["STFC_PWA_BACKEND_KEY"] = key;
}

afterEach(restoreEnv);

describe("token session proxy", () => {
  it("rejects unknown actions, wrong methods, and an unconfigured backend", async () => {
    configureBackend();
    const ctx = context();
    const unknown = await handler(request({ method: "GET", action: "refresh" }), ctx);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.jsonBody, { error: "Unknown token-update action." });

    const wrongAccounts = await handler(request({ method: "POST", action: "accounts" }), ctx);
    assert.equal(wrongAccounts.status, 405);
    const wrongStart = await handler(request({ method: "GET", action: "start" }), ctx);
    assert.equal(wrongStart.status, 405);
    assert.deepEqual(wrongStart.jsonBody, { error: "Method not allowed." });

    process.env["STFC_PWA_BACKEND_URL"] = "not a url";
    const badUrl = await handler(request({ method: "GET", action: "accounts" }), ctx);
    assert.equal(badUrl.status, 503);

    process.env["STFC_PWA_BACKEND_URL"] = "http://token-update.example";
    const insecure = await handler(request({ method: "GET", action: "accounts" }), ctx);
    assert.equal(insecure.status, 503);

    process.env["STFC_PWA_BACKEND_URL"] = BACKEND;
    process.env["STFC_PWA_BACKEND_KEY"] = "short";
    const shortKey = await handler(request({ method: "GET", action: "accounts" }), ctx);
    assert.equal(shortKey.status, 503);
    assert.deepEqual(shortKey.jsonBody, { error: "Token update service is not configured." });
  });

  it("rejects invalid bodies and forwards only the fields each action accepts", async () => {
    configureBackend();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      const url = String(input);
      if (url.endsWith("/accounts")) return jsonResponse(200, { accounts: ["main"], extra: true });
      if (url.endsWith("/sessions/start")) return jsonResponse(201, { id: "s1", screenshot: "png" });
      if (url.endsWith("/sessions/verify")) {
        return jsonResponse(200, { accountName: "main", added: false, updatedAt: "2026-12-01T00:00:00Z" });
      }
      return jsonResponse(200, { cancelled: true, extra: "drop" });
    }) as typeof fetch;

    for (const body of [undefined, ["x"], "text"]) {
      const invalid = await handler(request({ action: "start", body, jsonThrows: body === undefined }), context());
      assert.equal(invalid.status, 400);
      assert.deepEqual(invalid.jsonBody, { error: "Invalid request." });
    }

    const accounts = await handler(request({ method: "GET", action: "accounts" }), context());
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.jsonBody, { accounts: ["main"] });
    const responseHeaders = accounts.headers as Record<string, string> | undefined;
    assert.equal(responseHeaders?.["Cache-Control"], "private, no-store");
    assert.equal(new URL(calls[0]!.url).search, "");
    assert.equal(new URL(calls[0]!.url).pathname, "/accounts");
    const accountHeaders = new Headers(calls[0]!.init.headers);
    assert.equal(accountHeaders.get("authorization"), `Bearer ${KEY}`);
    assert.equal(accountHeaders.get("content-type"), null);
    assert.equal(calls[0]!.init.body, undefined);

    const start = await handler(
      request({ action: "start", body: { accountName: "main", email: "owner@example.com", extra: "no" } }),
      context(),
    );
    assert.equal(start.status, 201);
    assert.deepEqual(start.jsonBody, { id: "s1", screenshot: "png" });
    assert.equal(calls[1]!.init.body, JSON.stringify({ accountName: "main", email: "owner@example.com" }));

    const verify = await handler(
      request({ action: "verify", body: { id: "s1", otp: "123456", extra: "no" } }),
      context(),
    );
    assert.deepEqual(verify.jsonBody, {
      accountName: "main",
      added: false,
      updatedAt: "2026-12-01T00:00:00Z",
    });
    assert.equal(calls[2]!.init.body, JSON.stringify({ id: "s1", otp: "123456" }));

    const cancel = await handler(request({ action: "cancel", body: { id: "s1", extra: "no" } }), context());
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.jsonBody, { cancelled: true });
    assert.equal(calls[3]!.init.body, JSON.stringify({ id: "s1" }));
  });

  it("returns upstream failures and refuses unsafe payloads", async () => {
    configureBackend();
    const responses: Array<Response | Error> = [
      new Error("offline"),
      new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } }),
      jsonResponse(200, ["nope"]),
      jsonResponse(200, { accounts: ["main", 1] }),
      jsonResponse(200, { id: "s1" }),
      jsonResponse(200, { accountName: "main", added: "yes", updatedAt: "2026-12-01T00:00:00Z" }),
      jsonResponse(200, { cancelled: false }),
      jsonResponse(422, { error: "x".repeat(121) }),
      jsonResponse(422, { error: "" }),
      jsonResponse(422, { error: "x".repeat(120) }),
    ];
    globalThis.fetch = (async () => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error("missing stub response");
      return next;
    }) as typeof fetch;

    const unavailable = await handler(request({ method: "GET", action: "accounts" }), context());
    assert.equal(unavailable.status, 502);
    assert.deepEqual(unavailable.jsonBody, { error: "Token update service is unavailable." });

    const badJson = await handler(request({ method: "GET", action: "accounts" }), context());
    assert.equal(badJson.status, 502);
    assert.deepEqual(badJson.jsonBody, { error: "Token update service returned an invalid response." });

    for (const action of ["accounts", "accounts", "start", "verify", "cancel", "cancel"] as const) {
      const method = action === "accounts" ? "GET" : "POST";
      const body = action === "accounts" ? undefined : { id: "s1", accountName: "main", email: "a@b.c", otp: "1" };
      const rejected = await handler(request({ method, action, body }), context());
      assert.equal(rejected.status, 502, action);
    }

    const emptyError = await handler(request({ method: "GET", action: "accounts" }), context());
    assert.equal(emptyError.status, 422);
    assert.deepEqual(emptyError.jsonBody, { error: "" });
    const limitedError = await handler(request({ method: "GET", action: "accounts" }), context());
    assert.equal(limitedError.status, 422);
    assert.equal((limitedError.jsonBody as { error: string }).error.length, 120);
  });

  it("maps auth failures and unexpected throws without leaking the backend key", async () => {
    configureBackend();
    const missing = await handler(request({ method: "GET", action: "accounts", principal: null }), context());
    assert.equal(missing.status, 401);
    assert.match(String(missing.body), /Authentication required|No valid authentication principal/);
    assert.doesNotMatch(JSON.stringify(missing), new RegExp(KEY));

    const errors: unknown[][] = [];
    const thrown = await handler(
      request({
        method: "GET",
        action: "accounts",
        headerGet: () => {
          throw new Error("principal lookup failed");
        },
      }),
      context(errors),
    );
    assert.equal(thrown.status, 500);
    assert.equal(errors[0]?.[0], "Token update request failed");
    assert.equal(errors[0]?.[1], "Error");

    const unknown: unknown[][] = [];
    const bare = await handler(
      request({
        method: "GET",
        action: "accounts",
        headerGet: () => {
          throw "principal lookup failed";
        },
      }),
      context(unknown),
    );
    assert.equal(bare.status, 500);
    assert.equal(unknown[0]?.[1], "UnknownError");
    assert.doesNotMatch(JSON.stringify(bare), /principal lookup failed/);
  });
});
