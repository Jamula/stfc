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
const staleDiscordCadencePattern =
  /(?:Discord\s+monitor[\s\S]*?\bevery\s+4\s*hours\b|Optional\s+4\s*-\s*hour\s+read\s*-\s*only\s+scanner\b)/i;

function documentedWorkflowRows(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((line) => /^\| `[^`]+\.ya?ml` \|/.test(line));
}

function parseDocumentedWorkflowTriggers(triggerCell: string): {
  triggers: string[];
  crons: string[];
} {
  const withoutFilterDetails = triggerCell.replace(/\([^)]*\)/g, "");
  const entries = [
    ...withoutFilterDetails.matchAll(/(?:^|,\s*)`([^`]+)`/g),
  ].map(
    (match) => match[1] ?? "",
  );
  const crons = [
    ...new Set(
      entries
        .filter((entry) => entry.startsWith("schedule:"))
        .map((entry) => entry.slice("schedule:".length).trim()),
    ),
  ].sort();
  const triggers = [
    ...new Set(
      entries.filter(
        (entry) =>
          !entry.startsWith("schedule:") &&
          /^[a-z][a-z0-9_-]*$/.test(entry),
      ),
    ),
  ];
  if (crons.length > 0) triggers.push("schedule");
  return { triggers: triggers.sort(), crons };
}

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
    const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const setupDoc = readFileSync(path.join(REPO_ROOT, "docs", "SETUP.md"), "utf8").replace(
      /\r\n/g,
      "\n",
    );

    const workflowRows = documentedWorkflowRows(tcoDoc);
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
      const triggerCell = rows[0]?.split("|")[2]?.trim() ?? "";
      const documented = parseDocumentedWorkflowTriggers(triggerCell);
      assert.deepEqual(
        documented.triggers,
        [...wf.triggers].sort(),
        `${wf.file} row must match its trigger set exactly`,
      );
      assert.deepEqual(
        documented.crons,
        [...new Set(wf.crons)].sort(),
        `${wf.file} row must match its cron set exactly`,
      );
    }

    assert.match(archDoc, /TCO-AND-CONSOLIDATION\.md/);
    assert.match(tcoDoc, /Verified actual/i);
    assert.match(tcoDoc, /Free within caps/i);
    assert.match(tcoDoc, /Estimated/i);
    assert.match(tcoDoc, /Unknown/i);
    assert.match(tcoDoc, /Sensitivity analysis/i);
    assert.match(tcoDoc, /Zero-service-change baseline/i);
    assert.match(
      "Discord monitor\nruns every 4\nhours",
      staleDiscordCadencePattern,
      "cadence wording must match across line breaks",
    );
    assert.match(
      "Optional 4-hour\nread-only\nscanner",
      staleDiscordCadencePattern,
      "optional scanner wording must match across line breaks",
    );
    for (const document of [readme, setupDoc]) {
      assert.doesNotMatch(document, staleDiscordCadencePattern);
    }
    assert.match(
      readme,
      /manually\s+>?\s*dispatch the \*\*`Discord monitor` workflow\*\*/i,
    );
    assert.equal(
      redactTcoText(tcoDoc),
      tcoDoc,
      "docs/TCO-AND-CONSOLIDATION.md must not contain unredacted billing IDs, emails, or secrets",
    );
  });

  it("recognizes .yaml rows, comma crons, and repeated schedule entries", () => {
    const row =
      "| `sample.yaml` | `push` (`src/**`), `schedule: 0,30 * * * *`, `schedule: 15 1 * * *`, `workflow_dispatch` |";
    assert.equal(documentedWorkflowRows(row).length, 1);
    assert.deepEqual(
      parseDocumentedWorkflowTriggers(
        "`push` (`main`, `release`), `workflow_dispatch`",
      ),
      { triggers: ["push", "workflow_dispatch"], crons: [] },
      "branch and path filters must not become workflow triggers",
    );
    assert.deepEqual(
      parseDocumentedWorkflowTriggers(row.split("|")[2]?.trim() ?? ""),
      {
        triggers: ["push", "schedule", "workflow_dispatch"],
        crons: ["0,30 * * * *", "15 1 * * *"],
      },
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
    const azureSpendAlert = evaluation.alerts.find(
      (alert) => alert.metric === "monthly_actual_spend_usd",
    );
    assert.match(azureSpendAlert?.remediation ?? "", /10-minute OTP session/i);
    assert.doesNotMatch(azureSpendAlert?.remediation ?? "", /verify Container Apps minReplicas=0/i);

    const cacheAlert = evaluation.alerts.find(
      (alert) => alert.metric === "active_caches_size_in_bytes",
    );
    assert.match(cacheAlert?.remediation ?? "", /effective cache allowance/i);
    assert.match(cacheAlert?.remediation ?? "", /eviction policy/i);
    assert.match(cacheAlert?.remediation ?? "", /billing treatment/i);
    assert.match(cacheAlert?.remediation ?? "", /request owner approval/i);
    assert.doesNotMatch(cacheAlert?.remediation ?? "", /LRU cap/i);
  });

  it("renders measured cache usage separately from warning and reference thresholds", () => {
    const snapshot = makeHealthySnapshot({
      actionsCacheBytes: 10_800_000_000,
    });
    const evaluation = evaluateTcoAlerts(snapshot);
    const summary = formatRedactedTcoSummary(snapshot, evaluation);

    assert.match(summary, /Actions cache:.*10\.80 GB measured/i);
    assert.match(summary, /configured warning threshold 8\.50 GB/i);
    assert.match(summary, /10\.00 GB local reference threshold/i);
    assert.match(
      summary,
      /effective cache allowance, eviction policy, and billing treatment unknown/i,
    );
    assert.match(
      summary,
      /Verify the repository's effective cache allowance, eviction policy, and billing treatment\..*request owner approval/i,
    );
    assert.doesNotMatch(summary, /10\.80 GB\s*\/\s*10\.00 GB/i);
    assert.doesNotMatch(summary, /LRU cap/i);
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
    const fakeDanglingDoubleAuth = ["opaqueDangling", "DoubleAuth789"].join("");
    const fakeDanglingSingleAuth = ["opaqueDangling", "SingleAuth012"].join("");
    const fakeBrowserSecret = ["browser", "OpaqueSecret", "ConsecutiveNote"].join("");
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
        `Contact ${fakeEmail}`,
        `Private game payload {${fakeGameDetails}}`,
        `Short/single-quoted payload ${fakeShortGameDetails}`,
        `Azure OIDC AZURE_CLIENT_ID=${fakeAzureClientId} AZURE_TENANT_ID=${fakeAzureTenantId}`,
        `Azure subscription AZURE_SUBSCRIPTION_ID=${fakeAzureSubscriptionId}`,
        `Azure migration AZURE_MIGRATION_CLIENT_ID=${fakeAzureMigrationClientId}`,
        `Private key AUTO_MERGE_APP_PRIVATE_KEY=${fakePrivateKey}\npost_key=visible`,
        `YAML key AUTO_MERGE_APP_PRIVATE_KEY: |\n  ${fakePrivateKey.replaceAll("\n", "\n  ")}\npost_yaml=visible`,
        "R2 credentials STFC_R2_ACCESS_KEY_ID=private-r2-key STFC_R2_SECRET_ACCESS_KEY=private-r2-secret",
        "Token coordinates AZURE_TOKEN_STORAGE_ACCOUNT=privateaccount AZURE_TOKEN_CONTAINER=privatecontainer AZURE_TOKEN_BLOB=private/accounts.json",
        "Spaced blob AZURE_TOKEN_BLOB=private/folder with spaces/accounts.json",
        "Quoted continuation STFC_PASSWORD: \"prefix\n  quoted-continuation-secret\"\npost_quoted_continuation=visible",
        "Indented client client_secret:\n  \"indented-client-secret\"\npost_indented_client=visible",
        'Ambiguous quote PWA_TOKEN_API_KEY="truncated PWA_BROWSER_KEY="same-line-browser-secret"',
        "Backslash quote PWA_TOKEN_API_KEY='backslash-value\\'\npost_backslash_quote=visible",
        "Grouped balance balance: 1,234,567",
        "Marker suffix STFC_PASSWORD=[REDACTED]opaque-marker-suffix",
        "Refresh STFC_ACCOUNT_REFRESH={\"token\":\"private-refresh-token\"}",
        `Escaped JSON ${fakeEscapedSecret}`,
        `Structured STFC_ACCOUNTS=${fakeAccounts}`,
        `Truncated double {"Authorization":"Bearer ${fakeTruncatedDoubleAuth}`,
        `Truncated single {'Authorization':'Bearer ${fakeTruncatedSingleAuth}`,
        `Dangling double {"Authorization":"Bearer ${fakeDanglingDoubleAuth}\\`,
        `Dangling single {'Authorization':'Bearer ${fakeDanglingSingleAuth}\\`,
        "Empty authorization Authorization:\nPWA_TOKEN_API_KEY=after-empty-auth-secret",
        "Bearer-only Authorization: Bearer\nPWA_BROWSER_KEY=after-bearer-auth-secret",
        "Block authorization Authorization: |\n  block-authorization-secret\npost_auth_block=visible",
        "Empty mapping AZURE_CLIENT_ID:\nAZURE_CLIENT_SECRET: adjacent-azure-secret",
        "YAML quote STFC_PASSWORD: 'prefix''doubled-private-suffix'",
        "YAML collection STFC_ACCOUNTS:\n  - name: privateYamlName\n    token: opaque-yaml-token\npost_collection=visible",
        "Indentless accounts STFC_ACCOUNTS:\n- name: indentlessPrivateName\n  token: indentless-opaque-token\npost_indentless=visible",
        "Commented accounts STFC_ACCOUNTS: # account export\n  - name: commentedPrivateName\n    token: commented-opaque-token\npost_commented=visible",
        `YAML whitespace block AUTO_MERGE_APP_PRIVATE_KEY: | \n  ${fakePrivateKey.replaceAll("\n", "\n  ")}\npost_whitespace=visible`,
        `YAML comment block AUTO_MERGE_APP_PRIVATE_KEY: | # key export\n  ${fakePrivateKey.replaceAll("\n", "\n  ")}\npost_comment=visible`,
        `YAML indicator block AUTO_MERGE_APP_PRIVATE_KEY: |2-\n  ${fakePrivateKey.replaceAll("\n", "\n  ")}\npost_indicator=visible`,
        "Bracket scalar STFC_PASSWORD=prefix]bracket-private-suffix",
        "Flow-looking scalar STFC_PASSWORD=[prefix]flow-private-suffix",
        "Alias storage AZURE_STORAGE_ACCOUNT=private-storage-alias",
        "Pretty accounts STFC_ACCOUNTS={\n  \"accounts\": [{\n    \"name\": \"prettyPrivateName\",\n    \"token\": \"pretty-private-token\"\n  }]\n}\npost_pretty_accounts=visible",
        "YAML comment collection STFC_ACCOUNTS:\n# exported accounts\n- name: commentedIndentlessPrivateName\n  token: commented-indentless-private-token\npost_comment_collection=visible",
        "Plain password continuation STFC_PASSWORD: private-first-line\n  private-second-line\npost_plain_password=visible",
        "Swallowed sibling STFC_PASSWORD=private-password client_secret:\n  private-following-secret\npost_following_secret=visible",
        `Bare PEM ${fakePrivateKey}`,
        "Bare truncated PEM -----BEGIN RSA PRIVATE KEY-----\ntruncated-bare-private-body",
        "Opaque block AUTO_MERGE_APP_PRIVATE_KEY: | # key export\n  first-private-block-line\n  second-private-block-line\npost_opaque_block=visible",
        'Consecutive first PWA_TOKEN_API_KEY="truncated',
        `Consecutive second PWA_BROWSER_KEY="${fakeBrowserSecret}"`,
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
      fakeDanglingDoubleAuth,
      fakeDanglingSingleAuth,
      "adjacent-azure-secret",
      "doubled-private-suffix",
      "privateYamlName",
      "opaque-yaml-token",
      "bracket-private-suffix",
      "flow-private-suffix",
      "truncated-bare-private-body",
      fakeBrowserSecret,
      "after-empty-auth-secret",
      "after-bearer-auth-secret",
      "block-authorization-secret",
      "with spaces/accounts.json",
      "quoted-continuation-secret",
      "indented-client-secret",
      "same-line-browser-secret",
      "backslash-value",
      "1,234,567",
      "opaque-marker-suffix",
      "indentlessPrivateName",
      "indentless-opaque-token",
      "commentedPrivateName",
      "commented-opaque-token",
      "private-storage-alias",
      "prettyPrivateName",
      "pretty-private-token",
      "commentedIndentlessPrivateName",
      "commented-indentless-private-token",
      "private-first-line",
      "private-second-line",
      "private-password",
      "private-following-secret",
      "first-private-block-line",
      "second-private-block-line",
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
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED]"));
    assert.ok(summaryLines.includes('- Header "authorization": [REDACTED]'));
    assert.ok(summaryLines.includes("- Header Authorization: [REDACTED]"));
    assert.ok(summaryLines.includes("- Env CLOUDFLARE_API_TOKEN=[REDACTED]"));
    assert.ok(summaryLines.includes('- Json {"AccountKey":[REDACTED]'));
    assert.ok(
      summaryLines.includes(
        "- R2 endpoint https://[REDACTED-ACCOUNT-ID].r2.cloudflarestorage.com/stfc-game-state/2026-12-06/shot.png",
      ),
    );
    assert.ok(
      summaryLines.includes(
        `- Short/single-quoted payload {"bal${"ance"}":[REDACTED]`,
      ),
    );
    assert.ok(
      summary.includes(
        "Azure OIDC AZURE_CLIENT_ID=[REDACTED]",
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
        "R2 credentials STFC_R2_ACCESS_KEY_ID=[REDACTED]",
      ),
    );
    assert.ok(
      summary.includes(
        "Token coordinates AZURE_TOKEN_STORAGE_ACCOUNT=[REDACTED]",
      ),
    );
    assert.ok(summary.includes("Spaced blob AZURE_TOKEN_BLOB=[REDACTED]"));
    assert.ok(
      summary.includes(
        "Quoted continuation STFC_PASSWORD: [REDACTED]\npost_quoted_continuation=visible",
      ),
    );
    assert.ok(
      summary.includes("Indented client client_secret:[REDACTED]\npost_indented_client=visible"),
    );
    assert.ok(summary.includes("Ambiguous quote PWA_TOKEN_API_KEY=[REDACTED]"));
    assert.ok(summary.includes("Backslash quote PWA_TOKEN_API_KEY=[REDACTED]\npost_backslash_quote=visible"));
    assert.ok(summary.includes("Grouped balance balance: [REDACTED]"));
    assert.ok(summary.includes("Marker suffix STFC_PASSWORD=[REDACTED]"));
    assert.ok(summary.includes("Alias storage AZURE_STORAGE_ACCOUNT=[REDACTED]"));
    assert.ok(
      summary.includes(
        "Pretty accounts STFC_ACCOUNTS=[REDACTED]\npost_pretty_accounts=visible",
      ),
    );
    assert.ok(
      summary.includes(
        "YAML comment collection STFC_ACCOUNTS:[REDACTED]\npost_comment_collection=visible",
      ),
    );
    assert.ok(
      summary.includes(
        "Plain password continuation STFC_PASSWORD: [REDACTED]\npost_plain_password=visible",
      ),
    );
    assert.ok(
      summary.includes(
        "Swallowed sibling STFC_PASSWORD=[REDACTED]\npost_following_secret=visible",
      ),
    );
    assert.ok(
      summary.includes(
        "Opaque block AUTO_MERGE_APP_PRIVATE_KEY: [REDACTED]\npost_opaque_block=visible",
      ),
    );
    assert.ok(
      summary.includes("Refresh STFC_ACCOUNT_REFRESH=[REDACTED]"),
    );
    assert.ok(
      summary.includes('Escaped JSON {"client_secret":[REDACTED]'),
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
      summary.includes("Dangling double {\"Authorization\":[REDACTED]"),
    );
    assert.ok(
      summary.includes("Dangling single {'Authorization':[REDACTED]"),
    );
    assert.ok(
      summary.includes("Empty authorization Authorization:[REDACTED]\nPWA_TOKEN_API_KEY=[REDACTED]"),
    );
    assert.ok(
      summary.includes("Bearer-only Authorization: [REDACTED]\nPWA_BROWSER_KEY=[REDACTED]"),
    );
    assert.ok(
      summary.includes("Block authorization Authorization: [REDACTED]\npost_auth_block=visible"),
    );
    assert.ok(
      summary.includes(
        "Empty mapping AZURE_CLIENT_ID:[REDACTED]\nAZURE_CLIENT_SECRET: [REDACTED]",
      ),
    );
    assert.ok(
      summary.includes("YAML quote STFC_PASSWORD: [REDACTED]"),
    );
    assert.ok(
      summary.includes("YAML collection STFC_ACCOUNTS:[REDACTED]\npost_collection=visible"),
    );
    assert.ok(
      summary.includes("Indentless accounts STFC_ACCOUNTS:[REDACTED]\npost_indentless=visible"),
    );
    assert.ok(
      summary.includes("Commented accounts STFC_ACCOUNTS: [REDACTED]\npost_commented=visible"),
    );
    assert.ok(summary.includes("post_whitespace=visible"));
    assert.ok(summary.includes("post_comment=visible"));
    assert.ok(summary.includes("post_indicator=visible"));
    assert.ok(summary.includes("Bracket scalar STFC_PASSWORD=[REDACTED]"));
    assert.ok(summary.includes("Flow-looking scalar STFC_PASSWORD=[REDACTED]"));
    assert.ok(summary.includes("Bare PEM [REDACTED-PEM]"));
    assert.ok(summary.includes("Bare truncated PEM [REDACTED-PEM]"));
    assert.ok(
      summary.includes('Consecutive first PWA_TOKEN_API_KEY=[REDACTED]'),
    );
    assert.ok(
      summary.includes(`Consecutive second PWA_BROWSER_KEY=[REDACTED]`),
    );
    assert.ok(
      summaryLines.includes(
        "- Public host cdn-nv3-webstore-api.startrek.digitgaming.com stays intact",
      ),
    );
    assert.match(summary, /Unmeasured unknowns \(not guessed\)/);
  });

  it("redacts YAML and collection boundaries without consuming unrelated prose", () => {
    const cases = [
      {
        name: "hash-prefixed block scalar content",
        input:
          "STFC_PASSWORD: |\n  #hash-block-private\npost_hash_block=visible",
        forbidden: "#hash-block-private",
        expected: "STFC_PASSWORD: [REDACTED]\npost_hash_block=visible",
      },
      {
        name: "hash-prefixed multiline quoted content",
        input:
          "STFC_PASSWORD: \"prefix\n  #hash-quote-private\"\npost_hash_quote=visible",
        forbidden: "#hash-quote-private",
        expected: "STFC_PASSWORD: [REDACTED]\npost_hash_quote=visible",
      },
      {
        name: "single-quoted YAML backslashes",
        input:
          "STFC_ACCOUNTS: [{name: 'owner\\', token: 'prefix}]\n  single-quote-private'}]\npost_single_quote=visible",
        forbidden: "single-quote-private",
        expected: "STFC_ACCOUNTS: [REDACTED]\npost_single_quote=visible",
      },
      {
        name: "collection delimiters in YAML comments",
        input:
          "STFC_ACCOUNTS: [\n  # ] comment\n  {name: comment-private-name, token: comment-private-token}\n]\npost_collection_comment=visible",
        forbidden: "comment-private-token",
        expected: "STFC_ACCOUNTS: [REDACTED]\npost_collection_comment=visible",
      },
      {
        name: "suffix after a balanced structured prefix",
        input:
          "STFC_ACCOUNTS=[{name: \"private-name\"}]private-account-suffix\npost_balanced_suffix=visible",
        forbidden: "private-account-suffix",
        expected: "STFC_ACCOUNTS=[REDACTED]\npost_balanced_suffix=visible",
      },
      {
        name: "truncated collection",
        input:
          "STFC_ACCOUNTS: [\n  {name: truncated-private-name, token: truncated-private-token",
        forbidden: "truncated-private-token",
        expected: "STFC_ACCOUNTS: [REDACTED]",
      },
      {
        name: "doubled single-quote escape",
        input:
          "STFC_ACCOUNTS: [{name: 'owner''s account', token: 'doubled-private-token'}]\npost_doubled_quote=visible",
        forbidden: "doubled-private-token",
        expected: "STFC_ACCOUNTS: [REDACTED]\npost_doubled_quote=visible",
      },
      {
        name: "escaped double-quoted collection value",
        input:
          'STFC_ACCOUNTS: [{name: "owner\\\"alias", token: "escaped-private-token"}]\npost_escaped_quote=visible',
        forbidden: "escaped-private-token",
        expected: "STFC_ACCOUNTS: [REDACTED]\npost_escaped_quote=visible",
      },
      {
        name: "collection opener after a JSON line break",
        input:
          '{"STFC_ACCOUNTS":\n  [{"name":"newline-private-name","token":"newline-private-token"}]}\npost_newline_collection=visible',
        forbidden: "newline-private-token",
        expected:
          '{"STFC_ACCOUNTS":[REDACTED]\npost_newline_collection=visible',
      },
      {
        name: "apostrophe in a YAML plain scalar before a quoted token",
        input:
          "STFC_ACCOUNTS: [{name: O'Brien, token: 'private}]\nmultiline-private-token'}]\npost_plain_apostrophe=visible",
        forbidden: "multiline-private-token",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_plain_apostrophe=visible",
      },
      {
        name: "sensitive header on a balanced collection closing line",
        input:
          "STFC_ACCOUNTS: [{name: private-closing-name}] client_secret:\n  private-closing-secret\npost_swallowed_header=visible",
        forbidden: "private-closing-secret",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_swallowed_header=visible",
      },
      {
        name: "sensitive sibling on a multiline quote closing line",
        input:
          'STFC_PASSWORD: "first-private-line\nsecond-private-line" client_secret:\n  closing-line-private-secret\npost_quote_sibling=visible',
        forbidden: "closing-line-private-secret",
        expected:
          "STFC_PASSWORD: [REDACTED]\npost_quote_sibling=visible",
      },
      {
        name: "chained sensitive siblings after multiline quotes",
        input:
          'STFC_PASSWORD: "first-private-line\nsecond-private-line" client_secret: "nested-private-line\nnested-private-tail" PWA_TOKEN_API_KEY:\n  chained-private-secret\npost_chained_quote=visible',
        forbidden: "chained-private-secret",
        expected:
          "STFC_PASSWORD: [REDACTED]\npost_chained_quote=visible",
      },
      {
        name: "implicit mapping in a YAML flow sequence",
        input:
          'STFC_ACCOUNTS: [token: "prefix-with-]\n  implicit-mapping-private-tail"]\npost_implicit_mapping=visible',
        forbidden: "implicit-mapping-private-tail",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_implicit_mapping=visible",
      },
      {
        name: "redaction marker prefix before a continuation",
        input:
          "STFC_PASSWORD: [REDACTED]opaque\n  marker-prefixed-private-tail\npost_marker_prefix=visible",
        forbidden: "marker-prefixed-private-tail",
        expected:
          "STFC_PASSWORD: [REDACTED]\npost_marker_prefix=visible",
      },
      {
        name: "completed JSON scalar before an indented sibling",
        input:
          '{"api_key":"closed-json-private",\n  "name":"public-json-name"}',
        forbidden: "closed-json-private",
        expected:
          '{"api_key":[REDACTED]\n  "name":"public-json-name"}',
      },
      {
        name: "sequence-item scalar before an aligned sibling",
        input:
          "- api_key: sequence-item-private\n  name: public-sequence-name\npost_sequence_sibling=visible",
        forbidden: "sequence-item-private",
        expected:
          "- api_key: [REDACTED]\n  name: public-sequence-name\npost_sequence_sibling=visible",
      },
      {
        name: "sequence-item scalar with a same-line sensitive sibling",
        input:
          "- api_key: primary-sequence-private client_secret:\n    nested-sequence-private\n  name: public-sequence-sibling\npost_sequence_nested=visible",
        forbidden: "nested-sequence-private",
        expected:
          "- api_key: [REDACTED]\n  name: public-sequence-sibling\npost_sequence_nested=visible",
      },
      {
        name: "completed block before a final public heading",
        input:
          "api_key: |\n  completed-block-private\n# Public completed heading",
        forbidden: "completed-block-private",
        expected:
          "api_key: [REDACTED]\n# Public completed heading",
      },
      {
        name: "empty value before a final public heading",
        input: "client_secret:\n# Public empty heading",
        forbidden: "client_secret:\n",
        expected: "client_secret:[REDACTED]\n# Public empty heading",
      },
      {
        name: "unclosed-quote comments remain conservative",
        input:
          'api_key: "unclosed-quote-private\n# still private at end of input',
        forbidden: "still private at end of input",
        expected: "api_key: [REDACTED]",
      },
      {
        name: "anchored multiline quoted scalar",
        input:
          'STFC_PASSWORD: &password "anchored-private\nanchored-private-tail"\npost_anchored_quote=visible',
        forbidden: "anchored-private-tail",
        expected:
          "STFC_PASSWORD: [REDACTED]\npost_anchored_quote=visible",
      },
      {
        name: "tagged multiline quoted scalar",
        input:
          "STFC_PASSWORD: !secret \"tagged-private\ntagged-private-tail\"\npost_tagged_quote=visible",
        forbidden: "tagged-private-tail",
        expected:
          "STFC_PASSWORD: [REDACTED]\npost_tagged_quote=visible",
      },
      {
        name: "anchor before a quoted collection scalar",
        input:
          'STFC_ACCOUNTS: [{name: &account "anchored-collection-private}]\nanchored-collection-tail"}]\npost_anchored_collection=visible',
        forbidden: "anchored-collection-tail",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_anchored_collection=visible",
      },
      {
        name: "tag before a quoted collection scalar",
        input:
          "STFC_ACCOUNTS: [{name: !!str \"tagged-collection-private}]\ntagged-collection-tail\"}]\npost_tagged_collection=visible",
        forbidden: "tagged-collection-tail",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_tagged_collection=visible",
      },
      {
        name: "colon inside a YAML plain collection value",
        input:
          'STFC_ACCOUNTS: [{note: scheme:"plain-colon-private\nplain-colon-private-tail"}]\npost_plain_colon=visible',
        forbidden: "plain-colon-private-tail",
        expected:
          "STFC_ACCOUNTS: [REDACTED]\npost_plain_colon=visible",
      },
      {
        name: "plain YAML sibling before multiline structured value",
        input:
          'api_key=plain-yaml-private STFC_ACCOUNTS={\n  "token": "nested-yaml-private"\n}\npost_yaml_sibling=visible',
        forbidden: "nested-yaml-private",
        expected:
          "api_key=[REDACTED]\npost_yaml_sibling=visible",
      },
      {
        name: "plain JSON sibling before multiline structured value",
        input:
          '{"api_key":"plain-json-private","STFC_ACCOUNTS":{\n"token":"nested-json-private"\n}}\npost_json_sibling=visible',
        forbidden: "nested-json-private",
        expected:
          '{"api_key":[REDACTED]\npost_json_sibling=visible',
      },
      {
        name: "plain scalar followed by Markdown",
        input: "api_key=private-api-key\n\n## Next heading\n# field note\n",
        forbidden: "private-api-key",
        expected:
          "api_key=[REDACTED]\n\n## Next heading\n# field note\n",
      },
      {
        name: "plain scalar followed only by final blank lines",
        input: "api_key=private-api-key\n\n",
        forbidden: "private-api-key",
        expected: "api_key=[REDACTED]\n\n",
      },
      {
        name: "plain scalar continuation followed by a final newline",
        input: "api_key=private-api-key\n  private-api-key-continuation\n",
        forbidden: "private-api-key-continuation",
        expected: "api_key=[REDACTED]\n",
      },
    ] as const;

    for (const testCase of cases) {
      const output = redactTcoText(testCase.input);
      assert.equal(
        output.includes(testCase.forbidden),
        false,
        `${testCase.name} must not leak ${testCase.forbidden}`,
      );
      assert.equal(output, testCase.expected, testCase.name);

      const summary = formatRedactedTcoSummary(
        makeHealthySnapshot({ notes: [testCase.input] }),
        evaluateTcoAlerts(makeHealthySnapshot()),
      );
      assert.equal(
        summary.includes(testCase.forbidden),
        false,
        `${testCase.name} must not leak through formatted summaries`,
      );
      assert.ok(
        summary.includes(`- ${testCase.expected}`),
        `${testCase.name} must retain the same public summary boundary`,
      );
    }
  });

  it("redacts unindented multiline accounts through outer quotes and swallowed headers", () => {
    const cases = [
      {
        name: "outer-quoted multiline account data",
        input: [
          "STFC_ACCOUNTS='[",
          "{name: 'outer-private-name',",
          "token:",
          "outer-private-token",
          "}",
          "]'",
          "post_outer_accounts=visible",
        ].join("\n"),
        expected:
          "STFC_ACCOUNTS=[REDACTED]\npost_outer_accounts=visible",
        forbidden: "outer-private-token",
      },
      {
        name: "swallowed account header after a plain value",
        input: [
          "api_key=x STFC_ACCOUNTS=[",
          "{",
          "token:",
          "swallowed-private-token",
          "}",
          "]",
          "post_swallowed_accounts=visible",
        ].join("\n"),
        expected:
          "api_key=[REDACTED]\npost_swallowed_accounts=visible",
        forbidden: "swallowed-private-token",
      },
      {
        name: "outer-quoted accounts with a sensitive header on the closing line",
        input: [
          "STFC_ACCOUNTS='[",
          "{token: outer-closing-private-token}",
          "]' client_secret:",
          "  outer-closing-private-tail",
          "post_outer_closing=visible",
        ].join("\n"),
        expected:
          "STFC_ACCOUNTS=[REDACTED]\npost_outer_closing=visible",
        forbidden: "outer-closing-private-tail",
      },
      {
        name: "multiline scalar with a sensitive header on the closing line",
        input: [
          'STFC_PASSWORD="multiline-private-first',
          'multiline-private-last" client_secret:',
          "  quote-closing-private-tail",
          "post_quote_closing=visible",
        ].join("\n"),
        expected:
          "STFC_PASSWORD=[REDACTED]\npost_quote_closing=visible",
        forbidden: "quote-closing-private-tail",
      },
    ] as const;

    for (const testCase of cases) {
      const redacted = redactTcoText(testCase.input);
      assert.equal(redacted, testCase.expected, testCase.name);
      assert.doesNotMatch(redacted, new RegExp(testCase.forbidden));

      const summary = formatRedactedTcoSummary(
        makeHealthySnapshot({ notes: [testCase.input] }),
        evaluateTcoAlerts(makeHealthySnapshot()),
      );
      assert.doesNotMatch(
        summary,
        new RegExp(testCase.forbidden),
        `${testCase.name} must not leak through formatted summaries`,
      );
      assert.ok(
        summary.includes(`- ${testCase.expected}`),
        `${testCase.name} must preserve following public prose`,
      );
    }
  });

  it("scans many structured sensitive siblings without leaking later values", () => {
    const siblings = Array.from(
      { length: 300 },
      (_, index) => `STFC_ACCOUNT_REFRESH_${index}={}`,
    ).join(" ");
    const input =
      `${siblings} STFC_ACCOUNTS={\n` +
      '"token":"many-sibling-private"}\n' +
      "post_many_siblings=visible";

    const expected =
      "STFC_ACCOUNT_REFRESH_0=[REDACTED]\npost_many_siblings=visible";
    assert.equal(redactTcoText(input), expected);

    const summary = formatRedactedTcoSummary(
      makeHealthySnapshot({ notes: [input] }),
      evaluateTcoAlerts(makeHealthySnapshot()),
    );
    assert.doesNotMatch(summary, /many-sibling-private/);
    assert.ok(summary.includes(`- ${expected}`));
  });

  it("scans many plain sensitive siblings without rescanning their suffixes", {
    timeout: 1_000,
  }, () => {
    const siblings = Array.from(
      { length: 300 },
      () => "api_key=x",
    ).join(" ");
    const input =
      `${siblings}\n` +
      "post_plain_siblings=visible";

    const expected =
      "api_key=[REDACTED]\npost_plain_siblings=visible";
    assert.equal(redactTcoText(input), expected);

    const summary = formatRedactedTcoSummary(
      makeHealthySnapshot({ notes: [input] }),
      evaluateTcoAlerts(makeHealthySnapshot()),
    );
    assert.ok(summary.includes(`- ${expected}`));
  });
});
