import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  TCO_ALERT_THRESHOLDS,
  collectWorkflowInventory,
  evaluateTcoAlerts,
  formatRedactedTcoSummary,
  redactTcoText,
  type TcoTelemetrySnapshot,
} from "../../scripts/tco-monitor.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function makeHealthySnapshot(
  overrides: Partial<TcoTelemetrySnapshot> = {},
): TcoTelemetrySnapshot {
  return {
    capturedAt: "2026-12-06T23:07:00Z",
    repoVisibility: "public",
    actionsCacheBytes: 1_142_752_218,
    retainedRunsCount: 104,
    gameStateSizeMb: 0,
    azureActualSpendUsd: null,
    azureForecastSpendUsd: null,
    r2StorageGb: null,
    r2ClassAOpsMonthly: null,
    ...overrides,
  };
}

describe("TCO monitoring helper and repository invariants (#455)", () => {
  it("documents every active workflow file in docs/TCO-AND-CONSOLIDATION.md and links it from ARCHITECTURE.md", () => {
    const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
    const inventory = collectWorkflowInventory(workflowsDir);
    assert.ok(inventory.length > 0, "expected active workflows under .github/workflows/");
    assert.deepEqual(
      inventory.filter((wf) => wf.file.startsWith("squad-") || wf.file === "sync-squad-labels.yml"),
      [],
      "retired Squad workflows must not reappear in active inventory",
    );

    const tcoDoc = readFileSync(
      path.join(REPO_ROOT, "docs", "TCO-AND-CONSOLIDATION.md"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const archDoc = readFileSync(
      path.join(REPO_ROOT, "docs", "ARCHITECTURE.md"),
      "utf8",
    ).replace(/\r\n/g, "\n");

    const workflowRows = tcoDoc
      .split("\n")
      .filter((line) => /^\| `[^`]+\.yml` \|/.test(line));
    assert.equal(
      workflowRows.length,
      inventory.length,
      "the TCO workflow table must contain exactly one row per active workflow file",
    );

    for (const wf of inventory) {
      const rows = workflowRows.filter((line) => line.startsWith(`| \`${wf.file}\` |`));
      assert.equal(
        rows.length,
        1,
        `docs/TCO-AND-CONSOLIDATION.md must have exactly one workflow row for ${wf.file}`,
      );
      for (const trigger of wf.triggers) {
        assert.ok(
          rows[0]?.includes(trigger),
          `${wf.file} row must document trigger ${trigger}`,
        );
      }
      for (const cron of wf.crons) {
        assert.ok(
          rows[0]?.includes(cron),
          `${wf.file} row must document cron ${cron}`,
        );
      }
    }

    assert.match(archDoc, /TCO-AND-CONSOLIDATION\.md/);
    assert.match(tcoDoc, /Verified actual/i);
    assert.match(tcoDoc, /Free within caps/i);
    assert.match(tcoDoc, /Estimated/i);
    assert.match(tcoDoc, /Unknown/i);
    assert.match(tcoDoc, /Sensitivity analysis/i);
    assert.match(tcoDoc, /Zero-service-change baseline/i);
    assert.equal(
      redactTcoText(tcoDoc),
      tcoDoc,
      "docs/TCO-AND-CONSOLIDATION.md must not contain unredacted billing IDs, emails, or secrets",
    );
  });

  it("keeps gameStateWarnMb aligned with storage-size-monitor.yml THRESHOLD", () => {
    const workflow = readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "storage-size-monitor.yml"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    assert.match(
      workflow,
      new RegExp(`THRESHOLD=${TCO_ALERT_THRESHOLDS.gameStateWarnMb}\\b`),
      "TCO_ALERT_THRESHOLDS.gameStateWarnMb must match storage-size-monitor.yml",
    );
  });

  it("reports OK with explicit unknowns when measured GitHub metrics are within caps and cloud billing is unconnected", () => {
    const snapshot = makeHealthySnapshot();
    const evaluation = evaluateTcoAlerts(snapshot);

    assert.equal(evaluation.status, "ok");
    assert.deepEqual(evaluation.alerts, []);
    assert.equal(evaluation.unknowns.length, 4);
    assert.ok(evaluation.unknowns.some((u) => /Azure monthly actual spend/i.test(u)));
    assert.ok(evaluation.unknowns.some((u) => /Cloudflare R2 stfc-game-state/i.test(u)));
  });

  it("raises warnings when cost, cache, run-history, or storage thresholds are met", () => {
    const snapshot = makeHealthySnapshot({
      actionsCacheBytes: TCO_ALERT_THRESHOLDS.actionsCacheWarnBytes,
      retainedRunsCount: TCO_ALERT_THRESHOLDS.retainedRunsWarnCount,
      gameStateSizeMb: TCO_ALERT_THRESHOLDS.gameStateWarnMb,
      azureActualSpendUsd: TCO_ALERT_THRESHOLDS.azureActualSpendWarnUsd,
      azureForecastSpendUsd: TCO_ALERT_THRESHOLDS.azureForecastSpendWarnUsd,
      r2StorageGb: TCO_ALERT_THRESHOLDS.r2StorageWarnGb,
      r2ClassAOpsMonthly: TCO_ALERT_THRESHOLDS.r2ClassAOpsWarnMonthly,
    });
    const evaluation = evaluateTcoAlerts(snapshot);

    assert.equal(evaluation.status, "warning");
    assert.equal(evaluation.unknowns.length, 0);
    assert.equal(evaluation.alerts.length, 7);
    assert.deepEqual(
      evaluation.alerts.map((alert) => alert.metric),
      [
        "active_caches_size_in_bytes",
        "retained_workflow_runs",
        "data/discord/game-state",
        "monthly_actual_spend_usd",
        "monthly_forecast_spend_usd",
        "stfc-game-state storage",
        "monthly_class_a_ops",
      ],
    );
  });

  it("redacts Azure/GitHub/Cloudflare billing identifiers, credentials, and private STFC game details", () => {
    // Construct synthetic sensitive strings dynamically so repository secret scanners never see literal fixtures.
    const fakeSubId = ["12345678", "90ab", "cdef", "1234", "567890abcdef"].join("-");
    const fakeJwt = ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlMTIzNDU"].join(".");
    const fakeOpaqueSingle = ["opaque", "SingleQuoted", "SecretValue987654"].join("");
    const fakeOpaqueDouble = ["opaque", "DoubleQuoted", "SecretValue654321"].join("");
    const fakeOpaqueUnquoted = ["opaque", "Unquoted", "SecretValue321098"].join("");
    const fakeGhPat = ["ghp", "_", "A".repeat(36)].join("");
    const fakeAccountKey = ["AccountKey", "=", "SuperSecretStorageKeyBase64Value=="].join("");
    const fakeJsonAccountKey = ["JsonStorageKey", "Base64Secret99=="].join("");
    const fakeCfToken = ["cfOpaqueApiToken", "Value987654321"].join("");
    const fakePwaKey = ["pwaOpaqueTokenApiKey", "Value123456789"].join("");
    const fakeR2AccountId = ["f0e1d2c3b4a5", "968778695a4b3c2d1e0f"].join("");
    const fakeCfAccount = ["cloudflare_account_id", "=", "a1b2c3d4e5f678901234567890abcdef"].join("");
    const fakeEmail = ["operator", "@", "example.com"].join("");
    const fakeGameDetails = [
      `"account_${"id"}": 987654321`,
      `"alliance_${"id"}": 54321`,
      `"bal${"ance"}": 123456`,
    ].join(", ");
    const fakeShortGameDetails = `{"bal${"ance"}":123, 'account_${"id"}':'7654321'}`;
    const fakeAzureClientId = ["aaaaaaaa", "1111", "2222", "3333", "bbbbbbbbbbbb"].join("-");
    const fakeAzureTenantId = ["cccccccc", "4444", "5555", "6666", "dddddddddddd"].join("-");
    const fakeAzureSubscriptionId = ["eeeeeeee", "7777", "8888", "9999", "ffffffffffff"].join("-");
    const fakeAzureMigrationClientId = ["11111111", "aaaa", "bbbb", "cccc", "222222222222"].join("-");
    const fakePrivateKey = [
      ["-----BEGIN ", "RSA PRIVATE KEY", "-----"].join(""),
      "multilinePrivateKeyBodyMustNotLeak",
      ["-----END ", "RSA PRIVATE KEY", "-----"].join(""),
    ].join("\n");
    const fakeEscapedSecret = JSON.stringify({
      client_secret: `opaque"quoted"${"suffix123456"}`,
    });
    const fakeTruncatedDoubleAuth = ["opaqueTruncated", "DoubleAuth123"].join("");
    const fakeTruncatedSingleAuth = ["opaqueTruncated", "SingleAuth456"].join("");
    const fakeAccounts = JSON.stringify([
      { name: `Private${"Operator"}`, account_id: "owner-stfc-account" },
    ]);

    const snapshot = makeHealthySnapshot({
      notes: [
        `Azure resource /subscriptions/${fakeSubId}/resourceGroups/stfc-control-panel-rg`,
        `Authorization: Bearer ${fakeJwt}`,
        `Header Authorization: 'Bearer ${fakeOpaqueSingle}', status=ok`,
        `Header "authorization": "Bearer ${fakeOpaqueDouble}", status=ok`,
        `Header Authorization: Bearer ${fakeOpaqueUnquoted} status=ok`,
        `Env CLOUDFLARE_API_TOKEN=${fakeCfToken} PWA_TOKEN_API_KEY='${fakePwaKey}'`,
        `Json {"AccountKey":"${fakeJsonAccountKey}"}`,
        `R2 endpoint https://${fakeR2AccountId}.r2.cloudflarestorage.com/stfc-game-state/2026-12-06/shot.png`,
        `Standalone token ${fakeJwt}`,
        `Token ${fakeGhPat} and ${fakeAccountKey}`,
        `${fakeCfAccount} contact ${fakeEmail}`,
        `Private game payload {${fakeGameDetails}}`,
        `Short/single-quoted payload ${fakeShortGameDetails}`,
        `Azure OIDC AZURE_CLIENT_ID=${fakeAzureClientId} AZURE_TENANT_ID=${fakeAzureTenantId}`,
        `Azure subscription AZURE_SUBSCRIPTION_ID=${fakeAzureSubscriptionId}`,
        `Azure migration AZURE_MIGRATION_CLIENT_ID=${fakeAzureMigrationClientId}`,
        `Private key AUTO_MERGE_APP_PRIVATE_KEY=${fakePrivateKey}\npost_key=visible`,
        `YAML key AUTO_MERGE_APP_PRIVATE_KEY: |\n  ${fakePrivateKey.replaceAll("\n", "\n  ")}\npost_yaml=visible`,
        "R2 credentials STFC_R2_ACCESS_KEY_ID=private-r2-key STFC_R2_SECRET_ACCESS_KEY=private-r2-secret",
        "Token coordinates AZURE_TOKEN_STORAGE_ACCOUNT=privateaccount AZURE_TOKEN_CONTAINER=privatecontainer AZURE_TOKEN_BLOB=private/accounts.json",
        "Refresh STFC_ACCOUNT_REFRESH={\"token\":\"private-refresh-token\"}",
        `Escaped JSON ${fakeEscapedSecret}`,
        `Structured STFC_ACCOUNTS=${fakeAccounts}`,
        `Truncated double {"Authorization":"Bearer ${fakeTruncatedDoubleAuth}`,
        `Truncated single {'Authorization':'Bearer ${fakeTruncatedSingleAuth}`,
        "Public host cdn-nv3-webstore-api.startrek.digitgaming.com stays intact",
      ],
    });

    const summary = formatRedactedTcoSummary(snapshot, evaluateTcoAlerts(snapshot));

    for (const forbidden of [
      fakeSubId,
      fakeJwt,
      fakeOpaqueSingle,
      fakeOpaqueDouble,
      fakeOpaqueUnquoted,
      fakeGhPat,
      fakeCfToken,
      fakePwaKey,
      fakeJsonAccountKey,
      fakeR2AccountId,
      "SuperSecretStorageKeyBase64Value==",
      "a1b2c3d4e5f678901234567890abcdef",
      fakeEmail,
      "987654321",
      "7654321",
      "54321",
      "123456",
      ":123",
      fakeAzureClientId,
      fakeAzureTenantId,
      fakeAzureSubscriptionId,
      fakeAzureMigrationClientId,
      "multilinePrivateKeyBodyMustNotLeak",
      "private-r2-key",
      "private-r2-secret",
      "privateaccount",
      "privatecontainer",
      "private/accounts.json",
      "private-refresh-token",
      'opaque\\"quoted\\"suffix123456',
      "PrivateOperator",
      "owner-stfc-account",
      fakeTruncatedDoubleAuth,
      fakeTruncatedSingleAuth,
    ]) {
      assert.ok(
        !summary.includes(forbidden),
        `Redacted TCO summary must never leak sensitive value: ${forbidden}`,
      );
    }

    assert.match(summary, /\[REDACTED-SUBSCRIPTION\]/);
    assert.match(summary, /\[REDACTED-ACCOUNT-ID\]/);
    assert.match(summary, /\[REDACTED-JWT\]/);
    assert.match(summary, /\[REDACTED-TOKEN\]/);
    assert.match(summary, /\[REDACTED-EMAIL\]/);
    assert.match(summary, /\[REDACTED\]/);
    const summaryLines = summary.split("\n");
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED], status=ok"));
    assert.ok(summaryLines.includes('- Header "authorization": [REDACTED], status=ok'));
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED] status=ok"));
    assert.ok(
      summaryLines.includes("- Env CLOUDFLARE_API_TOKEN=[REDACTED] PWA_TOKEN_API_KEY=[REDACTED]"),
    );
    assert.ok(summaryLines.includes('- Json {"AccountKey":[REDACTED]}'));
    assert.ok(
      summaryLines.includes(
        "- R2 endpoint https://[REDACTED-ACCOUNT-ID].r2.cloudflarestorage.com/stfc-game-state/2026-12-06/shot.png",
      ),
    );
    assert.ok(
      summaryLines.includes(
        `- Short/single-quoted payload {"bal${"ance"}":[REDACTED], 'account_${"id"}':[REDACTED]}`,
      ),
    );
    assert.ok(
      summary.includes(
        "Azure OIDC AZURE_CLIENT_ID=[REDACTED] AZURE_TENANT_ID=[REDACTED]",
      ),
    );
    assert.ok(
      summary.includes("Azure subscription AZURE_SUBSCRIPTION_ID=[REDACTED]"),
    );
    assert.ok(
      summary.includes("Azure migration AZURE_MIGRATION_CLIENT_ID=[REDACTED]"),
    );
    assert.ok(
      summary.includes("Private key AUTO_MERGE_APP_PRIVATE_KEY=[REDACTED]\npost_key=visible"),
    );
    assert.ok(
      summary.includes("YAML key AUTO_MERGE_APP_PRIVATE_KEY: [REDACTED]\npost_yaml=visible"),
    );
    assert.ok(
      summary.includes(
        "R2 credentials STFC_R2_ACCESS_KEY_ID=[REDACTED] STFC_R2_SECRET_ACCESS_KEY=[REDACTED]",
      ),
    );
    assert.ok(
      summary.includes(
        "Token coordinates AZURE_TOKEN_STORAGE_ACCOUNT=[REDACTED] AZURE_TOKEN_CONTAINER=[REDACTED] AZURE_TOKEN_BLOB=[REDACTED]",
      ),
    );
    assert.ok(
      summary.includes("Refresh STFC_ACCOUNT_REFRESH=[REDACTED]"),
    );
    assert.ok(
      summary.includes('Escaped JSON {"client_secret":[REDACTED]}'),
    );
    assert.ok(
      summary.includes("Structured STFC_ACCOUNTS=[REDACTED]"),
    );
    assert.ok(
      summary.includes('Truncated double {"Authorization":[REDACTED]'),
    );
    assert.ok(
      summary.includes("Truncated single {'Authorization':[REDACTED]"),
    );
    assert.ok(
      summaryLines.includes(
        "- Public host cdn-nv3-webstore-api.startrek.digitgaming.com stays intact",
      ),
    );
    assert.match(summary, /Unmeasured unknowns \(not guessed\)/);
  });
});
