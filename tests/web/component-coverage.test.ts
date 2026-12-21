import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../..");

describe("web component coverage", () => {
  it("exercises the shell, tabs, and service worker registration without a browser", () => {
    const result = spawnSync(process.execPath, [
      "--import", "tsx",
      "tests/web/component-coverage-runner.js",
    ], {
      cwd: REPO,
      encoding: "utf8",
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: resolve(REPO, "web/tsconfig.json"),
      },
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /web component coverage runner ok/);
  });
});
