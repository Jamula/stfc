#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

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
    });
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
    .filter(Boolean)
    .filter((ref) =>
      ref.startsWith("refs/remotes/origin/") ||
      ref.startsWith("refs/tags/") ||
      ref.startsWith("refs/pull/") ||
      ref.startsWith("refs/remotes/origin/pull/"),
    );
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]);
    refs.push("HEAD");
  } catch {
    // A detached or unborn checkout has no tree to inspect.
  }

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
    .filter(Boolean)
    .filter((ref) =>
      ref.startsWith("refs/remotes/origin/") ||
      ref.startsWith("refs/tags/") ||
      ref.startsWith("refs/pull/") ||
      ref.startsWith("refs/remotes/origin/pull/"),
    );
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    refs.push("HEAD");
  } catch {
    // A detached or unborn checkout has no commit to inspect.
  }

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
    try {
      const tipPaths = git(cwd, ["ls-tree", "-r", "--name-only", "-z", ref])
        .split("\0")
        .filter(Boolean);
      return tipPaths.some(isAgentHistoryPath);
    } catch {
      return false;
    }
  });
}

export function getReachableAgentHistoryRefs(cwd: string): string[] {
  return getResolvedTreeRefs(cwd).filter((ref) => {
    try {
      const tipPaths = git(cwd, ["ls-tree", "-r", "--name-only", "-z", ref])
        .split("\0")
        .filter(Boolean);
      if (tipPaths.some(isAgentHistoryPath)) return true;
      const commitPaths = git(cwd, ["log", "--format=", "--name-only", "-z", ref])
        .split("\0")
        .filter(Boolean);
      return commitPaths.some(isAgentHistoryPath);
    } catch {
      return false;
    }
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

  let batch: Buffer;
  try {
    batch = execFileSync("git", ["cat-file", "--batch"], {
      cwd,
      env: getIsolatedGitEnv(),
      input: `${hashes.join("\n")}\n`,
      maxBuffer: 1024 * 1024 * 1024,
    }) as Buffer;
  } catch {
    throw new Error("Reachable blob inspection failed safely.");
  }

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
    if (headerEnd < 0) {
      throw new Error("A reachable blob batch header was truncated.");
    }
    const header = batch.subarray(position, headerEnd).toString("ascii").trim();
    position = headerEnd + 1;
    const parts = header.split(" ");
    if (parts.length === 2 && parts[1] === "missing") {
      throw new Error("A reachable blob was missing or could not be inspected.");
    }
    if (parts.length < 3 || parts[1] !== "blob") {
      throw new Error("A reachable object header was invalid.");
    }
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("A reachable blob size was invalid.");
    }
    if (position + size > batch.length) {
      throw new Error("A reachable blob body was truncated.");
    }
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
    githubTokenMatches += (text.match(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g) ?? []).length;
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
  let resolvedRef = "";
  for (const candidate of [
    "refs/remotes/origin/automation-state",
    "refs/heads/automation-state",
  ]) {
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
  tagPayloadEmailMatches: number;
  tagPayloadGitHubTokenMatches: number;
} {
  let commitPayloadEmailMatches = 0;
  let commitPayloadGitHubTokenMatches = 0;

  const commitRefs = getResolvedCommitRefs(cwd);
  if (commitRefs.length > 0) {
    const commitPayload = git(cwd, ["log", "--format=%B", ...commitRefs], {
      maxBuffer: 256 * 1024 * 1024,
    });
    commitPayloadEmailMatches += (commitPayload.match(EMAIL_PATTERN) ?? []).length;
    commitPayloadGitHubTokenMatches += (
      commitPayload.match(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g) ?? []
    ).length;
  }

  let tagPayloadEmailMatches = 0;
  let tagPayloadGitHubTokenMatches = 0;
  const tagRefs = git(cwd, [
    "for-each-ref",
    "--format=%(refname)%09%(objecttype)",
    "refs/tags",
  ])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const tagLine of tagRefs) {
    const [tagRef, objectType] = tagLine.split("\t");
    if (!tagRef || objectType !== "tag") continue;
    try {
      const tagPayload = git(cwd, ["cat-file", "-p", tagRef], {
        maxBuffer: 10 * 1024 * 1024,
      });
      tagPayloadEmailMatches += (tagPayload.match(EMAIL_PATTERN) ?? []).length;
      tagPayloadGitHubTokenMatches += (
        tagPayload.match(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g) ?? []
      ).length;
    } catch {
      throw new Error("A Git tag payload could not be inspected safely.");
    }
  }

  return {
    commitPayloadEmailMatches,
    commitPayloadGitHubTokenMatches,
    tagPayloadEmailMatches,
    tagPayloadGitHubTokenMatches,
  };
}

function main(): number {
  const cwd = process.cwd();
  const args = process.argv.slice(2);
  const failOnAgentHistory = args.includes("--fail-on-agent-history");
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
        "fetch",
        "--prune",
        "--tags",
        "--force",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
        "+refs/tags/*:refs/tags/*",
        "+refs/pull/*/head:refs/remotes/origin/pull/*/head",
        "+refs/pull/*/merge:refs/remotes/origin/pull/*/merge",
      ], { maxBuffer: 100 * 1024 * 1024 });
    }

    const agentHistoryRefs = getAgentHistoryRefs(cwd);
    const reachableAgentHistoryRefs = getReachableAgentHistoryRefs(cwd);
    const pullAgentHistoryRefs = agentHistoryRefs.filter((ref) =>
      ref.startsWith("refs/remotes/origin/pull/") ||
      ref.startsWith("refs/pull/"),
    );
    const mainAndTagAgentHistoryRefs = agentHistoryRefs.filter((ref) =>
      ref === "HEAD" ||
      ref === "refs/remotes/origin/main" ||
      ref.startsWith("refs/tags/"),
    );
    const failingAgentHistoryRefs = mainAndTagAgentHistoryRefs;
    const inventoryOnlyAgentHistoryRefs = agentHistoryRefs.filter((ref) =>
      !mainAndTagAgentHistoryRefs.includes(ref) &&
      !pullAgentHistoryRefs.includes(ref),
    );
    if (failOnAgentHistory && failingAgentHistoryRefs.length > 0) {
      process.stderr.write(
        `Personal-data guard failed: ${failingAgentHistoryRefs.length} branch/tag/HEAD ref(s) still carry agent-history paths: ${failingAgentHistoryRefs.join(", ")}\n`,
      );
      return 1;
    }

    const shallow = git(cwd, ["rev-parse", "--is-shallow-repository"]).trim();
    if (shallow === "true") {
      process.stderr.write(
        "Personal-data audit incomplete: checkout history is shallow. Full-history clearance requires an unshallowed checkout.\n",
      );
      return 2;
    }

    const unsupportedTagCount = git(cwd, [
      "for-each-ref",
      "--format=%(objecttype)",
      "refs/tags",
    ])
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => value === "blob" || value === "tree")
      .length;
    if (unsupportedTagCount > 0) {
      process.stderr.write(
        "Personal-data audit incomplete: a tag points to a non-commit object type that cannot be audited by the commit/tag payload scan.\n",
      );
      return 2;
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
    const pullRefCount = git(cwd, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/pull",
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
    const author = getIdentityCounts(cwd, "%ae");
    const committer = getIdentityCounts(cwd, "%ce");
    const blobs = scanBlobEmailAndCredentialSummary(cwd);
    const payloads = scanReachablePayloadSummary(cwd);
    const automation = getAutomationStateSummary(cwd);

    process.stdout.write(
      [
        "Personal-data audit (values redacted)",
        `Remote branch heads: ${branchRefs}`,
        `Tags: ${tagCount}`,
        `Pull refs: ${pullRefCount}`,
        `Reachable commits: ${commitCount}`,
        `Reachable objects: ${reachableObjectCount}`,
        `Refs with tracked agent-history paths: ${agentHistoryRefs.length}`,
        `Failing branch/tag/HEAD refs: ${failingAgentHistoryRefs.length}`,
        `Inventory-only pull refs: ${pullAgentHistoryRefs.length}`,
        `Inventory-only historical branch refs: ${inventoryOnlyAgentHistoryRefs.length}`,
        `Reachable-history agent-history refs: ${reachableAgentHistoryRefs.length}`,
        `Non-noreply author records: ${author.records}; distinct identities: ${author.distinctNonNoreply}`,
        `Non-noreply committer records: ${committer.records}; distinct identities: ${committer.distinctNonNoreply}`,
        `Blob versions scanned: ${blobs.blobVersions}`,
        `Email matches: ${blobs.emailMatches}; reserved: ${blobs.reservedEmailMatches}; non-reserved candidate matches: ${blobs.nonReservedEmailMatches}; distinct non-reserved candidates: ${blobs.distinctEmailCandidates}`,
        `JWT-shaped matches: ${blobs.jwtMatches}; GitHub-token-shaped matches: ${blobs.githubTokenMatches}; AWS-key-shaped matches: ${blobs.awsKeyMatches}; private-key markers: ${blobs.privateKeyMarkers}`,
        `Commit-message email matches: ${payloads.commitPayloadEmailMatches}; fine/classic GitHub-token matches: ${payloads.commitPayloadGitHubTokenMatches}`,
        `Tag-message email matches: ${payloads.tagPayloadEmailMatches}; fine/classic GitHub-token matches: ${payloads.tagPayloadGitHubTokenMatches}`,
        `Automation-state branch: ${automation.present ? "present" : "absent"}; history rows: ${automation.historyRows}; stable SHA-256 pseudonyms: ${automation.stablePseudonyms}`,
      ].join("\n") + "\n",
    );
    return 0;
  } catch {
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
