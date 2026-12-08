/**
 * Shared protocol, provenance, and domain types for the strictly read-only
 * STFC companion MCP server (issue #453, Phase 1 thin slice).
 *
 * Phase-1 scope is limited strictly to three read-only tools:
 *   1. get_system_health
 *   2. get_redeem_codes
 *   3. get_redeem_history
 *
 * Future read-only Phase-2 tools (get_game_state, recommend_crew,
 * get_progression_plan, search_game_knowledge) are intentionally excluded
 * until their upstream prerequisites (#158, #416) are delivered.
 */

export const MCP_SERVER_NAME = "stfc-companion-mcp";
export const MCP_SERVER_VERSION = "0.1.0";
export const MCP_SCHEMA_VERSION = "1.0.0";

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export type McpTransportKind = "http" | "stdio";

export const READ_ONLY_TOOL_NAMES = [
  "get_system_health",
  "get_redeem_codes",
  "get_redeem_history",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

// ── Provenance ───────────────────────────────────────────────────────────────

export type DataSourceOrigin = "local" | "github_api" | "none";

export interface ProvenanceRef {
  source: string;
  origin: DataSourceOrigin;
  ref?: string;
  url?: string;
  status: "available" | "missing" | "stale" | "unavailable" | "seed_only";
  observedAt: string | null;
  detail?: string;
}

// ── Tool 1: get_system_health ────────────────────────────────────────────────

export type HealthStatus =
  | "healthy"
  | "degraded"
  | "stale"
  | "skipped"
  | "unknown"
  | "unavailable";

export interface SubsystemHealth {
  status: HealthStatus;
  observedAt: string | null;
  ageSeconds: number | null;
  staleThresholdSeconds: number;
  summary: string;
  provenance: ProvenanceRef[];
  signals: Record<string, unknown>;
}

export interface SystemHealthResult {
  schemaVersion: typeof MCP_SCHEMA_VERSION;
  generatedAt: string;
  readOnly: true;
  overallStatus: Exclude<HealthStatus, "skipped">;
  subsystems: {
    redeem: SubsystemHealth;
    discord: SubsystemHealth;
    dashboard: SubsystemHealth;
    tokenSource: SubsystemHealth;
  };
  provenance: ProvenanceRef[];
  notes: string[];
}

// ── Tool 2: get_redeem_codes ─────────────────────────────────────────────────

export type CodeLifecycleState =
  | "reported_only"
  | "attempted_not_redeemed"
  | "successfully_redeemed"
  | "dead_invalid_or_expired"
  | "suppressed"
  | "unknown";

export type CodeValidationStatus =
  | "verified_redeemed"
  | "verified_already_used"
  | "verified_invalid_or_expired"
  | "attempt_failed_transient"
  | "deferred_or_suppressed"
  | "unverified_not_attempted"
  | "unknown";

export interface OpsRestriction {
  raw: string;
  minOps: number | null;
  maxOps: number | null;
}

export interface CodeSourceRecord {
  kind:
    | "promo_codes_file"
    | "discord_candidate"
    | "digest"
    | "dead_code_cache"
    | "cooldown"
    | "suppression";
  ref: string;
  observedAt: string | null;
}

export interface RedeemCodeRecord {
  code: string;
  lifecycleState: CodeLifecycleState;
  reported: boolean;
  attempted: boolean;
  successfullyRedeemed: boolean;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  provenanceUrls: string[];
  sources: CodeSourceRecord[];
  reportedOpsRestriction: OpsRestriction | null;
  note: string | null;
  dedup: {
    sourceCount: number;
    duplicateMentionsCollapsed: number;
    inPromoCodesFile: boolean;
    inDeadCodeCache: boolean;
    suppressedByOperator: boolean;
    inCooldown: boolean;
  };
  lastKnownAttempt: {
    outcome: string | null;
    attemptedAt: string | null;
    accountCount: number | null;
    validationStatus: CodeValidationStatus;
  };
}

export interface RedeemCodesResult {
  schemaVersion: typeof MCP_SCHEMA_VERSION;
  generatedAt: string;
  readOnly: true;
  availability: "available" | "partial" | "unavailable";
  totalMatched: number;
  returned: number;
  limit: number;
  offset: number;
  truncated: boolean;
  codes: RedeemCodeRecord[];
  provenance: ProvenanceRef[];
  notes: string[];
}

// ── Tool 3: get_redeem_history ───────────────────────────────────────────────

export interface RedeemHistoryEntry {
  dateUtc: string;
  timeUtc: string;
  timestampUtc: string;
  account: string;
  giftsClaimed: string[];
  giftCount: number;
  giftsTruncated: boolean;
  runProvenance: {
    workflow: "redeem";
    sourcePath: string;
    sourceRef: string;
    correlatedRunId: number | null;
    correlationId: string | null;
    conclusion: string | null;
  };
}

export interface RedeemHistoryResult {
  schemaVersion: typeof MCP_SCHEMA_VERSION;
  generatedAt: string;
  readOnly: true;
  availability: "available" | "partial" | "unavailable";
  dataFreshness: "live" | "seed_empty" | "unknown";
  accountScope: "owner_all" | "scoped_allowlist";
  totalMatched: number;
  returned: number;
  limit: number;
  offset: number;
  truncated: boolean;
  entries: RedeemHistoryEntry[];
  provenance: ProvenanceRef[];
  notes: string[];
}

// ── JSON-RPC 2.0 & MCP protocol envelopes ────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: true;
  destructiveHint: false;
  idempotentHint: true;
  openWorldHint: false;
}

export interface McpToolDescriptor {
  name: ReadOnlyToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}
