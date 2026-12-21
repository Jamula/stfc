import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractRedditPromoCandidates,
  extractRedditSafeCodeRecords,
  parseRedditAtomFeed,
  parseRedditAtomFeedDetailed,
  parseRedditListingJson,
  parseRedditListingPage,
} from "../../src/discord/redditFeed.ts";

describe("redditFeed — Atom/RSS and OAuth JSON promo discovery (#369)", () => {
  it("parses Atom entries, normalizes entities, and rejects non-Reddit permalinks", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_abc123</id>
    <title>New webstore promo code: HONOR26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/abc123/new_webstore_promo_code/" />
    <updated>2026-11-20T12:00:00Z</updated>
    <author><name>/u/fleet_captain</name></author>
    <content type="html">&lt;div&gt;&lt;p&gt;Claim **HONOR26** in the web store!&lt;/p&gt;&lt;pre&gt;FAKECODE99&lt;/pre&gt;&lt;/div&gt;</content>
  </entry>
  <entry>
    <id>t3_badlink</id>
    <title>Promo code PHISH99</title>
    <link href="https://evil.example.com/r/startrekfleetcommand/comments/badlink/" />
    <updated>2026-11-20T13:00:00Z</updated>
    <content type="html">&lt;p&gt;PHISH99&lt;/p&gt;</content>
  </entry>
</feed>`;

    const posts = parseRedditAtomFeed(xml);
    assert.equal(posts.length, 1, "untrusted non-Reddit link origins must be discarded");
    assert.equal(posts[0]?.id, "t3_abc123");
    assert.equal(
      posts[0]?.permalink,
      "https://www.reddit.com/r/startrekfleetcommand/comments/abc123/new_webstore_promo_code/",
    );
    assert.equal(posts[0]?.author, "/u/fleet_captain");

    const discovery = extractRedditPromoCandidates(posts);
    assert.deepEqual(
      discovery.candidates.map((c) => c.code),
      ["HONOR26"],
      "fenced <pre> examples and stoplisted English words must not extract as promo codes",
    );
    assert.equal(discovery.candidates[0]?.extractionConfidence, 0.8);
  });

  it("allows whitespace-closing Atom entries and ignores entries inside comments or CDATA", () => {
    const spacedClosingXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_spaced</id>
    <title>Promo code SPACED26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/spaced/code/" />
    <updated>2026-11-23T10:00:00Z</updated>
    <content type="html">&lt;p&gt;Claim SPACED26&lt;/p&gt;</content>
  </entry >
  <entry>
    <id>t3_cdata_content</id>
    <title>Promo code CDATA26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/cdata/code/" />
    <updated>2026-11-23T10:01:00Z</updated>
    <content type="html"><![CDATA[Promo code CDATA26]]></content>
  </entry>
</feed>`;
    const spaced = parseRedditAtomFeedDetailed(spacedClosingXml);
    assert.equal(spaced.rawEntries, 2);
    assert.equal(spaced.rejectedEntries, 0);
    assert.equal(spaced.posts[0]?.id, "t3_spaced");

    const commentedXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <!--
  <entry>
    <id>t3_commented</id>
    <title>Promo code COMMENTED26</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/commented/code/" />
    <updated>2026-11-23T10:00:00Z</updated>
    <content type="html">&lt;p&gt;Claim COMMENTED26&lt;/p&gt;</content>
  </entry>
  -->
  <![CDATA[<entry><id>t3_cdata</id><title>Promo code CDATA26</title></entry>]]>
</feed>`;
    const commented = parseRedditAtomFeedDetailed(commentedXml);
    assert.equal(commented.rawEntries, 0);
    assert.equal(commented.rejectedEntries, 0);
    assert.deepEqual(commented.posts, []);
  });

  it("rejects malformed OAuth pagination cursor values", () => {
    for (const after of [123, [], {}]) {
      assert.throws(
        () =>
          parseRedditListingPage({
            kind: "Listing",
            data: {
              after,
              children: [],
            },
          }),
        /data\.after.*non-empty string or null/,
      );
    }
  });

  it("parses OAuth listing JSON, skips general chatter, drops moderated posts, and preserves earliest provenance", () => {
    const listing = {
      kind: "Listing",
      data: {
        children: [
          {
            kind: "t3",
            data: {
              name: "t3_later",
              title: "Repost promo code NEXUS26",
              selftext: "Still working: NEXUS26",
              permalink: "/r/startrekfleetcommand/comments/later/repost_promo/",
              created_utc: 1763650800,
              author: "second_poster",
            },
          },
          {
            kind: "t3",
            data: {
              name: "t3_earlier",
              title: "Free webstore gift code NEXUS26",
              selftext: "Redeem ||NEXUS26|| on the STFC store.",
              permalink: "/r/startrekfleetcommand/comments/earlier/free_webstore_gift/",
              created_utc: 1763640000,
              author: "first_poster",
            },
          },
          {
            kind: "t3",
            data: {
              name: "t3_chatter",
              title: "Best Borg cube armada crew at Ops 46?",
              selftext: "Running 5OF9 captain with ENT3 ship.",
              permalink: "/r/startrekfleetcommand/comments/chatter/borg_cube/",
              created_utc: 1763630000,
              author: "crew_asker",
            },
          },
          {
            kind: "t3",
            data: {
              name: "t3_moderated",
              title: "Promo code RAIDCODE1",
              selftext: "@everyone claim RAIDCODE1 now",
              permalink: "/r/startrekfleetcommand/comments/mod/raid/",
              created_utc: 1763620000,
              author: "spammer",
            },
          },
        ],
      },
    };

    const posts = parseRedditListingJson(listing);
    assert.equal(posts.length, 4);

    const discovery = extractRedditPromoCandidates(posts);
    assert.equal(discovery.postsScanned, 4);
    assert.equal(discovery.droppedModeration, 1);
    assert.deepEqual(
      discovery.candidates.map((c) => c.code),
      ["NEXUS26"],
      "non-promo gameplay threads and moderated posts must not produce promo candidates",
    );
    assert.equal(discovery.candidates[0]?.postId, "t3_earlier");
    assert.equal(
      discovery.candidates[0]?.permalink,
      "https://www.reddit.com/r/startrekfleetcommand/comments/earlier/free_webstore_gift/",
    );
    assert.equal(discovery.candidates[0]?.author, "first_poster");
  });

  it("rejects newline/control-character permalinks, tolerates out-of-range numeric entities, and decodes nested HTML entities", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_nested</id>
    <title>Promo code warp26 &#x110000; drop</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/nested/promo_(2026)/" />
    <updated>2026-11-21T10:00:00Z</updated>
    <content type="html">&lt;p&gt;Redeem WARP&amp;#8203;26 in the store&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>t3_mod_html</id>
    <title>Free promo code SPAM99</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/mod_html/free_promo/" />
    <updated>2026-11-21T11:00:00Z</updated>
    <content type="html">&lt;p&gt;&amp;#64;every&amp;#8203;one claim SPAM99&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>t3_injected_href</id>
    <title>Promo code INJECT1</title>
    <link href="https://www.reddit.com/r/stfc/comments/2/&#10;[claim](https://evil.test)" />
    <updated>2026-11-21T12:00:00Z</updated>
    <content type="html">&lt;p&gt;Promo code INJECT1&lt;/p&gt;</content>
  </entry>
</feed>`;

    const posts = parseRedditAtomFeed(xml);
    assert.equal(posts.length, 2, "entry with newline-injected href must be rejected");
    assert.equal(
      posts[0]?.permalink,
      "https://www.reddit.com/r/startrekfleetcommand/comments/nested/promo_%282026%29/",
      "parentheses in permalinks must be percent-encoded against Markdown breakout",
    );

    const discovery = extractRedditPromoCandidates(posts);
    assert.equal(discovery.droppedModeration, 1, "zero-width-obfuscated @everyone must be caught");
    assert.deepEqual(discovery.candidates.map((c) => c.code), ["WARP26"]);
    assert.equal(discovery.candidates[0]?.matchedText, "WARP26");
  });

  it("excludes parent link_title from comment candidate extraction and associates Ops eligibility per code", () => {
    const commentListing = {
      kind: "Listing",
      data: {
        children: [
          {
            kind: "t1",
            data: {
              name: "t1_followup",
              link_title: "Promo code STALE26 for Ops 10+",
              body: "Any new codes?",
              permalink: "/r/startrekfleetcommand/comments/old/thread/followup/",
              created_utc: 1763890000,
            },
          },
          {
            kind: "t3",
            data: {
              name: "t3_multi",
              title: "New webstore promo codes",
              selftext: "FRESH26 for Ops 10+; OTHER77 for Ops 25+",
              permalink: "/r/startrekfleetcommand/comments/multi/codes/",
              created_utc: 1763891000,
            },
          },
          {
            kind: "t3",
            data: {
              name: "t3_ambiguous",
              title: "Promo codes drop",
              selftext: "ALPHA26 and BETA26 (Ops 10+ or Ops 25+)",
              permalink: "/r/startrekfleetcommand/comments/ambig/codes/",
              created_utc: 1763892000,
            },
          },
        ],
      },
    };

    const posts = parseRedditListingJson(commentListing);
    const legacy = extractRedditPromoCandidates(posts);
    const safe = extractRedditSafeCodeRecords(posts, {
      source: "reddit-api",
      seenAt: "2026-11-23T12:00:00.000Z",
    });

    assert.equal(
      legacy.candidates.some((c) => c.code === "STALE26"),
      false,
      "parent link_title must not leak into comment extraction",
    );
    assert.equal(
      safe.records.some((r) => r.code === "STALE26"),
      false,
      "parent link_title must not leak into safe comment records",
    );

    const legacyByCode = new Map(legacy.candidates.map((c) => [c.code, c]));
    assert.deepEqual(legacyByCode.get("FRESH26")?.reportedOpsEligibility, {
      status: "known",
      minOps: 10,
      summary: "Ops 10+",
    });
    assert.deepEqual(legacyByCode.get("OTHER77")?.reportedOpsEligibility, {
      status: "known",
      minOps: 25,
      summary: "Ops 25+",
    });
    assert.equal(legacyByCode.get("ALPHA26")?.reportedOpsEligibility.status, "unknown");
    assert.equal(legacyByCode.get("BETA26")?.reportedOpsEligibility.status, "unknown");

    const safeByCode = new Map(safe.records.map((r) => [r.code, r]));
    assert.deepEqual(safeByCode.get("FRESH26")?.reportedOpsEligibility, {
      status: "known",
      minOps: 10,
      summary: "Ops 10+",
    });
    assert.deepEqual(safeByCode.get("OTHER77")?.reportedOpsEligibility, {
      status: "known",
      minOps: 25,
      summary: "Ops 25+",
    });
    assert.equal(safeByCode.get("ALPHA26")?.reportedOpsEligibility.status, "unknown");
    assert.equal(safeByCode.get("BETA26")?.reportedOpsEligibility.status, "unknown");
  });

  it("rejects Atom t1 comments missing content or summary but allows explicitly empty content", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t1_missing</id>
    <title>Reddit comment</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/missing/" />
    <updated>2026-11-23T10:00:00Z</updated>
  </entry>
  <entry>
    <id>t1_cdata_text</id>
    <title><![CDATA[literal <content> text]]></title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/cdata-text/" />
    <updated>2026-11-23T10:00:30Z</updated>
  </entry>
  <entry>
    <id>t1_unclosed_content</id>
    <title>Reddit comment</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/unclosed-content/" />
    <updated>2026-11-23T10:00:45Z</updated>
    <content type="html">unclosed
  </entry>
  <entry>
    <id>t1_empty_content</id>
    <title>Reddit comment</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/empty-content/" />
    <updated>2026-11-23T10:01:00Z</updated>
    <content type="html"></content>
  </entry>
  <entry>
    <id>t1_empty_summary</id>
    <title>Reddit comment</title>
    <link href="https://www.reddit.com/r/startrekfleetcommand/comments/1/empty-summary/" />
    <updated>2026-11-23T10:02:00Z</updated>
    <summary type="html"/>
  </entry>
</feed>`;

    const parsed = parseRedditAtomFeedDetailed(xml);
    assert.equal(parsed.rawEntries, 5);
    assert.equal(parsed.rejectedEntries, 3);
    assert.deepEqual(
      parsed.posts.map((post) => post.id),
      ["t1_empty_content", "t1_empty_summary"],
    );
  });

  it("builds evidence snippets around each candidate rather than the beginning of a post", () => {
    const introduction = "A long introduction that discusses fleet progress and updates. ".repeat(8);
    const post = {
      id: "t3_snippets",
      itemKind: "post" as const,
      title: "New webstore promo codes",
      body: `${introduction}ALPHA26 is limited to Ops 10-19. Later, BETA26 is for Ops 25+ only.`,
      permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/snippets/codes/",
      publishedAt: "2026-11-23T10:00:00Z",
    };

    const legacy = extractRedditPromoCandidates([post]);
    const safe = extractRedditSafeCodeRecords([post], {
      source: "reddit-api",
      seenAt: "2026-11-23T12:00:00.000Z",
    });

    for (const candidate of legacy.candidates) {
      assert.match(candidate.evidenceSnippet ?? "", new RegExp(candidate.code));
      assert.match(
        candidate.evidenceSnippet ?? "",
        candidate.code === "ALPHA26" ? /Ops 10-19/ : /Ops 25\+/,
      );
    }
    for (const record of safe.records) {
      assert.match(record.evidenceSnippet ?? "", new RegExp(record.code));
      assert.match(
        record.evidenceSnippet ?? "",
        record.code === "ALPHA26" ? /Ops 10-19/ : /Ops 25\+/,
      );
    }
  });

  it("redacts credentials before extraction and candidate-specific evidence cropping", () => {
    const bearerSecret = "S3CR3T1";
    const basicSecret = "ABCDEF123";
    const bearerPost = {
      id: "t3_bearer",
      itemKind: "post" as const,
      title: "Promo code FRESH26",
      body: `Authorization: Bearer ${bearerSecret} claim FRESH26`,
      permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/bearer/codes/",
      publishedAt: "2026-11-23T10:00:00Z",
    };
    const basicPost = {
      id: "t3_basic",
      itemKind: "post" as const,
      title: "Promo code HONOR26",
      body: `Authorization: Basic ${basicSecret} claim HONOR26`,
      permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/basic/codes/",
      publishedAt: "2026-11-23T10:01:00Z",
    };
    const longBearerPost = {
      id: "t3_long_bearer",
      itemKind: "post" as const,
      title: "Promo code CROP26",
      body: `Authorization: Bearer ${"X".repeat(120)} claim CROP26`,
      permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/crop/codes/",
      publishedAt: "2026-11-23T10:02:00Z",
    };

    const posts = [bearerPost, basicPost, longBearerPost];
    const legacy = extractRedditPromoCandidates(posts);
    const safe = extractRedditSafeCodeRecords(posts, {
      source: "reddit-api",
      seenAt: "2026-11-23T12:00:00.000Z",
    });

    assert.deepEqual(
      legacy.candidates.map((candidate) => candidate.code).sort(),
      ["CROP26", "FRESH26", "HONOR26"],
    );
    assert.deepEqual(
      safe.records.map((record) => record.code).sort(),
      ["CROP26", "FRESH26", "HONOR26"],
    );
    for (const candidate of legacy.candidates) {
      assert.doesNotMatch(candidate.evidenceSnippet ?? "", new RegExp(bearerSecret));
      assert.doesNotMatch(candidate.evidenceSnippet ?? "", new RegExp(basicSecret));
      assert.doesNotMatch(candidate.evidenceSnippet ?? "", /X{20}/);
    }
    for (const record of safe.records) {
      assert.doesNotMatch(record.evidenceSnippet ?? "", new RegExp(bearerSecret));
      assert.doesNotMatch(record.evidenceSnippet ?? "", new RegExp(basicSecret));
      assert.doesNotMatch(record.evidenceSnippet ?? "", /X{20}/);
    }
  });

  it("rejects t1 comments with missing or non-string body while allowing empty-string comment bodies", () => {
    const page = parseRedditListingPage({
      kind: "Listing",
      data: {
        after: null,
        children: [
          {
            kind: "t1",
            data: {
              name: "t1_missing_body",
              permalink: "/r/startrekfleetcommand/comments/1/a/",
              created_utc: 1763890000,
            },
          },
          {
            kind: "t1",
            data: {
              name: "t1_nonstring_body",
              body: 12345,
              permalink: "/r/startrekfleetcommand/comments/1/b/",
              created_utc: 1763890001,
            },
          },
          {
            kind: "t1",
            data: {
              name: "t1_empty_body",
              body: "",
              permalink: "/r/startrekfleetcommand/comments/1/c/",
              created_utc: 1763890002,
            },
          },
        ],
      },
    });

    assert.equal(page.rawEntries, 3);
    assert.equal(page.rejectedEntries, 2);
    assert.deepEqual(
      page.posts.map((p) => p.id),
      ["t1_empty_body"],
    );
  });

  it("rejects invalid listing shapes, unsafe permalinks, and title-only evidence", () => {
    assert.throws(() => parseRedditListingPage(null), /JSON object/);
    assert.throws(() => parseRedditListingPage("nope"), /JSON object/);
    assert.throws(() => parseRedditListingPage({ data: null }), /missing `data`/);
    assert.throws(() => parseRedditListingPage({ data: { children: "nope" } }), /data\.children/);

    const rejectedChildren = parseRedditListingPage({
      data: {
        children: [
          null,
          1,
          { kind: "t3" },
          { kind: "t3", data: null },
          {
            kind: "t3",
            data: {
              id: "numeric-title",
              title: 42,
              selftext: "promo code ignored",
              permalink: "/r/startrekfleetcommand/comments/numeric/title/",
              created_utc: 1763890000,
            },
          },
        ],
      },
    });
    assert.equal(rejectedChildren.rawEntries, 5);
    assert.equal(rejectedChildren.rejectedEntries, 5);
    assert.deepEqual(rejectedChildren.posts, []);

    const badLinks = parseRedditAtomFeedDetailed(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>t3_badurl</id>
    <title>Promo code BADURL1</title>
    <link href="https://[" />
    <updated>2026-11-23T10:00:00Z</updated>
    <content type="html">Claim BADURL1</content>
  </entry>
  <entry>
    <id>t3_userinfo</id>
    <title>Promo code USERINF1</title>
    <link href="https://user:pass@www.reddit.com/r/startrekfleetcommand/comments/user/code/" />
    <updated>2026-11-23T10:01:00Z</updated>
    <content type="html">Claim USERINF1</content>
  </entry>
  <entry>
    <id>t3_port</id>
    <title>Promo code PORTCODE1</title>
    <link href="https://www.reddit.com:8443/r/startrekfleetcommand/comments/port/code/" />
    <updated>2026-11-23T10:02:00Z</updated>
    <content type="html">Claim PORTCODE1</content>
  </entry>
</feed>`);
    assert.equal(badLinks.rawEntries, 3);
    assert.equal(badLinks.rejectedEntries, 3);

    const titleOnly = {
      id: "t3_titleonly",
      itemKind: "post" as const,
      title: "Promo code TITLE26",
      body: "",
      permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/title/code/",
      publishedAt: "2026-11-23T10:00:00Z",
    };
    const legacy = extractRedditPromoCandidates([titleOnly]);
    assert.equal(legacy.candidates[0]?.code, "TITLE26");
    assert.match(legacy.candidates[0]?.evidenceSnippet ?? "", /TITLE26/);

    const safe = extractRedditSafeCodeRecords(
      [
        {
          id: "t3_blank",
          itemKind: "post",
          title: "   ",
          body: "  ",
          permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/blank/empty/",
          publishedAt: "2026-11-23T09:00:00Z",
        },
        {
          id: "t3_raid",
          itemKind: "post",
          title: "Promo codes @everyone",
          body: "Call 555-867-5309 about code RAID26",
          permalink: "https://www.reddit.com/r/startrekfleetcommand/comments/raid/code/",
          publishedAt: "2026-11-23T10:00:00Z",
        },
      ],
      { source: "reddit-rss", seenAt: "2026-11-23T12:00:00.000Z" },
    );
    assert.equal(safe.postsScanned, 2);
    assert.equal(safe.droppedModeration, 1);
    assert.deepEqual(safe.records, []);
  });
});
