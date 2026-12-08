import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatRedditScanStatus,
  renderRedditScanSummary,
  runRedditDiscoveryScan,
  validateRedditAtomDocument,
} from "../../src/discord/redditClient.ts";

function buildAtomXml(
  entries: Array<{
    id: string;
    title: string;
    permalink: string;
    updated: string;
    content: string;
    author?: string;
  }>,
): string {
  const rendered = entries
    .map(
      (e) => `<entry>
  <id>${e.id}</id>
  <title>${e.title}</title>
  <link href="${e.permalink}" />
  <updated>${e.updated}</updated>
  ${e.author ? `<author><name>${e.author}</name></author>` : ""}
  <content type="html">${e.content}</content>
</entry>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n${rendered}\n</feed>`;
}

const FIXED_NOW = new Date("2026-11-23T12:00:00.000Z");

describe("redditClient — compliant, fail-closed RSS & OAuth promo discovery (#369)", () => {
  it("scans public RSS within explicit date window and reports coverage + reported candidates", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      requestedUrls.push(String(input));
      const xml = buildAtomXml([
        {
          id: "t3_recent",
          title: "New webstore promo code HONOR26 (Ops 15+)",
          permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/recent/honor/",
          updated: "2026-11-23T10:00:00Z",
          content: "&lt;p&gt;Redeem HONOR26 for Ops 15+ accounts&lt;/p&gt;",
          author: "/u/captain",
        },
        {
          id: "t3_too_old",
          title: "Old promo code STALE99",
          permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/old/stale/",
          updated: "2026-11-10T10:00:00Z",
          content: "&lt;p&gt;Claim STALE99&lt;/p&gt;",
        },
      ]);
      return new Response(xml, {
        status: 200,
        headers: { "content-type": "application/atom+xml; charset=UTF-8" },
      });
    };

    const report = await runRedditDiscoveryScan({
      mode: "rss",
      windowHours: 72,
      maxPages: 3,
      maxItems: 50,
      pageLimit: 25,
      now: () => FIXED_NOW,
      fetchImpl,
      env: {},
    });

    assert.equal(report.status, "ok");
    assert.equal(report.accessMethod, "reddit-rss");
    assert.equal(requestedUrls.length, 1, "short RSS feed stops without extra page requests");
    assert.equal(report.totals.itemsFetched, 2);
    assert.equal(report.totals.itemsInWindow, 1);
    assert.equal(report.totals.itemsOutOfWindow, 1);
    assert.equal(report.candidates.fresh.length, 1);

    const candidate = report.candidates.fresh[0]!;
    assert.equal(candidate.code, "HONOR26");
    assert.equal(candidate.redemptionStatus, "reported");
    assert.deepEqual(candidate.reportedOpsEligibility, {
      status: "known",
      minOps: 15,
      summary: "Ops 15+",
    });
    assert.equal(candidate.lastCheckedAt, FIXED_NOW.toISOString());

    const summary = renderRedditScanSummary(report);
    assert.match(summary, /COMPLETE/);
    assert.doesNotMatch(summary, /verified active/i);
  });

  it("distinguishes a verified zero-candidate RSS scan with explicit coverage", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        buildAtomXml([
          {
            id: "t3_chat",
            title: "Best armada crew at Ops 40?",
            permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/chat/armada/",
            updated: "2026-11-23T09:00:00Z",
            content: "&lt;p&gt;Using Enterprise with Kirk/Spock&lt;/p&gt;",
          },
        ]),
        { status: 200, headers: { "content-type": "application/atom+xml" } },
      );

    const report = await runRedditDiscoveryScan({
      mode: "rss",
      windowHours: 24,
      now: () => FIXED_NOW,
      fetchImpl,
      env: {},
    });

    assert.equal(report.status, "ok");
    assert.equal(report.totals.itemsInWindow, 1);
    assert.equal(report.totals.freshCandidates, 0);
    assert.match(formatRedditScanStatus(report), /^COMPLETE — 0 new reported candidate/);
    assert.match(renderRedditScanSummary(report), /No promo-code candidates found/);
  });

  it("supports OAuth client_credentials, bounded pagination, and comment scanning", async () => {
    const calls: Array<{ url: string; auth: string | null; ua: string | null }> = [];
    const sleeps: number[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization"), ua: headers.get("user-agent") });

      if (url.includes("/api/v1/access_token")) {
        return new Response(JSON.stringify({ access_token: "tok-short-123", token_type: "bearer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.includes("/new.json") && !url.includes("after=")) {
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: "t3_p1",
              children: [
                {
                  kind: "t3",
                  data: {
                    name: "t3_p1",
                    title: "Webstore promo code PAGEONE1",
                    selftext: "Claim PAGEONE1 now",
                    permalink: "/r/startrekfleetcommand/comments/p1/pageone/",
                    created_utc: Math.floor(Date.parse("2026-11-23T11:00:00Z") / 1000),
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "2",
            },
          },
        );
      }

      if (url.includes("/new.json") && url.includes("after=t3_p1")) {
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: "t3_p2",
              children: [
                {
                  kind: "t3",
                  data: {
                    name: "t3_p2",
                    title: "Promo code PAGETWO2",
                    selftext: "PAGETWO2 for Ops 20-39",
                    permalink: "/r/startrekfleetcommand/comments/p2/pagetwo/",
                    created_utc: Math.floor(Date.parse("2026-11-23T08:00:00Z") / 1000),
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/comments.json")) {
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: null,
              children: [
                {
                  kind: "t1",
                  data: {
                    name: "t1_c1",
                    link_title: "November webstore promo megathread",
                    body: "Working promo code COMMENT77",
                    permalink: "/r/startrekfleetcommand/comments/mega/c1/",
                    created_utc: Math.floor(Date.parse("2026-11-23T10:30:00Z") / 1000),
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const report = await runRedditDiscoveryScan({
      mode: "auto",
      includeComments: true,
      maxPages: 2,
      maxItems: 10,
      pageLimit: 1,
      now: () => FIXED_NOW,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      env: {
        REDDIT_CLIENT_ID: "cid-test",
        REDDIT_CLIENT_SECRET: "csec-test",
        REDDIT_USER_AGENT: "script:stfc-test:0.1.0 (by /u/tester)",
      },
    });

    assert.equal(report.status, "ok");
    assert.equal(report.accessMethod, "reddit-api");
    assert.equal(report.sources.length, 2);
    assert.equal(report.sources[0]?.pagesFetched, 2);
    assert.equal(report.sources[0]?.truncatedByCap, true, "maxPages cap must be recorded");
    assert.deepEqual(sleeps, [2000], "must honor x-ratelimit-remaining=0 reset before page 2");
    assert.deepEqual(
      report.candidates.fresh.map((c) => c.code),
      ["PAGETWO2", "COMMENT77", "PAGEONE1"],
    );
    assert.equal(calls[0]?.ua, "script:stfc-test:0.1.0 (by /u/tester)");
    assert.match(calls[1]?.auth ?? "", /^Bearer /);
  });

  it("rejects repeated OAuth pagination cursors while retaining inspected records", async () => {
    const report = await runRedditDiscoveryScan({
      mode: "oauth",
      includeComments: false,
      maxPages: 3,
      maxItems: 10,
      pageLimit: 25,
      now: () => FIXED_NOW,
      env: {
        REDDIT_CLIENT_ID: "cid-repeat",
        REDDIT_CLIENT_SECRET: "csec-repeat",
        REDDIT_USER_AGENT: "script:stfc-test:0.1.0 (by /u/tester)",
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/api/v1/access_token")) {
          return new Response(JSON.stringify({ access_token: "tok-repeat" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: "t3_repeat",
              children: url.includes("after=t3_repeat")
                ? []
                : [
                    {
                      kind: "t3",
                      data: {
                        name: "t3_first",
                        title: "Promo code STALL26",
                        selftext: "Claim STALL26",
                        permalink: "/r/startrekfleetcommand/comments/first/repeat/",
                        created_utc: Math.floor(Date.parse("2026-11-23T10:00:00Z") / 1000),
                      },
                    },
                  ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    assert.equal(report.status, "invalid_payload");
    assert.equal(report.sources[0]?.truncatedByCap, false);
    assert.match(report.errorMessage ?? "", /repeated non-null pagination cursor/i);
    assert.deepEqual(
      report.candidates.fresh.map((candidate) => candidate.code).sort(),
      ["STALL26"],
    );
  });

  it("fails closed on HTTP 403 and HTML/JS challenge (even on HTTP 200)", async () => {
    const forbiddenReport = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "Forbidden" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    });

    assert.equal(forbiddenReport.status, "access_denied");
    assert.equal(forbiddenReport.sources[0]?.httpStatus, 403);
    assert.match(formatRedditScanStatus(forbiddenReport), /FAILED \(access_denied\).*NOT a clean zero/);

    const challengeReport = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async () =>
        new Response("<!doctype html><html><body>Whoa there, pardner! Blocked by network security.</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });

    assert.equal(challengeReport.status, "challenge_blocked");
    assert.match(formatRedditScanStatus(challengeReport), /FAILED \(challenge_blocked\)/);
  });

  it("handles HTTP 429 with Retry-After backoff and fails closed when retries are exhausted", async () => {
    const delays: number[] = [];
    let attempt = 0;

    const recovered = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      rateLimitRetryCap: 2,
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": "3" },
          });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });

    assert.equal(recovered.status, "ok");
    assert.deepEqual(delays, [3000]);
    assert.equal(recovered.sources[0]?.rateLimit.retriesAttempted, 1);

    const exhaustedDelays: number[] = [];
    const exhausted = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      rateLimitRetryCap: 2,
      baseBackoffMs: 500,
      sleep: async (ms) => {
        exhaustedDelays.push(ms);
      },
      fetchImpl: async () => new Response("Too Many Requests", { status: 429 }),
    });

    assert.equal(exhausted.status, "rate_limited");
    assert.deepEqual(exhaustedDelays, [500, 1000]);
    assert.equal(exhausted.sources[0]?.rateLimit.retriesAttempted, 2);
  });

  it("honors Retry-After for transient HTTP 503 responses", async () => {
    const recoveredDelays: number[] = [];
    let recoveredAttempts = 0;
    const recovered = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      transientRetryCap: 2,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        recoveredDelays.push(ms);
      },
      fetchImpl: async () => {
        recoveredAttempts += 1;
        if (recoveredAttempts === 1) {
          return new Response("Temporarily unavailable", {
            status: 503,
            headers: { "retry-after": "3" },
          });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });
    assert.equal(recovered.status, "ok");
    assert.deepEqual(recoveredDelays, [3000]);

    const overBudgetDelays: number[] = [];
    let overBudgetCalls = 0;
    const overBudget = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      transientRetryCap: 2,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        overBudgetDelays.push(ms);
      },
      fetchImpl: async () => {
        overBudgetCalls += 1;
        return new Response("Temporarily unavailable", {
          status: 503,
          headers: { "retry-after": "120" },
        });
      },
    });
    assert.equal(overBudget.status, "network_error");
    assert.equal(overBudgetCalls, 1);
    assert.deepEqual(overBudgetDelays, []);

    const resetDelays: number[] = [];
    let resetCalls = 0;
    const resetConflict = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      transientRetryCap: 2,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        resetDelays.push(ms);
      },
      fetchImpl: async () => {
        resetCalls += 1;
        return new Response("Temporarily unavailable", {
          status: 503,
          headers: {
            "content-type": "application/json",
            "retry-after": "1",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "90",
          },
        });
      },
    });
    assert.equal(resetConflict.status, "rate_limited");
    assert.equal(resetCalls, 1);
    assert.deepEqual(resetDelays, [1000]);
  });

  it("honors the longer quota reset deadline on HTTP 429 responses", async () => {
    const retryDelays: number[] = [];
    let retryCalls = 0;
    const recovered = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      rateLimitRetryCap: 2,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        retryDelays.push(ms);
      },
      fetchImpl: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "20",
            },
          });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });
    assert.equal(recovered.status, "ok");
    assert.deepEqual(retryDelays, [20_000]);

    const overBudgetDelays: number[] = [];
    let overBudgetCalls = 0;
    const overBudget = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      rateLimitRetryCap: 2,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        overBudgetDelays.push(ms);
      },
      fetchImpl: async () => {
        overBudgetCalls += 1;
        return new Response("Too Many Requests", {
          status: 429,
          headers: {
            "retry-after": "1",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "90",
          },
        });
      },
    });
    assert.equal(overBudget.status, "rate_limited");
    assert.equal(overBudgetCalls, 1);
    assert.deepEqual(overBudgetDelays, []);
  });

  it("handles 429 Retry-After headers before a stalled response body", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const report = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        calls += 1;
        const stalledBody = new ReadableStream<Uint8Array>({
          start() {},
        });
        return new Response(stalledBody, {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "120",
          },
        });
      },
    });
    assert.equal(report.status, "rate_limited");
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
  });

  it("marks partial failure when one feed succeeds and another fails, and fails closed on partial OAuth config", async () => {
    const partial = await runRedditDiscoveryScan({
      mode: "rss",
      includeComments: true,
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async (input) => {
        if (String(input).includes("/comments/.rss")) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });

    assert.equal(partial.status, "partial");
    assert.equal(partial.totals.sourcesSucceeded, 1);
    assert.equal(partial.totals.sourcesFailed, 1);
    assert.match(formatRedditScanStatus(partial), /^PARTIAL/);

    const missingOauth = await runRedditDiscoveryScan({
      mode: "auto",
      now: () => FIXED_NOW,
      env: { REDDIT_CLIENT_ID: "only-id-set" },
      fetchImpl: async () => {
        throw new Error("fetch must not be called when OAuth config is incomplete");
      },
    });
    assert.equal(missingOauth.status, "missing_config");
    assert.match(missingOauth.errorMessage ?? "", /REDDIT_CLIENT_SECRET/);
    assert.doesNotMatch(missingOauth.errorMessage ?? "", /only-id-set/);
  });

  it("redacts OAuth credentials from error output and rejects non-Atom payloads", async () => {
    const secretVal = "super-secret-val";
    const clientIdVal = "my-client-id";

    const authErrReport = await runRedditDiscoveryScan({
      mode: "oauth",
      now: () => FIXED_NOW,
      transientRetryCap: 0,
      env: {
        REDDIT_CLIENT_ID: clientIdVal,
        REDDIT_CLIENT_SECRET: secretVal,
        REDDIT_USER_AGENT: "script:stfc:0.1.0 (by /u/tester)",
      },
      fetchImpl: async () => {
        throw new Error(`network fail with ${clientIdVal} and ${secretVal}`);
      },
    });

    assert.equal(authErrReport.status, "network_error");
    assert.doesNotMatch(authErrReport.errorMessage ?? "", new RegExp(secretVal));
    assert.doesNotMatch(authErrReport.errorMessage ?? "", new RegExp(clientIdVal));
    assert.match(authErrReport.errorMessage ?? "", /\[REDACTED\]/);

    const invalidXml = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async () =>
        new Response("not-xml-at-all", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    });
    assert.equal(invalidXml.status, "invalid_payload");
  });

  it("rejects self-closing Atom entries while allowing a self-closing empty feed", () => {
    assert.match(
      validateRedditAtomDocument(
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry /></feed>',
      ) ?? "",
      /self-closing <entry>/,
    );
    assert.equal(
      validateRedditAtomDocument(
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" />',
      ),
      null,
    );
  });

  it("keeps timeout active while consuming response body so stalled streams fail closed", async () => {
    let signalAborted = false;
    const report = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      timeoutMs: 30,
      transientRetryCap: 0,
      fetchImpl: async (_input, init) => {
        init?.signal?.addEventListener("abort", () => {
          signalAborted = true;
        });
        const stalledBody = new ReadableStream<Uint8Array>({
          start() {
            // Headers arrive immediately, body never closes.
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });

    assert.equal(signalAborted, true, "abort timer must remain active during body consumption");
    assert.equal(report.status, "network_error");
    assert.equal(report.sources[0]?.httpStatus, 200);
    assert.match(report.errorMessage ?? "", /timed out/i);
  });

  it("rejects truncated or malformed Atom documents instead of reporting a clean zero-candidate scan", async () => {
    const malformedBodies = [
      "<feed><entry>",
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Cut off</feed>',
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><![CDATA[unclosed</entry></feed>',
      '<feed xmlns="http://www.w3.org/2005/Atom"></feed>trailing',
    ];

    for (const body of malformedBodies) {
      const report = await runRedditDiscoveryScan({
        mode: "rss",
        now: () => FIXED_NOW,
        env: {},
        fetchImpl: async () =>
          new Response(body, {
            status: 200,
            headers: { "content-type": "application/atom+xml" },
          }),
      });
      assert.equal(
        report.status,
        "invalid_payload",
        `malformed Atom payload must fail closed: ${body}`,
      );
    }

    const selfClosingEmpty = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async () =>
        new Response('<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"/>', {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        }),
    });
    assert.equal(selfClosingEmpty.status, "ok");
    assert.equal(selfClosingEmpty.totals.itemsFetched, 0);

    const unparseableAtomEntry = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      fetchImpl: async () =>
        new Response(
          '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>t3_bad</id><title>Missing link and date</title></entry></feed>',
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        ),
    });
    assert.equal(unparseableAtomEntry.status, "invalid_payload");
  });

  it("exempts valid OAuth JSON from challenge text heuristics, fails on unreadable OAuth entries, and enforces Retry-After / cross-source reset budgets", async () => {
    // 1. Valid OAuth JSON discussing "enable javascript" / "verify you are human" must NOT trigger challenge_blocked.
    const validJsonWithChallengePhrase = await runRedditDiscoveryScan({
      mode: "oauth",
      now: () => FIXED_NOW,
      env: {
        REDDIT_CLIENT_ID: "cid-1",
        REDDIT_CLIENT_SECRET: "csec-1",
        REDDIT_USER_AGENT: "script:stfc-test:0.1.0 (by /u/tester)",
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/api/v1/access_token")) {
          return new Response(JSON.stringify({ access_token: "tok-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: null,
              children: [
                {
                  kind: "t3",
                  data: {
                    name: "t3_js",
                    title: "Promo code JSCODE26 (enable javascript if store asks to verify you are human)",
                    selftext: "Claim JSCODE26 on the webstore",
                    permalink: "/r/startrekfleetcommand/comments/js/jscode/",
                    created_utc: Math.floor(Date.parse("2026-11-23T11:00:00Z") / 1000),
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(validJsonWithChallengePhrase.status, "ok");
    assert.deepEqual(
      validJsonWithChallengePhrase.candidates.fresh.map((c) => c.code),
      ["JSCODE26"],
    );

    // 2. OAuth listing with non-empty data.children missing required fields (created_utc) + after cursor must fail closed.
    const unreadableOauth = await runRedditDiscoveryScan({
      mode: "oauth",
      now: () => FIXED_NOW,
      env: {
        REDDIT_CLIENT_ID: "cid-1",
        REDDIT_CLIENT_SECRET: "csec-1",
        REDDIT_USER_AGENT: "script:stfc-test:0.1.0 (by /u/tester)",
      },
      fetchImpl: async (input) => {
        if (String(input).includes("/api/v1/access_token")) {
          return new Response(JSON.stringify({ access_token: "tok-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            kind: "Listing",
            data: {
              after: "t3_next",
              children: [{ kind: "t3", data: { name: "t3_broken", title: "No timestamp" } }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(unreadableOauth.status, "invalid_payload");

    // 3. Retry-After exceeding maxBackoffMs must fail closed with rate_limited without retrying early.
    const earlySleeps: number[] = [];
    let earlyCalls = 0;
    const overBudgetRetryAfter = await runRedditDiscoveryScan({
      mode: "rss",
      now: () => FIXED_NOW,
      env: {},
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        earlySleeps.push(ms);
      },
      fetchImpl: async () => {
        earlyCalls += 1;
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "120" },
        });
      },
    });
    assert.equal(overBudgetRetryAfter.status, "rate_limited");
    assert.equal(earlyCalls, 1, "must not retry early when Retry-After exceeds maxBackoffMs");
    assert.deepEqual(earlySleeps, []);
    assert.equal(overBudgetRetryAfter.sources[0]?.rateLimit.retryAfterMs, 120_000);

    // 4. Reset delay on final page of posts must be enforced before requesting comments across source boundaries.
    const crossSourceSleeps: number[] = [];
    const crossSource = await runRedditDiscoveryScan({
      mode: "rss",
      includeComments: true,
      maxPages: 1,
      now: () => FIXED_NOW,
      env: {},
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        crossSourceSleeps.push(ms);
      },
      fetchImpl: async (input) => {
        if (String(input).includes("/new/.rss")) {
          return new Response(buildAtomXml([]), {
            status: 200,
            headers: {
              "content-type": "application/atom+xml",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "4",
            },
          });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });
    assert.equal(crossSource.status, "ok");
    assert.deepEqual(crossSourceSleeps, [4000]);

    // 5. Cross-source reset delay exceeding maxBackoffMs stops the second feed with rate_limited (partial overall).
    let commentsFetched = false;
    const crossSourceOverBudget = await runRedditDiscoveryScan({
      mode: "rss",
      includeComments: true,
      maxPages: 1,
      now: () => FIXED_NOW,
      env: {},
      maxBackoffMs: 10_000,
      fetchImpl: async (input) => {
        if (String(input).includes("/new/.rss")) {
          return new Response(buildAtomXml([]), {
            status: 200,
            headers: {
              "content-type": "application/atom+xml",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "90",
            },
          });
        }
        commentsFetched = true;
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });
    assert.equal(commentsFetched, false, "second feed must not be fetched when reset delay exceeds budget");
    assert.equal(crossSourceOverBudget.status, "partial");
    assert.equal(crossSourceOverBudget.sources[1]?.status, "rate_limited");
    assert.equal(crossSourceOverBudget.sources[1]?.rateLimit.retryAfterMs, 90_000);

    // 6. Over-budget 429 on posts updates shared deadline so comments does NOT fire a follow-up request.
    const urlsAfter429: string[] = [];
    const overBudget429Multi = await runRedditDiscoveryScan({
      mode: "rss",
      includeComments: true,
      now: () => FIXED_NOW,
      env: {},
      maxBackoffMs: 30_000,
      fetchImpl: async (input) => {
        urlsAfter429.push(String(input));
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "120" },
        });
      },
    });
    assert.equal(urlsAfter429.length, 1, "comments feed must not be fetched during over-budget 429 Retry-After window");
    assert.equal(overBudget429Multi.status, "rate_limited");
    assert.equal(overBudget429Multi.sources[0]?.status, "rate_limited");
    assert.equal(overBudget429Multi.sources[1]?.status, "rate_limited");
    assert.equal(overBudget429Multi.sources[1]?.rateLimit.retryAfterMs, 120_000);

    // 7. Exhausted 429 on posts updates shared deadline so comments waits out Retry-After before requesting.
    const exhausted429Sleeps: number[] = [];
    const exhausted429Multi = await runRedditDiscoveryScan({
      mode: "rss",
      includeComments: true,
      now: () => FIXED_NOW,
      env: {},
      rateLimitRetryCap: 0,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        exhausted429Sleeps.push(ms);
      },
      fetchImpl: async (input) => {
        if (String(input).includes("/new/.rss")) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": "3" },
          });
        }
        return new Response(buildAtomXml([]), {
          status: 200,
          headers: { "content-type": "application/atom+xml" },
        });
      },
    });
    assert.deepEqual(exhausted429Sleeps, [3000]);
    assert.equal(exhausted429Multi.status, "partial");
    assert.equal(exhausted429Multi.sources[0]?.status, "rate_limited");
    assert.equal(exhausted429Multi.sources[1]?.status, "ok");
  });
});
