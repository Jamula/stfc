import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TaskDefinitionSchema } from "../../src/crew/schemas.ts";

function validTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "hostile-grind",
    name: "Hostile Grinding",
    description: "Sustained hostile farming.",
    slots: {
      captain: { bda_role: "captain" },
      officer_a: { bda_role: "officer" },
      officer_b: { bda_role: "officer" },
    },
    tag_weights: { hostile_mitigation: 8 },
    synergy_bonus: 4,
    ...overrides,
  };
}

describe("TaskDefinitionSchema slot role coverage", () => {
  it("rejects a captain slot that does not require the captain role", () => {
    const parsed = TaskDefinitionSchema.safeParse(validTask({
      slots: {
        captain: { bda_role: "either" },
        officer_a: { bda_role: "officer" },
        officer_b: { bda_role: "officer" },
      },
    }));
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.match(parsed.error.issues.map((issue) => issue.message).join(" "), /captain slot must require bda_role captain/);
    }
  });

  it("rejects officer slots that do not require the officer role", () => {
    const parsed = TaskDefinitionSchema.safeParse(validTask({
      slots: {
        captain: { bda_role: "captain" },
        officer_a: { bda_role: "either" },
        officer_b: { bda_role: "captain" },
      },
    }));
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      const messages = parsed.error.issues.map((issue) => issue.message).join(" ");
      assert.match(messages, /officer_a slot must require bda_role officer/);
      assert.match(messages, /officer_b slot must require bda_role officer/);
    }
  });
});
