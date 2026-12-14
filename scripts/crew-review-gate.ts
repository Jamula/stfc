import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_V15_REVIEWERS = ["Data"] as const;

export const REVIEWER_LOGIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  Data: [],
};

const SHARED_REVIEWER_AUTHORS = new Set(["cyrusjamula", "copilot", "chatgpt-codex-connector"]);

export interface ReviewComment {
  author?: { login?: string | null } | null;
  body?: string | null;
  state?: string | null;
  commit?: { oid?: string | null } | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  submittedAt?: string | null;
}

export interface PullRequestReviewGateInput {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  mergedAt?: string | null;
  headRefOid?: string | null;
  comments?: readonly ReviewComment[] | null;
  reviews?: readonly ReviewComment[] | null;
}

export interface ReviewerVerdict {
  reviewer: string;
  approved: boolean;
  evidence?: string;
}

export interface PullRequestGateVerdict {
  number: number;
  title: string;
  state: string;
  ready: boolean;
  reasons: string[];
  reviewerVerdicts: readonly ReviewerVerdict[];
}

export interface ReviewGateResult {
  ready: boolean;
  pullRequests: readonly PullRequestGateVerdict[];
}

export type LocalAcceptanceStatus = "PASS" | "BLOCKED";

export interface LocalAcceptanceEvidence {
  pocEvidenceAvailable: boolean;
  hasR2SourceContract: boolean;
  hasNoCdnBinarySourceContract: boolean;
  hasHumanReviewContract: boolean;
  hasRosterDiffImplementation: boolean;
  hasLocalRosterImportImplementation: boolean;
  hasScreenshotPrivacyGuard: boolean;
  hasOcrPipeline: boolean;
  hasR2AccessImplementation: boolean;
  hasRosterSyncWorkflow: boolean;
  hasPrAutomation: boolean;
  hasReviewGate: boolean;
}

export interface LocalAcceptanceItem {
  gate: string;
  status: LocalAcceptanceStatus;
  evidence: string;
}

export interface LocalAcceptanceResult {
  ready: boolean;
  items: readonly LocalAcceptanceItem[];
}

function isValidRfc3339Timestamp(value: string | null | undefined): value is string {
  if (!value) return false;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[8];
  if (!offset) return false;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  if (offset !== "Z") {
    const offsetMatch = /^([+-])(\d{2}):(\d{2})$/u.exec(offset);
    if (!offsetMatch) return false;
    const offsetHour = Number(offsetMatch[2]);
    const offsetMinute = Number(offsetMatch[3]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

type ReviewVerdict = "APPROVED" | "CHANGES_REQUESTED";

interface ReviewerEvent {
  timestamp: number;
  revision: string;
  verdict: ReviewVerdict;
  evidence: string;
}

function firstNonEmptyLine(body: string): string {
  return body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
}

function eventTimestamp(comment: ReviewComment): number {
  const candidate =
    comment.updatedAt ??
    comment.submittedAt ??
    comment.createdAt ??
    null;
  if (!candidate || !isValidRfc3339Timestamp(candidate)) return -1;
  return Date.parse(candidate);
}

function isFullGitOid(value: string | null | undefined): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

function reviewText(body: string): string {
  const visibleLines: string[] = [];
  let fence: { delimiter: "`" | "~"; length: number } | undefined;
  const withoutHtmlComments = body.replace(/<!--[\s\S]*?(?:-->|$)/gu, "");
  for (const line of withoutHtmlComments.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    const markerText = marker?.[1];
    const markerTrailing = marker?.[2] ?? "";
    if (fence !== undefined) {
      if (
        markerText &&
        (markerText.startsWith("`") ? "`" : "~") === fence.delimiter &&
        markerText.length >= fence.length &&
        /^[ \t]*$/u.test(markerTrailing)
      ) {
        fence = undefined;
      }
      continue;
    }
    if (markerText) {
      fence = {
        delimiter: markerText.startsWith("`") ? "`" : "~",
        length: markerText.length,
      };
      continue;
    }
    visibleLines.push(line);
  }
  return visibleLines.join("\n");
}

function reviewedRevision(comment: ReviewComment): string | undefined {
  const isFormalReview = comment.state !== undefined && comment.state !== null;
  if (isFormalReview) {
    return isFullGitOid(comment.commit?.oid)
      ? comment.commit.oid.toLowerCase()
      : undefined;
  }
  if (isFullGitOid(comment.commit?.oid)) {
    return comment.commit.oid.toLowerCase();
  }
  const match =
    /^ {0,3}Reviewed revision:\s*`((?:[0-9a-f]{40}|[0-9a-f]{64}))`\s*$/imu.exec(
      reviewText(comment.body ?? ""),
    );
  return match?.[1]?.toLowerCase();
}

function hasAffirmativeDataAttribution(body: string): boolean {
  return reviewText(body).split(/\r?\n/u).some((line) => (
    /^ {0,3}(?:Data independently reviewed (?:this|the) PR|Data approved (?:this|the) PR|Reviewed by Data)[.!]?\s*$/iu
      .test(line)
  ));
}

function hasBlockingDataAttribution(body: string): boolean {
  const text = reviewText(body);
  if (hasAffirmativeDataAttribution(text)) return true;
  return text.split(/\r?\n/u).some((line) => {
    const normalized = line.trim();
    return (
      /^Data found a blocker\b.*$/iu.test(normalized) ||
      /^Data (?:requested changes|cannot approve|can not approve|did not approve)\b.*$/iu.test(normalized) ||
      /^Data:\s+\S/u.test(normalized) ||
      /^Reviewed by Data\b.*$/iu.test(normalized) ||
      /^Changes requested by Data\b.*$/iu.test(normalized)
    );
  });
}

function messageAttributesReviewer(comment: ReviewComment, reviewer: string): boolean {
  const login = comment.author?.login?.trim().toLowerCase();
  if (!login) return false;

  const aliases = (REVIEWER_LOGIN_ALIASES[reviewer] ?? []).map((alias) => alias.toLowerCase());
  if (aliases.includes(login) && !SHARED_REVIEWER_AUTHORS.has(login)) {
    return true;
  }

  const body = reviewText(comment.body ?? "");
  if (!SHARED_REVIEWER_AUTHORS.has(login)) return false;
  if (reviewer !== "Data") return false;

  const state = comment.state?.trim().toUpperCase();
  const blockingVerdict =
    state === "CHANGES_REQUESTED" ||
    state === "DISMISSED" ||
    firstNonEmptyLine(body) === "**CHANGES_REQUESTED**";
  return blockingVerdict
    ? hasBlockingDataAttribution(body)
    : hasAffirmativeDataAttribution(body);
}

function reviewerEvent(
  comment: ReviewComment,
  reviewer: string,
  headRefOid: string,
): ReviewerEvent | undefined {
  if (!messageAttributesReviewer(comment, reviewer)) return undefined;

  const timestamp = eventTimestamp(comment);
  if (timestamp < 0) return undefined;

  const body = reviewText(comment.body ?? "");
  const header = firstNonEmptyLine(body);
  const state = comment.state?.trim().toUpperCase();
  const blockingVerdict =
    state === "CHANGES_REQUESTED" ||
    state === "DISMISSED" ||
    header === "**CHANGES_REQUESTED**";
  const revision = blockingVerdict ? headRefOid : reviewedRevision(comment);
  if (revision !== headRefOid) return undefined;

  if (state === "CHANGES_REQUESTED" || state === "DISMISSED") {
    return {
      timestamp,
      revision,
      verdict: "CHANGES_REQUESTED",
      evidence: state === "DISMISSED" ? "DISMISSED review" : "**CHANGES_REQUESTED**",
    };
  }

  if (header === "**CHANGES_REQUESTED**") {
    return {
      timestamp,
      revision,
      verdict: "CHANGES_REQUESTED",
      evidence: "**CHANGES_REQUESTED**",
    };
  }
  if (header === "**APPROVE**" && (!state || state === "APPROVED")) {
    return {
      timestamp,
      revision,
      verdict: "APPROVED",
      evidence: "**APPROVE**",
    };
  }
  return undefined;
}

function latestReviewerEvent(
  comments: readonly ReviewComment[],
  reviews: readonly ReviewComment[],
  reviewer: string,
  headRefOid: string,
): ReviewerEvent | undefined {
  return [...comments, ...reviews]
    .map((comment) => reviewerEvent(comment, reviewer, headRefOid))
    .filter((event): event is ReviewerEvent => event !== undefined)
    .sort((left, right) => {
      const timestampDifference = right.timestamp - left.timestamp;
      if (timestampDifference !== 0) return timestampDifference;
      if (left.verdict === "CHANGES_REQUESTED" && right.verdict !== "CHANGES_REQUESTED") return -1;
      if (right.verdict === "CHANGES_REQUESTED" && left.verdict !== "CHANGES_REQUESTED") return 1;
      return 0;
    })[0];
}

export function evaluatePullRequestReviewGate(
  pullRequest: PullRequestReviewGateInput,
  requiredReviewers: readonly string[] = REQUIRED_V15_REVIEWERS,
  allowPreMerge = false,
): PullRequestGateVerdict {
  const reasons: string[] = [];
  if (pullRequest.isDraft) {
    reasons.push("pull request is still a draft");
  }
  const mergedAtValid = isValidRfc3339Timestamp(pullRequest.mergedAt);
  const state = pullRequest.state.toUpperCase();
  if (state === "OPEN") {
    if (!allowPreMerge) {
      reasons.push("pull request is OPEN; issue #90 acceptance requires MERGED");
    }
    if (pullRequest.mergedAt !== null && pullRequest.mergedAt !== undefined) {
      reasons.push("open pull request has conflicting mergedAt metadata");
    }
  } else if (state === "MERGED") {
    if (!mergedAtValid) {
      reasons.push("merged pull request has missing or invalid mergedAt metadata");
    }
  } else {
    reasons.push(`pull request state is ${state}, not OPEN or MERGED`);
  }

  const comments = pullRequest.comments ?? [];
  const reviews = pullRequest.reviews ?? [];
  const headRefOid = isFullGitOid(pullRequest.headRefOid)
    ? pullRequest.headRefOid.toLowerCase()
    : undefined;
  if (!headRefOid) {
    reasons.push("pull request has missing or invalid headRefOid revision metadata");
  }
  const reviewerVerdicts = requiredReviewers.map((reviewer) => {
    const latest = headRefOid
      ? latestReviewerEvent(comments, reviews, reviewer, headRefOid)
      : undefined;
    const approved = latest?.verdict === "APPROVED";
    if (!approved) {
      if (latest?.verdict === "CHANGES_REQUESTED") {
        reasons.push(`latest verdict for ${reviewer} is **CHANGES_REQUESTED**`);
      } else {
        reasons.push(
          `missing **APPROVE** header from ${reviewer} for PR head revision ${headRefOid ?? "(unknown)"}`,
        );
      }
    }
    return {
      reviewer,
      approved,
      ...(approved && latest
        ? { evidence: `${latest.evidence} at revision ${latest.revision}` }
        : {}),
    };
  });

  return {
    number: pullRequest.number,
    title: pullRequest.title,
    state: pullRequest.state.toUpperCase(),
    ready: reasons.length === 0,
    reasons,
    reviewerVerdicts,
  };
}

export function evaluateReviewGate(
  pullRequests: readonly PullRequestReviewGateInput[],
  requiredReviewers: readonly string[] = REQUIRED_V15_REVIEWERS,
  allowPreMerge = false,
): ReviewGateResult {
  const verdicts = pullRequests.map((pullRequest) =>
    evaluatePullRequestReviewGate(pullRequest, requiredReviewers, allowPreMerge),
  );
  return {
    ready: pullRequests.length > 0 && verdicts.every((verdict) => verdict.ready),
    pullRequests: verdicts,
  };
}

export function formatReviewGateReport(result: ReviewGateResult): string {
  const lines = [
    "## v1.5 independent review gate",
    "",
    `**Status:** ${result.ready ? "READY" : "BLOCKED"}`,
    "",
  ];

  if (result.pullRequests.length === 0) {
    lines.push("No linked pull requests were supplied. No merge or roster-sync approval is claimed.");
    lines.push("");
  }

  for (const pullRequest of result.pullRequests) {
    lines.push(`### PR #${pullRequest.number} — ${pullRequest.title}`);
    lines.push("");
    for (const verdict of pullRequest.reviewerVerdicts) {
      lines.push(`- ${verdict.approved ? "PASS" : "BLOCKED"}: ${verdict.reviewer}${verdict.evidence ? ` — ${verdict.evidence}` : ""}`);
    }
    if (pullRequest.reasons.length > 0) {
      for (const reason of pullRequest.reasons) {
        lines.push(`- BLOCKED: ${reason}`);
      }
    } else {
      if (pullRequest.state === "MERGED") {
        lines.push("- PASS: merged and carries all required independent review approvals");
      } else {
        lines.push("- PASS: ready open PR carries all required independent review approvals for pre-merge review");
      }
    }
    lines.push("");
  }

  lines.push("_This report verifies repository-visible GitHub state only. It does not claim live R2 access or live roster sync success._");
  return lines.join("\n");
}

export function evaluateLocalV15Acceptance(
  evidence: LocalAcceptanceEvidence,
): LocalAcceptanceResult {
  const items: LocalAcceptanceItem[] = [
    {
      gate: "Private R2 and capture metadata contract",
      status:
        evidence.hasR2SourceContract &&
        evidence.hasNoCdnBinarySourceContract &&
        evidence.hasHumanReviewContract
          ? "PASS"
          : "BLOCKED",
      evidence:
        evidence.hasR2SourceContract &&
        evidence.hasNoCdnBinarySourceContract &&
        evidence.hasHumanReviewContract
          ? "FR-017/FR-018/FR-019 contract is present and explicitly separates R2 binaries from committed metadata."
          : "Required source-of-truth or human-review contract is missing.",
    },
    {
      gate: "Roster diff and local import",
      status:
        evidence.hasRosterDiffImplementation &&
        evidence.hasLocalRosterImportImplementation
          ? "PASS"
          : "BLOCKED",
      evidence:
        evidence.hasRosterDiffImplementation &&
        evidence.hasLocalRosterImportImplementation
          ? "Diff and spocks.club roster-import implementations plus tests are present."
          : "Deterministic diff or local import implementation/test coverage is missing.",
    },
    {
      gate: "Screenshot privacy guard",
      status: evidence.hasScreenshotPrivacyGuard ? "PASS" : "BLOCKED",
      evidence: evidence.hasScreenshotPrivacyGuard
        ? "Local OCR staging paths are ignored and repository invariants block committed media."
        : "Screenshot privacy ignore rules or invariant tests are missing.",
    },
    {
      gate: "OCR POC real-data evidence",
      status: evidence.pocEvidenceAvailable ? "PASS" : "BLOCKED",
      evidence: evidence.pocEvidenceAvailable
        ? "Real 20-screenshot measurement evidence is available."
        : "No repository-visible 20-real-screenshot measurement table is available; external operator evidence remains the only limitation.",
    },
    {
      gate: "OCR pipeline",
      status: evidence.hasOcrPipeline ? "PASS" : "BLOCKED",
      evidence: evidence.hasOcrPipeline
        ? "The OCR pipeline implementation is present."
        : "src/crew/ocr.ts is absent.",
    },
    {
      gate: "Authorized R2 access",
      status: evidence.hasR2AccessImplementation ? "PASS" : "BLOCKED",
      evidence: evidence.hasR2AccessImplementation
        ? "Authorized R2 access implementation is present."
        : "Authorized R2 access is not implemented or verified in this checkout.",
    },
    {
      gate: "Roster-sync workflow and PR automation",
      status:
        evidence.hasRosterSyncWorkflow && evidence.hasPrAutomation
          ? "PASS"
          : "BLOCKED",
      evidence:
        evidence.hasRosterSyncWorkflow && evidence.hasPrAutomation
          ? "roster-sync.yml and PR-opening automation are present."
          : "roster-sync.yml or PR-opening automation is absent.",
    },
    {
      gate: "Independent review gate",
      status: evidence.hasReviewGate ? "PASS" : "BLOCKED",
      evidence: evidence.hasReviewGate
        ? "The review-gate command and focused tests are registered."
        : "The review-gate command or its focused tests are missing.",
    },
  ];

  return {
    ready: items.every((item) => item.status === "PASS"),
    items,
  };
}

export function formatLocalAcceptanceReport(result: LocalAcceptanceResult): string {
  const lines = [
    "## v1.5 local acceptance matrix",
    "",
    `**Status:** ${result.ready ? "READY" : "BLOCKED"}`,
    "",
    "| Gate | Status | Evidence |",
    "|---|---|---|",
  ];
  for (const item of result.items) {
    lines.push(`| ${item.gate} | ${item.status} | ${item.evidence} |`);
  }
  lines.push(
    "",
    "_This matrix validates repository contracts and implementation presence only. It does not claim live R2 access or a successful end-to-end roster sync._",
  );
  return lines.join("\n");
}

export function inspectLocalV15Acceptance(root: string = process.cwd()): LocalAcceptanceResult {
  const specPath = path.join(root, "specs", "004-crew-optimizer", "spec.md");
  const gitignorePath = path.join(root, ".gitignore");
  const packagePath = path.join(root, "package.json");
  const spec = readFileSync(specPath, "utf8");
  const gitignore = readFileSync(gitignorePath, "utf8");
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as {
    scripts?: Record<string, string>;
  };

  const workflowPath = path.join(root, ".github", "workflows", "roster-sync.yml");
  let workflowText = "";
  if (existsSync(workflowPath)) {
    workflowText = readFileSync(workflowPath, "utf8");
  }
  const rosterSyncPrPath = path.join(root, "src", "crew", "rosterSync.ts");
  const rosterSyncSkillPath = path.join(root, "src", "skills", "rosterSync.ts");
  const rosterSyncPrText = existsSync(rosterSyncPrPath)
    ? readFileSync(rosterSyncPrPath, "utf8")
    : "";
  const rosterSyncSkillText = existsSync(rosterSyncSkillPath)
    ? readFileSync(rosterSyncSkillPath, "utf8")
    : "";

  const evidence: LocalAcceptanceEvidence = {
    pocEvidenceAvailable: false,
    hasR2SourceContract:
      spec.includes("FR-017") &&
      spec.includes("private R2") &&
      spec.includes("authorized R2 access path"),
    hasNoCdnBinarySourceContract:
      spec.includes("Discord CDN") &&
      spec.includes("MUST NOT treat") &&
      spec.includes("FR-017"),
    hasHumanReviewContract:
      spec.includes("FR-019") &&
      spec.includes("MUST NOT auto-merge"),
    hasRosterDiffImplementation:
      existsSync(path.join(root, "src", "crew", "diff.ts")) &&
      existsSync(path.join(root, "tests", "crew", "diff.test.ts")),
    hasLocalRosterImportImplementation:
      existsSync(path.join(root, "src", "crew", "spocksClub.ts")) &&
      existsSync(path.join(root, "tests", "crew", "spocksClub.test.ts")),
    hasScreenshotPrivacyGuard:
      gitignore.includes("data/crew/poc-screenshots/") &&
      gitignore.includes("data/crew/ocr-poc/") &&
      existsSync(path.join(root, "tests", "ci", "coding-style-invariants.test.ts")),
    hasOcrPipeline:
      existsSync(path.join(root, "src", "crew", "ocr.ts")) &&
      existsSync(path.join(root, "tests", "crew", "ocr.test.ts")),
    hasR2AccessImplementation:
      existsSync(path.join(root, "src", "crew", "r2Capture.ts")) &&
      existsSync(path.join(root, "tests", "crew", "r2ImageInput.test.ts")),
    hasRosterSyncWorkflow: existsSync(workflowPath),
    hasPrAutomation:
      workflowText.includes("--open-pr") &&
      rosterSyncPrText.includes('command: "gh"') &&
      rosterSyncPrText.includes('"create"') &&
      rosterSyncSkillText.includes("openRosterSyncDraftPr") &&
      existsSync(path.join(root, "tests", "skills", "rosterSync.test.ts")) &&
      existsSync(path.join(root, "tests", "workflows", "roster-sync-workflow.test.ts")),
    hasReviewGate:
      typeof packageJson.scripts?.["crew:v15-review-gate"] === "string" &&
      existsSync(path.join(root, "tests", "scripts", "crewReviewGate.test.ts")),
  };

  return evaluateLocalV15Acceptance(evidence);
}

export function fetchPullRequestReviewGateInput(
  repo: string,
  pullRequestNumber: number,
): PullRequestReviewGateInput {
  const match = /^([^/]+)\/([^/]+)$/u.exec(repo);
  if (!match) {
    throw new Error(`invalid repository '${repo}'; expected owner/name`);
  }
  const owner = match[1];
  const repository = match[2];
  const fetchConnection = (
    connection: "comments" | "reviews",
    endCursor: string | undefined,
  ): PullRequestReviewGateGraphqlPage => {
    const nodeFields =
      connection === "comments"
        ? "body createdAt updatedAt author { login }"
        : "body submittedAt updatedAt state commit { oid } author { login }";
    const args = [
      "api",
      "graphql",
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repository}`,
      "-F",
      `number=${pullRequestNumber}`,
    ];
    if (endCursor !== undefined) {
      args.push("-f", `endCursor=${endCursor}`);
    }
    args.push(
      "-f",
      "query=" +
        "query($owner:String!,$repo:String!,$number:Int!,$endCursor:String) {" +
        "repository(owner:$owner,name:$repo) {" +
        "pullRequest(number:$number) {" +
        "number title state isDraft mergedAt headRefOid " +
        `${connection}(first:100,after:$endCursor) {` +
        "pageInfo { hasNextPage endCursor } " +
        `nodes { ${nodeFields} }` +
        "}" +
        "}" +
        "}" +
        "}",
    );
    const raw = execFileSync("gh", args, {
      encoding: "utf8",
      env: { ...process.env, GH_PAGER: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parsePullRequestReviewGateGraphqlPage(
      raw,
      connection,
      pullRequestNumber,
    );
  };

  const comments = collectPaginatedReviewGateConnection(
    (endCursor) => fetchConnection("comments", endCursor),
  );
  const reviews = collectPaginatedReviewGateConnection(
    (endCursor) => fetchConnection("reviews", endCursor),
  );
  return mergeReviewGateConnections(comments, reviews);
}

interface PullRequestReviewGateGraphqlPage {
  pullRequest: PullRequestReviewGateInput;
  pageInfo: {
    hasNextPage: boolean;
    endCursor: string | null;
  };
  nodes: readonly ReviewComment[];
}

function parsePullRequestReviewGateGraphqlPage(
  raw: string,
  connection: "comments" | "reviews",
  pullRequestNumber: number,
): PullRequestReviewGateGraphqlPage {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: {
          number?: number;
          title?: string;
          state?: string;
          isDraft?: boolean;
          mergedAt?: string | null;
          headRefOid?: string | null;
          comments?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: ReviewComment[];
          };
          reviews?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: ReviewComment[];
          };
        } | null;
      } | null;
    };
    errors?: unknown[];
  };
  if (parsed.errors?.length) {
    throw new Error(`GitHub GraphQL review fetch failed for PR #${pullRequestNumber}`);
  }
  const pullRequest = parsed.data?.repository?.pullRequest;
  const page = pullRequest?.[connection];
  if (
    !pullRequest ||
    pullRequest.number !== pullRequestNumber ||
    typeof pullRequest.title !== "string" ||
    typeof pullRequest.state !== "string" ||
    typeof pullRequest.isDraft !== "boolean" ||
    !page ||
    typeof page.pageInfo?.hasNextPage !== "boolean" ||
    !Array.isArray(page.nodes)
  ) {
    throw new Error(`GitHub GraphQL returned incomplete ${connection} data for PR #${pullRequestNumber}`);
  }
  return {
    pullRequest: {
      number: pullRequest.number,
      title: pullRequest.title,
      state: pullRequest.state,
      isDraft: pullRequest.isDraft,
      mergedAt: pullRequest.mergedAt,
      headRefOid: pullRequest.headRefOid,
    },
    pageInfo: {
      hasNextPage: page.pageInfo.hasNextPage,
      endCursor: page.pageInfo.endCursor ?? null,
    },
    nodes: page.nodes,
  };
}

export function collectPaginatedReviewGateConnection(
  fetchPage: (endCursor: string | undefined) => PullRequestReviewGateGraphqlPage,
): {
  pullRequest: PullRequestReviewGateInput;
  nodes: readonly ReviewComment[];
} {
  const nodes: ReviewComment[] = [];
  let endCursor: string | undefined;
  let pullRequest: PullRequestReviewGateInput | undefined;
  const seenCursors = new Set<string>();
  while (true) {
    let page: PullRequestReviewGateGraphqlPage;
    try {
      page = fetchPage(endCursor);
    } catch (error: unknown) {
      if (pullRequest) {
        throw createReviewGateTruncationError(pullRequest.number);
      }
      throw error;
    }
    if (pullRequest && !samePullRequestReviewGateMetadata(page.pullRequest, pullRequest)) {
      throw createReviewGateRevisionChangedError(pullRequest.number);
    }
    pullRequest ??= page.pullRequest;
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) {
      return { pullRequest, nodes };
    }
    const nextCursor = page.pageInfo.endCursor;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw createReviewGateTruncationError(pullRequest.number);
    }
    seenCursors.add(nextCursor);
    endCursor = nextCursor;
  }
}

interface PullRequestReviewGateConnection {
  pullRequest: PullRequestReviewGateInput;
  nodes: readonly ReviewComment[];
}

export function mergeReviewGateConnections(
  comments: PullRequestReviewGateConnection,
  reviews: PullRequestReviewGateConnection,
): PullRequestReviewGateInput {
  if (!samePullRequestReviewGateMetadata(comments.pullRequest, reviews.pullRequest)) {
    throw createReviewGateRevisionChangedError(comments.pullRequest.number);
  }
  return {
    number: comments.pullRequest.number,
    title: comments.pullRequest.title,
    state: comments.pullRequest.state,
    isDraft: comments.pullRequest.isDraft,
    mergedAt: comments.pullRequest.mergedAt,
    headRefOid: comments.pullRequest.headRefOid,
    comments: comments.nodes,
    reviews: reviews.nodes,
  };
}

function samePullRequestReviewGateMetadata(
  left: PullRequestReviewGateInput,
  right: PullRequestReviewGateInput,
): boolean {
  return (
    left.number === right.number &&
    left.title === right.title &&
    left.state === right.state &&
    left.isDraft === right.isDraft &&
    left.mergedAt === right.mergedAt &&
    left.headRefOid === right.headRefOid
  );
}

function createReviewGateRevisionChangedError(pullRequestNumber: number): Error {
  return new Error(
    `GitHub review data changed revision or metadata while fetching PR #${pullRequestNumber}; retry the gate`,
  );
}

function createReviewGateTruncationError(pullRequestNumber: number): Error {
  return new Error(`GitHub GraphQL review data is truncated for PR #${pullRequestNumber}`);
}

export function parsePullRequestReviewGateGraphql(
  raw: string,
  pullRequestNumber: number,
): PullRequestReviewGateInput {
  const parsed = JSON.parse(raw) as {
    data?: {
      repository?: {
        pullRequest?: {
          number?: number;
          title?: string;
          state?: string;
          isDraft?: boolean;
          mergedAt?: string | null;
          headRefOid?: string | null;
          comments?: {
            pageInfo?: { hasNextPage?: boolean };
            nodes?: ReviewComment[];
          };
          reviews?: {
            pageInfo?: { hasNextPage?: boolean };
            nodes?: ReviewComment[];
          };
        } | null;
      } | null;
    };
    errors?: unknown[];
  };
  if (parsed.errors?.length) {
    throw new Error(`GitHub GraphQL review fetch failed for PR #${pullRequestNumber}`);
  }
  const pullRequest = parsed.data?.repository?.pullRequest;
  if (
    !pullRequest ||
    pullRequest.number !== pullRequestNumber ||
    typeof pullRequest.title !== "string" ||
    typeof pullRequest.state !== "string" ||
    typeof pullRequest.isDraft !== "boolean"
  ) {
    throw new Error(`GitHub GraphQL returned incomplete metadata for PR #${pullRequestNumber}`);
  }
  if (
    pullRequest.comments?.pageInfo?.hasNextPage === true ||
    pullRequest.reviews?.pageInfo?.hasNextPage === true
  ) {
    throw createReviewGateTruncationError(pullRequestNumber);
  }
  return {
    number: pullRequest.number,
    title: pullRequest.title,
    state: pullRequest.state,
    isDraft: pullRequest.isDraft,
    mergedAt: pullRequest.mergedAt,
    headRefOid: pullRequest.headRefOid,
    comments: pullRequest.comments?.nodes ?? [],
    reviews: pullRequest.reviews?.nodes ?? [],
  };
}

function parseArguments(argv: readonly string[]): {
  repo: string;
  pullRequestNumbers: number[];
  local: boolean;
  preMerge: boolean;
} {
  let repo = "Jamula/stfc";
  let pullRequestNumbers: number[] = [];
  let local = false;
  let preMerge = false;

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--repo") {
      repo = argv[++index] ?? repo;
    } else if (argument?.startsWith("--repo=")) {
      repo = argument.slice("--repo=".length);
    } else if (argument === "--prs") {
      pullRequestNumbers = parsePullRequestNumbers(argv[++index] ?? "");
    } else if (argument?.startsWith("--prs=")) {
      pullRequestNumbers = parsePullRequestNumbers(argument.slice("--prs=".length));
    } else if (argument === "--local") {
      local = true;
    } else if (argument === "--premerge") {
      preMerge = true;
    } else if (argument === "--help" || argument === "-h") {
      throw new Error("usage");
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }

  return { repo, pullRequestNumbers, local, preMerge };
}

export function parsePullRequestNumbers(raw: string): number[] {
  const parts = raw.split(",");
  if (parts.length === 0 || parts.some((part) => !/^[1-9]\d*$/.test(part.trim()))) {
    throw new Error(`invalid PR number list: ${raw}`);
  }
  const numbers = parts.map((part) => Number(part.trim()));
  if (numbers.some((number) => !Number.isSafeInteger(number))) {
    throw new Error(`invalid PR number list: ${raw}`);
  }
  return numbers;
}

function main(): void {
  let args: { repo: string; pullRequestNumbers: number[]; local: boolean; preMerge: boolean };
  try {
    args = parseArguments(process.argv.slice(2));
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "usage") {
      console.log(
        "Usage: node scripts/crew-review-gate.ts --local\n" +
        "       node scripts/crew-review-gate.ts --repo Jamula/stfc --prs 396,490\n" +
        "       node scripts/crew-review-gate.ts --repo Jamula/stfc --prs 510 --premerge",
      );
      return;
    }
    throw error;
  }

  if (args.local) {
    const result = inspectLocalV15Acceptance();
    console.log(formatLocalAcceptanceReport(result));
    if (!result.ready) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.pullRequestNumbers.length === 0) {
    console.error("crew-review-gate: provide at least one PR number with --prs");
    process.exitCode = 1;
    return;
  }

  const pullRequests = args.pullRequestNumbers.map((number) =>
    fetchPullRequestReviewGateInput(args.repo, number),
  );
  const result = evaluateReviewGate(pullRequests, REQUIRED_V15_REVIEWERS, args.preMerge);
  console.log(formatReviewGateReport(result));
  if (!result.ready) {
    process.exitCode = 1;
  }
}

const directInvocation =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (directInvocation) {
  try {
    main();
  } catch (error: unknown) {
    console.error(`crew-review-gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
