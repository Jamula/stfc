import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const impl = path.join(import.meta.dirname, "degradedGiftAlert.impl.ts");
const repo = path.resolve(import.meta.dirname, "../..");

describe("degraded-gift-alert coverage runner", () => {
  it("runs the degraded-gift suite in a tsx child and keeps V8 coverage", () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("NODE_TEST") || key.startsWith("NODE_CHANNEL") || key === "NODE_UNIQUE_ID") {
        delete env[key];
      }
    }
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test", impl], {
      cwd: repo,
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});
