import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createSummaryWriter } from "../../src/lib/summary.ts";
import {
  REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS,
  REDDIT_DISCOVER_EXIT_INFRA_FAILURE,
  REDDIT_DISCOVER_EXIT_OK,
  parseRedditDiscoverArgs,
  redditDiscover,
} from "../../src/skills/redditDiscover.ts";
import type { RedditScanReport } from "../../src/discord/redditClient.ts";

const FIXED_NOW = new Date("2026-11-23T12:00:00.000Z");

const SAMPLE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_1</id>
    <title>New promo code FRESH26 (Ops 10+)</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/fresh/" />
    <updated>2026-11-23T10:00:00Z</updated>
    <content type="html">&lt;p&gt;Redeem FRESH26 for Ops 10+&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>t3_2</id>
    <title>Promo code KNOWN26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/2/known/" />
    <updated>2026-11-23T09:00:00Z</updated>
    <content type="html">&lt;p&gt;KNOWN26 still listed&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>t3_3</id>
    <title>Promo code DEAD26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/3/dead/" />
    <updated>2026-11-23T08:00:00Z</updated>
    <content type="html">&lt;p&gt;DEAD26 reported&lt;/p&gt;</content>
  </entry>
</feed>`;

describe("redditDiscover skill & CLI wiring (#369)", () => {
  it("parses valid CLI flags and rejects unknown or malformed flags", () => {
    const parsed = parseRedditDiscoverArgs([
      "--subreddit",
      "startrekfleetcommand,STFC_Official",
      "--mode",
      "rss",
      "--window-hours",
      "48",
      "--max-pages",
      "2",
      "--max-items",
      "40",
      "--page-limit",
      "20",
      "--include-comments",
      "--json",
    ]);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.flags.subreddits, ["startrekfleetcommand", "STFC_Official"]);
      assert.equal(parsed.flags.mode, "rss");
      assert.equal(parsed.flags.windowHours, 48);
      assert.equal(parsed.flags.maxPages, 2);
      assert.equal(parsed.flags.maxItems, 40);
      assert.equal(parsed.flags.pageLimit, 20);
      assert.equal(parsed.flags.includeComments, true);
      assert.equal(parsed.flags.json, true);
    }

    const badMode = parseRedditDiscoverArgs(["--mode", "scrape"]);
    assert.equal(badMode.ok, false);

    const unknownFlag = parseRedditDiscoverArgs(["--auto-redeem"]);
    assert.equal(unknownFlag.ok, false);
  });

  it("deduplicates against promo-codes.txt and data/promo-code-dead.json without mutating files or redeeming", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stfc-reddit-discover-"));
    try {
      const promoPath = path.join(tmpDir, "promo-codes.txt");
      const deadPath = path.join(tmpDir, "promo-code-dead.json");
      const summaryPath = path.join(tmpDir, "step-summary.md");
      const initialPromo = "# Existing codes\nKNOWN26\n";
      const initialDead = JSON.stringify({
        DEAD26: {
          first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
          marked_dead_at: "2026-11-01T00:00:00Z",
          accounts_tried: ["Main"],
        },
      });
      await fs.writeFile(promoPath, initialPromo, "utf8");
      await fs.writeFile(deadPath, initialDead, "utf8");

      const logs: string[] = [];
      const errors: string[] = [];
      const out = await redditDiscover({
        argv: ["--mode", "rss", "--json", "--promo-codes", promoPath, "--dead-codes", deadPath],
        now: () => FIXED_NOW,
        env: {},
        summary: createSummaryWriter(summaryPath),
        writer: {
          log: (...parts) => logs.push(parts.map(String).join(" ")),
          error: (...parts) => errors.push(parts.map(String).join(" ")),
        },
        fetchImpl: async () =>
          new Response(SAMPLE_FEED, {
            status: 200,
            headers: { "content-type": "application/atom+xml" },
          }),
      });

      assert.equal(out.exitCode, REDDIT_DISCOVER_EXIT_OK);
      assert.equal(errors.length, 0);

      const report = JSON.parse(logs[0]!) as RedditScanReport;
      assert.equal(report.status, "ok");
      assert.deepEqual(
        report.candidates.fresh.map((c) => c.code),
        ["FRESH26"],
      );
      assert.deepEqual(
        report.candidates.alreadyKnown.map((c) => c.code),
        ["KNOWN26"],
      );
      assert.deepEqual(
        report.candidates.deadCached.map((c) => c.code),
        ["DEAD26"],
      );

      // Confirm read-only: local state files remain untouched.
      assert.equal(await fs.readFile(promoPath, "utf8"), initialPromo);
      assert.equal(await fs.readFile(deadPath, "utf8"), initialDead);

      const summaryMd = await fs.readFile(summaryPath, "utf8");
      assert.match(summaryMd, /Reddit Promo-Code Discovery/);
      assert.match(summaryMd, /FRESH26/);
      assert.match(summaryMd, /no automatic redemption attempted/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails closed before hitting Reddit when promo-codes.txt or data/promo-code-dead.json is missing or malformed", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stfc-reddit-badcache-"));
    try {
      const missingPromoPath = path.join(tmpDir, "missing-promo-codes.txt");
      const promoPath = path.join(tmpDir, "promo-codes.txt");
      const missingDeadPath = path.join(tmpDir, "does-not-exist.json");
      const validDeadPath = path.join(tmpDir, "valid-dead.json");
      const deadPath = path.join(tmpDir, "promo-code-dead.json");
      await fs.writeFile(promoPath, "", "utf8");
      await fs.writeFile(validDeadPath, "{}", "utf8");
      await fs.writeFile(deadPath, "{ malformed json", "utf8");

      let fetchCalled = false;
      const missingPromoOut = await redditDiscover({
        argv: ["--mode", "rss", "--promo-codes", missingPromoPath, "--dead-codes", validDeadPath],
        now: () => FIXED_NOW,
        env: {},
        writer: { log: () => {}, error: () => {} },
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("", { status: 200 });
        },
      });

      assert.equal(fetchCalled, false, "must not call Reddit when promo-codes.txt is missing");
      assert.equal(missingPromoOut.exitCode, REDDIT_DISCOVER_EXIT_INFRA_FAILURE);
      assert.equal((missingPromoOut.result as RedditScanReport).status, "missing_config");

      const missingOut = await redditDiscover({
        argv: ["--mode", "rss", "--promo-codes", promoPath, "--dead-codes", missingDeadPath],
        now: () => FIXED_NOW,
        env: {},
        writer: { log: () => {}, error: () => {} },
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("", { status: 200 });
        },
      });

      assert.equal(fetchCalled, false, "must not call Reddit when dead-code cache is missing");
      assert.equal(missingOut.exitCode, REDDIT_DISCOVER_EXIT_INFRA_FAILURE);
      assert.equal((missingOut.result as RedditScanReport).status, "dead_code_cache_unavailable");

      const out = await redditDiscover({
        argv: ["--mode", "rss", "--promo-codes", promoPath, "--dead-codes", deadPath],
        now: () => FIXED_NOW,
        env: {},
        writer: { log: () => {}, error: () => {} },
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("", { status: 200 });
        },
      });

      assert.equal(fetchCalled, false, "must not call Reddit when dead-code cache is unreadable");
      assert.equal(out.exitCode, REDDIT_DISCOVER_EXIT_INFRA_FAILURE);
      assert.equal((out.result as RedditScanReport).status, "dead_code_cache_unavailable");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns exit code 2 for access_denied / missing_config and exit code 1 for challenge_blocked", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stfc-reddit-exits-"));
    try {
      const promoPath = path.join(tmpDir, "promo-codes.txt");
      const deadPath = path.join(tmpDir, "promo-code-dead.json");
      await fs.writeFile(promoPath, "", "utf8");
      await fs.writeFile(deadPath, "{}", "utf8");

      const forbidden = await redditDiscover({
        argv: ["--mode", "rss", "--promo-codes", promoPath, "--dead-codes", deadPath],
        now: () => FIXED_NOW,
        env: {},
        writer: { log: () => {}, error: () => {} },
        fetchImpl: async () => new Response("Forbidden", { status: 403 }),
      });
      assert.equal(forbidden.exitCode, REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS);
      assert.equal((forbidden.result as RedditScanReport).status, "access_denied");

      const challenge = await redditDiscover({
        argv: ["--mode", "rss", "--promo-codes", promoPath, "--dead-codes", deadPath],
        now: () => FIXED_NOW,
        env: {},
        writer: { log: () => {}, error: () => {} },
        fetchImpl: async () =>
          new Response("<html><body>Please wait while we verify you are human</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      });
      assert.equal(challenge.exitCode, REDDIT_DISCOVER_EXIT_INFRA_FAILURE);
      assert.equal((challenge.result as RedditScanReport).status, "challenge_blocked");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires `reddit-discover` into src/cli.ts as an account-free skill and loads optional .env via package script", async () => {
    const pkg = JSON.parse(await fs.readFile("package.json", "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scriptCmd = pkg.scripts?.["skill:reddit-discover"] ?? "";
    assert.match(scriptCmd, /--env-file-if-exists=\.env/);

    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "reddit-discover", "--help"],
      {
        encoding: "utf8",
        env: { ...process.env, STFC_ACCOUNTS: "", STFC_ACCOUNTS_FILE: "" },
      },
    );
    assert.match(output, /Usage: stfc-gift-redeemer reddit-discover/);

    // Verify optional .env loading in an isolated temp directory (partial OAuth
    // config fails closed with missing_config before making any network calls).
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stfc-reddit-envfile-"));
    try {
      const promoPath = path.join(tmpDir, "promo-codes.txt");
      const deadPath = path.join(tmpDir, "promo-code-dead.json");
      await fs.writeFile(promoPath, "", "utf8");
      await fs.writeFile(deadPath, "{}", "utf8");
      const envFilePath = path.join(tmpDir, ".env");
      await fs.writeFile(envFilePath, "REDDIT_CLIENT_ID=envfile-id\n", "utf8");

      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.REDDIT_CLIENT_ID;
      delete childEnv.REDDIT_CLIENT_SECRET;
      delete childEnv.REDDIT_USER_AGENT;
      delete childEnv.STFC_ACCOUNTS;
      delete childEnv.STFC_ACCOUNTS_FILE;

      let exitStatus: number | null = null;
      let stdout = "";
      try {
        stdout = execFileSync(
          process.execPath,
          [
            `--env-file-if-exists=${envFilePath}`,
            "--import",
            "tsx",
            "src/cli.ts",
            "reddit-discover",
            "--mode",
            "auto",
            "--json",
            "--promo-codes",
            promoPath,
            "--dead-codes",
            deadPath,
          ],
          {
            encoding: "utf8",
            env: childEnv,
          },
        );
      } catch (err) {
        const execErr = err as { status?: number; stdout?: string };
        exitStatus = execErr.status ?? null;
        stdout = execErr.stdout ?? "";
      }
      assert.equal(exitStatus, REDDIT_DISCOVER_EXIT_CONFIG_OR_ACCESS);
      const report = JSON.parse(stdout) as RedditScanReport;
      assert.equal(report.status, "missing_config");
      assert.match(report.errorMessage ?? "", /REDDIT_CLIENT_SECRET/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
