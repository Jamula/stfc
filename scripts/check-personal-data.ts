#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PUBLIC_AUDIT_REF_PREFIX = "refs/stfc-privacy-audit/origin/";
const GITHUB_TOKEN_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const JWT_PATTERN =
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const AWS_KEY_PATTERN = /AKIA[0-9A-Z]{16}/g;
const PRIVATE_KEY_PATTERN =
  /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/g;

class AuditIncompleteError extends Error {}

export const AGENT_HISTORY_PATH =
  /(?:^|\/)\.squad\/agents\/[^/]+\/history\.md$/i;
export const LEGACY_AGENT_HISTORY_PATH =
  /(?:^|\/)agents\/[^/]+\/history\.md$/i;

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

function getIsolatedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return env;
}

function git(cwd: string, args: string[], options: { input?: string; maxBuffer?: number } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: getIsolatedGitEnv(),
      input: options.input,
      maxBuffer: options.maxBuffer ?? 100 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw new Error("A Git inspection operation failed.");
  }
}

function gitBuffer(
  cwd: string,
  args: string[],
  options: { input?: string; maxBuffer?: number } = {},
): Buffer {
  try {
    return execFileSync("git", args, {
      cwd,
      env: getIsolatedGitEnv(),
      input: options.input,
      maxBuffer: options.maxBuffer ?? 1024 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    }) as Buffer;
  } catch {
    throw new Error("A Git inspection operation failed.");
  }
}

export function isAgentHistoryPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return AGENT_HISTORY_PATH.test(normalized) || LEGACY_AGENT_HISTORY_PATH.test(normalized);
}

export function isNoreplyIdentity(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return (
    normalized.endsWith("@users.noreply.github.com") ||
    normalized.endsWith("@noreply.github.com") ||
    normalized === "noreply@github.com"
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

export function countCredentialMatches(content: string): {
  jwtMatches: number;
  githubTokenMatches: number;
  awsKeyMatches: number;
  privateKeyMarkers: number;
} {
  return {
    jwtMatches: (content.match(JWT_PATTERN) ?? []).length,
    githubTokenMatches: (content.match(GITHUB_TOKEN_PATTERN) ?? []).length,
    awsKeyMatches: (content.match(AWS_KEY_PATTERN) ?? []).length,
    privateKeyMarkers: (content.match(PRIVATE_KEY_PATTERN) ?? []).length,
  };
}

function getAllRefs(cwd: string): string[] {
  return git(cwd, ["for-each-ref", "--format=%(refname)"])
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function usesPublicAuditRefs(cwd: string): boolean {
  return getAllRefs(cwd).some((ref) => ref.startsWith(PUBLIC_AUDIT_REF_PREFIX));
}

function isAuditRootRef(ref: string): boolean {
  return ref.startsWith(PUBLIC_AUDIT_REF_PREFIX);
}

function isPullRef(ref: string): boolean {
  return (
    ref.startsWith(`${PUBLIC_AUDIT_REF_PREFIX}pull/`) ||
    ref.startsWith("refs/remotes/origin/pull/") ||
    ref.startsWith("refs/pull/")
  );
}

function isNotesRef(ref: string): boolean {
  return (
    ref.startsWith(`${PUBLIC_AUDIT_REF_PREFIX}notes/`) ||
    ref.startsWith("refs/notes/")
  );
}

function isBranchRef(ref: string): boolean {
  return (
    ref.startsWith(`${PUBLIC_AUDIT_REF_PREFIX}heads/`) ||
    (ref.startsWith("refs/remotes/origin/") &&
      ref !== "refs/remotes/origin/HEAD" &&
      !isPullRef(ref)) ||
    ref.startsWith("refs/heads/")
  );
}

function isTagRef(ref: string): boolean {
  return (
    ref.startsWith(`${PUBLIC_AUDIT_REF_PREFIX}tags/`) ||
    ref.startsWith("refs/tags/")
  );
}

function isReleaseRef(ref: string): boolean {
  return (
    ref === "HEAD" ||
    ref === "refs/remotes/origin/main" ||
    ref === `${PUBLIC_AUDIT_REF_PREFIX}heads/main` ||
    ref === "refs/heads/main" ||
    isTagRef(ref)
  );
}

function getInventoryRefs(cwd: string): string[] {
  const refs = getAllRefs(cwd);
  if (usesPublicAuditRefs(cwd)) {
    return refs.filter((ref) =>
      isAuditRootRef(ref) &&
      (isBranchRef(ref) || isTagRef(ref) || isPullRef(ref) || isNotesRef(ref)),
    );
  }
  return refs.filter((ref) =>
    isBranchRef(ref) ||
    isTagRef(ref) ||
    isPullRef(ref) ||
    isNotesRef(ref),
  );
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

function getResolvableRefs(
  cwd: string,
  refs: string[],
  peel: "tree" | "commit",
): string[] {
  const candidates = [...new Set([...refs, "HEAD"])];
  const resolved = git(
    cwd,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    { input: `${candidates.map((ref) => `${ref}^{${peel}}`).join("\n")}\n` },
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (resolved.length !== candidates.length) {
    throw new AuditIncompleteError("A Git ref inspection was incomplete.");
  }
  if (resolved.some((line) => !line.endsWith(` ${peel}`))) {
    throw new AuditIncompleteError("A Git ref could not be inspected.");
  }
  return candidates;
}

function getResolvedTreeRefs(cwd: string): string[] {
  return getResolvableRefs(cwd, getInventoryRefs(cwd), "tree");
}

function getResolvedCommitRefs(cwd: string): string[] {
  return getResolvableRefs(cwd, getInventoryRefs(cwd), "commit");
}

function getAgentHistoryRefs(
  cwd: string,
  options: { includePull?: boolean } = {},
): string[] {
  return getResolvedTreeRefs(cwd)
    .filter((ref) => options.includePull === true || !isPullRef(ref))
    .filter((ref) => {
      const tipPaths = git(cwd, ["ls-tree", "-r", "--name-only", "-z", ref])
        .split("\0")
        .filter(Boolean);
      return tipPaths.some(isAgentHistoryPath);
    });
}

export function getReachableAgentHistoryRefs(cwd: string): string[] {
  return getResolvedTreeRefs(cwd).filter((ref) => {
    const tipPaths = git(cwd, ["ls-tree", "-r", "--name-only", "-z", ref])
      .split("\0")
      .filter(Boolean);
    if (tipPaths.some(isAgentHistoryPath)) return true;
    const commitPaths = git(
      cwd,
      ["log", "--full-history", "-m", "--format=", "--name-only", "-z", ref],
    )
      .split("\0")
      .filter(Boolean);
    return commitPaths.some(isAgentHistoryPath);
  });
}

function hasReachableAgentHistory(cwd: string): boolean {
  const refs = getResolvedCommitRefs(cwd);
  if (refs.length === 0) return false;
  const paths = git(
    cwd,
    ["log", "--full-history", "-m", "--format=", "--name-only", "-z", ...refs],
    { maxBuffer: 512 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  return paths.some(isAgentHistoryPath);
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

  const typeLines = typeOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (typeLines.length !== unique.length) {
    throw new AuditIncompleteError("A reachable object inventory was incomplete.");
  }
  for (const line of typeLines) {
    const objectType = line.split(" ", 2)[1];
    if (!objectType || !["blob", "commit", "tree", "tag"].includes(objectType)) {
      throw new AuditIncompleteError("A reachable object could not be inspected.");
    }
  }

  return typeLines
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

  const batch = gitBuffer(cwd, ["cat-file", "--batch"], {
    input: `${hashes.join("\n")}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });

  const distinctEmails = new Set<string>();
  let emailMatches = 0;
  let reservedEmailMatches = 0;
  let blobsWithEmails = 0;
  let jwtMatches = 0;
  let githubTokenMatches = 0;
  let awsKeyMatches = 0;
  let privateKeyMarkers = 0;
  let position = 0;
  let blobBodies = 0;

  while (position < batch.length) {
    const headerEnd = batch.indexOf(10, position);
    if (headerEnd < 0) {
      throw new Error("A reachable blob batch header was truncated.");
    }
    const header = batch.subarray(position, headerEnd).toString("ascii").trim();
    position = headerEnd + 1;
    const parts = header.split(" ");
    if (parts.length === 2 && parts[1] === "missing") {
      throw new AuditIncompleteError("A reachable blob was missing or could not be inspected.");
    }
    if (parts.length < 3 || parts[1] !== "blob") {
      throw new AuditIncompleteError("A reachable object header was invalid.");
    }
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) {
      throw new AuditIncompleteError("A reachable blob size was invalid.");
    }
    if (position + size > batch.length) {
      throw new AuditIncompleteError("A reachable blob body was truncated.");
    }
    const content = batch.subarray(position, position + size);
    position += size;
    if (batch[position] === 10) position++;
    blobBodies++;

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

    const credentials = countCredentialMatches(text);
    jwtMatches += credentials.jwtMatches;
    githubTokenMatches += credentials.githubTokenMatches;
    awsKeyMatches += credentials.awsKeyMatches;
    privateKeyMarkers += credentials.privateKeyMarkers;
  }
  if (blobBodies !== hashes.length) {
    throw new AuditIncompleteError("A reachable blob batch was incomplete.");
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

function getAutomationStateSummary(cwd: string, usePublicAuditRefs: boolean): {
  present: boolean;
  historyRows: number;
  stablePseudonyms: number;
  historyBytes: number;
  stateBytes: number;
} {
  let refs = "";
  let resolvedRef = "";
  const candidates = usePublicAuditRefs
    ? [`${PUBLIC_AUDIT_REF_PREFIX}heads/automation-state`]
    : [
        "refs/remotes/origin/automation-state",
        "refs/heads/automation-state",
      ];
  for (const candidate of candidates) {
    try {
      refs = git(cwd, ["show-ref", "--verify", "--hash", candidate]).trim();
      if (refs) {
        resolvedRef = candidate;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!refs) {
    return { present: false, historyRows: 0, stablePseudonyms: 0, historyBytes: 0, stateBytes: 0 };
  }

  let history = "";
  let state = "";
  let historyBytes = 0;
  let stateBytes = 0;
  try {
    history = git(cwd, ["show", `${resolvedRef}:docs/redeem-history.md`]);
    historyBytes = Buffer.byteLength(history, "utf8");
  } catch {
    history = "";
  }
  try {
    state = git(cwd, ["show", `${resolvedRef}:data/redeem-degraded-state.json`]);
    stateBytes = Buffer.byteLength(state, "utf8");
  } catch {
    state = "";
  }

  const historyRows =
    history
      .split(/\r?\n/)
      .filter((line) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|\s*\d{2}:\d{2}\s*\|/.test(line)).length;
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

export function scanReachablePayloadSummary(cwd: string): {
  commitPayloadEmailMatches: number;
  commitPayloadGitHubTokenMatches: number;
  commitPayloadJwtMatches: number;
  commitPayloadAwsKeyMatches: number;
  commitPayloadPrivateKeyMarkers: number;
  tagPayloadEmailMatches: number;
  tagPayloadGitHubTokenMatches: number;
  tagPayloadJwtMatches: number;
  tagPayloadAwsKeyMatches: number;
  tagPayloadPrivateKeyMarkers: number;
} {
  let commitPayloadEmailMatches = 0;
  let commitPayloadGitHubTokenMatches = 0;
  let commitPayloadJwtMatches = 0;
  let commitPayloadAwsKeyMatches = 0;
  let commitPayloadPrivateKeyMarkers = 0;

  const commitRefs = getResolvedCommitRefs(cwd);
  if (commitRefs.length > 0) {
    const commitPayload = git(cwd, ["log", "--format=%B", ...commitRefs], {
      maxBuffer: 256 * 1024 * 1024,
    });
    commitPayloadEmailMatches += (commitPayload.match(EMAIL_PATTERN) ?? []).length;
    const credentials = countCredentialMatches(commitPayload);
    commitPayloadGitHubTokenMatches += credentials.githubTokenMatches;
    commitPayloadJwtMatches += credentials.jwtMatches;
    commitPayloadAwsKeyMatches += credentials.awsKeyMatches;
    commitPayloadPrivateKeyMarkers += credentials.privateKeyMarkers;
  }

  let tagPayloadEmailMatches = 0;
  let tagPayloadGitHubTokenMatches = 0;
  let tagPayloadJwtMatches = 0;
  let tagPayloadAwsKeyMatches = 0;
  let tagPayloadPrivateKeyMarkers = 0;
  const seenTagObjects = new Set<string>();
  for (const ref of getInventoryRefs(cwd).filter(isTagRef)) {
    for (const tagObject of getTagObjectChain(cwd, ref)) {
      if (seenTagObjects.has(tagObject)) continue;
      seenTagObjects.add(tagObject);
      try {
        const tagPayload = git(cwd, ["cat-file", "-p", tagObject], {
          maxBuffer: 10 * 1024 * 1024,
        });
        tagPayloadEmailMatches += (tagPayload.match(EMAIL_PATTERN) ?? []).length;
        const credentials = countCredentialMatches(tagPayload);
        tagPayloadGitHubTokenMatches += credentials.githubTokenMatches;
        tagPayloadJwtMatches += credentials.jwtMatches;
        tagPayloadAwsKeyMatches += credentials.awsKeyMatches;
        tagPayloadPrivateKeyMarkers += credentials.privateKeyMarkers;
      } catch {
        throw new AuditIncompleteError("A Git tag payload could not be inspected safely.");
      }
    }
  }

  return {
    commitPayloadEmailMatches,
    commitPayloadGitHubTokenMatches,
    commitPayloadJwtMatches,
    commitPayloadAwsKeyMatches,
    commitPayloadPrivateKeyMarkers,
    tagPayloadEmailMatches,
    tagPayloadGitHubTokenMatches,
    tagPayloadJwtMatches,
    tagPayloadAwsKeyMatches,
    tagPayloadPrivateKeyMarkers,
  };
}

function getTagObjectChain(cwd: string, ref: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let object = git(cwd, ["rev-parse", "--verify", ref]).trim();
  for (;;) {
    const objectType = git(cwd, ["cat-file", "-t", object]).trim();
    if (objectType === "commit") return chain;
    if (objectType !== "tag" || seen.has(object)) {
      throw new AuditIncompleteError("A Git tag does not peel to a commit.");
    }
    seen.add(object);
    chain.push(object);
    const target = git(cwd, ["cat-file", "-p", object], {
      maxBuffer: 10 * 1024 * 1024,
    })
      .split(/\r?\n/, 1)[0]
      ?.match(/^object ([0-9a-f]{40,64})$/)?.[1];
    if (!target) {
      throw new AuditIncompleteError("A Git tag object was incomplete.");
    }
    object = target;
  }
}

function validateTagTargets(cwd: string): boolean {
  try {
    for (const ref of getInventoryRefs(cwd).filter(isTagRef)) {
      getTagObjectChain(cwd, ref);
    }
    return true;
  } catch {
    return false;
  }
}

function main(): number {
  const cwd = process.cwd();
  const args = process.argv.slice(2);
  const failOnAllAgentHistory = args.includes("--fail-on-agent-history");
  const failOnReleaseRefs = args.includes("--fail-on-release-refs");
  const refSummaryOnly = args.includes("--ref-summary-only");
  const workingTreeOnly = args.includes("--working-tree-only");
  const refreshPublicRefs = args.includes("--refresh-public-refs");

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

  try {
    if (refreshPublicRefs) {
      git(cwd, [
        "-c",
        "fetch.pruneTags=false",
        "-c",
        "remote.origin.pruneTags=false",
        "fetch",
        "--prune",
        "--no-prune-tags",
        "--no-tags",
        "--refmap=",
        "--force",
        "origin",
        `+refs/heads/*:${PUBLIC_AUDIT_REF_PREFIX}heads/*`,
        `+refs/tags/*:${PUBLIC_AUDIT_REF_PREFIX}tags/*`,
        `+refs/notes/*:${PUBLIC_AUDIT_REF_PREFIX}notes/*`,
        `+refs/pull/*/head:${PUBLIC_AUDIT_REF_PREFIX}pull/*/head`,
        `+refs/pull/*/merge:${PUBLIC_AUDIT_REF_PREFIX}pull/*/merge`,
      ], { maxBuffer: 100 * 1024 * 1024 });
    } else if (usesPublicAuditRefs(cwd)) {
      process.stderr.write(
        "Personal-data audit incomplete: a prior audit namespace exists; rerun with --refresh-public-refs to verify current remote refs.\n",
      );
      return 2;
    }

    const inventoryRefs = getInventoryRefs(cwd);
    const branchRefs = inventoryRefs.filter(isBranchRef).length;
    const tagCount = inventoryRefs.filter(isTagRef).length;
    const pullRefCount = inventoryRefs.filter(isPullRef).length;
    const notesRefCount = inventoryRefs.filter(isNotesRef).length;
    if (!validateTagTargets(cwd)) {
      process.stderr.write(
        "Personal-data audit incomplete: a tag does not peel to a commit and cannot be audited by the commit scan.\n",
      );
      return 2;
    }

    const agentHistoryRefs = getAgentHistoryRefs(cwd, { includePull: true });
    const pullAgentHistoryRefs = agentHistoryRefs.filter(isPullRef);
    const publicBranchAndTagAgentHistoryRefs = agentHistoryRefs.filter(
      (ref) => !isPullRef(ref) && !isNotesRef(ref),
    );
    const releaseAgentHistoryRefs = agentHistoryRefs.filter(isReleaseRef);
    const failingAgentHistoryRefs = failOnAllAgentHistory
      ? publicBranchAndTagAgentHistoryRefs
      : failOnReleaseRefs
        ? releaseAgentHistoryRefs
        : [];
    if (failingAgentHistoryRefs.length > 0) {
      process.stderr.write(
        `Personal-data guard failed: ${failingAgentHistoryRefs.length} branch/tag/HEAD ref(s) still carry agent-history paths.\n`,
      );
      return 1;
    }

    if (refSummaryOnly) {
      process.stdout.write(
        [
          "Personal-data ref audit (values redacted)",
          `Remote branch heads: ${branchRefs}`,
          `Tags: ${tagCount}`,
          `Pull refs: ${pullRefCount}`,
          `Notes refs: ${notesRefCount}`,
          `Refs with tracked agent-history paths: ${agentHistoryRefs.length}`,
          `Inventory-only pull refs with tracked agent-history paths: ${pullAgentHistoryRefs.length}`,
          `Release branch/tag/HEAD refs with tracked agent-history paths: ${releaseAgentHistoryRefs.length}`,
          `Strict public branch/tag/HEAD refs with tracked agent-history paths: ${publicBranchAndTagAgentHistoryRefs.length}`,
        ].join("\n") + "\n",
      );
      return 0;
    }

    const shallow = git(cwd, ["rev-parse", "--is-shallow-repository"]).trim();
    if (shallow === "true") {
      process.stderr.write(
        "Personal-data audit incomplete: checkout history is shallow. Full-history clearance requires an unshallowed checkout.\n",
      );
      return 2;
    }

    const reachableAgentHistory = hasReachableAgentHistory(cwd);
    const resolvedCommitRefs = getResolvedCommitRefs(cwd);
    const commitCount = resolvedCommitRefs.length === 0
      ? 0
      : Number(git(cwd, ["rev-list", "--count", ...resolvedCommitRefs]).trim());
    const reachableObjectCount = resolvedCommitRefs.length === 0
      ? 0
      : git(cwd, ["rev-list", "--objects", ...resolvedCommitRefs], {
      maxBuffer: 100 * 1024 * 1024,
    }).split(/\r?\n/).filter(Boolean).length;
    const author = getIdentityCounts(cwd, "%ae");
    const committer = getIdentityCounts(cwd, "%ce");
    const blobs = scanBlobEmailAndCredentialSummary(cwd);
    const payloads = scanReachablePayloadSummary(cwd);
    const automation = getAutomationStateSummary(cwd, usesPublicAuditRefs(cwd));

    process.stdout.write(
      [
        "Personal-data audit (values redacted)",
        `Remote branch heads: ${branchRefs}`,
        `Tags: ${tagCount}`,
        `Pull refs: ${pullRefCount}`,
        `Notes refs: ${notesRefCount}`,
        `Reachable commits: ${commitCount}`,
        `Reachable objects: ${reachableObjectCount}`,
        `Refs with tracked agent-history paths: ${agentHistoryRefs.length}`,
        `Inventory-only pull refs with tracked agent-history paths: ${pullAgentHistoryRefs.length}`,
        `Release branch/tag/HEAD refs with tracked agent-history paths: ${releaseAgentHistoryRefs.length}`,
        `Strict public branch/tag/HEAD refs with tracked agent-history paths: ${publicBranchAndTagAgentHistoryRefs.length}`,
        `Reachable agent-history paths: ${reachableAgentHistory ? "present" : "absent"}`,
        `Non-noreply author records: ${author.records}; distinct identities: ${author.distinctNonNoreply}`,
        `Non-noreply committer records: ${committer.records}; distinct identities: ${committer.distinctNonNoreply}`,
        `Blob versions scanned: ${blobs.blobVersions}`,
        `Email matches: ${blobs.emailMatches}; reserved: ${blobs.reservedEmailMatches}; non-reserved candidate matches: ${blobs.nonReservedEmailMatches}; distinct non-reserved candidates: ${blobs.distinctEmailCandidates}`,
        `JWT-shaped matches: ${blobs.jwtMatches}; GitHub-token-shaped matches: ${blobs.githubTokenMatches}; AWS-key-shaped matches: ${blobs.awsKeyMatches}; private-key markers: ${blobs.privateKeyMarkers}`,
        `Commit-message email matches: ${payloads.commitPayloadEmailMatches}; JWT-shaped matches: ${payloads.commitPayloadJwtMatches}; GitHub-token-shaped matches: ${payloads.commitPayloadGitHubTokenMatches}; AWS-key-shaped matches: ${payloads.commitPayloadAwsKeyMatches}; private-key markers: ${payloads.commitPayloadPrivateKeyMarkers}`,
        `Tag-message email matches: ${payloads.tagPayloadEmailMatches}; JWT-shaped matches: ${payloads.tagPayloadJwtMatches}; GitHub-token-shaped matches: ${payloads.tagPayloadGitHubTokenMatches}; AWS-key-shaped matches: ${payloads.tagPayloadAwsKeyMatches}; private-key markers: ${payloads.tagPayloadPrivateKeyMarkers}`,
        `Automation-state branch: ${automation.present ? "present" : "absent"}; history rows: ${automation.historyRows}; stable SHA-256 pseudonyms: ${automation.stablePseudonyms}`,
      ].join("\n") + "\n",
    );
    return 0;
  } catch (error) {
    if (error instanceof AuditIncompleteError) {
      process.stderr.write(
        "Personal-data audit incomplete: a requested Git ref or reachable object could not be inspected; no audit values were printed.\n",
      );
      return 2;
    }
    process.stderr.write(
      "Personal-data audit incomplete: a Git inspection operation failed; no audit values were printed.\n",
    );
    return 1;
  }
}

const thisFile = path.resolve(fileURLToPath(import.meta.url));
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (thisFile === entryFile) {
  process.exit(main());
}
