import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeDiscoverySightings } from "../../src/discord/dedup.ts";

describe("discovery merge remaining branches", () => {
  it("accepts manual hosts, truncates evidence, and keeps a later post id", () => {
    const longEvidence = `token=secret ${"x".repeat(180)}`;
    const merged = mergeDiscoverySightings([
      {
        code: "honor26",
        source: "manual",
        permalink: "https://example.com/report",
        timestamp: "2026-05-01T00:00:00.1Z",
        evidenceSnippet: longEvidence,
      },
      {
        code: "HONOR26",
        source: "reddit-rss",
        permalink: "https://old.reddit.com/r/startrekfleetcommand/comments/abc/",
        timestamp: "2026-05-01T00:00:00.10Z",
        postId: "later-post",
        evidenceSnippet: "   ",
      },
      {
        code: "HONOR26",
        source: "discord-channel",
        permalink: "https://discord.com/channels/1/2/3",
        timestamp: "2026-05-02T00:00:00Z",
        postId: "discord-post",
      },
      {
        code: "CLEAR1",
        source: "manual",
        permalink: "https://example.com/clear",
        timestamp: "2026-05-03T00:00:00Z",
        evidenceSnippet: "keep me",
      },
      {
        code: "CLEAR1",
        source: "manual",
        permalink: "https://example.com/earlier",
        timestamp: "2026-05-02T00:00:00Z",
      },
    ], { windowStart: "2026-04-01T00:00:00Z" });

    const honor = merged.candidates.find((item) => item.code === "HONOR26");
    assert.equal(merged.invalidSightings, 0);
    assert.equal(merged.candidates.length, 2);
    assert.equal(honor?.provenance.length, 3);
    assert.ok((honor?.evidenceSnippet?.length ?? 0) <= 160);
    assert.match(honor?.evidenceSnippet ?? "", /…$/);
    assert.equal(honor?.provenance.find((item) => item.source === "reddit-rss")?.postId, "later-post");
    assert.equal(merged.candidates.find((item) => item.code === "CLEAR1")?.evidenceSnippet, undefined);
  });

  it("rejects credential-bearing, non-host, and ported permalinks", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "HONOR26",
        source: "reddit-api",
        permalink: "https://reddit.com/r/startrekfleetcommand/comments/ok/",
        timestamp: "2026-05-01T00:00:00Z",
      },
      {
        code: "HONOR27",
        source: "reddit-api",
        permalink: "https://evil.example/r/startrekfleetcommand/comments/bad/",
        timestamp: "2026-05-01T00:00:00Z",
      },
      {
        code: "HONOR28",
        source: "discord-announcement",
        permalink: "https://discord.com:8443/channels/1/2/3",
        timestamp: "2026-05-01T00:00:00Z",
      },
      {
        code: "HONOR29",
        source: "discord-announcement",
        permalink: "https://not-discord.example/channels/1/2/3",
        timestamp: "2026-05-01T00:00:00Z",
      },
      {
        code: "HONOR30",
        source: "manual",
        permalink: "https://user:pass@example.com/report",
        timestamp: "2026-05-01T00:00:00Z",
      },
      {
        code: "HONOR31",
        source: "manual",
        permalink: "https://example.com/report#fragment",
        timestamp: "2026-05-01T00:00:00Z",
      },
    ]);
    assert.equal(merged.candidates.length, 1);
    assert.equal(merged.invalidSightings, 5);
    assert.equal(merged.candidates[0]?.code, "HONOR26");
  });
});
