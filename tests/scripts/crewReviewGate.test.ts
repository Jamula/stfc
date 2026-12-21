import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import {
  evaluatePullRequestReviewGate,
  evaluateReviewGate,
  evaluateLocalV15Acceptance,
  formatReviewGateReport,
  formatLocalAcceptanceReport,
  parsePullRequestNumbers,
  inspectLocalV15Acceptance,
  parsePullRequestReviewGateGraphql,
  collectPaginatedReviewGateConnection,
  mergeReviewGateConnections,
} from "../../scripts/crew-review-gate.ts";

const TEST_REVISION = "a".repeat(40);

function approvedPullRequest(number = 90) {
  return {
    number,
    title: "v1.5 roster sync",
    state: "MERGED",
    isDraft: false,
    mergedAt: "2026-12-06T12:00:00Z",
    headRefOid: TEST_REVISION,
    comments: [
      {
        author: { login: "cyrusjamula" },
        body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
        createdAt: "2026-12-06T11:00:00Z",
      },
    ],
  };
}

describe("crew review gate", () => {
  it("collects every GraphQL review connection page before evaluating", () => {
    const pullRequest = {
      number: 90,
      title: "v1.5 roster sync",
      state: "MERGED",
      isDraft: false,
      mergedAt: "2026-12-06T12:00:00Z",
      headRefOid: TEST_REVISION,
    };
    const firstNodes = Array.from({ length: 100 }, (_, index) => ({
      body: `comment-${index}`,
    }));
    const lastNodes = Array.from({ length: 5 }, (_, index) => ({
      body: `comment-${index + 100}`,
    }));
    const cursors: Array<string | undefined> = [];
    const result = collectPaginatedReviewGateConnection((cursor) => {
      cursors.push(cursor);
      return cursor === undefined
        ? {
            pullRequest,
            pageInfo: { hasNextPage: true, endCursor: "page-2" },
            nodes: firstNodes,
          }
        : {
            pullRequest,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: lastNodes,
          };
    });
    assert.deepEqual(cursors, [undefined, "page-2"]);
    assert.equal(result.nodes.length, 105);

    assert.throws(
      () => collectPaginatedReviewGateConnection(() => ({
        pullRequest,
        pageInfo: { hasNextPage: true, endCursor: null },
        nodes: [],
      })),
      /review data is truncated for PR #90/,
    );

    let fetchCount = 0;
    assert.throws(
      () => collectPaginatedReviewGateConnection(() => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return {
            pullRequest,
            pageInfo: { hasNextPage: true, endCursor: "page-2" },
            nodes: firstNodes,
          };
        }
        throw new Error("second page unavailable");
      }),
      /review data is truncated for PR #90/,
    );
  });

  it("preserves GraphQL edit timestamps and rejects truncated review data", () => {
    const base = {
      data: {
        repository: {
          pullRequest: {
            number: 90,
            title: "v1.5 roster sync",
            state: "MERGED",
            isDraft: false,
            mergedAt: "2026-12-06T12:00:00Z",
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [{
                author: { login: "cyrusjamula" },
                body: "**APPROVE**",
                createdAt: "2026-12-06T11:00:00Z",
                updatedAt: "2026-12-06T11:30:00Z",
              }],
            },
            reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
        },
      },
    };
    const parsed = parsePullRequestReviewGateGraphql(JSON.stringify(base), 90);
    assert.equal(parsed.comments?.[0]?.updatedAt, "2026-12-06T11:30:00Z");

    base.data.repository.pullRequest.reviews.pageInfo.hasNextPage = true;
    assert.throws(
      () => parsePullRequestReviewGateGraphql(JSON.stringify(base), 90),
      /review data is truncated/,
    );
  });

  it("rejects a PR head revision change during paginated review fetches", () => {
    const pullRequest = approvedPullRequest();
    assert.throws(
      () => collectPaginatedReviewGateConnection((cursor) => cursor === undefined
        ? {
            pullRequest,
            pageInfo: { hasNextPage: true, endCursor: "page-2" },
            nodes: [],
          }
        : {
            pullRequest: { ...pullRequest, headRefOid: "b".repeat(40) },
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          }),
      /changed revision/,
    );
  });

  it("rejects PR draft, state, or merge metadata changes during pagination", () => {
    const pullRequest = approvedPullRequest();
    for (const changed of [
      { isDraft: true },
      { state: "OPEN", mergedAt: null },
      { mergedAt: "2026-12-06T12:01:00Z" },
    ]) {
      assert.throws(
        () => collectPaginatedReviewGateConnection((cursor) => cursor === undefined
          ? {
              pullRequest,
              pageInfo: { hasNextPage: true, endCursor: "page-2" },
              nodes: [],
            }
          : {
              pullRequest: { ...pullRequest, ...changed },
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            }),
        /changed revision or metadata/,
      );
    }
  });

  it("rejects comments and reviews fetched against different PR head revisions", () => {
    const pullRequest = approvedPullRequest();
    assert.throws(
      () => mergeReviewGateConnections(
        { pullRequest, nodes: pullRequest.comments ?? [] },
        {
          pullRequest: { ...pullRequest, headRefOid: "b".repeat(40) },
          nodes: [],
        },
      ),
      /changed revision/,
    );
  });

  it("rejects comments and reviews fetched with different draft metadata", () => {
    const pullRequest = approvedPullRequest();
    assert.throws(
      () => mergeReviewGateConnections(
        { pullRequest, nodes: pullRequest.comments ?? [] },
        {
          pullRequest: { ...pullRequest, isDraft: true },
          nodes: [],
        },
      ),
      /changed revision or metadata/,
    );
  });

  it("passes only a merged PR with all required approval headers", () => {
    const verdict = evaluatePullRequestReviewGate(approvedPullRequest());
    assert.equal(verdict.ready, true);
    assert.deepEqual(verdict.reviewerVerdicts.map((item) => item.reviewer), ["Data"]);
    assert.match(verdict.reviewerVerdicts[0]?.evidence ?? "", new RegExp(TEST_REVISION));
    assert.match(
      formatReviewGateReport({ ready: true, pullRequests: [verdict] }),
      new RegExp(TEST_REVISION),
    );
  });

  it("accepts a formal Data approval bound to the current PR head", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "APPROVED",
          commit: { oid: TEST_REVISION },
          body: "**APPROVE**\nData approved this PR.",
          submittedAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, true);
  });

  it("rejects formal approvals without valid commit metadata even when the body has the head SHA", () => {
    for (const commit of [undefined, {}, { oid: "invalid" }, { oid: "b".repeat(40) }]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        comments: [],
        reviews: [
          {
            author: { login: "cyrusjamula" },
            state: "APPROVED",
            ...(commit ? { commit } : {}),
            body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
            submittedAt: "2026-12-06T11:00:00Z",
          },
        ],
      });
      assert.equal(verdict.ready, false);
    }
  });

  it("rejects missing or malformed PR head revision metadata", () => {
    for (const headRefOid of [undefined, null, "a".repeat(39), "not-a-sha"]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        headRefOid,
      });
      assert.equal(verdict.ready, false);
      assert.ok(
        verdict.reasons.some((reason) => reason.includes("headRefOid revision metadata")),
      );
    }
  });

  it("fails a draft PR even when approval comments exist", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      isDraft: true,
    });
    assert.equal(verdict.ready, false);
    assert.ok(verdict.reasons.includes("pull request is still a draft"));
  });

  it("supports a ready open PR before merge", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      state: "OPEN",
      mergedAt: null,
    }, undefined, true);
    assert.equal(verdict.ready, true);
    const report = formatReviewGateReport({
      ready: true,
      pullRequests: [verdict],
    });
    assert.match(report, /ready open PR carries all required independent review approvals/);
    assert.doesNotMatch(report, /merged and carries/);
  });

  it("requires MERGED for issue 90 acceptance by default", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      state: "OPEN",
      mergedAt: null,
    });
    assert.equal(verdict.ready, false);
    assert.ok(verdict.reasons.some((reason) => reason.includes("requires MERGED")));
  });

  it("rejects inconsistent merged state and mergedAt metadata", () => {
    const inconsistentState = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      state: "OPEN",
      mergedAt: "2026-12-06T12:00:00Z",
    });
    assert.equal(inconsistentState.ready, false);

    const missingTimestamp = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      state: "MERGED",
      mergedAt: null,
    });
    assert.equal(missingTimestamp.ready, false);
  });

  it("rejects APPROVE headers from a wrong reviewer identity", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "attacker" },
          body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts.every((item) => item.approved === false), true);
  });

  it("rejects the untrusted data login even with a current-head approval", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "data" },
          body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("rejects APPROVE text attached to a non-approved review state", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "CHANGES_REQUESTED",
          commit: { oid: TEST_REVISION },
          body: "**APPROVE**\nData approved this PR.",
          submittedAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("treats CHANGES_REQUESTED text on a COMMENTED review as a blocker", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "COMMENTED",
          commit: { oid: TEST_REVISION },
          body: "**CHANGES_REQUESTED**\nData found a blocker.",
          submittedAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
    assert.ok(verdict.reasons.some((reason) => reason.includes("latest verdict")));
  });

  it("rejects impossible or malformed merged timestamps", () => {
    for (const mergedAt of ["2026-02-30T12:00:00Z", "2026-12-06", "0"]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        mergedAt,
      });
      assert.equal(verdict.ready, false);
    }
  });

  it("honors a later CHANGES_REQUESTED verdict over an earlier approval", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
        {
          author: { login: "cyrusjamula" },
          body: `**CHANGES_REQUESTED**\nData found a blocker.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
    assert.ok(verdict.reasons.some((reason) => reason.includes("latest verdict")));
  });

  it("honors a later blocking Data verdict from a shared author", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
        {
          author: { login: "cyrusjamula" },
          body: `**CHANGES_REQUESTED**\nData found a blocker.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
    assert.ok(verdict.reasons.some((reason) => reason.includes("latest verdict")));
  });

  it("lets an unbound blocking Data verdict revoke a bound approval", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
        {
          author: { login: "cyrusjamula" },
          body: "**CHANGES_REQUESTED**\nData found a blocker.",
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("conservatively accepts shared-author blocker attribution that names Data", () => {
    for (const blocker of [
      "**CHANGES_REQUESTED**\nReviewed by Data",
      "**CHANGES_REQUESTED**\nData: unresolved issue",
      "**CHANGES_REQUESTED**\nData requested changes because ownership scoring is incorrect.",
      "**CHANGES_REQUESTED**\nData found a blocker in ownership scoring.",
    ]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        comments: [
          {
            author: { login: "cyrusjamula" },
            body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
            createdAt: "2026-12-06T11:00:00Z",
          },
          {
            author: { login: "cyrusjamula" },
            body: blocker,
            createdAt: "2026-12-06T12:00:00Z",
          },
        ],
      });
      assert.equal(verdict.ready, false);
      assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
    }
  });

  it("does not treat ordinary roster data prose as Data reviewer attribution", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
        {
          author: { login: "cyrusjamula" },
          body: "**CHANGES_REQUESTED**\nSpock says the roster data is incomplete.",
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, true);
  });

  it("lets a newer Data blocker bound to an older revision revoke approval", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "CHANGES_REQUESTED",
          commit: { oid: "b".repeat(40) },
          body: "**CHANGES_REQUESTED**\nData found a blocker.",
          submittedAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("treats a shared-author dismissed approval as a blocker", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "DISMISSED",
          commit: { oid: TEST_REVISION },
          body: `**APPROVE**\nData approved this PR.`,
          submittedAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("fails closed on equal-timestamp approval and CHANGES_REQUESTED events", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T12:00:00Z",
        },
      ],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "CHANGES_REQUESTED",
          commit: { oid: TEST_REVISION },
          body: "**CHANGES_REQUESTED**\nData found a blocker.",
          submittedAt: "2026-12-06T12:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("orders an edited review by updatedAt rather than submittedAt", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T12:00:00Z",
          updatedAt: "2026-12-06T12:00:00Z",
        },
      ],
      reviews: [
        {
          author: { login: "cyrusjamula" },
          state: "CHANGES_REQUESTED",
          commit: { oid: TEST_REVISION },
          body: "**CHANGES_REQUESTED**\nData found a blocker.",
          submittedAt: "2026-12-06T11:00:00Z",
          updatedAt: "2026-12-06T13:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("requires the approval header to be the first non-empty line", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `Explanation before verdict.\n\n**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("does not attribute a shared author approval to every role", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, true);
  });

  it("rejects a shared-author approval without Data attribution", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nThe implementation looks good.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.every((item) => item.approved === false), true);
  });

  it("rejects a shared-author approval that says Data did not review", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData has not reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("does not derive approval attribution or revision from fenced examples", () => {
    const fencedAttribution = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: [
            "**APPROVE**",
            "Data has not reviewed this PR.",
            "```text",
            "Data approved this PR.",
            `Reviewed revision: \`${TEST_REVISION}\``,
            "```",
          ].join("\n"),
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(fencedAttribution.reviewerVerdicts[0]?.approved, false);

    const fencedRevision = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: [
            "**APPROVE**",
            "Data approved this PR.",
            "~~~text",
            `Reviewed revision: \`${TEST_REVISION}\``,
            "~~~",
          ].join("\n"),
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(fencedRevision.reviewerVerdicts[0]?.approved, false);
  });

  it("does not close a longer fenced example with a shorter fence", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: [
            "**APPROVE**",
            "Data has not reviewed this PR.",
            "````markdown",
            "```",
            "Data approved this PR.",
            `Reviewed revision: \`${TEST_REVISION}\``,
            "````",
          ].join("\n"),
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("does not derive approval attribution or revision from HTML comments", () => {
    for (const body of [
      [
        "**APPROVE**",
        "Data has not reviewed this PR.",
        "<!--",
        "Data approved this PR.",
        `Reviewed revision: \`${TEST_REVISION}\``,
        "-->",
      ].join("\n"),
      [
        "**APPROVE**",
        "Data approved this PR.",
        `<!-- Reviewed revision: \`${TEST_REVISION}\` -->`,
      ].join("\n"),
    ]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        comments: [
          {
            author: { login: "cyrusjamula" },
            body,
            createdAt: "2026-12-06T11:00:00Z",
          },
        ],
      });
      assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
    }
  });

  it("does not derive approval evidence from indented code examples", () => {
    for (const indentation of ["    ", "\t"]) {
      const verdict = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        comments: [
          {
            author: { login: "cyrusjamula" },
            body: [
              "**APPROVE**",
              "Data has not reviewed this PR.",
              `${indentation}Data approved this PR.`,
              `${indentation}Reviewed revision: \`${TEST_REVISION}\``,
            ].join("\n"),
            createdAt: "2026-12-06T11:00:00Z",
          },
        ],
      });
      assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
    }
  });

  it("accepts approval evidence indented by three spaces", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: [
            "**APPROVE**",
            "   Data approved this PR.",
            `   Reviewed revision: \`${TEST_REVISION}\``,
          ].join("\n"),
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, true);
  });

  it("rejects a shared-author approval containing a negated reviewed-by phrase", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nNot reviewed by Data.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
  });

  it("rejects an approval bound to an older PR revision", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: "**APPROVE**\nData approved this PR.\nReviewed revision: `" + "b".repeat(40) + "`",
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, false);
    assert.ok(verdict.reasons.some((reason) => reason.includes(TEST_REVISION)));
  });

  it("requires exact APPROVE header text", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE** — Data\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("rejects any malformed PR number in a supplied list", () => {
    assert.throws(() => parsePullRequestNumbers("88,invalid,89"), /invalid PR number list/);
    assert.throws(() => parsePullRequestNumbers("999999999999999999999999999"), /invalid PR number list/);
  });

  it("requires an exact APPROVE header named for each reviewer", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**CHANGES_REQUESTED**\nData found a blocker.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reviewerVerdicts.find((item) => item.reviewer === "Data")?.approved, false);
  });

  it("fails closed when no linked PRs are supplied", () => {
    const result = evaluateReviewGate([]);
    assert.equal(result.ready, false);
    assert.equal(formatReviewGateReport(result).includes("No linked pull requests"), true);
  });

  it("treats every supplied PR as required", () => {
    const result = evaluateReviewGate([
      approvedPullRequest(88),
      {
        ...approvedPullRequest(89),
        isDraft: true,
      },
    ]);
    assert.equal(result.ready, false);
  });

  it("returns a fail-closed local acceptance matrix", () => {
    const result = evaluateLocalV15Acceptance({
      pocEvidenceAvailable: false,
      hasR2SourceContract: true,
      hasNoCdnBinarySourceContract: true,
      hasHumanReviewContract: true,
      hasRosterDiffImplementation: true,
      hasLocalRosterImportImplementation: true,
      hasScreenshotPrivacyGuard: true,
      hasOcrPipeline: false,
      hasR2AccessImplementation: false,
      hasRosterSyncWorkflow: false,
      hasPrAutomation: false,
      hasReviewGate: true,
    });
    assert.equal(result.ready, false);
    assert.equal(
      result.items.find((item) => item.gate === "OCR POC real-data evidence")?.status,
      "BLOCKED",
    );
    assert.match(formatLocalAcceptanceReport(result), /does not claim live R2 access/);
  });

  it("passes the local matrix only when implementation evidence is complete", () => {
    const result = evaluateLocalV15Acceptance({
      pocEvidenceAvailable: true,
      hasR2SourceContract: true,
      hasNoCdnBinarySourceContract: true,
      hasHumanReviewContract: true,
      hasRosterDiffImplementation: true,
      hasLocalRosterImportImplementation: true,
      hasScreenshotPrivacyGuard: true,
      hasOcrPipeline: true,
      hasR2AccessImplementation: true,
      hasRosterSyncWorkflow: true,
      hasPrAutomation: true,
      hasReviewGate: true,
    });
    assert.equal(result.ready, true);
  });

  it("blocks the local matrix when review tooling is missing", () => {
    const result = evaluateLocalV15Acceptance({
      pocEvidenceAvailable: true,
      hasR2SourceContract: true,
      hasNoCdnBinarySourceContract: true,
      hasHumanReviewContract: true,
      hasRosterDiffImplementation: true,
      hasLocalRosterImportImplementation: true,
      hasScreenshotPrivacyGuard: true,
      hasOcrPipeline: true,
      hasR2AccessImplementation: true,
      hasRosterSyncWorkflow: true,
      hasPrAutomation: true,
      hasReviewGate: false,
    });
    assert.equal(result.ready, false);
    assert.equal(
      result.items.find((item) => item.gate === "Independent review gate")?.status,
      "BLOCKED",
    );
  });

  it("inspector fails closed for an incomplete temporary checkout", () => {
    const root = fs.mkdtempSync(path.join(process.cwd(), "test-tmp-crew-gate-"));
    try {
      fs.mkdirSync(path.join(root, "specs", "004-crew-optimizer"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "specs", "004-crew-optimizer", "spec.md"),
        "FR-017 private R2 authorized R2 access path MUST NOT treat Discord CDN\nFR-019 MUST NOT auto-merge",
        "utf8",
      );
      fs.writeFileSync(
        path.join(root, ".gitignore"),
        "data/crew/poc-screenshots/\ndata/crew/ocr-poc/",
        "utf8",
      );
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: {} }), "utf8");

      const result = inspectLocalV15Acceptance(root);
      assert.equal(result.ready, false);
      assert.equal(
        result.items.find((item) => item.gate === "Private R2 and capture metadata contract")?.status,
        "PASS",
      );
      assert.equal(
        result.items.find((item) => item.gate === "Screenshot privacy guard")?.status,
        "BLOCKED",
      );
      assert.equal(
        result.items.find((item) => item.gate === "Independent review gate")?.status,
        "BLOCKED",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("inspector detects complete contract and workflow fixtures independently", () => {
    const root = fs.mkdtempSync(path.join(process.cwd(), "test-tmp-crew-gate-"));
    try {
      fs.mkdirSync(path.join(root, "specs", "004-crew-optimizer"), { recursive: true });
      fs.mkdirSync(path.join(root, "src", "crew"), { recursive: true });
      fs.mkdirSync(path.join(root, "src", "skills"), { recursive: true });
      fs.mkdirSync(path.join(root, "tests", "crew"), { recursive: true });
      fs.mkdirSync(path.join(root, "tests", "ci"), { recursive: true });
      fs.mkdirSync(path.join(root, "tests", "skills"), { recursive: true });
      fs.mkdirSync(path.join(root, "tests", "scripts"), { recursive: true });
      fs.mkdirSync(path.join(root, "tests", "workflows"), { recursive: true });
      fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "specs", "004-crew-optimizer", "spec.md"),
        "FR-017 private R2 authorized R2 access path MUST NOT treat Discord CDN\nFR-019 MUST NOT auto-merge",
        "utf8",
      );
      fs.writeFileSync(
        path.join(root, ".gitignore"),
        "data/crew/poc-screenshots/\ndata/crew/ocr-poc/",
        "utf8",
      );
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ scripts: { "crew:v15-review-gate": "node scripts/crew-review-gate.ts" } }),
        "utf8",
      );
      for (const relative of [
        ["src", "crew", "diff.ts"],
        ["tests", "crew", "diff.test.ts"],
        ["src", "crew", "spocksClub.ts"],
        ["tests", "crew", "spocksClub.test.ts"],
        ["tests", "ci", "coding-style-invariants.test.ts"],
        ["src", "crew", "ocr.ts"],
        ["tests", "crew", "ocr.test.ts"],
        ["src", "crew", "r2Capture.ts"],
        ["tests", "crew", "r2ImageInput.test.ts"],
        ["tests", "skills", "rosterSync.test.ts"],
        ["tests", "scripts", "crewReviewGate.test.ts"],
        ["tests", "workflows", "roster-sync-workflow.test.ts"],
      ]) {
        fs.writeFileSync(path.join(root, ...relative), "", "utf8");
      }
      fs.writeFileSync(
        path.join(root, "src", "crew", "rosterSync.ts"),
        'command: "gh"; args: ["pr", "create"]',
        "utf8",
      );
      fs.writeFileSync(
        path.join(root, "src", "skills", "rosterSync.ts"),
        "openRosterSyncDraftPr",
        "utf8",
      );
      fs.writeFileSync(
        path.join(root, ".github", "workflows", "roster-sync.yml"),
        "steps:\n  - run: roster-sync --open-pr",
        "utf8",
      );

      const result = inspectLocalV15Acceptance(root);
      assert.equal(
        result.items.find((item) => item.gate === "Private R2 and capture metadata contract")?.status,
        "PASS",
      );
      assert.equal(
        result.items.find((item) => item.gate === "Independent review gate")?.status,
        "PASS",
      );
      assert.equal(
        result.items.find((item) => item.gate === "Roster-sync workflow and PR automation")?.status,
        "PASS",
      );
      assert.equal(
        result.items.find((item) => item.gate === "Authorized R2 access")?.status,
        "PASS",
      );
      assert.equal(
        result.items.find((item) => item.gate === "OCR pipeline")?.status,
        "PASS",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("crew review gate CLI", () => {
  const script = path.join(import.meta.dirname, "../../scripts/crew-review-gate.ts");
  const tsxLoader = pathToFileURL(
    path.resolve(import.meta.dirname, "../../node_modules/tsx/dist/loader.mjs"),
  ).href;

  function scannerEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_")) delete env[key];
    }
    const loaderFlag = `--import=${tsxLoader}`;
    if (!env.NODE_OPTIONS?.includes(loaderFlag)) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, loaderFlag].filter(Boolean).join(" ");
    }
    return env;
  }

  it("prints usage and rejects unknown arguments without calling GitHub", () => {
    const env = scannerEnv();
    const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8", env });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: node scripts\/crew-review-gate.ts --local/);

    const unknown = spawnSync(process.execPath, [script, "--nope"], { encoding: "utf8", env });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown argument: --nope/);

    const missing = spawnSync(process.execPath, [script, "--repo", "Jamula/stfc"], { encoding: "utf8", env });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /provide at least one PR number/);
  });

  it("prints the local acceptance matrix for this repository", () => {
    const run = spawnSync(process.execPath, [script, "--local"], {
      encoding: "utf8",
      cwd: path.join(import.meta.dirname, "../.."),
      env: scannerEnv(),
    });
    assert.ok(run.status === 0 || run.status === 1, run.stderr);
    assert.match(run.stdout, /## v1.5 local acceptance matrix/);
    assert.match(run.stdout, /\*\*Status:\*\* (READY|BLOCKED)/);
    assert.match(run.stdout, /does not claim live R2 access/);
  });
});

describe("crew review gate coverage gaps", () => {
  const script = path.join(import.meta.dirname, "../../scripts/crew-review-gate.ts");
  const shimSource = path.join(import.meta.dirname, "coverageCommandShim.js");
  const launcherSource = [
    "using System;",
    "using System.Diagnostics;",
    "using System.Text;",
    "using System.Threading.Tasks;",
    "class Program {",
    "  static int Main(string[] args) {",
    "    string node = Environment.GetEnvironmentVariable(\"FAKE_NODE\");",
    "    string script = Environment.GetEnvironmentVariable(\"FAKE_SHIM\");",
    "    var psi = new ProcessStartInfo();",
    "    psi.FileName = node;",
    "    psi.UseShellExecute = false;",
    "    psi.RedirectStandardInput = true;",
    "    psi.RedirectStandardOutput = true;",
    "    psi.RedirectStandardError = true;",
    "    var builder = new StringBuilder();",
    "    builder.Append(Quote(script));",
    "    foreach (string arg in args) {",
    "      builder.Append(' ');",
    "      builder.Append(Quote(arg));",
    "    }",
    "    psi.Arguments = builder.ToString();",
    "    using (var proc = Process.Start(psi)) {",
    "      var copyOut = Task.Run(() => proc.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput()));",
    "      var copyErr = Task.Run(() => proc.StandardError.BaseStream.CopyTo(Console.OpenStandardError()));",
    "      Task.Run(() => {",
    "        try { Console.OpenStandardInput().CopyTo(proc.StandardInput.BaseStream); } catch { }",
    "        try { proc.StandardInput.Close(); } catch { }",
    "      });",
    "      proc.WaitForExit();",
    "      try { proc.StandardInput.Close(); } catch { }",
    "      copyOut.Wait();",
    "      copyErr.Wait();",
    "      return proc.ExitCode;",
    "    }",
    "  }",
    "  static string Quote(string arg) {",
    "    if (arg == null || arg.Length == 0) return \"\\\"\\\"\";",
    "    if (arg.IndexOfAny(new char[] { ' ', '\\t', '\"' }) < 0) return arg;",
    "    return \"\\\"\" + arg.Replace(\"\\\"\", \"\\\\\\\"\") + \"\\\"\";",
    "  }",
    "}",
  ].join("\n");

  function scannerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_")) delete env[key];
    }
    const loader = pathToFileURL(
      path.resolve(import.meta.dirname, "../../node_modules/tsx/dist/loader.mjs"),
    ).href;
    const loaderFlag = `--import=${loader}`;
    if (!env.NODE_OPTIONS?.includes(loaderFlag)) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, loaderFlag].filter(Boolean).join(" ");
    }
    return Object.assign(env, extra);
  }

  function ensureGhShim(): string {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "stfc-gh-shim-"));
    if (process.platform === "win32") {
      const source = path.join(dir, "launcher.cs");
      fs.writeFileSync(source, launcherSource, "utf8");
      execFileSync(
        "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
        ["/nologo", `/out:${path.join(dir, "gh.exe")}`, source],
        { encoding: "utf8" },
      );
    } else {
      const wrapper = path.join(dir, "gh");
      fs.writeFileSync(
        wrapper,
        "#!/bin/sh\nexport FAKE_ROLE=gh\nexec \"$FAKE_NODE\" \"$FAKE_SHIM\" \"$@\"\n",
        "utf8",
      );
      fs.chmodSync(wrapper, 0o755);
    }
    return dir;
  }

  function ghEnv(mode: string): NodeJS.ProcessEnv {
    const dir = ensureGhShim();
    const pathValue = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
    return scannerEnv({
      PATH: pathValue,
      Path: pathValue,
      FAKE_NODE: process.execPath,
      FAKE_SHIM: shimSource,
      FAKE_ROLE: "gh",
      FAKE_GH_MODE: mode,
    });
  }

  it("accepts offset timestamps and rejects impossible offsets", () => {
    const valid = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      mergedAt: "2026-12-06T12:00:00+05:30",
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00+00:00",
        },
      ],
    });
    assert.equal(valid.ready, true);

    for (const mergedAt of ["2026-12-06T12:00:00+24:00", "2026-12-06T12:00:00+00:60"]) {
      const invalid = evaluatePullRequestReviewGate({
        ...approvedPullRequest(),
        mergedAt,
      });
      assert.equal(invalid.ready, false);
      assert.ok(invalid.reasons.some((reason) => reason.includes("mergedAt")));
    }
  });

  it("ignores comments that have no timestamp and closed pull requests", () => {
    const missingTimestamp = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
        },
      ],
    });
    assert.equal(missingTimestamp.reviewerVerdicts[0]?.approved, false);

    const closed = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      state: "CLOSED",
      mergedAt: null,
    });
    assert.equal(closed.ready, false);
    assert.ok(closed.reasons.some((reason) => reason.includes("CLOSED")));
    assert.match(formatReviewGateReport({ ready: false, pullRequests: [closed] }), /BLOCKED: pull request state is CLOSED/);
  });

  it("keeps equal-timestamp approvals in a stable order", () => {
    const verdict = evaluatePullRequestReviewGate({
      ...approvedPullRequest(),
      comments: [
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData approved this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
        {
          author: { login: "cyrusjamula" },
          body: `**APPROVE**\nData independently reviewed this PR.\nReviewed revision: \`${TEST_REVISION}\``,
          createdAt: "2026-12-06T11:00:00Z",
        },
      ],
    });
    assert.equal(verdict.reviewerVerdicts[0]?.approved, true);
  });

  it("blocks the source-of-truth gate when a contract flag is missing", () => {
    const result = evaluateLocalV15Acceptance({
      pocEvidenceAvailable: false,
      hasR2SourceContract: false,
      hasNoCdnBinarySourceContract: false,
      hasHumanReviewContract: false,
      hasRosterDiffImplementation: false,
      hasLocalRosterImportImplementation: false,
      hasScreenshotPrivacyGuard: false,
      hasOcrPipeline: false,
      hasR2AccessImplementation: false,
      hasRosterSyncWorkflow: false,
      hasPrAutomation: false,
      hasReviewGate: false,
    });
    assert.equal(result.items[0]?.status, "BLOCKED");
    assert.match(result.items[0]?.evidence ?? "", /missing/);
  });

  it("merges comment and review pages that describe the same pull request", () => {
    const pullRequest = approvedPullRequest();
    const merged = mergeReviewGateConnections(
      { pullRequest, nodes: pullRequest.comments ?? [] },
      { pullRequest, nodes: [] },
    );
    assert.equal(merged.comments?.length, pullRequest.comments?.length);
    assert.deepEqual(merged.reviews, []);
  });

  it("rejects GraphQL payloads that are errored or incomplete", () => {
    assert.throws(
      () => parsePullRequestReviewGateGraphql("{\"errors\":[{\"message\":\"nope\"}]}", 90),
      /review fetch failed for PR #90/,
    );
    assert.throws(
      () => parsePullRequestReviewGateGraphql("{\"data\":{\"repository\":{\"pullRequest\":null}}}", 90),
      /incomplete metadata for PR #90/,
    );
  });

  it("rethrows the original error when the first review page cannot be fetched", () => {
    assert.throws(
      () => collectPaginatedReviewGateConnection(() => {
        throw new Error("first page down");
      }),
      /first page down/,
    );
  });

  it("fetches paginated review data through a local gh stand-in", () => {
    const ready = spawnSync(
      process.execPath,
      [script, "--repo=Example/fixture", "--prs=90", "--premerge"],
      { encoding: "utf8", env: ghEnv("success") },
    );
    assert.ifError(ready.error);
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /READY/);
    assert.match(ready.stdout, /pre-merge review/);

    const blocked = spawnSync(
      process.execPath,
      [script, "--repo", "Example/fixture", "--prs", "90", "--premerge"],
      { encoding: "utf8", env: ghEnv("blocked") },
    );
    assert.ifError(blocked.error);
    assert.equal(blocked.status, 1, blocked.stdout);
    assert.match(blocked.stdout, /BLOCKED/);

    const invalidRepo = spawnSync(
      process.execPath,
      [script, "--repo", "not-a-repo", "--prs", "90"],
      { encoding: "utf8", env: ghEnv("success") },
    );
    assert.equal(invalidRepo.status, 1);
    assert.match(invalidRepo.stderr, /invalid repository/);

    const errors = spawnSync(
      process.execPath,
      [script, "--repo", "Example/fixture", "--prs", "90"],
      { encoding: "utf8", env: ghEnv("errors") },
    );
    assert.equal(errors.status, 1);
    assert.match(errors.stderr, /review fetch failed for PR #90/);

    const incomplete = spawnSync(
      process.execPath,
      [script, "--repo", "Example/fixture", "--prs", "90"],
      { encoding: "utf8", env: ghEnv("incomplete") },
    );
    assert.equal(incomplete.status, 1);
    assert.match(incomplete.stderr, /incomplete comments data for PR #90/);
  });
});
