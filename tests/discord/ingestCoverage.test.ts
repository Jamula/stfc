import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ingestDiscord } from "../../src/discord/ingest.ts";
import {
  DiscordChannelAccessError,
  DiscordRateLimitError,
  SchemaMismatchError,
} from "../../src/discord/client.ts";
import type { DiscordAllowlist } from "../../src/discord/schemas.ts";

const CHANNEL = "111111111111111111";
const CURSOR = "222222222222222222";
const NEWER = "333333333333333333";
const NOW = new Date("2026-06-01T00:00:00.000Z");

function allowlist(): DiscordAllowlist {
  return {
    version: 1,
    entries: [{
      serverId: "509679626763632640",
      serverLabel: "Test Server",
      channelId: CHANNEL,
      channelLabel: "promos",
      addedAt: "2026-05-16T00:00:00Z",
      addedBy: "octocat",
      enabled: true,
    }],
  };
}

describe("ingestDiscord remaining branches", () => {
  it("normalizes edits, strips invisible characters, and sleeps by default on a zero retry", async () => {
    let calls = 0;
    const output = await ingestDiscord(
      allowlist(),
      {},
      {
        getMe: async () => ({ id: "1", username: "bot", bot: true }),
        getChannelMessages: async () => {
          calls++;
          if (calls === 1) throw new DiscordRateLimitError("429", 0);
          return [{
            id: NEWER,
            channel_id: CHANNEL,
            content: "code\u200B here",
            timestamp: "2026-06-01T00:00:01.000000+00:00",
            edited_timestamp: "2026-06-01T00:00:02.000000+00:00",
            author: { id: "999999999999999999", username: "user" },
          }];
        },
      },
      "run-1",
      NOW,
    );
    assert.equal(output.messages[0]?.contentNormalized, "code here");
    assert.equal(output.messages[0]?.editedTimestamp, "2026-06-01T00:00:02.000000Z");
    assert.equal(output.messages[0]?.timestamp, "2026-06-01T00:00:01.000000Z");
    assert.equal(output.newCursors[CHANNEL]?.lastMessageId, NEWER);
  });

  it("keeps the prior cursor when a replayed page makes no progress", async () => {
    const output = await ingestDiscord(
      allowlist(),
      {
        [CHANNEL]: {
          channelLabel: "promos",
          lastMessageId: CURSOR,
          lastTimestamp: "2026-05-01T00:00:00Z",
          lastRunId: "old",
          lastRunAt: "2026-05-01T00:00:00Z",
        },
      },
      {
        getMe: async () => ({ id: "1", username: "bot", bot: true }),
        getChannelMessages: async () => [{
          id: CURSOR,
          channel_id: CHANNEL,
          content: "replay",
          timestamp: "2026-05-01T00:00:00+00:00",
          author: { id: "999999999999999999", username: "user" },
        }],
      },
      "run-2",
      NOW,
    );
    assert.equal(output.messages.length, 0);
    assert.equal(output.newCursors[CHANNEL]?.lastMessageId, CURSOR);
    assert.equal(output.newCursors[CHANNEL]?.lastTimestamp, NOW.toISOString());
  });

  it("classifies unknown, coded, and schema errors and defaults a missing error name", async () => {
    const reasons: string[] = [];
    const classes: string[] = [];
    const codes: Array<number | undefined> = [];
    const errors: unknown[] = [
      new DiscordChannelAccessError("forbidden", { discordErrorCode: 40001 }),
      new SchemaMismatchError("shape"),
      "bare failure",
      Object.assign(new Error("nameless"), { name: undefined }),
    ];
    await ingestDiscord(
      {
        version: 1,
        entries: errors.map((_, index) => ({
          serverId: "509679626763632640",
          serverLabel: "Test Server",
          channelId: `${index + 1}`.padStart(18, "1"),
          channelLabel: `ch-${index}`,
          addedAt: "2026-05-16T00:00:00Z",
          addedBy: "octocat",
          enabled: true,
        })),
      },
      {},
      {
        getMe: async () => ({ id: "1", username: "bot", bot: true }),
        getChannelMessages: async () => {
          throw errors.shift();
        },
      },
      "run-3",
      NOW,
    ).then((output) => {
      for (const entry of output.health.channelsErrored ?? []) {
        reasons.push(entry.reason ?? "missing");
        classes.push(entry.errorClass);
        codes.push(entry.discordErrorCode);
      }
    });
    assert.deepEqual(reasons, ["forbidden_other", "schema_mismatch", "unknown", "unknown"]);
    assert.equal(codes[0], 40001);
    assert.equal(classes[2], "Error");
    assert.equal(classes[3], "Error");
  });

  it("uses the default retry delay when a rate-limit error omits retryAfterMs", async () => {
    let calls = 0;
    const started = Date.now();
    const output = await ingestDiscord(
      allowlist(),
      {},
      {
        getMe: async () => ({ id: "1", username: "bot", bot: true }),
        getChannelMessages: async () => {
          calls++;
          if (calls === 1) throw new DiscordRateLimitError("429", undefined as unknown as number);
          return [];
        },
      },
      "run-4",
      NOW,
      { sleep: async (ms) => { assert.equal(ms, 1000); } },
    );
    assert.equal(output.health.channelsRead, 1);
    assert.ok(Date.now() - started < 500);
  });
});
