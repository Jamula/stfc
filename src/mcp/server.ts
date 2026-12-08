/**
 * Strictly read-only STFC companion MCP JSON-RPC 2.0 server core.
 *
 * Exposes ONLY the 3 Phase-1 read-only tools:
 *   - `get_system_health`
 *   - `get_redeem_codes`
 *   - `get_redeem_history`
 *
 * Every request is authenticated by the transport layer (or explicit caller
 * context), rate-limited per principal + globally, deeply redacted, payload-
 * bounded, and recorded via the redacted audit logger.
 */

import { randomUUID } from "node:crypto";
import { McpAuthError, type AuthenticatedPrincipal } from "./auth.ts";
import { McpAuditLogger } from "./audit.ts";
import type { McpDataSource } from "./dataSource.ts";
import { McpRateLimiter } from "./rateLimit.ts";
import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  redactMcpString,
  serializeBoundedPayload,
} from "./redact.ts";
import {
  GET_REDEEM_CODES_DESCRIPTOR,
  GetRedeemCodesInputSchema,
  runGetRedeemCodes,
} from "./tools/getRedeemCodes.ts";
import {
  GET_REDEEM_HISTORY_DESCRIPTOR,
  GetRedeemHistoryInputSchema,
  runGetRedeemHistory,
} from "./tools/getRedeemHistory.ts";
import {
  GET_SYSTEM_HEALTH_DESCRIPTOR,
  GetSystemHealthInputSchema,
  runGetSystemHealth,
} from "./tools/getSystemHealth.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  READ_ONLY_TOOL_NAMES,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpToolCallResult,
  type McpToolDescriptor,
  type McpTransportKind,
  type ReadOnlyToolName,
} from "./types.ts";

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32003,
  RATE_LIMITED: -32029,
} as const;

export const MAX_JSON_RPC_ID_BYTES = 192;

export const REGISTERED_TOOLS: readonly McpToolDescriptor[] = Object.freeze([
  GET_SYSTEM_HEALTH_DESCRIPTOR,
  GET_REDEEM_CODES_DESCRIPTOR,
  GET_REDEEM_HISTORY_DESCRIPTOR,
]);

export interface McpServerOptions {
  dataSource: McpDataSource;
  rateLimiter?: McpRateLimiter;
  auditLogger?: McpAuditLogger;
  maxPayloadBytes?: number;
  now?: () => Date;
}

export interface DispatchResult {
  /** `null` for JSON-RPC notifications (no response body). */
  response: JsonRpcResponse | null;
  /** HTTP status code suggestion for Streamable HTTP transport. */
  httpStatus: number;
  /** Optional `Retry-After` seconds when rate-limited. */
  retryAfterSeconds?: number;
  /** Optional negotiated MCP protocol version (populated on `initialize`). */
  protocolVersion?: string;
}

function isReadOnlyToolName(name: string): name is ReadOnlyToolName {
  return (READ_ONLY_TOOL_NAMES as readonly string[]).includes(name);
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.jsonrpc !== "2.0" || typeof obj.method !== "string" || obj.method.length === 0) {
    return false;
  }
  if (
    obj.id !== undefined &&
    obj.id !== null &&
    typeof obj.id !== "string" &&
    (typeof obj.id !== "number" || !Number.isFinite(obj.id))
  ) {
    return false;
  }
  if (
    obj.id !== undefined &&
    Buffer.byteLength(JSON.stringify(obj.id), "utf8") > MAX_JSON_RPC_ID_BYTES
  ) {
    return false;
  }
  if (typeof obj.id === "string" && obj.id.length > 256) {
    return false;
  }
  if (typeof obj.id === "number" && !Number.isSafeInteger(obj.id)) {
    return false;
  }
  return true;
}

export class StfcCompanionMcpServer {
  private readonly dataSource: McpDataSource;
  private readonly rateLimiter: McpRateLimiter;
  private readonly auditLogger: McpAuditLogger;
  private readonly maxPayloadBytes: number;
  private readonly now: () => Date;

  constructor(opts: McpServerOptions) {
    this.dataSource = opts.dataSource;
    this.rateLimiter = opts.rateLimiter ?? new McpRateLimiter();
    this.auditLogger = opts.auditLogger ?? new McpAuditLogger({ now: opts.now });
    this.maxPayloadBytes = opts.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Apply the server's per-principal/global ceiling without dispatching a
   * JSON-RPC method. HTTP transport uses this once before body parsing so
   * malformed, oversized, unsupported, and batched requests consume quota too.
   */
  checkRateLimit(
    principal: AuthenticatedPrincipal,
    transport: McpTransportKind,
    action: string,
    requestId: string,
  ): DispatchResult | null {
    const decision = this.rateLimiter.check(principal.principal);
    if (decision.allowed) return null;

    this.auditLogger.record({
      actor: principal.principal,
      action,
      result: "denied",
      latencyMs: 0,
      transport,
      errorCode: "RATE_LIMITED",
      requestId,
    });
    return {
      httpStatus: 429,
      retryAfterSeconds: decision.retryAfterSeconds,
      response: {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSON_RPC_ERRORS.RATE_LIMITED,
          message: `Rate limit exceeded (${decision.scope}); retry after ${decision.retryAfterSeconds}s.`,
          data: { retryAfterSeconds: decision.retryAfterSeconds },
        },
      },
    };
  }

  listTools(): readonly McpToolDescriptor[] {
    return REGISTERED_TOOLS;
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 request for an ALREADY authenticated
   * principal. Transports MUST authenticate before calling this method.
   */
  async handleRequest(
    rawMessage: unknown,
    context: {
      principal: AuthenticatedPrincipal;
      transport: McpTransportKind;
      requestId?: string;
      rateLimitAlreadyChecked?: boolean;
    },
  ): Promise<DispatchResult> {
    const startedMs = Date.now();
    const requestId = context.requestId ?? randomUUID();
    const candidateMethod =
      rawMessage &&
      typeof rawMessage === "object" &&
      !Array.isArray(rawMessage) &&
      typeof (rawMessage as Record<string, unknown>).method === "string"
        ? (rawMessage as { method: string }).method
        : null;
    const KNOWN_METHODS = new Set([
      "initialize",
      "notifications/initialized",
      "notifications/cancelled",
      "ping",
      "tools/list",
      "tools/call",
    ]);
    const safeMethodAction =
      candidateMethod && KNOWN_METHODS.has(candidateMethod)
        ? `mcp:${candidateMethod}`
        : "mcp:unsupported_method";
    const validEnvelope = isJsonRpcRequest(rawMessage);
    const isNotification = validEnvelope && rawMessage.id === undefined;
    const id = validEnvelope ? (rawMessage.id ?? null) : null;

    // Enforce rate limiting before request validation for transports that call
    // this method directly. HTTP preflights earlier, before body parsing.
    if (!context.rateLimitAlreadyChecked) {
      const rateBlocked = this.checkRateLimit(
        context.principal,
        context.transport,
        safeMethodAction,
        requestId,
      );
      if (rateBlocked) {
        if (isNotification) return { ...rateBlocked, response: null };
        if (rateBlocked.response) {
          return {
            ...rateBlocked,
            response: { ...rateBlocked.response, id },
          };
        }
      }
    }

    if (!validEnvelope) {
      this.auditLogger.record({
        actor: context.principal.principal,
        action: "mcp:invalid_request",
        result: "denied",
        latencyMs: Date.now() - startedMs,
        transport: context.transport,
        errorCode: "INVALID_REQUEST",
        requestId,
      });
      return {
        httpStatus: 400,
        response: {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "Invalid JSON-RPC 2.0 request envelope.",
          },
        },
      };
    }

    try {
      switch (rawMessage.method) {
        case "initialize": {
          const negotiated = this.negotiateProtocolVersion(rawMessage.params);
          this.auditLogger.record({
            actor: context.principal.principal,
            action: "mcp:initialize",
            result: "ok",
            latencyMs: Date.now() - startedMs,
            transport: context.transport,
            requestId,
          });
          if (isNotification) {
            return { httpStatus: 202, response: null, protocolVersion: negotiated };
          }
          return {
            httpStatus: 200,
            protocolVersion: negotiated,
            response: {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: negotiated,
                capabilities: {
                  tools: { listChanged: false },
                },
                serverInfo: {
                  name: MCP_SERVER_NAME,
                  version: MCP_SERVER_VERSION,
                },
                instructions:
                  "Strictly read-only STFC companion MCP server (Phase 1). Exposes get_system_health, get_redeem_codes, and get_redeem_history. No write, claim, redemption, workflow dispatch, or secret-access operations exist.",
              },
            },
          };
        }

        case "notifications/initialized":
        case "notifications/cancelled": {
          this.auditLogger.record({
            actor: context.principal.principal,
            action: `mcp:${rawMessage.method}`,
            result: "ok",
            latencyMs: Date.now() - startedMs,
            transport: context.transport,
            requestId,
          });
          return { httpStatus: 202, response: null };
        }

        case "ping": {
          return isNotification
            ? { httpStatus: 202, response: null }
            : { httpStatus: 200, response: { jsonrpc: "2.0", id, result: {} } };
        }

        case "tools/list": {
          this.auditLogger.record({
            actor: context.principal.principal,
            action: "mcp:tools/list",
            result: "ok",
            latencyMs: Date.now() - startedMs,
            transport: context.transport,
            requestId,
          });
          if (isNotification) {
            return { httpStatus: 202, response: null };
          }
          return {
            httpStatus: 200,
            response: {
              jsonrpc: "2.0",
              id,
              result: {
                tools: REGISTERED_TOOLS,
              },
            },
          };
        }

        case "tools/call": {
          if (isNotification) {
            return { httpStatus: 202, response: null };
          }
          return await this.handleToolCall(rawMessage.params, id, {
            principal: context.principal,
            transport: context.transport,
            requestId,
            startedMs,
          });
        }

        default: {
          this.auditLogger.record({
            actor: context.principal.principal,
            action: "mcp:unsupported_method",
            result: "denied",
            latencyMs: Date.now() - startedMs,
            transport: context.transport,
            errorCode: "METHOD_NOT_FOUND",
            requestId,
          });
          return isNotification
            ? { httpStatus: 202, response: null }
            : {
                httpStatus: 200,
                response: {
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: JSON_RPC_ERRORS.METHOD_NOT_FOUND,
                    message: "Unsupported MCP method. This server exposes read-only tools only.",
                  },
                },
              };
        }
      }
    } catch (err) {
      if (err instanceof McpAuthError) {
        this.auditLogger.record({
          actor: context.principal.principal,
          action: safeMethodAction,
          result: "denied",
          latencyMs: Date.now() - startedMs,
          transport: context.transport,
          errorCode: err.code,
          requestId,
        });
        return {
          httpStatus: err.status,
          response: isNotification
            ? null
            : {
                jsonrpc: "2.0",
                id,
                error: {
                  code:
                    err.status === 401
                      ? JSON_RPC_ERRORS.UNAUTHORIZED
                      : JSON_RPC_ERRORS.FORBIDDEN,
                  message: redactMcpString(err.message),
                },
              },
        };
      }

      this.auditLogger.record({
        actor: context.principal.principal,
        action: safeMethodAction,
        result: "error",
        latencyMs: Date.now() - startedMs,
        transport: context.transport,
        errorCode: "INTERNAL_ERROR",
        requestId,
      });
      return {
        httpStatus: 500,
        response: isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id,
              error: {
                code: JSON_RPC_ERRORS.INTERNAL_ERROR,
                message: "Internal MCP server error.",
              },
            },
      };
    }
  }

  private negotiateProtocolVersion(params: unknown): string {
    if (params && typeof params === "object" && !Array.isArray(params)) {
      const requested = (params as Record<string, unknown>).protocolVersion;
      if (
        typeof requested === "string" &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ) {
        return requested;
      }
    }
    return DEFAULT_PROTOCOL_VERSION;
  }

  private async handleToolCall(
    params: unknown,
    id: string | number | null,
    meta: {
      principal: AuthenticatedPrincipal;
      transport: McpTransportKind;
      requestId: string;
      startedMs: number;
    },
  ): Promise<DispatchResult> {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      this.auditLogger.record({
        actor: meta.principal.principal,
        action: "tool:invalid",
        result: "denied",
        latencyMs: Date.now() - meta.startedMs,
        transport: meta.transport,
        errorCode: "INVALID_PARAMS",
        requestId: meta.requestId,
      });
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          error: {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message: "tools/call requires an object params payload with a tool name.",
          },
        },
      };
    }

    const { name, arguments: rawArgs } = params as { name?: unknown; arguments?: unknown };
    if (typeof name !== "string" || !isReadOnlyToolName(name)) {
      this.auditLogger.record({
        actor: meta.principal.principal,
        action: "tool:unknown",
        result: "denied",
        latencyMs: Date.now() - meta.startedMs,
        transport: meta.transport,
        errorCode: "UNKNOWN_OR_DISALLOWED_TOOL",
        requestId: meta.requestId,
      });
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          error: {
            code: JSON_RPC_ERRORS.INVALID_PARAMS,
            message: `Unknown or unsupported tool. Allowed read-only tools: ${READ_ONLY_TOOL_NAMES.join(", ")}.`,
          },
        },
      };
    }

    const argsObj = rawArgs === undefined ? {} : rawArgs;

    try {
      let rawResult: Record<string, unknown>;

      switch (name) {
        case "get_system_health": {
          const parsed = GetSystemHealthInputSchema.safeParse(argsObj);
          if (!parsed.success) {
            return this.invalidToolArgsResponse(name, id, meta);
          }
          rawResult = (await runGetSystemHealth(parsed.data, {
            dataSource: this.dataSource,
            now: this.now,
          })) as unknown as Record<string, unknown>;
          break;
        }

        case "get_redeem_codes": {
          const parsed = GetRedeemCodesInputSchema.safeParse(argsObj);
          if (!parsed.success) {
            return this.invalidToolArgsResponse(name, id, meta);
          }
          rawResult = (await runGetRedeemCodes(parsed.data, {
            dataSource: this.dataSource,
            now: this.now,
          })) as unknown as Record<string, unknown>;
          break;
        }

        case "get_redeem_history": {
          const parsed = GetRedeemHistoryInputSchema.safeParse(argsObj);
          if (!parsed.success) {
            return this.invalidToolArgsResponse(name, id, meta);
          }
          rawResult = (await runGetRedeemHistory(parsed.data, {
            dataSource: this.dataSource,
            principal: meta.principal,
            now: this.now,
          })) as unknown as Record<string, unknown>;
          break;
        }
      }

      const bounded = serializeBoundedPayload(rawResult, this.maxPayloadBytes, id);
      const toolResult: McpToolCallResult = {
        content: [{ type: "text", text: bounded.json }],
        structuredContent: bounded.payload,
      };

      this.auditLogger.record({
        actor: meta.principal.principal,
        action: `tool:${name}`,
        result: "ok",
        latencyMs: Date.now() - meta.startedMs,
        transport: meta.transport,
        requestId: meta.requestId,
      });

      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          result: toolResult,
        },
      };
    } catch (err) {
      if (err instanceof McpAuthError) {
        this.auditLogger.record({
          actor: meta.principal.principal,
          action: `tool:${name}`,
          result: "denied",
          latencyMs: Date.now() - meta.startedMs,
          transport: meta.transport,
          errorCode: err.code,
          requestId: meta.requestId,
        });
        const toolResult: McpToolCallResult = {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: err.code,
                message: redactMcpString(err.message),
              }),
            },
          ],
        };
        return {
          // Under MCP Streamable HTTP, JSON-RPC tool-level errors (`result.isError: true`)
          // must return HTTP 200 so clients parse the structured error payload.
          httpStatus: 200,
          response: {
            jsonrpc: "2.0",
            id,
            result: toolResult,
          },
        };
      }

      this.auditLogger.record({
        actor: meta.principal.principal,
        action: `tool:${name}`,
        result: "error",
        latencyMs: Date.now() - meta.startedMs,
        transport: meta.transport,
        errorCode: "TOOL_EXECUTION_ERROR",
        requestId: meta.requestId,
      });
      const toolResult: McpToolCallResult = {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: "TOOL_EXECUTION_ERROR",
              message: "Tool execution failed; data unavailable.",
            }),
          },
        ],
      };
      return {
        httpStatus: 200,
        response: {
          jsonrpc: "2.0",
          id,
          result: toolResult,
        },
      };
    }
  }

  private invalidToolArgsResponse(
    toolName: ReadOnlyToolName,
    id: string | number | null,
    meta: {
      principal: AuthenticatedPrincipal;
      transport: McpTransportKind;
      requestId: string;
      startedMs: number;
    },
  ): DispatchResult {
    this.auditLogger.record({
      actor: meta.principal.principal,
      action: `tool:${toolName}`,
      result: "denied",
      latencyMs: Date.now() - meta.startedMs,
      transport: meta.transport,
      errorCode: "INVALID_ARGUMENTS",
      requestId: meta.requestId,
    });
    const toolResult: McpToolCallResult = {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "INVALID_ARGUMENTS",
            message: `Invalid arguments for read-only tool "${toolName}". Check input schema.`,
          }),
        },
      ],
    };
    return {
      httpStatus: 200,
      response: {
        jsonrpc: "2.0",
        id,
        result: toolResult,
      },
    };
  }
}
