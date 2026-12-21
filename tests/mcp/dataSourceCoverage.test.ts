import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubReadOnlyDataSource } from "../../src/mcp/dataSource.ts";

const SHA = "b".repeat(40);
const FILE = "promo-codes.txt";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function refResponse(sha = SHA): Response {
  return jsonResponse({ object: { sha } });
}

function treeResponse(paths: string[], truncated = false): Response {
  return jsonResponse({
    truncated,
    tree: paths.map((path) => ({ path, mode: "100644", type: "blob" })),
  });
}

function runList(): unknown {
  return {
    workflow_runs: [
      {
        id: 7,
        created_at: "2026-05-01T00:00:00Z",
        updated_at: "2026-05-01T00:05:00Z",
        status: "completed",
        conclusion: "success",
        event: "push",
        head_branch: "main",
        html_url: "https://github.com/Example/fixture/actions/runs/7",
      },
    ],
  };
}

function fetchBy(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as typeof fetch;
}

describe("GitHubReadOnlyDataSource coverage gaps", () => {
  it("fails closed on ref, tree, contents, and jobs upstream errors", async () => {
    const refHttp = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return jsonResponse({ message: "boom" }, 500);
        throw new Error(url);
      }),
    });
    const refFile = await refHttp.readTextFile(FILE, "main");
    assert.equal(refFile.status, "unavailable");
    if (refFile.status === "unavailable") assert.equal(refFile.errorCode, "UPSTREAM_HTTP_ERROR");

    const treeLimited = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return jsonResponse({}, 429);
        throw new Error(url);
      }),
    });
    const treeLimitedFile = await treeLimited.readTextFile(FILE, "automation-state");
    assert.equal(treeLimitedFile.status, "unavailable");
    if (treeLimitedFile.status === "unavailable") {
      assert.equal(treeLimitedFile.errorCode, "UPSTREAM_RATE_LIMITED");
    }

    const treeHttp = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return jsonResponse({}, 502);
        throw new Error(url);
      }),
    });
    const treeHttpFile = await treeHttp.readTextFile(FILE, "main");
    assert.equal(treeHttpFile.status, "unavailable");
    if (treeHttpFile.status === "unavailable") assert.equal(treeHttpFile.errorCode, "UPSTREAM_HTTP_ERROR");

    const treeSchema = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return jsonResponse({ tree: {} });
        throw new Error(url);
      }),
    });
    const treeSchemaFile = await treeSchema.readTextFile(FILE, "main");
    assert.equal(treeSchemaFile.status, "unavailable");
    if (treeSchemaFile.status === "unavailable") assert.equal(treeSchemaFile.errorCode, "UPSTREAM_SCHEMA_ERROR");

    const missingBlob = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return treeResponse(["docs/redeem-history.md"], false);
        throw new Error(url);
      }),
    });
    const missing = await missingBlob.readTextFile(FILE, "main");
    assert.equal(missing.status, "missing");

    const badEncoding = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return treeResponse([FILE]);
        if (url.includes("/contents/")) return jsonResponse({ encoding: "utf-8", content: "hi" });
        throw new Error(url);
      }),
    });
    const encoded = await badEncoding.readTextFile(FILE, "main");
    assert.equal(encoded.status, "unavailable");
    if (encoded.status === "unavailable") {
      assert.equal(encoded.errorCode, "UPSTREAM_SCHEMA_ERROR");
      assert.match(encoded.provenance.detail ?? "", /base64/);
    }

    const network = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(async (url) => {
        if (url.includes("/git/ref/")) return refResponse();
        if (url.includes("/git/trees/")) return treeResponse([FILE]);
        throw new Error("contents timed out");
      }),
    });
    const timedOut = await network.readTextFile(FILE, "main");
    assert.equal(timedOut.status, "unavailable");
    if (timedOut.status === "unavailable") assert.equal(timedOut.errorCode, "UPSTREAM_NETWORK_ERROR");
  });

  it("caches directory listings, revalidates 304s, and filters run artifacts", async () => {
    let dirCalls = 0;
    const cached = new GitHubReadOnlyDataSource({
      ttlMs: 60_000,
      fetchImpl: fetchBy((url) => {
        dirCalls += 1;
        assert.match(url, /contents\/data\/digests/);
        return jsonResponse(
          [
            { name: "2026-05-01.md", type: "file" },
            { name: "notes.txt", type: "file" },
          ],
          200,
          { etag: "dir-etag" },
        );
      }),
    });
    const first = await cached.listDirectory("data/digests", "main");
    const second = await cached.listDirectory("data/digests", "main");
    assert.equal(dirCalls, 1);
    assert.equal(first.status, "available");
    assert.equal(second.status, "available");
    if (second.status === "available") assert.deepEqual(second.files, ["2026-05-01.md"]);

    let revalidated = 0;
    const stale = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url, init) => {
        revalidated += 1;
        if (revalidated === 1) {
          return jsonResponse([{ name: "run-1.json", type: "file" }, { name: "bad name.json", type: "file" }], 200, {
            etag: "runs-dir",
          });
        }
        assert.match(String((init?.headers as Record<string, string>)["If-None-Match"]), /runs-dir/);
        assert.match(url, /contents\/data\/runs/);
        return new Response(null, { status: 304 });
      }),
    });
    const listed = await stale.listDirectory("data/runs", "automation-state");
    const again = await stale.listDirectory("data/runs", "automation-state");
    assert.equal(listed.status, "available");
    assert.equal(again.status, "available");
    if (again.status === "available") assert.deepEqual(again.files, ["run-1.json"]);

    const limited = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(() => jsonResponse({}, 429)),
    });
    const limitedDir = await limited.listDirectory("data/digests", "main");
    assert.equal(limitedDir.status, "unavailable");
    if (limitedDir.status === "unavailable") assert.equal(limitedDir.errorCode, "UPSTREAM_RATE_LIMITED");

    const httpError = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(() => jsonResponse({}, 500)),
    });
    const httpDir = await httpError.listDirectory("data/runs", "main");
    assert.equal(httpDir.status, "unavailable");
    if (httpDir.status === "unavailable") assert.equal(httpDir.errorCode, "UPSTREAM_HTTP_ERROR");

    const broken = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(() => {
        throw new Error("directory timed out");
      }),
    });
    const failed = await broken.listDirectory("data/digests", "main");
    assert.equal(failed.status, "unavailable");
    if (failed.status === "unavailable") assert.equal(failed.errorCode, "UPSTREAM_NETWORK_ERROR");
  });

  it("caches workflow runs and refetches incomplete SWA job evidence after 304", async () => {
    let runCalls = 0;
    const cached = new GitHubReadOnlyDataSource({
      ttlMs: 60_000,
      fetchImpl: fetchBy((url) => {
        runCalls += 1;
        assert.match(url, /workflows\/redeem.yml\/runs/);
        return jsonResponse(runList(), 200, { etag: "runs" });
      }),
    });
    const first = await cached.listWorkflowRuns("redeem", 3);
    const second = await cached.listWorkflowRuns("redeem", 3);
    assert.equal(runCalls, 1);
    assert.equal(second.status, "available");
    if (first.status === "available" && second.status === "available") {
      assert.equal(second.runs[0]?.runId, first.runs[0]?.runId);
    }

    const schema = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(() => jsonResponse({ workflow_runs: {} })),
    });
    const badSchema = await schema.listWorkflowRuns("discord-monitor", 5);
    assert.equal(badSchema.status, "unavailable");
    if (badSchema.status === "unavailable") assert.equal(badSchema.errorCode, "UPSTREAM_SCHEMA_ERROR");

    const skipped = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/jobs")) return jsonResponse({ jobs: [] });
        return jsonResponse({
          workflow_runs: [
            { id: "bad" },
            null,
            {
              id: 9,
              created_at: "2026-05-02T00:00:00Z",
              status: "completed",
              conclusion: "success",
              event: "workflow_dispatch",
              head_branch: "main",
            },
          ],
        });
      }),
    });
    const partial = await skipped.listWorkflowRuns("refresh-token", 10);
    assert.equal(partial.status, "available");
    if (partial.status === "available") {
      assert.equal(partial.runs.length, 1);
      assert.equal(partial.runs[0]?.runId, 9);
    }

    let jobsCalls = 0;
    const refetchUndefined = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/jobs")) {
          jobsCalls += 1;
          return jsonResponse({ jobs: [{ name: "deploy", conclusion: "success" }] });
        }
        if (jobsCalls === 0) return jsonResponse(runList(), 200, { etag: "swa" });
        return new Response(null, { status: 304, headers: { etag: "swa" } });
      }),
    });
    await refetchUndefined.listWorkflowRuns("swa-deploy", 4);
    await refetchUndefined.listWorkflowRuns("swa-deploy", 4);
    assert.equal(jobsCalls, 2);

    let nullJobs = 0;
    const refetchNull = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/jobs")) {
          nullJobs += 1;
          return jsonResponse({
            jobs: [
              { name: "deploy", conclusion: "success" },
              { name: "deployment-blocked", conclusion: null },
            ],
          });
        }
        if (nullJobs === 0) return jsonResponse(runList(), 200, { etag: "swa-null" });
        return new Response(null, { status: 304 });
      }),
    });
    await refetchNull.listWorkflowRuns("swa-deploy", 4);
    await refetchNull.listWorkflowRuns("swa-deploy", 4);
    assert.equal(nullJobs, 2);

    const jobsHttp = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/jobs")) return jsonResponse({}, 500);
        return jsonResponse(runList());
      }),
    });
    const jobsHttpRuns = await jobsHttp.listWorkflowRuns("swa-deploy", 2);
    assert.equal(jobsHttpRuns.status, "available");
    if (jobsHttpRuns.status === "available") {
      assert.equal(jobsHttpRuns.runs[0]?.workflowJobsErrorCode, "UPSTREAM_HTTP_ERROR");
    }

    const jobsSchema = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy((url) => {
        if (url.includes("/jobs")) return jsonResponse({ jobs: { deploy: "success" } });
        return jsonResponse(runList());
      }),
    });
    const jobsSchemaRuns = await jobsSchema.listWorkflowRuns("swa-deploy", 2);
    if (jobsSchemaRuns.status === "available") {
      assert.equal(jobsSchemaRuns.runs[0]?.workflowJobsErrorCode, "UPSTREAM_SCHEMA_ERROR");
    }

    const jobsNetwork = new GitHubReadOnlyDataSource({
      ttlMs: 0,
      fetchImpl: fetchBy(async (url) => {
        if (url.includes("/jobs")) throw new Error("jobs timed out");
        return jsonResponse(runList());
      }),
    });
    const jobsNetworkRuns = await jobsNetwork.listWorkflowRuns("swa-deploy", 2);
    if (jobsNetworkRuns.status === "available") {
      assert.equal(jobsNetworkRuns.runs[0]?.workflowJobsErrorCode, "UPSTREAM_NETWORK_ERROR");
    }
  });
});
