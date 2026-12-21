import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createExecCommandRunner,
  prepareRosterSyncBaseCheckout,
  recoverRosterSyncBaseCheckout,
  renderRosterSyncPrBody,
  RosterSyncError,
  type CommandResult,
  type CommandRunner,
} from "../../src/crew/rosterSync.ts";
import type { RosterDiff } from "../../src/crew/diff.ts";

function runner(respond: (command: string, args: string[]) => CommandResult | Error): CommandRunner {
  return {
    async run(call) {
      const result = respond(call.command, call.args);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function gitRunner(script: Record<string, string | Error>): CommandRunner {
  return runner((_command, args) => {
    const key = args[0] === "rev-parse" ? `rev-parse ${args.at(-1)}` : args[0] ?? "";
    const result = script[key];
    if (result === undefined) return { stdout: "", stderr: "" };
    if (result instanceof Error) throw result;
    return { stdout: result, stderr: "" };
  });
}

const rosterPath = "data/crew/roster/main.yaml";
const syncBranch = "roster-sync/main-2026-05-31T00-00-00Z";

describe("roster sync helper coverage", () => {
  it("runs a command and includes stderr when the command fails", async () => {
    const exec = createExecCommandRunner();
    const ok = await exec.run({ command: process.execPath, args: ["-e", "process.stdout.write('ok')"] });
    assert.equal(ok.stdout, "ok");
    await assert.rejects(
      exec.run({ command: process.execPath, args: ["-e", "process.stderr.write('boom'); process.exit(3)"] }),
      (err: unknown) => err instanceof RosterSyncError && /boom/.test(err.message),
    );
    await assert.rejects(
      exec.run({ command: process.execPath, args: ["-e", "process.exit(4)"] }),
      /node failed|failed:/i,
    );
  });

  it("renders added, removed, changed, and incomplete OCR review sections", () => {
    const diff: RosterDiff = {
      changes: [
        { officer_id: "kirk", change: "added", after: { id: "kirk", owned: true, level: 10, rank: 2, promotions: 1 } },
        { officer_id: "spock", change: "added", after: { id: "spock", owned: false } },
        { officer_id: "uhura", change: "removed", before: { id: "uhura", owned: false } },
        {
          officer_id: "scotty",
          change: "changed",
          before: { id: "scotty", owned: false },
          after: { id: "scotty", owned: true, level: 8, rank: 1, promotions: 0 },
        },
      ],
    };
    const body = renderRosterSyncPrBody({
      account: "main",
      diff,
      screenshotCount: 2,
      captureRefs: [],
      lowConfidenceFields: [],
      incompleteOfficerCards: [{
        captureRef: "shot.png",
        officerName: "Pavel Chekov",
        officerId: "chekov",
        missingFields: ["level", "rank"],
      }],
      unmatchedNames: [],
    });
    assert.match(body, /\*\*Added\*\* `kirk`: owned, level 10/);
    assert.match(body, /\*\*Added\*\* `spock`: unowned/);
    assert.match(body, /\*\*Removed\*\* `uhura`/);
    assert.match(body, /unowned -> owned level 8/);
    assert.match(body, /OCR incomplete officer cards/);
    assert.match(body, /Pavel Chekov: missing level, rank/);
  });

  it("refuses unexpected, staged, dirty, detached, and divergent checkouts", async () => {
    await assert.rejects(
      prepareRosterSyncBaseCheckout({ account: "main", rosterPath, runner: gitRunner({ branch: "feature\n" }) }),
      /unexpected Git branch/,
    );
    await assert.rejects(
      prepareRosterSyncBaseCheckout({
        account: "main",
        rosterPath,
        runner: gitRunner({ branch: `${syncBranch}\n`, diff: "staged.yaml\n" }),
      }),
      /staged changes/,
    );
    await assert.rejects(
      prepareRosterSyncBaseCheckout({
        account: "main",
        rosterPath,
        runner: gitRunner({ branch: `${syncBranch}\n`, diff: "", status: " M roster.yaml\n" }),
      }),
      /roster worktree changes/,
    );
    await assert.rejects(
      prepareRosterSyncBaseCheckout({ account: "main", rosterPath, runner: gitRunner({ branch: "\n" }) }),
      /detached HEAD/,
    );
    await assert.rejects(
      prepareRosterSyncBaseCheckout({
        account: "main",
        rosterPath,
        runner: gitRunner({ branch: "main\n", "rev-parse HEAD": "aaa\n", "rev-parse refs/remotes/origin/main": "bbb\n" }),
      }),
      /does not match fetched origin\/main/,
    );
    await assert.rejects(
      prepareRosterSyncBaseCheckout({
        account: "main",
        rosterPath,
        runner: gitRunner({
          branch: "main\n",
          "rev-parse HEAD": "aaa\n",
          "rev-parse refs/remotes/origin/main": "aaa\n",
          diff: "staged.yaml\n",
        }),
      }),
      /Git index contains staged changes/,
    );
  });

  it("recovers by unstaging when restore fails and rejects an unexpected recovery branch", async () => {
    const calls: string[] = [];
    await recoverRosterSyncBaseCheckout({
      account: "main",
      rosterPath,
      runner: {
        async run(call) {
          calls.push(call.args[0] ?? "");
          if (call.args[0] === "branch") return { stdout: "main\n", stderr: "" };
          if (call.args[0] === "restore") throw new Error("restore failed");
          return { stdout: "", stderr: "" };
        },
      },
    });
    assert.deepEqual(calls.filter((call) => call === "rm").length, 1);

    await assert.rejects(
      recoverRosterSyncBaseCheckout({
        account: "main",
        rosterPath,
        runner: gitRunner({ branch: "feature\n" }),
      }),
      /unexpected Git branch 'feature'/,
    );
  });
});
