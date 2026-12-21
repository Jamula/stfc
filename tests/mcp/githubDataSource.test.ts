import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubReadOnlyDataSource } from "../../src/mcp/dataSource.ts";

const SHA = "a".repeat(40);
const FILE = "data/promo-code-dead.json";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function githubFetch(routes: Record<string, Response | (() => Response)>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const match = Object.entries(routes).find(([needle]) => url.includes(needle));
    if (!match) throw new Error(`unexpected GitHub URL ${url}`);
    const body = match[1];
    return typeof body === "function" ? body() : body;
  }) as typeof fetch;
}

function treeFor(path: string, type = "blob", mode = "100644") {
  return jsonResponse({
    truncated: false,
    tree: [{ path, mode, type }],
  });
}

describe("GitHubReadOnlyDataSource", () => {
  it("reads an allowlisted blob and serves the cached copy", async () => {
    let contentsCalls = 0;
    const source = new GitHubReadOnlyDataSource({
      owner: "Example",
      repo: "fixture",
      token: "fixture-token",
      ttlMs: 60_000,
      timeoutMs: 1_000,
      fetchImpl: githubFetch({
        "/git/ref/heads/main": jsonResponse({ object: { sha: SHA } }),
        "/git/trees/": treeFor(FILE),
        "/contents/data/promo-code-dead.json": () => {
          contentsCalls += 1;
          return jsonResponse(
            { encoding: "base64", content: Buffer.from('{"ok":true}').toString("base64") },
            200,
            { etag: "etag-1", "last-modified": "Fri, 01 May 2026 00:00:00 GMT" },
          );
        },
      }),
    });

    const first = await source.readTextFile(FILE, "main");
    const second = await source.readTextFile(FILE, "main");
    assert.equal(first.status, "available");
    if (first.status === "available") assert.equal(first.content, '{"ok":true}');
    assert.equal(second.status, "available");
    assert.equal(contentsCalls, 1);
  });

  it("fails closed on missing refs, unsafe blobs, truncated trees, and bad contents", async () => {
    const missing = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({ "/git/ref/heads/main": jsonResponse({ message: "missing" }, 404) }),
    });
    const missingFile = await missing.readTextFile(FILE, "main");
    assert.equal(missingFile.status, "missing");

    const limited = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({ "/git/ref/heads/automation-state": jsonResponse({}, 429) }),
    });
    const limitedFile = await limited.readTextFile(FILE, "automation-state");
    assert.equal(limitedFile.status, "unavailable");
    if (limitedFile.status === "unavailable") assert.equal(limitedFile.errorCode, "UPSTREAM_RATE_LIMITED");

    const badSha = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({ "/git/ref/heads/main": jsonResponse({ object: { sha: "nope" } }) }),
    });
    const badShaFile = await badSha.readTextFile(FILE, "main");
    assert.equal(badShaFile.status, "unavailable");
    if (badShaFile.status === "unavailable") assert.equal(badShaFile.errorCode, "UPSTREAM_SCHEMA_ERROR");

    const symlink = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({
        "/git/ref/heads/main": jsonResponse({ object: { sha: SHA } }),
        "/git/trees/": treeFor(FILE, "blob", "120000"),
      }),
    });
    const unsafe = await symlink.readTextFile(FILE, "main");
    assert.equal(unsafe.status, "unavailable");
    if (unsafe.status === "unavailable") assert.equal(unsafe.errorCode, "UPSTREAM_PATH_UNSAFE");

    const truncated = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({
        "/git/ref/heads/main": jsonResponse({ object: { sha: SHA } }),
        "/git/trees/": jsonResponse({ truncated: true, tree: [] }),
      }),
    });
    const hidden = await truncated.readTextFile(FILE, "main");
    assert.equal(hidden.status, "unavailable");
    if (hidden.status === "unavailable") assert.equal(hidden.errorCode, "UPSTREAM_TREE_TRUNCATED");

    const schema = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({
        "/git/ref/heads/main": jsonResponse({ object: { sha: SHA } }),
        "/git/trees/": treeFor(FILE),
        "/contents/": jsonResponse({ encoding: "none" }),
      }),
    });
    const oversized = await schema.readTextFile(FILE, "main");
    assert.equal(oversized.status, "unavailable");
    if (oversized.status === "unavailable") assert.equal(oversized.errorCode, "UPSTREAM_SCHEMA_ERROR");
  });

  it("lists digest files and reports workflow runs, including deploy job evidence", async () => {
    const source = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      timeoutMs: 1_000,
      fetchImpl: githubFetch({
        "/contents/data/digests": jsonResponse([
          { name: "2026-05-01.md", type: "file" },
          { name: "notes.txt", type: "file" },
          { name: "nested", type: "dir" },
        ]),
        "/actions/workflows/swa-deploy.yml/runs": jsonResponse({
          workflow_runs: [{
            id: 42,
            created_at: "2026-05-01T00:00:00Z",
            updated_at: "2026-05-01T00:05:00Z",
            status: "completed",
            conclusion: "success",
            event: "push",
            head_branch: "main",
            display_title: "deploy correlation_id=run-42",
            html_url: "https://github.com/Example/fixture/actions/runs/42",
          }, null, { id: "bad" }],
        }, 200, { etag: "runs-etag" }),
        "/actions/runs/42/jobs": jsonResponse({
          jobs: [
            { name: "deploy", conclusion: "success" },
            { name: "deployment-blocked", conclusion: null },
            { name: "lint", conclusion: "failure" },
            { name: 12 },
            null,
          ],
        }),
      }),
    });

    const listed = await source.listDirectory("data/digests", "main");
    assert.equal(listed.status, "available");
    if (listed.status === "available") assert.deepEqual(listed.files, ["2026-05-01.md"]);

    const missingDir = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({ "/contents/data/runs": jsonResponse({}, 404) }),
    });
    assert.equal((await missingDir.listDirectory("data/runs", "main")).status, "missing");

    const runs = await source.listWorkflowRuns("swa-deploy", 0);
    assert.equal(runs.status, "available");
    if (runs.status === "available") {
      assert.equal(runs.runs.length, 1);
      assert.equal(runs.runs[0]?.correlationId, "run-42");
      assert.equal(runs.runs[0]?.deployJobConclusion, "success");
      assert.deepEqual(runs.runs[0]?.unexpectedFailedJobNames, ["lint"]);
    }

    const rateLimited = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: githubFetch({
        "/actions/workflows/redeem.yml/runs": jsonResponse({}, 403),
      }),
    });
    const denied = await rateLimited.listWorkflowRuns("redeem", 10);
    assert.equal(denied.status, "unavailable");
    if (denied.status === "unavailable") assert.equal(denied.errorCode, "UPSTREAM_RATE_LIMITED");

    const broken = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    const failed = await broken.listWorkflowRuns("discord-monitor", 10);
    assert.equal(failed.status, "unavailable");
    if (failed.status === "unavailable") assert.equal(failed.errorCode, "UPSTREAM_NETWORK_ERROR");
  });
});
