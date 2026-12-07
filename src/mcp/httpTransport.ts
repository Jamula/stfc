/**
 * MCP Streamable HTTP transport (`POST /mcp`, `GET /healthz`).
 *
 * Compatible with ChatGPT remote MCP connectors and GitHub Copilot remote MCP
 * clients. Enforces:
 *   - Mandatory authentication on `/mcp` before JSON-RPC parsing/dispatch
 *   - Optional `Origin` allowlist check (prevents cross-site browser abuse)
 *   - Strict request body size cap (default 64 KiB)
 *   - Single-request JSON-RPC per POST (prevents batch rate-limit amplification)
 *   - `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`
 *   - Redacted audit logging of auth denials and transport errors
 */

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpAuthError, McpAuthenticator, type HeaderMapLike } from "./auth.ts";
import { McpAuditLogger } from "./audit.ts";
import { JSON_RPC_ERRORS, StfcCompanionMcpServer } from "./server.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./types.ts";

export const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024; // 64 KiB

export interface HttpMcpTransportOptions {
  mcpServer: StfcCompanionMcpServer;
  authenticator: McpAuthenticator;
  auditLogger?: McpAuditLogger;
  /** Optional allowlist of `Origin` header values (e.g. `https://chatgpt.com`). */
  allowedOrigins?: string[];
  /** Maximum request body size in bytes (default: 64 KiB). */
  maxRequestBytes?: number;
}

function wrapHeaders(req: IncomingMessage): HeaderMapLike {
  return {
    get(name: string): string | null {
      const val = req.headers[name.toLowerCase()];
      if (val === undefined) return null;
      return Array.isArray(val) ? val.join(", ") : val;
    },
  };
}

class PayloadTooLargeError extends Error {
  override readonly name = "PayloadTooLargeError";
}

function readBodyBounded(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new PayloadTooLargeError(`Request body exceeded ${maxBytes} bytes.`));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "MCP-Protocol-Version": DEFAULT_PROTOCOL_VERSION,
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

function handleHealthzRoute(req: IncomingMessage, res: ServerResponse): void {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, { Allow: "GET" });
    return;
  }
  // Unauthenticated liveness probe — returns static metadata ONLY, zero project data.
  sendJson(res, 200, {
    status: "ok",
    server: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
    readOnly: true,
  });
}

export function createMcpHttpServer(opts: HttpMcpTransportOptions): Server {
  const auditLogger = opts.auditLogger ?? new McpAuditLogger();
  const maxRequestBytes = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const allowedOrigins = opts.allowedOrigins
    ? new Set(opts.allowedOrigins.map((o) => o.trim()).filter(Boolean))
    : null;

  const handleMcpRoute: RouteHandler = async (req, res) => {
    const startedMs = Date.now();
    const requestId = randomUUID();
    const method = (req.method ?? "GET").toUpperCase();

    // Origin check when browser/connector origin allowlist is configured.
    const originHeader = req.headers.origin;
    const corsHeaders: Record<string, string> = {};
    if (typeof originHeader === "string" && originHeader.length > 0) {
      if (allowedOrigins && !allowedOrigins.has(originHeader)) {
        auditLogger.record({
          actor: "anonymous",
          action: "mcp:http_origin",
          result: "denied",
          latencyMs: Date.now() - startedMs,
          transport: "http",
          errorCode: "FORBIDDEN_ORIGIN",
          requestId,
        });
        sendJson(res, 403, { error: "FORBIDDEN_ORIGIN", message: "Origin not allowed." });
        return;
      }
      if (allowedOrigins) {
        corsHeaders["Access-Control-Allow-Origin"] = originHeader;
        corsHeaders["Vary"] = "Origin";
      }
    }

    if (method === "OPTIONS" && allowedOrigins) {
      res.writeHead(204, {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }

    if (method !== "POST") {
      sendJson(
        res,
        405,
        { error: "METHOD_NOT_ALLOWED", message: "Use POST /mcp for Streamable HTTP MCP requests." },
        { ...corsHeaders, Allow: "POST" },
      );
      return;
    }

    // 1. Authenticate BEFORE reading/parsing body or dispatching tools.
    let principal;
    try {
      principal = opts.authenticator.authenticateHeaders(wrapHeaders(req));
    } catch (err) {
      const authErr =
        err instanceof McpAuthError
          ? err
          : new McpAuthError(401, "UNAUTHENTICATED", "Authentication failed.");
      auditLogger.record({
        actor: "anonymous",
        action: "mcp:http_auth",
        result: "denied",
        latencyMs: Date.now() - startedMs,
        transport: "http",
        errorCode: authErr.code,
        requestId,
      });
      sendJson(
        res,
        authErr.status,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code:
              authErr.status === 401
                ? JSON_RPC_ERRORS.UNAUTHORIZED
                : JSON_RPC_ERRORS.FORBIDDEN,
            message: authErr.message,
          },
        },
        {
          ...corsHeaders,
          ...(authErr.status === 401
            ? { "WWW-Authenticate": 'Bearer realm="stfc-companion-mcp"' }
            : {}),
        },
      );
      return;
    }

    // Count every authenticated HTTP attempt, including malformed/oversized/
    // unsupported-version/content-type/batch requests, before any body work.
    const preflightLimit = opts.mcpServer.checkRateLimit(
      principal,
      "http",
      "mcp:http_request",
      requestId,
    );
    if (preflightLimit) {
      sendJson(
        res,
        preflightLimit.httpStatus,
        preflightLimit.response,
        {
          ...corsHeaders,
          "Retry-After": String(preflightLimit.retryAfterSeconds ?? 1),
        },
      );
      return;
    }

    const reqProtocolHeader = req.headers["mcp-protocol-version"];
    const requestedProtocolVersion =
      typeof reqProtocolHeader === "string" && reqProtocolHeader.trim().length > 0
        ? reqProtocolHeader.trim()
        : null;
    if (
      requestedProtocolVersion !== null &&
      !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedProtocolVersion)
    ) {
      auditLogger.record({
        actor: principal.principal,
        action: "mcp:protocol_version",
        result: "denied",
        latencyMs: Date.now() - startedMs,
        transport: "http",
        errorCode: "UNSUPPORTED_PROTOCOL_VERSION",
        requestId,
      });
      sendJson(
        res,
        400,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: `Unsupported MCP-Protocol-Version header. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
          },
        },
        corsHeaders,
      );
      return;
    }

    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      sendJson(
        res,
        415,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "Content-Type must be application/json.",
          },
        },
        corsHeaders,
      );
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBodyBounded(req, maxRequestBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        auditLogger.record({
          actor: principal.principal,
          action: "mcp:http_body",
          result: "denied",
          latencyMs: Date.now() - startedMs,
          transport: "http",
          errorCode: "PAYLOAD_TOO_LARGE",
          requestId,
        });
        sendJson(
          res,
          413,
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: JSON_RPC_ERRORS.INVALID_REQUEST,
              message: `Request body exceeds maximum size (${maxRequestBytes} bytes).`,
            },
          },
          corsHeaders,
        );
        return;
      }
      sendJson(
        res,
        400,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.PARSE_ERROR,
            message: "Unable to read request body.",
          },
        },
        corsHeaders,
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      auditLogger.record({
        actor: principal.principal,
        action: "mcp:parse_error",
        result: "denied",
        latencyMs: Date.now() - startedMs,
        transport: "http",
        errorCode: "PARSE_ERROR",
        requestId,
      });
      sendJson(
        res,
        400,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.PARSE_ERROR,
            message: "Invalid JSON payload.",
          },
        },
        corsHeaders,
      );
      return;
    }

    if (Array.isArray(parsed)) {
      auditLogger.record({
        actor: principal.principal,
        action: "mcp:batch_rejected",
        result: "denied",
        latencyMs: Date.now() - startedMs,
        transport: "http",
        errorCode: "BATCH_NOT_SUPPORTED",
        requestId,
      });
      sendJson(
        res,
        400,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "JSON-RPC batch arrays are not supported; send one request per POST.",
          },
        },
        corsHeaders,
      );
      return;
    }

    const result = await opts.mcpServer.handleRequest(parsed, {
      principal,
      transport: "http",
      requestId,
      rateLimitAlreadyChecked: true,
    });

    const responseProtocolVersion =
      result.protocolVersion ?? requestedProtocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const extraHeaders: Record<string, string> = {
      ...corsHeaders,
      "MCP-Protocol-Version": responseProtocolVersion,
      "X-Request-Id": requestId,
      ...(result.retryAfterSeconds !== undefined
        ? { "Retry-After": String(result.retryAfterSeconds) }
        : {}),
    };

    if (result.response === null) {
      res.writeHead(result.httpStatus, {
        ...extraHeaders,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    sendJson(res, result.httpStatus, result.response, extraHeaders);
  };

  const routes = new Map<string, RouteHandler>([
    ["/healthz", handleHealthzRoute],
    ["/mcp", handleMcpRoute],
  ]);

  return createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (!routes.has(urlPath)) {
      sendJson(res, 404, { error: "NOT_FOUND" });
      return;
    }
    const route = routes.get(urlPath);
    if (typeof route !== "function") {
      sendJson(res, 404, { error: "NOT_FOUND" });
      return;
    }
    await route(req, res);
  });
}
