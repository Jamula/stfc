import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_V15_REVIEWERS = ["Garak", "Kirk", "Picard"] as const;

export const REVIEWER_LOGIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  Garak: ["garak"],
  Kirk: ["kirk"],
  Picard: ["picard"],
};

export interface ReviewComment {
  author?: { login?: string | null } | null;
  body?: string | null;
  state?: string | null;
}

export interface PullRequestReviewGateInput {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  mergedAt?: string | null;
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

function firstApproveEvidence(comment: ReviewComment, reviewer: string): string | undefined {
  const body = comment.body ?? "";
  if (comment.state && comment.state.toUpperCase() !== "APPROVED") {
    return undefined;
  }
  if (/^\*\*CHANGES_REQUESTED\*\*(?:\s|$)/im.test(body)) {
    return undefined;
  }
  const login = comment.author?.login?.trim().toLowerCase();
  const aliases = (REVIEWER_LOGIN_ALIASES[reviewer] ?? []).map((alias) => alias.toLowerCase());
  if (!login || !aliases.includes(login)) {
    return undefined;
  }
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim();
    if (!line) continue;
    if (line === "**APPROVE**") {
      return line;
    }
  }
  return undefined;
}

export function evaluatePullRequestReviewGate(
  pullRequest: PullRequestReviewGateInput,
  requiredReviewers: readonly string[] = REQUIRED_V15_REVIEWERS,
): PullRequestGateVerdict {
  const reasons: string[] = [];
  if (pullRequest.isDraft) {
    reasons.push("pull request is still a draft");
  }
  const mergedAtValid = isValidRfc3339Timestamp(pullRequest.mergedAt);
  if (pullRequest.state.toUpperCase() !== "MERGED" || !mergedAtValid) {
    reasons.push(
      `pull request state is ${pullRequest.state.toUpperCase()} and mergedAt is ${mergedAtValid ? "valid" : "missing or invalid"}, not merged metadata`,
    );
  }

  const messages = [...(pullRequest.comments ?? []), ...(pullRequest.reviews ?? [])];
  const reviewerVerdicts = requiredReviewers.map((reviewer) => {
    const evidence = messages
      .map((comment) => firstApproveEvidence(comment, reviewer))
      .find((line): line is string => line !== undefined);
    if (!evidence) {
      reasons.push(`missing **APPROVE** header from ${reviewer}`);
    }
    return { reviewer, approved: evidence !== undefined, ...(evidence ? { evidence } : {}) };
  });

  return {
    number: pullRequest.number,
    title: pullRequest.title,
    ready: reasons.length === 0,
    reasons,
    reviewerVerdicts,
  };
}

export function evaluateReviewGate(
  pullRequests: readonly PullRequestReviewGateInput[],
  requiredReviewers: readonly string[] = REQUIRED_V15_REVIEWERS,
): ReviewGateResult {
  const verdicts = pullRequests.map((pullRequest) =>
    evaluatePullRequestReviewGate(pullRequest, requiredReviewers),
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
      lines.push("- PASS: merged and carries all required independent review approvals");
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
      existsSync(path.join(root, "src", "crew", "r2.ts")) &&
      existsSync(path.join(root, "tests", "crew", "r2.test.ts")),
    hasRosterSyncWorkflow: existsSync(workflowPath),
    hasPrAutomation:
      workflowText.includes("gh pr create") &&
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
  const raw = execFileSync(
    "gh",
    [
      "pr",
      "view",
      String(pullRequestNumber),
      "--repo",
      repo,
      "--json",
      "number,title,state,isDraft,mergedAt,comments,reviews",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(raw) as PullRequestReviewGateInput;
}

function parseArguments(argv: readonly string[]): {
  repo: string;
  pullRequestNumbers: number[];
  local: boolean;
} {
  let repo = "Jamula/stfc";
  let pullRequestNumbers: number[] = [];
  let local = false;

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
    } else if (argument === "--help" || argument === "-h") {
      throw new Error("usage");
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }

  return { repo, pullRequestNumbers, local };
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
  let args: { repo: string; pullRequestNumbers: number[]; local: boolean };
  try {
    args = parseArguments(process.argv.slice(2));
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "usage") {
      console.log(
        "Usage: node scripts/crew-review-gate.ts --local\n" +
        "       node scripts/crew-review-gate.ts --repo Jamula/stfc --prs 396,490",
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
  const result = evaluateReviewGate(pullRequests);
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
