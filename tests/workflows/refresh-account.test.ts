import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const impl = path.join(import.meta.dirname, "refresh-account.impl.ts");
const repo = path.resolve(import.meta.dirname, "../..");
const nativeScript = "refresh-account.ts";

function coverageReports(dir: string | undefined): Set<string> {
  if (!dir || !fs.existsSync(dir)) return new Set();
  return new Set(fs.readdirSync(dir).filter((name) => name.endsWith(".json")));
}

// Native `node script.ts` reports use different ranges than tsx and zero merged
// c8 line hits. Move only those reports aside; do not merge them back.
function quarantineNativeScriptReports(dir: string, before: Set<string>, scriptName: string): void {
  if (!fs.existsSync(dir)) return;
  const excluded = path.join(os.tmpdir(), "stfc-coverage-excluded");
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json") || before.has(name)) continue;
    const file = path.join(dir, name);
    let report: { result?: Array<{ url?: string }>; "source-map-cache"?: Record<string, unknown> };
    try {
      report = JSON.parse(fs.readFileSync(file, "utf8")) as typeof report;
    } catch {
      continue;
    }
    const coversScript = (report.result ?? []).some((item) => item.url?.includes(scriptName) === true);
    const hasTsxSourceMap = Object.keys(report["source-map-cache"] ?? {}).some((url) => url.includes(scriptName));
    if (!coversScript || hasTsxSourceMap) continue;
    fs.mkdirSync(excluded, { recursive: true });
    fs.copyFileSync(file, path.join(excluded, name));
    fs.unlinkSync(file);
  }
}

describe("refresh-account coverage runner", () => {
  it("runs the refresh suite in a tsx child and keeps V8 coverage", () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("NODE_TEST") || key.startsWith("NODE_CHANNEL") || key === "NODE_UNIQUE_ID") {
        delete env[key];
      }
    }
    const coverageDir = env["NODE_V8_COVERAGE"];
    const before = coverageReports(coverageDir);
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test", impl], {
      cwd: repo,
      encoding: "utf8",
      env,
      timeout: 180_000,
    });
    try {
      assert.equal(result.status, 0, result.stderr || result.stdout);
    } finally {
      if (coverageDir) quarantineNativeScriptReports(coverageDir, before, nativeScript);
    }
  });
});
