import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Outcomes } from "../../src/lib/outcomes.ts";
import {
  OpsEligibilitySchema,
  SafePromoCodeRecordSchema,
  computePromoDedupHash,
  createReportedPromoCodeRecord,
  extractOpsEligibility,
  filterSafePromoCodeRecords,
  mergeSafePromoCodeRecords,
  normalizePromoCode,
  sanitizeEvidenceSnippet,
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
    assert.deepEqual(extractOpsEligibility("Works for Ops 10+ and under Ops 20"), {
      status: "known",
      minOps: 10,
      maxOps: 19,
      summary: "Ops 10-19",
    });
    assert.deepEqual(extractOpsEligibility("Contradictory Ops 30+ and under Ops 20"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("Ambiguous Ops 10+ or Ops 25+"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("Valid for Ops 10+ or under Ops 20"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("Ops 10-19 or under Ops 20"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("Ops 10 only or under Ops 20"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("FRESH26 does not work for Ops 40+"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("FRESH26 is not valid for all Ops levels"), {
      status: "unknown",
      summary: "unknown",
    });
    assert.deepEqual(extractOpsEligibility("Ops 10+ / under Ops 20"), {
      status: "unknown",
      summary: "unknown",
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
    assert.equal(reported.evidenceSnippet?.includes("<SECRET_SAMPLE>"), false);

    const basicReported = createReportedPromoCodeRecord({
      code: "honor26",
      source: "reddit-api",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/abc/code/",
      sourceTimestamp: "2026-11-20T12:00:00Z",
      seenAt: "2026-11-20T13:00:00Z",
      evidenceSnippet: "Authorization: Basic dXNlcjpwYXNz claim HONOR26",
    });
    assert.equal(basicReported.evidenceSnippet?.includes("[REDACTED]"), true);
    assert.equal(basicReported.evidenceSnippet?.includes("dXNlcjpwYXNz"), false);

    const invalidVerified = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "reported",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_REDEEMED,
        checkedAt: "2026-11-20T13:00:00Z",
      },
    });
    assert.equal(
      invalidVerified.success,
      false,
      "reported candidate must never allow redemptionEvidence.verified = true",
    );

    const missingEvidenceSuccessful = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "successful",
    });
    assert.equal(
      missingEvidenceSuccessful.success,
      false,
      "successful status must require redemptionEvidence",
    );

    const contradictoryOutcomeSuccessful = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "successful",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_INVALID_OR_EXPIRED,
        checkedAt: "2026-11-20T13:05:00Z",
      },
    });
    assert.equal(
      contradictoryOutcomeSuccessful.success,
      false,
      "successful status must reject failure outcomes",
    );

    const validVerified = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "successful",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_REDEEMED,
        checkedAt: "2026-11-20T13:05:00Z",
      },
    });
    assert.equal(validVerified.success, true);

    const missingAttemptEvidence = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "attempted",
    });
    assert.equal(missingAttemptEvidence.success, false);

    const datedAttemptEvidence = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "attempted",
      redemptionEvidence: {
        verified: false,
        outcome: "TRANSIENT",
        checkedAt: "2026-11-20T13:05:00Z",
      },
    });
    assert.equal(datedAttemptEvidence.success, true);

    const contradictoryAttemptEvidence = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "attempted",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_INVALID_OR_EXPIRED,
        checkedAt: "2026-11-20T13:05:00Z",
      },
    });
    assert.equal(contradictoryAttemptEvidence.success, false);

    const impossibleCheckedAt = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      redemptionStatus: "successful",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_REDEEMED,
        checkedAt: "2026-99-99T99:99:99Z",
      },
    });
    assert.equal(impossibleCheckedAt.success, false);

    const impossibleSourceTimestamp = SafePromoCodeRecordSchema.safeParse({
      ...reported,
      sourceTimestamp: "2026-02-30T12:00:00Z",
    });
    assert.equal(impossibleSourceTimestamp.success, false);
  });

  it("orders timestamps with and without fractional seconds by parsed instant during merge", () => {
    const earlierWholeSecond = createReportedPromoCodeRecord({
      code: "TIME26",
      source: "reddit-rss",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/early/time/",
      sourceTimestamp: "2026-11-20T10:00:00Z",
      seenAt: "2026-11-20T10:00:00Z",
    });
    const laterFractionalSecond = createReportedPromoCodeRecord({
      code: "TIME26",
      source: "discord-announcement",
      sourcePermalink: "https://discord.com/channels/1/2/3",
      sourceTimestamp: "2026-11-20T10:00:00.500Z",
      seenAt: "2026-11-20T10:00:00.500Z",
    });

    const merged = mergeSafePromoCodeRecords([laterFractionalSecond, earlierWholeSecond]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.sourceTimestamp, "2026-11-20T10:00:00Z");
    assert.equal(merged[0]?.sourcePermalink, earlierWholeSecond.sourcePermalink);
    assert.equal(merged[0]?.firstSeenAt, "2026-11-20T10:00:00Z");
    assert.equal(merged[0]?.lastSeenAt, "2026-11-20T10:00:00.500Z");
    assert.equal(merged[0]?.lastCheckedAt, "2026-11-20T10:00:00.500Z");
    assert.equal(merged[0]?.provenance[0]?.timestamp, "2026-11-20T10:00:00Z");
    assert.equal(merged[0]?.provenance[1]?.timestamp, "2026-11-20T10:00:00.500Z");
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

  it("rejects impossible calendar timestamps, inverted Ops bounds, and hash mismatches", () => {
    const reported = createReportedPromoCodeRecord({
      code: "honor26",
      source: "manual",
      sourcePermalink: "https://example.com/honor",
      sourceTimestamp: "2024-02-29T00:00:00Z",
      seenAt: "2024-02-29T00:00:00Z",
    });
    assert.equal(reported.sourceTimestamp, "2024-02-29T00:00:00Z");
    assert.equal(
      SafePromoCodeRecordSchema.safeParse({
        ...reported,
        sourceTimestamp: "2000-02-29T12:00:00Z",
      }).success,
      true,
    );
    for (const sourceTimestamp of [
      "2023-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-00-01T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:60:00Z",
      "2026-01-01T00:00:60Z",
    ]) {
      assert.equal(
        SafePromoCodeRecordSchema.safeParse({ ...reported, sourceTimestamp }).success,
        false,
        sourceTimestamp,
      );
    }

    assert.equal(
      OpsEligibilitySchema.safeParse({ status: "unknown", minOps: 1, summary: "no bounds" }).success,
      false,
    );
    assert.equal(
      OpsEligibilitySchema.safeParse({ status: "known", minOps: 5, maxOps: 4, summary: "inverted" }).success,
      false,
    );
    assert.equal(
      SafePromoCodeRecordSchema.safeParse({ ...reported, dedupHash: "a".repeat(64) }).success,
      false,
    );
  });

  it("drops empty evidence and truncates long snippets without keeping the raw tail", () => {
    assert.equal(sanitizeEvidenceSnippet("   \n\t  "), undefined);
    assert.equal(sanitizeEvidenceSnippet("HONOR26 ops", 1), "H…");
    const truncated = sanitizeEvidenceSnippet("HONOR26 for Ops 10", 8);
    assert.equal(truncated?.endsWith("…"), true);
    assert.ok((truncated?.length ?? 0) <= 8);
  });

  it("treats malformed, prefixed, capped, and mixed Ops phrases conservatively", () => {
    assert.deepEqual(extractOpsEligibility("Ops 30-10"), { status: "unknown", summary: "unknown" });
    assert.deepEqual(extractOpsEligibility("Ops 0+"), { status: "unknown", summary: "unknown" });
    assert.deepEqual(extractOpsEligibility("Ops 101 only"), { status: "unknown", summary: "unknown" });
    assert.deepEqual(extractOpsEligibility("under Ops 1"), { status: "unknown", summary: "unknown" });
    assert.deepEqual(extractOpsEligibility("max Ops 20"), {
      status: "known",
      maxOps: 20,
      summary: "Ops <=20",
    });
    assert.deepEqual(extractOpsEligibility("Ops <= 15"), {
      status: "known",
      maxOps: 15,
      summary: "Ops <=15",
    });
    assert.deepEqual(extractOpsEligibility("Ops 12 and under"), {
      status: "known",
      maxOps: 12,
      summary: "Ops <=12",
    });
    assert.deepEqual(extractOpsEligibility("minimum ops 8"), {
      status: "known",
      minOps: 8,
      summary: "Ops 8+",
    });
    assert.deepEqual(extractOpsEligibility("Ops level 10 to 20"), {
      status: "known",
      minOps: 10,
      maxOps: 20,
      summary: "Ops 10-20",
    });
    assert.deepEqual(extractOpsEligibility("all ops levels for Ops 10+"), {
      status: "unknown",
      summary: "unknown",
    });
  });

  it("keeps the stronger redemption status and falls back through evidence snippets", () => {
    const earlier = createReportedPromoCodeRecord({
      code: "MERGE26",
      source: "reddit-rss",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/z/merge/",
      sourceTimestamp: "2026-11-20T09:00:00Z",
      seenAt: "2026-11-20T09:00:00Z",
      evidenceSnippet: "earlier HONOR snippet",
      reportedOpsEligibility: { status: "known", minOps: 10, maxOps: 10, summary: "Ops 10" },
    });
    const later = createReportedPromoCodeRecord({
      code: "MERGE26",
      source: "discord-channel",
      sourcePermalink: "https://discord.com/channels/9/8/7",
      sourceTimestamp: "2026-11-20T11:00:00Z",
      seenAt: "2026-11-20T11:00:00Z",
      reportedOpsEligibility: { status: "unknown", summary: "unknown" },
    });
    const successful = SafePromoCodeRecordSchema.parse({
      ...later,
      redemptionStatus: "successful",
      redemptionEvidence: {
        verified: true,
        outcome: Outcomes.CODE_REDEEMED,
        checkedAt: "2026-11-20T11:05:00Z",
      },
    });

    const merged = mergeSafePromoCodeRecords([later, earlier, successful]);
    assert.equal(merged[0]?.sourcePermalink, earlier.sourcePermalink);
    assert.equal(merged[0]?.redemptionStatus, "successful");
    assert.equal(merged[0]?.redemptionEvidence?.verified, true);
    assert.equal(merged[0]?.evidenceSnippet, "earlier HONOR snippet");
    assert.equal(merged[0]?.reportedOpsEligibility.status, "known");

    const snippetOnly = createReportedPromoCodeRecord({
      code: "MERGE26",
      source: "manual",
      sourcePermalink: "https://example.com/later-snippet",
      sourceTimestamp: "2026-11-20T12:00:00Z",
      seenAt: "2026-11-20T12:00:00Z",
      evidenceSnippet: "only later snippet",
      reportedOpsEligibility: { status: "known", minOps: 10, maxOps: 10, summary: "Ops 10" },
    });
    const noSnippet = createReportedPromoCodeRecord({
      code: "MERGE26",
      source: "reddit-api",
      sourcePermalink: "https://www.reddit.com/r/startrekfleetcommand/comments/a/plain/",
      sourceTimestamp: "2026-11-20T08:00:00Z",
      seenAt: "2026-11-20T08:00:00Z",
      reportedOpsEligibility: { status: "known", minOps: 10, maxOps: 10, summary: "Ops 10" },
    });
    const fallback = mergeSafePromoCodeRecords([noSnippet, snippetOnly]);
    assert.equal(fallback[0]?.evidenceSnippet, "only later snippet");
    assert.equal(fallback[0]?.sourcePermalink, noSnippet.sourcePermalink);
  });
});
