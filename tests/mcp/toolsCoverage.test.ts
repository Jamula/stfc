import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AuthenticatedPrincipal } from "../../src/mcp/auth.ts";
import type {
  McpDataSource,
  ReadFileOutcome,
  WorkflowRunSnapshot,
  WorkflowRunsOutcome,
} from "../../src/mcp/dataSource.ts";
import { parseOpsRestriction, runGetRedeemCodes } from "../../src/mcp/tools/getRedeemCodes.ts";
import {
  parseRedeemHistoryMarkdown,
  runGetRedeemHistory,
} from "../../src/mcp/tools/getRedeemHistory.ts";
import { runGetSystemHealth } from "../../src/mcp/tools/getSystemHealth.ts";

const NOW = new Date("2026-12-06T23:00:00.000Z");

const OWNER: AuthenticatedPrincipal = {
  principal: "cyrusjamula",
  authMethod: "bearer",
  scopes: ["mcp:read"],
  allowedAccounts: "*",
  isOwner: true,
};

const EMPTY_SCOPE: AuthenticatedPrincipal = {
  principal: "guest",
  authMethod: "bearer",
  scopes: ["mcp:read"],
  allowedAccounts: [],
  isOwner: false,
};

function provenance(source: string, status: "available" | "missing" | "unavailable" = "available") {
  return {
    source,
    origin: "local" as const,
    ref: "fixture",
    status,
    observedAt: status === "available" ? "2026-12-06T00:00:00.000Z" : null,
  };
}

function fileOutcome(
  source: string,
  spec: "missing" | "unavailable" | string | { status: "available"; content?: string },
): ReadFileOutcome {
  if (spec === "missing") {
    return { status: "missing", observedAt: null, provenance: provenance(source, "missing") };
  }
  if (spec === "unavailable") {
    return {
      status: "unavailable",
      observedAt: null,
      errorCode: "UPSTREAM_HTTP_ERROR",
      provenance: provenance(source, "unavailable"),
    };
  }
  if (typeof spec === "object") {
    return {
      status: "available",
      content: spec.content,
      observedAt: "2026-12-06T00:00:00.000Z",
      provenance: provenance(source),
    };
  }
  return {
    status: "available",
    content: spec,
    observedAt: "2026-12-06T00:00:00.000Z",
    provenance: provenance(source),
  };
}

function fakeSource(opts: {
  files?: Record<string, "missing" | "unavailable" | string | { status: "available"; content?: string }>;
  digests?: string[];
  digestStatus?: "available" | "missing" | "unavailable";
  runs?: Partial<Record<string, WorkflowRunSnapshot[] | "unavailable">>;
}): McpDataSource {
  return {
    origin: "local",
    async readTextFile(relativePath) {
      const spec = opts.files?.[relativePath];
      if (spec === undefined) return fileOutcome(relativePath, "missing");
      return fileOutcome(relativePath, spec);
    },
    async listDirectory(relativeDir) {
      if (relativeDir !== "data/digests") {
        return { status: "missing", files: [], provenance: provenance(relativeDir, "missing") };
      }
      const status = opts.digestStatus ?? "available";
      return {
        status,
        files: status === "available" ? (opts.digests ?? []) : [],
        errorCode: status === "unavailable" ? "UPSTREAM_HTTP_ERROR" : undefined,
        provenance: provenance(relativeDir, status),
      };
    },
    async listWorkflowRuns(workflow): Promise<WorkflowRunsOutcome> {
      const spec = opts.runs?.[workflow];
      if (spec === "unavailable" || spec === undefined) {
        return {
          status: "unavailable",
          runs: [],
          errorCode: "WORKFLOW_RUNS_UNAVAILABLE",
          provenance: provenance(`actions:${workflow}.yml`, "unavailable"),
        };
      }
      return {
        status: "available",
        runs: spec,
        provenance: provenance(`actions:${workflow}.yml`),
      };
    },
  };
}

function run(partial: Partial<WorkflowRunSnapshot> & Pick<WorkflowRunSnapshot, "workflow">): WorkflowRunSnapshot {
  return {
    runId: partial.runId ?? 1,
    correlationId: partial.correlationId ?? null,
    status: partial.status ?? "completed",
    conclusion: partial.conclusion ?? null,
    createdAt: partial.createdAt ?? "2026-12-06T22:00:00.000Z",
    startedAt: partial.startedAt ?? partial.createdAt ?? "2026-12-06T22:00:00.000Z",
    finishedAt: partial.finishedAt ?? partial.createdAt ?? "2026-12-06T22:00:00.000Z",
    trigger: partial.trigger ?? "workflow_dispatch",
    headBranch: partial.headBranch ?? "main",
    businessResult: partial.businessResult ?? null,
    ...partial,
  };
}

function candidate(value: string, status: string, lastAttempted: string | null, outcomes: unknown[] = []) {
  return {
    value,
    firstSeen: "2026-12-01T00:00:00.000Z",
    lastAttempted,
    suppressedUntil: null,
    extractionConfidence: 0.8,
    status,
    source: {
      messageId: "111111111111111111",
      channelId: "222222222222222222",
      channelLabel: "promo-codes",
      timestamp: "2026-12-01T00:00:00.000Z",
      jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/111111111111111111",
    },
    perAccountOutcome: outcomes,
  };
}

function digestMarkdown(failed: Array<{ code: string; outcome: string }>): string {
  const state = {
    date: "2026-12-06",
    generatedAt: "2026-12-06T12:00:00.000Z",
    codes: {
      redeemed: [],
      failed: failed.map((item) => ({
        code: item.code,
        outcome: item.outcome,
        source: {
          channelLabel: "promo-codes",
          timestamp: "2026-12-06T11:00:00.000Z",
          jumpLink: "https://discord.com/channels/999999999999999999/222222222222222222/333333333333333333",
        },
      })),
      alreadyKnown: [],
      deferredCap: [],
    },
    health: {
      finishedAt: "2026-12-06T12:00:00.000Z",
      channelsErrored: [],
      errorsByClass: {},
    },
  };
  return `<!--\nDIGEST_STATE_V1\n${JSON.stringify(state)}\n-->`;
}

const ALLOWLIST = JSON.stringify({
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
});

function cursor(lastRunAt: string): string {
  return JSON.stringify({
    "234567890123456789": {
      channelLabel: "promo-codes",
      lastMessageId: "345678901234567890",
      lastTimestamp: lastRunAt,
      lastRunId: "run-1",
      lastRunAt,
    },
  });
}

describe("MCP tool coverage gaps", () => {
  it("parses exact Ops restrictions and the remaining code evidence branches", async () => {
    assert.deepEqual(parseOpsRestriction("Ops 40"), { raw: "Ops 40", minOps: 40, maxOps: 40 });
    assert.deepEqual(parseOpsRestriction("Ops 10–20"), { raw: "Ops 10-20", minOps: 10, maxOps: 20 });

    const attemptedAt = "2026-12-05T09:00:00.000Z";
    const source = fakeSource({
      files: {
        "promo-codes.txt": "DUPCODE\nDUPCODE\nEXACTOPS # Ops 40\n",
        "data/promo-code-dead.json": JSON.stringify({
          BADDEAD: {
            marked_dead_at: "yesterday",
            first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
            accounts_tried: ["Main"],
          },
        }),
        "data/discord/candidates.jsonl": [
          "{not-json",
          JSON.stringify(candidate("REDEEMNO", "redeemed", attemptedAt)),
          JSON.stringify(candidate("USEDNO", "code-already-used", attemptedAt)),
          JSON.stringify(candidate("TRANSNO", "transient-failure", attemptedAt)),
          JSON.stringify(candidate("PENDNO", "pending", attemptedAt)),
          JSON.stringify(candidate("TRANACCT", "invalid-or-expired", attemptedAt, [
            {
              accountName: "Main",
              runId: "run-t",
              outcome: "TRANSIENT",
              attemptedAt,
            },
          ])),
        ].join("\n"),
        "data/discord/cooldowns.json": JSON.stringify({
          REDEEMNO: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: [],
          },
          DEADCD: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
          },
          USEDCD: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: [" code_already_used "],
          },
          TOKCD: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: ["TOKEN_EXPIRED"],
          },
          ERRCD: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: ["ERROR"],
          },
          LOWCD: {
            firstFailedAt: attemptedAt,
            lastFailedAt: attemptedAt,
            suppressedUntil: "2026-12-07T00:00:00.000Z",
            failureOutcomes: ["LEVEL_TOO_LOW"],
          },
        }),
        "data/discord/suppression.json": JSON.stringify({
          ALLOWONLY: {
            action: "allow",
            reason: "operator kept",
            addedAt: "2026-12-01T00:00:00.000Z",
            addedBy: "cyrusjamula",
          },
        }),
        "data/digests/2026-12-06.md": digestMarkdown([
          { code: "FAILDEAD", outcome: "code_invalid_or_expired" },
        ]),
        "data/digests/2026-12-05.md": "unavailable",
      },
      digests: ["2026-12-05.md", "2026-12-06.md"],
    });

    const result = await runGetRedeemCodes(
      { status: "all", includeDead: true, limit: 50 },
      { dataSource: source, now: () => NOW },
    );
    const byCode = new Map(result.codes.map((code) => [code.code, code]));
    assert.equal(byCode.get("EXACTOPS")?.reportedOpsRestriction?.raw, "Ops 40");
    assert.equal(byCode.get("DUPCODE")?.lifecycleState, "reported_only");
    assert.equal(byCode.get("REDEEMNO")?.lastKnownAttempt.validationStatus, "verified_redeemed");
    assert.equal(byCode.get("USEDNO")?.lastKnownAttempt.validationStatus, "verified_already_used");
    assert.equal(byCode.get("TRANSNO")?.lastKnownAttempt.validationStatus, "attempt_failed_transient");
    assert.equal(byCode.get("PENDNO")?.lastKnownAttempt.validationStatus, "unknown");
    assert.equal(byCode.get("TRANACCT")?.lastKnownAttempt.validationStatus, "attempt_failed_transient");
    assert.equal(byCode.get("FAILDEAD")?.lifecycleState, "dead_invalid_or_expired");
    assert.equal(byCode.get("DEADCD")?.lastKnownAttempt.validationStatus, "verified_invalid_or_expired");
    assert.equal(byCode.get("USEDCD")?.lastKnownAttempt.validationStatus, "verified_already_used");
    assert.equal(byCode.get("TOKCD")?.lastKnownAttempt.validationStatus, "attempt_failed_transient");
    assert.equal(byCode.get("ERRCD")?.lastKnownAttempt.validationStatus, "attempt_failed_transient");
    assert.equal(byCode.get("LOWCD")?.lastKnownAttempt.validationStatus, "unknown");
    assert.equal(byCode.get("ALLOWONLY")?.lifecycleState, "unknown");
    assert.equal(byCode.get("ALLOWONLY")?.lastKnownAttempt.validationStatus, "unknown");
    assert.ok(result.notes.some((note) => note.includes("duplicate")));
    assert.ok(result.notes.some((note) => note.includes("cooldowns.json could not be parsed") || note.includes("dead-code")));
    assert.ok(byCode.get("REDEEMNO")?.sources.some((item) => item.kind === "cooldown"));

    const filtered = await runGetRedeemCodes(
      { status: "reported_only", code: "dupcode", includeDead: false },
      { dataSource: source, now: () => NOW },
    );
    assert.deepEqual(filtered.codes.map((code) => code.code), ["DUPCODE"]);
  });

  it("reports cooldown and suppression parse failures without hiding promo codes", async () => {
    const brokenCooldown = await runGetRedeemCodes({}, {
      dataSource: fakeSource({
        files: {
          "promo-codes.txt": "KEEPCODE\n",
          "data/discord/cooldowns.json": "{",
          "data/discord/suppression.json": "{",
          "data/promo-code-dead.json": "{",
        },
      }),
      now: () => NOW,
    });
    assert.equal(brokenCooldown.codes[0]?.code, "KEEPCODE");
    assert.ok(brokenCooldown.notes.some((note) => note.includes("cooldowns.json could not be parsed")));
    assert.ok(brokenCooldown.notes.some((note) => note.includes("suppression.json could not be parsed")));

    const schemaFail = await runGetRedeemCodes({}, {
      dataSource: fakeSource({
        files: {
          "promo-codes.txt": "KEEPCODE\n",
          "data/discord/cooldowns.json": JSON.stringify({ BAD: { nope: true } }),
          "data/discord/suppression.json": JSON.stringify({ BAD: { action: "deny" } }),
        },
      }),
      now: () => NOW,
    });
    assert.ok(schemaFail.notes.some((note) => note.includes("cooldowns.json failed schema validation")));
    assert.ok(schemaFail.notes.some((note) => note.includes("suppression.json failed schema validation")));
  });

  it("covers redeem history parser rejects, missing files, and empty account scope", async () => {
    const mismatched = parseRedeemHistoryMarkdown([
      "| Wrong | Header | Columns | Extra |",
      "| --- | --- | --- | --- |",
      "| 2026-01-01 | 00:00 | Main | Gift |",
    ].join("\n"));
    assert.equal(mismatched.tableFound, false);

    const parsed = parseRedeemHistoryMarkdown([
      "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
      "| --- | --- | --- | --- |",
      "2026-01-01 incomplete",
      "| only | two |",
      "| 2026-13-40 | 99:99 |  |  |",
      "| 2026-01-02 | 01:15 | Main | Gift \\| Extra |",
      "",
    ].join("\n"));
    assert.equal(parsed.tableFound, true);
    assert.equal(parsed.malformedRowCount, 3);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.giftsClaimed[0], "Gift | Extra");

    const unavailable = await runGetRedeemHistory({}, {
      dataSource: fakeSource({ files: { "docs/redeem-history.md": "unavailable" } }),
      principal: OWNER,
      now: () => NOW,
    });
    assert.equal(unavailable.availability, "unavailable");
    assert.match(unavailable.notes[0] ?? "", /unavailable/);
    assert.equal(unavailable.accountScope, "owner_all");

    const missing = await runGetRedeemHistory({}, {
      dataSource: fakeSource({
        files: { "docs/redeem-history.md": { status: "available" } },
      }),
      principal: { ...OWNER, allowedAccounts: ["Main"] },
      now: () => NOW,
    });
    assert.match(missing.notes[0] ?? "", /not found/);
    assert.equal(missing.accountScope, "scoped_allowlist");

    const history = [
      "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
      "| --- | --- | --- | --- |",
      "| 2026-06-01 | 12:00 | Main | Daily Chest |",
    ].join("\n");
    const emptyScope = await runGetRedeemHistory(
      { since: "2026-01-01T00:00:00Z", until: "2026-12-31" },
      {
        dataSource: fakeSource({ files: { "docs/redeem-history.md": history } }),
        principal: EMPTY_SCOPE,
        now: () => NOW,
      },
    );
    assert.equal(emptyScope.totalMatched, 0);
    assert.ok(emptyScope.notes.some((note) => note.includes("no account scopes")));
  });

  it("covers remaining system-health status branches", async () => {
    const degradedCases = [
      "null",
      "[]",
      JSON.stringify({ version: 4, accounts: {} }),
      JSON.stringify({ version: 2, accounts: { Main: null } }),
      JSON.stringify({ version: 1, accounts: { Main: { gift: "bad" } } }),
      JSON.stringify({ version: 2, accounts: { Main: { gift: { streak: 0, title: "x" } } } }),
      JSON.stringify({ version: 2, accounts: { Main: { gift: ["not-an-object"] } } }),
      "{",
    ];
    for (const content of degradedCases) {
      const health = await runGetSystemHealth({}, {
        dataSource: fakeSource({
          files: { "data/redeem-degraded-state.json": content },
        }),
        now: () => NOW,
      });
      assert.equal(health.subsystems.redeem.status, "degraded");
      assert.match(health.subsystems.redeem.summary, /malformed/);
    }

    const infra = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        files: {
          "docs/redeem-history.md": [
            "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
            "| --- | --- | --- | --- |",
            "| 2026-12-06 | 22:00 | Main | Chest |",
          ].join("\n"),
          "data/redeem-degraded-state.json": JSON.stringify({ version: 3, accounts: {} }),
        },
        runs: {
          redeem: [run({
            workflow: "redeem",
            conclusion: "success",
            businessResult: { claimed: 1, redeemed: 0, infra_errors: ["timeout"] },
          })],
        },
      }),
      now: () => NOW,
    });
    assert.equal(infra.subsystems.redeem.status, "degraded");
    assert.match(infra.subsystems.redeem.summary, /conclusion/);

    const historyStale = await runGetSystemHealth(
      { staleThresholdsHours: { redeem: 1 } },
      {
        dataSource: fakeSource({
          files: {
            "docs/redeem-history.md": [
              "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
              "| --- | --- | --- | --- |",
              "| 2020-01-01 | 00:00 | Main | Old Chest |",
            ].join("\n"),
          },
          runs: { redeem: [] },
        }),
        now: () => NOW,
      },
    );
    assert.equal(historyStale.subsystems.redeem.status, "stale");
    assert.match(historyStale.subsystems.redeem.summary, /history entry is stale/);

    const historyOnly = await runGetSystemHealth(
      { includeSubsystemDetails: false },
      {
        dataSource: fakeSource({
          files: {
            "docs/redeem-history.md": [
              "| Date (UTC) | Time (UTC) | Account | Gifts claimed |",
              "| --- | --- | --- | --- |",
              "| 2026-12-06 | 22:30 | Main | Fresh Chest |",
            ].join("\n"),
          },
          runs: { redeem: [] },
        }),
        now: () => NOW,
      },
    );
    assert.equal(historyOnly.subsystems.redeem.status, "unknown");
    assert.match(historyOnly.subsystems.redeem.summary, /live redeem workflow run status is unavailable/);
    assert.deepEqual(historyOnly.subsystems.redeem.signals, {});
    assert.deepEqual(historyOnly.subsystems.discord.signals, {});
    assert.deepEqual(historyOnly.subsystems.dashboard.signals, {});
    assert.deepEqual(historyOnly.subsystems.tokenSource.signals, {});

    const allowlistSchema = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        files: {
          "config/discord-allowlist.json": JSON.stringify({ version: 1, entries: "nope" }),
          "data/discord/cursors.json": "{",
        },
      }),
      now: () => NOW,
    });
    assert.equal(allowlistSchema.subsystems.discord.status, "degraded");
    assert.match(allowlistSchema.subsystems.discord.summary, /failed schema validation/);

    const allowlistParse = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        files: {
          "config/discord-allowlist.json": "{",
          "data/discord/cursors.json": JSON.stringify({ "not-a-snowflake": {} }),
        },
      }),
      now: () => NOW,
    });
    assert.equal(allowlistParse.subsystems.discord.status, "degraded");

    const discordStale = await runGetSystemHealth(
      { staleThresholdsHours: { discord: 1 } },
      {
        dataSource: fakeSource({
          files: {
            "config/discord-allowlist.json": ALLOWLIST,
            "data/discord/cursors.json": cursor("2020-01-01T00:00:00.000Z"),
          },
          runs: { "discord-monitor": [] },
        }),
        now: () => NOW,
      },
    );
    assert.equal(discordStale.subsystems.discord.status, "stale");
    assert.match(discordStale.subsystems.discord.summary, /monitor signal is stale/);

    const discordUnknown = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        files: {
          "config/discord-allowlist.json": ALLOWLIST,
          "data/discord/cursors.json": cursor("2026-12-06T22:00:00.000Z"),
        },
        runs: { "discord-monitor": [] },
      }),
      now: () => NOW,
    });
    assert.equal(discordUnknown.subsystems.discord.status, "unknown");
    assert.match(discordUnknown.subsystems.discord.summary, /cannot be verified/);

    const noDeploy = await runGetSystemHealth({}, {
      dataSource: fakeSource({ runs: { "swa-deploy": [] } }),
      now: () => NOW,
    });
    assert.match(noDeploy.subsystems.dashboard.summary, /No production swa-deploy/);

    const failedDeploy = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        runs: {
          "swa-deploy": [run({
            workflow: "swa-deploy",
            trigger: "push",
            conclusion: "failure",
            unexpectedFailedJobNames: [],
          })],
        },
      }),
      now: () => NOW,
    });
    assert.equal(failedDeploy.subsystems.dashboard.status, "degraded");
    assert.match(failedDeploy.subsystems.dashboard.summary, /ended with conclusion/);

    const skippedDeploy = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        runs: {
          "swa-deploy": [run({
            workflow: "swa-deploy",
            trigger: "push",
            conclusion: "success",
            deployJobConclusion: "skipped",
            deploymentBlockedJobConclusion: "success",
            unexpectedFailedJobNames: [],
          })],
        },
      }),
      now: () => NOW,
    });
    assert.equal(skippedDeploy.subsystems.dashboard.status, "skipped");
    assert.match(skippedDeploy.subsystems.dashboard.summary, /deploy job skipped/);

    const pendingDeploy = await runGetSystemHealth({}, {
      dataSource: fakeSource({
        runs: {
          "swa-deploy": [run({
            workflow: "swa-deploy",
            trigger: "push",
            status: "in_progress",
            conclusion: null,
            createdAt: "2026-12-06T22:30:00.000Z",
            finishedAt: null,
          })],
        },
      }),
      now: () => NOW,
    });
    assert.equal(pendingDeploy.subsystems.dashboard.status, "unknown");
    assert.match(pendingDeploy.subsystems.dashboard.summary, /in_progress/);
  });
});
