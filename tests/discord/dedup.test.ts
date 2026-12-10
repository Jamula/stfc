// T014 [US1] — dedup unit tests. Asserts the priority order (a→f):
//   (a) promo-codes.txt        → already-known
//   (b) candidates.jsonl prior → duplicate, except retryable transient failures
//   (c) suppression deny       → suppressed-operator-deny
//   (d) suppression allow      → overrides cooldown, routes to fresh
//   (e) cooldown.isInCooldown  → suppressed-cooldown
//   (f) else                   → pending (added to fresh)

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dedup, mergeDiscoverySightings } from "../../src/discord/dedup.ts";
import type {
  CandidateCode,
  CooldownMap,
  OperatorSuppressionMap,
} from "../../src/discord/schemas.ts";

function makeCandidate(value: string): CandidateCode {
  return {
    value,
    firstSeen: "2026-05-16T00:00:00Z",
    lastAttempted: null,
    suppressedUntil: null,
    extractionConfidence: 0.7,
    status: "pending",
    source: {
      messageId: "111111111111111111",
      channelId: "222222222222222222",
      channelLabel: "promos",
      timestamp: "2026-05-16T00:00:00Z",
      jumpLink:
        "https://discord.com/channels/509679626763632640/222222222222222222/111111111111111111",
    },
    perAccountOutcome: [],
  };
}

const NOW = new Date("2026-05-16T00:00:00Z");
const ONE_DAY = 24 * 60 * 60 * 1000;

describe("dedup priority order", () => {
  it("(a) code in promo-codes.txt → already-known, NOT in fresh", () => {
    const { fresh, annotated } = dedup([makeCandidate("KNOWN")], {
      promoCodesTxt: new Set(["KNOWN"]),
      priorCandidates: new Map(),
      suppression: {},
      cooldowns: {},
      now: NOW,
    });
    assert.deepEqual(fresh, []);
    assert.equal(annotated.length, 1);
    assert.equal(annotated[0]!.status, "already-known");
  });

  it("(b) code in candidates.jsonl prior → duplicate", () => {
    const prior = new Map<string, CandidateCode>([
      ["SEEN", { ...makeCandidate("SEEN"), status: "pending" }],
    ]);
    const { fresh, annotated } = dedup([makeCandidate("SEEN")], {
      promoCodesTxt: new Set(),
      priorCandidates: prior,
      suppression: {},
      cooldowns: {},
      now: NOW,
    });
    assert.deepEqual(fresh, []);
    assert.equal(annotated[0]!.status, "duplicate");
  });

  it("suppresses dead codes even when an operator rule allows them, and permits retry after cache reset", () => {
    const candidate = makeCandidate("DEADCODE");
    const prior = new Map<string, CandidateCode>([
      ["DEADCODE", { ...candidate, status: "suppressed-dead-code" }],
    ]);
    const context = {
      promoCodesTxt: new Set<string>(),
      priorCandidates: prior,
      suppression: {
        DEADCODE: { action: "allow" as const, reason: "review", addedAt: "2026-05-15T00:00:00Z", addedBy: "operator" },
      },
      cooldowns: {},
      now: NOW,
    };

    const blocked = dedup([candidate], { ...context, deadCodes: new Set(["DEADCODE"]) });
    assert.deepEqual(blocked.fresh, []);
    assert.equal(blocked.annotated[0]!.status, "suppressed-dead-code");

    const reset = dedup([candidate], { ...context, deadCodes: new Set() });
    assert.equal(reset.fresh[0]!.value, "DEADCODE");
    assert.equal(reset.annotated[0]!.status, "pending");
  });

  it("keeps a prior transient failure suppressed while its cooldown is active", () => {
    const prior = new Map<string, CandidateCode>([
      ["RETRYME", { ...makeCandidate("RETRYME"), status: "transient-failure" }],
    ]);
    const cooldowns: CooldownMap = {
      RETRYME: {
        firstFailedAt: "2026-05-15T00:00:00Z",
        lastFailedAt: "2026-05-15T00:00:00Z",
        suppressedUntil: new Date(NOW.getTime() + ONE_DAY).toISOString(),
        failureOutcomes: ["TRANSIENT"],
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("RETRYME")], {
      promoCodesTxt: new Set(),
      priorCandidates: prior,
      suppression: {},
      cooldowns,
      now: NOW,
    });
    assert.deepEqual(fresh, []);
    assert.equal(annotated[0]!.status, "suppressed-cooldown");
  });

  it("retries a prior transient failure after its cooldown expires", () => {
    const prior = new Map<string, CandidateCode>([
      ["RETRYME", { ...makeCandidate("RETRYME"), status: "transient-failure" }],
    ]);
    const cooldowns: CooldownMap = {
      RETRYME: {
        firstFailedAt: "2026-05-14T00:00:00Z",
        lastFailedAt: "2026-05-14T00:00:00Z",
        suppressedUntil: new Date(NOW.getTime() - ONE_DAY).toISOString(),
        failureOutcomes: ["TRANSIENT"],
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("RETRYME")], {
      promoCodesTxt: new Set(),
      priorCandidates: prior,
      suppression: {},
      cooldowns,
      now: NOW,
    });
    assert.equal(fresh.length, 1);
    assert.equal(annotated[0]!.status, "pending");
  });

  it("(c) suppression deny → suppressed-operator-deny", () => {
    const suppression: OperatorSuppressionMap = {
      DENYME: {
        action: "deny",
        reason: "false positive — marketing copy",
        addedAt: "2026-05-15T00:00:00Z",
        addedBy: "octocat",
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("DENYME")], {
      promoCodesTxt: new Set(),
      priorCandidates: new Map(),
      suppression,
      cooldowns: {},
      now: NOW,
    });
    assert.deepEqual(fresh, []);
    assert.equal(annotated[0]!.status, "suppressed-operator-deny");
  });

  it("(d) suppression allow OVERRIDES cooldown → routed to fresh as pending", () => {
    const suppression: OperatorSuppressionMap = {
      ALLOWME: {
        action: "allow",
        reason: "manually verified live",
        addedAt: "2026-05-15T00:00:00Z",
        addedBy: "octocat",
      },
    };
    const cooldowns: CooldownMap = {
      ALLOWME: {
        firstFailedAt: "2026-05-01T00:00:00Z",
        lastFailedAt: "2026-05-01T00:00:00Z",
        suppressedUntil: "2026-06-01T00:00:00Z",
        failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("ALLOWME")], {
      promoCodesTxt: new Set(),
      priorCandidates: new Map(),
      suppression,
      cooldowns,
      now: NOW,
    });
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0]!.value, "ALLOWME");
    assert.equal(annotated[0]!.status, "pending");
  });

  it("(e) cooldown with suppressedUntil > now → suppressed-cooldown", () => {
    const cooldowns: CooldownMap = {
      COOLED: {
        firstFailedAt: "2026-05-01T00:00:00Z",
        lastFailedAt: "2026-05-01T00:00:00Z",
        suppressedUntil: new Date(NOW.getTime() + ONE_DAY).toISOString(),
        failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("COOLED")], {
      promoCodesTxt: new Set(),
      priorCandidates: new Map(),
      suppression: {},
      cooldowns,
      now: NOW,
    });
    assert.deepEqual(fresh, []);
    assert.equal(annotated[0]!.status, "suppressed-cooldown");
  });

  it("cooldown expiry transitions code back to evaluable (pending, fresh)", () => {
    const cooldowns: CooldownMap = {
      EXPIRED: {
        firstFailedAt: "2026-04-01T00:00:00Z",
        lastFailedAt: "2026-04-01T00:00:00Z",
        // Already in the past → no longer in cooldown.
        suppressedUntil: new Date(NOW.getTime() - ONE_DAY).toISOString(),
        failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
      },
    };
    const { fresh, annotated } = dedup([makeCandidate("EXPIRED")], {
      promoCodesTxt: new Set(),
      priorCandidates: new Map(),
      suppression: {},
      cooldowns,
      now: NOW,
    });
    assert.equal(fresh.length, 1);
    assert.equal(annotated[0]!.status, "pending");
  });

  it("(f) absent everywhere → pending, added to fresh", () => {
    const { fresh, annotated } = dedup([makeCandidate("NEWONE")], {
      promoCodesTxt: new Set(),
      priorCandidates: new Map(),
      suppression: {},
      cooldowns: {},
      now: NOW,
    });
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0]!.value, "NEWONE");
    assert.equal(annotated[0]!.status, "pending");
  });
});

describe("dedup multi-candidate mixing", () => {
  it("preserves order and routes each candidate independently", () => {
    const candidates = [
      makeCandidate("KNOWN"),
      makeCandidate("NEWONE"),
      makeCandidate("COOLED"),
      makeCandidate("ALLOWED"),
    ];
    const cooldowns: CooldownMap = {
      COOLED: {
        firstFailedAt: "2026-05-01T00:00:00Z",
        lastFailedAt: "2026-05-01T00:00:00Z",
        suppressedUntil: new Date(NOW.getTime() + ONE_DAY).toISOString(),
        failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
      },
      ALLOWED: {
        firstFailedAt: "2026-05-01T00:00:00Z",
        lastFailedAt: "2026-05-01T00:00:00Z",
        suppressedUntil: new Date(NOW.getTime() + ONE_DAY).toISOString(),
        failureOutcomes: ["CODE_INVALID_OR_EXPIRED"],
      },
    };
    const suppression: OperatorSuppressionMap = {
      ALLOWED: {
        action: "allow",
        reason: "operator confirmed",
        addedAt: "2026-05-15T00:00:00Z",
        addedBy: "octocat",
      },
    };

    const { fresh, annotated } = dedup(candidates, {
      promoCodesTxt: new Set(["KNOWN"]),
      priorCandidates: new Map(),
      suppression,
      cooldowns,
      now: NOW,
    });

    assert.deepEqual(fresh.map((c) => c.value), ["NEWONE", "ALLOWED"]);
    assert.deepEqual(
      annotated.map((c) => c.status),
      ["already-known", "pending", "suppressed-cooldown", "pending"],
    );
  });
});

describe("cross-source discovery merge", () => {
  it("normalizes codes, merges Reddit and Discord provenance, and retains reported status", () => {
    const merged = mergeDiscoverySightings([
      {
        code: " honor26 ",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/abc/",
        timestamp: "2026-11-20T10:00:00Z",
        evidenceSnippet: "Reddit report: HONOR26",
      },
      {
        code: "HONOR26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/3",
        timestamp: "2026-11-20T09:30:00Z",
        evidenceSnippet: "Announcement: HONOR26",
      },
    ]);

    assert.equal(merged.invalidSightings, 0);
    assert.equal(merged.outOfWindow, 0);
    assert.equal(merged.candidates.length, 1);
    assert.equal(merged.candidates[0]?.code, "HONOR26");
    assert.equal(merged.candidates[0]?.redemptionStatus, "reported");
    assert.equal(merged.candidates[0]?.source, "discord-announcement");
    assert.equal(merged.candidates[0]?.sourcePermalink, "https://discord.com/channels/1/2/3");
    assert.equal(merged.candidates[0]?.firstSeenAt, "2026-11-20T09:30:00.000Z");
    assert.equal(merged.candidates[0]?.lastSeenAt, "2026-11-20T10:00:00.000Z");
    assert.deepEqual(
      merged.candidates[0]?.provenance.map((item) => item.source),
      ["discord-announcement", "reddit-rss"],
    );
  });

  it("applies date-window bounds and isolates stale or malformed sightings", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "FRESH26",
        source: "reddit-api",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/fresh/",
        timestamp: "2026-11-20T11:00:00Z",
      },
      {
        code: "STALE26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/stale/",
        timestamp: "2026-11-19T11:00:00Z",
      },
      {
        code: "A",
        source: "manual",
        permalink: "https://example.com/report",
        timestamp: "2026-11-20T11:30:00Z",
      },
      {
        code: "INVALID26",
        source: "reddit-rss",
        permalink: "http://www.reddit.com/r/startrekfleetcommand/comments/bad/",
        timestamp: "2026-99-99T99:99:99Z",
      },
    ], {
      windowStart: "2026-11-20T10:00:00Z",
      windowEnd: "2026-11-20T12:00:00Z",
    });

    assert.deepEqual(merged.candidates.map((candidate) => candidate.code), ["FRESH26"]);
    assert.equal(merged.outOfWindow, 1);
    assert.equal(merged.invalidSightings, 2);
  });

  it("compares fractional timestamps by instant and keeps earliest duplicate provenance", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "TIME26",
        source: "discord-channel",
        permalink: "https://discord.com/channels/1/2/4",
        timestamp: "2026-11-20T10:00:00.500Z",
      },
      {
        code: "TIME26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/3",
        timestamp: "2026-11-20T10:00:00Z",
      },
    ]);

    assert.equal(merged.candidates[0]?.firstSeenAt, "2026-11-20T10:00:00.000Z");
    assert.equal(merged.candidates[0]?.lastSeenAt, "2026-11-20T10:00:00.500Z");
  });

  it("rejects empty discovery bounds and unknown runtime sources", () => {
    assert.throws(
      () => mergeDiscoverySightings([], { windowStart: "" }),
      /valid ISO timestamps/,
    );

    const merged = mergeDiscoverySightings([
      {
        code: "SAFE26",
        source: "evil-source" as "manual",
        permalink: "https://evil.example/report",
        timestamp: "2026-11-20T10:00:00Z",
      },
    ]);

    assert.equal(merged.invalidSightings, 1);
    assert.equal(merged.candidates.length, 0);
  });

  it("clears primary evidence when the new earliest sighting has no evidence", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "EVID26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/evidence/",
        timestamp: "2026-11-20T10:00:00Z",
        evidenceSnippet: "Old Reddit evidence",
      },
      {
        code: "EVID26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/3",
        timestamp: "2026-11-20T09:30:00Z",
      },
    ]);

    assert.equal(merged.candidates[0]?.source, "discord-announcement");
    assert.equal(merged.candidates[0]?.evidenceSnippet, undefined);
  });

  it("retains post IDs from later sightings of the same source and permalink", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "POST26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/post/",
        timestamp: "2026-11-20T10:00:00Z",
      },
      {
        code: "POST26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/post/",
        timestamp: "2026-11-20T11:00:00Z",
        postId: "t3_post",
      },
    ]);

    assert.equal(merged.candidates[0]?.provenance[0]?.postId, "t3_post");
  });

  it("rejects impossible calendar dates in sightings and window bounds", () => {
    assert.throws(
      () => mergeDiscoverySightings([], {
        windowStart: "2026-02-30T10:00:00Z",
      }),
      /valid ISO timestamps/,
    );

    const merged = mergeDiscoverySightings([
      {
        code: "CAL26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/5",
        timestamp: "2026-02-30T10:00:00Z",
      },
    ], {
      windowStart: "2026-03-01T00:00:00Z",
      windowEnd: "2026-03-03T00:00:00Z",
    });

    assert.equal(merged.invalidSightings, 1);
    assert.equal(merged.outOfWindow, 0);
    assert.equal(merged.candidates.length, 0);
  });

  it("preserves sub-millisecond timestamp precision in window and provenance ordering", () => {
    const outside = mergeDiscoverySightings([
      {
        code: "SUB26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/6",
        timestamp: "2026-11-20T10:00:00.000900Z",
      },
    ], {
      windowEnd: "2026-11-20T10:00:00.000100Z",
    });

    assert.equal(outside.outOfWindow, 1);
    assert.equal(outside.candidates.length, 0);

    const merged = mergeDiscoverySightings([
      {
        code: "SUB26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/subms/",
        timestamp: "2026-11-20T10:00:00.000900Z",
      },
      {
        code: "SUB26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/7",
        timestamp: "2026-11-20T10:00:00.000100Z",
      },
    ], {
      windowStart: "2026-11-20T10:00:00.000100Z",
      windowEnd: "2026-11-20T10:00:00.000900Z",
    });

    assert.equal(merged.candidates.length, 1);
    assert.equal(merged.candidates[0]?.firstSeenAt, "2026-11-20T10:00:00.000100Z");
    assert.equal(merged.candidates[0]?.lastSeenAt, "2026-11-20T10:00:00.000900Z");
    assert.equal(merged.candidates[0]?.provenance[0]?.timestamp, "2026-11-20T10:00:00.000100Z");
  });

  it("rejects credential-bearing permalink queries and fragments", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "CRED26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/cred/?access_token=secret123",
        timestamp: "2026-11-20T10:00:00Z",
      },
      {
        code: "FRAG26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/8#token=secret123",
        timestamp: "2026-11-20T10:00:00Z",
      },
    ]);

    assert.equal(merged.invalidSightings, 2);
    assert.equal(merged.candidates.length, 0);
  });

  it("rejects camel-case sensitive token query keys in permalinks", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "CAML26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/camel/?refreshToken=secret123",
        timestamp: "2026-11-20T10:00:00Z",
      },
      {
        code: "IDTK26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/camel/?idToken=secret123",
        timestamp: "2026-11-20T10:00:00Z",
      },
    ]);

    assert.equal(merged.invalidSightings, 2);
    assert.equal(merged.candidates.length, 0);
  });

  it("redacts credential assignments retained in evidence snippets", () => {
    const merged = mergeDiscoverySightings([
      {
        code: "SNIP26",
        source: "reddit-rss",
        permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/snippet/",
        timestamp: "2026-11-20T10:00:00Z",
        evidenceSnippet: "Use SNIP26 https://example.com/?access_token=secret123",
      },
      {
        code: "CLNT26",
        source: "discord-announcement",
        permalink: "https://discord.com/channels/1/2/9",
        timestamp: "2026-11-20T10:00:00Z",
        evidenceSnippet: "Use CLNT26 client_secret=secret123",
      },
    ]);

    const snip = merged.candidates.find((candidate) => candidate.code === "SNIP26");
    assert.match(snip?.evidenceSnippet ?? "", /access_token=\[REDACTED\]/);
    assert.doesNotMatch(snip?.evidenceSnippet ?? "", /secret123/);

    const clnt = merged.candidates.find((candidate) => candidate.code === "CLNT26");
    assert.match(clnt?.evidenceSnippet ?? "", /client_secret=\[REDACTED\]/);
    assert.doesNotMatch(clnt?.evidenceSnippet ?? "", /secret123/);
  });
});
