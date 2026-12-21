import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redactForLog, redactString } from "../../src/lib/redact.ts";

describe("redact coverage gaps", () => {
  it("redacts escaped single-quoted identifiers and quoted identifier assignments", () => {
    const escapedIdentifier = redactString(String.raw`account_id=\'player-42\'`);
    assert.equal(escapedIdentifier, String.raw`account_id=\'[REDACTED-ID]\'`);
    assert.doesNotMatch(escapedIdentifier, /player-42/);

    const doubleQuoted = redactString('player_id="player-42"');
    assert.equal(doubleQuoted, 'player_id="[REDACTED-ID]"');

    const singleQuoted = redactString("user_id='player-42'");
    assert.equal(singleQuoted, "user_id='[REDACTED-ID]'");

    const escapedCredential = redactString(String.raw`password=\'secret-value\'`);
    assert.equal(escapedCredential, String.raw`password=\'[REDACTED]\'`);
    assert.doesNotMatch(escapedCredential, /secret-value/);
  });

  it("redacts the same quoted forms when they arrive through redactForLog", () => {
    const logged = redactForLog(String.raw`alliance_id="alliance-9" order_id='order-9' token=\'tok-9\'`);
    assert.doesNotMatch(logged, /alliance-9|order-9|tok-9/);
    assert.match(logged, /\[REDACTED-ID\]/);
    assert.match(logged, /\[REDACTED\]/);
  });
});
