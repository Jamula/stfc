import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AuditEvent } from "../../shared/contracts/audit-event.ts";
import type { ChatToolCall } from "../../shared/contracts/chat-tool-call.ts";
import type { RunResult } from "../../shared/contracts/run-result.ts";
import type { DashboardData } from "../../shared/dashboard.ts";

describe("shared contract and dashboard modules", () => {
  it("loads the type-only modules and accepts a complete dashboard payload", async () => {
    const loaded = await Promise.all([
      import("../../shared/contracts/audit-event.ts"),
      import("../../shared/contracts/chat-tool-call.ts"),
      import("../../shared/contracts/run-result.ts"),
      import("../../shared/dashboard.ts"),
    ]);
    assert.equal(loaded.length, 4);

    const audit: AuditEvent = {
      schema_version: "1",
      ts: "2026-12-20T00:00:00.000Z",
      actor: "tester",
      action: "/api/ops/redeem",
      request_id: "11111111-1111-4111-8111-111111111111",
      result: "ok",
      latency_ms: 12,
      surface: "ui",
      workflow: null,
      run_id: null,
      correlation_id: null,
      error_code: null,
    };
    const call: ChatToolCall = {
      schema_version: "1",
      tool_name: "run_redeem",
      args: {},
      actor: "tester",
      session_id: "session",
      request_id: audit.request_id,
      reason: "coverage",
      idempotency_key: "abc",
      issued_at: audit.ts,
      ttl_seconds: 60,
    };
    const result: RunResult = {
      schema_version: "1",
      correlation_id: "cron-1",
      triggered_by: "schedule",
      reason: null,
      started_at: audit.ts,
      finished_at: audit.ts,
      duration_ms: 1,
      conclusion: "success",
      workflow: "redeem",
      business_result: { claimed: 1, redeemed: 0, infra_errors: [] },
    };
    const dashboard: DashboardData = {
      available: true,
      message: null,
      documents: [],
      runs: [{
        correlation_id: result.correlation_id,
        workflow: result.workflow,
        actor: call.actor,
        trigger: "schedule",
        created_at: audit.ts,
        started_at: result.started_at,
        conclusion: result.conclusion,
        status: "completed",
        run_id: null,
        business_result: result.business_result,
      }],
    };
    assert.equal(dashboard.runs[0]?.workflow, "redeem");
    assert.equal(call.ttl_seconds, 60);
  });
});
