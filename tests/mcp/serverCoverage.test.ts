import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McpAuditLogger } from "../../src/mcp/audit.ts";
import { McpAuthError, type AuthenticatedPrincipal } from "../../src/mcp/auth.ts";
import type { McpDataSource } from "../../src/mcp/dataSource.ts";
import { McpRateLimiter } from "../../src/mcp/rateLimit.ts";
import {
  JSON_RPC_ERRORS,
  StfcCompanionMcpServer,
  isJsonRpcRequest,
  type DispatchResult,
} from "../../src/mcp/server.ts";
import type { JsonRpcResponse } from "../../src/mcp/types.ts";

const PRINCIPAL: AuthenticatedPrincipal = {
  principal: "cyrusjamula",
  authMethod: "bearer",
  scopes: ["mcp:read"],
  allowedAccounts: "*",
  isOwner: true,
};

function idleSource(): McpDataSource {
  return {
    origin: "local",
    async readTextFile(relativePath) {
      return {
        status: "missing",
        observedAt: null,
        provenance: {
          source: relativePath,
          origin: "local",
          status: "missing",
          observedAt: null,
        },
      };
    },
    async listDirectory(relativeDir) {
      return {
        status: "missing",
        files: [],
        provenance: {
          source: relativeDir,
          origin: "local",
          status: "missing",
          observedAt: null,
        },
      };
    },
    async listWorkflowRuns(workflow) {
      return {
        status: "unavailable",
        runs: [],
        errorCode: "WORKFLOW_RUNS_UNAVAILABLE",
        provenance: {
          source: workflow,
          origin: "local",
          status: "unavailable",
          observedAt: null,
        },
      };
    },
  };
}

function throwingSource(): McpDataSource {
  const failure = new Error("synthetic data source failure");
  return {
    origin: "local",
    async readTextFile() {
      throw failure;
    },
    async listDirectory() {
      throw failure;
    },
    async listWorkflowRuns() {
      throw failure;
    },
  };
}

function server(overrides: {
  dataSource?: McpDataSource;
  rateLimiter?: McpRateLimiter;
  auditLogger?: McpAuditLogger;
} = {}): StfcCompanionMcpServer {
  return new StfcCompanionMcpServer({
    dataSource: overrides.dataSource ?? idleSource(),
    rateLimiter: overrides.rateLimiter ?? new McpRateLimiter({ maxPerPrincipal: 50, maxGlobal: 100 }),
    auditLogger: overrides.auditLogger ?? new McpAuditLogger({ sink: () => undefined }),
    now: () => new Date("2026-12-06T23:00:00.000Z"),
  });
}

function rpcBody(response: JsonRpcResponse | null): {
  id?: unknown;
  error?: { code?: number; message?: string };
  result?: { isError?: boolean; content?: Array<{ text: string }> };
} {
  return (response ?? {}) as {
    id?: unknown;
    error?: { code?: number; message?: string };
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
}

function throwingAudit(boom: () => Error): McpAuditLogger {
  const logger = new McpAuditLogger({ sink: () => undefined });
  let thrown = false;
  const original = logger.record.bind(logger);
  logger.record = (input) => {
    if (!thrown) {
      thrown = true;
      throw boom();
    }
    return original(input);
  };
  return logger;
}

async function dispatch(
  mcp: StfcCompanionMcpServer,
  rawMessage: unknown,
  rateLimitAlreadyChecked = false,
): Promise<DispatchResult> {
  return mcp.handleRequest(rawMessage, {
    principal: PRINCIPAL,
    transport: "stdio",
    rateLimitAlreadyChecked,
  });
}

describe("MCP server direct dispatch coverage", () => {
  it("lists registered tools and rejects non-envelope JSON-RPC values", async () => {
    const mcp = server();
    assert.deepEqual(
      mcp.listTools().map((tool) => tool.name),
      ["get_system_health", "get_redeem_codes", "get_redeem_history"],
    );
    assert.equal(isJsonRpcRequest(null), false);
    assert.equal(isJsonRpcRequest([]), false);
    assert.equal(isJsonRpcRequest({ jsonrpc: "2.0", method: "" }), false);
    assert.equal(isJsonRpcRequest({ jsonrpc: "2.0", method: "ping", id: true }), false);
    assert.equal(isJsonRpcRequest({ jsonrpc: "2.0", method: "ping", id: Number.NaN }), false);
    assert.equal(isJsonRpcRequest({ jsonrpc: "2.0", method: "ping", id: Number.MAX_SAFE_INTEGER + 2 }), false);
    assert.equal(isJsonRpcRequest({ jsonrpc: "2.0", method: "ping", id: "x".repeat(257) }), false);
    assert.equal(
      isJsonRpcRequest({ jsonrpc: "2.0", method: "ping", id: "y".repeat(200) }),
      false,
    );

    const missingMethod = await dispatch(mcp, { jsonrpc: "2.0", id: 1 });
    assert.equal(missingMethod.httpStatus, 400);
    assert.equal(rpcBody(missingMethod.response).error?.code, JSON_RPC_ERRORS.INVALID_REQUEST);

    const notAnObject = await dispatch(mcp, "ping");
    assert.equal(notAnObject.response?.id, null);
  });

  it("rate-limits direct requests and notifications before method validation", async () => {
    const mcp = server({
      rateLimiter: new McpRateLimiter({ windowMs: 60_000, maxPerPrincipal: 2, maxGlobal: 10 }),
    });
    assert.equal(mcp.checkRateLimit(PRINCIPAL, "stdio", "mcp:ping", "req-allowed"), null);
    const allowed = await dispatch(mcp, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(allowed.httpStatus, 200);

    const blocked = await dispatch(mcp, { jsonrpc: "2.0", id: 8, method: "ping" });
    assert.equal(blocked.httpStatus, 429);
    assert.equal(rpcBody(blocked.response).id, 8);
    assert.equal(rpcBody(blocked.response).error?.code, JSON_RPC_ERRORS.RATE_LIMITED);
    assert.equal(typeof blocked.retryAfterSeconds, "number");

    const notification = await dispatch(mcp, { jsonrpc: "2.0", method: "ping" });
    assert.equal(notification.httpStatus, 429);
    assert.equal(notification.response, null);
  });

  it("accepts notification forms of initialize, ping, tools/list, and tools/call", async () => {
    const mcp = server();
    const initialize = await dispatch(mcp, {
      jsonrpc: "2.0",
      method: "initialize",
      params: ["2025-03-26"],
    });
    assert.equal(initialize.httpStatus, 202);
    assert.equal(initialize.response, null);
    assert.equal(initialize.protocolVersion, "2025-03-26");

    const cancelled = await dispatch(mcp, { jsonrpc: "2.0", method: "notifications/cancelled" });
    assert.equal(cancelled.httpStatus, 202);
    assert.equal(cancelled.response, null);

    const ping = await dispatch(mcp, { jsonrpc: "2.0", method: "ping" });
    assert.equal(ping.httpStatus, 202);

    const listed = await dispatch(mcp, { jsonrpc: "2.0", method: "tools/list" });
    assert.equal(listed.response, null);

    const called = await dispatch(mcp, {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "get_system_health" },
    });
    assert.equal(called.httpStatus, 202);
    assert.equal(called.response, null);
  });

  it("rejects unsupported methods, invalid tool params, and invalid tool arguments", async () => {
    const mcp = server();
    const unsupported = await dispatch(mcp, {
      jsonrpc: "2.0",
      id: "m1",
      method: "resources/list",
    });
    assert.equal(rpcBody(unsupported.response).error?.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);

    const silent = await dispatch(mcp, { jsonrpc: "2.0", method: "resources/subscribe" });
    assert.equal(silent.httpStatus, 202);
    assert.equal(silent.response, null);

    for (const params of [null, [], "nope"]) {
      const invalid = await dispatch(mcp, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params,
      });
      assert.equal(rpcBody(invalid.response).error?.code, JSON_RPC_ERRORS.INVALID_PARAMS);
    }

    const unknown = await dispatch(mcp, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: 12 },
    });
    assert.match(rpcBody(unknown.response).error?.message ?? "", /Unknown or unsupported tool/);

    const badHealth = await dispatch(mcp, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_system_health", arguments: { staleThresholdsHours: { redeem: -1 } } },
    });
    assert.equal(badHealth.httpStatus, 200);
    assert.equal(
      JSON.parse(rpcBody(badHealth.response).result?.content?.[0]?.text ?? "{}").error,
      "INVALID_ARGUMENTS",
    );

    const badCodes = await dispatch(mcp, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_redeem_codes", arguments: { limit: 0 } },
    });
    assert.match(rpcBody(badCodes.response).result?.content?.[0]?.text ?? "", /get_redeem_codes/);

    const badHistory = await dispatch(mcp, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "get_redeem_history", arguments: { since: "not-a-date" } },
    });
    assert.equal(rpcBody(badHistory.response).result?.isError, true);
  });

  it("maps tool execution failures and outer auth or internal exceptions", async () => {
    const failing = server({ dataSource: throwingSource() });
    const toolError = await dispatch(failing, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "get_system_health", arguments: {} },
    });
    assert.equal(rpcBody(toolError.response).result?.isError, true);
    assert.match(rpcBody(toolError.response).result?.content?.[0]?.text ?? "", /TOOL_EXECUTION_ERROR/);

    const denied = await dispatch(server({
      auditLogger: throwingAudit(() => new McpAuthError(401, "UNAUTHENTICATED", "Bearer synthetic-token")),
    }), {
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(denied.httpStatus, 401);
    assert.equal(rpcBody(denied.response).error?.code, JSON_RPC_ERRORS.UNAUTHORIZED);
    assert.equal(rpcBody(denied.response).error?.message, "Bearer synthetic-token");

    const forbiddenRequest = await dispatch(server({
      auditLogger: throwingAudit(() => new McpAuthError(403, "FORBIDDEN_SCOPE", "scope denied")),
    }), {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/list",
    });
    assert.equal(forbiddenRequest.httpStatus, 403);
    assert.equal(rpcBody(forbiddenRequest.response).error?.code, JSON_RPC_ERRORS.FORBIDDEN);

    const forbiddenNotification = await dispatch(server({
      auditLogger: throwingAudit(() => new McpAuthError(403, "FORBIDDEN_SCOPE", "scope denied")),
    }), {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
    });
    assert.equal(forbiddenNotification.httpStatus, 403);
    assert.equal(forbiddenNotification.response, null);

    const internal = await dispatch(server({
      auditLogger: throwingAudit(() => new Error("audit sink exploded")),
    }), {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/list",
    });
    assert.equal(internal.httpStatus, 500);
    assert.equal(rpcBody(internal.response).error?.code, JSON_RPC_ERRORS.INTERNAL_ERROR);
    assert.equal(rpcBody(internal.response).error?.message, "Internal MCP server error.");

    const silentInternal = await dispatch(server({
      auditLogger: throwingAudit(() => new Error("audit sink exploded")),
    }), {
      jsonrpc: "2.0",
      method: "tools/list",
    });
    assert.equal(silentInternal.httpStatus, 500);
    assert.equal(silentInternal.response, null);
  });
});
