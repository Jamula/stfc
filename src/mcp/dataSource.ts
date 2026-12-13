/**
 * Strictly read-only data source layer for the STFC companion MCP server.
 *
 * Security invariants:
 *   - Explicit path allowlist: ONLY approved non-secret project artifacts can
 *     be read. Requests for `.env`, `accounts.json`, `data/discord/game-state/`,
 *     R2 media, or any path outside the allowlist are unconditionally rejected.
 *   - Zero write methods exist on this interface or its implementations.
 *   - Never calls any STFC web-store API endpoint or triggers workflows/logins.
 *   - Upstream failures (network, 403/429/5xx, malformed files) resolve to
 *     explicit `status: "unavailable"` with redacted provenance — never
 *     fabricated success.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { DataSourceOrigin, ProvenanceRef } from "./types.ts";
import { isRunResult } from "../../api/src/_lib/dashboard.ts";
import type { RunResult } from "../../shared/contracts/run-result.ts";

export type RepoBranchHint = "main" | "automation-state";

export type MonitoredWorkflow =
  | "redeem"
  | "discord-monitor"
  | "refresh-token"
  | "swa-deploy";

export interface ReadFileOutcome {
  status: "available" | "missing" | "unavailable";
  content?: string;
  observedAt: string | null;
  provenance: ProvenanceRef;
  errorCode?: string;
}

export interface ListDirOutcome {
  status: "available" | "missing" | "unavailable";
  files: string[];
  provenance: ProvenanceRef;
  errorCode?: string;
}

export interface WorkflowRunSnapshot {
  workflow: MonitoredWorkflow;
  runId: number | null;
  correlationId: string | null;
  status: string;
  conclusion: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  trigger: string;
  headBranch?: string | null;
  /** Optional explicit deploy job conclusion (e.g. `swa-deploy` `deploy` job). */
  deployJobConclusion?: string | null;
  /** Optional explicit missing-token block job conclusion for `swa-deploy`. */
  deploymentBlockedJobConclusion?: string | null;
  /** Unexpected failed production-job names alongside the expected block. */
  unexpectedFailedJobNames?: string[];
  /** Machine-readable reason that supplemental workflow-job evidence was unavailable. */
  workflowJobsErrorCode?: string;
  businessResult: RunResult["business_result"] | null;
  url?: string;
}

export interface WorkflowRunsOutcome {
  status: "available" | "unavailable";
  runs: WorkflowRunSnapshot[];
  provenance: ProvenanceRef;
  errorCode?: string;
}

export interface McpDataSource {
  readonly origin: DataSourceOrigin;
  readTextFile(relativePath: string, branchHint: RepoBranchHint): Promise<ReadFileOutcome>;
  listDirectory(relativeDir: "data/digests" | "data/runs", branchHint: RepoBranchHint): Promise<ListDirOutcome>;
  listWorkflowRuns(workflow: MonitoredWorkflow, limit?: number): Promise<WorkflowRunsOutcome>;
}

export class PathNotAllowedError extends Error {
  override readonly name = "PathNotAllowedError";
}

// ── Strict path allowlist ────────────────────────────────────────────────────

const ALLOWED_EXACT_PATHS = new Set<string>([
  "promo-codes.txt",
  "docs/redeem-history.md",
  "data/promo-code-dead.json",
  "data/redeem-degraded-state.json",
  "config/discord-allowlist.json",
  "data/discord/cursors.json",
  "data/discord/candidates.jsonl",
  "data/discord/cooldowns.json",
  "data/discord/suppression.json",
]);

const ALLOWED_DIGEST_RE = /^data\/digests\/\d{4}-\d{2}-\d{2}\.md$/;
const ALLOWED_RUN_ARTIFACT_RE = /^data\/runs\/[A-Za-z0-9_-]+\.json$/;
const ALLOWED_DIRS = new Set<string>(["data/digests", "data/runs"]);

const GITHUB_REPO_URL = "https://github.com/Jamula/stfc";

export function normalizeAndAssertAllowedPath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    normalized.includes("..") ||
    normalized.includes("\0") ||
    (!ALLOWED_EXACT_PATHS.has(normalized) &&
      !ALLOWED_DIGEST_RE.test(normalized) &&
      !ALLOWED_RUN_ARTIFACT_RE.test(normalized))
  ) {
    throw new PathNotAllowedError(`Path is not on the MCP read-only allowlist: ${normalized}`);
  }
  return normalized;
}

function assertAllowedDir(relativeDir: string): "data/digests" | "data/runs" {
  const normalized = relativeDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!ALLOWED_DIRS.has(normalized)) {
    throw new PathNotAllowedError(`Directory is not on the MCP read-only allowlist: ${normalized}`);
  }
  return normalized as "data/digests" | "data/runs";
}

function githubBlobUrl(relativePath: string, ref: string): string {
  return `${GITHUB_REPO_URL}/blob/${encodeURIComponent(ref)}/${relativePath}`;
}

function resolveInsideRoot(rootDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new PathNotAllowedError("Resolved path escaped allowed root directory.");
  }
  return resolvedTarget;
}

/**
 * Verify that neither the target nor any intermediate directory component under
 * `rootDir` is a symlink, and that the canonical realpath remains strictly
 * inside the canonical root directory.
 */
async function assertNoSymlinkEscape(
  rootDir: string,
  relativePath: string,
  expectedKind: "file" | "directory",
): Promise<{ fullPath: string; stat: import("node:fs").Stats }> {
  const resolvedRoot = path.resolve(rootDir);
  const fullPath = resolveInsideRoot(resolvedRoot, relativePath);
  const segments = relativePath.split("/").filter(Boolean);

  let current = resolvedRoot;
  let lastStat: import("node:fs").Stats | null = null;
  for (const segment of segments) {
    current = path.join(current, segment);
    const lstat = await fs.lstat(current);
    if (lstat.isSymbolicLink()) {
      throw new PathNotAllowedError(`Symlink rejected on MCP read-only path: ${relativePath}`);
    }
    lastStat = lstat;
  }

  if (!lastStat) {
    throw new PathNotAllowedError(`Invalid MCP read-only path: ${relativePath}`);
  }
  if (expectedKind === "file" && !lastStat.isFile()) {
    throw new PathNotAllowedError(`Expected regular file on MCP read-only path: ${relativePath}`);
  }
  if (expectedKind === "directory" && !lastStat.isDirectory()) {
    throw new PathNotAllowedError(`Expected directory on MCP read-only path: ${relativePath}`);
  }

  const [realRoot, realTarget] = await Promise.all([
    fs.realpath(resolvedRoot),
    fs.realpath(fullPath),
  ]);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new PathNotAllowedError("Canonical target path escaped allowed root directory.");
  }

  return { fullPath: realTarget, stat: lastStat };
}

// ── LocalFilesystemDataSource ────────────────────────────────────────────────

export interface LocalDataSourceOptions {
  /** Root directory containing static config (`main` checkout). */
  repoRoot: string;
  /**
   * Optional separate root for `automation-state` live artifacts (for example,
   * a detached read-only worktree or staged test snapshot). Falls back to
   * `repoRoot` when omitted.
   */
  stateRoot?: string;
  /** Optional explicit workflow run snapshots (used in tests or staged snapshots). */
  workflowRuns?: Partial<Record<MonitoredWorkflow, WorkflowRunSnapshot[]>>;
}

export class LocalFilesystemDataSource implements McpDataSource {
  readonly origin: DataSourceOrigin = "local";
  private readonly repoRoot: string;
  private readonly stateRoot: string;
  private readonly hasDedicatedStateRoot: boolean;
  private readonly workflowRuns?: Partial<Record<MonitoredWorkflow, WorkflowRunSnapshot[]>>;

  constructor(opts: LocalDataSourceOptions) {
    this.repoRoot = path.resolve(opts.repoRoot);
    this.stateRoot = opts.stateRoot ? path.resolve(opts.stateRoot) : this.repoRoot;
    this.hasDedicatedStateRoot = Boolean(opts.stateRoot);
    this.workflowRuns = opts.workflowRuns;
  }

  private rootFor(branchHint: RepoBranchHint): { root: string; ref: string } {
    if (branchHint === "automation-state" && this.hasDedicatedStateRoot) {
      return { root: this.stateRoot, ref: "automation-state" };
    }
    return { root: this.repoRoot, ref: branchHint === "automation-state" ? "local-checkout" : "main" };
  }

  async readTextFile(relativePath: string, branchHint: RepoBranchHint): Promise<ReadFileOutcome> {
    const safePath = normalizeAndAssertAllowedPath(relativePath);
    const { root, ref } = this.rootFor(branchHint);
    const url = githubBlobUrl(safePath, branchHint);

    try {
      const { fullPath, stat } = await assertNoSymlinkEscape(root, safePath, "file");
      const content = await fs.readFile(fullPath, "utf8");
      const observedAt = Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs).toISOString() : null;
      return {
        status: "available",
        content,
        observedAt,
        provenance: {
          source: safePath,
          origin: "local",
          ref,
          url,
          status: "available",
          observedAt,
        },
      };
    } catch (err) {
      if (err instanceof PathNotAllowedError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          status: "missing",
          observedAt: null,
          provenance: {
            source: safePath,
            origin: "local",
            ref,
            url,
            status: "missing",
            observedAt: null,
            detail: "Artifact not present in local checkout.",
          },
        };
      }
      return {
        status: "unavailable",
        observedAt: null,
        errorCode: "FS_READ_ERROR",
        provenance: {
          source: safePath,
          origin: "local",
          ref,
          url,
          status: "unavailable",
          observedAt: null,
          detail: "Local artifact could not be read.",
        },
      };
    }
  }

  async listDirectory(
    relativeDir: "data/digests" | "data/runs",
    branchHint: RepoBranchHint,
  ): Promise<ListDirOutcome> {
    const safeDir = assertAllowedDir(relativeDir);
    const { root, ref } = this.rootFor(branchHint);
    const url = `${GITHUB_REPO_URL}/tree/${encodeURIComponent(branchHint)}/${safeDir}`;

    try {
      const { fullPath: fullDir } = await assertNoSymlinkEscape(root, safeDir, "directory");
      const entries = await fs.readdir(fullDir, { withFileTypes: true });
      const files = entries
        .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
        .map((entry) => entry.name)
        .filter((name) =>
          safeDir === "data/digests"
            ? /^\d{4}-\d{2}-\d{2}\.md$/.test(name)
            : /^[A-Za-z0-9_-]+\.json$/.test(name),
        )
        .sort();
      return {
        status: "available",
        files,
        provenance: {
          source: safeDir,
          origin: "local",
          ref,
          url,
          status: "available",
          observedAt: null,
        },
      };
    } catch (err) {
      if (err instanceof PathNotAllowedError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          status: "missing",
          files: [],
          provenance: {
            source: safeDir,
            origin: "local",
            ref,
            url,
            status: "missing",
            observedAt: null,
          },
        };
      }
      return {
        status: "unavailable",
        files: [],
        errorCode: "FS_READ_ERROR",
        provenance: {
          source: safeDir,
          origin: "local",
          ref,
          url,
          status: "unavailable",
          observedAt: null,
        },
      };
    }
  }

  async listWorkflowRuns(
    workflow: MonitoredWorkflow,
    limit: number = 10,
  ): Promise<WorkflowRunsOutcome> {
    const cappedLimit = Math.max(1, Math.min(50, limit));
    const url = `${GITHUB_REPO_URL}/actions/workflows/${workflow}.yml`;

    if (this.workflowRuns && workflow in this.workflowRuns) {
      const runs = (this.workflowRuns[workflow] ?? []).slice(0, cappedLimit);
      return {
        status: "available",
        runs,
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "local",
          ref: "staged-runs",
          url,
          status: "available",
          observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
        },
      };
    }

    // Attempt to load committed RunResult artifacts from `data/runs/*.json`.
    const dir = await this.listDirectory("data/runs", "main");
    if (dir.status !== "available" || dir.files.length === 0) {
      return {
        status: "unavailable",
        runs: [],
        errorCode: "WORKFLOW_RUNS_UNAVAILABLE",
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "local",
          ref: "main",
          url,
          status: "unavailable",
          observedAt: null,
          detail: "No live GitHub Actions API or committed data/runs artifacts configured.",
        },
      };
    }

    const snapshots: WorkflowRunSnapshot[] = [];
    for (const file of dir.files) {
      const read = await this.readTextFile(`data/runs/${file}`, "main");
      if (read.status !== "available" || !read.content) continue;
      try {
        const parsed: unknown = JSON.parse(read.content);
        if (!isRunResult(parsed)) continue;
        if (parsed.workflow !== workflow) continue;
        snapshots.push({
          workflow,
          runId: null,
          correlationId: parsed.correlation_id,
          status: "completed",
          conclusion: parsed.conclusion,
          createdAt: parsed.started_at,
          startedAt: parsed.started_at,
          finishedAt: parsed.finished_at,
          trigger: parsed.triggered_by === "schedule" ? "schedule" : "workflow_dispatch",
          businessResult: parsed.business_result,
          url,
        });
      } catch {
        // Ignore malformed individual run artifacts; surface only valid entries.
      }
    }

    snapshots.sort((a, b) => Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt));
    const trimmed = snapshots.slice(0, cappedLimit);
    return {
      status: trimmed.length > 0 ? "available" : "unavailable",
      runs: trimmed,
      provenance: {
        source: `data/runs (${workflow})`,
        origin: "local",
        ref: "main",
        url,
        status: trimmed.length > 0 ? "available" : "unavailable",
        observedAt: trimmed[0]?.finishedAt ?? trimmed[0]?.createdAt ?? null,
        detail:
          trimmed.length > 0
            ? undefined
            : `No committed data/runs artifacts found for workflow "${workflow}".`,
      },
    };
  }
}

// ── GitHubReadOnlyDataSource ─────────────────────────────────────────────────

export interface GitHubDataSourceOptions {
  owner?: string;
  repo?: string;
  token?: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface CacheSlot {
  etag: string;
  body: string;
  fetchedAt: number;
  observedAt: string | null;
  commitSha?: string;
}

interface GitTreeEntry {
  path: string;
  mode: string;
  type: string;
}

interface GitBranchSnapshot {
  commitSha: string;
  entries: Map<string, GitTreeEntry>;
  truncated: boolean;
  fetchedAt: number;
}

class GitHubSnapshotError extends Error {
  constructor(
    readonly status: 404 | number,
    readonly errorCode: string,
    readonly detail: string,
  ) {
    super(detail);
    this.name = "GitHubSnapshotError";
  }
}

export class GitHubReadOnlyDataSource implements McpDataSource {
  readonly origin: DataSourceOrigin = "github_api";
  private readonly owner: string;
  private readonly repo: string;
  private readonly token: string | undefined;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, CacheSlot>();
  private readonly branchSnapshots = new Map<RepoBranchHint, GitBranchSnapshot>();
  private readonly branchSnapshotRequests = new Map<RepoBranchHint, Promise<GitBranchSnapshot>>();

  constructor(opts: GitHubDataSourceOptions = {}) {
    this.owner = opts.owner ?? "Jamula";
    this.repo = opts.repo ?? "stfc";
    this.token = opts.token;
    this.ttlMs = opts.ttlMs ?? 60_000;
    this.timeoutMs = opts.timeoutMs ?? 8_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers(etag?: string): Record<string, string> {
    const out: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "stfc-companion-mcp/0.1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) out["Authorization"] = `Bearer ${this.token}`;
    if (etag) out["If-None-Match"] = etag;
    return out;
  }

  private async fetchSwaJobEvidence(
    runId: number,
  ): Promise<Pick<
    WorkflowRunSnapshot,
    | "deployJobConclusion"
    | "deploymentBlockedJobConclusion"
    | "unexpectedFailedJobNames"
    | "workflowJobsErrorCode"
  >> {
    const jobsUrl =
      `https://api.github.com/repos/${this.owner}/${this.repo}/actions/runs/` +
      `${runId}/jobs?filter=latest&per_page=100`;
    try {
      const response = await this.fetchImpl(jobsUrl, {
        method: "GET",
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return {
          workflowJobsErrorCode:
            response.status === 429 || response.status === 403
              ? "UPSTREAM_RATE_LIMITED"
              : "UPSTREAM_HTTP_ERROR",
        };
      }

      const payload = (await response.json()) as { jobs?: unknown };
      if (!Array.isArray(payload.jobs)) {
        return { workflowJobsErrorCode: "UPSTREAM_SCHEMA_ERROR" };
      }

      let deployJobConclusion: string | null | undefined;
      let deploymentBlockedJobConclusion: string | null | undefined;
      const unexpectedFailedJobNames: string[] = [];
      const failedConclusions = new Set([
        "action_required",
        "cancelled",
        "failure",
        "startup_failure",
        "stale",
        "timed_out",
      ]);
      for (const candidate of payload.jobs) {
        if (!candidate || typeof candidate !== "object") continue;
        const job = candidate as Record<string, unknown>;
        if (typeof job.name !== "string") continue;
        const conclusion =
          typeof job.conclusion === "string" ? job.conclusion : null;
        if (job.name === "deploy") deployJobConclusion = conclusion;
        if (job.name === "deployment-blocked") {
          deploymentBlockedJobConclusion = conclusion;
        }
        if (
          job.name !== "deployment-blocked" &&
          conclusion !== null &&
          failedConclusions.has(conclusion)
        ) {
          unexpectedFailedJobNames.push(job.name);
        }
      }
      return {
        deployJobConclusion,
        deploymentBlockedJobConclusion,
        unexpectedFailedJobNames,
        workflowJobsErrorCode: undefined,
      };
    } catch {
      return { workflowJobsErrorCode: "UPSTREAM_NETWORK_ERROR" };
    }
  }

  private async loadBranchSnapshot(branchHint: RepoBranchHint): Promise<GitBranchSnapshot> {
    const cached = this.branchSnapshots.get(branchHint);
    if (cached && this.ttlMs > 0 && Date.now() - cached.fetchedAt < this.ttlMs) return cached;

    const pending = this.branchSnapshotRequests.get(branchHint);
    if (pending) return pending;

    const request = this.fetchBranchSnapshot(branchHint);
    this.branchSnapshotRequests.set(branchHint, request);
    try {
      const snapshot = await request;
      this.branchSnapshots.set(branchHint, snapshot);
      return snapshot;
    } finally {
      this.branchSnapshotRequests.delete(branchHint);
    }
  }

  private async fetchBranchSnapshot(branchHint: RepoBranchHint): Promise<GitBranchSnapshot> {
    const refUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/git/ref/heads/${encodeURIComponent(branchHint)}`;
    const refResponse = await this.fetchImpl(refUrl, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!refResponse.ok) {
      throw new GitHubSnapshotError(
        refResponse.status,
        refResponse.status === 429 || refResponse.status === 403
          ? "UPSTREAM_RATE_LIMITED"
          : refResponse.status === 404
            ? "UPSTREAM_NOT_FOUND"
            : "UPSTREAM_HTTP_ERROR",
        `GitHub ref API returned HTTP ${refResponse.status}.`,
      );
    }
    const refPayload = (await refResponse.json()) as {
      object?: { sha?: unknown };
    };
    const commitSha =
      typeof refPayload.object?.sha === "string" ? refPayload.object.sha : "";
    if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
      throw new GitHubSnapshotError(
        502,
        "UPSTREAM_SCHEMA_ERROR",
        "GitHub ref API returned an invalid commit SHA.",
      );
    }

    const treeUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/git/trees/${commitSha}?recursive=1`;
    const treeResponse = await this.fetchImpl(treeUrl, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!treeResponse.ok) {
      throw new GitHubSnapshotError(
        treeResponse.status,
        treeResponse.status === 429 || treeResponse.status === 403
          ? "UPSTREAM_RATE_LIMITED"
          : "UPSTREAM_HTTP_ERROR",
        `GitHub tree API returned HTTP ${treeResponse.status}.`,
      );
    }
    const treePayload = (await treeResponse.json()) as {
      truncated?: unknown;
      tree?: unknown;
    };
    if (!Array.isArray(treePayload.tree)) {
      throw new GitHubSnapshotError(
        502,
        "UPSTREAM_SCHEMA_ERROR",
        "GitHub tree API response lacked a tree array.",
      );
    }

    const entries = new Map<string, GitTreeEntry>();
    for (const value of treePayload.tree) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (
        typeof entry.path === "string" &&
        typeof entry.mode === "string" &&
        typeof entry.type === "string"
      ) {
        entries.set(entry.path, {
          path: entry.path,
          mode: entry.mode,
          type: entry.type,
        });
      }
    }
    return {
      commitSha,
      entries,
      truncated: treePayload.truncated === true,
      fetchedAt: Date.now(),
    };
  }

  async readTextFile(relativePath: string, branchHint: RepoBranchHint): Promise<ReadFileOutcome> {
    const safePath = normalizeAndAssertAllowedPath(relativePath);
    const cacheKey = `file:${branchHint}:${safePath}`;
    const webUrl = `https://github.com/${this.owner}/${this.repo}/blob/${encodeURIComponent(branchHint)}/${safePath}`;

    const cached = this.cache.get(cacheKey);
    const now = Date.now();
    if (cached && this.ttlMs > 0 && now - cached.fetchedAt < this.ttlMs) {
      return {
        status: "available",
        content: cached.body,
        observedAt: cached.observedAt,
        provenance: {
          source: safePath,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "available",
          observedAt: cached.observedAt,
        },
      };
    }

    try {
      const snapshot = await this.loadBranchSnapshot(branchHint);
      const treeEntry = snapshot.entries.get(safePath);
      if (!treeEntry) {
        if (snapshot.truncated) {
          return {
            status: "unavailable",
            observedAt: null,
            errorCode: "UPSTREAM_TREE_TRUNCATED",
            provenance: {
              source: safePath,
              origin: "github_api",
              ref: branchHint,
              url: webUrl,
              status: "unavailable",
              observedAt: null,
              detail: "GitHub tree response was truncated before the allowlisted path could be verified.",
            },
          };
        }
        return {
          status: "missing",
          observedAt: null,
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "missing",
            observedAt: null,
          },
        };
      }
      if (treeEntry.type !== "blob" || treeEntry.mode === "120000") {
        return {
          status: "unavailable",
          observedAt: null,
          errorCode: "UPSTREAM_PATH_UNSAFE",
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail: "Allowlisted path is not a regular Git blob.",
          },
        };
      }

      const reusableEtag = cached?.commitSha === snapshot.commitSha ? cached.etag : undefined;
      const apiUrl =
        `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${safePath}` +
        `?ref=${encodeURIComponent(snapshot.commitSha)}`;
      const res = await this.fetchImpl(apiUrl, {
        method: "GET",
        headers: this.headers(reusableEtag),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 304 && cached) {
        this.cache.set(cacheKey, { ...cached, fetchedAt: now });
        return {
          status: "available",
          content: cached.body,
          observedAt: cached.observedAt,
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "available",
            observedAt: cached.observedAt,
          },
        };
      }

      if (res.status === 404) {
        return {
          status: "missing",
          observedAt: null,
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "missing",
            observedAt: null,
          },
        };
      }

      if (!res.ok) {
        return {
          status: "unavailable",
          observedAt: null,
          errorCode: res.status === 429 || res.status === 403 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_HTTP_ERROR",
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail: `GitHub Contents API returned HTTP ${res.status}.`,
          },
        };
      }

      const raw = (await res.json()) as { content?: unknown; encoding?: unknown };
      if (raw.encoding !== "base64" || typeof raw.content !== "string") {
        return {
          status: "unavailable",
          observedAt: null,
          errorCode: "UPSTREAM_SCHEMA_ERROR",
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail:
              raw.encoding === "none"
                ? "GitHub Contents API omitted inline base64 content (file exceeds 1 MiB inline limit)."
                : "GitHub Contents API response lacked base64-encoded file content.",
          },
        };
      }

      const content = Buffer.from(raw.content.replace(/\n/g, ""), "base64").toString("utf8");
      const lastModHeader = res.headers.get("last-modified");
      const observedAt =
        lastModHeader && Number.isFinite(Date.parse(lastModHeader))
          ? new Date(lastModHeader).toISOString()
          : null;
      this.cache.set(cacheKey, {
        etag: res.headers.get("etag") ?? "",
        body: content,
        fetchedAt: now,
        observedAt,
        commitSha: snapshot.commitSha,
      });

      return {
        status: "available",
        content,
        observedAt,
        provenance: {
          source: safePath,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "available",
          observedAt,
        },
      };
    } catch (err) {
      if (err instanceof GitHubSnapshotError) {
        return {
          status: err.status === 404 ? "missing" : "unavailable",
          observedAt: null,
          ...(err.status === 404 ? {} : { errorCode: err.errorCode }),
          provenance: {
            source: safePath,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: err.status === 404 ? "missing" : "unavailable",
            observedAt: null,
            detail: err.detail,
          },
        };
      }
      return {
        status: "unavailable",
        observedAt: null,
        errorCode: "UPSTREAM_NETWORK_ERROR",
        provenance: {
          source: safePath,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "unavailable",
          observedAt: null,
          detail: "GitHub Contents API request failed or timed out.",
        },
      };
    }
  }

  async listDirectory(
    relativeDir: "data/digests" | "data/runs",
    branchHint: RepoBranchHint,
  ): Promise<ListDirOutcome> {
    const safeDir = assertAllowedDir(relativeDir);
    const cacheKey = `dir:${branchHint}:${safeDir}`;
    const webUrl = `https://github.com/${this.owner}/${this.repo}/tree/${encodeURIComponent(branchHint)}/${safeDir}`;
    const apiUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${safeDir}?ref=${encodeURIComponent(branchHint)}`;

    const cached = this.cache.get(cacheKey);
    const now = Date.now();
    if (cached && this.ttlMs > 0 && now - cached.fetchedAt < this.ttlMs) {
      return {
        status: "available",
        files: JSON.parse(cached.body) as string[],
        provenance: {
          source: safeDir,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "available",
          observedAt: cached.observedAt,
        },
      };
    }

    try {
      const res = await this.fetchImpl(apiUrl, {
        method: "GET",
        headers: this.headers(cached?.etag),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 304 && cached) {
        this.cache.set(cacheKey, { ...cached, fetchedAt: now });
        return {
          status: "available",
          files: JSON.parse(cached.body) as string[],
          provenance: {
            source: safeDir,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "available",
            observedAt: cached.observedAt,
          },
        };
      }

      if (res.status === 404) {
        return {
          status: "missing",
          files: [],
          provenance: {
            source: safeDir,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "missing",
            observedAt: null,
          },
        };
      }

      if (!res.ok) {
        return {
          status: "unavailable",
          files: [],
          errorCode: res.status === 429 || res.status === 403 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_HTTP_ERROR",
          provenance: {
            source: safeDir,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail: `GitHub Contents API returned HTTP ${res.status}.`,
          },
        };
      }

      const raw: unknown = await res.json();
      if (!Array.isArray(raw)) {
        return {
          status: "unavailable",
          files: [],
          errorCode: "UPSTREAM_SCHEMA_ERROR",
          provenance: {
            source: safeDir,
            origin: "github_api",
            ref: branchHint,
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail: "GitHub Contents API directory response was not an array.",
          },
        };
      }
      const files = raw
        .filter((entry) => entry.type === "file" && typeof entry.name === "string")
        .map((entry) => entry.name as string)
        .filter((name) =>
          safeDir === "data/digests"
            ? /^\d{4}-\d{2}-\d{2}\.md$/.test(name)
            : /^[A-Za-z0-9_-]+\.json$/.test(name),
        )
        .sort();

      this.cache.set(cacheKey, {
        etag: res.headers.get("etag") ?? "",
        body: JSON.stringify(files),
        fetchedAt: now,
        observedAt: null,
      });

      return {
        status: "available",
        files,
        provenance: {
          source: safeDir,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "available",
          observedAt: null,
        },
      };
    } catch {
      return {
        status: "unavailable",
        files: [],
        errorCode: "UPSTREAM_NETWORK_ERROR",
        provenance: {
          source: safeDir,
          origin: "github_api",
          ref: branchHint,
          url: webUrl,
          status: "unavailable",
          observedAt: null,
          detail: "GitHub Contents API directory listing failed or timed out.",
        },
      };
    }
  }

  async listWorkflowRuns(
    workflow: MonitoredWorkflow,
    limit: number = 10,
  ): Promise<WorkflowRunsOutcome> {
    const cappedLimit = Math.max(1, Math.min(50, limit));
    const cacheKey = `runs:${workflow}:${cappedLimit}`;
    const webUrl = `https://github.com/${this.owner}/${this.repo}/actions/workflows/${workflow}.yml`;
    const apiUrl = `https://api.github.com/repos/${this.owner}/${this.repo}/actions/workflows/${workflow}.yml/runs?per_page=${cappedLimit}`;

    const cached = this.cache.get(cacheKey);
    const now = Date.now();
    if (cached && this.ttlMs > 0 && now - cached.fetchedAt < this.ttlMs) {
      const runs = JSON.parse(cached.body) as WorkflowRunSnapshot[];
      return {
        status: "available",
        runs,
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "github_api",
          ref: "actions",
          url: webUrl,
          status: "available",
          observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
        },
      };
    }

    try {
      const res = await this.fetchImpl(apiUrl, {
        method: "GET",
        headers: this.headers(cached?.etag),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 304 && cached) {
        const runs = JSON.parse(cached.body) as WorkflowRunSnapshot[];
        if (workflow === "swa-deploy") {
          const latestProductionRun = runs.find(
            (run) =>
              run.trigger === "push" &&
              (run.headBranch === undefined ||
                run.headBranch === null ||
                run.headBranch === "main") &&
              run.runId !== null,
          );
          if (
            latestProductionRun?.runId !== null &&
            latestProductionRun?.runId !== undefined &&
            (latestProductionRun.workflowJobsErrorCode !== undefined ||
              latestProductionRun.deployJobConclusion === undefined ||
              latestProductionRun.deployJobConclusion === null ||
              latestProductionRun.deploymentBlockedJobConclusion === undefined ||
              latestProductionRun.deploymentBlockedJobConclusion === null ||
              latestProductionRun.unexpectedFailedJobNames === undefined)
          ) {
            Object.assign(
              latestProductionRun,
              await this.fetchSwaJobEvidence(latestProductionRun.runId),
            );
          }
        }
        this.cache.set(cacheKey, {
          ...cached,
          body: JSON.stringify(runs),
          fetchedAt: now,
          observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
        });
        return {
          status: "available",
          runs,
          provenance: {
            source: `actions:${workflow}.yml`,
            origin: "github_api",
            ref: "actions",
            url: webUrl,
            status: "available",
            observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
          },
        };
      }

      if (!res.ok) {
        return {
          status: "unavailable",
          runs: [],
          errorCode: res.status === 429 || res.status === 403 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_HTTP_ERROR",
          provenance: {
            source: `actions:${workflow}.yml`,
            origin: "github_api",
            ref: "actions",
            url: webUrl,
            status: "unavailable",
            observedAt: null,
            detail: `GitHub Actions API returned HTTP ${res.status}.`,
          },
        };
      }

      const raw = (await res.json()) as { workflow_runs?: unknown };
      if (!Array.isArray(raw.workflow_runs)) {
        return {
          status: "unavailable",
          runs: [],
          errorCode: "UPSTREAM_SCHEMA_ERROR",
          provenance: {
            source: `actions:${workflow}.yml`,
            origin: "github_api",
            ref: "actions",
            url: webUrl,
            status: "unavailable",
            observedAt: null,
          },
        };
      }

      const runs: WorkflowRunSnapshot[] = [];
      for (const item of raw.workflow_runs.slice(0, cappedLimit)) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (typeof r.id !== "number" || typeof r.created_at !== "string" || typeof r.status !== "string") {
          continue;
        }
        const displayTitle = typeof r.display_title === "string" ? r.display_title : "";
        const corrMatch = /(?:^|\s)correlation_id=([A-Za-z0-9_-]+)(?=\s|$)/.exec(displayTitle);
        runs.push({
          workflow,
          runId: r.id,
          correlationId: corrMatch?.[1] ?? null,
          status: r.status,
          conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
          createdAt: r.created_at,
          startedAt: typeof r.run_started_at === "string" ? r.run_started_at : null,
          finishedAt: typeof r.updated_at === "string" ? r.updated_at : null,
          trigger: typeof r.event === "string" ? r.event : "unknown",
          headBranch: typeof r.head_branch === "string" ? r.head_branch : null,
          businessResult: null,
          url: typeof r.html_url === "string" ? r.html_url : webUrl,
        });
      }

      if (workflow === "swa-deploy") {
        const latestProductionRun = runs.find(
          (run) =>
            run.trigger === "push" &&
            (run.headBranch === undefined ||
              run.headBranch === null ||
              run.headBranch === "main") &&
            run.runId !== null,
        );
        if (latestProductionRun?.runId !== null && latestProductionRun?.runId !== undefined) {
          Object.assign(
            latestProductionRun,
            await this.fetchSwaJobEvidence(latestProductionRun.runId),
          );
        }
      }

      this.cache.set(cacheKey, {
        etag: res.headers.get("etag") ?? "",
        body: JSON.stringify(runs),
        fetchedAt: now,
        observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
      });

      return {
        status: "available",
        runs,
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "github_api",
          ref: "actions",
          url: webUrl,
          status: "available",
          observedAt: runs[0]?.finishedAt ?? runs[0]?.createdAt ?? null,
        },
      };
    } catch {
      return {
        status: "unavailable",
        runs: [],
        errorCode: "UPSTREAM_NETWORK_ERROR",
        provenance: {
          source: `actions:${workflow}.yml`,
          origin: "github_api",
          ref: "actions",
          url: webUrl,
          status: "unavailable",
          observedAt: null,
          detail: "GitHub Actions API request failed or timed out.",
        },
      };
    }
  }
}
