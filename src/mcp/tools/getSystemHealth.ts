/**
 * Read-only MCP tool: `get_system_health`
 *
 * Reports timestamped health for:
 *   1. redeem       (redeem workflow runs, docs/redeem-history.md, data/redeem-degraded-state.json)
 *   2. discord      (config/discord-allowlist.json, cursors, digests, discord-monitor runs)
 *   3. dashboard    (swa-deploy workflow runs / dashboard deployment status)
 *   4. tokenSource  (refresh-token runs / token-source metadata — NEVER reads bearer tokens)
 *
 * Truthfulness invariant:
 *   Where live telemetry or upstream artifacts are missing or inaccessible,
 *   returns `unknown`, `unavailable`, `stale`, or `skipped` — NEVER inferred
 *   `healthy`.
 */

import { z } from "zod";
import {
  DiscordAllowlistSchema,
  IngestionCursorMapSchema,
} from "../../discord/schemas.ts";
import { formatPromoScanStatus } from "../../discord/scanStatus.ts";
import type { McpDataSource, WorkflowRunSnapshot } from "../dataSource.ts";
import { parseDailyDigestStateBlock, type DailyDigestState } from "../digest.ts";
import {
  MCP_SCHEMA_VERSION,
  type HealthStatus,
  type McpToolDescriptor,
  type ProvenanceRef,
  type SubsystemHealth,
  type SystemHealthResult,
} from "../types.ts";
import { parseRedeemHistoryMarkdown } from "./getRedeemHistory.ts";

const DEFAULT_THRESHOLDS_HOURS = {
  redeem: 24,
  discord: 12,
  dashboard: 168, // 7 days for infrequent deploys
  tokenSource: 24,
} as const;

export const GetSystemHealthInputSchema = z
  .object({
    staleThresholdsHours: z
      .object({
        redeem: z.number().positive().max(720).optional(),
        discord: z.number().positive().max(720).optional(),
        dashboard: z.number().positive().max(2160).optional(),
        tokenSource: z.number().positive().max(720).optional(),
      })
      .strict()
      .optional(),
    includeSubsystemDetails: z.boolean().optional(),
  })
  .strict();

export type GetSystemHealthInput = z.infer<typeof GetSystemHealthInputSchema>;

export const GET_SYSTEM_HEALTH_DESCRIPTOR: McpToolDescriptor = {
  name: "get_system_health",
  description:
    "Read-only system health snapshot across STFC redeem automation, Discord promo monitor, SWA dashboard deployment, and token-source health. Explicitly reports stale, unknown, skipped, degraded, and unavailable states with source provenance.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      staleThresholdsHours: {
        type: "object",
        additionalProperties: false,
        description: "Optional staleness thresholds in hours per subsystem.",
        properties: {
          redeem: { type: "number", minimum: 0.1, maximum: 720 },
          discord: { type: "number", minimum: 0.1, maximum: 720 },
          dashboard: { type: "number", minimum: 0.1, maximum: 2160 },
          tokenSource: { type: "number", minimum: 0.1, maximum: 720 },
        },
      },
      includeSubsystemDetails: {
        type: "boolean",
        description: "Include per-subsystem redacted diagnostic signals (default true).",
      },
    },
  },
  annotations: {
    title: "Get STFC System Health",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

function computeAgeSeconds(observedAt: string | null, nowMs: number): number | null {
  if (!observedAt) return null;
  const ts = Date.parse(observedAt);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((nowMs - ts) / 1000));
}

function parseDegradedGiftSummary(raw: string, nowMs: number): {
  valid: boolean;
  degradedAccountCount: number;
  degradedGiftCount: number;
  activeBackoffCount: number;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
    }
    const obj = parsed as { version?: unknown; accounts?: unknown };
    if (
      (obj.version !== 1 && obj.version !== 2 && obj.version !== 3) ||
      !obj.accounts ||
      typeof obj.accounts !== "object" ||
      Array.isArray(obj.accounts)
    ) {
      return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
    }
    const accounts = obj.accounts as Record<string, unknown>;
    let degradedAccountCount = 0;
    let degradedGiftCount = 0;
    let activeBackoffCount = 0;
    for (const entry of Object.values(accounts)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
      }
      const gifts = Object.entries(entry as Record<string, unknown>);
      if (gifts.length > 0) degradedAccountCount += 1;
      for (const [, gift] of gifts) {
        if (obj.version === 1) {
          if (typeof gift !== "number" || !Number.isInteger(gift) || gift < 1) {
            return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
          }
          degradedGiftCount += 1;
          continue;
        }

        if (!gift || typeof gift !== "object" || Array.isArray(gift)) {
          return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
        }
        const giftState = gift as Record<string, unknown>;
        if (
          typeof giftState.streak !== "number" ||
          !Number.isInteger(giftState.streak) ||
          giftState.streak < 1 ||
          typeof giftState.title !== "string" ||
          (giftState.legacy !== undefined && giftState.legacy !== true) ||
          (giftState.nextAttemptAt !== undefined &&
            (typeof giftState.nextAttemptAt !== "string" ||
              !Number.isFinite(Date.parse(giftState.nextAttemptAt))))
        ) {
          return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
        }
        degradedGiftCount += 1;
        if (
          typeof giftState.nextAttemptAt === "string" &&
          Date.parse(giftState.nextAttemptAt) > nowMs
        ) {
          activeBackoffCount += 1;
        }
      }
    }
    return { valid: true, degradedAccountCount, degradedGiftCount, activeBackoffCount };
  } catch {
    return { valid: false, degradedAccountCount: 0, degradedGiftCount: 0, activeBackoffCount: 0 };
  }
}

function latestTimestamp(candidates: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const c of candidates) {
    if (!c) continue;
    const ms = Date.parse(c);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = new Date(ms).toISOString();
    }
  }
  return best;
}

function isRunFailed(run: WorkflowRunSnapshot | undefined): boolean {
  if (!run) return false;
  if (run.conclusion === "failure" || run.conclusion === "cancelled" || run.conclusion === "timed_out") {
    return true;
  }
  if (run.businessResult && run.businessResult.infra_errors.length > 0) {
    return true;
  }
  return false;
}

function computeOverallStatus(
  subsystems: SystemHealthResult["subsystems"],
): SystemHealthResult["overallStatus"] {
  const statuses: HealthStatus[] = [
    subsystems.redeem.status,
    subsystems.discord.status,
    subsystems.dashboard.status,
    subsystems.tokenSource.status,
  ];
  if (statuses.includes("degraded")) return "degraded";
  if (statuses.includes("unavailable")) return "unavailable";
  if (statuses.includes("stale")) return "stale";
  if (statuses.includes("unknown")) return "unknown";
  // Only report healthy when all non-skipped subsystems are healthy and at least one is healthy.
  return statuses.includes("healthy") ? "healthy" : "unknown";
}

export async function runGetSystemHealth(
  input: GetSystemHealthInput,
  deps: { dataSource: McpDataSource; now: () => Date },
): Promise<SystemHealthResult> {
  const nowDate = deps.now();
  const nowMs = nowDate.getTime();
  const includeDetails = input.includeSubsystemDetails !== false;

  const thresholdsSec = {
    redeem: Math.round((input.staleThresholdsHours?.redeem ?? DEFAULT_THRESHOLDS_HOURS.redeem) * 3600),
    discord: Math.round((input.staleThresholdsHours?.discord ?? DEFAULT_THRESHOLDS_HOURS.discord) * 3600),
    dashboard: Math.round(
      (input.staleThresholdsHours?.dashboard ?? DEFAULT_THRESHOLDS_HOURS.dashboard) * 3600,
    ),
    tokenSource: Math.round(
      (input.staleThresholdsHours?.tokenSource ?? DEFAULT_THRESHOLDS_HOURS.tokenSource) * 3600,
    ),
  };

  const [
    historyFile,
    degradedStateFile,
    redeemRuns,
    allowlistFile,
    cursorsFile,
    digestsDir,
    discordRuns,
    dashboardRuns,
    refreshRuns,
  ] = await Promise.all([
    deps.dataSource.readTextFile("docs/redeem-history.md", "automation-state"),
    deps.dataSource.readTextFile("data/redeem-degraded-state.json", "automation-state"),
    deps.dataSource.listWorkflowRuns("redeem", 5),
    deps.dataSource.readTextFile("config/discord-allowlist.json", "main"),
    deps.dataSource.readTextFile("data/discord/cursors.json", "automation-state"),
    deps.dataSource.listDirectory("data/digests", "automation-state"),
    deps.dataSource.listWorkflowRuns("discord-monitor", 5),
    deps.dataSource.listWorkflowRuns("swa-deploy", 20),
    deps.dataSource.listWorkflowRuns("refresh-token", 5),
  ]);

  const notes: string[] = [];

  // ── 1. Redeem subsystem ────────────────────────────────────────────────────
  const redeemProvenance: ProvenanceRef[] = [
    historyFile.provenance,
    degradedStateFile.provenance,
    redeemRuns.provenance,
  ];
  const parsedHistory =
    historyFile.status === "available" && historyFile.content !== undefined
      ? parseRedeemHistoryMarkdown(historyFile.content)
      : null;
  const degradedSummary =
    degradedStateFile.status === "available" && degradedStateFile.content !== undefined
      ? parseDegradedGiftSummary(degradedStateFile.content, nowMs)
      : null;
  const latestRedeemRun = redeemRuns.runs[0];
  const latestHistoryTs = parsedHistory?.rows[0]?.timestampUtc ?? null;
  const redeemRunObservedAt = latestTimestamp([
    latestRedeemRun?.finishedAt,
    latestRedeemRun?.createdAt,
  ]);
  const redeemRunAgeSec = computeAgeSeconds(redeemRunObservedAt, nowMs);
  const historyAgeSec = computeAgeSeconds(latestHistoryTs, nowMs);
  // Keep workflow evidence age separate from history row age so a recent
  // history entry cannot make an old workflow snapshot appear fresh.
  const redeemObservedAt = redeemRunObservedAt ?? latestHistoryTs;
  const redeemAgeSec = redeemRunObservedAt !== null ? redeemRunAgeSec : historyAgeSec;

  // RunResult v1 exposes aggregate counts only. A successful workflow with no
  // infra errors still permits degraded per-account outcomes, so this must
  // remain false until run-correlated account-health telemetry exists.
  const hasExplicitCleanRedeemOutcome = false;

  let redeemStatus: HealthStatus;
  let redeemSummary: string;
  if (
    historyFile.status === "unavailable" &&
    degradedStateFile.status === "unavailable" &&
    redeemRuns.status === "unavailable"
  ) {
    redeemStatus = "unavailable";
    redeemSummary = "Redeem health sources are unavailable.";
  } else if (degradedSummary && !degradedSummary.valid) {
    redeemStatus = "degraded";
    redeemSummary = "Persistent degraded-gift state file is malformed.";
  } else if (isRunFailed(latestRedeemRun)) {
    redeemStatus = "degraded";
    redeemSummary = `Latest redeem workflow run ended with conclusion "${latestRedeemRun?.conclusion ?? "unknown"}".`;
  } else if (degradedSummary && degradedSummary.degradedGiftCount > 0) {
    redeemStatus = "degraded";
    redeemSummary = `${degradedSummary.degradedGiftCount} gift(s) across ${degradedSummary.degradedAccountCount} account(s) have active transient degradation (${degradedSummary.activeBackoffCount} in backoff).`;
  } else if (redeemObservedAt === null) {
    redeemStatus = "unknown";
    redeemSummary = parsedHistory?.isSeedFile
      ? "Only the frozen main seed redeem-history file is present and no live redeem run telemetry is available."
      : "No timestamped redeem workflow run or claim history evidence is available.";
  } else if (redeemRunAgeSec !== null && redeemRunAgeSec > thresholdsSec.redeem) {
    redeemStatus = "stale";
    redeemSummary = `Latest redeem workflow run is stale (${Math.round(redeemRunAgeSec / 3600)}h old; threshold ${Math.round(thresholdsSec.redeem / 3600)}h).`;
  } else if (redeemRunAgeSec === null && historyAgeSec !== null && historyAgeSec > thresholdsSec.redeem) {
    redeemStatus = "stale";
    redeemSummary = `Latest redeem history entry is stale (${Math.round(historyAgeSec / 3600)}h old; threshold ${Math.round(thresholdsSec.redeem / 3600)}h).`;
  } else if (hasExplicitCleanRedeemOutcome) {
    redeemStatus = "healthy";
    redeemSummary =
      "Latest redeem workflow run succeeded within freshness threshold with explicit clean outcome telemetry and no degraded gifts.";
  } else if (latestRedeemRun && latestRedeemRun.conclusion === "success") {
    redeemStatus = "unknown";
    redeemSummary =
      "Latest redeem workflow run concluded success, but explicit clean per-account outcome telemetry or degraded-gift state is unavailable (exit 0 permits degraded accounts).";
  } else {
    redeemStatus = "unknown";
    redeemSummary =
      "Claim history exists, but live redeem workflow run status is unavailable; overall run health cannot be confirmed.";
  }

  if (parsedHistory?.isSeedFile) {
    notes.push(
      "docs/redeem-history.md is the frozen main seed copy; live history lives on the automation-state branch.",
    );
  }

  const redeem: SubsystemHealth = {
    status: redeemStatus,
    observedAt: redeemObservedAt,
    ageSeconds: redeemAgeSec,
    staleThresholdSeconds: thresholdsSec.redeem,
    summary: redeemSummary,
    provenance: redeemProvenance,
    signals: includeDetails
      ? {
          historyRowsObserved: parsedHistory?.rows.length ?? 0,
          latestHistoryTimestamp: latestHistoryTs,
          isSeedHistory: parsedHistory?.isSeedFile ?? false,
          degradedAccountCount: degradedSummary?.degradedAccountCount ?? null,
          degradedGiftCount: degradedSummary?.degradedGiftCount ?? null,
          activeBackoffCount: degradedSummary?.activeBackoffCount ?? null,
          latestRunConclusion: latestRedeemRun?.conclusion ?? null,
          latestRunStatus: latestRedeemRun?.status ?? null,
          hasExplicitCleanOutcome: hasExplicitCleanRedeemOutcome,
        }
      : {},
  };

  // ── 2. Discord subsystem ───────────────────────────────────────────────────
  const discordProvenance: ProvenanceRef[] = [
    allowlistFile.provenance,
    cursorsFile.provenance,
    digestsDir.provenance,
    discordRuns.provenance,
  ];

  let enabledChannelCount: number | null = null;
  let totalChannelCount: number | null = null;
  let allowlistMalformed = false;
  if (allowlistFile.status === "available" && allowlistFile.content !== undefined) {
    try {
      const parsed = DiscordAllowlistSchema.safeParse(JSON.parse(allowlistFile.content));
      if (parsed.success) {
        totalChannelCount = parsed.data.entries.length;
        enabledChannelCount = parsed.data.entries.filter((e) => e.enabled).length;
      } else {
        allowlistMalformed = true;
      }
    } catch {
      allowlistMalformed = true;
    }
  }

  let latestCursorRunAt: string | null = null;
  let cursorChannelCount = 0;
  let cursorsMalformed = false;
  if (cursorsFile.status === "available" && cursorsFile.content !== undefined) {
    try {
      const parsed = IngestionCursorMapSchema.safeParse(JSON.parse(cursorsFile.content));
      if (parsed.success) {
        const entries = Object.values(parsed.data);
        cursorChannelCount = entries.length;
        latestCursorRunAt = latestTimestamp(entries.map((c) => c.lastRunAt));
      } else {
        cursorsMalformed = true;
      }
    } catch {
      cursorsMalformed = true;
    }
  }

  let latestDigest: DailyDigestState | null = null;
  let latestDigestInvalid = false;
  if (digestsDir.status === "available" && digestsDir.files.length > 0) {
    const newestDigestName = digestsDir.files[digestsDir.files.length - 1]!;
    const digestRead = await deps.dataSource.readTextFile(
      `data/digests/${newestDigestName}`,
      "automation-state",
    );
    discordProvenance.push(digestRead.provenance);
    if (digestRead.status === "available" && digestRead.content !== undefined) {
      const parsedDigest = parseDailyDigestStateBlock(digestRead.content);
      if (parsedDigest.status === "valid") {
        latestDigest = parsedDigest.digest;
      } else {
        latestDigestInvalid = true;
      }
    }
  }

  const latestDiscordRun = discordRuns.runs[0];
  const digestObservedAt = latestTimestamp([
    latestDigest?.health.finishedAt,
    latestDigest?.generatedAt,
  ]);
  const digestAgeSec = computeAgeSeconds(digestObservedAt, nowMs);
  const nonDigestObservedAt = latestTimestamp([
    latestDiscordRun?.finishedAt,
    latestDiscordRun?.createdAt,
    latestCursorRunAt,
  ]);
  // Measure freshness against the digest that proves scan coverage when present,
  // so newer cursor/workflow timestamps cannot mask an old digest scan.
  const discordObservedAt = digestObservedAt ?? nonDigestObservedAt;
  const discordAgeSec =
    digestObservedAt !== null
      ? digestAgeSec
      : computeAgeSeconds(nonDigestObservedAt, nowMs);

  // Only compute promo scan status from real digest evidence (or 0-channel allowlist);
  // never fabricate `promoChannelsRead: 0` when digests are missing/unavailable.
  const scanStatusLine = latestDigest
    ? formatPromoScanStatus(latestDigest.health)
    : enabledChannelCount === 0
      ? formatPromoScanStatus({ promoChannelsConfigured: 0, promoChannelsRead: 0 })
      : null;

  const digestHasCompleteCoverage =
    latestDigest !== null &&
    latestDigest.health.channelsErrored.length === 0 &&
    Object.values(latestDigest.health.errorsByClass).every((count) => count === 0) &&
    !latestDigest.health.deadCodeCacheUnavailable &&
    (latestDigest.health.promoChannelsConfigured ?? 0) > 0 &&
    (latestDigest.health.promoChannelsRead ?? 0) >=
      (latestDigest.health.promoChannelsConfigured ?? 0);

  let discordStatus: HealthStatus;
  let discordSummary: string;
  if (allowlistFile.status === "unavailable" && discordRuns.status === "unavailable") {
    discordStatus = "unavailable";
    discordSummary = "Discord monitor configuration and run telemetry are unavailable.";
  } else if (allowlistMalformed || cursorsMalformed || latestDigestInvalid) {
    discordStatus = "degraded";
    discordSummary = latestDigestInvalid
      ? "Latest Discord digest failed schema validation."
      : "Discord monitor state or allowlist failed schema validation.";
  } else if (isRunFailed(latestDiscordRun)) {
    discordStatus = "degraded";
    discordSummary = `Latest discord-monitor workflow run ended with conclusion "${latestDiscordRun?.conclusion ?? "unknown"}".`;
  } else if (enabledChannelCount === 0) {
    discordStatus = "skipped";
    discordSummary =
      "Discord promo monitor has 0 enabled channels in config/discord-allowlist.json (scan not run; no conclusion about code availability).";
  } else if (
    latestDigest &&
    (latestDigest.health.deadCodeCacheUnavailable ||
      latestDigest.health.channelsErrored.length > 0 ||
    Object.values(latestDigest.health.errorsByClass).some((count) => count > 0) ||
      (latestDigest.health.promoChannelsConfigured !== undefined &&
        latestDigest.health.promoChannelsConfigured > 0 &&
        (latestDigest.health.promoChannelsRead ?? 0) < latestDigest.health.promoChannelsConfigured))
  ) {
    discordStatus = "degraded";
    discordSummary = scanStatusLine ?? "Discord monitor reported channel read errors or partial scan.";
  } else if (discordObservedAt === null) {
    discordStatus = "unknown";
    discordSummary =
      "Discord channels are configured, but no cursor, digest, or workflow run timestamp is available.";
  } else if (digestAgeSec !== null && digestAgeSec > thresholdsSec.discord) {
    discordStatus = "stale";
    discordSummary = `Latest Discord scan digest is stale (${Math.round(digestAgeSec / 3600)}h old; threshold ${Math.round(thresholdsSec.discord / 3600)}h).`;
  } else if (digestAgeSec === null && discordAgeSec !== null && discordAgeSec > thresholdsSec.discord) {
    discordStatus = "stale";
    discordSummary = `Latest Discord monitor signal is stale (${Math.round(discordAgeSec / 3600)}h old; threshold ${Math.round(thresholdsSec.discord / 3600)}h).`;
  } else if (digestHasCompleteCoverage && digestAgeSec !== null) {
    discordStatus = "healthy";
    discordSummary = scanStatusLine ?? "Discord monitor completed cleanly within freshness threshold.";
  } else if (latestDiscordRun && latestDiscordRun.conclusion === "success" && latestDigest === null) {
    discordStatus = "unknown";
    discordSummary =
      "Latest discord-monitor workflow run succeeded, but digest scan evidence is unavailable to verify channel coverage.";
  } else {
    discordStatus = "unknown";
    discordSummary =
      scanStatusLine ?? "Discord monitor status cannot be verified from available artifacts.";
  }

  const discord: SubsystemHealth = {
    status: discordStatus,
    observedAt: discordObservedAt,
    ageSeconds: discordAgeSec,
    staleThresholdSeconds: thresholdsSec.discord,
    summary: discordSummary,
    provenance: discordProvenance,
    signals: includeDetails
      ? {
          allowlistTotalChannels: totalChannelCount,
          allowlistEnabledChannels: enabledChannelCount,
          cursorChannelsTracked: cursorChannelCount,
          latestDigestDate: latestDigest?.date ?? null,
          promoScanStatus: scanStatusLine,
          channelsErroredCount: latestDigest?.health.channelsErrored.length ?? null,
          digestErrorCount:
            latestDigest === null
              ? null
              : Object.values(latestDigest.health.errorsByClass).reduce(
                  (sum, count) => sum + count,
                  0,
                ),
          latestRunConclusion: latestDiscordRun?.conclusion ?? null,
        }
      : {},
  };

  // ── 3. Dashboard / deployment subsystem (production deployments only) ──────
  // `.github/workflows/swa-deploy.yml` runs production deploys on `push` to
  // `main`; `pull_request` events deploy/tear down PR previews and must never
  // degrade or refresh production dashboard health.
  const isProductionDeployRun = (run: WorkflowRunSnapshot): boolean =>
    run.trigger === "push" &&
    (run.headBranch === undefined || run.headBranch === null || run.headBranch === "main");
  const latestProductionRun = dashboardRuns.runs.find(isProductionDeployRun);
  const latestPreviewRun = dashboardRuns.runs.find((run) => !isProductionDeployRun(run));

  const dashboardObservedAt = latestTimestamp([
    latestProductionRun?.finishedAt,
    latestProductionRun?.createdAt,
  ]);
  const dashboardAgeSec = computeAgeSeconds(dashboardObservedAt, nowMs);
  const productionDeploySkipped =
    latestProductionRun?.deployJobConclusion === "skipped";
  const productionDeploymentBlocked =
    latestProductionRun?.deploymentBlockedJobConclusion === "failure";
  const unexpectedFailedJobNames =
    latestProductionRun?.unexpectedFailedJobNames ?? [];

  let dashboardStatus: HealthStatus;
  let dashboardSummary: string;
  if (dashboardRuns.status === "unavailable") {
    dashboardStatus = "unknown";
    dashboardSummary =
      "Dashboard deployment telemetry is unavailable from the current read-only data source; status is unknown (not inferred healthy).";
  } else if (!latestProductionRun) {
    dashboardStatus = "unknown";
    dashboardSummary = latestPreviewRun
      ? "Only pull-request preview/teardown swa-deploy runs were observed; no recent production push deployment to main was found."
      : "No production swa-deploy workflow runs recorded.";
  } else if (
    productionDeploymentBlocked &&
    productionDeploySkipped &&
    unexpectedFailedJobNames.length === 0
  ) {
    dashboardStatus = "skipped";
    dashboardSummary =
      "Latest production SWA deployment was explicitly blocked because AZURE_STATIC_WEB_APPS_API_TOKEN was unavailable; the deploy job was skipped, so no upload or deployment URL was produced.";
  } else if (isRunFailed(latestProductionRun) || unexpectedFailedJobNames.length > 0) {
    dashboardStatus = "degraded";
    dashboardSummary =
      unexpectedFailedJobNames.length > 0
        ? `Latest production dashboard deployment (swa-deploy push to main) ended with unexpected failed jobs: ${unexpectedFailedJobNames.join(", ")}.`
        : `Latest production dashboard deployment (swa-deploy push to main) ended with conclusion "${latestProductionRun.conclusion ?? "unknown"}".`;
  } else if (productionDeploySkipped) {
    dashboardStatus = "skipped";
    dashboardSummary =
      "Latest production swa-deploy workflow ran with the deploy job skipped (AZURE_STATIC_WEB_APPS_API_TOKEN absent).";
  } else if (dashboardAgeSec !== null && dashboardAgeSec > thresholdsSec.dashboard) {
    dashboardStatus = "stale";
    dashboardSummary = `Latest production dashboard deployment record is older than ${Math.round(thresholdsSec.dashboard / 3600)}h threshold.`;
  } else if (
    latestProductionRun.conclusion === "success" &&
    latestProductionRun.deployJobConclusion === "success"
  ) {
    dashboardStatus = "healthy";
    dashboardSummary =
      "Latest production SWA dashboard deployment (push to main, deploy job succeeded) completed within threshold.";
  } else if (latestProductionRun.conclusion === "success") {
    dashboardStatus = "unknown";
    dashboardSummary =
      "Latest production swa-deploy workflow concluded success, but deploy-job execution evidence is unavailable (swa-deploy.yml can succeed with the deploy job skipped when its token is absent).";
  } else {
    dashboardStatus = "unknown";
    dashboardSummary = `Latest production dashboard deployment status is "${latestProductionRun.status}" (${latestProductionRun.conclusion ?? "pending"}).`;
  }

  const dashboard: SubsystemHealth = {
    status: dashboardStatus,
    observedAt: dashboardObservedAt,
    ageSeconds: dashboardAgeSec,
    staleThresholdSeconds: thresholdsSec.dashboard,
    summary: dashboardSummary,
    provenance: [dashboardRuns.provenance],
    signals: includeDetails
      ? {
          productionRunStatus: latestProductionRun?.status ?? null,
          productionRunConclusion: latestProductionRun?.conclusion ?? null,
          productionDeployJobConclusion: latestProductionRun?.deployJobConclusion ?? null,
          productionDeploymentBlockedJobConclusion:
            latestProductionRun?.deploymentBlockedJobConclusion ?? null,
          productionUnexpectedFailedJobNames: unexpectedFailedJobNames,
          productionWorkflowJobsErrorCode:
            latestProductionRun?.workflowJobsErrorCode ?? null,
          productionRunTrigger: latestProductionRun?.trigger ?? null,
          productionHeadBranch: latestProductionRun?.headBranch ?? null,
          latestPreviewRunConclusion: latestPreviewRun?.conclusion ?? null,
          latestPreviewRunObservedAt: latestTimestamp([
            latestPreviewRun?.finishedAt,
            latestPreviewRun?.createdAt,
          ]),
        }
      : {},
  };

  // ── 4. Token-source subsystem (metadata-only, zero token access) ───────────
  // `.github/workflows/refresh-token.yml` is a one-time manual migration into
  // private Azure Blob Storage; ongoing token updates happen in the PWA. Do not
  // treat one-time migration runs as a recurring health check or mark them stale.
  const latestMigrationRun = refreshRuns.runs[0];
  const migrationObservedAt = latestTimestamp([
    latestMigrationRun?.finishedAt,
    latestMigrationRun?.createdAt,
  ]);
  const tokenStatus: HealthStatus = "unknown";
  const tokenSummary =
    "Live token-source health is unknown: no recurring non-secret health probe is configured yet (refresh-token.yml is a one-time Blob migration workflow, ongoing updates happen via the PWA, and MCP never accesses private Azure Blob tokens; awaiting B01 #451).";
  notes.push(
    "Token-source health remains unknown until a recurring non-secret health signal from #451 is available; read-only MCP never accesses STFC_ACCOUNTS_FILE or raw JWTs.",
  );

  const tokenSource: SubsystemHealth = {
    status: tokenStatus,
    observedAt: null,
    ageSeconds: null,
    staleThresholdSeconds: thresholdsSec.tokenSource,
    summary: tokenSummary,
    provenance: [refreshRuns.provenance],
    signals: includeDetails
      ? {
          secretAccessAttempted: false,
          storageModel: "private-azure-blob-oidc",
          recurringHealthSignalConfigured: false,
          migrationWorkflowConclusion: latestMigrationRun?.conclusion ?? null,
          migrationWorkflowObservedAt: migrationObservedAt,
        }
      : {},
  };

  const subsystems = { redeem, discord, dashboard, tokenSource };
  const overallStatus = computeOverallStatus(subsystems);

  return {
    schemaVersion: MCP_SCHEMA_VERSION,
    generatedAt: nowDate.toISOString(),
    readOnly: true,
    overallStatus,
    subsystems,
    provenance: [
      ...redeem.provenance,
      ...discord.provenance,
      ...dashboard.provenance,
      ...tokenSource.provenance,
    ],
    notes,
  };
}
