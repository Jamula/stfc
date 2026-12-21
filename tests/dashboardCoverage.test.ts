import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RunResult } from "../shared/contracts/run-result.ts";
import {
  isRunResult,
  loadDashboard,
  mergeRuns,
  parseActions,
} from "../api/src/_lib/dashboard.ts";
import { _clearCache } from "../api/src/_lib/github-raw.ts";

const originalFetch = globalThis.fetch;

function result(workflow: RunResult["workflow"]): RunResult {
  const base = {
    schema_version: "1" as const,
    correlation_id: "job_shared",
    triggered_by: "alice",
    reason: null,
    started_at: "2026-10-30T12:00:00+00:00",
    finished_at: "2026-10-30T12:01:00Z",
    duration_ms: 60_000,
    conclusion: "success" as const,
    workflow,
  };
  if (workflow === "redeem") {
    return { ...base, workflow, business_result: { claimed: 1, redeemed: 1, infra_errors: [] } };
  }
  if (workflow === "discord-monitor") {
    return { ...base, workflow, business_result: { digests_added: 1, codes_extracted: 1, infra_errors: [] } };
  }
  return { ...base, workflow, business_result: { token_refreshed_for: ["main"], infra_errors: [] } };
}

describe("dashboard remaining branches", () => {
  it("rejects an unknown workflow and a conflicting Actions correlation", () => {
    assert.equal(isRunResult({ ...result("redeem"), workflow: "other" }), false);
    assert.equal(isRunResult({ ...result("redeem"), correlation_id: "" }), false);
    assert.equal(isRunResult({ ...result("redeem"), reason: 1 }), false);
    const sameStart = "2026-10-30T12:00:00Z";
    const tied = mergeRuns(
      [],
      [
        {
          correlation_id: "job_b",
          workflow: "redeem",
          actor: "alice",
          trigger: "workflow_dispatch",
          created_at: sameStart,
          started_at: sameStart,
          conclusion: "success",
          status: "completed",
          run_id: 1,
          business_result: null,
        },
        {
          correlation_id: "job_a",
          workflow: "redeem",
          actor: "alice",
          trigger: "workflow_dispatch",
          created_at: sameStart,
          started_at: sameStart,
          conclusion: "success",
          status: "completed",
          run_id: 2,
          business_result: null,
        },
        {
          correlation_id: null,
          workflow: "redeem",
          actor: "alice",
          trigger: "workflow_dispatch",
          created_at: sameStart,
          started_at: null,
          conclusion: null,
          status: "queued",
          run_id: 3,
          business_result: null,
        },
        {
          correlation_id: null,
          workflow: "redeem",
          actor: "alice",
          trigger: "workflow_dispatch",
          created_at: sameStart,
          started_at: null,
          conclusion: null,
          status: "queued",
          run_id: 4,
          business_result: null,
        },
      ],
      4,
    );
    assert.deepEqual(
      tied.filter((run) => run.correlation_id !== null).map((run) => run.correlation_id),
      ["job_b", "job_a"],
    );
    assert.deepEqual(
      tied.filter((run) => run.correlation_id === null).map((run) => run.run_id),
      [4, 3],
    );
    assert.throws(
      () => mergeRuns(
        [result("redeem")],
        [{
          correlation_id: "job_shared",
          workflow: "discord-monitor",
          actor: "alice",
          trigger: "workflow_dispatch",
          created_at: "2026-10-30T12:00:00Z",
          started_at: null,
          conclusion: "success",
          status: "completed",
          run_id: 9,
          business_result: null,
        }],
        5,
      ),
      /Conflicting run correlation/,
    );
  });

  it("accepts an Actions run that omits run_started_at and rejects unsafe artifact names", async () => {
    const parsed = parseActions({
      workflow_runs: [{
        id: 7,
        created_at: "2026-10-30T12:00:00Z",
        event: "workflow_dispatch",
        status: "queued",
        conclusion: null,
        actor: { login: "alice" },
        display_title: "correlation_id=job_marker rest",
      }],
    }, "redeem");
    assert.equal(parsed[0]?.started_at, null);
    assert.equal(parsed[0]?.correlation_id, "job_marker");

    _clearCache();
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/contents/data/runs?ref=main")) {
        return new Response(JSON.stringify([
          { name: "bad name.json", path: "data/runs/bad name.json", sha: "s", size: 1, type: "file" },
        ]), { status: 200, headers: { "content-type": "application/json", etag: "\"runs\"" } });
      }
      if (url.includes("/actions/workflows/")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
          headers: { "content-type": "application/json", etag: "\"actions\"" },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      await assert.rejects(
        () => loadDashboard("runs", { workflow: "redeem", limit: 1 }),
        /Invalid run artifact filename/,
      );
      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url.endsWith("/contents/data/runs?ref=main")) {
          return new Response(JSON.stringify([
            { name: "job_ok.json", path: "data/runs/job_ok.json", sha: "s", size: 1, type: "file" },
          ]), { status: 200, headers: { "content-type": "application/json", etag: "\"listed\"" } });
        }
        if (url.includes("/actions/workflows/")) {
          return new Response(JSON.stringify({ workflow_runs: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      _clearCache();
      await assert.rejects(
        () => loadDashboard("runs", { workflow: null, limit: 2 }),
        /Dashboard source is missing/,
      );
    } finally {
      globalThis.fetch = originalFetch;
      _clearCache();
    }
  });
});
