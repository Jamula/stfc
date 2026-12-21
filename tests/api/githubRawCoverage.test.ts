import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  _clearCache,
  fetchContent,
  fetchWorkflowRuns,
  listDirectory,
  streamRawContent,
} from "../../api/src/_lib/github-raw.ts";

const originalFetch = globalThis.fetch;
const originalToken = process.env["GITHUB_TOKEN"];
const originalNow = Date.now;

beforeEach(() => {
  _clearCache();
  delete process.env["GITHUB_TOKEN"];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  if (originalToken === undefined) delete process.env["GITHUB_TOKEN"];
  else process.env["GITHUB_TOKEN"] = originalToken;
  _clearCache();
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("github raw remaining branches", () => {
  it("ignores a non-finite rate limit, sends a token, and strips wrapped base64", async () => {
    process.env["GITHUB_TOKEN"] = "github-token-value";
    const wrapped = Buffer.from("hello\nworld", "utf8").toString("base64").replace(/(.{4})/g, "$1\n");
    let calls = 0;
    globalThis.fetch = (async (_url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer github-token-value");
      return jsonResponse(200, { content: wrapped, sha: "sha-1", encoding: "base64" }, {
        etag: "\"etag-1\"",
        "x-ratelimit-remaining": "not-a-number",
      });
    }) as typeof fetch;

    const result = await fetchContent("data/wrapped.txt", { ttlMs: 0 });
    assert.equal(result?.content, "hello\nworld");
    assert.equal(result?.rateLimitRemaining, null);
    assert.equal(calls, 1);
  });

  it("evicts stale cache entries and rejects a 304 that has no cached body", async () => {
    let now = 1_000;
    Date.now = () => now;
    const calls: string[] = [];
    globalThis.fetch = (async (url, init) => {
      calls.push(new Headers(init?.headers).get("if-none-match") ?? "");
      if (String(url).includes("/actions/workflows/")) {
        return jsonResponse(200, { workflow_runs: [] }, { etag: "\"runs\"" });
      }
      return jsonResponse(200, [{ name: "a.json", path: "data/a.json", sha: "s", size: 1, type: "file" }], {
        etag: "\"dir\"",
      });
    }) as typeof fetch;

    await listDirectory("data", { ttlMs: 0 });
    await fetchWorkflowRuns("redeem");
    now += 300_001;
    globalThis.fetch = (async (_url, init) => {
      calls.push(new Headers(init?.headers).get("if-none-match") ?? "");
      return new Response(null, { status: 304 });
    }) as typeof fetch;
    await assert.rejects(() => listDirectory("data", { ttlMs: 0 }), /GitHub Contents API 304/);
    await assert.rejects(() => fetchWorkflowRuns("redeem"), /GitHub Actions API 304/);
    assert.equal(calls.at(-1), "");
  });

  it("rejects a raw response with no body and a directory error status", async () => {
    globalThis.fetch = (async (url) => {
      const href = url instanceof Request ? url.url : String(url);
      if (new URL(href).hostname === "raw.githubusercontent.com") {
        return new Response(null, { status: 200 });
      }
      return new Response("nope", { status: 500, statusText: "Boom" });
    }) as typeof fetch;

    await assert.rejects(
      () => streamRawContent("data/empty.txt", { ref: "abc" }),
      /Response body is null/,
    );
    process.env["GITHUB_TOKEN"] = "github-token-value";
    await assert.rejects(() => listDirectory("data", { ref: "main" }), /GitHub Contents API 500/);
  });
});
