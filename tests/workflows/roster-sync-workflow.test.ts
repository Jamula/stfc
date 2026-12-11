import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";

function parsedUrls(text: string): URL[] {
  return text
    .split(/\s+/)
    .filter((token) => URL.canParse(token))
    .map((token) => new URL(token));
}

describe("roster-sync workflow guardrails", () => {
  it("is manual-only, fail-closed, draft-only, and pins actions", () => {
    const file = ".github/workflows/roster-sync.yml";
    assert.equal(existsSync(file), true);
    const source = readFileSync(file, "utf8");
    const workflow = parse(source) as {
      on: Record<string, unknown>;
      jobs: Record<
        string,
        {
          steps: Array<{
            uses?: string;
            run?: string;
            env?: Record<string, string>;
          }>;
        }
      >;
    };

    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.doesNotMatch(source, /schedule\s*:|pull_request\s*:|push\s*:/);
    assert.match(source, /ROSTER_SYNC_POC_APPROVED/);
    assert.match(source, /ROSTER_SYNC_R2_AUTHORIZED/);
    assert.match(source, /ROSTER_SYNC_CAPTURE_CONTRACT_APPROVED/);
    assert.match(source, /--open-pr/);
    assert.match(source, /group:\s+stfc-roster-sync/);
    assert.match(source, /ref:\s+main/);
    assert.match(source, /ROSTER_SYNC_ACCOUNT: \$\{\{ inputs\.account \}\}/);
    assert.match(source, /--account "\$ROSTER_SYNC_ACCOUNT"/);
    assert.match(source, /ROSTER_SYNC_CAPTURE_BATCH: \$\{\{ inputs\.capture_batch \}\}/);
    assert.match(
      source,
      /ROSTER_SYNC_METADATA_REVISION: \$\{\{ inputs\.metadata_revision \}\}/,
    );
    assert.match(source, /--capture-classification roster/);
    assert.match(source, /--capture-batch "\$ROSTER_SYNC_CAPTURE_BATCH"/);
    assert.match(source, /--metadata-revision "\$ROSTER_SYNC_METADATA_REVISION"/);
    assert.match(source, /\^\[0-9a-f\]\{40\}\$/);
    assert.match(
      source,
      /git fetch --no-tags origin \\\s+refs\/heads\/automation-state:refs\/remotes\/origin\/automation-state/,
    );
    assert.match(
      source,
      /git merge-base --is-ancestor \\\s+"\$ROSTER_SYNC_METADATA_REVISION" origin\/automation-state/,
    );
    assert.doesNotMatch(
      source,
      /git fetch .*origin "\$ROSTER_SYNC_METADATA_REVISION"/,
    );
    assert.match(source, /git worktree add --detach "\$RESTORE_DIR" "\$ROSTER_SYNC_METADATA_REVISION"/);
    assert.match(source, /ACTUAL_REVISION="\$\(git -C "\$RESTORE_DIR" rev-parse HEAD\)"/);
    assert.match(
      source,
      /ROSTER_SYNC_CAPTURE_SELECTION_APPROVED: \$\{\{ inputs\.capture_selection_approved \}\}/,
    );
    assert.match(
      source,
      /--capture-selection-approved "\$\{\{ inputs\.capture_selection_approved \}\}"/,
    );
    assert.match(
      source,
      /--restore-history "\$\{\{ inputs\.restore_history \}\}"/,
    );
    assert.match(
      source,
      /ROSTER_SYNC_COMPLETE_SNAPSHOT_APPROVED: \$\{\{ inputs\.complete_snapshot_approved \}\}/,
    );
    assert.match(
      source,
      /--complete-snapshot-approved "\$\{\{ inputs\.complete_snapshot_approved \}\}"/,
    );
    assert.match(
      source,
      /if \[\[ "\$ROSTER_SYNC_MODE" == "overwrite" &&\s+"\$ROSTER_SYNC_COMPLETE_SNAPSHOT_APPROVED" != "true" \]\]/,
    );
    assert.match(source, /apt-get install .*tesseract-ocr tesseract-ocr-eng/);
    assert.match(source, /tesseract --list-langs \| grep -Fx eng/);
    const syncStep = workflow.jobs.sync?.steps.find((step) =>
      step.run?.includes("npm run skill:roster-sync"),
    );
    assert.equal(syncStep?.env?.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
    assert.equal(syncStep?.env?.ROSTER_SYNC_OPEN_PR, "${{ inputs.open_pr }}");
    assert.equal(
      syncStep?.env?.STFC_GAME_STATE_R2_BUCKET,
      "${{ vars.STFC_GAME_STATE_R2_BUCKET }}",
    );
    assert.equal(syncStep?.env?.STFC_R2_BUCKET, undefined);
    assert.match(syncStep?.run ?? "", /GITHUB_STEP_SUMMARY/);
    assert.match(syncStep?.run ?? "", /cat "\$ROSTER_PATH"/);
    assert.doesNotMatch(source, /gh pr merge|--ready|enable-auto-merge/i);
    assert.equal(
      parsedUrls(source).some((url) => url.hostname === "cdn.discordapp.com"),
      false,
    );

    const uses = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .map((step) => step.uses)
      .filter((value): value is string => Boolean(value));
    assert.ok(uses.length >= 2);
    for (const action of uses) {
      assert.match(action, /^[^@]+@[a-f0-9]{40}\b/, `${action} must be SHA-pinned`);
    }
  });
});
