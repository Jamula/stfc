import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactString, redactValue, redactForLog } from "../../src/lib/redact.ts";

// JWT_RE requires each of the three segments to be at least 8 base64url chars.
// Use long-enough placeholders so the regex actually matches.
const LONG_JWT = "abcdefgh.ijklmnop.qrstuvwx";

describe("redactString", () => {
  it("redacts a JWT-shaped token to [REDACTED-JWT]", () => {
    const out = redactString(`Bearer ${LONG_JWT}`);
    assert.match(out, /\[REDACTED-JWT\]/);
    assert.doesNotMatch(out, /abcdefgh/);
  });

  it("redacts an Authorization header value", () => {
    const out = redactString(`Authorization: Bearer ${LONG_JWT}`);
    assert.match(out, /\[REDACTED\]/);
    assert.doesNotMatch(out, /Bearer .{3,}/);
    assert.equal(out, "Authorization: [REDACTED]");
  });

  it("redacts a JSON-style authorization field value", () => {
    const out = redactString(`"authorization":"Bearer ${LONG_JWT}"`);
    assert.match(out, /\[REDACTED\]/);
    assert.doesNotMatch(out, /abcdefgh/);
  });

  it("leaves benign strings alone", () => {
    assert.equal(redactString("plain string with no secrets"), "plain string with no secrets");
  });

  it("redacts credential assignments in query strings and key-value snippets", () => {
    const query = redactString("Use HONOR26 https://example.com/?access_token=secret123");
    assert.doesNotMatch(query, /secret123/);
    assert.match(query, /access_token=\[REDACTED\]/);

    const assignment = redactString("Use HONOR26 client_secret=secret123");
    assert.doesNotMatch(assignment, /secret123/);
    assert.match(assignment, /client_secret=\[REDACTED\]/);
  });

  it("redacts complete quoted credential values including escaped characters", () => {
    const password = redactString('password="first second"');
    assert.equal(password, 'password="[REDACTED]"');

    const json = redactString('{"client_secret":"left\\u0026right"}');
    assert.equal(json, '{"client_secret":"[REDACTED]"}');

    const escaped = redactString('password="first \\"second\\" third"');
    assert.equal(escaped, 'password="[REDACTED]"');

    const singleQuoted = redactString("password='first second'");
    assert.equal(singleQuoted, "password='[REDACTED]'");

    const authorization = redactString("authorization='Bearer secret123'");
    assert.equal(authorization, "authorization='[REDACTED]'");
  });

  it("preserves public result codes while redacting query code parameters", () => {
    assert.equal(
      redactString("New webstore promo code: HONOR26"),
      "New webstore promo code: HONOR26",
    );
    assert.equal(
      redactString('{"code":4}'),
      '{"code":4}',
    );
    assert.equal(
      redactString("https://example.com/callback?code=secret123&view=1"),
      "https://example.com/callback?code=[REDACTED]&view=1",
    );
  });

  it("preserves following JSON fields when redacting a query code", () => {
    const logged = redactForLog({
      url: "https://example.com/?code=secret123",
      status: "access-denied",
    });
    assert.doesNotMatch(logged, /secret123/);
    assert.match(logged, /"status":"access-denied"/);
  });

  it("redacts refresh and other sensitive token fields", () => {
    assert.equal(
      redactString("refresh_token=secret123"),
      "refresh_token=[REDACTED]",
    );
    assert.equal(
      redactString('{"refresh_token":"secret123"}'),
      '{"refresh_token":"[REDACTED]"}',
    );
    assert.equal(
      redactString('{"id_token":"id-secret","player_token":"player-secret","session_token":"session-secret"}'),
      '{"id_token":"[REDACTED]","player_token":"[REDACTED]","session_token":"[REDACTED]"}',
    );
  });

  it("redacts identifiers embedded in free-form text", () => {
    const input =
      "request failed for account_id=12345678, playerId=player-secret, " +
      "identityId=identity-secret, and email=operator@example.invalid";
    const out = redactString(input);

    assert.doesNotMatch(out, /12345678|player-secret|identity-secret|operator@example\.invalid/);
    assert.match(out, /account_id=\[REDACTED-ID\]/);
    assert.match(out, /playerId=\[REDACTED-ID\]/);
    assert.match(out, /identityId=\[REDACTED-ID\]/);
    assert.match(out, /email=\[REDACTED\]/);
  });

  it("redacts compound sensitive assignments and quoted or escaped identifiers", () => {
    const compounds =
      "sessionId=session-secret authHeader=header-secret " +
      "emailAddress=operator@example.invalid cookie=session-cookie " +
      "receiptData=receipt-secret requestSignature=signature-secret";
    const compoundOut = redactString(compounds);
    assert.doesNotMatch(
      compoundOut,
      /session-secret|header-secret|operator@example\.invalid|session-cookie|receipt-secret|signature-secret/,
    );

    const quoted = String.raw`'account_id':12345678 "player_id"=987654321 account_id=\"11112222\" password=\"password-suffix\"`;
    const quotedOut = redactString(quoted);
    assert.doesNotMatch(quotedOut, /12345678|987654321|11112222|password-suffix/);
    assert.match(quotedOut, /'account_id':\[REDACTED-ID\]/);
    assert.match(quotedOut, /"player_id"=\[REDACTED-ID\]/);
    assert.match(quotedOut, /account_id=\\"\[REDACTED-ID\]\\"/);
    assert.match(quotedOut, /password=\\"\[REDACTED\]\\"/);
  });
});

describe("redactValue", () => {
  it("redacts Authorization and *token* keys recursively", () => {
    const input = {
      Authorization: `Bearer ${LONG_JWT}`,
      nested: { token: "x", refreshToken: "y", harmless: 1 },
      keep: "ok",
    };
    const out = redactValue(input) as {
      Authorization: string;
      nested: { token: string; refreshToken: string; harmless: number };
      keep: string;
    };
    assert.equal(out.Authorization, "[REDACTED]");
    assert.equal(out.nested.token, "[REDACTED]");
    assert.equal(out.nested.refreshToken, "[REDACTED]");
    assert.equal(out.nested.harmless, 1);
    assert.equal(out.keep, "ok");
  });

  it("redacts compound credential and account identity keys", () => {
    const out = redactValue({
      access_token: "access-secret",
      refreshToken: "refresh-secret",
      apiKey: "api-secret",
      client_secret: "client-secret",
      sessionId: "session-value",
      session_cookie: "cookie-value",
      authorizationHeader: "authorization-header-value",
      authHeader: "auth-header-value",
      accountId: "account-value",
      player_id: "player-value",
      allianceId: "alliance-value",
      emailAddress: "operator@example.invalid",
      identityId: "identity-value",
      receiptData: "receipt-value",
      sig: "signature-value",
      requestSignature: { algorithm: "hmac", value: "signature-object-value" },
      privateKey: ["private-key-part-1", "private-key-part-2"],
      username: "operator-name",
      user: { id: "user-id-value", name: "private-name" },
      nested: {
        email: "operator@example.invalid",
        session_id: "nested-session-value",
        harmless: "ok",
      },
      author: "release-bot",
    }) as Record<string, unknown>;

    for (const [key, value] of Object.entries(out)) {
      if (key !== "nested" && key !== "author") assert.equal(value, "[REDACTED]");
    }
    assert.deepEqual(out.nested, {
      email: "[REDACTED]",
      session_id: "[REDACTED]",
      harmless: "ok",
    });
    assert.equal(out.author, "release-bot");
  });

  it("returns the same string when no JWT pattern present", () => {
    assert.equal(redactValue("plain string"), "plain string");
  });

  it("returns null unchanged", () => {
    assert.equal(redactValue(null), null);
  });

  it("returns numbers unchanged", () => {
    assert.equal(redactValue(123), 123);
  });

  it("redacts JWT-shaped strings inside arrays", () => {
    const out = redactValue([`Bearer ${LONG_JWT}`, "ok"]) as string[];
    assert.match(out[0]!, /\[REDACTED-JWT\]/);
    assert.equal(out[1], "ok");
  });
});

describe("redactForLog", () => {
  it("redacts JWT in Error message", () => {
    const out = redactForLog(new Error(`Bearer ${LONG_JWT}`));
    assert.match(out, /^Error: Bearer /);
    assert.match(out, /\[REDACTED-JWT\]/);
    assert.doesNotMatch(out, /abcdefgh/);
  });

  it("JSON-stringifies and redacts objects", () => {
    const out = redactForLog({ token: "x", note: "hello" });
    // token field should be redacted
    assert.match(out, /\[REDACTED\]/);
    assert.match(out, /hello/);
  });

  it("returns plain string redacted", () => {
    const out = redactForLog(`hi ${LONG_JWT}`);
    assert.match(out, /\[REDACTED-JWT\]/);
  });
});
