import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AuthenticatedPrincipal } from "../../src/mcp/auth.ts";
import { McpAuthError } from "../../src/mcp/auth.ts";
import {
  LocalFilesystemDataSource,
  type McpDataSource,
  type WorkflowRunSnapshot,
} from "../../src/mcp/dataSource.ts";
import {
  parseOpsRestriction,
  parsePromoCodesWithMetadata,
  runGetRedeemCodes,
} from "../../src/mcp/tools/getRedeemCodes.ts";
import {
  GetRedeemHistoryInputSchema,
  parseRedeemHistoryMarkdown,
  runGetRedeemHistory,
} from "../../src/mcp/tools/getRedeemHistory.ts";
import { runGetSystemHealth } from "../../src/mcp/tools/getSystemHealth.ts";

function makeTempFixture(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stfc-mcp-tools-"));
  mkdirSync(path.join(dir, "config"), { recursive: true });
  mkdirSync(path.join(dir, "data", "discord"), { recursive: true });
  mkdirSync(path.join(dir, "data", "digests"), { recursive: true });
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const OWNER_PRINCIPAL: AuthenticatedPrincipal = {
  principal: "cyrusjamula",
  authMethod: "bearer",
  scopes: ["mcp:read"],
  allowedAccounts: "*",
  isOwner: true,
};

const SCOPED_PRINCIPAL: AuthenticatedPrincipal = {
  principal: "alice",
  authMethod: "bearer",
  scopes: ["mcp:read"],
  allowedAccounts: ["Main"],
  isOwner: false,
};

function makeUnavailableDataSource(): McpDataSource {
  return {
    origin: "github_api",
    async readTextFile(relativePath, branchHint) {
      return {
        status: "unavailable",
        observedAt: null,
        errorCode: "UPSTREAM_HTTP_ERROR",
        provenance: {
          source: relativePath,
          origin: "github_api",
          ref: branchHint,
          status: "unavailable",
          observedAt: null,
          detail: "Upstream 503",
        },
      };
    },
    async listDirectory(relativeDir, branchHint) {
      return {
        status: "unavailable",
        files: [],
        errorCode: "UPSTREAM_HTTP_ERROR",
        provenance: {
          source: relativeDir,
          origin: "github_api",
          ref: branchHint,
          status: "unavailable",
          observedAt: null,
        },
      };
    },
    async listWorkflowRuns(workflow) {
      return {
        status: "unavailable",
        runs: [],
        errorCode: "UPSTREAM_HTTP_ERROR",
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "github_api",
          ref: "actions",
          status: "unavailable",
          observedAt: null,
        },
      };
    },
  };
}

describe("MCP tool: get_system_health", () => {
  it("requires explicit account-health telemetry before reporting a successful redeem run healthy", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        [
          "# Redeem history",
          "",
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          "| 2026-12-06 | 22:30 | Main | Daily Chest |",
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({ version: 3, accounts: {} }),
      );
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              serverId: "123456789012345678",
              serverLabel: "STFC Official",
              channelId: "234567890123456789",
              channelLabel: "promo-codes",
              addedAt: "2026-12-01T00:00:00.000Z",
              addedBy: "cyrusjamula",
              enabled: true,
            },
          ],
        }),
      );
      writeFileSync(
        path.join(fx.dir, "data", "discord", "cursors.json"),
        JSON.stringify({
          "234567890123456789": {
            channelLabel: "promo-codes",
            lastMessageId: "345678901234567890",
            lastTimestamp: "2026-12-06T22:00:00.000Z",
            lastRunId: "run-1",
            lastRunAt: "2026-12-06T22:15:00.000Z",
          },
        }),
      );
      const digestState = {
        date: "2026-12-06",
        generatedAt: "2026-12-06T22:15:00.000Z",
        windowStart: "2026-12-06T00:00:00.000Z",
        windowEnd: "2026-12-06T22:15:00.000Z",
        runIds: ["run-1"],
        codes: { redeemed: [], failed: [], alreadyKnown: [], deferredCap: [] },
        tips: [],
        health: {
          runId: "run-1",
          startedAt: "2026-12-06T22:14:00.000Z",
          finishedAt: "2026-12-06T22:15:00.000Z",
          promoChannelsConfigured: 1,
          promoChannelsRead: 1,
          channelsConfigured: 1,
          channelsRead: 1,
          channelsErrored: [],
          messagesScanned: 12,
          candidatesExtracted: 0,
          candidatesSubmitted: 0,
          candidatesSuppressedDedup: 0,
          candidatesSuppressedCooldown: 0,
          candidatesDeferredCap: 0,
          tipsClassified: { tip: 0, trick: 0, hack: 0, "event-info": 0, "patch-note": 0 },
          dropped: { moderation: 0, lowConfidence: 0, chatter: 0 },
          errorsByClass: {},
          modelLoaded: { name: "x", sha256Verified: true, loadMs: 10 },
        },
      };
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(digestState)}\n-->\n`,
      );

      const okRun = (
        workflow: WorkflowRunSnapshot["workflow"],
        trigger: string = "schedule",
        headBranch: string | null = "main",
      ): WorkflowRunSnapshot => ({
        workflow,
        runId: 101,
        correlationId: `cron-${workflow}`,
        status: "completed",
        conclusion: "success",
        createdAt: "2026-12-06T22:30:00.000Z",
        startedAt: "2026-12-06T22:30:00.000Z",
        finishedAt: "2026-12-06T22:31:00.000Z",
        trigger,
        headBranch,
        ...(workflow === "swa-deploy" ? { deployJobConclusion: "success" } : {}),
        businessResult:
          workflow === "redeem"
            ? { claimed: 1, redeemed: 0, infra_errors: [] }
            : null,
      });

      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          redeem: [okRun("redeem")],
          "discord-monitor": [okRun("discord-monitor")],
          "swa-deploy": [okRun("swa-deploy", "push", "main")],
          "refresh-token": [okRun("refresh-token", "workflow_dispatch", "main")],
        },
      });

      const res = await runGetSystemHealth({}, { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") });
      assert.equal(res.subsystems.redeem.status, "unknown");
      assert.equal(res.subsystems.redeem.signals.hasExplicitCleanOutcome, false);
      assert.equal(res.subsystems.discord.status, "healthy");
      assert.equal(res.subsystems.dashboard.status, "healthy");
      // One-time refresh-token migration runs never establish live token-source health.
      assert.equal(res.subsystems.tokenSource.status, "unknown");
      assert.equal(res.subsystems.tokenSource.observedAt, null);
      assert.equal(res.subsystems.tokenSource.signals.secretAccessAttempted, false);
      assert.equal(res.subsystems.tokenSource.signals.recurringHealthSignalConfigured, false);
      assert.equal(res.overallStatus, "unknown");
      assert.ok(res.provenance.length > 0);
    } finally {
      fx.cleanup();
    }
  });

  it("counts legacy v1 degraded streaks and rejects malformed account or gift state", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({ version: 1, accounts: { account_1: { gift_1: 2 } } }),
      );
      let result = await runGetSystemHealth(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.subsystems.redeem.status, "degraded");
      assert.equal(result.subsystems.redeem.signals.degradedGiftCount, 1);

      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({
          version: 3,
          accounts: { account_1: { gift_1: { streak: 0, title: "Daily" } } },
        }),
      );
      result = await runGetSystemHealth(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.subsystems.redeem.status, "degraded");
      assert.match(result.subsystems.redeem.summary, /malformed/);

      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({ version: 3, accounts: { account_1: [] } }),
      );
      result = await runGetSystemHealth(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.subsystems.redeem.status, "degraded");
      assert.match(result.subsystems.redeem.summary, /malformed/);
    } finally {
      fx.cleanup();
    }
  });

  it("degrades on malformed digests and explicit digest processing errors", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              serverId: "123456789012345678",
              serverLabel: "STFC",
              channelId: "234567890123456789",
              channelLabel: "promo-codes",
              addedAt: "2026-12-01T00:00:00.000Z",
              addedBy: "cyrusjamula",
              enabled: true,
            },
          ],
        }),
      );
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        "# Digest\n<!--\nDIGEST_STATE_V1\n{}\n-->\n",
      );
      let result = await runGetSystemHealth(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.subsystems.discord.status, "degraded");
      assert.match(result.subsystems.discord.summary, /schema validation/);

      const digest = {
        date: "2026-12-06",
        generatedAt: "2026-12-06T22:00:00.000Z",
        codes: { redeemed: [], failed: [], alreadyKnown: [], deferredCap: [] },
        health: {
          finishedAt: "2026-12-06T22:00:00.000Z",
          promoChannelsConfigured: 1,
          promoChannelsRead: 1,
          channelsErrored: [],
          errorsByClass: { StateWriteError: 1 },
        },
      };
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(digest)}\n-->\n`,
      );
      result = await runGetSystemHealth(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.subsystems.discord.status, "degraded");
      assert.equal(result.subsystems.discord.signals.digestErrorCount, 1);
    } finally {
      fx.cleanup();
    }
  });

  it("explicitly reports skipped Discord, unknown seed-only redeem/dashboard/tokenSource, and stale/degraded states", async () => {
    const fx = makeTempFixture();
    try {
      // Seed-only history + 0 enabled Discord channels (mirrors main branch).
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        "> This `main` copy is a frozen seed.\n\n| Date (UTC) | Time (UTC) | Account | Gifts claimed |\n| --- | --- | --- | --- |\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({ version: 3, accounts: {} }),
      );
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({ version: 1, entries: [] }),
      );

      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const res = await runGetSystemHealth({}, { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") });

      assert.equal(res.subsystems.redeem.status, "unknown");
      assert.equal(res.subsystems.discord.status, "skipped");
      assert.equal(res.subsystems.dashboard.status, "unknown");
      assert.equal(res.subsystems.tokenSource.status, "unknown");
      assert.equal(res.overallStatus, "unknown");

      // Now add degraded gift state, a stale production deploy, and an old one-time migration run.
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({
          version: 3,
          accounts: {
            hashed_key_1: {
              bundle_42: { streak: 3, title: "Daily", nextAttemptAt: "2026-12-07T00:00:00.000Z" },
              bundle_43: { streak: 2, title: "Old", nextAttemptAt: "2026-12-06T20:00:00.000Z" },
            },
          },
        }),
      );
      const staleDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            {
              workflow: "swa-deploy",
              runId: 8,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-11-20T00:00:00.000Z",
              startedAt: "2026-11-20T00:00:00.000Z",
              finishedAt: "2026-11-20T00:01:00.000Z",
              trigger: "push",
              headBranch: "main",
              businessResult: null,
            },
          ],
          "refresh-token": [
            {
              workflow: "refresh-token",
              runId: 5,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-01T00:00:00.000Z",
              startedAt: "2026-12-01T00:00:00.000Z",
              finishedAt: "2026-12-01T00:01:00.000Z",
              trigger: "workflow_dispatch",
              headBranch: "main",
              businessResult: null,
            },
          ],
        },
      });
      const degradedRes = await runGetSystemHealth(
        { staleThresholdsHours: { dashboard: 24, tokenSource: 12 } },
        { dataSource: staleDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(degradedRes.subsystems.redeem.status, "degraded");
      assert.equal(degradedRes.subsystems.redeem.signals.activeBackoffCount, 1);
      assert.equal(degradedRes.subsystems.dashboard.status, "stale");
      // One-time migration run age must NOT flip tokenSource to stale.
      assert.equal(degradedRes.subsystems.tokenSource.status, "unknown");
      assert.equal(degradedRes.overallStatus, "degraded");
    } finally {
      fx.cleanup();
    }
  });

  it("distinguishes production push swa-deploy runs from pull_request preview/teardown runs", async () => {
    const fx = makeTempFixture();
    try {
      const mixedDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            // Newer failed PR preview run must NOT degrade healthy production dashboard.
            {
              workflow: "swa-deploy",
              runId: 202,
              correlationId: null,
              status: "completed",
              conclusion: "failure",
              createdAt: "2026-12-06T22:50:00.000Z",
              startedAt: "2026-12-06T22:50:00.000Z",
              finishedAt: "2026-12-06T22:51:00.000Z",
              trigger: "pull_request",
              headBranch: "feat/preview",
              businessResult: null,
            },
            // Older successful production push to main with confirmed deploy job.
            {
              workflow: "swa-deploy",
              runId: 201,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T20:00:00.000Z",
              startedAt: "2026-12-06T20:00:00.000Z",
              finishedAt: "2026-12-06T20:02:00.000Z",
              trigger: "push",
              headBranch: "main",
              deployJobConclusion: "success",
              businessResult: null,
            },
          ],
        },
      });
      const mixedRes = await runGetSystemHealth(
        {},
        { dataSource: mixedDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(mixedRes.subsystems.dashboard.status, "healthy");
      assert.equal(mixedRes.subsystems.dashboard.observedAt, "2026-12-06T20:02:00.000Z");
      assert.equal(mixedRes.subsystems.dashboard.signals.latestPreviewRunConclusion, "failure");

      // Only PR preview/teardown runs present -> dashboard status must be unknown, NOT healthy.
      const previewOnlyDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            {
              workflow: "swa-deploy",
              runId: 203,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:55:00.000Z",
              startedAt: "2026-12-06T22:55:00.000Z",
              finishedAt: "2026-12-06T22:56:00.000Z",
              trigger: "pull_request",
              headBranch: "feat/closed-pr",
              businessResult: null,
            },
          ],
        },
      });
      const previewOnlyRes = await runGetSystemHealth(
        {},
        { dataSource: previewOnlyDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(previewOnlyRes.subsystems.dashboard.status, "unknown");
      assert.equal(previewOnlyRes.subsystems.dashboard.observedAt, null);

      // Production push run without deploy-job confirmation must report unknown (deploy may have been skipped).
      const noDeployJobDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            {
              workflow: "swa-deploy",
              runId: 204,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:55:00.000Z",
              startedAt: "2026-12-06T22:55:00.000Z",
              finishedAt: "2026-12-06T22:56:00.000Z",
              trigger: "push",
              headBranch: "main",
              businessResult: null,
            },
          ],
        },
      });
      const noDeployJobRes = await runGetSystemHealth(
        {},
        { dataSource: noDeployJobDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(noDeployJobRes.subsystems.dashboard.status, "unknown");
    } finally {
      fx.cleanup();
    }
  });

  it("reports an explicit missing-token production block separately from deployment failure", async () => {
    const fx = makeTempFixture();
    try {
      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            {
              workflow: "swa-deploy",
              runId: 205,
              correlationId: null,
              status: "completed",
              conclusion: "failure",
              createdAt: "2026-12-12T09:00:06.000Z",
              startedAt: "2026-12-12T09:00:06.000Z",
              finishedAt: "2026-12-12T09:00:30.000Z",
              trigger: "push",
              headBranch: "main",
              deployJobConclusion: "skipped",
              deploymentBlockedJobConclusion: "failure",
              businessResult: null,
            },
          ],
        },
      });

      const result = await runGetSystemHealth(
        {},
        {
          dataSource: ds,
          now: () => new Date("2026-12-12T10:00:00.000Z"),
        },
      );

      assert.equal(result.subsystems.dashboard.status, "skipped");
      assert.match(
        result.subsystems.dashboard.summary,
        /explicitly blocked[\s\S]*AZURE_STATIC_WEB_APPS_API_TOKEN/,
      );
      assert.match(
        result.subsystems.dashboard.summary,
        /deploy job was skipped[\s\S]*no upload or deployment URL/,
      );
      assert.equal(
        result.subsystems.dashboard.signals
          .productionDeploymentBlockedJobConclusion,
        "failure",
      );
      assert.equal(
        result.subsystems.dashboard.signals.productionDeployJobConclusion,
        "skipped",
      );
    } finally {
      fx.cleanup();
    }
  });

  it("retains degradation when another production SWA job also fails", async () => {
    const fx = makeTempFixture();
    try {
      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "swa-deploy": [
            {
              workflow: "swa-deploy",
              runId: 206,
              correlationId: null,
              status: "completed",
              conclusion: "failure",
              createdAt: "2026-12-12T09:00:06.000Z",
              startedAt: "2026-12-12T09:00:06.000Z",
              finishedAt: "2026-12-12T09:00:30.000Z",
              trigger: "push",
              headBranch: "main",
              deployJobConclusion: "skipped",
              deploymentBlockedJobConclusion: "failure",
              unexpectedFailedJobNames: ["validate-api-node-22"],
              businessResult: null,
            },
          ],
        },
      });

      const result = await runGetSystemHealth(
        {},
        {
          dataSource: ds,
          now: () => new Date("2026-12-12T10:00:00.000Z"),
        },
      );

      assert.equal(result.subsystems.dashboard.status, "degraded");
      assert.match(
        result.subsystems.dashboard.summary,
        /unexpected failed jobs: validate-api-node-22/,
      );
      assert.deepEqual(
        result.subsystems.dashboard.signals.productionUnexpectedFailedJobNames,
        ["validate-api-node-22"],
      );
    } finally {
      fx.cleanup();
    }
  });

  it("measures redeem workflow and discord digest ages independently and requires clean redeem outcome evidence", async () => {
    const fx = makeTempFixture();
    try {
      // Recent history row + week-old redeem workflow run must report stale (not refreshed by history row).
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        "| Date (UTC) | Time (UTC) | Account | Gifts claimed |\n| --- | --- | --- | --- |\n| 2026-12-06 | 22:30 | Main | Daily |\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({ version: 3, accounts: {} }),
      );
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              serverId: "123456789012345678",
              serverLabel: "STFC",
              channelId: "234567890123456789",
              channelLabel: "promo-codes",
              addedAt: "2026-12-01T00:00:00.000Z",
              addedBy: "cyrusjamula",
              enabled: true,
            },
          ],
        }),
      );
      // Old digest (3 days old) + fresh workflow run must report stale for discord.
      const oldDigest = {
        date: "2026-12-03",
        generatedAt: "2026-12-03T10:00:00.000Z",
        windowStart: "2026-12-03T00:00:00.000Z",
        windowEnd: "2026-12-03T10:00:00.000Z",
        runIds: ["run-old"],
        codes: { redeemed: [], failed: [], alreadyKnown: [], deferredCap: [] },
        tips: [],
        health: {
          runId: "run-old",
          startedAt: "2026-12-03T09:59:00.000Z",
          finishedAt: "2026-12-03T10:00:00.000Z",
          promoChannelsConfigured: 1,
          promoChannelsRead: 1,
          channelsConfigured: 1,
          channelsRead: 1,
          channelsErrored: [],
          messagesScanned: 5,
          candidatesExtracted: 0,
          candidatesSubmitted: 0,
          candidatesSuppressedDedup: 0,
          candidatesSuppressedCooldown: 0,
          candidatesDeferredCap: 0,
          tipsClassified: { tip: 0, trick: 0, hack: 0, "event-info": 0, "patch-note": 0 },
          dropped: { moderation: 0, lowConfidence: 0, chatter: 0 },
          errorsByClass: {},
          modelLoaded: { name: "x", sha256Verified: true, loadMs: 5 },
        },
      };
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-03.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(oldDigest)}\n-->\n`,
      );

      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          redeem: [
            {
              workflow: "redeem",
              runId: 10,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-11-29T00:00:00.000Z",
              startedAt: "2026-11-29T00:00:00.000Z",
              finishedAt: "2026-11-29T00:01:00.000Z",
              trigger: "schedule",
              businessResult: { claimed: 1, redeemed: 0, infra_errors: [] },
            },
          ],
          "discord-monitor": [
            {
              workflow: "discord-monitor",
              runId: 11,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:50:00.000Z",
              startedAt: "2026-12-06T22:50:00.000Z",
              finishedAt: "2026-12-06T22:51:00.000Z",
              trigger: "schedule",
              businessResult: null,
            },
          ],
        },
      });
      const res = await runGetSystemHealth(
        {},
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(res.subsystems.redeem.status, "stale");
      assert.equal(res.subsystems.discord.status, "stale");

      // Fresh redeem run WITHOUT explicit businessResult must report unknown (exit 0 permits degraded accounts).
      const noBizDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          redeem: [
            {
              workflow: "redeem",
              runId: 12,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:50:00.000Z",
              startedAt: "2026-12-06T22:50:00.000Z",
              finishedAt: "2026-12-06T22:51:00.000Z",
              trigger: "schedule",
              businessResult: null,
            },
          ],
        },
      });
      const noBizRes = await runGetSystemHealth(
        {},
        { dataSource: noBizDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(noBizRes.subsystems.redeem.status, "unknown");
    } finally {
      fx.cleanup();
    }
  });

  it("reports unavailable/unknown on upstream failures without fabricating health", async () => {
    const res = await runGetSystemHealth(
      {},
      { dataSource: makeUnavailableDataSource(), now: () => new Date("2026-12-06T23:00:00.000Z") },
    );
    assert.equal(res.subsystems.redeem.status, "unavailable");
    assert.equal(res.subsystems.discord.status, "unavailable");
    assert.equal(res.subsystems.dashboard.status, "unknown");
    assert.equal(res.subsystems.tokenSource.status, "unknown");
    assert.equal(res.overallStatus, "unavailable");
  });

  it("does not mask failing discord-monitor runs as skipped or fabricate 0/N scan failures when digests are absent", async () => {
    const fx = makeTempFixture();
    try {
      // Failing discord-monitor run with 0 enabled channels must be degraded, not skipped.
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({ version: 1, entries: [] }),
      );
      const failingDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "discord-monitor": [
            {
              workflow: "discord-monitor",
              runId: 50,
              correlationId: null,
              status: "completed",
              conclusion: "failure",
              createdAt: "2026-12-06T22:00:00.000Z",
              startedAt: "2026-12-06T22:00:00.000Z",
              finishedAt: "2026-12-06T22:01:00.000Z",
              trigger: "schedule",
              businessResult: null,
            },
          ],
        },
      });
      const failedRes = await runGetSystemHealth(
        {},
        { dataSource: failingDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(failedRes.subsystems.discord.status, "degraded");

      // Enabled channel + successful run + missing digest must report unknown (not healthy with fabricated 0/1 FAILED).
      writeFileSync(
        path.join(fx.dir, "config", "discord-allowlist.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              serverId: "123456789012345678",
              serverLabel: "STFC",
              channelId: "234567890123456789",
              channelLabel: "promo-codes",
              addedAt: "2026-12-01T00:00:00.000Z",
              addedBy: "cyrusjamula",
              enabled: true,
            },
          ],
        }),
      );
      const missingDigestDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          "discord-monitor": [
            {
              workflow: "discord-monitor",
              runId: 51,
              correlationId: null,
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:00:00.000Z",
              startedAt: "2026-12-06T22:00:00.000Z",
              finishedAt: "2026-12-06T22:01:00.000Z",
              trigger: "schedule",
              businessResult: null,
            },
          ],
        },
      });
      const noDigestRes = await runGetSystemHealth(
        {},
        { dataSource: missingDigestDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(noDigestRes.subsystems.discord.status, "unknown");
      assert.equal(noDigestRes.subsystems.discord.signals.promoScanStatus, null);
      assert.doesNotMatch(noDigestRes.subsystems.discord.summary, /FAILED — no promo-code channels/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("MCP tool: get_redeem_codes", () => {
  it("parses Ops restrictions and distinguishes reported, attempted, redeemed, dead, and suppressed codes", async () => {
    assert.deepEqual(parseOpsRestriction("Ops 55+"), { raw: "Ops 55+", minOps: 55, maxOps: null });
    assert.deepEqual(parseOpsRestriction("Ops 51-54"), { raw: "Ops 51-54", minOps: 51, maxOps: 54 });
    assert.equal(parseOpsRestriction("general note"), null);

    const parsedMeta = parsePromoCodesWithMetadata("FCP2 # Ops 55+\r\nfcp2 # duplicate\r\nCNTCT # Ops 51-54\r\n");
    assert.equal(parsedMeta.entries.length, 2);
    assert.equal(parsedMeta.duplicateCount, 1);

    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "promo-codes.txt"),
        [
          "# seed",
          "REPORTEDONLY # Ops 55+",
          "REDEEMEDCODE # Ops 20-50",
          "ALREADYUSED",
          "DEADCODE",
          "DENIEDCODE",
        ].join("\n"),
      );
      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          DEADCODE: {
            marked_dead_at: "2026-12-05T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Main", "Alt"],
          },
        }),
      );
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        [
          JSON.stringify({
            value: "REDEEMEDCODE",
            firstSeen: "2026-12-05T08:00:00.000Z",
            lastAttempted: "2026-12-05T09:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "redeemed",
            source: {
              messageId: "111111111111111111",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-05T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-1",
                outcome: "REDEEMED",
                attemptedAt: "2026-12-05T09:00:00.000Z",
              },
            ],
          }),
          JSON.stringify({
            value: "ALREADYUSED",
            firstSeen: "2026-12-04T08:00:00.000Z",
            lastAttempted: "2026-12-04T09:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.9,
            status: "code-already-used",
            source: {
              messageId: "111111111111111112",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-04T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111112",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-2",
                outcome: "CODE_ALREADY_USED",
                attemptedAt: "2026-12-04T09:00:00.000Z",
              },
            ],
          }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "discord", "suppression.json"),
        JSON.stringify({
          DENIEDCODE: {
            action: "deny",
            reason: "False positive header word",
            addedAt: "2026-12-01T00:00:00.000Z",
            addedBy: "cyrusjamula",
          },
        }),
      );

      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const res = await runGetRedeemCodes({}, { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") });
      assert.equal(res.availability, "available");
      assert.equal(res.totalMatched, 5);

      const byCode = new Map(res.codes.map((c) => [c.code, c]));

      const reportedOnly = byCode.get("REPORTEDONLY")!;
      assert.equal(reportedOnly.lifecycleState, "reported_only");
      assert.equal(reportedOnly.reported, true);
      assert.equal(reportedOnly.attempted, false);
      assert.equal(reportedOnly.successfullyRedeemed, false);
      assert.equal(reportedOnly.lastKnownAttempt.validationStatus, "unverified_not_attempted");
      assert.deepEqual(reportedOnly.reportedOpsRestriction, { raw: "Ops 55+", minOps: 55, maxOps: null });

      const redeemed = byCode.get("REDEEMEDCODE")!;
      assert.equal(redeemed.lifecycleState, "successfully_redeemed");
      assert.equal(redeemed.reported, true);
      assert.equal(redeemed.attempted, true);
      assert.equal(redeemed.successfullyRedeemed, true);
      assert.equal(redeemed.lastKnownAttempt.validationStatus, "verified_redeemed");
      assert.equal(redeemed.dedup.duplicateMentionsCollapsed, 1);
      assert.ok(redeemed.provenanceUrls.some((u) => u.startsWith("https://discord.com/channels/")));

      const used = byCode.get("ALREADYUSED")!;
      assert.equal(used.lifecycleState, "attempted_not_redeemed");
      assert.equal(used.attempted, true);
      assert.equal(used.successfullyRedeemed, false);
      assert.equal(used.lastKnownAttempt.validationStatus, "verified_already_used");

      const dead = byCode.get("DEADCODE")!;
      assert.equal(dead.lifecycleState, "dead_invalid_or_expired");
      assert.equal(dead.dedup.inDeadCodeCache, true);
      assert.equal(dead.lastKnownAttempt.accountCount, 2);

      const denied = byCode.get("DENIEDCODE")!;
      assert.equal(denied.lifecycleState, "suppressed");
      assert.equal(denied.dedup.suppressedByOperator, true);
      assert.equal(denied.attempted, false);
      assert.equal(denied.lastKnownAttempt.attemptedAt, null);

      // Filtering & pagination
      const filtered = await runGetRedeemCodes(
        { includeDead: false, limit: 2, offset: 1 },
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(filtered.totalMatched, 4);
      assert.equal(filtered.returned, 2);
      assert.equal(filtered.truncated, true);
    } finally {
      fx.cleanup();
    }
  });

  it("returns unavailable when all upstream promo sources fail", async () => {
    const res = await runGetRedeemCodes(
      {},
      { dataSource: makeUnavailableDataSource(), now: () => new Date("2026-12-06T23:00:00.000Z") },
    );
    assert.equal(res.availability, "unavailable");
    assert.deepEqual(res.codes, []);
  });

  it("excludes operator-denied redeemed codes from active candidates", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        JSON.stringify({
          value: "DENIEDREDEEMED",
          firstSeen: "2026-12-05T08:00:00.000Z",
          lastAttempted: "2026-12-05T09:00:00.000Z",
          suppressedUntil: null,
          extractionConfidence: 0.95,
          status: "redeemed",
          source: {
            messageId: "111111111111111111",
            channelId: "222222222222222222",
            channelLabel: "promo-codes",
            timestamp: "2026-12-05T08:00:00.000Z",
            jumpLink:
              "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
          },
          perAccountOutcome: [
            {
              accountName: "Main",
              runId: "run-denied",
              outcome: "CODE_REDEEMED",
              attemptedAt: "2026-12-05T09:00:00.000Z",
            },
          ],
        }) + "\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "discord", "suppression.json"),
        JSON.stringify({
          DENIEDREDEEMED: {
            action: "deny",
            reason: "Retired by operator",
            addedAt: "2026-12-06T00:00:00.000Z",
            addedBy: "cyrusjamula",
          },
        }),
      );
      const dataSource = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const all = await runGetRedeemCodes(
        {},
        {
          dataSource,
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(all.codes[0]!.successfullyRedeemed, true);
      assert.equal(all.codes[0]!.dedup.suppressedByOperator, true);

      const active = await runGetRedeemCodes(
        { status: "active_candidates" },
        {
          dataSource,
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(active.totalMatched, 0);
      assert.deepEqual(active.codes, []);
    } finally {
      fx.cleanup();
    }
  });

  it("marks partial data for malformed candidates/digests while preserving usable promo codes", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(path.join(fx.dir, "promo-codes.txt"), "VALIDCODE\n");
      writeFileSync(path.join(fx.dir, "data", "discord", "candidates.jsonl"), "{}\n");
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        "# Digest\n<!--\nDIGEST_STATE_V1\n{}\n-->\n",
      );

      const result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "partial");
      assert.deepEqual(result.codes.map((record) => record.code), ["VALIDCODE"]);
      assert.ok(result.notes.some((note) => /malformed line/.test(note)));
      assert.ok(result.notes.some((note) => /malformed digest/.test(note)));

      unlinkSync(path.join(fx.dir, "promo-codes.txt"));
      const noUsableSources = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(noUsableSources.availability, "unavailable");
      assert.deepEqual(noUsableSources.codes, []);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects malformed or non-invalid dead-code cache entries instead of publishing an empty catalog", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          NOTDEAD: {
            marked_dead_at: "2026-12-05T10:00:00.000Z",
            first_seen_outcome: "TRANSIENT",
            accounts_tried: ["Main"],
          },
        }),
      );
      let result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");
      assert.deepEqual(result.codes, []);

      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          INVALID: {
            marked_dead_at: "2026-12-05T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Main", 42],
          },
        }),
      );
      result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");
      assert.deepEqual(result.codes, []);

      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          INVALIDDATE: {
            marked_dead_at: "2026-02-30T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Main"],
          },
        }),
      );
      result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");

      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          EMPTYACCOUNT: {
            marked_dead_at: "2026-12-05T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["  "],
          },
        }),
      );
      result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");
    } finally {
      fx.cleanup();
    }
  });

  it("does not misreport a digest source timestamp as an attempt timestamp", async () => {
    const fx = makeTempFixture();
    try {
      const olderDigest = {
        date: "2026-12-05",
        generatedAt: "2026-12-05T22:00:00.000Z",
        codes: {
          redeemed: [],
          failed: [
            {
              code: "DIGESTONLY",
              outcome: "transient-failure",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-05T20:00:00.000Z",
                jumpLink:
                  "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111110",
              },
            },
          ],
          alreadyKnown: [],
          deferredCap: [],
        },
        health: {
          finishedAt: "2026-12-05T22:00:00.000Z",
          channelsErrored: [],
          errorsByClass: {},
        },
      };
      const newerDigest = {
        date: "2026-12-06",
        generatedAt: "2026-12-06T22:00:00.000Z",
        codes: {
          redeemed: [
            {
              code: "DIGESTONLY",
              accounts: ["account-a"],
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-04T08:00:00.000Z",
                jumpLink:
                  "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
              },
            },
            {
              code: "DIGESTRETAINED",
              accounts: ["Main"],
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-06T09:00:00.000Z",
                jumpLink:
                  "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111115",
              },
            },
          ],
          failed: [
            {
              code: "DIGESTORDER",
              outcome: "transient-failure",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-06T21:00:00.000Z",
                jumpLink:
                  "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111112",
              },
            },
          ],
          alreadyKnown: [],
          deferredCap: [
            {
              code: "DEFERREDCAP",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-04T07:00:00.000Z",
                jumpLink:
                  "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111114",
              },
            },
          ],
        },
        health: {
          finishedAt: "2026-12-06T22:00:00.000Z",
          channelsErrored: [],
          errorsByClass: {},
        },
      };
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-05.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(olderDigest)}\n-->\n`,
      );
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(newerDigest)}\n-->\n`,
      );
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        JSON.stringify({
          value: "DIGESTORDER",
          firstSeen: "2026-12-01T08:00:00.000Z",
          lastAttempted: "2026-12-01T09:00:00.000Z",
          suppressedUntil: null,
          extractionConfidence: 0.95,
          status: "redeemed",
          source: {
            messageId: "111111111111111113",
            channelId: "222222222222222222",
            channelLabel: "promo-codes",
            timestamp: "2026-12-01T08:00:00.000Z",
            jumpLink:
              "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111113",
          },
          perAccountOutcome: [
            {
              accountName: "Main",
              runId: "run-old",
              outcome: "CODE_REDEEMED",
              attemptedAt: "2026-12-01T09:00:00.000Z",
            },
          ],
        }) + "\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          DIGESTRETAINED: {
            marked_dead_at: "2026-12-06T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Main"],
          },
        }),
      );

      const result = await runGetRedeemCodes(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      const byCode = new Map(result.codes.map((record) => [record.code, record]));
      const digestOnly = byCode.get("DIGESTONLY")!;
      assert.equal(digestOnly.lastKnownAttempt.attemptedAt, null);
      assert.equal(digestOnly.lastKnownAttempt.outcome, "CODE_REDEEMED");
      assert.equal(digestOnly.lifecycleState, "successfully_redeemed");
      assert.equal(digestOnly.lastKnownAttempt.validationStatus, "verified_redeemed");
      assert.ok(
        digestOnly.sources.some(
          (source) =>
            source.kind === "digest" &&
            source.observedAt === "2026-12-04T08:00:00.000Z",
        ),
      );
      const mixedSources = byCode.get("DIGESTORDER")!;
      assert.equal(mixedSources.lastKnownAttempt.attemptedAt, "2026-12-01T09:00:00.000Z");
      assert.equal(mixedSources.lastKnownAttempt.outcome, "CODE_REDEEMED");
      assert.equal(mixedSources.lifecycleState, "successfully_redeemed");
      const retained = byCode.get("DIGESTRETAINED")!;
      assert.equal(retained.successfullyRedeemed, true);
      assert.equal(retained.lastKnownAttempt.outcome, "CODE_INVALID_OR_EXPIRED");
      assert.equal(retained.lastKnownAttempt.attemptedAt, "2026-12-06T10:00:00.000Z");
      assert.equal(retained.lifecycleState, "dead_invalid_or_expired");
      const deferredCap = byCode.get("DEFERREDCAP")!;
      assert.equal(deferredCap.attempted, true);
      assert.equal(deferredCap.successfullyRedeemed, true);
      assert.equal(deferredCap.lifecycleState, "successfully_redeemed");
      assert.equal(deferredCap.lastKnownAttempt.attemptedAt, null);
      assert.equal(deferredCap.lastKnownAttempt.accountCount, null);
    } finally {
      fx.cleanup();
    }
  });

  it("preserves prior redemption across trailing duplicate mentions and maps digest alreadyKnown / failed statuses accurately", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(path.join(fx.dir, "promo-codes.txt"), "KNOWNUNATTEMPTED\nREDEEMEDDUP\n");
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        [
          JSON.stringify({
            value: "REDEEMEDDUP",
            firstSeen: "2026-12-04T08:00:00.000Z",
            lastAttempted: "2026-12-04T09:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "redeemed",
            source: {
              messageId: "111111111111111111",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-04T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-1",
                outcome: "REDEEMED",
                attemptedAt: "2026-12-04T09:00:00.000Z",
              },
            ],
          }),
          // Trailing duplicate mention with empty perAccountOutcome must NOT erase redemption!
          JSON.stringify({
            value: "REDEEMEDDUP",
            firstSeen: "2026-12-06T08:00:00.000Z",
            lastAttempted: null,
            suppressedUntil: null,
            extractionConfidence: 0.9,
            status: "duplicate",
            source: {
              messageId: "111111111111111199",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-06T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111199",
            },
            perAccountOutcome: [],
          }),
        ].join("\n") + "\n",
      );

      const digest = {
        date: "2026-12-06",
        generatedAt: "2026-12-06T12:00:00.000Z",
        windowStart: "2026-12-06T00:00:00.000Z",
        windowEnd: "2026-12-06T12:00:00.000Z",
        runIds: ["run-2"],
        codes: {
          redeemed: [],
          failed: [
            {
              code: "DIGESTEXPIRED",
              outcome: "invalid-or-expired",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-06T10:00:00.000Z",
                jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111200",
              },
            },
            {
              code: "DIGESTUSED",
              outcome: "code-already-used",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-06T10:05:00.000Z",
                jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111201",
              },
            },
          ],
          alreadyKnown: [
            {
              code: "KNOWNUNATTEMPTED",
              source: {
                channelLabel: "promo-codes",
                timestamp: "2026-12-06T11:00:00.000Z",
                jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111202",
              },
            },
          ],
          deferredCap: [],
        },
        tips: [],
        health: {
          runId: "run-2",
          startedAt: "2026-12-06T11:59:00.000Z",
          finishedAt: "2026-12-06T12:00:00.000Z",
          channelsConfigured: 1,
          channelsRead: 1,
          channelsErrored: [],
          messagesScanned: 5,
          candidatesExtracted: 3,
          candidatesSubmitted: 2,
          candidatesSuppressedDedup: 1,
          candidatesSuppressedCooldown: 0,
          candidatesDeferredCap: 0,
          tipsClassified: { tip: 0, trick: 0, hack: 0, "event-info": 0, "patch-note": 0 },
          dropped: { moderation: 0, lowConfidence: 0, chatter: 0 },
          errorsByClass: {},
          modelLoaded: { name: "x", sha256Verified: true, loadMs: 5 },
        },
      };
      writeFileSync(
        path.join(fx.dir, "data", "digests", "2026-12-06.md"),
        `# Digest\n<!--\nDIGEST_STATE_V1\n${JSON.stringify(digest)}\n-->\n`,
      );

      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const res = await runGetRedeemCodes({}, { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") });
      const byCode = new Map(res.codes.map((c) => [c.code, c]));

      const redeemedDup = byCode.get("REDEEMEDDUP")!;
      assert.equal(redeemedDup.lifecycleState, "successfully_redeemed");
      assert.equal(redeemedDup.successfullyRedeemed, true);
      assert.equal(redeemedDup.attempted, true);

      const knownUnattempted = byCode.get("KNOWNUNATTEMPTED")!;
      assert.equal(knownUnattempted.lifecycleState, "reported_only");
      assert.equal(knownUnattempted.attempted, false);
      assert.equal(knownUnattempted.lastKnownAttempt.validationStatus, "unverified_not_attempted");

      // Coarse digest `invalid-or-expired` lacks per-account detail (could be LEVEL_TOO_LOW),
      // so it must NOT fabricate `verified_invalid_or_expired` or `dead_invalid_or_expired`.
      const digestExpired = byCode.get("DIGESTEXPIRED")!;
      assert.equal(digestExpired.lifecycleState, "attempted_not_redeemed");
      assert.equal(digestExpired.lastKnownAttempt.validationStatus, "unknown");

      const digestUsed = byCode.get("DIGESTUSED")!;
      assert.equal(digestUsed.lifecycleState, "attempted_not_redeemed");
      assert.equal(digestUsed.lastKnownAttempt.validationStatus, "verified_already_used");
    } finally {
      fx.cleanup();
    }
  });

  it("derives validation truthfully from perAccountOutcome (LEVEL_TOO_LOW != dead) and selects newest attempt chronologically", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        [
          // LEVEL_TOO_LOW mapped by discordMonitor to coarse status `invalid-or-expired`
          JSON.stringify({
            value: "LEVELGATED",
            firstSeen: "2026-12-05T08:00:00.000Z",
            lastAttempted: "2026-12-05T09:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.9,
            status: "invalid-or-expired",
            source: {
              messageId: "111111111111111300",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-05T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111300",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-1",
                outcome: "LEVEL_TOO_LOW",
                attemptedAt: "2026-12-05T09:00:00.000Z",
              },
            ],
          }),
          // Redeemed earlier, then later attempted and reported CODE_ALREADY_USED
          JSON.stringify({
            value: "REDEEMEDTHENUSED",
            firstSeen: "2026-12-01T08:00:00.000Z",
            lastAttempted: "2026-12-01T09:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "redeemed",
            source: {
              messageId: "111111111111111301",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-01T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111301",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-1",
                outcome: "CODE_REDEEMED",
                attemptedAt: "2026-12-01T09:00:00.000Z",
              },
            ],
          }),
          JSON.stringify({
            value: "REDEEMEDTHENUSED",
            firstSeen: "2026-12-05T08:00:00.000Z",
            lastAttempted: "2026-12-05T10:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "code-already-used",
            source: {
              messageId: "111111111111111302",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-05T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111302",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-2",
                outcome: "CODE_ALREADY_USED",
                attemptedAt: "2026-12-05T10:00:00.000Z",
              },
            ],
          }),
          // Same candidate row contains mixed outcomes on separate accounts:
          // an older redemption must not override a newer invalid/expired result.
          JSON.stringify({
            value: "MIXEDOUTCOMES",
            firstSeen: "2026-12-01T08:00:00.000Z",
            lastAttempted: "2026-12-05T11:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "invalid-or-expired",
            source: {
              messageId: "111111111111111303",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-05T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111303",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-1",
                outcome: "CODE_REDEEMED",
                attemptedAt: "2026-12-01T09:00:00.000Z",
              },
              {
                accountName: "Alt",
                runId: "run-2",
                outcome: "CODE_INVALID_OR_EXPIRED",
                attemptedAt: "2026-12-05T11:00:00.000Z",
              },
            ],
          }),
          JSON.stringify({
            value: "SAMESUCCESRUN",
            firstSeen: "2026-12-05T08:00:00.000Z",
            lastAttempted: "2026-12-05T12:00:00.000Z",
            suppressedUntil: null,
            extractionConfidence: 0.95,
            status: "redeemed",
            source: {
              messageId: "111111111111111304",
              channelId: "222222222222222222",
              channelLabel: "promo-codes",
              timestamp: "2026-12-05T08:00:00.000Z",
              jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111304",
            },
            perAccountOutcome: [
              {
                accountName: "Main",
                runId: "run-same",
                outcome: "LEVEL_TOO_LOW",
                attemptedAt: "2026-12-05T12:00:00.000Z",
              },
              {
                accountName: "Alt",
                runId: "run-same",
                outcome: "CODE_REDEEMED",
                attemptedAt: "2026-12-05T12:00:00.000Z",
              },
            ],
          }),
        ].join("\n") + "\n",
      );

      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const res = await runGetRedeemCodes(
        {},
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      const byCode = new Map(res.codes.map((c) => [c.code, c]));

      const levelGated = byCode.get("LEVELGATED")!;
      assert.equal(levelGated.lifecycleState, "attempted_not_redeemed");
      assert.equal(levelGated.lastKnownAttempt.outcome, "LEVEL_TOO_LOW");
      assert.equal(levelGated.lastKnownAttempt.validationStatus, "unknown");

      const redeemedThenUsed = byCode.get("REDEEMEDTHENUSED")!;
      assert.equal(redeemedThenUsed.successfullyRedeemed, true);
      assert.equal(redeemedThenUsed.lastKnownAttempt.outcome, "CODE_ALREADY_USED");
      assert.equal(redeemedThenUsed.lastKnownAttempt.attemptedAt, "2026-12-05T10:00:00.000Z");
      assert.equal(redeemedThenUsed.lastKnownAttempt.validationStatus, "verified_already_used");

      const mixedOutcomes = byCode.get("MIXEDOUTCOMES")!;
      assert.equal(mixedOutcomes.successfullyRedeemed, true);
      assert.equal(mixedOutcomes.lastKnownAttempt.outcome, "CODE_INVALID_OR_EXPIRED");
      assert.equal(mixedOutcomes.lastKnownAttempt.attemptedAt, "2026-12-05T11:00:00.000Z");
      assert.equal(mixedOutcomes.lastKnownAttempt.validationStatus, "verified_invalid_or_expired");

      const sameRun = byCode.get("SAMESUCCESRUN")!;
      assert.equal(sameRun.lifecycleState, "successfully_redeemed");
      assert.equal(sameRun.lastKnownAttempt.outcome, "CODE_REDEEMED");
      assert.equal(sameRun.lastKnownAttempt.accountCount, 2);

      // Empty fixture with all sources missing must report unavailable (not available empty catalog).
      const emptyFx = makeTempFixture();
      try {
        const emptyRes = await runGetRedeemCodes(
          {},
          { dataSource: new LocalFilesystemDataSource({ repoRoot: emptyFx.dir }), now: () => new Date("2026-12-06T23:00:00.000Z") },
        );
        assert.equal(emptyRes.availability, "unavailable");
      } finally {
        emptyFx.cleanup();
      }
    } finally {
      fx.cleanup();
    }
  });

  it("lets newer dead-code expiration override historical redemption while preserving successfullyRedeemed", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(path.join(fx.dir, "promo-codes.txt"), "REDEEMEDTHENDEAD\n");
      writeFileSync(
        path.join(fx.dir, "data", "discord", "candidates.jsonl"),
        JSON.stringify({
          value: "REDEEMEDTHENDEAD",
          firstSeen: "2026-12-01T08:00:00.000Z",
          lastAttempted: "2026-12-01T09:00:00.000Z",
          suppressedUntil: null,
          extractionConfidence: 0.95,
          status: "redeemed",
          source: {
            messageId: "111111111111111111",
            channelId: "222222222222222222",
            channelLabel: "promo-codes",
            timestamp: "2026-12-01T08:00:00.000Z",
            jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
          },
          perAccountOutcome: [
            {
              accountName: "Main",
              runId: "run-1",
              outcome: "REDEEMED",
              attemptedAt: "2026-12-01T09:00:00.000Z",
            },
          ],
        }) + "\n",
      );
      writeFileSync(
        path.join(fx.dir, "data", "promo-code-dead.json"),
        JSON.stringify({
          REDEEMEDTHENDEAD: {
            marked_dead_at: "2026-12-05T10:00:00.000Z",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Alt"],
          },
        }),
      );

      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const allRes = await runGetRedeemCodes(
        {},
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      const rec = allRes.codes.find((c) => c.code === "REDEEMEDTHENDEAD")!;
      assert.equal(rec.successfullyRedeemed, true);
      assert.equal(rec.attempted, true);
      assert.equal(rec.lifecycleState, "dead_invalid_or_expired");
      assert.equal(rec.lastKnownAttempt.outcome, "CODE_INVALID_OR_EXPIRED");
      assert.equal(rec.lastKnownAttempt.attemptedAt, "2026-12-05T10:00:00.000Z");
      assert.equal(rec.lastKnownAttempt.validationStatus, "verified_invalid_or_expired");

      const activeOnly = await runGetRedeemCodes(
        { status: "active_candidates" },
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(activeOnly.totalMatched, 0);

      const excludeDead = await runGetRedeemCodes(
        { includeDead: false },
        { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(excludeDead.totalMatched, 0);
    } finally {
      fx.cleanup();
    }
  });
});

describe("MCP tool: get_redeem_history", () => {
  it("reports unavailable or partial history for malformed table evidence", async () => {
    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        [
          "# Redeem history",
          "",
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| 2026-12-06 | 22:30 | Main | Daily Chest |",
        ].join("\n"),
      );
      let result = await runGetRedeemHistory(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          principal: OWNER_PRINCIPAL,
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");
      assert.equal(result.entries.length, 0);
      assert.ok(result.notes.some((note) => /no valid table separator/.test(note)));

      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        [
          "# Redeem history",
          "",
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          "| 2026-12-06 | 22:30 | Main | Daily Chest |",
          "| 2026-02-30 | 22:30 | Alt | Invalid |",
          "| 2026-12-06 | 24:00 | Alt | Invalid time |",
          "| 2026-12-06 | 23:00 | Main | |",
          "| 2026-12-06 | 23:30 | Main | truncated",
        ].join("\n"),
      );
      result = await runGetRedeemHistory(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          principal: OWNER_PRINCIPAL,
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "partial");
      assert.equal(result.entries.length, 1);
      assert.ok(result.notes.some((note) => /Skipped 4 malformed claim row/.test(note)));

      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        ["| --- | --- | --- | --- |"].join("\n"),
      );
      result = await runGetRedeemHistory(
        {},
        {
          dataSource: new LocalFilesystemDataSource({ repoRoot: fx.dir }),
          principal: OWNER_PRINCIPAL,
          now: () => new Date("2026-12-06T23:00:00.000Z"),
        },
      );
      assert.equal(result.availability, "unavailable");
    } finally {
      fx.cleanup();
    }
  });

  it("parses CRLF markdown rows, enforces account scoping, correlates runs, and redacts sensitive content", async () => {
    const fx = makeTempFixture();
    try {
      const fakeToken = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "secretSig12345678"].join(".");
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        [
          "# Redeem history",
          "",
          "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
          "| --- | --- | --- | --- |",
          `| 2026-12-06 | 22:30 | Main | Daily Chest ${fakeToken}, Officer \\| Pack player_id=999888777, Daily Chest password="prefix,private-suffix" |`,
          "| 2026-12-05 | 10:15 | Alt | Secret Alt Gift |",
          "| 2026-12-05 | 09:15 | main | Lowercase account gift |",
          "",
        ].join("\r\n"),
      );

      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          redeem: [
            {
              workflow: "redeem",
              runId: 777,
              correlationId: "cron-777",
              status: "completed",
              conclusion: "success",
              createdAt: "2026-12-06T22:28:00.000Z",
              startedAt: "2026-12-06T22:28:30.000Z",
              finishedAt: "2026-12-06T22:31:00.000Z",
              trigger: "schedule",
              businessResult: null,
            },
          ],
        },
      });

      // Scoped user sees ONLY Main, never Alt, and redaction strips JWT + player_id.
      const scoped = await runGetRedeemHistory(
        {},
        { dataSource: ds, principal: SCOPED_PRINCIPAL, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(scoped.availability, "available");
      assert.equal(scoped.dataFreshness, "live");
      assert.equal(scoped.accountScope, "scoped_allowlist");
      assert.equal(scoped.entries.length, 1);
      assert.equal(scoped.entries[0]!.account, "Main");
      assert.equal(scoped.entries[0]!.runProvenance.correlatedRunId, 777);
      assert.equal(scoped.entries[0]!.runProvenance.correlationId, "cron-777");
      const joined = scoped.entries[0]!.giftsClaimed.join(" ");
      assert.doesNotMatch(joined, /eyJhbGciOi/);
      assert.doesNotMatch(joined, /999888777/);
      assert.doesNotMatch(joined, /private-suffix/);
      assert.match(joined, /Officer \| Pack/);

      // Requesting another account explicitly is denied with 403 ACCOUNT_SCOPE_DENIED.
      await assert.rejects(
        () =>
          runGetRedeemHistory(
            { account: "Alt" },
            { dataSource: ds, principal: SCOPED_PRINCIPAL, now: () => new Date("2026-12-06T23:00:00.000Z") },
          ),
        (err: unknown) => err instanceof McpAuthError && err.status === 403 && err.code === "ACCOUNT_SCOPE_DENIED",
      );

      // Owner sees both Main and Alt, and date filters work.
      const ownerAll = await runGetRedeemHistory(
        { since: "2026-12-05", until: "2026-12-06" },
        { dataSource: ds, principal: OWNER_PRINCIPAL, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(ownerAll.entries.length, 3);
      assert.equal(ownerAll.accountScope, "owner_all");
    } finally {
      fx.cleanup();
    }
  });

  it("explicitly marks frozen main seed files as seed_empty rather than claiming empty live history", async () => {
    const parsed = parseRedeemHistoryMarkdown(
      "> This `main` copy is a frozen seed.\n\n| Date (UTC) | Time (UTC) | Account | Gifts claimed |\n| --- | --- | --- | --- |\n",
    );
    assert.equal(parsed.isSeedFile, true);
    assert.equal(parsed.rows.length, 0);

    const fx = makeTempFixture();
    try {
      writeFileSync(
        path.join(fx.dir, "docs", "redeem-history.md"),
        "> This `main` copy is a frozen seed.\n\n| Date (UTC) | Time (UTC) | Account | Gifts claimed |\n| --- | --- | --- | --- |\n",
      );
      const ds = new LocalFilesystemDataSource({ repoRoot: fx.dir });
      const res = await runGetRedeemHistory(
        {},
        { dataSource: ds, principal: OWNER_PRINCIPAL, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(res.dataFreshness, "seed_empty");
      assert.equal(res.availability, "partial");
      assert.equal(res.entries.length, 0);
      assert.ok(res.notes.some((n) => n.includes("automation-state")));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects calendar-invalid since/until dates during schema validation", () => {
    assert.equal(GetRedeemHistoryInputSchema.safeParse({ since: "2026-99-99" }).success, false);
    assert.equal(GetRedeemHistoryInputSchema.safeParse({ until: "2026-02-30" }).success, false);
    assert.equal(
      GetRedeemHistoryInputSchema.safeParse({ since: "2026-12-06T25:00:00Z" }).success,
      false,
    );
    assert.equal(GetRedeemHistoryInputSchema.safeParse({ since: "2026-12-06" }).success, true);
    assert.equal(
      GetRedeemHistoryInputSchema.safeParse({ until: "2026-12-06T23:59:59Z" }).success,
      true,
    );
  });
});
