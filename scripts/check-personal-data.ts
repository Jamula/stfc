#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const AGENT_HISTORY_PATH =
  /(?:^|\/)\.squad\/agents\/[^/]+\/history\.md$/i;

const RESERVED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.net",
  "example.org",
  "example.invalid",
  "example.test",
  "invalid",
  "test",
  "localhost",
  "users.noreply.github.com",
  "noreply.github.com",
]);

const EMAIL_PATTERN =
  /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+/gi;

function git(cwd: string, args: string[], options: { input?: string; maxBuffer?: number } = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer ?? 100 * 1024 * 1024,
  });
}

export function isAgentHistoryPath(filePath: string): boolean {
  return AGENT_HISTORY_PATH.test(filePath.replace(/\\/g, "/"));
}

export function isNoreplyIdentity(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return (
    normalized.endsWith("@users.noreply.github.com") ||
    normalized.endsWith("@noreply.github.com") ||
    /^noreply@/i.test(normalized)
  );
}

export function classifyEmailMatches(content: string): {
  matches: number;
  distinctCandidates: number;
  reservedMatches: number;
  nonReservedMatches: number;
  blobMatches: number;
} {
  const candidates = new Set<string>();
  let matches = 0;
  let reservedMatches = 0;

  EMAIL_PATTERN.lastIndex = 0;
  for (const match of content.matchAll(EMAIL_PATTERN)) {
    const value = match[0]?.toLowerCase();
    if (!value) continue;
    matches++;
    candidates.add(value);
    const domain = value.slice(value.lastIndexOf("@") + 1);
    if (RESERVED_EMAIL_DOMAINS.has(domain)) reservedMatches++;
  }

  let distinctNonReserved = 0;
  for (const candidate of candidates) {
    const domain = candidate.slice(candidate.lastIndexOf("@") + 1);
    if (!RESERVED_EMAIL_DOMAINS.has(domain)) distinctNonReserved++;
  }

  return {
    matches,
    distinctCandidates: candidates.size,
    reservedMatches,
    nonReservedMatches: matches - reservedMatches,
    blobMatches: matches > 0 ? 1 : 0,
  };
}

function getIdentityCounts(cwd: string, format: "%ae" | "%ce"): {
  records: number;
  distinctNonNoreply: number;
} {
  const refs = getResolvedCommitRefs(cwd);
  if (refs.length === 0) {
    return { records: 0, distinctNonNoreply: 0 };
  }
  const records = git(cwd, ["log", `--format=${format}`, ...refs])
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
  const nonNoreply = new Set(
    records.filter((email) => !isNoreplyIdentity(email)),
  );
  return {
    records: records.filter((email) => !isNoreplyIdentity(email)).length,
    distinctNonNoreply: nonNoreply.size,
  };
}

function getResolvedTreeRefs(cwd: string): string[] {
  const refs = git(cwd, [
    "for-each-ref",
    "--format=%(refname)",
  ])
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);

  return refs.filter((ref) => {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]);
      return true;
    } catch {
      return false;
    }
  });
}

function getResolvedCommitRefs(cwd: string): string[] {
  const refs = git(cwd, [
    "for-each-ref",
    "--format=%(refname)",
  ])
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);

  return refs.filter((ref) => {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  });
}

function getAgentHistoryRefs(cwd: string): string[] {
  return getResolvedTreeRefs(cwd).filter((ref) => {
    const paths = git(cwd, ["ls-tree", "-r", "--name-only", ref])
      .split(/\r?\n/)
      .filter(Boolean);
    return paths.some(isAgentHistoryPath);
  });
}

function getTrackedAgentHistoryPaths(cwd: string): string[] {
  return git(cwd, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .filter(isAgentHistoryPath);
}

function getBlobHashes(cwd: string): string[] {
  const refs = getResolvedCommitRefs(cwd);
  if (refs.length === 0) return [];
  const objects = git(cwd, ["rev-list", "--objects", ...refs], {
    maxBuffer: 100 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/, 1)[0])
    .filter(Boolean);
  const unique = [...new Set(objects)];
  if (unique.length === 0) return [];

  const typeOutput = git(cwd, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    input: `${unique.join("\n")}\n`,
    maxBuffer: 100 * 1024 * 1024,
  });

  return typeOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.endsWith(" blob"))
    .map((line) => line.slice(0, line.indexOf(" ")))
    .filter(Boolean);
}

export function scanBlobEmailAndCredentialSummary(cwd: string): {
  blobVersions: number;
  emailMatches: number;
  distinctEmailCandidates: number;
  reservedEmailMatches: number;
  nonReservedEmailMatches: number;
  blobsWithEmails: number;
  jwtMatches: number;
  githubTokenMatches: number;
  awsKeyMatches: number;
  privateKeyMarkers: number;
} {
  const hashes = getBlobHashes(cwd);
  if (hashes.length === 0) {
    return {
      blobVersions: 0,
      emailMatches: 0,
      distinctEmailCandidates: 0,
      reservedEmailMatches: 0,
      nonReservedEmailMatches: 0,
      blobsWithEmails: 0,
      jwtMatches: 0,
      githubTokenMatches: 0,
      awsKeyMatches: 0,
      privateKeyMarkers: 0,
    };
  }

  const batch = execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: `${hashes.join("\n")}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  }) as Buffer;

  const distinctEmails = new Set<string>();
  let emailMatches = 0;
  let reservedEmailMatches = 0;
  let blobsWithEmails = 0;
  let jwtMatches = 0;
  let githubTokenMatches = 0;
  let awsKeyMatches = 0;
  let privateKeyMarkers = 0;
  let position = 0;

  while (position < batch.length) {
    const headerEnd = batch.indexOf(10, position);
    if (headerEnd < 0) break;
    const header = batch.subarray(position, headerEnd).toString("ascii").trim();
    position = headerEnd + 1;
    const parts = header.split(" ");
    if (parts.length < 3) break;
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) break;
    const content = batch.subarray(position, position + size);
    position += size;
    if (batch[position] === 10) position++;

    const text = content.toString("utf8");
    const emailSummary = classifyEmailMatches(text);
    emailMatches += emailSummary.matches;
    reservedEmailMatches += emailSummary.reservedMatches;
    if (emailSummary.blobMatches > 0) blobsWithEmails++;

    EMAIL_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(EMAIL_PATTERN)) {
      const value = match[0]?.toLowerCase();
      if (!value) continue;
      const domain = value.slice(value.lastIndexOf("@") + 1);
      if (!RESERVED_EMAIL_DOMAINS.has(domain)) distinctEmails.add(value);
    }

    jwtMatches += (text.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g) ?? []).length;
    githubTokenMatches += (text.match(/gh[pousr]_[A-Za-z0-9]{36}/g) ?? []).length;
    awsKeyMatches += (text.match(/AKIA[0-9A-Z]{16}/g) ?? []).length;
    privateKeyMarkers += (text.match(/-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/g) ?? []).length;
  }

  return {
    blobVersions: hashes.length,
    emailMatches,
    distinctEmailCandidates: distinctEmails.size,
    reservedEmailMatches,
    nonReservedEmailMatches: emailMatches - reservedEmailMatches,
    blobsWithEmails,
    jwtMatches,
    githubTokenMatches,
    awsKeyMatches,
    privateKeyMarkers,
  };
}

function getAutomationStateSummary(cwd: string): {
  present: boolean;
  historyRows: number;
  stablePseudonyms: number;
  historyBytes: number;
  stateBytes: number;
} {
  let refs = "";
  try {
    refs = git(cwd, ["show-ref", "--verify", "--hash", "refs/remotes/origin/automation-state"])
      .trim();
  } catch {
    refs = "";
  }
  if (!refs) {
    return { present: false, historyRows: 0, stablePseudonyms: 0, historyBytes: 0, stateBytes: 0 };
  }

  let history = "";
  let state = "";
  let historyBytes = 0;
  let stateBytes = 0;
  try {
    history = git(cwd, ["show", "refs/remotes/origin/automation-state:docs/redeem-history.md"]);
    historyBytes = Buffer.byteLength(history, "utf8");
  } catch {
    history = "";
  }
  try {
    state = git(cwd, ["show", "refs/remotes/origin/automation-state:data/redeem-degraded-state.json"]);
    stateBytes = Buffer.byteLength(state, "utf8");
  } catch {
    state = "";
  }

  const historyRows =
    history
      .split(/\r?\n/)
      .filter((line) => /^\|\s*\d{4}-\d{2}-\d{2}T/.test(line)).length;
  const pseudonyms = new Set(
    [...state.matchAll(/\b[0-9a-f]{64}\b/gi)].map((match) => match[0].toLowerCase()),
  );

  return {
    present: true,
    historyRows,
    stablePseudonyms: pseudonyms.size,
    historyBytes,
    stateBytes,
  };
}

function main(): number {
  const cwd = process.cwd();
  const args = process.argv.slice(2);
  const failOnAgentHistory = args.includes("--fail-on-agent-history");
  const workingTreeOnly = args.includes("--working-tree-only");

  if (workingTreeOnly) {
    const tracked = getTrackedAgentHistoryPaths(cwd);
    if (tracked.length > 0) {
      process.stderr.write(
        `Personal-data guard failed: ${tracked.length} tracked agent-history path(s) found.\n`,
      );
      return 1;
    }
    process.stdout.write("Personal-data guard: no tracked agent-history paths. ✓\n");
    return 0;
  }

  const branchRefs = git(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/remotes/origin",
  ])
    .split(/\r?\n/)
    .filter((ref) => ref && ref !== "refs/remotes/origin/HEAD")
    .filter((ref) => !ref.includes("refs/remotes/origin/automation-state"))
    .length;
  const tagCount = git(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/tags",
  ])
    .split(/\r?\n/)
    .filter(Boolean).length;
  const resolvedCommitRefs = getResolvedCommitRefs(cwd);
  const commitCount = resolvedCommitRefs.length === 0
    ? 0
    : Number(git(cwd, ["rev-list", "--count", ...resolvedCommitRefs]).trim());
  const reachableObjectCount = resolvedCommitRefs.length === 0
    ? 0
    : git(cwd, ["rev-list", "--objects", ...resolvedCommitRefs], {
    maxBuffer: 100 * 1024 * 1024,
  }).split(/\r?\n/).filter(Boolean).length;
  const agentHistoryRefs = getAgentHistoryRefs(cwd);
  const author = getIdentityCounts(cwd, "%ae");
  const committer = getIdentityCounts(cwd, "%ce");
  const blobs = scanBlobEmailAndCredentialSummary(cwd);
  const automation = getAutomationStateSummary(cwd);

  process.stdout.write(
    [
      "Personal-data audit (values redacted)",
      `Remote branch heads: ${branchRefs}`,
      `Tags: ${tagCount}`,
      `Reachable commits: ${commitCount}`,
      `Reachable objects: ${reachableObjectCount}`,
      `Refs with tracked agent-history paths: ${agentHistoryRefs.length}`,
      `Non-noreply author records: ${author.records}; distinct identities: ${author.distinctNonNoreply}`,
      `Non-noreply committer records: ${committer.records}; distinct identities: ${committer.distinctNonNoreply}`,
      `Blob versions scanned: ${blobs.blobVersions}`,
      `Email matches: ${blobs.emailMatches}; reserved: ${blobs.reservedEmailMatches}; non-reserved candidate matches: ${blobs.nonReservedEmailMatches}; distinct non-reserved candidates: ${blobs.distinctEmailCandidates}`,
      `JWT-shaped matches: ${blobs.jwtMatches}; GitHub-token-shaped matches: ${blobs.githubTokenMatches}; AWS-key-shaped matches: ${blobs.awsKeyMatches}; private-key markers: ${blobs.privateKeyMarkers}`,
      `Automation-state branch: ${automation.present ? "present" : "absent"}; history rows: ${automation.historyRows}; stable SHA-256 pseudonyms: ${automation.stablePseudonyms}`,
    ].join("\n") + "\n",
  );

  if (failOnAgentHistory && agentHistoryRefs.length > 0) {
    process.stderr.write(
      `Personal-data guard failed: ${agentHistoryRefs.length} ref(s) still carry agent-history paths.\n`,
    );
    return 1;
  }
  return 0;
}

const thisFile = path.resolve(fileURLToPath(import.meta.url));
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (thisFile === entryFile) {
  process.exit(main());
}
