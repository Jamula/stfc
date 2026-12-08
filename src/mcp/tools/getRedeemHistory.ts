/**
 * Read-only MCP tool: `get_redeem_history`
 *
 * Returns account-scoped, redacted gift-claim history from
 * `docs/redeem-history.md` correlated with available `redeem` workflow run
 * provenance.
 *
 * Security & privacy invariants:
 *   - Enforces per-principal account scoping (`assertAccountAccess`): callers
 *     cannot read or probe other accounts' claim history.
 *   - Redacts all gift titles and fields (never exposes bearer tokens, JWTs,
 *     identifying player/account/order IDs, R2 URLs, or confidential store data).
 *   - Explicitly reports `dataFreshness: "seed_empty"` when only the frozen
 *     `main` seed file is present, never pretending no gifts were ever claimed.
 */

import { z } from "zod";
import { assertAccountAccess, type AuthenticatedPrincipal } from "../auth.ts";
import type { McpDataSource, WorkflowRunSnapshot } from "../dataSource.ts";
import { redactMcpString, sanitizeGiftTitle } from "../redact.ts";
import {
  MCP_SCHEMA_VERSION,
  type McpToolDescriptor,
  type RedeemHistoryEntry,
  type RedeemHistoryResult,
} from "../types.ts";

const MAX_GIFTS_PER_ENTRY = 25;

function isValidCalendarDateString(raw: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T00:00:00.000Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === raw;
  }
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?Z$/.exec(raw);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const datePart = match[1];
  const hours = Number.parseInt(match[2], 10);
  const minutes = Number.parseInt(match[3], 10);
  const seconds = match[4] ? Number.parseInt(match[4], 10) : 0;
  if (hours > 23 || minutes > 59 || seconds > 59) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === datePart;
}

const ValidUtcBoundarySchema = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)?$/,
    "must be YYYY-MM-DD or ISO-8601 UTC timestamp",
  )
  .refine(isValidCalendarDateString, "must be a valid calendar UTC date/timestamp");

export const GetRedeemHistoryInputSchema = z
  .object({
    account: z.string().trim().min(1).max(64).optional(),
    since: ValidUtcBoundarySchema.optional(),
    until: ValidUtcBoundarySchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

export type GetRedeemHistoryInput = z.infer<typeof GetRedeemHistoryInputSchema>;

export const GET_REDEEM_HISTORY_DESCRIPTOR: McpToolDescriptor = {
  name: "get_redeem_history",
  description:
    "Read-only account-scoped gift redemption history with redacted gift titles and redeem workflow run provenance. Never exposes bearer tokens, identifying IDs, or confidential store fields.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      account: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        description: "Optional account label filter (must be within caller's authorized scope).",
      },
      since: {
        type: "string",
        description: "Inclusive lower bound UTC date (YYYY-MM-DD) or ISO-8601 UTC timestamp.",
      },
      until: {
        type: "string",
        description: "Inclusive upper bound UTC date (YYYY-MM-DD) or ISO-8601 UTC timestamp.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Maximum number of history entries to return (default 25, max 100).",
      },
      offset: {
        type: "integer",
        minimum: 0,
        maximum: 10000,
        description: "Pagination offset (default 0).",
      },
    },
  },
  annotations: {
    title: "Get STFC Redeem History",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export interface RawHistoryRow {
  dateUtc: string;
  timeUtc: string;
  timestampUtc: string;
  account: string;
  giftsClaimed: string[];
}

export interface ParsedRedeemHistory {
  rows: RawHistoryRow[];
  isSeedFile: boolean;
  tableFound: boolean;
  malformedRowCount: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const SEP_ROW_RE = /^\s*\|\s*-{3,}\s*(\|\s*-{3,}\s*)+\|\s*$/;
const SEED_BANNER_RE = /frozen seed/i;
const EXPECTED_HISTORY_HEADER = [
  "Date (UTC)",
  "Time (UTC)",
  "Account",
  "Gifts claimed",
] as const;

/**
 * Parse `docs/redeem-history.md` Markdown rows cleanly across LF and CRLF line
 * endings, unescaping `\|` cells and splitting gift titles.
 */
export function parseRedeemHistoryMarkdown(markdown: string): ParsedRedeemHistory {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const sepIdx = lines.findIndex((line) => SEP_ROW_RE.test(line));
  const isSeedFile = SEED_BANNER_RE.test(normalized);

  if (sepIdx < 1) {
    return {
      rows: [],
      isSeedFile: false,
      tableFound: false,
      malformedRowCount: 0,
    };
  }
  const headerLine = lines[sepIdx - 1]!.trim();
  const headerCells =
    headerLine.startsWith("|") && headerLine.endsWith("|") ? splitMarkdownRow(headerLine) : [];
  if (
    headerCells.length !== EXPECTED_HISTORY_HEADER.length ||
    headerCells.some(
      (cell, index) =>
        cell.toLowerCase() !== EXPECTED_HISTORY_HEADER[index]!.toLowerCase(),
    )
  ) {
    return {
      rows: [],
      isSeedFile: false,
      tableFound: false,
      malformedRowCount: 0,
    };
  }

  const rows: RawHistoryRow[] = [];
  let malformedRowCount = 0;
  for (let i = sepIdx + 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    const looksLikeClaimRow = line.startsWith("|") || /^\d{4}-\d{2}-\d{2}\b/.test(line);
    if (!looksLikeClaimRow) continue;
    if (!line.endsWith("|")) {
      malformedRowCount += 1;
      continue;
    }
    const cells = splitMarkdownRow(line);
    if (cells.length !== 4) {
      malformedRowCount += 1;
      continue;
    }
    const dateUtc = cells[0]!.trim();
    const timeUtc = cells[1]!.trim();
    const account = cells[2]!.trim();
    const rawGifts = cells[3]!.trim();

    if (!DATE_RE.test(dateUtc) || !TIME_RE.test(timeUtc) || account.length === 0) {
      malformedRowCount += 1;
      continue;
    }
    const timestampUtc = `${dateUtc}T${timeUtc}:00.000Z`;
    const timestampMs = Date.parse(timestampUtc);
    if (
      !Number.isFinite(timestampMs) ||
      new Date(timestampMs).toISOString().slice(0, 16) !== timestampUtc.slice(0, 16)
    ) {
      malformedRowCount += 1;
      continue;
    }

    const giftsClaimed = redactMcpString(rawGifts)
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (giftsClaimed.length === 0) {
      malformedRowCount += 1;
      continue;
    }

    rows.push({ dateUtc, timeUtc, timestampUtc, account, giftsClaimed });
  }

  return {
    rows,
    isSeedFile: isSeedFile && rows.length === 0 && malformedRowCount === 0,
    tableFound: true,
    malformedRowCount,
  };
}

function splitMarkdownRow(line: string): string[] {
  // Trim outer pipes while preserving escaped inner pipes `\|`.
  const inner = line.slice(1, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && inner[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseBoundaryMs(raw: string, bound: "start" | "end"): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return Date.parse(bound === "start" ? `${raw}T00:00:00.000Z` : `${raw}T23:59:59.999Z`);
  }
  return Date.parse(raw);
}

function correlateRun(
  timestampUtc: string,
  runs: WorkflowRunSnapshot[],
): WorkflowRunSnapshot | null {
  const rowMs = Date.parse(timestampUtc);
  if (!Number.isFinite(rowMs) || runs.length === 0) return null;

  let best: WorkflowRunSnapshot | null = null;
  let bestDelta = 15 * 60 * 1000; // correlate within ±15 minutes of a redeem run
  for (const run of runs) {
    const runMs = Date.parse(run.finishedAt ?? run.startedAt ?? run.createdAt);
    if (!Number.isFinite(runMs)) continue;
    const delta = Math.abs(rowMs - runMs);
    if (delta <= bestDelta) {
      bestDelta = delta;
      best = run;
    }
  }
  return best;
}

export async function runGetRedeemHistory(
  input: GetRedeemHistoryInput,
  deps: {
    dataSource: McpDataSource;
    principal: AuthenticatedPrincipal;
    now: () => Date;
  },
): Promise<RedeemHistoryResult> {
  // Enforce account authorization BEFORE reading any history data.
  const access = assertAccountAccess(deps.principal, input.account);

  const nowDate = deps.now();
  const limit = input.limit ?? 25;
  const offset = input.offset ?? 0;

  const [historyFile, redeemRuns] = await Promise.all([
    deps.dataSource.readTextFile("docs/redeem-history.md", "automation-state"),
    deps.dataSource.listWorkflowRuns("redeem", 20),
  ]);

  const provenance = [historyFile.provenance, redeemRuns.provenance];
  const notes: string[] = [];

  if (historyFile.status === "unavailable") {
    return {
      schemaVersion: MCP_SCHEMA_VERSION,
      generatedAt: nowDate.toISOString(),
      readOnly: true,
      availability: "unavailable",
      dataFreshness: "unknown",
      accountScope: access.allowAll ? "owner_all" : "scoped_allowlist",
      totalMatched: 0,
      returned: 0,
      limit,
      offset,
      truncated: false,
      entries: [],
      provenance,
      notes: ["docs/redeem-history.md is currently unavailable from the configured data source."],
    };
  }

  if (historyFile.status === "missing" || historyFile.content === undefined) {
    return {
      schemaVersion: MCP_SCHEMA_VERSION,
      generatedAt: nowDate.toISOString(),
      readOnly: true,
      availability: "unavailable",
      dataFreshness: "unknown",
      accountScope: access.allowAll ? "owner_all" : "scoped_allowlist",
      totalMatched: 0,
      returned: 0,
      limit,
      offset,
      truncated: false,
      entries: [],
      provenance,
      notes: ["docs/redeem-history.md was not found in the configured data source."],
    };
  }

  const parsed = parseRedeemHistoryMarkdown(historyFile.content);
  if (parsed.isSeedFile) {
    notes.push(
      "docs/redeem-history.md is the frozen main seed with zero rows; live claim history is stored on the automation-state branch.",
    );
  }
  if (!parsed.tableFound) {
    notes.push("docs/redeem-history.md has no valid table separator; history evidence is unavailable.");
  } else if (parsed.malformedRowCount > 0) {
    notes.push(
      `Skipped ${parsed.malformedRowCount} malformed claim row(s) in docs/redeem-history.md.`,
    );
  }
  if (!access.allowAll && access.allowedLower.size === 0) {
    notes.push("Caller principal has no account scopes granted; no per-account history rows returned.");
  }

  const sinceMs = input.since ? parseBoundaryMs(input.since, "start") : null;
  const untilMs = input.until ? parseBoundaryMs(input.until, "end") : null;
  const requestedLower = input.account?.trim().toLowerCase();

  const matched = parsed.rows.filter((row) => {
    const rowAccountLower = row.account.toLowerCase();
    if (!access.allowAll && !access.allowedLower.has(rowAccountLower)) return false;
    if (requestedLower && rowAccountLower !== requestedLower) return false;
    const ts = Date.parse(row.timestampUtc);
    if (sinceMs !== null && ts < sinceMs) return false;
    if (untilMs !== null && ts > untilMs) return false;
    return true;
  });

  const paged = matched.slice(offset, offset + limit);
  const entries: RedeemHistoryEntry[] = paged.map((row) => {
    const sanitizedGifts = row.giftsClaimed.map(sanitizeGiftTitle);
    const giftsTruncated = sanitizedGifts.length > MAX_GIFTS_PER_ENTRY;
    const boundedGifts = sanitizedGifts.slice(0, MAX_GIFTS_PER_ENTRY);
    const correlated = correlateRun(row.timestampUtc, redeemRuns.runs);

    return {
      dateUtc: row.dateUtc,
      timeUtc: row.timeUtc,
      timestampUtc: row.timestampUtc,
      account: sanitizeGiftTitle(row.account),
      giftsClaimed: boundedGifts,
      giftCount: row.giftsClaimed.length,
      giftsTruncated,
      runProvenance: {
        workflow: "redeem",
        sourcePath: historyFile.provenance.source,
        sourceRef: historyFile.provenance.ref ?? "automation-state",
        correlatedRunId: correlated?.runId ?? null,
        correlationId: correlated?.correlationId ?? null,
        conclusion: correlated?.conclusion ?? null,
      },
    };
  });

  const dataFreshness: RedeemHistoryResult["dataFreshness"] = parsed.isSeedFile
    ? "seed_empty"
    : parsed.rows.length > 0
      ? "live"
      : "unknown";

  const availability: RedeemHistoryResult["availability"] =
    parsed.isSeedFile
      ? "partial"
      : !parsed.tableFound ||
          (parsed.rows.length === 0 && parsed.malformedRowCount > 0)
        ? "unavailable"
      : parsed.malformedRowCount > 0 || redeemRuns.status === "unavailable"
        ? "partial"
        : "available";

  return {
    schemaVersion: MCP_SCHEMA_VERSION,
    generatedAt: nowDate.toISOString(),
    readOnly: true,
    availability,
    dataFreshness,
    accountScope: access.allowAll ? "owner_all" : "scoped_allowlist",
    totalMatched: matched.length,
    returned: entries.length,
    limit,
    offset,
    truncated: offset + entries.length < matched.length,
    entries,
    provenance,
    notes,
  };
}
