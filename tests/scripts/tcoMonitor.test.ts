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

    for (const wf of inventory) {
      assert.ok(
        tcoDoc.includes(`\`${wf.file}\``),
        `docs/TCO-AND-CONSOLIDATION.md must document active workflow ${wf.file}`,
      );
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
    const fakeCfAccount = ["cloudflare_account_id", "=", "a1b2c3d4e5f678901234567890abcdef"].join("");
    const fakeEmail = ["operator", "@", "example.com"].join("");
    const fakeGameDetails = [
      `"account_${"id"}": 987654321`,
      `"alliance_${"id"}": 54321`,
      `"bal${"ance"}": 123456`,
    ].join(", ");

    const snapshot = makeHealthySnapshot({
      notes: [
        `Azure resource /subscriptions/${fakeSubId}/resourceGroups/stfc-control-panel-rg`,
        `Authorization: Bearer ${fakeJwt}`,
        `Header Authorization: 'Bearer ${fakeOpaqueSingle}', status=ok`,
        `Header "authorization": "Bearer ${fakeOpaqueDouble}", status=ok`,
        `Header Authorization: Bearer ${fakeOpaqueUnquoted} status=ok`,
        `Standalone token ${fakeJwt}`,
        `Token ${fakeGhPat} and ${fakeAccountKey}`,
        `${fakeCfAccount} contact ${fakeEmail}`,
        `Private game payload {${fakeGameDetails}}`,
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
      "SuperSecretStorageKeyBase64Value==",
      "a1b2c3d4e5f678901234567890abcdef",
      fakeEmail,
      "987654321",
      "54321",
      "123456",
    ]) {
      assert.ok(
        !summary.includes(forbidden),
        `Redacted TCO summary must never leak sensitive value: ${forbidden}`,
      );
    }

    assert.match(summary, /\[REDACTED-SUBSCRIPTION\]/);
    assert.match(summary, /\[REDACTED-JWT\]/);
    assert.match(summary, /\[REDACTED-TOKEN\]/);
    assert.match(summary, /\[REDACTED-EMAIL\]/);
    assert.match(summary, /\[REDACTED\]/);
    const summaryLines = summary.split("\n");
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED], status=ok"));
    assert.ok(summaryLines.includes('- Header "authorization": [REDACTED], status=ok'));
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED] status=ok"));
    assert.ok(
      summaryLines.includes(
        "- Public host cdn-nv3-webstore-api.startrek.digitgaming.com stays intact",
      ),
    );
    assert.match(summary, /Unmeasured unknowns \(not guessed\)/);
  });
});
