import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SafePromoCodeRecordSchema,
  computePromoDedupHash,
  createReportedPromoCodeRecord,
  extractOpsEligibility,
  filterSafePromoCodeRecords,
  mergeSafePromoCodeRecords,
  normalizePromoCode,
} from "../../src/promo/safeCodeRecord.ts";

describe("safeCodeRecord — common multi-source promo candidate record (#369, #414)", () => {
  it("normalizes codes, hashes deterministically, and extracts Ops eligibility conservatively", () => {
    assert.equal(normalizePromoCode("  honor26 "), "HONOR26");
    assert.equal(computePromoDedupHash("honor26"), computePromoDedupHash("HONOR26"));
    assert.match(computePromoDedupHash("HONOR26"), /^[a-f0-9]{64}$/);

    assert.deepEqual(extractOpsEligibility("Redeem HONOR26 for Ops 10+ players"), {
      status: "known",
      minOps: 10,
      summary: "Ops 10+",
    });
    assert.deepEqual(extractOpsEligibility("Valid for Ops 20-39 only"), {
      status: "known",
      minOps: 20,
      maxOps: 39,
      summary: "Ops 20-39",
    });
    assert.deepEqual(extractOpsEligibility("Works under Ops 20"), {
      status: "known",
      maxOps: 19,
      summary: "Ops <=19",
    });
    assert.deepEqual(extractOpsEligibility("Promo for Ops 50 only"), {
      status: "known",
      minOps: 50,
      maxOps: 50,
      summary: "Ops 50",
    });
    assert.deepEqual(extractOpsEligibility("Free gift for all Ops levels"), {
      status: "known",
      minOps: 1,
      summary: "All Ops",
    });
    assert.deepEqual(extractOpsEligibility("New promo code WARP26 in the web store!"), {
      status: "unknown",
      summary: "unknown",
    });
  });

  it("enforces schema invariants separating community reports from verified redemption", () => {
    const reported = createReportedPromoCodeRecord({
      code: "honor26",
      source: "reddit-rss",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/abc/code/",
      sourceTimestamp: "2026-11-20T12:00:00Z",
      seenAt: "2026-11-20T13:00:00Z",
      evidenceSnippet: "Authorization: Bearer <SECRET_SAMPLE> claim HONOR26",
    });

    assert.equal(reported.code, "HONOR26");
    assert.equal(reported.redemptionStatus, "reported");
    assert.equal(reported.reportedOpsEligibility.status, "unknown");
    assert.equal(reported.evidenceSnippet?.includes("[REDACTED]"), true);

    const invalidVerified = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "reported",
      redemptionEvidence: {
        verified: true,
        checkedAt: "2026-11-20T13:00:00Z",
      },
    });
    assert.equal(
      invalidVerified.success,
      false,
      "reported candidate must never allow redemptionEvidence.verified = true",
    );

    const validVerified = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "successful",
      redemptionEvidence: {
        verified: true,
        outcome: "REDEEMED",
        checkedAt: "2026-11-20T13:05:00Z",
      },
    });
    assert.equal(validVerified.success, true);
  });

  it("merges cross-source sightings, preserves earliest provenance, and flags Ops conflicts", () => {
    const redditEarlier = createReportedPromoCodeRecord({
      code: "NEXUS26",
      source: "reddit-api",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/1/nexus/",
      sourceTimestamp: "2026-11-20T10:00:00Z",
      seenAt: "2026-11-20T11:00:00Z",
      reportedOpsEligibility: { status: "known", minOps: 10, summary: "Ops 10+" },
      postId: "t3_1",
    });

    const discordLater = createReportedPromoCodeRecord({
      code: "nexus26",
      source: "discord-announcement",
      sourcePermalink: "https://discord.com/channels/1/2/3",
      sourceTimestamp: "2026-11-20T12:00:00Z",
      seenAt: "2026-11-20T12:30:00Z",
      reportedOpsEligibility: { status: "known", minOps: 25, summary: "Ops 25+" },
    });

    const merged = mergeSafePromoCodeRecords([discordLater, redditEarlier]);
    assert.equal(merged.length, 1);
    const rec = merged[0]!;
    assert.equal(rec.source, "reddit-api");
    assert.equal(rec.sourcePermalink, redditEarlier.sourcePermalink);
    assert.equal(rec.sourceTimestamp, "2026-11-20T10:00:00Z");
    assert.equal(rec.firstSeenAt, "2026-11-20T11:00:00Z");
    assert.equal(rec.lastSeenAt, "2026-11-20T12:30:00Z");
    assert.equal(rec.provenance.length, 2);
    assert.match(rec.reportedOpsEligibility.summary, /^conflict:/);
    assert.equal(rec.reportedOpsEligibility.minOps, undefined);
  });

  it("filters candidates against promo-codes.txt and data/promo-code-dead.json without re-proposing dead/known codes", () => {
    const base = {
      source: "reddit-rss" as const,
      sourceTimestamp: "2026-11-20T12:00:00Z",
      seenAt: "2026-11-20T12:15:00Z",
    };
    const records = [
      createReportedPromoCodeRecord({
        ...base,
        code: "FRESH26",
        sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/a/fresh/",
      }),
      createReportedPromoCodeRecord({
        ...base,
        code: "KNOWN26",
        sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/b/known/",
      }),
      createReportedPromoCodeRecord({
        ...base,
        code: "DEAD26",
        sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/c/dead/",
      }),
    ];

    const filtered = filterSafePromoCodeRecords(records, {
      knownPromoCodes: new Set(["known26", "DEAD26"]),
      deadCodes: new Set(["dead26"]),
      checkedAt: "2026-11-20T13:00:00Z",
    });

    assert.deepEqual(
      filtered.fresh.map((r) => r.code),
      ["FRESH26"],
    );
    assert.equal(filtered.fresh[0]?.redemptionStatus, "reported");
    assert.deepEqual(
      filtered.alreadyKnown.map((r) => r.code),
      ["KNOWN26"],
    );
    assert.equal(filtered.alreadyKnown[0]?.redemptionStatus, "already-known");
    assert.deepEqual(
      filtered.deadCached.map((r) => r.code),
      ["DEAD26"],
    );
    assert.equal(filtered.deadCached[0]?.redemptionStatus, "dead-cached");
    assert.equal(filtered.deadCached[0]?.redemptionEvidence?.verified, false);
  });
});
