import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { Readable, PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { McpAuditLogger } from "../../src/mcp/audit.ts";
import { McpAuthError, McpAuthenticator } from "../../src/mcp/auth.ts";
import { LocalFilesystemDataSource } from "../../src/mcp/dataSource.ts";
import { createMcpHttpServer } from "../../src/mcp/httpTransport.ts";
import { McpRateLimiter } from "../../src/mcp/rateLimit.ts";
import {
  JSON_RPC_ERRORS,
  StfcCompanionMcpServer,
  type DispatchResult,
} from "../../src/mcp/server.ts";
import { runStdioMcpTransport } from "../../src/mcp/stdioTransport.ts";

const TOKEN = "transport-coverage-token";

function authenticator(): McpAuthenticator {
  return new McpAuthenticator({
    tokens: [
      {
        token: TOKEN,
        principal: "cyrusjamula",
        scopes: ["mcp:read"],
        allowedAccounts: "*",
      },
    ],
    allowedUsers: ["cyrusjamula"],
    owner: "cyrusjamula",
  });
}

function mcpServer(): StfcCompanionMcpServer {
  return new StfcCompanionMcpServer({
    dataSource: new LocalFilesystemDataSource({ repoRoot: process.cwd() }),
    rateLimiter: new McpRateLimiter({ maxPerPrincipal: 40, maxGlobal: 80 }),
    auditLogger: new McpAuditLogger({ sink: () => undefined }),
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function textRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, method, path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("MCP HTTP transport edge coverage", () => {
  it("rejects non-GET health probes, unknown paths, and non-POST MCP methods", async () => {
    const server = createMcpHttpServer({
      mcpServer: mcpServer(),
      authenticator: authenticator(),
      allowedOrigins: [" https://chatgpt.com ", ""],
    });
    const port = await listen(server);
    try {
      const health = await textRequest(port, "POST", "/healthz");
      assert.equal(health.status, 405);
      assert.equal(health.headers.allow, "GET");

      const missing = await textRequest(port, "GET", "/missing?x=1");
      assert.equal(missing.status, 404);
      assert.match(missing.body, /NOT_FOUND/);

      const options = await textRequest(port, "OPTIONS", "/mcp", {
        Origin: "https://chatgpt.com",
      });
      assert.equal(options.status, 204);
      assert.equal(options.headers["access-control-allow-origin"], "https://chatgpt.com");
      assert.match(String(options.headers["access-control-allow-methods"]), /POST/);

      const getMcp = await textRequest(port, "GET", "/mcp", { Origin: "https://chatgpt.com" });
      assert.equal(getMcp.status, 405);
      assert.equal(getMcp.headers.allow, "POST");
      assert.equal(getMcp.headers["access-control-allow-origin"], "https://chatgpt.com");
    } finally {
      await close(server);
    }
  });

  it("rejects wrong content types, non-auth exceptions, and 403 auth failures", async () => {
    const wrongType = createMcpHttpServer({
      mcpServer: mcpServer(),
      authenticator: authenticator(),
      allowedOrigins: ["https://chatgpt.com"],
    });
    const wrongPort = await listen(wrongType);
    try {
      const response = await textRequest(
        wrongPort,
        "POST",
        "/mcp",
        {
          "Content-Type": "text/plain",
          Authorization: `Bearer ${TOKEN}`,
          Origin: "https://chatgpt.com",
        },
        "{}",
      );
      assert.equal(response.status, 415);
      assert.match(response.body, /application\/json/);
    } finally {
      await close(wrongType);
    }

    const genericAuth = createMcpHttpServer({
      mcpServer: mcpServer(),
      authenticator: {
        authenticateHeaders() {
          throw new Error("authenticator exploded");
        },
        authenticateStdio() {
          throw new Error("unused");
        },
      } as unknown as McpAuthenticator,
    });
    const genericPort = await listen(genericAuth);
    try {
      const response = await textRequest(genericPort, "POST", "/mcp", {
        "Content-Type": "application/json",
      }, "{}");
      assert.equal(response.status, 401);
      assert.match(response.body, /Authentication failed/);
      assert.match(String(response.headers["www-authenticate"]), /Bearer/);
    } finally {
      await close(genericAuth);
    }

    const forbiddenAuth = createMcpHttpServer({
      mcpServer: mcpServer(),
      authenticator: {
        authenticateHeaders() {
          throw new McpAuthError(403, "FORBIDDEN_USER", "Principal is not allowlisted.");
        },
        authenticateStdio() {
          throw new Error("unused");
        },
      } as unknown as McpAuthenticator,
      allowedOrigins: ["https://chatgpt.com"],
    });
    const forbiddenPort = await listen(forbiddenAuth);
    try {
      const response = await textRequest(
        forbiddenPort,
        "POST",
        "/mcp",
        {
          Origin: "https://chatgpt.com",
          "Content-Type": "application/json",
        },
        "{}",
      );
      assert.equal(response.status, 403);
      assert.equal(response.headers["www-authenticate"], undefined);
      assert.match(response.body, new RegExp(String(JSON_RPC_ERRORS.FORBIDDEN)));
    } finally {
      await close(forbiddenAuth);
    }
  });

  it("reports a body read failure when the client resets mid-request", async () => {
    const server = createMcpHttpServer({
      mcpServer: mcpServer(),
      authenticator: authenticator(),
    });
    server.on("clientError", () => undefined);
    const port = await listen(server);
    try {
      const socket = net.connect(port, "127.0.0.1");
      socket.on("error", () => undefined);
      await new Promise<void>((resolve) => socket.once("connect", resolve));
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 80\r\n\r\n{`,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 150));
    } finally {
      await close(server);
    }
  });

  it("forwards Retry-After when dispatch asks for it", async () => {
    class RetryAfterServer extends StfcCompanionMcpServer {
      override async handleRequest(): Promise<DispatchResult> {
        return {
          httpStatus: 200,
          retryAfterSeconds: 9,
          protocolVersion: "2025-06-18",
          response: { jsonrpc: "2.0", id: 1, result: { ok: true } },
        };
      }
    }
    const server = createMcpHttpServer({
      mcpServer: new RetryAfterServer({
        dataSource: new LocalFilesystemDataSource({ repoRoot: process.cwd() }),
      }),
      authenticator: authenticator(),
    });
    const port = await listen(server);
    try {
      const response = await textRequest(
        port,
        "POST",
        "/mcp",
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${TOKEN}`,
        },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers["retry-after"], "9");
      assert.equal(response.headers["mcp-protocol-version"], "2025-06-18");
    } finally {
      await close(server);
    }
  });
});

describe("MCP stdio transport edge coverage", () => {
  it("strips CRLF, buffers partial lines, and recovers from a newline-less oversized chunk", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    const done = runStdioMcpTransport({
      mcpServer: mcpServer(),
      authenticator: authenticator(),
      authToken: TOKEN,
      input,
      output,
      maxLineBytes: 64,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\r\n`);
    input.write(Buffer.alloc(20, 0x61));
    input.write(Buffer.alloc(80, 0x62));
    input.write(Buffer.from("\n"));
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    input.end();
    await done;

    const lines = chunks.join("").split("\n").filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]!).id, 1);
    assert.equal(JSON.parse(lines[1]!).error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal(JSON.parse(lines[2]!).id, 2);
  });

  it("accepts a final string chunk without a trailing newline", async () => {
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    await runStdioMcpTransport({
      mcpServer: mcpServer(),
      authenticator: authenticator(),
      authToken: TOKEN,
      input: Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })]),
      output,
    });
    const lines = chunks.join("").split("\n").filter((line) => line.trim().length > 0);
    assert.equal(JSON.parse(lines[0]!).id, 4);
  });

  it("rate-limits whitespace, invalid JSON, batches, and oversized stdio lines", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    const done = runStdioMcpTransport({
      mcpServer: new StfcCompanionMcpServer({
        dataSource: new LocalFilesystemDataSource({ repoRoot: process.cwd() }),
        rateLimiter: new McpRateLimiter({ windowMs: 60_000, maxPerPrincipal: 1, maxGlobal: 10 }),
        auditLogger: new McpAuditLogger({ sink: () => undefined }),
      }),
      authenticator: authenticator(),
      authToken: TOKEN,
      input,
      output,
      maxLineBytes: 64,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    input.write("   \n");
    input.write("not-json\n");
    input.write("[1]\n");
    input.write(`${"z".repeat(80)}\n`);
    input.end();
    await done;

    const lines = chunks.join("").split("\n").filter((line) => line.trim().length > 0);
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(lines[0]!).id, 1);
    for (const line of lines.slice(1)) {
      assert.equal(JSON.parse(line).error.code, JSON_RPC_ERRORS.RATE_LIMITED);
    }
  });
});
