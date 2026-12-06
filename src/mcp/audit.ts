/**
 * Redacted structured audit logger aligned with `shared/contracts/audit-event.ts`.
 *
 * REDACTION INVARIANT:
 *   Prompts, raw errors, tool arguments, bearer tokens, and response payloads
 *   MUST NEVER appear in audit events. Only coarse action names, actor logins,
 *   UUID v4 request IDs, coarse outcomes, latencies, and short machine-readable
 *   error codes are emitted.
 */

import { randomUUID } from "node:crypto";
import type { AuditEvent } from "../../shared/contracts/audit-event.ts";
import type { McpTransportKind } from "./types.ts";

export interface McpAuditRecord extends AuditEvent {
  transport: McpTransportKind;
}

export type AuditSink = (event: McpAuditRecord) => void;

const ALLOWED_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  "mcp:initialize",
  "mcp:notifications/initialized",
  "mcp:notifications/cancelled",
  "mcp:ping",
  "mcp:tools/list",
  "mcp:tools/call",
  "mcp:unsupported_method",
  "mcp:invalid_request",
  "mcp:rate_limited",
  "mcp:http_origin",
  "mcp:http_auth",
  "mcp:protocol_version",
  "mcp:http_body",
  "mcp:parse_error",
  "mcp:batch_rejected",
  "tool:get_system_health",
  "tool:get_redeem_codes",
  "tool:get_redeem_history",
  "tool:invalid",
  "tool:unknown",
]);

const SAFE_ACTOR_RE = /^[a-z0-9_.-]{1,64}$/i;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,48}$/;

function sanitizeActor(actor: string | undefined | null): string {
  const trimmed = (actor ?? "").trim();
  if (!trimmed || !SAFE_ACTOR_RE.test(trimmed)) return "anonymous";
  return trimmed;
}

function sanitizeAction(action: string): string {
  const trimmed = action.trim();
  return ALLOWED_AUDIT_ACTIONS.has(trimmed) ? trimmed : "mcp:unknown";
}

function sanitizeErrorCode(code: string | null | undefined): string | null {
  if (!code) return null;
  const upper = code.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 48);
  return SAFE_ERROR_CODE_RE.test(upper) ? upper : "INTERNAL_ERROR";
}

export function createStderrAuditSink(): AuditSink {
  return (event: McpAuditRecord) => {
    process.stderr.write(`${JSON.stringify(event)}\n`);
  };
}

export class McpAuditLogger {
  private readonly sink: AuditSink;
  private readonly now: () => Date;

  constructor(opts?: { sink?: AuditSink; now?: () => Date }) {
    this.sink = opts?.sink ?? createStderrAuditSink();
    this.now = opts?.now ?? (() => new Date());
  }

  record(input: {
    actor: string | null | undefined;
    action: string;
    result: "ok" | "denied" | "error";
    latencyMs: number;
    transport: McpTransportKind;
    errorCode?: string | null;
    requestId?: string;
  }): McpAuditRecord {
    const event: McpAuditRecord = {
      schema_version: "1",
      ts: this.now().toISOString(),
      actor: sanitizeActor(input.actor),
      action: sanitizeAction(input.action),
      request_id: input.requestId ?? randomUUID(),
      result: input.result,
      latency_ms: Math.max(0, Math.round(input.latencyMs)),
      surface: "chat",
      workflow: null,
      run_id: null,
      correlation_id: null,
      error_code: input.result === "ok" ? null : sanitizeErrorCode(input.errorCode),
      transport: input.transport,
    };
    this.sink(event);
    return event;
  }
}
