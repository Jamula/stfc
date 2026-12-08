import { CORE_CODE_REGEX, extractCodesFromMessage } from "./extractor.ts";
import { isExcludedByModeration } from "./moderation.ts";
import {
  createReportedPromoCodeRecord,
  extractOpsEligibility,
  mergeSafePromoCodeRecords,
  sanitizeEvidenceSnippet,
  type OpsEligibility,
  type PromoDiscoverySource,
  type SafePromoCodeRecord,
} from "../promo/safeCodeRecord.ts";
import { redactString } from "../lib/redact.ts";

export interface RedditPostItem {
  id: string;
  title: string;
  body: string;
  permalink: string;
  publishedAt: string;
  author?: string;
  itemKind?: "post" | "comment";
}

export interface RedditListingPage {
  posts: RedditPostItem[];
  after: string | null;
  rawEntries: number;
  rejectedEntries: number;
}

export interface RedditAtomFeedParseResult {
  posts: RedditPostItem[];
  rawEntries: number;
  rejectedEntries: number;
}

export interface RedditCodeCandidate {
  code: string;
  matchedText: string;
  extractionConfidence: number;
  postId: string;
  postTitle: string;
  permalink: string;
  publishedAt: string;
  author?: string;
  reportedOpsEligibility: OpsEligibility;
  evidenceSnippet?: string;
}

export interface RedditDiscoveryResult {
  postsScanned: number;
  droppedModeration: number;
  candidates: RedditCodeCandidate[];
}

const TRUSTED_REDDIT_HOSTS = new Set(["reddit.com", "www.reddit.com", "old.reddit.com"]);
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007F]/;
const ENTRY_RE = /<entry\b[^>]*>([\s\S]*?)<\/entry\s*>/gi;
const LINK_HREF_RE = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i;

function stripXmlCommentsAndCdata(input: string): string {
  let output = "";
  let i = 0;
  while (i < input.length) {
    if (input.startsWith("<![CDATA[", i)) {
      const end = input.indexOf("]]>", i + 9);
      if (end === -1) return output;
      output += input.slice(i + 9, end).replace(/</g, "&lt;").replace(/>/g, "&gt;");
      i = end + 3;
      continue;
    }
    if (input.startsWith("<!--", i)) {
      const end = input.indexOf("-->", i + 4);
      if (end === -1) return output;
      i = end + 3;
      continue;
    }
    output += input[i];
    i += 1;
  }
  return output;
}

function isValidCodePoint(cp: number): boolean {
  return Number.isInteger(cp) && cp >= 1 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return isValidCodePoint(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return isValidCodePoint(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&amp;/g, "&");
}

function stripHtmlTags(html: string): string {
  const withoutTags = html
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, " ```fenced``` ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutTags)
    .replace(/[ \t]+/g, " ")
    .trim();
}

function readRawXmlTag(block: string, tagName: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, "i");
  const match = re.exec(block);
  if (!match?.[1]) return "";
  return match[1].trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1").trim();
}

function readXmlTag(block: string, tagName: string): string {
  const raw = readRawXmlTag(block, tagName);
  return raw ? decodeHtmlEntities(raw).trim() : "";
}

function hasXmlTag(block: string, tagName: string): boolean {
  let scan = "";
  let i = 0;
  while (i < block.length) {
    if (block.startsWith("<![CDATA[", i)) {
      const end = block.indexOf("]]>", i + 9);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (block.startsWith("<!--", i)) {
      const end = block.indexOf("-->", i + 4);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    scan += block[i];
    i += 1;
  }

  const selfClosing = new RegExp(`<${tagName}\\b[^>]*/\\s*>`, "i");
  const completePair = new RegExp(
    `<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}\\s*>`,
    "i",
  );
  return selfClosing.test(scan) || completePair.test(scan);
}

function normalizeRedditPermalink(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.startsWith("//")) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = trimmed.startsWith("/")
      ? new URL(trimmed, "https://www.reddit.com")
      : new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    !TRUSTED_REDDIT_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return undefined;
  }
  return parsed.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function normalizeTimestamp(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw * 1000).toISOString();
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return undefined;
}

/**
 * Parse a Reddit Atom/RSS XML feed (e.g. `/r/startrekfleetcommand/new/.rss`)
 * into normalized post records plus raw/rejected entry counts so callers can
 * detect unreadable or malformed entries rather than reporting a clean zero.
 */
export function parseRedditAtomFeedDetailed(xml: string): RedditAtomFeedParseResult {
  const posts: RedditPostItem[] = [];
  let rawEntries = 0;
  let rejectedEntries = 0;

  for (const match of stripXmlCommentsAndCdata(xml).matchAll(ENTRY_RE)) {
    rawEntries += 1;
    const block = match[1] ?? "";
    const id = readXmlTag(block, "id");
    const isComment = id.startsWith("t1_");
    const rawTitle = readXmlTag(block, "title");
    const title = isComment ? "Reddit comment" : rawTitle;
    const contentRaw = readXmlTag(block, "content") || readXmlTag(block, "summary");
    const body = stripHtmlTags(contentRaw);
    const updatedRaw = readXmlTag(block, "updated") || readXmlTag(block, "published");
    const publishedAt = normalizeTimestamp(updatedRaw);
    const linkMatch = LINK_HREF_RE.exec(block);
    const permalink = normalizeRedditPermalink(decodeHtmlEntities(linkMatch?.[1] ?? ""));
    const authorRawBlock = readRawXmlTag(block, "author");
    const authorName = readXmlTag(authorRawBlock, "name") || undefined;

    const hasCommentBodyElement =
      !isComment || hasXmlTag(block, "content") || hasXmlTag(block, "summary");
    if (!id || !rawTitle || !permalink || !publishedAt || !hasCommentBodyElement) {
      rejectedEntries += 1;
      continue;
    }
    posts.push({
      id,
      title,
      body,
      permalink,
      publishedAt,
      ...(authorName ? { author: authorName } : {}),
      itemKind: isComment ? "comment" : "post",
    });
  }
  return { posts, rawEntries, rejectedEntries };
}

/**
 * Parse a Reddit Atom/RSS XML feed (e.g. `/r/startrekfleetcommand/new/.rss`)
 * into normalized post records with verified reddit.com permalinks.
 */
export function parseRedditAtomFeed(xml: string): RedditPostItem[] {
  return parseRedditAtomFeedDetailed(xml).posts;
}

/**
 * Parse an authenticated Reddit OAuth Data API listing JSON payload
 * (`https://oauth.reddit.com/r/<subreddit>/new.json` or `/comments.json`),
 * returning normalized post/comment items, the `after` cursor, and raw/rejected
 * entry counts for fail-closed coverage accounting.
 */
export function parseRedditListingPage(payload: unknown): RedditListingPage {
  if (!payload || typeof payload !== "object") {
    throw new Error("Reddit listing payload must be a JSON object.");
  }
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== "object") {
    throw new Error("Reddit listing payload is missing `data`.");
  }
  const children = (data as { children?: unknown }).children;
  if (!Array.isArray(children)) {
    throw new Error("Reddit listing `data.children` must be an array.");
  }
  const rawAfter = (data as { after?: unknown }).after;
  let after: string | null;
  if (rawAfter === undefined || rawAfter === null) {
    after = null;
  } else if (typeof rawAfter === "string" && rawAfter.trim().length > 0) {
    after = rawAfter.trim();
  } else {
    throw new Error("Reddit listing `data.after` must be a non-empty string or null.");
  }

  const posts: RedditPostItem[] = [];
  const rawEntries = children.length;
  let rejectedEntries = 0;

  for (const child of children) {
    if (!child || typeof child !== "object") {
      rejectedEntries += 1;
      continue;
    }
    const childKind = (child as { kind?: unknown }).kind;
    const item = (child as { data?: Record<string, unknown> }).data;
    if (!item || typeof item !== "object") {
      rejectedEntries += 1;
      continue;
    }

    const id = typeof item.name === "string" && item.name ? item.name : typeof item.id === "string" ? item.id : "";
    const isComment = childKind === "t1" || id.startsWith("t1_");
    // Keep parent submission `link_title` out of comment content so a fresh
    // comment on an old promo thread never re-reports the parent's stale code.
    const title = isComment
      ? "Reddit comment"
      : typeof item.title === "string"
        ? item.title.trim()
        : "";
    const hasValidCommentBody = !isComment || typeof item.body === "string";
    const body = isComment
      ? typeof item.body === "string"
        ? item.body.trim()
        : ""
      : typeof item.selftext === "string"
        ? item.selftext.trim()
        : "";
    const permalink =
      (typeof item.permalink === "string"
        ? normalizeRedditPermalink(item.permalink)
        : undefined) ??
      (typeof item.url === "string" ? normalizeRedditPermalink(item.url) : undefined);
    const publishedAt = normalizeTimestamp(item.created_utc);
    const author =
      typeof item.author === "string" && item.author !== "[deleted]" && item.author !== "[removed]"
        ? item.author
        : undefined;

    if (!id || !title || !permalink || !publishedAt || !hasValidCommentBody) {
      rejectedEntries += 1;
      continue;
    }
    posts.push({
      id,
      title,
      body,
      permalink,
      publishedAt,
      ...(author ? { author } : {}),
      itemKind: isComment ? "comment" : "post",
    });
  }
  return { posts, after, rawEntries, rejectedEntries };
}

/**
 * Parse an authenticated Reddit OAuth Data API listing JSON payload
 * (`https://oauth.reddit.com/r/<subreddit>/new.json`).
 */
export function parseRedditListingJson(payload: unknown): RedditPostItem[] {
  return parseRedditListingPage(payload).posts;
}

const PROMO_POST_HINT_RE = /\b(code|codes|promo|redeem|gift|webstore|web\s+store|free)\b/i;
const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\uFEFF]/g;
const FENCED_BLOCK_RE = /```[\s\S]*?```/g;
const SPOILER_RE = /\|\|([^|]+?)\|\|/g;
const BOLD_RE = /\*\*([^*]+?)\*\*/g;
const ITAL_STAR_RE = /\*([^*]+?)\*/g;
const BOLD_UNDER_RE = /__([^_]+?)__/g;
const ITAL_UNDER_RE = /_([^_]+?)_/g;
const TOKEN_SPLIT_RE = /[^A-Za-z0-9]+/;

const REDDIT_HEADER_STOPLIST = new Set<string>([
  "CODES",
  "PROMO",
  "REDEEM",
  "WEBSTORE",
  "STORE",
  "GIFT",
  "GIFTS",
  "FREE",
  "CLAIM",
  "PSA",
  "EDIT",
  "UPDATE",
  "OPS",
  "AUTHORIZATION",
  "BEARER",
  "BASIC",
  "BOT",
  "REDACTED",
  "REDACTED-JWT",
]);

function collectUppercaseTokens(normalizedText: string): Set<string> {
  const body = normalizedText
    .replace(FENCED_BLOCK_RE, " ")
    .replace(SPOILER_RE, "$1")
    .replace(BOLD_RE, "$1")
    .replace(BOLD_UNDER_RE, "$1")
    .replace(ITAL_STAR_RE, "$1")
    .replace(ITAL_UNDER_RE, "$1");
  const out = new Set<string>();
  for (const token of body.split(TOKEN_SPLIT_RE)) {
    if (CORE_CODE_REGEX.test(token)) {
      out.add(token);
    }
  }
  return out;
}

function comparePublishedAt(a: RedditPostItem, b: RedditPostItem): number {
  const diff = Date.parse(a.publishedAt) - Date.parse(b.publishedAt);
  if (Number.isFinite(diff) && diff !== 0) {
    return diff < 0 ? -1 : 1;
  }
  return a.publishedAt.localeCompare(b.publishedAt);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function segmentMentionsCode(segment: string, code: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(code)}(?![A-Za-z0-9])`, "i");
  return re.test(segment);
}

/**
 * Associate stated Ops eligibility with a specific candidate code. When a post
 * reports multiple codes, only apply restrictions found in clause(s) that
 * uniquely reference this code (not any other extracted code); otherwise return
 * `{ status: "unknown", summary: "unknown" }`.
 */
function extractOpsEligibilityForCode(
  text: string,
  code: string,
  allCodesInPost: readonly string[],
): OpsEligibility {
  if (allCodesInPost.length <= 1) {
    return extractOpsEligibility(text);
  }

  const otherCodes = allCodesInPost.filter((c) => c !== code);
  const segments = text
    .split(/(?:\r?\n|[;|•])+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const exclusiveSegments = segments.filter(
    (seg) =>
      segmentMentionsCode(seg, code) &&
      !otherCodes.some((other) => segmentMentionsCode(seg, other)),
  );

  if (exclusiveSegments.length === 0) {
    return { status: "unknown", summary: "unknown" };
  }

  return extractOpsEligibility(exclusiveSegments.join("\n"));
}

function preparePostContent(post: RedditPostItem): {
  combined: string;
  channelLabel: string;
} {
  const isComment = post.itemKind === "comment" || post.id.startsWith("t1_");
  const cleanTitle = redactString(post.title.replace(ZERO_WIDTH_RE, ""));
  const cleanBody = redactString(post.body.replace(ZERO_WIDTH_RE, ""));
  // Comments use only their own body so parent thread titles cannot bleed into
  // comment-dated candidate extraction or evidence snippets.
  const combined = isComment ? cleanBody.trim() : `${cleanTitle}\n${cleanBody}`.trim();
  const channelLabel =
    !isComment && PROMO_POST_HINT_RE.test(cleanTitle) ? "reddit-promo-codes" : "reddit-stfc";
  return {
    combined,
    channelLabel,
  };
}

function candidateEvidenceSnippet(post: RedditPostItem, code: string): string | undefined {
  const isComment = post.itemKind === "comment" || post.id.startsWith("t1_");
  const cleanTitle = redactString(post.title.replace(ZERO_WIDTH_RE, ""));
  const cleanBody = redactString(post.body.replace(ZERO_WIDTH_RE, ""));
  const source = isComment
    ? cleanBody
    : cleanBody
      ? `${cleanTitle} — ${cleanBody}`
      : cleanTitle;
  const clauses = source
    .split(/(?:\r?\n|[;|•]|\.(?:\s+|$))/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  const supportingClause =
    clauses.find((clause) => segmentMentionsCode(clause, code)) ?? source;
  const codeMatch = new RegExp(
    `(?<![A-Za-z0-9])${escapeRegExp(code)}(?![A-Za-z0-9])`,
    "i",
  ).exec(supportingClause);
  if (!codeMatch) return sanitizeEvidenceSnippet(supportingClause);

  const codeIndex = codeMatch.index;
  const start = Math.max(0, codeIndex - 64);
  const end = Math.min(supportingClause.length, start + 160);
  return sanitizeEvidenceSnippet(supportingClause.slice(start, end));
}

/**
 * Extract reviewable promo-code candidates from normalized Reddit posts.
 *
 * Precision guardrails:
 *  - Strips zero-width characters before applying the shared moderation filter.
 *  - Only extracts from posts whose title or body explicitly references promo
 *    codes / webstore redemption so routine ship/officer acronyms in general
 *    gameplay threads are not surfaced as false-positive candidates.
 *  - Requires at least one non-fenced ALL-CAPS occurrence of the candidate code
 *    in the post (even if an earlier lowercase mention appeared first) and
 *    excludes promo-announcement header words (`PSA`, `PROMO`, `WEBSTORE`, etc.).
 *  - Collapses duplicate codes across posts while retaining the earliest post
 *    provenance (`permalink` + `publishedAt`). Does NOT trigger auto-redemption.
 */
export function extractRedditPromoCandidates(posts: readonly RedditPostItem[]): RedditDiscoveryResult {
  const ordered = [...posts].sort(comparePublishedAt);
  const byCode = new Map<string, RedditCodeCandidate>();
  let droppedModeration = 0;

  for (const post of ordered) {
    const { combined, channelLabel } = preparePostContent(post);
    if (!combined) continue;
    if (isExcludedByModeration(combined, { channelLabel: "reddit-stfc" })) {
      droppedModeration += 1;
      continue;
    }
    if (!PROMO_POST_HINT_RE.test(combined)) {
      continue;
    }

    const uppercaseTokens = collectUppercaseTokens(combined);
    const validCandidates = extractCodesFromMessage(combined, { channelLabel }).filter(
      (candidate) =>
        uppercaseTokens.has(candidate.value) && !REDDIT_HEADER_STOPLIST.has(candidate.value),
    );
    const allCodesInPost = validCandidates.map((c) => c.value);

    for (const candidate of validCandidates) {
      if (byCode.has(candidate.value)) continue;
      const reportedOpsEligibility = extractOpsEligibilityForCode(
        combined,
        candidate.value,
        allCodesInPost,
      );
      const evidenceSnippet = candidateEvidenceSnippet(post, candidate.value);
      byCode.set(candidate.value, {
        code: candidate.value,
        matchedText: candidate.value,
        extractionConfidence: candidate.extractionConfidence,
        postId: post.id,
        postTitle: post.title,
        permalink: post.permalink,
        publishedAt: post.publishedAt,
        ...(post.author ? { author: post.author } : {}),
        reportedOpsEligibility,
        ...(evidenceSnippet ? { evidenceSnippet } : {}),
      });
    }
  }

  return {
    postsScanned: posts.length,
    droppedModeration,
    candidates: [...byCode.values()],
  };
}

export interface RedditSafeRecordExtractionResult {
  postsScanned: number;
  droppedModeration: number;
  records: SafePromoCodeRecord[];
}

/**
 * Extract common `SafePromoCodeRecord` candidates from Reddit posts/comments,
 * preserving multi-post provenance and Ops eligibility across sightings.
 * Every extracted candidate starts as `redemptionStatus: "reported"`.
 */
export function extractRedditSafeCodeRecords(
  posts: readonly RedditPostItem[],
  opts: {
    source: Extract<PromoDiscoverySource, "reddit-rss" | "reddit-api">;
    seenAt: string;
  },
): RedditSafeRecordExtractionResult {
  const ordered = [...posts].sort(comparePublishedAt);
  const rawRecords: SafePromoCodeRecord[] = [];
  let droppedModeration = 0;

  for (const post of ordered) {
    const { combined, channelLabel } = preparePostContent(post);
    if (!combined) continue;
    if (isExcludedByModeration(combined, { channelLabel: "reddit-stfc" })) {
      droppedModeration += 1;
      continue;
    }
    if (!PROMO_POST_HINT_RE.test(combined)) {
      continue;
    }

    const uppercaseTokens = collectUppercaseTokens(combined);
    const validCandidates = extractCodesFromMessage(combined, { channelLabel }).filter(
      (candidate) =>
        uppercaseTokens.has(candidate.value) && !REDDIT_HEADER_STOPLIST.has(candidate.value),
    );
    const allCodesInPost = validCandidates.map((c) => c.value);

    for (const candidate of validCandidates) {
      const reportedOpsEligibility = extractOpsEligibilityForCode(
        combined,
        candidate.value,
        allCodesInPost,
      );
      const evidenceSnippet = candidateEvidenceSnippet(post, candidate.value);
      rawRecords.push(
        createReportedPromoCodeRecord({
          code: candidate.value,
          source: opts.source,
          sourcePermalink: post.permalink,
          sourceTimestamp: post.publishedAt,
          seenAt: opts.seenAt,
          reportedOpsEligibility,
          ...(evidenceSnippet ? { evidenceSnippet } : {}),
          postId: post.id,
        }),
      );
    }
  }

  return {
    postsScanned: posts.length,
    droppedModeration,
    records: mergeSafePromoCodeRecords(rawRecords),
  };
}
