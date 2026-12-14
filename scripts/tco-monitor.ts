#!/usr/bin/env node
/**
 * scripts/tco-monitor.ts
 *
 * Read-only TCO workflow inventory, threshold evaluator, and redacted summary
 * formatter backing docs/TCO-AND-CONSOLIDATION.md (#455).
 *
 * Zero cloud resources are provisioned or mutated. All operator-facing text
 * passes through redactTcoText() so Azure/GitHub/Cloudflare billing IDs,
 * credentials, and private STFC account details cannot leak.
 *
 * USAGE
 *   node scripts/tco-monitor.ts --workflows-only
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export const TCO_ALERT_THRESHOLDS = {
  gameStateWarnMb: 100,
  gameStateClearMb: 75,
  actionsCacheWarnBytes: 8_500_000_000,
  actionsCacheReferenceBytes: 10_000_000_000,
  retainedRunsWarnCount: 1_000,
  azureActualSpendWarnUsd: 1,
  azureForecastSpendWarnUsd: 5,
  r2StorageWarnGb: 8,
  r2StorageCapGb: 10,
  r2ClassAOpsWarnMonthly: 800_000,
  r2ClassAOpsCapMonthly: 1_000_000,
} as const;

export interface WorkflowInventoryEntry {
  file: string;
  name: string;
  triggers: string[];
  crons: string[];
  runners: string[];
}

export interface TcoTelemetrySnapshot {
  capturedAt: string;
  repoVisibility: "public" | "private" | "unknown";
  actionsCacheBytes: number | null;
  retainedRunsCount: number | null;
  gameStateSizeMb: number | null;
  azureActualSpendUsd: number | null;
  azureForecastSpendUsd: number | null;
  r2StorageGb: number | null;
  r2ClassAOpsMonthly: number | null;
  notes?: string[];
}

export interface TcoAlert {
  surface: string;
  metric: string;
  observed: string;
  threshold: string;
  severity: "warning";
  remediation: string;
}

export interface TcoAlertEvaluation {
  status: "ok" | "warning";
  alerts: TcoAlert[];
  unknowns: string[];
}

const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AZURE_SUBSCRIPTION_PATH_RE = /(\/subscriptions\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CLOUDFLARE_R2_ENDPOINT_RE =
  /(https?:\/\/)[A-Za-z0-9-]+(\.(?:[A-Za-z0-9-]+\.)?r2\.cloudflarestorage\.com\b)/gi;
const SENSITIVE_FIELD_PATTERNS = [
  "authorization",
  "subscription[_-]?id",
  "tenant[_-]?id",
  "client[_-]?id",
  "billing[_-]?(?:account|profile)[_-]?id",
  "invoice[_-]?id",
  "cloudflare[_-]?account[_-]?id",
  "account[_-]?id",
  "alliance[_-]?id",
  "player[_-]?id",
  "stfc[_-]?account",
  "balance",
  "AZURE_(?:CLIENT|MIGRATION_CLIENT|SUBSCRIPTION|TENANT)_ID",
  "AZURE_TOKEN_(?:BLOB|CONTAINER|STORAGE_ACCOUNT)",
  "AZURE_STORAGE_ACCOUNT",
  "AccountKey",
  "AZURE_CLIENT_SECRET",
  "AZURE_STATIC_WEB_APPS_API_TOKEN",
  "AUTO_MERGE_APP_CLIENT_ID",
  "AUTO_MERGE_APP_PRIVATE_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_R2_ACCESS_KEY_ID",
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
  "PWA_TOKEN_API_KEY",
  "PWA_BROWSER_KEY",
  "STFC_PWA_BACKEND_KEY",
  "PWA_GITHUB_DISPATCH_TOKEN",
  "GH_DISPATCH_TOKEN",
  "DISCORD_BOT_TOKEN",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "STFC_ACCOUNTS",
  "STFC_ACCOUNT_REFRESH(?:_[A-Z0-9]+)?",
  "STFC_PASSWORD",
  "STFC_R2_ACCESS_KEY_ID",
  "STFC_R2_ENDPOINT",
  "STFC_R2_SECRET_ACCESS_KEY",
  "STFC_REFRESH_PAT",
  "STFC_TOKEN_STORAGE_(?:ACCOUNT|CONTAINER)",
  "(?:access|refresh|id|session|player)_?token",
  "api[_-]?key",
  "client[_-]?secret",
  "private[_-]?key",
] as const;
const SENSITIVE_FIELD_RE = new RegExp(
  `(["']?\\b(?:${SENSITIVE_FIELD_PATTERNS.join("|")})\\b["']?[ \\t]*[:=][ \\t]*)`,
  "gi",
);
const STRUCTURED_FIELD_RE =
  /\b(?:STFC_ACCOUNTS|STFC_ACCOUNT_REFRESH(?:_[A-Z0-9]+)?)\b/i;
const STORAGE_SAS_RE = /(\b(?:SharedAccessSignature|sig)\s*=\s*)([^;\s&"']+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function lineEnd(input: string, start: number): number {
  const newline = input.indexOf("\n", start);
  return newline === -1
    ? input.length
    : newline > start && input[newline - 1] === "\r"
      ? newline - 1
      : newline;
}

type QuotedScalarState = "none" | "closed" | "unclosed";

function yamlNodePropertyEnd(
  input: string,
  start: number,
  end = input.length,
): number | null {
  const marker = input[start];
  if (marker !== "&" && marker !== "!") return null;

  let index = start + 1;
  if (marker === "!" && input[index] === "<") {
    index++;
    while (index < end && input[index] !== ">") index++;
    return index < end ? index + 1 : end;
  }
  if (marker === "!" && /["'[{&!]/.test(input[index] ?? "")) return index;

  while (index < end && !/[\s,\[\]{}]/.test(input[index] ?? "")) index++;
  return index === start + 1 && marker === "&" ? null : index;
}

function skipYamlWhitespaceAndProperties(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const whitespace = /^\s+/.exec(input.slice(index))?.[0].length ?? 0;
    if (whitespace > 0) {
      index += whitespace;
      continue;
    }
    const propertyEnd = yamlNodePropertyEnd(input, index);
    if (propertyEnd === null || propertyEnd === index) break;
    index = propertyEnd;
  }
  return index;
}

function quotedScalarState(value: string): QuotedScalarState {
  const valueStart = skipYamlWhitespaceAndProperties(value, 0);
  const quote = value[valueStart];
  if (quote !== "'" && quote !== '"') return "none";
  for (let index = valueStart + 1; index < value.length; index++) {
    if (quote === "'" && value[index] === "'" && value[index + 1] === "'") {
      index++;
    } else if (quote === '"' && value[index] === "\\" && index + 1 < value.length) {
      index++;
    } else if (value[index] === quote) {
      return "closed";
    }
  }
  return "unclosed";
}

function findQuotedSensitiveValueEnd(input: string, start: number, header: string): number {
  const quoteStart = start + skipYamlWhitespaceAndProperties(header, 0);
  const quote = input[quoteStart];
  if (quote !== "'" && quote !== '"') return input.length;

  for (let index = quoteStart + 1; index < input.length; index++) {
    if (quote === "'" && input[index] === "'" && input[index + 1] === "'") {
      index++;
    } else if (quote === '"' && input[index] === "\\" && index + 1 < input.length) {
      index++;
    } else if (input[index] === quote) {
      return index + 1;
    }
  }
  return input.length;
}

function findOuterQuotedStructuredValueEnd(
  input: string,
  start: number,
  field: string,
): number | null {
  if (!STRUCTURED_FIELD_RE.test(field)) return null;

  const quoteStart = skipYamlWhitespaceAndProperties(input, start);
  const quote = input[quoteStart];
  if (quote !== "'" && quote !== '"') return null;

  const collectionStart = skipYamlWhitespaceAndProperties(input, quoteStart + 1);
  const opening = input[collectionStart];
  if (opening !== "[" && opening !== "{") return null;

  const balancedEnd = findBalancedSensitiveValueEnd(input, collectionStart);
  if (balancedEnd === null) return input.length;

  const outerQuoteStart = skipYamlWhitespaceAndProperties(input, balancedEnd);
  if (input[outerQuoteStart] !== quote) return input.length;
  return lineEnd(input, outerQuoteStart + 1);
}

function findSensitiveBlockEnd(
  input: string,
  start: number,
  field: string,
  mode: "block" | "plain",
): number | null {
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  const fieldStart = start - field.length;
  const fieldPrefix = input.slice(lineStart, fieldStart);
  const sequencePrefix = /^[ \t]*-[ \t]+/.exec(fieldPrefix)?.[0];
  const baseIndent =
    sequencePrefix !== undefined
      ? sequencePrefix.length
      : (/^[ \t]*/.exec(fieldPrefix)?.[0].length ?? 0);
  const headerEnd = input.indexOf("\n", start);
  if (headerEnd === -1) return null;

  let nextLine = headerEnd + 1;
  let lastConsumedEnd = lineEnd(input, start);
  if (mode === "plain") {
    const swallowedHeaderEnd = findBalancedValueClosingLineEnd(input, start);
    if (swallowedHeaderEnd > lastConsumedEnd) return swallowedHeaderEnd;
  }

  while (nextLine < input.length) {
    const nextNewline = input.indexOf("\n", nextLine);
    const content = input.slice(nextLine, nextNewline === -1 ? input.length : nextNewline);
    const indent = /^[ \t]*/.exec(content)?.[0].length ?? 0;
    const trimmed = content.trim();
    if (trimmed.length > 0) {
      const indentedContinuation = indent > baseIndent;
      const fieldLevelComment =
        indent <= baseIndent && /^#/.test(content.slice(indent));
      const sequenceAtFieldIndent =
        STRUCTURED_FIELD_RE.test(field) &&
        indent === baseIndent &&
        /^-\s+/.test(content.slice(indent));

      if (mode === "plain") {
        if (!indentedContinuation) {
          return lastConsumedEnd;
        }
        lastConsumedEnd = lineEnd(input, nextLine);
      } else if (!fieldLevelComment) {
        if (!indentedContinuation && !sequenceAtFieldIndent) {
          return lastConsumedEnd;
        }
        lastConsumedEnd = lineEnd(input, nextLine);
      }
    }
    if (nextNewline === -1) {
      return lastConsumedEnd;
    }
    nextLine = nextNewline + 1;
  }
  return lastConsumedEnd;
}

function findBalancedSensitiveValueEnd(input: string, start: number): number | null {
  const valueStart = skipYamlWhitespaceAndProperties(input, start);
  const opening = input[valueStart];
  if (opening !== "{" && opening !== "[") return null;

  const frames: Array<{
    closer: string;
    kind: "map" | "sequence";
    expects: "key" | "value";
  }> = [
    {
      closer: opening === "{" ? "}" : "]",
      kind: opening === "{" ? "map" : "sequence",
      expects: opening === "{" ? "key" : "value",
    },
  ];
  let quote: "'" | '"' | null = null;
  let yamlComment = false;
  let scalarStart = true;
  for (let index = valueStart + 1; index < input.length; index++) {
    const char = input[index];
    if (yamlComment) {
      if (char === "\n") yamlComment = false;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && char === "\\") {
        index++;
      } else if (char === quote) {
        if (quote === "'" && input[index + 1] === "'") {
          index++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    const frame = frames.at(-1);
    if ((char === "'" || char === '"') && scalarStart) {
      quote = char;
      scalarStart = false;
    } else if (scalarStart && (char === "&" || char === "!")) {
      const propertyEnd = yamlNodePropertyEnd(input, index);
      if (propertyEnd !== null) index = propertyEnd - 1;
    } else if (
      char === "#" &&
      (index === valueStart || /\s/.test(input[index - 1] ?? ""))
    ) {
      yamlComment = true;
    } else if (char === "{") {
      frames.push({ closer: "}", kind: "map", expects: "key" });
      scalarStart = true;
    } else if (char === "[") {
      frames.push({ closer: "]", kind: "sequence", expects: "value" });
      scalarStart = true;
    } else if (char === frame?.closer) {
      frames.pop();
      if (frames.length === 0) {
        return index + 1;
      }
      scalarStart = false;
    } else if (char === ",") {
      if (frame !== undefined) {
        frame.expects = frame.kind === "map" ? "key" : "value";
      }
      scalarStart = true;
    } else if (
      char === ":" &&
      frame !== undefined &&
      (frame.kind === "sequence" ||
        (frame.kind === "map" && frame.expects === "key")) &&
      isMappingSeparator(input, index)
    ) {
      frame.expects = "value";
      scalarStart = true;
    } else if (char !== undefined && !/\s/.test(char)) {
      scalarStart = false;
    }
  }

  return input.length;
}

function isMappingSeparator(input: string, colon: number): boolean {
  const next = input[colon + 1];
  return (
    next === undefined ||
    /\s/.test(next) ||
    "\"'[{&!#,.]}".includes(next)
  );
}

function findBalancedValueClosingLineEnd(
  input: string,
  balancedValueEnd: number,
): number {
  const matcher = new RegExp(SENSITIVE_FIELD_RE.source, SENSITIVE_FIELD_RE.flags);
  let scanStart = balancedValueEnd;
  let closingLineEnd = lineEnd(input, balancedValueEnd);
  let valueEnd = closingLineEnd;

  while (scanStart < input.length) {
    matcher.lastIndex = scanStart;
    const match = matcher.exec(input);
    if (match === null || match.index >= closingLineEnd) break;
    const nestedValueStart = match.index + match[0].length;
    const nestedBalancedEnd = STRUCTURED_FIELD_RE.test(match[0])
      ? findBalancedSensitiveValueEnd(input, nestedValueStart)
      : null;
    if (nestedBalancedEnd !== null) {
      scanStart = nestedBalancedEnd;
      closingLineEnd = lineEnd(input, scanStart);
      valueEnd = Math.max(valueEnd, closingLineEnd);
      continue;
    }

    valueEnd = Math.max(
      valueEnd,
      findSensitiveValueEnd(input, nestedValueStart, match[0]),
    );
    scanStart = nestedValueStart;
  }

  return valueEnd;
}

function findSensitiveValueEnd(input: string, start: number, field: string): number {
  const end = lineEnd(input, start);
  const header = input.slice(start, end);
  const outerQuotedStructuredEnd = findOuterQuotedStructuredValueEnd(
    input,
    start,
    field,
  );
  if (outerQuotedStructuredEnd !== null) return outerQuotedStructuredEnd;

  const balancedEnd = STRUCTURED_FIELD_RE.test(field)
    ? findBalancedSensitiveValueEnd(input, start)
    : null;
  if (balancedEnd !== null) {
    return findBalancedValueClosingLineEnd(input, balancedEnd);
  }

  const isEmptyOrComment = /^(?:#.*)?$/.test(header.trim());
  const isBlock = /^[|>](?:(?:[1-9][+-]?)|(?:[+-][1-9]?))?[ \t]*(?:#.*)?$/.test(
    header.trim(),
  );
  const quoteState = quotedScalarState(header);
  if (/^\[REDACTED(?:-[A-Z]+)?\]$/.test(header.trim())) {
    return end;
  }
  if (quoteState !== "none") {
    return findBalancedValueClosingLineEnd(
      input,
      findQuotedSensitiveValueEnd(input, start, header),
    );
  }
  const blockEnd = findSensitiveBlockEnd(
    input,
    start,
    field,
    isBlock || isEmptyOrComment ? "block" : "plain",
  );
  return blockEnd ?? end;
}

function redactPemBlocks(input: string): string {
  const matcher = /-----BEGIN ([A-Z0-9][A-Z0-9 ]*)-----/g;
  let output = "";
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = matcher.exec(input)) !== null) {
    const label = match[1] ?? "";
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const endMatcher = new RegExp(`-----END ${escapedLabel}-----`, "g");
    endMatcher.lastIndex = match.index + match[0].length;
    const endMatch = endMatcher.exec(input);
    const blockEnd = endMatch
      ? endMatch.index + endMatch[0].length
      : input.length;
    output += input.slice(cursor, match.index);
    output += "[REDACTED-PEM]";
    cursor = blockEnd;
    matcher.lastIndex = blockEnd;
  }

  return output + input.slice(cursor);
}

function redactSensitiveFields(input: string): string {
  const matcher = new RegExp(SENSITIVE_FIELD_RE.source, SENSITIVE_FIELD_RE.flags);
  let cursor = 0;
  let output = "";
  let match: RegExpExecArray | null;

  while ((match = matcher.exec(input)) !== null) {
    const valueStart = match.index + match[0].length;
    const valueEnd = Math.max(
      findSensitiveValueEnd(input, valueStart, match[0]),
      findBalancedValueClosingLineEnd(input, valueStart),
    );
    output += input.slice(cursor, valueStart);
    output += "[REDACTED]";
    cursor = valueEnd;
    matcher.lastIndex = valueEnd;
  }

  return output + input.slice(cursor);
}

export function redactTcoText(input: string): string {
  return redactSensitiveFields(redactPemBlocks(input)
    .replace(JWT_RE, "[REDACTED-JWT]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED-TOKEN]")
    .replace(AZURE_SUBSCRIPTION_PATH_RE, "$1[REDACTED-SUBSCRIPTION]")
    .replace(CLOUDFLARE_R2_ENDPOINT_RE, "$1[REDACTED-ACCOUNT-ID]$2"))
    .replace(STORAGE_SAS_RE, "$1[REDACTED]")
    .replace(EMAIL_RE, "[REDACTED-EMAIL]");
}

function extractTriggers(onBlock: unknown): { triggers: string[]; crons: string[] } {
  if (typeof onBlock === "string") {
    return { triggers: [onBlock], crons: [] };
  }
  if (Array.isArray(onBlock)) {
    return {
      triggers: onBlock.filter((item): item is string => typeof item === "string").sort(),
      crons: [],
    };
  }
  if (onBlock && typeof onBlock === "object") {
    const record = onBlock as Record<string, unknown>;
    const triggers = Object.keys(record).sort();
    const crons: string[] = [];
    const schedule = record.schedule;
    if (Array.isArray(schedule)) {
      for (const entry of schedule) {
        if (entry && typeof entry === "object" && typeof (entry as { cron?: unknown }).cron === "string") {
          crons.push((entry as { cron: string }).cron);
        }
      }
    }
    return { triggers, crons };
  }
  return { triggers: [], crons: [] };
}

function extractRunners(jobsBlock: unknown): string[] {
  if (!jobsBlock || typeof jobsBlock !== "object") return [];
  const runners = new Set<string>();
  for (const job of Object.values(jobsBlock as Record<string, unknown>)) {
    if (!job || typeof job !== "object") continue;
    const runsOn = (job as { "runs-on"?: unknown })["runs-on"];
    if (typeof runsOn === "string") {
      runners.add(runsOn);
    } else if (Array.isArray(runsOn)) {
      for (const label of runsOn) {
        if (typeof label === "string") runners.add(label);
      }
    }
  }
  return [...runners].sort();
}

export function collectWorkflowInventory(workflowsDir: string): WorkflowInventoryEntry[] {
  const entries = readdirSync(workflowsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  return entries.map((file) => {
    const raw = readFileSync(path.join(workflowsDir, file), "utf8").replace(/\r\n/g, "\n");
    const parsed = parseYaml(raw) as Record<string, unknown> | null;
    const name = typeof parsed?.name === "string" ? parsed.name : file;
    const { triggers, crons } = extractTriggers(parsed?.on);
    const runners = extractRunners(parsed?.jobs);
    return { file, name, triggers, crons, runners };
  });
}

function formatGb(bytes: number): string {
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function evaluateTcoAlerts(snapshot: TcoTelemetrySnapshot): TcoAlertEvaluation {
  const alerts: TcoAlert[] = [];
  const unknowns: string[] = [];

  if (snapshot.repoVisibility === "unknown") {
    unknowns.push("GitHub repository visibility (public vs private Actions billing tier)");
  }

  if (snapshot.actionsCacheBytes === null) {
    unknowns.push("GitHub Actions active cache usage");
  } else if (snapshot.actionsCacheBytes >= TCO_ALERT_THRESHOLDS.actionsCacheWarnBytes) {
    alerts.push({
      surface: "GitHub Actions cache",
      metric: "active_caches_size_in_bytes",
      observed: formatGb(snapshot.actionsCacheBytes),
      threshold: formatGb(TCO_ALERT_THRESHOLDS.actionsCacheWarnBytes),
      severity: "warning",
      remediation:
        "Verify the repository's effective cache allowance, eviction policy, and billing treatment. If cleanup is warranted, request owner approval before pruning only stale branch caches with `gh cache delete`.",
    });
  }

  if (snapshot.retainedRunsCount === null) {
    unknowns.push("GitHub Actions retained workflow run count");
  } else if (snapshot.retainedRunsCount >= TCO_ALERT_THRESHOLDS.retainedRunsWarnCount) {
    alerts.push({
      surface: "GitHub Actions run history",
      metric: "retained_workflow_runs",
      observed: String(snapshot.retainedRunsCount),
      threshold: String(TCO_ALERT_THRESHOLDS.retainedRunsWarnCount),
      severity: "warning",
      remediation: "Dispatch cleanup-old-runs.yml with older_than_days=7.",
    });
  }

  if (snapshot.gameStateSizeMb === null) {
    unknowns.push("automation-state data/discord/game-state size");
  } else if (snapshot.gameStateSizeMb >= TCO_ALERT_THRESHOLDS.gameStateWarnMb) {
    alerts.push({
      surface: "automation-state Git tree",
      metric: "data/discord/game-state",
      observed: `${snapshot.gameStateSizeMb} MB`,
      threshold: `${TCO_ALERT_THRESHOLDS.gameStateWarnMb} MB`,
      severity: "warning",
      remediation: "Archive older game-state captures to R2 (#164) until size drops below 75 MB.",
    });
  }

  if (snapshot.azureActualSpendUsd === null) {
    unknowns.push("Azure monthly actual spend (Cost Management read access not connected)");
  } else if (snapshot.azureActualSpendUsd >= TCO_ALERT_THRESHOLDS.azureActualSpendWarnUsd) {
    alerts.push({
      surface: "Azure subscription",
      metric: "monthly_actual_spend_usd",
      observed: `$${snapshot.azureActualSpendUsd.toFixed(2)}`,
      threshold: `$${TCO_ALERT_THRESHOLDS.azureActualSpendWarnUsd.toFixed(2)}`,
      severity: "warning",
      remediation:
        "Keep token services unprovisioned; if hosted, verify SWA Free SKU, absence of ACR Basic, and a browser-relay policy that preserves the full 10-minute OTP session before scale-to-zero.",
    });
  }

  if (snapshot.azureForecastSpendUsd === null) {
    unknowns.push("Azure monthly forecasted spend (Cost Management read access not connected)");
  } else if (snapshot.azureForecastSpendUsd >= TCO_ALERT_THRESHOLDS.azureForecastSpendWarnUsd) {
    alerts.push({
      surface: "Azure subscription",
      metric: "monthly_forecast_spend_usd",
      observed: `$${snapshot.azureForecastSpendUsd.toFixed(2)}`,
      threshold: `$${TCO_ALERT_THRESHOLDS.azureForecastSpendWarnUsd.toFixed(2)}`,
      severity: "warning",
      remediation: "Inspect Azure Cost Management budget breakdown for unexpected always-on compute.",
    });
  }

  if (snapshot.r2StorageGb === null) {
    unknowns.push("Cloudflare R2 stfc-game-state bucket storage (R2 analytics read access not connected)");
  } else if (snapshot.r2StorageGb >= TCO_ALERT_THRESHOLDS.r2StorageWarnGb) {
    alerts.push({
      surface: "Cloudflare R2",
      metric: "stfc-game-state storage",
      observed: `${snapshot.r2StorageGb.toFixed(2)} GB`,
      threshold: `${TCO_ALERT_THRESHOLDS.r2StorageWarnGb} GB`,
      severity: "warning",
      remediation: "Configure a free R2 lifecycle expiration rule (90–180 days) before crossing 10 GB.",
    });
  }

  if (snapshot.r2ClassAOpsMonthly === null) {
    unknowns.push("Cloudflare R2 monthly Class A operations (R2 analytics read access not connected)");
  } else if (snapshot.r2ClassAOpsMonthly >= TCO_ALERT_THRESHOLDS.r2ClassAOpsWarnMonthly) {
    alerts.push({
      surface: "Cloudflare R2",
      metric: "monthly_class_a_ops",
      observed: String(snapshot.r2ClassAOpsMonthly),
      threshold: String(TCO_ALERT_THRESHOLDS.r2ClassAOpsWarnMonthly),
      severity: "warning",
      remediation: "Audit /game-state upload volume before crossing the 1,000,000 free Class A ops/mo cap.",
    });
  }

  return {
    status: alerts.length > 0 ? "warning" : "ok",
    alerts,
    unknowns,
  };
}

export function formatRedactedTcoSummary(
  snapshot: TcoTelemetrySnapshot,
  evaluation: TcoAlertEvaluation,
): string {
  const lines: string[] = [
    "## TCO & Storage Monitoring Summary",
    "",
    `- **Captured at:** ${snapshot.capturedAt}`,
    `- **Repository visibility:** ${snapshot.repoVisibility}`,
    `- **Overall status:** ${evaluation.status === "ok" ? "OK (no configured warning thresholds reached)" : `WARNING (${evaluation.alerts.length} threshold(s) reached)`}`,
    `- **Actions cache:** ${snapshot.actionsCacheBytes === null ? "usage unknown" : `${formatGb(snapshot.actionsCacheBytes)} measured`}; configured warning threshold ${formatGb(TCO_ALERT_THRESHOLDS.actionsCacheWarnBytes)}; ${formatGb(TCO_ALERT_THRESHOLDS.actionsCacheReferenceBytes)} local reference threshold; effective cache allowance, eviction policy, and billing treatment unknown`,
    `- **Retained workflow runs:** ${snapshot.retainedRunsCount === null ? "unknown" : String(snapshot.retainedRunsCount)}`,
    `- **automation-state game-state:** ${snapshot.gameStateSizeMb === null ? "unknown" : `${snapshot.gameStateSizeMb} MB / ${TCO_ALERT_THRESHOLDS.gameStateWarnMb} MB`}`,
  ];

  if (evaluation.alerts.length > 0) {
    lines.push("", "### Active alerts", "");
    for (const alert of evaluation.alerts) {
      lines.push(
        `- **${alert.surface}** (\`${alert.metric}\`): observed \`${alert.observed}\` >= \`${alert.threshold}\` — ${alert.remediation}`,
      );
    }
  }

  if (evaluation.unknowns.length > 0) {
    lines.push("", "### Unmeasured unknowns (not guessed)", "");
    for (const unknown of evaluation.unknowns) {
      lines.push(`- ${unknown}`);
    }
  }

  if (snapshot.notes && snapshot.notes.length > 0) {
    lines.push("", "### Notes", "");
    for (const note of snapshot.notes) {
      lines.push(`- ${redactTcoText(note)}`);
    }
  }

  return lines
    .map((line) => redactTcoText(line))
    .join("\n");
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const workflowsDir = path.join(repoRoot, ".github", "workflows");
  const inventory = collectWorkflowInventory(workflowsDir);
  const scheduled = inventory.filter((wf) => wf.crons.length > 0);
  const lines = [
    `Active workflows: ${inventory.length} (${scheduled.length} scheduled)`,
    ...inventory.map(
      (wf) =>
        `- ${wf.file}: triggers=[${wf.triggers.join(", ")}]${wf.crons.length > 0 ? ` crons=[${wf.crons.join("; ")}]` : ""}`,
    ),
  ];
  process.stdout.write(`${redactTcoText(lines.join("\n"))}\n`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
