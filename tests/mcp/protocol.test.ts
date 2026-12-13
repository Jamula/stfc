import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { McpAuditLogger, type McpAuditRecord } from "../../src/mcp/audit.ts";
import { McpAuthenticator } from "../../src/mcp/auth.ts";
import {
  GitHubReadOnlyDataSource,
  LocalFilesystemDataSource,
} from "../../src/mcp/dataSource.ts";
import { createMcpHttpServer } from "../../src/mcp/httpTransport.ts";
import { McpRateLimiter } from "../../src/mcp/rateLimit.ts";
import { JSON_RPC_ERRORS, StfcCompanionMcpServer } from "../../src/mcp/server.ts";
import { runStdioMcpTransport } from "../../src/mcp/stdioTransport.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

const OWNER_TOKEN = ["stfc", "mcp", "owner", "test", "tok", "0001"].join("-");
const SCOPED_TOKEN = ["stfc", "mcp", "alice", "test", "tok", "0002"].join("-");

function createTestAuthenticator(): McpAuthenticator {
  return new McpAuthenticator({
    tokens: [
      { token: OWNER_TOKEN, principal: "cyrusjamula", scopes: ["mcp:read"], allowedAccounts: "*" },
      { token: SCOPED_TOKEN, principal: "alice", scopes: ["mcp:read"], allowedAccounts: ["Main"] },
    ],
    allowedUsers: ["cyrusjamula", "alice"],
    owner: "cyrusjamula",
  });
}

describe("MCP Streamable HTTP protocol end-to-end", () => {
  it("counts malformed, batch, and oversized transport attempts against the authenticated quota", async () => {
    const mcpServer = new StfcCompanionMcpServer({
      dataSource: new LocalFilesystemDataSource({ repoRoot: REPO_ROOT }),
      rateLimiter: new McpRateLimiter({
        windowMs: 60_000,
        maxPerPrincipal: 1,
        maxGlobal: 10,
      }),
    });
    const httpServer = createMcpHttpServer({
      mcpServer,
      authenticator: createTestAuthenticator(),
      maxRequestBytes: 4096,
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const malformed = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: "{not-json",
      });
      assert.equal(malformed.status, 400);

      const batch = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      });
      assert.equal(batch.status, 429);
      assert.equal(batch.headers.get("retry-after") !== null, true);

      const oversized = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(5000) } }),
      });
      assert.equal(oversized.status, 429);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("rejects JSON-RPC string IDs that cannot fit a bounded response envelope", async () => {
    const mcpServer = new StfcCompanionMcpServer({
      dataSource: new LocalFilesystemDataSource({ repoRoot: REPO_ROOT }),
      rateLimiter: new McpRateLimiter({
        windowMs: 60_000,
        maxPerPrincipal: 10,
        maxGlobal: 20,
      }),
    });
    const httpServer = createMcpHttpServer({
      mcpServer,
      authenticator: createTestAuthenticator(),
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(257), method: "ping" }),
      });
      assert.equal(response.status, 400);
      const json = await response.json() as { error: { code: number } };
      assert.equal(json.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("handles full MCP lifecycle, auth denials, rate limits, write-tool rejections, and real repo data", async () => {
    const auditEvents: McpAuditRecord[] = [];
    const auditLogger = new McpAuditLogger({
      sink: (e) => auditEvents.push(e),
      now: () => new Date("2026-12-06T23:00:00.000Z"),
    });
    const rateLimiter = new McpRateLimiter({
      windowMs: 60_000,
      maxPerPrincipal: 20,
      maxGlobal: 40,
    });
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const mcpServer = new StfcCompanionMcpServer({
      dataSource,
      rateLimiter,
      auditLogger,
      now: () => new Date("2026-12-06T23:00:00.000Z"),
    });
    const httpServer = createMcpHttpServer({
      mcpServer,
      authenticator: createTestAuthenticator(),
      auditLogger,
      allowedOrigins: ["https://chatgpt.com"],
      maxRequestBytes: 4096,
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Unauthenticated liveness probe returns static metadata only.
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthJson.status, "ok");
      assert.equal(healthJson.readOnly, true);

      // 2. Unauthenticated /mcp denied with 401 + WWW-Authenticate.
      const unauthRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(unauthRes.status, 401);
      assert.match(unauthRes.headers.get("www-authenticate") ?? "", /Bearer/);

      // 3. Disallowed Origin rejected with 403.
      const badOriginRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(badOriginRes.status, 403);

      // 4. Oversized body rejected with 413.
      const hugeRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(5000) } }),
      });
      assert.equal(hugeRes.status, 413);

      // 5. Batch JSON-RPC array rejected with 400.
      const batchRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      });
      assert.equal(batchRes.status, 400);

      const oversizedIdRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OWNER_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(300), method: "ping" }),
      });
      assert.equal(oversizedIdRes.status, 400);

      const postRpc = async (body: unknown, token: string = OWNER_TOKEN) => {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://chatgpt.com",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        return {
          status: res.status,
          headers: res.headers,
          json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
        };
      };

      // 6. Initialize handshake.
      const init = await postRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "chatgpt-test", version: "1.0" } },
      });
      assert.equal(init.status, 200);
      assert.equal((init.json?.result as Record<string, unknown>).protocolVersion, "2025-03-26");
      assert.equal(init.headers.get("cache-control"), "private, no-store");

      // 7. Notification returns 202 with empty body.
      const notif = await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
      assert.equal(notif.status, 202);
      assert.equal(notif.json, null);

      // 8. tools/list returns ONLY the 3 read-only tools.
      const list = await postRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      assert.equal(list.status, 200);
      const tools = ((list.json?.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      assert.deepEqual(tools, ["get_system_health", "get_redeem_codes", "get_redeem_history"]);

      // 9. Call all 3 read-only tools against real repo files.
      const healthCall = await postRpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_system_health", arguments: {} },
      });
      assert.equal(healthCall.status, 200);
      const healthStructured = (healthCall.json?.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      assert.equal(healthStructured.readOnly, true);
      assert.notEqual(healthStructured.overallStatus, "healthy"); // main checkout has no live telemetry

      const codesCall = await postRpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "get_redeem_codes", arguments: { limit: 10 } },
      });
      assert.equal(codesCall.status, 200);
      const codesStructured = (codesCall.json?.result as { structuredContent: { codes: Array<{ code: string; reportedOpsRestriction: unknown; attempted: boolean }> } })
        .structuredContent;
      assert.ok(codesStructured.codes.length > 0);
      assert.ok(codesStructured.codes.every((c) => c.attempted === false));

      const historyCall = await postRpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "get_redeem_history", arguments: {} },
      });
      assert.equal(historyCall.status, 200);
      const historyStructured = (historyCall.json?.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      assert.equal(historyStructured.dataFreshness, "seed_empty");

      // 10. Write / unknown tool is rejected.
      const writeAttempt = await postRpc({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "claim_gifts", arguments: {} },
      });
      assert.equal((writeAttempt.json?.error as { code: number }).code, JSON_RPC_ERRORS.INVALID_PARAMS);

      // 11. Scoped principal attempting unauthorized account gets HTTP 200 + MCP tool isError=true (Streamable HTTP compliant).
      const crossAcct = await postRpc(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "get_redeem_history", arguments: { account: "OtherAccount" } },
        },
        SCOPED_TOKEN,
      );
      assert.equal(crossAcct.status, 200);
      assert.equal((crossAcct.json?.result as { isError: boolean }).isError, true);
      assert.match(
        ((crossAcct.json?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""),
        /ACCOUNT_SCOPE_DENIED/,
      );

      // 11b. Unsupported MCP-Protocol-Version header returns 400.
      const badProtoRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://chatgpt.com",
          Authorization: `Bearer ${SCOPED_TOKEN}`,
          "MCP-Protocol-Version": "1999-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }),
      });
      assert.equal(badProtoRes.status, 400);

      // 12. Exhaust per-principal rate limit across transport and JSON-RPC calls.
      let exhausted = null as Awaited<ReturnType<typeof postRpc>> | null;
      for (let i = 0; i < 30; i++) {
        const probe = await postRpc({ jsonrpc: "2.0", id: 100 + i, method: "ping" });
        if (probe.status === 429) {
          exhausted = probe;
          break;
        }
      }
      assert.ok(exhausted !== null);
      assert.ok(Number(exhausted.headers.get("retry-after")) >= 1);
      assert.equal((exhausted.json?.error as { code: number }).code, JSON_RPC_ERRORS.RATE_LIMITED);

      // Verify audit events recorded denials & ok calls with zero tokens.
      const serializedAudit = JSON.stringify(auditEvents);
      assert.doesNotMatch(serializedAudit, new RegExp(OWNER_TOKEN));
      assert.doesNotMatch(serializedAudit, new RegExp(SCOPED_TOKEN));
      assert.ok(auditEvents.some((e) => e.error_code === "RATE_LIMITED"));
      assert.ok(auditEvents.some((e) => e.error_code === "ACCOUNT_SCOPE_DENIED"));
      assert.ok(auditEvents.some((e) => e.action === "tool:get_redeem_codes" && e.result === "ok"));
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("charges authenticated malformed HTTP requests before parsing", async () => {
    const mcpServer = new StfcCompanionMcpServer({
      dataSource: new LocalFilesystemDataSource({ repoRoot: REPO_ROOT }),
      rateLimiter: new McpRateLimiter({
        windowMs: 60_000,
        maxPerPrincipal: 1,
        maxGlobal: 10,
      }),
    });
    const httpServer = createMcpHttpServer({
      mcpServer,
      authenticator: createTestAuthenticator(),
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;

    try {
      const request = () =>
        fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${OWNER_TOKEN}`,
          },
          body: "{not-json",
        });
      assert.equal((await request()).status, 400);
      const limited = await request();
      assert.equal(limited.status, 429);
      assert.equal(
        ((await limited.json()) as { error: { code: number } }).error.code,
        JSON_RPC_ERRORS.RATE_LIMITED,
      );
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe("MCP Stdio protocol end-to-end", () => {
  it("runs newline-delimited JSON-RPC over stdio with fail-closed auth and clean stdout", async () => {
    const auditEvents: McpAuditRecord[] = [];
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const mcpServer = new StfcCompanionMcpServer({
      dataSource,
      auditLogger: new McpAuditLogger({ sink: (e) => auditEvents.push(e) }),
      now: () => new Date("2026-12-06T23:00:00.000Z"),
    });
    const authenticator = createTestAuthenticator();

    // Missing token must fail closed before reading stdin.
    await assert.rejects(() =>
      runStdioMcpTransport({
        mcpServer,
        authenticator,
        authToken: undefined,
        input: new PassThrough(),
        output: new PassThrough(),
      }),
    );

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const done = runStdioMcpTransport({
      mcpServer,
      authenticator,
      authToken: OWNER_TOKEN,
      input,
      output,
    });

    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }) + "\n",
    );
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_redeem_codes", arguments: { code: "FCP2" } },
      }) + "\n",
    );
    input.end();

    await done;

    const lines = chunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    // 3 responses (notifications/initialized produces no response line).
    assert.equal(lines.length, 3);
    const [initResp, listResp, callResp] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(initResp!.id, 1);
    assert.equal(listResp!.id, 2);
    assert.equal(callResp!.id, 3);

    const codeResult = (
      callResp!.result as {
        structuredContent: {
          codes: Array<{ code: string; reportedOpsRestriction: { raw: string } | null }>;
        };
      }
    ).structuredContent;
    assert.equal(codeResult.codes.length, 1);
    assert.equal(codeResult.codes[0]!.code, "FCP2");
    assert.equal(codeResult.codes[0]!.reportedOpsRestriction?.raw, "Ops 55+");
    assert.ok(auditEvents.every((e) => e.transport === "stdio"));
  });

  it("rejects oversized raw stdio lines (including whitespace) before buffering and recovers on the next line", async () => {
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const mcpServer = new StfcCompanionMcpServer({
      dataSource,
      auditLogger: new McpAuditLogger({ sink: () => undefined }),
    });
    const authenticator = createTestAuthenticator();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const done = runStdioMcpTransport({
      mcpServer,
      authenticator,
      authToken: OWNER_TOKEN,
      input,
      output,
      maxLineBytes: 128,
    });

    // Oversized line padded with spaces exceeds 128 raw bytes.
    input.write(" ".repeat(200) + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    // Next line is within bounds and must still succeed cleanly.
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
    input.end();

    await done;

    const lines = chunks.join("").split("\n").filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 2);
    const errResp = JSON.parse(lines[0]!) as { error?: { code: number } };
    const okResp = JSON.parse(lines[1]!) as { id: number; result?: Record<string, unknown> };
    assert.equal(errResp.error?.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal(okResp.id, 2);
    assert.deepEqual(okResp.result, {});
  });

  it("charges malformed, oversized, and batched stdio lines before dispatch", async () => {
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const rateLimiter = new McpRateLimiter({
      windowMs: 60_000,
      maxPerPrincipal: 4,
      maxGlobal: 10,
    });
    const mcpServer = new StfcCompanionMcpServer({ dataSource, rateLimiter });
    const authenticator = createTestAuthenticator();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const done = runStdioMcpTransport({
      mcpServer,
      authenticator,
      authToken: OWNER_TOKEN,
      input,
      output,
      maxLineBytes: 128,
    });

    input.write("{bad-json\n");
    input.write(" ".repeat(200) + "\n");
    input.write("[]\n");
    input.write("   \n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    input.end();
    await done;

    const responses = chunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { id?: number | null; error?: { code: number } });
    assert.equal(responses.length, 5);
    assert.equal(responses[0]!.error?.code, JSON_RPC_ERRORS.PARSE_ERROR);
    assert.equal(responses[1]!.error?.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal(responses[2]!.error?.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal(responses[3]!.error?.code, JSON_RPC_ERRORS.PARSE_ERROR);
    assert.equal(responses[4]!.error?.code, JSON_RPC_ERRORS.RATE_LIMITED);
    assert.equal(responses[4]!.id, 1);
  });

  it("charges accepted stdio requests once", async () => {
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const mcpServer = new StfcCompanionMcpServer({
      dataSource,
      rateLimiter: new McpRateLimiter({
        windowMs: 60_000,
        maxPerPrincipal: 1,
        maxGlobal: 10,
      }),
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const done = runStdioMcpTransport({
      mcpServer,
      authenticator: createTestAuthenticator(),
      authToken: OWNER_TOKEN,
      input,
      output,
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
    input.end();
    await done;

    const responses = chunks
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: { code: number };
          },
      );
    assert.equal(responses[0]!.id, 1);
    assert.deepEqual(responses[0]!.result, {});
    assert.equal(responses[1]!.error?.code, JSON_RPC_ERRORS.RATE_LIMITED);
    assert.equal(responses[1]!.id, 2);
  });

  it("suppresses rate-limit responses for stdio notifications", async () => {
    const dataSource = new LocalFilesystemDataSource({ repoRoot: REPO_ROOT });
    const mcpServer = new StfcCompanionMcpServer({
      dataSource,
      rateLimiter: new McpRateLimiter({
        windowMs: 60_000,
        maxPerPrincipal: 1,
        maxGlobal: 10,
      }),
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const done = runStdioMcpTransport({
      mcpServer,
      authenticator: createTestAuthenticator(),
      authToken: OWNER_TOKEN,
      input,
      output,
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.end();
    await done;

    const responses = chunks.join("").split("\n").filter((line) => line.trim().length > 0);
    assert.equal(responses.length, 1);
    assert.equal((JSON.parse(responses[0]!) as { id: number }).id, 1);
  });
});

describe("GitHubReadOnlyDataSource upstream & caching behavior", () => {
  it("fetches the latest production SWA job conclusions and unexpected failures", async () => {
    const runId = 48955255353;
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/actions/workflows/swa-deploy.yml/runs")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: runId,
                status: "completed",
                conclusion: "failure",
                created_at: "2026-12-12T09:00:06Z",
                run_started_at: "2026-12-12T09:00:06Z",
                updated_at: "2026-12-12T09:00:30Z",
                event: "push",
                head_branch: "main",
                html_url: `https://github.com/Jamula/stfc/actions/runs/${runId}`,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/actions/runs/${runId}/jobs`)) {
        return new Response(
          JSON.stringify({
            jobs: [
              { name: "preflight", conclusion: "success" },
              { name: "validate-api-node-22", conclusion: "failure" },
              { name: "deployment-blocked", conclusion: "failure" },
              { name: "deploy", conclusion: "skipped" },
              { name: "teardown", conclusion: "skipped" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected request", { status: 500 });
    };
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const result = await ds.listWorkflowRuns("swa-deploy", 20);

    assert.equal(result.status, "available");
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0]?.deployJobConclusion, "skipped");
    assert.equal(result.runs[0]?.deploymentBlockedJobConclusion, "failure");
    assert.deepEqual(result.runs[0]?.unexpectedFailedJobNames, [
      "validate-api-node-22",
    ]);
    assert.equal(result.runs[0]?.workflowJobsErrorCode, undefined);
    assert.ok(
      requestedUrls.some((url) => url.includes(`/actions/runs/${runId}/jobs`)),
      "the latest production run must be enriched with job evidence",
    );
  });

  it("retains run-list availability when supplemental SWA job evidence fails", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/actions/workflows/swa-deploy.yml/runs")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 12,
                status: "completed",
                conclusion: "failure",
                created_at: "2026-12-12T09:00:06Z",
                event: "push",
                head_branch: "main",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("rate limited", { status: 429 });
    };
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const result = await ds.listWorkflowRuns("swa-deploy", 20);

    assert.equal(result.status, "available");
    assert.equal(result.runs[0]?.runId, 12);
    assert.equal(result.runs[0]?.workflowJobsErrorCode, "UPSTREAM_RATE_LIMITED");
    assert.equal(result.runs[0]?.deployJobConclusion, undefined);
  });

  it("retries stale SWA job evidence after a 304 run-list revalidation", async () => {
    let runListCalls = 0;
    let jobCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/actions/workflows/swa-deploy.yml/runs")) {
        runListCalls += 1;
        if (runListCalls > 1) {
          assert.equal(
            (init?.headers as Record<string, string>)["If-None-Match"],
            '"swa-runs"',
          );
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 13,
                status: "completed",
                conclusion: "failure",
                created_at: "2026-12-12T09:00:06Z",
                event: "push",
                head_branch: "main",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: '"swa-runs"',
            },
          },
        );
      }

      jobCalls += 1;
      if (jobCalls === 1) return new Response("rate limited", { status: 429 });
      return new Response(
        JSON.stringify({
          jobs: [
            { name: "deployment-blocked", conclusion: "failure" },
            { name: "deploy", conclusion: "skipped" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const first = await ds.listWorkflowRuns("swa-deploy", 20);
    assert.equal(
      first.runs[0]?.workflowJobsErrorCode,
      "UPSTREAM_RATE_LIMITED",
    );

    const second = await ds.listWorkflowRuns("swa-deploy", 20);
    assert.equal(second.status, "available");
    assert.equal(second.runs[0]?.deployJobConclusion, "skipped");
    assert.equal(second.runs[0]?.deploymentBlockedJobConclusion, "failure");
    assert.deepEqual(second.runs[0]?.unexpectedFailedJobNames, []);
    assert.equal(second.runs[0]?.workflowJobsErrorCode, undefined);
    assert.equal(runListCalls, 2);
    assert.equal(jobCalls, 2);
  });

  it("retries null SWA job conclusions after a 304 run-list revalidation", async () => {
    let runListCalls = 0;
    let jobCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/actions/workflows/swa-deploy.yml/runs")) {
        runListCalls += 1;
        if (runListCalls > 1) {
          assert.equal(
            (init?.headers as Record<string, string>)["If-None-Match"],
            '"pending-swa-runs"',
          );
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 14,
                status: "in_progress",
                conclusion: null,
                created_at: "2026-12-12T09:00:06Z",
                event: "push",
                head_branch: "main",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: '"pending-swa-runs"',
            },
          },
        );
      }

      jobCalls += 1;
      return new Response(
        JSON.stringify({
          jobs:
            jobCalls === 1
              ? [
                  { name: "deployment-blocked", conclusion: null },
                  { name: "deploy", conclusion: null },
                ]
              : [
                  { name: "deployment-blocked", conclusion: "failure" },
                  { name: "deploy", conclusion: "skipped" },
                ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const first = await ds.listWorkflowRuns("swa-deploy", 20);
    assert.equal(first.runs[0]?.deployJobConclusion, null);
    assert.equal(first.runs[0]?.deploymentBlockedJobConclusion, null);

    const second = await ds.listWorkflowRuns("swa-deploy", 20);
    assert.equal(second.runs[0]?.deployJobConclusion, "skipped");
    assert.equal(second.runs[0]?.deploymentBlockedJobConclusion, "failure");
    assert.equal(runListCalls, 2);
    assert.equal(jobCalls, 2);
  });

  it("handles 200 decode, 304 ETag revalidation, 404 missing, and 503 unavailable cleanly", async () => {
    let calls = 0;
    const commitSha = "a".repeat(40);
    const regularTree = [
      "promo-codes.txt",
      "data/promo-code-dead.json",
      "data/discord/candidates.jsonl",
      "docs/redeem-history.md",
    ].map((entryPath) => ({ path: entryPath, mode: "100644", type: "blob" }));
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls += 1;
      assert.equal(init?.method, "GET");

      if (url.includes("/git/ref/heads/")) {
        return new Response(JSON.stringify({ object: { sha: commitSha } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes(`/git/trees/${commitSha}`)) {
        return new Response(JSON.stringify({ truncated: false, tree: regularTree }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("promo-codes.txt")) {
        assert.match(url, new RegExp(`ref=${commitSha}`));
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["If-None-Match"] === '"etag-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from("HONOR26 # Ops 10+\n", "utf8").toString("base64"),
          }),
          {
            status: 200,
            headers: { ETag: '"etag-1"', "Content-Type": "application/json" },
          },
        );
      }
      if (url.includes("data/promo-code-dead.json")) {
        return new Response(null, { status: 404 });
      }
      if (url.includes("data/discord/candidates.jsonl")) {
        // GitHub Contents API returns encoding: "none" for files > 1 MiB.
        return new Response(
          JSON.stringify({ encoding: "none", content: "" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("upstream down", { status: 503 });
    };

    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const first = await ds.readTextFile("promo-codes.txt", "automation-state");
    assert.equal(first.status, "available");
    assert.match(first.content ?? "", /HONOR26/);

    // Second read sends If-None-Match and reuses cached content on 304.
    const second = await ds.readTextFile("promo-codes.txt", "automation-state");
    assert.equal(second.status, "available");
    assert.equal(second.content, first.content);
    assert.ok(calls >= 6);

    const missing = await ds.readTextFile("data/promo-code-dead.json", "automation-state");
    assert.equal(missing.status, "missing");

    const largeEncodingNone = await ds.readTextFile("data/discord/candidates.jsonl", "automation-state");
    assert.equal(largeEncodingNone.status, "unavailable");
    assert.equal(largeEncodingNone.errorCode, "UPSTREAM_SCHEMA_ERROR");

    const unavailable = await ds.readTextFile("docs/redeem-history.md", "automation-state");
    assert.equal(unavailable.status, "unavailable");
    assert.equal(unavailable.errorCode, "UPSTREAM_HTTP_ERROR");
  });

  it("rejects GitHub symlink entries before retrieving allowlisted content", async () => {
    const commitSha = "b".repeat(40);
    let contentsReads = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/git/ref/heads/")) {
        return new Response(JSON.stringify({ object: { sha: commitSha } }), { status: 200 });
      }
      if (url.includes(`/git/trees/${commitSha}`)) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [{ path: "promo-codes.txt", mode: "120000", type: "blob" }],
          }),
          { status: 200 },
        );
      }
      contentsReads += 1;
      return new Response("should-not-read", { status: 200 });
    };
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const result = await ds.readTextFile("promo-codes.txt", "automation-state");
    assert.equal(result.status, "unavailable");
    assert.equal(result.errorCode, "UPSTREAM_PATH_UNSAFE");
    assert.equal(contentsReads, 0);
  });

  it("rejects non-array GitHub directory responses as schema errors", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          type: "file",
          name: "data",
          encoding: "base64",
          content: "",
        }),
        { status: 200 },
      );
    const ds = new GitHubReadOnlyDataSource({ ttlMs: 0, fetchImpl: mockFetch });

    const result = await ds.listDirectory("data/digests", "automation-state");
    assert.equal(result.status, "unavailable");
    assert.equal(result.errorCode, "UPSTREAM_SCHEMA_ERROR");
    assert.deepEqual(result.files, []);
  });
});
