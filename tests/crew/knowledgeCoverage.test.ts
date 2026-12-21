import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { chunkOfficers, readCache } from "../../src/crew/knowledge.ts";

const REPO = path.resolve(import.meta.dirname, "../..");

function runKnowledge(args: string[], env: NodeJS.ProcessEnv = {}, cwd = REPO) {
  return spawnSync(process.execPath, [
    "--import", "tsx",
    "--import", pathToFileURL(path.join(REPO, "tests", "crew", "knowledgeCoveragePreload.ts")).href,
    path.join(REPO, "src", "crew", "knowledge.ts"),
    ...args,
  ], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
}

describe("knowledge coverage gaps", () => {
  it("returns no chunks for invalid officer JSON and omits non-array synergy groups", () => {
    assert.deepEqual(chunkOfficers("officers.json", "{"), []);
    assert.deepEqual(chunkOfficers("officers.json", JSON.stringify({ id: "kirk" })), []);
    const chunks = chunkOfficers("officers.json", JSON.stringify([{
      id: "kirk",
      name: "James T. Kirk",
      faction: "federation",
      synergy_groups: "enterprise_crew",
      bda_role: "captain",
    }]));
    assert.equal(chunks.length, 1);
    assert.match(chunks[0]!.text, /Synergy groups: none/);
  });

  it("rethrows cache reads that fail for reasons other than a missing file", async () => {
    const dir = await fs.mkdtemp(path.join(REPO, "coverage-knowledge-cache-"));
    try {
      await assert.rejects(readCache(dir), /EISDIR|EPERM|EBUSY|EACCES|ENOENT|EINVAL/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("runs the rebuild CLI with the hashed embedder and the stubbed MiniLM embedder", async () => {
    const redirect = await fs.mkdtemp(path.join(REPO, "coverage-knowledge-redirect-"));
    try {
      const hashed = runKnowledge(["rebuild"], { KNOWLEDGE_COVERAGE_REDIRECT: redirect });
      assert.equal(hashed.status, 0, hashed.stderr || hashed.stdout);
      assert.match(hashed.stdout, /rebuilt:|up-to-date:/);

      const forced = runKnowledge(["rebuild", "--force"], {
        KNOWLEDGE_COVERAGE_REDIRECT: redirect,
        STFC_KNOWLEDGE_MODEL: "minilm",
      });
      assert.equal(forced.status, 0, forced.stderr || forced.stdout);
      assert.match(forced.stdout, /rebuilt:/);
      assert.equal(await fs.stat(path.join(redirect, "knowledge-embeddings.json")).then(() => true), true);
    } finally {
      await fs.rm(redirect, { recursive: true, force: true });
    }
  });

  it("prints usage and a fatal error from the direct CLI guard", () => {
    const usage = runKnowledge([]);
    assert.equal(usage.status, 2, usage.stderr || usage.stdout);
    assert.match(usage.stderr, /Usage: tsx src\/crew\/knowledge\.ts rebuild/);

    const fatal = runKnowledge(["rebuild"], {}, path.join(REPO, "tests"));
    assert.equal(fatal.status, 1, fatal.stdout);
    assert.match(fatal.stderr, /fatal:/);
  });
});
