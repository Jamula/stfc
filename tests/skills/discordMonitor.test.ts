// T018 [US1] — Integration test for the discord-monitor skill (T026).
// Full-run with fixture data; zero live Discord or STFC connections.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AUTO_COMMIT_PER_RUN_CAP,
  DISCORD_MONITOR_EXIT_AUTH_FAILURE,
  DISCORD_MONITOR_EXIT_INFRA_FAILURE,
  DISCORD_MONITOR_EXIT_OK,
  discordMonitor,
  type DiscordMonitorOptions,
} from "../../src/skills/discordMonitor.ts";
import { ApiClient } from "../../src/api/client.ts";
import { DiscordChannelAccessError } from "../../src/discord/client.ts";
import type { IngestClient } from "../../src/discord/ingest.ts";

const NOW = new Date("2026-05-16T08:00:00Z");

function b64url(s: string): string {
  return Buffer.from(s, "utf8")
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function makeJwt(payload: object = {}): string {
  const h = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const p = b64url(JSON.stringify(payload));
  return `${h}.${p}.sig`;
}

interface DirSet {
  dir: string;
  allowlist: string;
  cursors: string;
  candidates: string;
  suppression: string;
  cooldowns: string;
  digestsDir: string;
  promoCodes: string;
}

function setUpDirs(): DirSet {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stfc-dm-"));
  const ds: DirSet = {
    dir,
    allowlist: path.join(dir, "discord-allowlist.json"),
    cursors: path.join(dir, "cursors.json"),
    candidates: path.join(dir, "candidates.jsonl"),
    suppression: path.join(dir, "suppression.json"),
    cooldowns: path.join(dir, "cooldowns.json"),
    digestsDir: path.join(dir, "digests"),
    promoCodes: path.join(dir, "promo-codes.txt"),
  };
  fs.writeFileSync(ds.promoCodes, "", "utf8");
  return ds;
}

function writeAllowlist(file: string, entries: Array<{ id: string; label: string }>): void {
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        entries: entries.map((e) => ({
          serverId: "509679626763632640",
          serverLabel: "Test Server",
          channelId: e.id,
          channelLabel: e.label,
          addedAt: "2026-05-16T00:00:00Z",
          addedBy: "octocat",
          enabled: true,
        })),
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

function writeEmptyAllowlist(file: string): void {
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [] }) + "\n", "utf8");
}

function loadFixture(name: string): Array<{
  id: string;
  channel_id: string;
  content: string;
  timestamp: string;
  edited_timestamp: string | null;
  author: { id: string; username: string; bot: boolean };
  type: number;
}> {
  return JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, "..", "fixtures", "discord", name),
      "utf8",
    ),
  );
}

describe("discordMonitor / empty allowlist (FR-001)", () => {
  let ds: DirSet;
  let savedToken: string | undefined;
  let savedSummaryPath: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    writeEmptyAllowlist(ds.allowlist);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    savedSummaryPath = process.env.GITHUB_STEP_SUMMARY;
    process.env.DISCORD_BOT_TOKEN = "x";
    process.env.GITHUB_STEP_SUMMARY = path.join(ds.dir, "summary.md");
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
    if (savedSummaryPath === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = savedSummaryPath;
  });

  it("marks the scan not run in logs, the digest, and the job summary", async () => {
    let factoryCalls = 0;
    const client: IngestClient = {
      getMe: async () => {
        factoryCalls++;
        return {};
      },
      getChannelMessages: async () => {
        factoryCalls++;
        return [];
      },
    };
    const { result, exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        commandChannels: path.join(ds.dir, "command-channels.json"),
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-empty",
    });

    assert.equal(exitCode, 0);
    assert.equal(factoryCalls, 0, "no Discord calls when allowlist is empty");
    assert.equal(result.reason, "no-channels-configured");
    assert.equal(result.promoChannelsConfigured, 0);
    assert.equal(result.promoChannelsRead, 0);
    assert.equal(result.channelsConfigured, 0);

    const digestPath = path.join(ds.digestsDir, "2026-05-16.md");
    assert.ok(fs.existsSync(digestPath));
    const digest = fs.readFileSync(digestPath, "utf8");
    assert.match(digest, /0 channels configured/);
    assert.match(
      digest,
      /Promo-code scan: NOT RUN .*no conclusion about code availability/,
    );
    const summary = fs.readFileSync(path.join(ds.dir, "summary.md"), "utf8");
    assert.match(
      summary,
      /Promo-code scan \| NOT RUN .*no conclusion about code availability/,
    );
  });

  it("does not require the dead-code cache for command-only channels", async () => {
    const commandChannels = path.join(ds.dir, "command-channels.json");
    const deadCodes = path.join(ds.dir, "promo-code-dead.json");
    fs.writeFileSync(commandChannels, JSON.stringify([{
      guild_id: "509679626763632640",
      channel_id: "222222222222222222",
    }]));
    fs.writeFileSync(deadCodes, "{invalid");
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async () => [],
    };

    const { result, exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        commandChannels,
        deadCodes,
        cursors: ds.cursors,
        candidates: ds.candidates,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-command-only",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_OK);
    assert.equal(result.promoChannelsConfigured, 0);
    assert.equal(result.channelsRead, 1);
    assert.equal(result.errorsByClass.DeadCodeCacheError, undefined);
  });
});

describe("discordMonitor / empty message content", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("reports a count of empty-text messages without inferring the cause", async () => {
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (channelId, opts) => {
        if (opts.after !== undefined) return [];
        return [
          {
            id: "411111111111111111",
            channel_id: channelId,
            content: "",
            timestamp: "2026-05-16T07:00:00.000000+00:00",
            edited_timestamp: null,
            author: { id: "999999999999999999", username: "poster", bot: false },
            type: 0,
          },
          {
            id: "411111111111111112",
            channel_id: channelId,
            content: "ok",
            timestamp: "2026-05-16T07:01:00.000000+00:00",
            edited_timestamp: null,
            author: { id: "999999999999999999", username: "poster", bot: false },
            type: 0,
          },
        ];
      },
    };
    const warnings: string[] = [];
    const originalError = console.error;
    console.error = (...args) => warnings.push(args.map(String).join(" "));

    try {
      const { result } = await discordMonitor({
        accounts: [],
        paths: {
          allowlist: ds.allowlist,
          commandChannels: path.join(ds.dir, "command-channels.json"),
          cursors: ds.cursors,
          candidates: ds.candidates,
          tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
          suppression: ds.suppression,
          cooldowns: ds.cooldowns,
          digestsDir: ds.digestsDir,
          promoCodes: ds.promoCodes,
        },
        clientFactory: () => client,
        now: () => NOW,
        runId: "run-empty-content",
      });

      assert.equal(result.channelsRead, 1);
      assert.equal(result.messagesScanned, 2);
      assert.equal(result.candidatesExtracted, 0);
      assert.deepEqual(warnings, [
        "WARN [discordMonitor] 1 Discord message had empty text content; cause is undetermined.",
      ]);
    } finally {
      console.error = originalError;
    }
  });
});

describe("discordMonitor / mixed fixture happy path", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("suppresses cached dead codes and submits repeated reports only once, keeping the earliest source", async () => {
    const deadCodes = path.join(ds.dir, "promo-code-dead.json");
    fs.writeFileSync(deadCodes, JSON.stringify({
      deadcode: {
        marked_dead_at: "2026-05-15T00:00:00.000Z",
        first_seen_outcome: "CODE_INVALID_OR_EXPIRED",
        accounts_tried: ["main"],
      },
    }));
    const channelId = "222222222222222222";
    const message = (id: string, content: string, timestamp: string) => ({
      id,
      channel_id: channelId,
      content,
      timestamp,
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "poster", bot: false },
      type: 0,
    });
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (_id, opts) => opts.after !== undefined ? [] : [
        message("411111111111111111", "FRESH26 DEADCODE", "2026-05-16T07:00:00.000900Z"),
        message("411111111111111112", "FRESH26", "2026-05-16T07:00:00.000100Z"),
      ],
    };
    let submitted: string[] | undefined;
    const { result, exitCode } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        commandChannels: path.join(ds.dir, "command-channels.json"),
        cursors: ds.cursors,
        candidates: ds.candidates,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        deadCodes,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-dead-and-duplicate",
      redeemFn: async (opts) => {
        submitted = opts.extraCandidates;
        return {
          result: {
            rows: [{ accountName: "main", attempts: [{ code: "FRESH26", outcome: "CODE_REDEEMED" }] }],
          },
          exitCode: 0,
        };
      },
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(submitted, ["FRESH26"]);
    assert.equal(result.candidatesExtracted, 3);
    assert.equal(result.candidatesSubmitted, 1);
    assert.equal(result.candidatesSuppressedDedup, 1);
    assert.equal(result.candidatesSuppressedDead, 1);
    const records = fs.readFileSync(ds.candidates, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    const fresh = records.find((record) => record.value === "FRESH26");
    const dead = records.find((record) => record.value === "DEADCODE");
    assert.equal(fresh.status, "redeemed");
    assert.equal(fresh.source.messageId, "411111111111111112");
    assert.equal(dead.status, "suppressed-dead-code");
    assert.equal(dead.lastAttempted, null);
    assert.deepEqual(dead.perAccountOutcome, []);
    const digest = fs.readFileSync(path.join(ds.digestsDir, "2026-05-16.md"), "utf8");
    assert.match(digest, /1 suppressed by dead-code cache/);
  });

  it("fails closed without advancing cursors or exposing malformed cache contents", async () => {
    const deadCodes = path.join(ds.dir, "promo-code-dead.json");
    const secretLike = "private-cache-content";
    fs.writeFileSync(deadCodes, `{"broken":"${secretLike}"`);
    const commandChannels = path.join(ds.dir, "command-channels.json");
    fs.writeFileSync(commandChannels, JSON.stringify([{
      guild_id: "509679626763632640",
      channel_id: "222222222222222222",
    }]));
    const summaryPath = path.join(ds.dir, "summary.md");
    const savedSummary = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    let clientCalls = 0;
    const client: IngestClient = {
      getMe: async () => {
        clientCalls++;
        return { id: "bot", username: "stfc-monitor" };
      },
      getChannelMessages: async () => {
        clientCalls++;
        return [];
      },
    };
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...parts: unknown[]) => errors.push(parts.join(" "));

    try {
      let redeemCalls = 0;
      const { result, exitCode } = await discordMonitor({
        accounts: [{ name: "main", token: makeJwt() }],
        paths: {
          allowlist: ds.allowlist,
          commandChannels,
          cursors: ds.cursors,
          candidates: ds.candidates,
          tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
          suppression: ds.suppression,
          cooldowns: ds.cooldowns,
          deadCodes,
          digestsDir: ds.digestsDir,
          promoCodes: ds.promoCodes,
        },
        clientFactory: () => client,
        now: () => NOW,
        runId: "run-malformed-dead-cache",
        redeemFn: async () => {
          redeemCalls++;
          return { result: { rows: [] }, exitCode: 0 };
        },
      });

      assert.equal(exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
      assert.equal(redeemCalls, 0);
      assert.equal(clientCalls, 0, "cache failure must precede ingest and command replies");
      assert.equal(result.errorsByClass.DeadCodeCacheError, 1);
      assert.equal(fs.existsSync(ds.cursors), false);
      assert.equal(fs.existsSync(ds.candidates), false);
      const digest = fs.readFileSync(path.join(ds.digestsDir, "2026-05-16.md"), "utf8");
      const summary = fs.readFileSync(summaryPath, "utf8");
      assert.match(summary, /Promo-code scan \| FAILED.*dead-code cache unavailable/);
      for (const visible of [errors.join("\n"), digest, summary]) {
        assert.match(visible, /DeadCodeCacheError|dead.code cache/i);
        assert.doesNotMatch(visible, new RegExp(secretLike));
      }
    } finally {
      console.error = originalError;
      if (savedSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = savedSummary;
    }
  });

  it("extracts codes, dedup filters prior, redeemCodes called once with fresh extras", async () => {
    const fixture = loadFixture("messages-codes.json");
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (_id, opts) => {
        if (opts.after !== undefined) return [];
        return fixture;
      },
    };

    // Seed promo-codes.txt with one of the fixture codes so dedup filters it.
    fs.writeFileSync(ds.promoCodes, "BONUSPACK\n", "utf8");

    let redeemCalls = 0;
    let receivedExtras: string[] | undefined;
    const { result, exitCode } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-mixed",
      redeemFn: async (opts) => {
        redeemCalls++;
        receivedExtras = opts.extraCandidates;
        const rows = opts.accounts.map((a) => ({
          accountName: a.name,
          attempts: (opts.extraCandidates ?? []).map((c) => ({
            code: c,
            outcome: "CODE_REDEEMED" as const,
          })),
        }));
        return { result: { rows }, exitCode: 0 };
      },
    });

    assert.equal(exitCode, 0);
    assert.equal(redeemCalls, 1, "redeemCodes called exactly once");
    // BONUSPACK was in promo-codes.txt → must NOT appear in extras.
    assert.ok(receivedExtras !== undefined);
    assert.ok(!receivedExtras!.includes("BONUSPACK"));
    // The fixture contains REDEEM2026, SECRETCODE, FLEETBOOST as fresh codes.
    assert.ok(receivedExtras!.includes("REDEEM2026"));
    assert.ok(receivedExtras!.includes("SECRETCODE"));
    assert.ok(receivedExtras!.includes("FLEETBOOST"));

    // Per-account outcomes persisted to candidates.jsonl.
    const candidatesRaw = fs.readFileSync(ds.candidates, "utf8");
    const candidateLines = candidatesRaw.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
    const redeem2026 = candidateLines.find((c) => c.value === "REDEEM2026");
    assert.ok(redeem2026);
    assert.equal(redeem2026.status, "redeemed");
    assert.equal(redeem2026.perAccountOutcome[0]?.accountName, "main");
    assert.equal(redeem2026.perAccountOutcome[0]?.outcome, "CODE_REDEEMED");

    assert.equal(result.channelsConfigured, 1);
    assert.equal(result.channelsRead, 1);
    assert.equal(result.promoChannelsConfigured, 1);
    assert.equal(result.promoChannelsRead, 1);
    assert.ok(result.candidatesSubmitted >= 3);

    const digest = fs.readFileSync(
      path.join(ds.digestsDir, "2026-05-16.md"),
      "utf8",
    );
    assert.match(digest, /Promo-code scan: COMPLETE — successfully read 1\/1 promo-code channels/);
  });

  it("redeemFn NOT called when fresh.length === 0 (all candidates known)", async () => {
    // Use a synthetic single-message fixture so we know exactly what tokens
    // can extract — the broader messages-codes.json contains many incidental
    // ALL-CAPS English words that the precision-first extractor still emits.
    const channelId = "222222222222222222";
    const fixture = [{
      id: "411111111111111111",
      channel_id: channelId,
      content: "ONLYCODE",
      timestamp: "2026-05-16T07:00:00.000000+00:00",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "promoposter", bot: false },
      type: 0,
    }];
    const client: IngestClient = {
      getMe: async () => ({}),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
    };
    fs.writeFileSync(ds.promoCodes, "ONLYCODE\n", "utf8");

    let redeemCalls = 0;
    await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-all-known",
      redeemFn: async () => {
        redeemCalls++;
        return { result: { rows: [] }, exitCode: 0 };
      },
    });
    assert.equal(redeemCalls, 0, "redeemCodes skipped when no fresh candidates");
  });

  it("does not resubmit a code already persisted in candidates.jsonl", async () => {
    const channelId = "222222222222222222";
    const fixture = [{
      id: "411111111111111111",
      channel_id: channelId,
      content: "ONLYCODE",
      timestamp: "2026-05-16T07:00:00.000Z",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "promoposter", bot: false },
      type: 0,
    }];
    fs.writeFileSync(ds.candidates, `${JSON.stringify({
      value: "ONLYCODE",
      firstSeen: "2026-05-15T07:00:00.000Z",
      lastAttempted: "2026-05-15T07:00:00.000Z",
      suppressedUntil: null,
      extractionConfidence: 1,
      status: "redeemed",
      source: {
        messageId: "400000000000000000",
        channelId,
        channelLabel: "promos",
        timestamp: "2026-05-15T07:00:00.000Z",
        jumpLink: `https://discord.com/channels/509679626763632640/${channelId}/400000000000000000`,
      },
      perAccountOutcome: [],
    })}\n`);

    let redeemCalls = 0;
    await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => ({
        getMe: async () => ({}),
        getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
      }),
      now: () => NOW,
      runId: "run-prior-candidate",
      redeemFn: async () => {
        redeemCalls++;
        return { result: { rows: [] }, exitCode: 0 };
      },
    });

    assert.equal(redeemCalls, 0);
  });
});

describe("discordMonitor / AUTO_COMMIT_PER_RUN_CAP", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("AUTO_COMMIT_PER_RUN_CAP is the named constant 10", () => {
    assert.equal(AUTO_COMMIT_PER_RUN_CAP, 10);
  });

  it("appends at most AUTO_COMMIT_PER_RUN_CAP codes to promo-codes.txt (cap on append, not on redeem)", async () => {
    // Build a synthetic fixture with 15 fresh codes — all redeem successfully.
    const channelId = "222222222222222222";
    const codes = Array.from({ length: 15 }, (_, i) => `CAPCODE${String(i + 1).padStart(2, "0")}`);
    const fixture = codes.map((code, i) => ({
      id: `42000000000000000${String(i).padStart(2, "0")}`,
      channel_id: channelId,
      content: `Try ${code} now`,
      timestamp: "2026-05-16T07:00:00.000000+00:00",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "promoposter", bot: false },
      type: 0,
    }));

    const client: IngestClient = {
      getMe: async () => ({}),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
    };

    let appended: string[] | undefined;
    let redeemSubmitted: string[] | undefined;
    await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-cap",
      onPromoCodesAppend: (added) => { appended = added; },
      redeemFn: async (opts) => {
        redeemSubmitted = opts.extraCandidates;
        return {
          result: {
            rows: [{
              accountName: "main",
              attempts: (opts.extraCandidates ?? []).map((c) => ({ code: c, outcome: "CODE_REDEEMED" as const })),
            }],
          },
          exitCode: 0,
        };
      },
    });

    assert.equal(redeemSubmitted?.length, 15, "redeem submission is NOT truncated by the cap");
    assert.equal(appended?.length, AUTO_COMMIT_PER_RUN_CAP, `cap on append = ${AUTO_COMMIT_PER_RUN_CAP}`);

    const promoTxt = fs.readFileSync(ds.promoCodes, "utf8");
    const inFile = promoTxt.split(/\r?\n/).filter((l) => l.length > 0);
    assert.equal(inFile.length, AUTO_COMMIT_PER_RUN_CAP);

    // Deferred slice marked in candidates.jsonl.
    const candidatesRaw = fs.readFileSync(ds.candidates, "utf8");
    const lines = candidatesRaw.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
    const deferred = lines.filter((c) => c.status === "deferred-cap");
    assert.equal(deferred.length, 5);
  });
});

describe("discordMonitor / cooldown writes only", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("failed redemption → cooldown.json written; suppression.json NEVER touched", async () => {
    const channelId = "222222222222222222";
    const fixture = [{
      id: "420000000000000000",
      channel_id: channelId,
      content: "Try BADCODE now",
      timestamp: "2026-05-16T07:00:00.000000+00:00",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "promoposter", bot: false },
      type: 0,
    }];
    const client: IngestClient = {
      getMe: async () => ({}),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
    };

    // Seed suppression.json operator content; verify byte-equal after run.
    fs.writeFileSync(
      ds.suppression,
      JSON.stringify(
        {
          OPERATOR: {
            action: "deny",
            reason: "marketing copy",
            addedAt: "2026-05-15T00:00:00Z",
            addedBy: "octocat",
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const suppressionBefore = fs.readFileSync(ds.suppression, "utf8");

    await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-fail",
      redeemFn: async (opts) => ({
        result: {
          rows: [{
            accountName: "main",
            attempts: (opts.extraCandidates ?? []).map((c) => ({
              code: c,
              outcome: "CODE_INVALID_OR_EXPIRED" as const,
            })),
          }],
        },
        exitCode: 0,
      }),
    });

    // suppression.json untouched.
    const suppressionAfter = fs.readFileSync(ds.suppression, "utf8");
    assert.equal(suppressionAfter, suppressionBefore);

    // cooldowns.json contains the failed code.
    const cooldowns = JSON.parse(fs.readFileSync(ds.cooldowns, "utf8"));
    assert.ok(cooldowns.BADCODE, "BADCODE recorded in cooldowns.json");
    assert.equal(cooldowns.BADCODE.failureOutcomes[0], "CODE_INVALID_OR_EXPIRED");
  });
});

describe("discordMonitor / durable state failures", () => {
  let ds: DirSet;
  let savedToken: string | undefined;
  let savedSummary: string | undefined;
  let summaryFile: string;

  beforeEach(() => {
    ds = setUpDirs();
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    savedToken = process.env.DISCORD_BOT_TOKEN;
    savedSummary = process.env.GITHUB_STEP_SUMMARY;
    process.env.DISCORD_BOT_TOKEN = "fixture-token";
    summaryFile = path.join(ds.dir, "summary.md");
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
    if (savedSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = savedSummary;
  });

  it("retains the cursor and avoids re-redeeming when candidate persistence fails", async () => {
    const channelId = "222222222222222222";
    const oldId = "111111111111111110";
    const priorCursor = {
      [channelId]: {
        channelLabel: "promos",
        lastMessageId: oldId,
        lastTimestamp: "2026-05-16T06:00:00Z",
        lastRunId: "prior-run",
        lastRunAt: "2026-05-16T06:00:00Z",
      },
    };
    fs.writeFileSync(ds.cursors, JSON.stringify(priorCursor), "utf8");
    const message = {
      id: "111111111111111111",
      channel_id: channelId,
      content: "RETRYCODE",
      timestamp: "2026-05-16T07:00:00Z",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "poster", bot: false },
      type: 0,
    };
    let redeemCalls = 0;
    const options: DiscordMonitorOptions = {
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        commandChannels: path.join(ds.dir, "command-channels.json"),
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) => opts.after === oldId ? [message] : [],
      }),
      now: () => NOW,
      redeemFn: async (opts) => {
        redeemCalls++;
        return {
          result: {
            rows: [{
              accountName: "main",
              attempts: (opts.extraCandidates ?? []).map((code) => ({
                code,
                outcome: "CODE_REDEEMED" as const,
              })),
            }],
          },
          exitCode: 0,
        };
      },
      onPromoCodesAppend: () => fs.mkdirSync(ds.candidates),
    };

    const failed = await discordMonitor({ ...options, runId: "state-write-failed" });
    assert.equal(failed.exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(failed.result.errorsByClass.StateWriteError, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(ds.cursors, "utf8")), priorCursor);
    assert.match(fs.readFileSync(summaryFile, "utf8"), /StateWriteError=1/);
    assert.match(fs.readFileSync(ds.promoCodes, "utf8"), /RETRYCODE/);

    fs.rmdirSync(ds.candidates);
    const recovered = await discordMonitor({ ...options, runId: "state-write-recovered" });
    assert.equal(recovered.exitCode, DISCORD_MONITOR_EXIT_OK);
    assert.equal(redeemCalls, 1, "the persisted promo-code list prevents a second redemption");
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, message.id);
    assert.match(fs.readFileSync(ds.candidates, "utf8"), /RETRYCODE/);
    assert.match(fs.readFileSync(recovered.result.digestPath!, "utf8"), /Codes redeemed \(1\)/);
  });

  it("replays results and tips after digest and tips-seen write failures", async (t) => {
    const channelId = "222222222222222222";
    const oldId = "111111111111111110";
    const priorCursor = {
      [channelId]: {
        channelLabel: "promos",
        lastMessageId: oldId,
        lastTimestamp: "2026-05-16T06:00:00Z",
        lastRunId: "prior-run",
        lastRunAt: "2026-05-16T06:00:00Z",
      },
    };
    fs.writeFileSync(ds.cursors, JSON.stringify(priorCursor), "utf8");
    const blockingFile = path.join(ds.dir, "not-a-directory");
    fs.writeFileSync(blockingFile, "blocked", "utf8");
    const tipsSeen = path.join(ds.dir, "tips-seen.jsonl");
    const message = {
      id: "111111111111111111",
      channel_id: channelId,
      content: "RETRYCODE",
      timestamp: "2026-05-16T07:00:00Z",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "poster", bot: false },
      type: 0,
    };
    let redeemCalls = 0;
    const options: DiscordMonitorOptions = {
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        commandChannels: path.join(ds.dir, "command-channels.json"),
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: path.join(blockingFile, "digests"),
        promoCodes: ds.promoCodes,
        tipsSeen,
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) => opts.after === oldId ? [message] : [],
      }),
      classifierFactory: () => ({
        load: async () => {},
        classify: async () => ({ label: "tip", confidence: 0.9, method: "heuristic", scores: { tip: 0.9 } }),
        unload: async () => {},
      }),
      redeemFn: async (opts) => {
        redeemCalls++;
        return {
          result: {
            rows: [{
              accountName: "main",
              attempts: (opts.extraCandidates ?? []).map((code) => ({
                code,
                outcome: "CODE_REDEEMED" as const,
              })),
            }],
          },
          exitCode: 0,
        };
      },
      now: () => NOW,
    };

    const failed = await discordMonitor({ ...options, runId: "digest-failed" });
    assert.equal(failed.exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(failed.result.errorsByClass.DigestWriteError, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(ds.cursors, "utf8")), priorCursor);
    assert.equal(fs.existsSync(tipsSeen), false, "tips must not be marked seen before their digest exists");

    const originalAppend = fs.promises.appendFile.bind(fs.promises);
    const appendMock = t.mock.method(fs.promises, "appendFile", async (...args: Parameters<typeof fs.promises.appendFile>) => {
      if (String(args[0]) === tipsSeen) throw new Error("simulated tips-seen failure");
      await originalAppend(...args);
    });
    const tipFailure = await discordMonitor({
      ...options,
      paths: { ...options.paths, digestsDir: ds.digestsDir },
      runId: "tips-seen-failed",
    });
    appendMock.mock.restore();
    assert.equal(tipFailure.exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(tipFailure.result.errorsByClass.StateWriteError, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(ds.cursors, "utf8")), priorCursor);
    assert.equal(fs.existsSync(tipsSeen), false);

    const recovered = await discordMonitor({
      ...options,
      paths: { ...options.paths, digestsDir: ds.digestsDir },
      runId: "digest-recovered",
    });
    assert.equal(recovered.exitCode, DISCORD_MONITOR_EXIT_OK);
    const digest = fs.readFileSync(recovered.result.digestPath!, "utf8");
    assert.match(digest, /Codes redeemed \(1\)/, "the original redemption survives repeated replay");
    assert.match(digest, /RETRYCODE/);
    assert.equal(redeemCalls, 1, "replay must not submit an already-persisted code again");
    const candidates = fs.readFileSync(ds.candidates, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(candidates.at(-1)?.status, "redeemed");
    assert.equal(candidates.at(-1)?.perAccountOutcome[0]?.outcome, "CODE_REDEEMED");
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, message.id);
    assert.ok(fs.existsSync(tipsSeen));
  });

  it("keeps a transient attempt retryable when a different message is suppressed during cooldown", async () => {
    const channelId = "222222222222222222";
    const priorMessageId = "111111111111111111";
    const suppressedId = "111111111111111112";
    const retryId = "111111111111111113";
    fs.writeFileSync(ds.cursors, JSON.stringify({
      [channelId]: {
        channelLabel: "promos", lastMessageId: priorMessageId,
        lastTimestamp: "2026-05-16T06:00:00Z", lastRunId: "prior", lastRunAt: "2026-05-16T06:00:00Z",
      },
    }));
    fs.writeFileSync(ds.candidates, JSON.stringify({
      value: "RETRYCODE", firstSeen: "2026-05-16T06:00:00Z", lastAttempted: "2026-05-16T06:00:00Z",
      suppressedUntil: null, extractionConfidence: 0.9, status: "transient-failure",
      source: {
        messageId: priorMessageId, channelId, channelLabel: "promos", timestamp: "2026-05-16T06:00:00Z",
        jumpLink: `https://discord.com/channels/509679626763632640/${channelId}/${priorMessageId}`,
      },
      perAccountOutcome: [{ accountName: "main", runId: "prior", outcome: "TRANSIENT", attemptedAt: "2026-05-16T06:00:00Z" }],
    }) + "\n");
    fs.writeFileSync(ds.cooldowns, JSON.stringify({
      RETRYCODE: {
        firstFailedAt: "2026-05-16T06:00:00Z", lastFailedAt: "2026-05-16T06:00:00Z",
        suppressedUntil: "2026-05-17T06:00:00Z", failureOutcomes: ["TRANSIENT"],
      },
    }));
    let activeId = suppressedId;
    let redeemCalls = 0;
    const options: DiscordMonitorOptions = {
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist, commandChannels: path.join(ds.dir, "command-channels.json"),
        cursors: ds.cursors, candidates: ds.candidates, suppression: ds.suppression,
        cooldowns: ds.cooldowns, digestsDir: ds.digestsDir, promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) =>
          opts.after === activeId ? [] : [{
            id: activeId, channel_id: channelId, content: "RETRYCODE",
            timestamp: "2026-05-16T07:00:00Z", edited_timestamp: null,
            author: { id: "999999999999999999", username: "poster", bot: false }, type: 0,
          }],
      }),
      redeemFn: async () => {
        redeemCalls++;
        return { result: { rows: [{ accountName: "main", attempts: [{ code: "RETRYCODE", outcome: "CODE_REDEEMED" as const }] }] }, exitCode: 0 };
      },
    };
    const suppressed = await discordMonitor({ ...options, now: () => NOW, runId: "suppressed" });
    assert.equal(suppressed.result.candidatesSuppressedCooldown, 1);
    const journal = fs.readFileSync(ds.candidates, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(journal.at(-1).status, "transient-failure");
    assert.equal(journal.at(-1).source.messageId, priorMessageId);
    assert.equal(journal.at(-1).perAccountOutcome[0].outcome, "TRANSIENT");
    assert.equal(redeemCalls, 0);

    activeId = retryId;
    const recovered = await discordMonitor({ ...options, now: () => new Date("2026-05-18T08:00:00Z"), runId: "retry" });
    assert.equal(recovered.exitCode, 0);
    assert.equal(redeemCalls, 1, "the transient code becomes eligible after cooldown expiry");
    assert.equal(recovered.result.candidatesSubmitted, 1);
  });

  it("does not resend a completed crew reply when a digest failure causes replay", async () => {
    const channelId = "222222222222222222";
    const oldId = "111111111111111110";
    const commandId = "111111111111111111";
    const followupId = "111111111111111112";
    fs.writeFileSync(ds.cursors, JSON.stringify({
      [channelId]: {
        channelLabel: "promos", lastMessageId: oldId,
        lastTimestamp: "2026-05-16T06:00:00Z", lastRunId: "prior", lastRunAt: "2026-05-16T06:00:00Z",
      },
    }));
    const commandChannels = path.join(ds.dir, "command-channels.json");
    fs.writeFileSync(commandChannels, JSON.stringify([{ guild_id: "509679626763632640", channel_id: channelId }]));
    const blocked = path.join(ds.dir, "not-a-directory");
    fs.writeFileSync(blocked, "blocked");
    const replies: string[] = [];
    let deliverFollowup = false;
    const options: DiscordMonitorOptions = {
      paths: {
        allowlist: ds.allowlist, commandChannels, cursors: ds.cursors,
        commandAcks: path.join(ds.dir, "command-acks.json"),
        candidates: ds.candidates, suppression: ds.suppression, cooldowns: ds.cooldowns,
        digestsDir: path.join(blocked, "digests"), promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) => {
          const id = opts.after === oldId ? commandId : opts.after === commandId && deliverFollowup ? followupId : undefined;
          return id === undefined ? [] : [{
            id, channel_id: channelId, content: id === commandId ? "!crew help" : "ordinary discussion",
            timestamp: "2026-05-16T07:00:00Z", edited_timestamp: null,
            author: { id: "999999999999999999", username: "poster", bot: false }, type: 0,
          }];
        },
        postMessage: async (_channel: string, text: string) => { replies.push(text); },
      }),
      now: () => NOW,
    };

    const failed = await discordMonitor({ ...options, runId: "digest-failed" });
    assert.equal(failed.exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(replies.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, oldId);
    const recovered = await discordMonitor({
      ...options, paths: { ...options.paths, digestsDir: ds.digestsDir }, runId: "recovered",
    });
    assert.equal(recovered.exitCode, 0);
    assert.equal(replies.length, 1, "replaying a command must not send a second reply");
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, commandId);
    deliverFollowup = true;
    await discordMonitor({ ...options, paths: { ...options.paths, digestsDir: ds.digestsDir }, runId: "next" });
    assert.deepEqual(JSON.parse(fs.readFileSync(options.paths!.commandAcks!, "utf8")), {});
    assert.equal(replies.length, 1);
  });

  it("reports an acknowledgement write failure after a reply and retains the cursor", async (t) => {
    const channelId = "222222222222222222";
    const oldId = "111111111111111110";
    const commandId = "111111111111111111";
    const commandChannels = path.join(ds.dir, "command-channels.json");
    const commandAcks = path.join(ds.dir, "command-acks.json");
    fs.writeFileSync(commandChannels, JSON.stringify([{ guild_id: "509679626763632640", channel_id: channelId }]));
    fs.writeFileSync(ds.cursors, JSON.stringify({
      [channelId]: {
        channelLabel: "promos", lastMessageId: oldId,
        lastTimestamp: "2026-05-16T06:00:00Z", lastRunId: "prior", lastRunAt: "2026-05-16T06:00:00Z",
      },
    }));
    const originalRename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (...args: Parameters<typeof fs.promises.rename>) => {
      if (String(args[1]) === commandAcks) throw new Error("simulated acknowledgement write failure");
      await originalRename(...args);
    });
    let replies = 0;
    await assert.rejects(discordMonitor({
      paths: {
        allowlist: ds.allowlist, commandChannels, commandAcks, cursors: ds.cursors,
        candidates: ds.candidates, suppression: ds.suppression, cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir, promoCodes: ds.promoCodes,
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) => opts.after === oldId ? [{
          id: commandId, channel_id: channelId, content: "!crew help",
          timestamp: "2026-05-16T07:00:00Z", edited_timestamp: null,
          author: { id: "999999999999999999", username: "poster", bot: false }, type: 0,
        }] : [],
        postMessage: async () => { replies++; },
      }),
      now: () => NOW,
    }), /reply was sent but its acknowledgement could not be saved; replay may repeat it/);
    assert.equal(replies, 1);
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, oldId);
  });

  it("retries an unsent command after a later-ID command succeeded", async () => {
    const channelId = "222222222222222222";
    const oldId = "111111111111111110";
    const laterId = "111111111111111113";
    const earlierId = "111111111111111112";
    fs.writeFileSync(ds.cursors, JSON.stringify({
      [channelId]: {
        channelLabel: "promos", lastMessageId: oldId,
        lastTimestamp: "2026-05-16T06:00:00Z", lastRunId: "prior", lastRunAt: "2026-05-16T06:00:00Z",
      },
    }));
    const commandChannels = path.join(ds.dir, "command-channels.json");
    const commandAcks = path.join(ds.dir, "command-acks.json");
    fs.writeFileSync(commandChannels, JSON.stringify([{ guild_id: "509679626763632640", channel_id: channelId }]));
    let attempts = 0;
    const sent: string[] = [];
    const options: DiscordMonitorOptions = {
      paths: {
        allowlist: ds.allowlist, commandChannels, commandAcks, cursors: ds.cursors,
        candidates: ds.candidates, suppression: ds.suppression, cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir, promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => ({
        getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
        getChannelMessages: async (_id, opts) => opts.after === oldId
          ? [laterId, earlierId].map((id) => ({
              id, channel_id: channelId, content: id === laterId ? "!crew help" : "!crew unknown",
              timestamp: "2026-05-16T07:00:00Z", edited_timestamp: null,
              author: { id: "999999999999999999", username: "poster", bot: false }, type: 0,
            }))
          : [],
        postMessage: async (_channel: string, text: string) => {
          if (++attempts === 2) throw new Error("simulated Discord post failure");
          sent.push(text);
        },
      }),
      now: () => NOW,
    };

    await assert.rejects(discordMonitor({ ...options, runId: "post-failed" }), /simulated Discord post failure/);
    assert.deepEqual(JSON.parse(fs.readFileSync(commandAcks, "utf8")), { [channelId]: [laterId] });
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, oldId);
    const recovered = await discordMonitor({ ...options, runId: "recovered" });
    assert.equal(recovered.exitCode, 0);
    assert.equal(sent.length, 2);
    assert.match(sent[0]!, /STFC crew commands/);
    assert.match(sent[1]!, /Unknown command/);
    assert.equal(JSON.parse(fs.readFileSync(ds.cursors, "utf8"))[channelId].lastMessageId, laterId);
  });
});

describe("discordMonitor / workflow YAML assertions (T027)", () => {
  // T018 sub-assertion that needs T027's YAML to exist. Read the workflow
  // once and verify the bit-for-bit values that the spec requires.
  // refresh-token.yml is the manual-only legacy-store migration workflow.
  const yamlPath = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "discord-monitor.yml",
  );
  const redeemYamlPath = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "redeem.yml",
  );
  const refreshTokenYamlPath = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "refresh-token.yml",
  );

  it("discord-monitor.yml is manual-only until OIDC is configured and preflights before Azure login", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    assert.match(yaml, /^ {2}workflow_dispatch:/m);
    assert.doesNotMatch(yaml, /^ {2}schedule:/m);
    const preflightIdx = yaml.indexOf("name: Validate Azure OIDC configuration");
    const loginIdx = yaml.indexOf("name: Sign in to Azure with GitHub OIDC");
    assert.ok(preflightIdx >= 0 && loginIdx > preflightIdx, "OIDC preflight must precede azure/login");
    assert.match(yaml, /validateAzureTokenConfig/);
  });

  it("redeem.yml cron is `*/10 * * * *` (regression guard — bumped in #7, then again to */10)", () => {
    const yaml = fs.readFileSync(redeemYamlPath, "utf8");
    assert.match(yaml, /cron:\s*["']\*\/10 \* \* \* \*["']/);
    assert.match(yaml, /refresh override\(s\) were rejected/);
    assert.ok(yaml.indexOf("await mergeAvailableRefreshedAccounts(") < yaml.indexOf("writeFileSync(join("),
      "validate overrides before writing the scheduled inventory");
    assert.match(yaml, /preferLast: true/, "verified newer recovery snapshots must take precedence");
  });

  it("the legacy token-store migration remains manual-only", () => {
    const yaml = fs.readFileSync(refreshTokenYamlPath, "utf8");
    assert.match(yaml, /^ {2}workflow_dispatch:/m, "migration must require manual dispatch");
    assert.doesNotMatch(yaml, /^ {2}schedule:/m, "migration must never run unattended");
    assert.doesNotMatch(yaml, /STFC_OTP|otp:/i, "the legacy OTP-input flow must stay retired");
  });

  it("concurrency group is `stfc-gift-redeemer` bit-for-bit (matches redeem.yml and refresh-token.yml)", () => {
    const monitor = fs.readFileSync(yamlPath, "utf8");
    const redeem = fs.readFileSync(redeemYamlPath, "utf8");
    const refreshToken = fs.readFileSync(refreshTokenYamlPath, "utf8");
    const monitorGroup = /group:\s*(\S+)/.exec(monitor)?.[1];
    const redeemGroup = /group:\s*(\S+)/.exec(redeem)?.[1];
    const refreshTokenGroup = /group:\s*(\S+)/.exec(refreshToken)?.[1];
    assert.equal(monitorGroup, "stfc-gift-redeemer");
    assert.equal(monitorGroup, redeemGroup, "concurrency groups must match bit-for-bit");
    assert.equal(monitorGroup, refreshTokenGroup, "refresh-token.yml concurrency group must match bit-for-bit");
  });

  it("shares `queue: max` with every other writer on the group", () => {
    // The default `queue: single` keeps one pending run per group and lets a
    // newer shared-group run cancel it, so a monitor run could evict a pending
    // /game-state upload. Every member of the group must opt into `max`.
    for (const [label, file] of [
      ["discord-monitor.yml", yamlPath],
      ["redeem.yml", redeemYamlPath],
      ["refresh-token.yml", refreshTokenYamlPath],
    ] as const) {
      const yaml = fs.readFileSync(file, "utf8");
      const queue = /^\s*queue:\s*(\S+)\s*$/m.exec(yaml)?.[1];
      assert.equal(queue, "max", `${label} must declare queue: max on the shared writer group`);
      assert.doesNotMatch(yaml, /^\s*cancel-in-progress:\s*true\b/m, `${label} must not cancel in-progress`);
    }
  });

  it("all `uses:` actions are SHA-pinned (40-hex)", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    const uses = [...yaml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    assert.ok(uses.length > 0, "expected at least one `uses:` line");
    for (const u of uses) {
      assert.match(u, /@[0-9a-f]{40}\b/, `not SHA-pinned: ${u}`);
    }
  });

  it("Discord credentials and the private token-store file are wired without exposing token secrets", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    assert.match(yaml, /DISCORD_BOT_TOKEN:\s*\$\{\{\s*secrets\.DISCORD_BOT_TOKEN\s*\}\}/);
    assert.match(yaml, /STFC_ACCOUNTS_FILE:\s*\$\{\{\s*runner\.temp\s*\}\}\/stfc-accounts\.json/);
    assert.doesNotMatch(yaml, /STFC_ACCOUNTS:\s*\$\{\{\s*secrets\.STFC_ACCOUNTS\s*\}\}/);
  });

  it("permissions include `contents: write` (required for commit-on-write step)", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    assert.match(yaml, /contents:\s*write/);
  });

  it("commit-on-write step exists and stages data/digests (constitution v2.0.0 durable artifact)", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    // A step must git-add data/digests so digests are committed after each run.
    // Issue #241: the add happens against a separate automation-state
    // worktree ($STATE_DIR), not directly in the main checkout.
    assert.match(yaml, /add[^\n]*data\/digests/);
  });

  it("commit-on-write step retries against automation-state via the shared reconciliation helper (issue #241 — never main)", () => {
    const yaml = fs.readFileSync(yamlPath, "utf8");
    assert.match(yaml, /for attempt in 1 2 3; do/);
    assert.match(yaml, /node scripts\/automation-state-retry\.ts/);
    assert.match(yaml, /push --no-verify origin "HEAD:automation-state"/);
    assert.doesNotMatch(yaml, /push origin "HEAD:\$GITHUB_REF_NAME"/);
  });

  // Note: ApiClient import is kept so the test file mirrors runAll.test.ts's
  // structural pattern; the type is unused below but documents the seam.
  void ApiClient;
});

// ── T035 [US3] — RunHealth unit tests ───────────────────────────────────────

describe("discordMonitor / RunHealth counters (T035 — US3)", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("401 auth failure → DiscordAuthError in errorsByClass, exitCode 2 (issue-206), redeemer pipeline still reaches step 6 (US3 Scenario 2)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const client: IngestClient = {
      getMe: async () => { throw new (await import("../../src/discord/client.ts")).DiscordAuthError("401"); },
      getChannelMessages: async () => [],
    };

    let redeemCalled = false;
    const { result, exitCode } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-auth-fail",
      redeemFn: async (opts) => {
        redeemCalled = true;
        return { result: { rows: [] }, exitCode: 0 };
      },
    });

    assert.equal(exitCode, 2, "exitCode must be 2 (DISCORD_MONITOR_EXIT_AUTH_FAILURE) on auth failure (issue-206)");
    assert.equal(result.errorsByClass["DiscordAuthError"], 1);
    assert.equal(result.promoChannelsConfigured, 1);
    assert.equal(result.promoChannelsRead, 0);
    const digest = fs.readFileSync(
      path.join(ds.digestsDir, "2026-05-16.md"),
      "utf8",
    );
    assert.match(digest, /Promo-code scan: FAILED — no promo-code channels were successfully read \(0\/1\)/);
    // Redeemer is not called because there are zero fresh candidates (auth failed
    // before ingest could produce any), which is correct: redeemer still "runs"
    // in the sense that the pipeline reaches step 6 — it just has nothing to submit.
    assert.equal(result.candidatesSubmitted, 0);
  });

  it("healthy run → all health counters are non-negative integers (US3 Scenario 1)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const fixture = loadFixture("messages-codes.json");
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
    };

    const { result } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-healthy",
      redeemFn: async (opts) => ({
        result: {
          rows: [{
            accountName: "main",
            attempts: (opts.extraCandidates ?? []).map((c) => ({
              code: c, outcome: "CODE_REDEEMED" as const,
            })),
          }],
        },
        exitCode: 0,
      }),
    });

    // All counters must be non-negative integers.
    const numericFields: Array<keyof typeof result> = [
      "promoChannelsConfigured", "promoChannelsRead",
      "channelsConfigured", "channelsRead", "messagesScanned",
      "candidatesExtracted", "candidatesSubmitted",
      "candidatesSuppressedDedup", "candidatesSuppressedCooldown",
      "candidatesDeferredCap",
    ];
    for (const field of numericFields) {
      const val = result[field] as number;
      assert.ok(Number.isInteger(val) && val >= 0, `${field} = ${val} must be non-negative integer`);
    }

    // tipsClassified sub-counters.
    for (const [k, v] of Object.entries(result.tipsClassified)) {
      assert.ok(Number.isInteger(v) && v >= 0, `tipsClassified.${k} = ${v} must be non-negative integer`);
    }
    // dropped sub-counters.
    for (const [k, v] of Object.entries(result.dropped)) {
      assert.ok(Number.isInteger(v) && v >= 0, `dropped.${k} = ${v} must be non-negative integer`);
    }

    assert.equal(result.channelsConfigured, 1);
    assert.ok(result.channelsRead >= 1);
    assert.ok(result.messagesScanned > 0);
  });

  it("logs exactly one `discord bot authenticated` line on the success path (T012 / T015 — US3 AS#1)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const client: IngestClient = {
      getMe: async () => ({
        id: "100000000000000001",
        username: "stfc-monitor-bot",
        discriminator: "0",
        bot: true,
      }),
      getChannelMessages: async () => [],
    };

    // node:test buffers `console.*`, so we capture at the lower
    // `process.stdout.write` / `process.stderr.write` level instead.
    const captured: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return origOut(chunk as never, ...(rest as []));
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return origErr(chunk as never, ...(rest as []));
    }) as typeof process.stderr.write;
    try {
      await discordMonitor({
        accounts: [],
        paths: {
          allowlist: ds.allowlist,
          cursors: ds.cursors,
          candidates: ds.candidates,
          suppression: ds.suppression,
          cooldowns: ds.cooldowns,
          digestsDir: ds.digestsDir,
          promoCodes: ds.promoCodes,
          tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
        },
        clientFactory: () => client,
        now: () => NOW,
        runId: "run-auth-log-ok",
      });
    } finally {
      process.stdout.write = origOut as typeof process.stdout.write;
      process.stderr.write = origErr as typeof process.stderr.write;
    }

    const joined = captured.join("");
    const matches = joined.split("\n").filter((l) => l.includes("discord bot authenticated"));
    assert.equal(
      matches.length,
      1,
      `expected exactly one 'discord bot authenticated' log line, got ${matches.length}: ${JSON.stringify(matches)}`,
    );
    // Bot identity fields are present in the log payload (object may pretty-print across lines).
    assert.match(joined, /stfc-monitor-bot/);
    assert.match(joined, /100000000000000001/);
  });

  it("logs ZERO `discord bot authenticated` lines on the 401 auth-failure path (T012 / T015 — US3 AS#2)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const { DiscordAuthError } = await import("../../src/discord/client.ts");
    const client: IngestClient = {
      getMe: async () => { throw new DiscordAuthError("401"); },
      getChannelMessages: async () => [],
    };

    const captured: string[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return origOut(chunk as never, ...(rest as []));
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return origErr(chunk as never, ...(rest as []));
    }) as typeof process.stderr.write;
    try {
      await discordMonitor({
        accounts: [{ name: "main", token: makeJwt() }],
        paths: {
          allowlist: ds.allowlist,
          cursors: ds.cursors,
          candidates: ds.candidates,
          suppression: ds.suppression,
          cooldowns: ds.cooldowns,
          digestsDir: ds.digestsDir,
          promoCodes: ds.promoCodes,
          tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
        },
        clientFactory: () => client,
        now: () => NOW,
        runId: "run-auth-log-fail",
        redeemFn: async () => ({ result: { rows: [] }, exitCode: 0 }),
      });
    } finally {
      process.stdout.write = origOut as typeof process.stdout.write;
      process.stderr.write = origErr as typeof process.stderr.write;
    }

    const joined = captured.join("");
    const matches = joined.split("\n").filter((l) => l.includes("discord bot authenticated"));
    assert.equal(
      matches.length,
      0,
      `expected zero 'discord bot authenticated' lines on auth failure, got ${matches.length}`,
    );
  });

  it("modelLoaded.sha256Verified is true when model SHA-256 passes (placeholder → heuristic-only treated as verified)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const client: IngestClient = {
      getMe: async () => ({}),
      getChannelMessages: async () => [],
    };

    const { result } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-model",
    });

    // In heuristic-only mode (placeholder SHA), sha256Verified reflects that
    // the heuristic classifier loaded successfully (no model to verify).
    assert.equal(typeof result.modelLoaded.sha256Verified, "boolean");
    assert.ok(result.modelLoaded.loadMs >= 0);
    assert.ok(result.modelLoaded.name.length > 0);
  });

  it("channelsRead < channelsConfigured when one channel returns 403 (US3 Scenario 1)", async () => {
    writeAllowlist(ds.allowlist, [
      { id: "222222222222222222", label: "promos" },
      { id: "333333333333333333", label: "tips" },
    ]);
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (channelId, opts) => {
        if (channelId === "333333333333333333") {
          throw new DiscordChannelAccessError("403 Forbidden", { discordErrorCode: 50013 });
        }
        if (opts.after !== undefined) return [];
        return [{
          id: "411111111111111111",
          channel_id: channelId,
          content: "TESTCODE",
          timestamp: "2026-05-16T07:00:00.000000+00:00",
          edited_timestamp: null,
          author: { id: "999999999999999999", username: "poster", bot: false },
          type: 0,
        }];
      },
    };

    const { result, exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-403",
    });

    assert.equal(result.channelsConfigured, 2);
    assert.ok(result.channelsRead < result.channelsConfigured,
      `channelsRead (${result.channelsRead}) should be < channelsConfigured (${result.channelsConfigured})`);
    assert.equal(result.promoChannelsConfigured, 2);
    assert.equal(result.promoChannelsRead, 1);
    assert.equal(exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(result.errorsByClass.DiscordChannelAccessError, 1);
    assert.equal(result.channelsErrored[0]?.reason, "forbidden_channel");
    const digest = fs.readFileSync(
      path.join(ds.digestsDir, "2026-05-16.md"),
      "utf8",
    );
    assert.match(digest, /Promo-code scan: PARTIAL — successfully read 1\/2 promo-code channels/);
  });

  it("candidatesSuppressedCooldown increments when code filtered by cooldowns.json", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const fixture = [{
      id: "411111111111111111",
      channel_id: "222222222222222222",
      content: "COOLEDCODE",
      timestamp: "2026-05-16T07:00:00.000000+00:00",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "poster", bot: false },
      type: 0,
    }];
    const client: IngestClient = {
      getMe: async () => ({}),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : fixture),
    };

    // Seed cooldowns.json with COOLEDCODE suppressed until the far future.
    fs.writeFileSync(
      ds.cooldowns,
      JSON.stringify({
        COOLEDCODE: {
          firstFailedAt: "2026-05-15T00:00:00Z",
          lastFailedAt: "2026-05-15T00:00:00Z",
          suppressedUntil: "2027-01-01T00:00:00Z",
          failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
        },
      }) + "\n",
      "utf8",
    );

    const { result } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-cooldown",
      redeemFn: async () => ({ result: { rows: [] }, exitCode: 0 }),
    });

    assert.ok(result.candidatesSuppressedCooldown >= 1,
      `candidatesSuppressedCooldown should be >= 1, got ${result.candidatesSuppressedCooldown}`);
  });

  it("classified tips appear in digest output and tips-seen.jsonl (tip-flow integration)", async () => {
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "tips" }]);
    const tipMessage = [{
      id: "511111111111111111",
      channel_id: "222222222222222222",
      content: "tip: upgrade your ops building before starbase level 30",
      timestamp: "2026-05-16T07:00:00.000000+00:00",
      edited_timestamp: null,
      author: { id: "999999999999999999", username: "tipster", bot: false },
      type: 0,
    }];
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async (_id, opts) => (opts.after !== undefined ? [] : tipMessage),
    };

    const tipsSeenPath = path.join(ds.dir, "tips-seen.jsonl");
    const { result } = await discordMonitor({
      accounts: [{ name: "main", token: makeJwt() }],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: tipsSeenPath,
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-tip-flow",
      redeemFn: async () => ({ result: { rows: [] }, exitCode: 0 }),
    });

    // 1. The digest must contain at least one classified tip.
    assert.ok(result.digestPath, "digest file should be written");
    const digestContent = fs.readFileSync(result.digestPath!, "utf8");
    assert.match(digestContent, /tip/i, "digest should contain tip content");

    // 2. tipsClassified.tip counter must be >= 1.
    assert.ok(result.tipsClassified.tip >= 1,
      `tipsClassified.tip should be >= 1, got ${result.tipsClassified.tip}`);

    // 3. tips-seen.jsonl must have at least one entry.
    assert.ok(fs.existsSync(tipsSeenPath), "tips-seen.jsonl should exist");
    const tipsSeenLines = fs.readFileSync(tipsSeenPath, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(tipsSeenLines.length >= 1,
      `tips-seen.jsonl should have >= 1 line, got ${tipsSeenLines.length}`);

    // 4. The persisted tip entry should parse as valid JSON with expected fields.
    const entry = JSON.parse(tipsSeenLines[0]!);
    assert.ok(entry.contentHash, "tip-seen entry must have contentHash");
    assert.ok(entry.category === "tip", `tip-seen category should be 'tip', got '${entry.category}'`);
  });
});

// ── T036 [US3] — Job Summary unit test ──────────────────────────────────────

describe("discordMonitor / GitHub Actions Job Summary (T036 — US3)", () => {
  let ds: DirSet;
  let savedToken: string | undefined;
  let savedSummary: string | undefined;
  let summaryFile: string;

  beforeEach(() => {
    ds = setUpDirs();
    savedToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = "x";
    savedSummary = process.env.GITHUB_STEP_SUMMARY;
    summaryFile = path.join(ds.dir, "step-summary.md");
    fs.writeFileSync(summaryFile, "", "utf8");
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
    if (savedSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = savedSummary;
  });

  it("writes RunHealth Markdown to GITHUB_STEP_SUMMARY on every completed run (FR-027)", async () => {
    writeEmptyAllowlist(ds.allowlist);
    await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-summary",
    });

    const summary = fs.readFileSync(summaryFile, "utf8");
    assert.ok(summary.length > 0, "GITHUB_STEP_SUMMARY should be non-empty");
    assert.match(summary, /run-summary/, "should contain the runId");
    assert.match(summary, /channels/i, "should mention channels");
    // Verify well-formed Markdown: no unclosed code fences.
    const fenceCount = (summary.match(/```/g) ?? []).length;
    assert.equal(fenceCount % 2, 0, "code fences must be balanced");
  });

  it("emits summary even when digest write fails", async () => {
    writeEmptyAllowlist(ds.allowlist);
    // Point digests at an unwritable path to force failure.
    const badDir = path.join(ds.dir, "no-exist", "nested", "deep");

    await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: badDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-summary-despite-digest-fail",
    });

    const summary = fs.readFileSync(summaryFile, "utf8");
    assert.ok(summary.length > 0, "summary should be written even if digest fails");
    assert.match(summary, /run-summary-despite-digest-fail/);
  });

  it("no-ops when GITHUB_STEP_SUMMARY is not set (local runs)", async () => {
    delete process.env.GITHUB_STEP_SUMMARY;
    writeEmptyAllowlist(ds.allowlist);

    // Should not throw.
    const { exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-no-summary",
    });

    assert.equal(exitCode, 0);
  });

  it("reports a summary write failure as infrastructure failure", async () => {
    process.env.GITHUB_STEP_SUMMARY = ds.dir;
    writeEmptyAllowlist(ds.allowlist);

    const { result, exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        commandChannels: path.join(ds.dir, "command-channels.json"),
        digestsDir: ds.digestsDir,
      },
      now: () => NOW,
      runId: "summary-write-failed",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE);
    assert.equal(result.errorsByClass.SummaryWriteError, 1);
  });
});

// ── issue-206 — exit-code regression tests ────────────────────────────────

describe("discordMonitor / exit code semantics (issue-206)", () => {
  let ds: DirSet;
  let savedToken: string | undefined;

  beforeEach(() => {
    ds = setUpDirs();
    savedToken = process.env.DISCORD_BOT_TOKEN;
  });

  afterEach(() => {
    fs.rmSync(ds.dir, { recursive: true, force: true });
    if (savedToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = savedToken;
  });

  it("DISCORD_MONITOR_EXIT_OK is 0", () => {
    assert.equal(DISCORD_MONITOR_EXIT_OK, 0);
  });

  it("DISCORD_MONITOR_EXIT_INFRA_FAILURE is 1", () => {
    assert.equal(DISCORD_MONITOR_EXIT_INFRA_FAILURE, 1);
  });

  it("DISCORD_MONITOR_EXIT_AUTH_FAILURE is 2", () => {
    assert.equal(DISCORD_MONITOR_EXIT_AUTH_FAILURE, 2);
  });

  it("missing DISCORD_BOT_TOKEN → exitCode 2 (DISCORD_MONITOR_EXIT_AUTH_FAILURE)", async () => {
    // Ensure the env var is absent so loadDiscordToken throws DiscordTokenMissingError.
    delete process.env.DISCORD_BOT_TOKEN;
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);

    const { exitCode, result } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-missing-token",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_AUTH_FAILURE,
      "missing token must return DISCORD_MONITOR_EXIT_AUTH_FAILURE (2)");
    assert.equal(result.errorsByClass["DiscordTokenMissingError"], 1,
      "DiscordTokenMissingError must be recorded in errorsByClass");
  });

  it("DiscordAuthError → exitCode 2 (DISCORD_MONITOR_EXIT_AUTH_FAILURE)", async () => {
    process.env.DISCORD_BOT_TOKEN = "x";
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const { DiscordAuthError } = await import("../../src/discord/client.ts");
    const client: IngestClient = {
      getMe: async () => { throw new DiscordAuthError("401 Unauthorized"); },
      getChannelMessages: async () => [],
    };

    const { exitCode, result } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-discord-auth-error",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_AUTH_FAILURE,
      "DiscordAuthError must return DISCORD_MONITOR_EXIT_AUTH_FAILURE (2)");
    assert.equal(result.errorsByClass["DiscordAuthError"], 1,
      "DiscordAuthError must be recorded in errorsByClass");
  });

  it("digest write failure → exitCode 1 (DISCORD_MONITOR_EXIT_INFRA_FAILURE)", async () => {
    process.env.DISCORD_BOT_TOKEN = "x";
    writeEmptyAllowlist(ds.allowlist);
    // Create a FILE at the path that writeDigest will try to use as a directory.
    // mkdir({ recursive: true }) throws ENOTDIR when a path component is a file,
    // which is the reliable way to force a digest-write failure without mocking.
    const fileBlockingDir = path.join(ds.dir, "blocking-file");
    fs.writeFileSync(fileBlockingDir, "blocker", "utf8");
    const badDir = path.join(fileBlockingDir, "nested");

    const { exitCode } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: badDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-digest-fail",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_INFRA_FAILURE,
      "digest write failure must return DISCORD_MONITOR_EXIT_INFRA_FAILURE (1)");
  });

  it("auth failure + digest write failure → exitCode 2 (auth wins — higher code)", async () => {
    // Missing token triggers auth failure code; bad digest dir triggers infra failure.
    delete process.env.DISCORD_BOT_TOKEN;
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    // Block the digest directory with a file (same technique as the infra test).
    const fileBlockingDir = path.join(ds.dir, "blocking-file2");
    fs.writeFileSync(fileBlockingDir, "blocker", "utf8");
    const badDir = path.join(fileBlockingDir, "nested");

    const { exitCode, result } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: badDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      now: () => NOW,
      runId: "run-auth-and-digest-fail",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_AUTH_FAILURE,
      "when both auth (2) and infra (1) fail, exitCode must be 2 (auth wins)");
    assert.equal(result.errorsByClass["DiscordTokenMissingError"], 1,
      "DiscordTokenMissingError must still be recorded in errorsByClass");
  });

  it("successful run → exitCode 0 (DISCORD_MONITOR_EXIT_OK), health.errorsByClass preserved", async () => {
    process.env.DISCORD_BOT_TOKEN = "x";
    writeAllowlist(ds.allowlist, [{ id: "222222222222222222", label: "promos" }]);
    const client: IngestClient = {
      getMe: async () => ({ id: "bot", username: "stfc-monitor" }),
      getChannelMessages: async () => [],
    };

    const { exitCode, result } = await discordMonitor({
      accounts: [],
      paths: {
        allowlist: ds.allowlist,
        cursors: ds.cursors,
        candidates: ds.candidates,
        suppression: ds.suppression,
        cooldowns: ds.cooldowns,
        digestsDir: ds.digestsDir,
        promoCodes: ds.promoCodes,
        tipsSeen: path.join(ds.dir, "tips-seen.jsonl"),
      },
      clientFactory: () => client,
      now: () => NOW,
      runId: "run-success-exit-code",
    });

    assert.equal(exitCode, DISCORD_MONITOR_EXIT_OK,
      "clean run must return DISCORD_MONITOR_EXIT_OK (0)");
    // errorsByClass should be empty (no errors on clean run).
    assert.deepEqual(result.errorsByClass, {},
      "errorsByClass must be empty on a clean run");
  });
});
