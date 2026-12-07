import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  buildRosterSyncPrArgs,
  createRosterSyncBranch,
  createSafeRosterSyncTimestamp,
  renderRosterSyncPrBody,
} from "../../src/crew/rosterSync.ts";
import { loadRoster } from "../../src/crew/roster.ts";
import { rosterSync } from "../../src/skills/rosterSync.ts";

function parsedUrls(text: string): URL[] {
  return text
    .split(/\s+/)
    .filter((token) => URL.canParse(token))
    .map((token) => new URL(token));
}

describe("roster sync PR automation", () => {
  it("creates a safe branch and timestamp", () => {
    const now = new Date("2026-12-06T20:38:36.045Z");
    assert.equal(createSafeRosterSyncTimestamp(now), "2026-12-06T20-38-36Z");
    assert.equal(
      createRosterSyncBranch("main", now),
      "roster-sync/main-2026-12-06T20-38-36Z",
    );
  });

  it("renders the exact draft PR title inputs and never requests ready or merge", () => {
    const request = buildRosterSyncPrArgs({
      account: "main",
      branch: "roster-sync/main-2026-12-06T20-38-36Z",
      title: "Roster sync (main): 1 changes from 1 screenshots",
      body: "Human review required.",
    });
    assert.deepEqual(request.command, "gh");
    assert.ok(request.args.includes("--draft"));
    assert.ok(request.args.includes("main"));
    assert.doesNotMatch(request.args.join(" "), /--ready|--merge|merge-pull-request/i);
  });

  it("PR body includes diff, confidence, stable R2 refs, and no Discord CDN URL", () => {
    const body = renderRosterSyncPrBody({
      account: "main",
      diff: {
        changes: [
          {
            officer_id: "kirk",
            change: "changed",
            before: { id: "kirk", owned: true, level: 40, rank: 3, promotions: 2 },
            after: { id: "kirk", owned: true, level: 45, rank: 4, promotions: 3 },
            deltas: { level_delta: 5, rank_delta: 1, promotions_delta: 1 },
          },
        ],
      },
      screenshotCount: 1,
      captureRefs: [{
        captureId: "capture-001",
        stableRef: "r2:stfc-captures/game-state/2026-12-06/capture-001.png",
      }],
      lowConfidenceFields: [{
        captureRef: "capture-001",
        officerName: "Kirk",
        officerId: "kirk",
        field: "level",
        confidence: 0.4,
      }],
      unmatchedNames: ["Unknown Officer"],
    });
    assert.match(body, /Kirk/);
    assert.match(body, /r2:stfc-captures\/game-state/);
    assert.match(body, /draft-only/);
    const urls = parsedUrls(body);
    assert.equal(
      urls.some((url) =>
        url.hostname === "cdn.discordapp.com" ||
        url.hostname === "discord.com" && url.pathname.startsWith("/api/webhooks")
      ),
      false,
    );
  });

  it("rejects loose PR branches, unexpected repos, and unexpected bases", () => {
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-unexpected",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected branch/,
    );
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        repo: "other/repo",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected repository/,
    );
    assert.throws(
      () => buildRosterSyncPrArgs({
        account: "main",
        branch: "roster-sync/main-2026-12-06T20-38-36Z",
        baseBranch: "develop",
        title: "Roster sync",
        body: "Review",
      }),
      /unexpected base/,
    );
  });

  it("bootstraps a missing account roster through an OCR fixture", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-roster-sync-new-account-"));
    try {
      const rosterDir = path.join(dir, "roster");
      await fs.mkdir(rosterDir, { recursive: true });
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          { name: "James T. Kirk", owned: true, level: 45, rank: 4, promotions: 3,
            confidence: { name: 0.99, level: 0.95, rank: 0.95, promotions: 0.95 } },
        ],
      }), "utf8");

      const result = await rosterSync({
        argv: [
          "--account",
          "new-account",
          "--screenshots",
          fixture,
          "--mode",
          "overwrite",
        ],
        rosterDir,
        officerDatabasePath: "data/crew/officers.json",
        now: () => new Date("2026-12-06T20:38:36Z"),
      });
      assert.equal(result.exitCode, 0);
      const created = await loadRoster(path.join(rosterDir, "new-account.yaml"));
      assert.equal(created.account, "new-account");
      assert.equal(created.officers[0]?.owned, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
