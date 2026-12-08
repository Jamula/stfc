import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { McpAuditLogger, type McpAuditRecord } from "../../src/mcp/audit.ts";
import {
  McpAuthError,
  McpAuthenticator,
  assertAccountAccess,
} from "../../src/mcp/auth.ts";
import {
  LocalFilesystemDataSource,
  PathNotAllowedError,
  normalizeAndAssertAllowedPath,
} from "../../src/mcp/dataSource.ts";
import { McpRateLimiter } from "../../src/mcp/rateLimit.ts";
import {
  redactMcpString,
  redactMcpValue,
  sanitizeGiftTitle,
  sanitizeProvenanceUrl,
  serializeBoundedPayload,
} from "../../src/mcp/redact.ts";
import { REGISTERED_TOOLS } from "../../src/mcp/server.ts";
import { READ_ONLY_TOOL_NAMES } from "../../src/mcp/types.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const MCP_SRC_DIR = path.join(REPO_ROOT, "src", "mcp");

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

function makeHeaders(map: Record<string, string>): { get(name: string): string | null } {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(map)) lower.set(k.toLowerCase(), v);
  return { get: (name) => lower.get(name.toLowerCase()) ?? null };
}

function encodeSwaPrincipal(principal: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(principal), "utf8").toString("base64");
}

describe("MCP static read-only & security invariants", () => {
  it("registers ONLY the three Phase-1 read-only tools with strict readOnlyHint annotations", () => {
    assert.deepEqual(
      REGISTERED_TOOLS.map((t) => t.name),
      [...READ_ONLY_TOOL_NAMES],
    );
    assert.equal(REGISTERED_TOOLS.length, 3);
    for (const tool of REGISTERED_TOOLS) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
    }
  });

  it("keeps src/mcp/ completely free of STFC API imports, write skills, R2 access, and filesystem mutations", () => {
    const files = collectTsFiles(MCP_SRC_DIR);
    assert.ok(files.length >= 10, "Expected src/mcp modules to be scanned");

    const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
      { name: "STFC API import", re: /from\s+["'][^"']*\/api\/(?:client|endpoints|schemas)/ },
      { name: "STFC skills import", re: /from\s+["'][^"']*\/skills\// },
      { name: "Accounts secret loader import", re: /from\s+["'][^"']*\/lib\/accounts/ },
      { name: "PWA token/browser import", re: /from\s+["'][^"']*pwa-(?:token-api|browser)/ },
      { name: "Filesystem write call", re: /\b(?:writeFile|appendFile|unlink|rm|mkdir|createWriteStream)\s*\(/ },
      { name: "Workflow dispatch endpoint", re: /\/actions\/workflows\/[^/]+\/dispatches/ },
    ];
    const forbiddenSubstrings: Array<{ name: string; value: string }> = [
      { name: "STFC web-store host", value: "startrekfleetcommand.com" },
    ];

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath);
      const source = readFileSync(filePath, "utf8");
      const lowerSource = source.toLowerCase();
      for (const { name, re } of forbiddenPatterns) {
        assert.doesNotMatch(source, re, `${rel} must not contain ${name}`);
      }
      for (const { name, value } of forbiddenSubstrings) {
        assert.equal(lowerSource.includes(value), false, `${rel} must not contain ${name}`);
      }
    }
  });

  it("blocks all non-allowlisted, secret, R2 game-state, and traversal paths", () => {
    const allowed = [
      "promo-codes.txt",
      "docs/redeem-history.md",
      "data/promo-code-dead.json",
      "data/redeem-degraded-state.json",
      "config/discord-allowlist.json",
      "data/discord/cursors.json",
      "data/discord/candidates.jsonl",
      "data/discord/cooldowns.json",
      "data/discord/suppression.json",
      "data/digests/2026-12-06.md",
      "data/runs/cron-12345.json",
    ];
    for (const p of allowed) {
      assert.equal(normalizeAndAssertAllowedPath(p), p);
    }

    const forbidden = [
      ".env",
      "accounts.json",
      "data/accounts.json",
      "data/discord/game-state/screenshot.png",
      "data/crew/roster/demo.yaml",
      "../.env",
      "data/digests/../../.env",
      "data/digests/not-a-date.md",
      "data/runs/bad.path.json",
      "docs/redeem-history.md\0.txt",
    ];
    for (const p of forbidden) {
      assert.throws(() => normalizeAndAssertAllowedPath(p), PathNotAllowedError, `must reject ${p}`);
    }
  });

  it("rejects symlinks on allowlisted paths so private files cannot be read through symlinks", async (t) => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "stfc-mcp-symlink-"));
    try {
      const secretPath = path.join(tmp, ".env");
      writeFileSync(secretPath, "STFC_ACCOUNTS=secret\n");
      try {
        symlinkSync(secretPath, path.join(tmp, "promo-codes.txt"));
      } catch (error) {
        const code = error instanceof Error && "code" in error ? String(error.code) : "";
        if (code === "EPERM" || code === "EACCES") {
          t.skip("Symlinks are not permitted by this OS account.");
          return;
        }
        throw error;
      }
      const ds = new LocalFilesystemDataSource({ repoRoot: tmp });
      await assert.rejects(
        () => ds.readTextFile("promo-codes.txt", "automation-state"),
        PathNotAllowedError,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("MCP authentication and account-scope authorization", () => {
  const ownerSecret = ["mcp", "owner", "secret", "value", "123456"].join("-");
  const scopedSecret = ["mcp", "scoped", "secret", "value", "654321"].join("-");
  const noScopeSecret = ["mcp", "noscope", "secret", "value", "999999"].join("-");
  const unlistedSecret = ["mcp", "unlisted", "secret", "value", "111111"].join("-");

  const auth = new McpAuthenticator({
    tokens: [
      { token: ownerSecret, principal: "cyrusjamula", scopes: ["mcp:read"], allowedAccounts: "*" },
      { token: scopedSecret, principal: "alice", scopes: ["mcp:read"], allowedAccounts: ["Main"] },
      { token: noScopeSecret, principal: "alice", scopes: ["other:scope"], allowedAccounts: ["Main"] },
      { token: unlistedSecret, principal: "mallory", scopes: ["mcp:read"], allowedAccounts: "*" },
    ],
    allowedUsers: ["cyrusjamula", "alice"],
    owner: "cyrusjamula",
    trustSwaPrincipal: false,
  });

  it("fails closed when auth is unconfigured", () => {
    const emptyAuth = new McpAuthenticator({ allowedUsers: [], tokens: [] });
    assert.throws(
      () => emptyAuth.authenticateHeaders(makeHeaders({ authorization: `Bearer ${ownerSecret}` })),
      (err: unknown) => err instanceof McpAuthError && err.status === 401 && err.code === "AUTH_NOT_CONFIGURED",
    );
  });

  it("denies missing, malformed, and invalid bearer credentials with 401", () => {
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({})),
      (err: unknown) => err instanceof McpAuthError && err.status === 401 && err.code === "UNAUTHENTICATED",
    );
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({ authorization: "Basic abc123" })),
      (err: unknown) => err instanceof McpAuthError && err.status === 401 && err.code === "INVALID_CREDENTIALS",
    );
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({ authorization: "Bearer wrong-token-value" })),
      (err: unknown) => err instanceof McpAuthError && err.status === 401 && err.code === "INVALID_CREDENTIALS",
    );
  });

  it("denies non-allowlisted users and tokens lacking mcp:read scope with 403", () => {
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({ authorization: `Bearer ${unlistedSecret}` })),
      (err: unknown) => err instanceof McpAuthError && err.status === 403 && err.code === "FORBIDDEN_USER",
    );
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({ authorization: `Bearer ${noScopeSecret}` })),
      (err: unknown) => err instanceof McpAuthError && err.status === 403 && err.code === "FORBIDDEN_SCOPE",
    );
  });

  it("prevents non-owner token from escalating to wildcard account scope", () => {
    const escalationAuth = new McpAuthenticator({
      tokens: [
        { token: scopedSecret, principal: "alice", scopes: ["mcp:read"], allowedAccounts: "*" },
      ],
      allowedUsers: ["alice"],
      owner: "cyrusjamula",
    });
    const principal = escalationAuth.authenticateHeaders(
      makeHeaders({ authorization: `Bearer ${scopedSecret}` }),
    );
    assert.equal(principal.isOwner, false);
    assert.deepEqual(principal.allowedAccounts, []);
  });

  it("prevents non-owner SWA wildcard account scope", () => {
    const aliceHeader = encodeSwaPrincipal({
      identityProvider: "github",
      userId: "alice-id",
      userDetails: "alice",
      userRoles: ["authenticated", "stfc_operator"],
    });
    const swaAuth = new McpAuthenticator({
      allowedUsers: ["cyrusjamula", "alice"],
      owner: "cyrusjamula",
      trustSwaPrincipal: true,
      swaAccountScopes: { alice: "*" },
    });
    const principal = swaAuth.authenticateHeaders(
      makeHeaders({ "x-ms-client-principal": aliceHeader }),
    );
    assert.equal(principal.isOwner, false);
    assert.deepEqual(principal.allowedAccounts, []);
  });

  it("rejects spoofed X-MS-CLIENT-PRINCIPAL when trustSwaPrincipal is false, and validates when true", () => {
    const swaHeader = encodeSwaPrincipal({
      identityProvider: "github",
      userId: "42",
      userDetails: "cyrusjamula",
      userRoles: ["authenticated", "stfc_operator"],
    });

    // Disabled by default -> spoofed header must fail with 401.
    assert.throws(
      () => auth.authenticateHeaders(makeHeaders({ "x-ms-client-principal": swaHeader })),
      (err: unknown) => err instanceof McpAuthError && err.status === 401,
    );

    // Enabled behind SWA -> succeeds for allowlisted operator, denies missing role.
    const swaAuth = new McpAuthenticator({
      allowedUsers: ["cyrusjamula", "alice"],
      owner: "cyrusjamula",
      trustSwaPrincipal: true,
      swaAccountScopes: { alice: ["Main"] },
    });
    const owner = swaAuth.authenticateHeaders(makeHeaders({ "x-ms-client-principal": swaHeader }));
    assert.equal(owner.principal, "cyrusjamula");
    assert.equal(owner.authMethod, "swa_principal");
    assert.equal(owner.allowedAccounts, "*");

    const missingRoleHeader = encodeSwaPrincipal({
      identityProvider: "github",
      userId: "99",
      userDetails: "alice",
      userRoles: ["authenticated"],
    });
    assert.throws(
      () => swaAuth.authenticateHeaders(makeHeaders({ "x-ms-client-principal": missingRoleHeader })),
      (err: unknown) => err instanceof McpAuthError && err.status === 403 && err.code === "FORBIDDEN_SCOPE",
    );
  });

  it("enforces account-scope boundaries via assertAccountAccess", () => {
    const alice = auth.authenticateHeaders(makeHeaders({ authorization: `Bearer ${scopedSecret}` }));
    const ok = assertAccountAccess(alice, "Main");
    assert.equal(ok.allowAll, false);
    assert.ok(ok.allowedExact.has("Main"));
    assert.throws(
      () => assertAccountAccess(alice, "main"),
      (err: unknown) =>
        err instanceof McpAuthError &&
        err.status === 403 &&
        err.code === "ACCOUNT_SCOPE_DENIED",
    );

    assert.throws(
      () => assertAccountAccess(alice, "AltAccount"),
      (err: unknown) => err instanceof McpAuthError && err.status === 403 && err.code === "ACCOUNT_SCOPE_DENIED",
    );

    const owner = auth.authenticateHeaders(makeHeaders({ authorization: `Bearer ${ownerSecret}` }));
    const ownerAccess = assertAccountAccess(owner, "AltAccount");
    assert.equal(ownerAccess.allowAll, true);
  });

  it("authenticates stdio sessions fail-closed", () => {
    assert.throws(
      () => auth.authenticateStdio(undefined),
      (err: unknown) => err instanceof McpAuthError && err.status === 401,
    );
    const principal = auth.authenticateStdio(ownerSecret);
    assert.equal(principal.principal, "cyrusjamula");
    assert.equal(principal.authMethod, "stdio_env");
  });
});

describe("MCP rate limiter", () => {
  it("enforces per-principal and global ceilings and recovers after the window slides", () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new McpRateLimiter({
      windowMs: 60_000,
      maxPerPrincipal: 2,
      maxGlobal: 3,
      now: () => nowMs,
    });

    assert.equal(limiter.check("alice").allowed, true);
    assert.equal(limiter.check("alice").allowed, true);
    const blockedPrincipal = limiter.check("alice");
    assert.equal(blockedPrincipal.allowed, false);
    assert.equal(blockedPrincipal.scope, "principal");
    assert.ok(blockedPrincipal.retryAfterSeconds >= 1);

    // Bob can make 1 call (global reaches 3), then 2nd call hits global ceiling.
    assert.equal(limiter.check("bob").allowed, true);
    const blockedGlobal = limiter.check("bob");
    assert.equal(blockedGlobal.allowed, false);
    assert.equal(blockedGlobal.scope, "global");

    // Advance clock past window -> recovered.
    nowMs += 61_000;
    assert.equal(limiter.check("alice").allowed, true);
  });
});

describe("MCP redaction, payload bounds, and audit logging", () => {
  it("scrubs secrets, identifying IDs, private R2/Blob URLs, and store fields while keeping public provenance URLs", () => {
    // Construct synthetic secret shapes dynamically so artifact-hygiene scanners are not triggered.
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signaturePart12345"].join(".");
    const fakeGhToken = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    const fakeFineGhToken = ["github", "pat", "11", "ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890"].join("_");
    const fakeAws = ["AKIA", "1234567890ABCDEF"].join("");
    const authHeader = ["Authoriz", "ation: Bear", "er ", "superSecretTokenValue987654321"].join("");

    const sample = {
      note: `leak ${fakeJwt} ${fakeGhToken} ${fakeFineGhToken} ${fakeAws} ${authHeader} player_id=987654321 account_id=123456789012345678 https://acct.r2.cloudflarestorage.com/stfc-game-state/a.png https://stfc.blob.core.windows.net/private/accounts.json data/discord/game-state/shot.png`,
      access_token: "should-be-redacted",
      receipt: "confidential-receipt",
      price_cents: 9999,
      url: "https://discord.com/channels/123456789012345678/234567890123456789/345678901234567890?secret=1",
      provenanceUrls: [
        "https://github.com/Jamula/stfc/blob/automation-state/promo-codes.txt",
        "https://acct.r2.cloudflarestorage.com/private/img.png",
      ],
    };

    const redacted = redactMcpValue(sample);
    assert.equal(redacted.access_token, "[REDACTED]");
    assert.equal(redacted.receipt, "[REDACTED]");
    assert.equal(redacted.price_cents, "[REDACTED]");
    assert.equal(
      redacted.note,
      "leak [REDACTED-JWT] [REDACTED-GH-TOKEN] [REDACTED-GH-TOKEN] [REDACTED-AWS-KEY] Authorization: [REDACTED] player_id=[REDACTED-ID] account_id=[REDACTED-ID] [REDACTED-PRIVATE-R2-URL] [REDACTED-PRIVATE-BLOB-URL] [REDACTED-GAME-STATE-PATH]",
    );

    // Public provenance URL preserved with query stripped; private R2 URL stripped.
    assert.equal(
      redacted.url,
      "https://discord.com/channels/123456789012345678/234567890123456789/345678901234567890",
    );
    assert.deepEqual(redacted.provenanceUrls, [
      "https://github.com/Jamula/stfc/blob/automation-state/promo-codes.txt",
      "[REDACTED-URL]",
    ]);
    assert.equal(sanitizeProvenanceUrl("http://insecure.example.com/x"), null);
    assert.equal(
      sanitizeProvenanceUrl(`https://github.com/Jamula/stfc/blob/main/${fakeGhToken}`),
      null,
    );
    assert.equal(
      sanitizeProvenanceUrl(
        "https://github.com/Jamula/stfc/blob/main/%67%68%70_%41%42%43%44%45%46%47%48%49%4A%4B%4C%4D%4E%4F%50%51%52%53%54%55",
      ),
      null,
    );
    assert.equal(redactMcpString("cookie: session=xyz"), "cookie: [REDACTED]");
    assert.equal(sanitizeGiftTitle("12345"), "[REDACTED-ID]");
    assert.equal(sanitizeGiftTitle("Daily Gift 12345"), "Daily Gift 12345");
    const embeddedJson = redactMcpString(
      'note {"player_id":"1234567","api_key":"exampleCredential","cookie":"session=abc"}',
    );
    assert.doesNotMatch(embeddedJson, /1234567|exampleCredential|session=abc/);
    assert.match(embeddedJson, /\[REDACTED-ID\]/);
    assert.match(embeddedJson, /\[REDACTED\]/);
    const nestedEmbeddedJson = JSON.stringify(
      JSON.stringify({
        player_id: "7654321",
        api_key: "nestedCredential",
        cookie: "nestedSession=abc",
      }),
    );
    const redactedNestedJson = redactMcpString(nestedEmbeddedJson);
    assert.doesNotMatch(redactedNestedJson, /7654321|nestedCredential|nestedSession=abc/);
    const tokenForms = [
      "token=opaqueGenericToken",
      JSON.stringify(JSON.stringify({ token: "nestedGenericToken" })),
      "access_token=opaqueCredentialValue",
      'refresh_token="refresh credential with \\"quoted\\" text"',
      JSON.stringify(
        JSON.stringify({
          access_token: "nestedAccessToken",
          refresh_token: "nestedRefreshToken",
          client_secret: "nested client secret",
        }),
      ),
    ];
    for (const tokenForm of tokenForms) {
      const bounded = serializeBoundedPayload({
        schemaVersion: "1.0.0",
        note: tokenForm,
      });
      assert.doesNotMatch(
        bounded.json,
        /opaqueGenericToken|nestedGenericToken|opaqueCredentialValue|refresh credential|quoted|nestedAccessToken|nestedRefreshToken|nested client secret/,
      );
      assert.match(bounded.json, /\[REDACTED\]/);
    }
    const bearerPrefix = ["Bear", "er"].join("");
    const broaderForms = [
      'password="password value with \\"escaped quotes\\" suffix"',
      ["authorization:", bearerPrefix, "opaqueAuthorizationValue"].join(" "),
      ["authorization:", ["Bas", "ic"].join(""), "dXNlcjpwYXNz"].join(" "),
      JSON.stringify(
        JSON.stringify({
          authorization: [bearerPrefix, "nestedAuthorizationValue"].join(" "),
          api_key: "nested api key value",
          password: "nested password value",
          secret: "nestedSecretValue",
        }),
      ),
    ];
    for (const credentialForm of broaderForms) {
      const bounded = serializeBoundedPayload({
        schemaVersion: "1.0.0",
        note: credentialForm,
      });
      assert.doesNotMatch(
        bounded.json,
        /password value|escaped quotes|suffix|opaqueAuthorizationValue|dXNlcjpwYXNz|nestedAuthorizationValue|nested api key value|nested password value|nestedSecretValue/,
      );
      assert.match(bounded.json, /\[REDACTED\]/);
    }
  });

  it("enforces hard byte ceilings across the complete MCP response envelope via deterministic list truncation", () => {
    const bigPayload = {
      schemaVersion: "1.0.0",
      generatedAt: "2026-12-06T23:00:00.000Z",
      readOnly: true,
      returned: 50,
      truncated: false,
      entries: Array.from({ length: 50 }, (_, i) => ({
        id: i,
        giftsClaimed: [`Daily Gift Bundle ${i} with extra descriptive payload text`],
      })),
      notes: [],
    };
    const maxBytes = 2048;
    const responseId = "m".repeat(200);
    const bounded = serializeBoundedPayload(bigPayload, maxBytes, responseId);
    const fullRpcEnvelope = JSON.stringify({
      jsonrpc: "2.0",
      id: responseId,
      result: {
        content: [{ type: "text", text: bounded.json }],
        structuredContent: bounded.payload,
      },
    });
    assert.ok(
      Buffer.byteLength(fullRpcEnvelope, "utf8") <= maxBytes,
      `expected complete JSON-RPC envelope <= ${maxBytes} bytes, got ${Buffer.byteLength(fullRpcEnvelope, "utf8")}`,
    );
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.payload.truncated, true);
    assert.ok((bounded.payload.entries as unknown[]).length < 50);
  });

  it("emits redacted AuditEvent-v1 records free of raw arguments, arbitrary methods, or secrets", () => {
    const events: McpAuditRecord[] = [];
    const audit = new McpAuditLogger({
      sink: (e) => events.push(e),
      now: () => new Date("2026-12-06T23:00:00.000Z"),
    });

    audit.record({
      actor: "bad actor with token=secret",
      action: "tool:get_redeem_history",
      result: "denied",
      latencyMs: 4.7,
      transport: "http",
      errorCode: "account_scope_denied",
    });
    // Arbitrary client-controlled action strings (e.g., containing tokens) must map to mcp:unknown.
    const fakeGh = ["ghp", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"].join("_");
    audit.record({
      actor: "alice",
      action: `mcp:${fakeGh}`,
      result: "denied",
      latencyMs: 1,
      transport: "http",
      errorCode: "METHOD_NOT_FOUND",
    });

    assert.equal(events.length, 2);
    const ev = events[0]!;
    assert.equal(ev.schema_version, "1");
    assert.equal(ev.actor, "anonymous");
    assert.equal(ev.action, "tool:get_redeem_history");
    assert.equal(ev.result, "denied");
    assert.equal(ev.latency_ms, 5);
    assert.equal(ev.surface, "chat");
    assert.equal(ev.workflow, null);
    assert.equal(ev.run_id, null);
    assert.equal(ev.correlation_id, null);
    assert.equal(ev.error_code, "ACCOUNT_SCOPE_DENIED");
    assert.match(ev.request_id, /^[0-9a-f-]{36}$/);
    assert.equal(events[1]!.action, "mcp:unknown");
  });
});
