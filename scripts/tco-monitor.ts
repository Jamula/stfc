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
  actionsCacheCapBytes: 10_000_000_000,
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

const AUTH_HEADER_RE =
  /(authorization["']?\s*[:=]\s*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=\r?\n|$))|'(?:''|\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=\r?\n|$))|(?:(?:Bearer|Basic|Token)\s+)?[^\s'",}]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AZURE_SUBSCRIPTION_PATH_RE = /(\/subscriptions\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CLOUDFLARE_R2_ENDPOINT_RE =
  /(https?:\/\/)[A-Za-z0-9-]+(\.(?:[A-Za-z0-9-]+\.)?r2\.cloudflarestorage\.com\b)/gi;
const SENSITIVE_FIELD_PATTERNS = [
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
const SENSITIVE_FIELD_AT_START_RE = new RegExp(
  `["']?\\b(?:${SENSITIVE_FIELD_PATTERNS.join("|")})\\b["']?[ \\t]*[:=][ \\t]*`,
  "iy",
);
const STRUCTURED_FIELD_RE =
  /\b(?:STFC_ACCOUNTS|STFC_ACCOUNT_REFRESH(?:_[A-Z0-9]+)?)\b/i;
const IDENTIFIER_FIELD_RE =
  /\b(?:subscription[_-]?id|tenant[_-]?id|client[_-]?id|billing[_-]?(?:account|profile)[_-]?id|invoice[_-]?id|cloudflare[_-]?account[_-]?id|account[_-]?id|alliance[_-]?id|player[_-]?id|stfc[_-]?account|balance|AZURE_(?:CLIENT|MIGRATION_CLIENT|SUBSCRIPTION|TENANT)_ID|AZURE_TOKEN_(?:BLOB|CONTAINER|STORAGE_ACCOUNT))\b/i;
const STORAGE_SAS_RE = /(\b(?:SharedAccessSignature|sig)\s*=\s*)([^;\s&"']+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const REDACTION_MARKERS = ["[REDACTED]", "[REDACTED-PEM]"] as const;

function lineEnd(input: string, start: number): number {
  const newline = input.indexOf("\n", start);
  return newline === -1
    ? input.length
    : newline > start && input[newline - 1] === "\r"
      ? newline - 1
      : newline;
}

function findQuotedValueEnd(input: string, start: number): number {
  const first = input[start];
  const end = lineEnd(input, start);
  for (let index = start + 1; index < end; index++) {
    if (first === "'" && input[index] === "'" && input[index + 1] === "'") {
      index++;
    } else if (input[index] === "\\") {
      if (index + 1 < end) {
        index++;
      }
    } else if (input[index] === first) {
      return index + 1;
    }
  }
  return end;
}

function findFlowCollectionEnd(input: string, start: number): number {
  const expectedClosers = [input[start] === "[" ? "]" : "}"];
  let quote: "'" | '"' | null = null;
  for (let index = start + 1; index < input.length; index++) {
    const char = input[index];
    if (quote) {
      if (quote === "'" && char === "'" && input[index + 1] === "'") {
        index++;
      } else if (char === "\\") {
        index++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "[" || char === "{") {
      expectedClosers.push(char === "[" ? "]" : "}");
    } else if (char === expectedClosers.at(-1)) {
      expectedClosers.pop();
      if (expectedClosers.length === 0) return index + 1;
    }
  }
  return input.length;
}

function findIndentedBlockEnd(input: string, start: number): number {
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  const baseIndent = /^[ \t]*/.exec(input.slice(lineStart, start))?.[0].length ?? 0;
  const headerEnd = input.indexOf("\n", start);
  let nextLine = headerEnd === -1 ? input.length : headerEnd + 1;

  while (nextLine < input.length) {
    const nextNewline = input.indexOf("\n", nextLine);
    const content = input.slice(nextLine, nextNewline === -1 ? input.length : nextNewline);
    if (content.trim().length > 0) {
      const indent = /^[ \t]*/.exec(content)?.[0].length ?? 0;
      if (indent <= baseIndent) {
        const separatorLength =
          input.slice(Math.max(0, nextLine - 2), nextLine) === "\r\n" ? 2 : 1;
        return nextLine - separatorLength;
      }
    }
    if (nextNewline === -1) return input.length;
    nextLine = nextNewline + 1;
  }
  return input.length;
}

function findCredentialScalarEnd(input: string, start: number): number {
  const end = lineEnd(input, start);
  for (let index = start; index < end; index++) {
    if (!/[ \t;&]/.test(input[index] ?? "")) continue;
    let nextField = index;
    while (nextField < end && /[ \t;&]/.test(input[nextField] ?? "")) nextField++;
    SENSITIVE_FIELD_AT_START_RE.lastIndex = nextField;
    if (nextField < end && SENSITIVE_FIELD_AT_START_RE.test(input)) return index;
  }
  return end;
}

function findIdentifierScalarEnd(input: string, start: number): number {
  let end = start;
  const limit = lineEnd(input, start);
  while (end < limit && !/[\s;&,})\]`]/.test(input[end] ?? "")) end++;
  return end;
}

function findSensitiveValueEnd(input: string, start: number, field: string): number {
  for (const marker of REDACTION_MARKERS) {
    if (input.startsWith(marker, start)) return start + marker.length;
  }

  const first = input[start];
  if (first === "'" || first === '"') return findQuotedValueEnd(input, start);

  if (
    /^[|>](?:(?:[1-9][+-]?)|(?:[+-][1-9]?))?[ \t]*(?:#.*)?(?=\r?\n|$)/.test(
      input.slice(start),
    )
  ) {
    return findIndentedBlockEnd(input, start);
  }

  if (STRUCTURED_FIELD_RE.test(field)) {
    if (first === "\r" || first === "\n") return findIndentedBlockEnd(input, start);
    if (first === "[" || first === "{") return findFlowCollectionEnd(input, start);
  }

  if (IDENTIFIER_FIELD_RE.test(field)) return findIdentifierScalarEnd(input, start);
  return findCredentialScalarEnd(input, start);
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
    const valueEnd = findSensitiveValueEnd(input, valueStart, match[0]);
    output += input.slice(cursor, valueStart);
    output += "[REDACTED]";
    cursor = valueEnd;
    matcher.lastIndex = valueEnd;
  }

  return output + input.slice(cursor);
}

export function redactTcoText(input: string): string {
  return redactSensitiveFields(redactPemBlocks(input)
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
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
      remediation: "Prune stale branch caches with `gh cache delete` before hitting the 10 GB LRU cap.",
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
    `- **Overall status:** ${evaluation.status === "ok" ? "OK (within configured caps)" : `WARNING (${evaluation.alerts.length} threshold(s) reached)`}`,
    `- **Actions cache:** ${snapshot.actionsCacheBytes === null ? "unknown" : `${formatGb(snapshot.actionsCacheBytes)} / ${formatGb(TCO_ALERT_THRESHOLDS.actionsCacheCapBytes)}`}`,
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

  return redactTcoText(lines.join("\n"));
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
