import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  AmbiguousResponseError,
  ApiClient,
  ApiError,
  SchemaMismatchError,
  TokenExpiredError,
  TransientError,
  readResponseText,
  withSafeGetRetries,
} from "../../src/api/client.ts";

const OkSchema = z.object({ ok: z.boolean() }).passthrough();

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function client(fetchImpl: typeof fetch, options: { diagnosticTimeoutMs?: number; baseUrl?: string } = {}): ApiClient {
  return new ApiClient({
    token: "tok-123",
    baseUrl: options.baseUrl ?? "https://store.example/api/",
    fetchImpl,
    diagnosticTimeoutMs: options.diagnosticTimeoutMs,
  });
}

describe("ApiClient endpoint wrappers and response branches", () => {
  it("calls each store endpoint with the documented path and body", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const api = client(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      const path = String(url);
      if (path.endsWith("/redeem/claim")) return jsonResponse(200, { code: 0, message: "ok" });
      if (path.endsWith("/offers/gifts/claim")) return jsonResponse(200, { success: true });
      if (path.includes("/offers/gifts")) return jsonResponse(200, { items: [] });
      return jsonResponse(200, { id: 7 });
    });

    assert.deepEqual(await api.getMe(), { id: 7 });
    assert.deepEqual(await api.listGifts({ expectedStatus: 200 }), { items: [] });
    assert.deepEqual(await api.listAllGifts(), { items: [] });
    assert.deepEqual(await api.claimGift("bundle-1"), { success: true });
    assert.deepEqual(await api.redeemCode("PROMO"), { code: 0, message: "ok" });

    assert.equal(calls[0]!.url, "https://store.example/api/auth/me");
    assert.equal(calls[1]!.url, "https://store.example/api/offers/gifts?available=true");
    assert.equal(calls[2]!.url, "https://store.example/api/offers/gifts");
    assert.equal(calls[3]!.init.body, JSON.stringify({ bundleId: "bundle-1" }));
    assert.equal(calls[4]!.init.body, JSON.stringify({ promo_code: "PROMO" }));
    assert.equal(calls[4]!.init.method, "POST");
  });

  it("builds absolute and relative URLs and ignores unsafe diagnostic timeouts", async () => {
    const calls: string[] = [];
    const api = client(async (url) => {
      calls.push(String(url));
      return jsonResponse(200, { ok: true });
    }, { diagnosticTimeoutMs: 0, baseUrl: "https://store.example/api///" });

    await api.request({ path: "relative", schema: OkSchema });
    await api.request({ path: "https://other.example/absolute", schema: OkSchema });
    assert.deepEqual(calls, [
      "https://store.example/api/relative",
      "https://other.example/absolute",
    ]);

    const negative = new ApiClient({
      token: "tok-123",
      baseUrl: "https://store.example",
      diagnosticTimeoutMs: Number.NaN,
      fetchImpl: async () => jsonResponse(500, { error: "down" }),
    });
    await assert.rejects(
      () => negative.request({ path: "/x", schema: OkSchema }),
      (error: unknown) => error instanceof TransientError && /Server error 500/.test(error.message),
    );
  });

  it("reports client errors, redirects, and unexpected statuses", async () => {
    const missing = client(async () => new Response("gone", { status: 404 }));
    await assert.rejects(
      () => missing.request({ path: "/missing", schema: OkSchema }),
      (error: unknown) => error instanceof ApiError && error.status === 404 && /gone/.test(error.message),
    );

    const future = new Date(Date.now() + 5_000).toUTCString();
    const limited = client(async () => new Response("slow", {
      status: 429,
      headers: { "retry-after": future },
    }));
    await assert.rejects(
      () => limited.request({ path: "/limited", schema: OkSchema }),
      (error: unknown) => error instanceof ApiError && error.status === 429 && (error.retryAfterMs ?? 0) > 0,
    );

    const invalidWait = client(async () => new Response("slow", {
      status: 429,
      headers: { "retry-after": "not-a-date" },
    }));
    await assert.rejects(
      () => invalidWait.request({ path: "/limited", schema: OkSchema }),
      (error: unknown) => error instanceof ApiError && error.retryAfterMs === undefined,
    );

    const zeroWait = client(async () => new Response("slow", {
      status: 429,
      headers: { "retry-after": "0" },
    }));
    await assert.rejects(
      () => zeroWait.request({ path: "/limited", schema: OkSchema }),
      (error: unknown) => error instanceof ApiError && error.retryAfterMs === 0,
    );

    const redirected = client(async () => {
      const response = jsonResponse(200, { ok: true });
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    });
    await assert.rejects(
      () => redirected.request({ path: "/offers", schema: OkSchema, rejectRedirects: true }),
      (error: unknown) => error instanceof ApiError && /Unexpected redirect/.test(error.message),
    );
    assert.deepEqual(
      await redirected.request({ path: "/offers", schema: OkSchema }),
      { ok: true },
    );

    const wrongStatus = client(async () => jsonResponse(201, { ok: false }));
    await assert.rejects(
      () => wrongStatus.listGifts({ expectedStatus: 200 }),
      (error: unknown) => error instanceof ApiError && /expected 200/.test(error.message),
    );
  });

  it("does not send a body for DELETE and wraps non-Error network failures", async () => {
    const calls: RequestInit[] = [];
    const api = client(async (_url, init) => {
      calls.push(init ?? {});
      return jsonResponse(200, { ok: true });
    });
    await api.request({ path: "/item", method: "DELETE", body: { id: 1 }, schema: OkSchema });
    await api.request({ path: "/item", method: "PUT", body: { id: 2 }, schema: OkSchema });
    assert.equal(calls[0]!.body, undefined);
    assert.equal(calls[1]!.body, JSON.stringify({ id: 2 }));

    const offline = client(async () => {
      throw "socket closed";
    });
    await assert.rejects(
      () => offline.request({ path: "/x", schema: OkSchema }),
      (error: unknown) => error instanceof TransientError && /socket closed/.test(error.message),
    );
  });

  it("reads response text failures and retries one TypeError on safe reads", async () => {
    const safe = new Response("ok", { status: 200 });
    safe.text = async () => {
      throw new Error("safe read failed");
    };
    await assert.rejects(
      () => readResponseText(safe, "GET", "/x"),
      (error: unknown) => error instanceof TransientError && /safe read failed/.test(error.message),
    );

    const unsafe = new Response("ok", { status: 200 });
    unsafe.text = async () => {
      throw "unsafe read failed";
    };
    await assert.rejects(
      () => readResponseText(unsafe, "POST", "/claim"),
      (error: unknown) => error instanceof AmbiguousResponseError && error.status === 200,
    );

    const stalled = client(async () => {
      const response = jsonResponse(200, { ok: true });
      response.text = async () => {
        throw new Error("body vanished");
      };
      return response;
    });
    await assert.rejects(
      () => stalled.request({ path: "/claim", method: "POST", body: {}, schema: OkSchema }),
      AmbiguousResponseError,
    );

    let attempts = 0;
    const value = await withSafeGetRetries(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("temporary");
      return "recovered";
    });
    assert.equal(value, "recovered");
    assert.equal(attempts, 2);

    await assert.rejects(
      () => withSafeGetRetries(async () => {
        throw new SchemaMismatchError("not retryable", 200);
      }),
      SchemaMismatchError,
    );
  });

  it("uses a null diagnostic body and still reports an unreadable stream", async () => {
    const empty = client(async () => new Response(null, { status: 500 }));
    await assert.rejects(
      () => empty.request({ path: "/x", schema: OkSchema }),
      (error: unknown) => error instanceof TransientError && /Server error 500/.test(error.message),
    );

    const unreadable = client(async () => {
      const response = new Response(null, { status: 500 });
      response.text = async () => {
        throw new Error("no body");
      };
      return response;
    });
    await assert.rejects(
      () => unreadable.request({ path: "/x", schema: OkSchema }),
      /response body omitted \(unreadable\)/,
    );

    const cancelling = client(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"error\":\"x\"}"));
          controller.close();
        },
      });
      const response = new Response(stream, {
        status: 500,
        headers: { "content-type": "application/json" },
      });
      const body = response.body;
      assert.ok(body);
      const getReader = body.getReader.bind(body);
      const override = body as unknown as { getReader: () => ReadableStreamDefaultReader<Uint8Array> };
      override.getReader = () => {
        const reader = getReader();
        reader.cancel = () => {
          throw new Error("cancel failed");
        };
        return reader;
      };
      return response;
    });
    await assert.rejects(
      () => cancelling.request({ path: "/x", schema: OkSchema }),
      (error: unknown) => error instanceof TransientError && error.status === 500,
    );
  });

  it("does not claim token expiry for a side-effecting rejection", async () => {
    const api = client(async () => jsonResponse(401, { error: "no" }));
    await assert.rejects(
      () => api.claimGift(1),
      (error: unknown) => error instanceof TransientError && !(error instanceof TokenExpiredError),
    );
  });
});
