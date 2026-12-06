import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  it("reports healthy when all subsystems have fresh passing signals and clean state", async () => {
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

      const okRun = (workflow: WorkflowRunSnapshot["workflow"]): WorkflowRunSnapshot => ({
        workflow,
        runId: 101,
        correlationId: `cron-${workflow}`,
        status: "completed",
        conclusion: "success",
        createdAt: "2026-12-06T22:30:00.000Z",
        startedAt: "2026-12-06T22:30:00.000Z",
        finishedAt: "2026-12-06T22:31:00.000Z",
        trigger: "schedule",
        businessResult: null,
      });

      const ds = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
          redeem: [okRun("redeem")],
          "discord-monitor": [okRun("discord-monitor")],
          "swa-deploy": [okRun("swa-deploy")],
          "refresh-token": [okRun("refresh-token")],
        },
      });

      const res = await runGetSystemHealth({}, { dataSource: ds, now: () => new Date("2026-12-06T23:00:00.000Z") });
      assert.equal(res.overallStatus, "healthy");
      assert.equal(res.subsystems.redeem.status, "healthy");
      assert.equal(res.subsystems.discord.status, "healthy");
      assert.equal(res.subsystems.dashboard.status, "healthy");
      assert.equal(res.subsystems.tokenSource.status, "healthy");
      assert.equal(res.subsystems.tokenSource.signals.secretAccessAttempted, false);
      assert.ok(res.provenance.length > 0);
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

      // Now add degraded gift state & stale refresh-token run.
      writeFileSync(
        path.join(fx.dir, "data", "redeem-degraded-state.json"),
        JSON.stringify({
          version: 3,
          accounts: {
            hashed_key_1: {
              bundle_42: { streak: 3, title: "Daily", nextAttemptAt: "2026-12-07T00:00:00.000Z" },
            },
          },
        }),
      );
      const staleDs = new LocalFilesystemDataSource({
        repoRoot: fx.dir,
        workflowRuns: {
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
              businessResult: null,
            },
          ],
        },
      });
      const degradedRes = await runGetSystemHealth(
        { staleThresholdsHours: { tokenSource: 12 } },
        { dataSource: staleDs, now: () => new Date("2026-12-06T23:00:00.000Z") },
      );
      assert.equal(degradedRes.subsystems.redeem.status, "degraded");
      assert.equal(degradedRes.subsystems.redeem.signals.activeBackoffCount, 1);
      assert.equal(degradedRes.subsystems.tokenSource.status, "stale");
      assert.equal(degradedRes.overallStatus, "degraded");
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

      const digestExpired = byCode.get("DIGESTEXPIRED")!;
      assert.equal(digestExpired.lifecycleState, "dead_invalid_or_expired");
      assert.equal(digestExpired.lastKnownAttempt.validationStatus, "verified_invalid_or_expired");

      const digestUsed = byCode.get("DIGESTUSED")!;
      assert.equal(digestUsed.lifecycleState, "attempted_not_redeemed");
      assert.equal(digestUsed.lastKnownAttempt.validationStatus, "verified_already_used");
    } finally {
      fx.cleanup();
    }
  });
});

describe("MCP tool: get_redeem_history", () => {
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
          `| 2026-12-06 | 22:30 | Main | Daily Chest ${fakeToken}, Officer \\| Pack player_id=999888777 |`,
          "| 2026-12-05 | 10:15 | Alt | Secret Alt Gift |",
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
      assert.equal(ownerAll.entries.length, 2);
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
});
