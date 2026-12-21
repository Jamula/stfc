import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { roster } from "../../src/skills/roster.ts";

const REPO = path.resolve(import.meta.dirname, "../..");
const dirs: string[] = [];

function writer() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (...parts: unknown[]) => out.push(parts.map(String).join(" ")),
    error: (...parts: unknown[]) => err.push(parts.map(String).join(" ")),
  };
}

async function tempDir(label: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(REPO, `coverage-roster-${label}-`));
  dirs.push(dir);
  return dir;
}

async function seedOfficers(filePath: string): Promise<void> {
  await fs.writeFile(filePath, JSON.stringify([{
    id: "kirk",
    name: "James T. Kirk",
    faction: "federation",
    synergy_groups: ["enterprise_crew"],
    captain_maneuver: { text: "x", tags: ["morale_recovery"] },
    officer_ability: { text: "x", tags: ["pvp_damage"] },
    bda_role: "captain",
    rank_curve: "linear",
    added_in_patch: "M91",
    source: "test",
  }], null, 2), "utf8");
}

function rosterYaml(account: string, officers: string): string {
  return [
    `account: ${account}`,
    "last_updated: 2026-05-20T00:00:00Z",
    "officers:",
    officers,
    "",
  ].join("\n");
}

describe("roster skill coverage gaps", () => {
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("rejects an unknown subcommand and conflicting selectors", async () => {
    const dir = await tempDir("usage");
    const officers = path.join(dir, "officers.json");
    await seedOfficers(officers);
    const bad = writer();
    const invalid = await roster({ argv: ["nope"], rosterDir: dir, officerDatabasePath: officers, writer: bad });
    assert.equal(invalid.exitCode, 2);
    assert.match(bad.err.join("\n"), /Usage: roster/);

    const conflict = writer();
    const status = await roster({
      argv: ["status", "--account", "alpha", "--all"],
      rosterDir: dir,
      officerDatabasePath: officers,
      writer: conflict,
    });
    assert.equal(status.exitCode, 2);
    assert.match(conflict.err.join("\n"), /not both/);

    const validate = await roster({
      argv: ["validate", "--account=alpha", "--all"],
      rosterDir: dir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(validate.exitCode, 2);
  });

  it("rejects invalid add, promote, and rankup flags", async () => {
    const dir = await tempDir("flags");
    const rosterDir = path.join(dir, "roster");
    const officers = path.join(dir, "officers.json");
    await fs.mkdir(rosterDir);
    await seedOfficers(officers);
    await fs.writeFile(path.join(rosterDir, "alpha.yaml"), rosterYaml("alpha", [
      "  - id: kirk",
      "    owned: true",
      "    level: 10",
      "    rank: 2",
      "    promotions: 1",
      "  - id: spock",
      "    owned: false",
    ].join("\n")), "utf8");

    const missing = await roster({ argv: ["add"], rosterDir, officerDatabasePath: officers, writer: writer() });
    assert.equal(missing.exitCode, 2);
    const fraction = await roster({
      argv: ["add", "--account", "alpha", "--officer", "kirk", "--level=1.5"],
      rosterDir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(fraction.exitCode, 2);
    const level = await roster({
      argv: ["add", "--account", "alpha", "--officer", "kirk", "--level", "0"],
      rosterDir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(level.exitCode, 2);
    const rank = await roster({
      argv: ["add", "--account", "alpha", "--officer", "kirk", "--rank", "9"],
      rosterDir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(rank.exitCode, 2);
    const promotions = await roster({
      argv: ["add", "--account", "alpha", "--officer", "kirk", "--promotions", "-1"],
      rosterDir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(promotions.exitCode, 2);
    const unknown = await roster({
      argv: ["add", "--account", "alpha", "--officer", "missing"],
      rosterDir,
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(unknown.exitCode, 1);

    assert.equal((await roster({ argv: ["promote", "--account", "alpha"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 2);
    assert.equal((await roster({ argv: ["promote", "--account", "alpha", "--officer", "missing", "--level", "2"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 1);
    assert.equal((await roster({ argv: ["promote", "--account", "alpha", "--officer", "spock", "--level", "+1"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 1);
    assert.equal((await roster({ argv: ["promote", "--account", "alpha", "--officer", "kirk", "--level", "0"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 2);

    assert.equal((await roster({ argv: ["rankup"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 2);
    assert.equal((await roster({ argv: ["rankup", "--account", "alpha", "--officer", "missing"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 1);
    assert.equal((await roster({ argv: ["rankup", "--account", "alpha", "--officer", "spock"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 1);
    assert.equal((await roster({ argv: ["rankup", "--account", "alpha", "--officer", "kirk", "--rank", "9"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 2);
  });

  it("imports with a corrupt existing file, preserves staleness overrides, and warns on unmatched officers", async () => {
    const dir = await tempDir("import");
    const rosterDir = path.join(dir, "roster");
    const officers = path.join(dir, "officers.json");
    await fs.mkdir(rosterDir);
    await seedOfficers(officers);
    const payload = path.join(dir, "spocks.json");
    await fs.writeFile(payload, JSON.stringify({
      officers: [
        { id: "kirk", owned: true, level: 12, rank: 2, promotions: 1 },
        { name: "Future Admiral", owned: true, level: 4, rank: 1 },
      ],
    }), "utf8");

    await fs.writeFile(path.join(rosterDir, "broken.yaml"), "account: [", "utf8");
    const broken = writer();
    const importedBroken = await roster({
      argv: ["import-json", "--account", "broken", "--file", payload, "--force"],
      rosterDir,
      officerDatabasePath: officers,
      now: () => new Date("2026-05-31T00:00:00Z"),
      writer: broken,
    });
    assert.equal(importedBroken.exitCode, 0, broken.err.join("\n"));
    assert.match(broken.out.join("\n"), /unmatched officer/);

    await fs.writeFile(path.join(rosterDir, "kept.yaml"), [
      "account: kept",
      "last_updated: 2026-05-20T00:00:00Z",
      "staleness_overrides:",
      "  warn: 7",
      "  error: 30",
      "officers:",
      "  - id: kirk",
      "    owned: false",
      "",
    ].join("\n"), "utf8");
    const kept = await roster({
      argv: ["import-json", "--account", "kept", "--file", payload, "--force"],
      rosterDir,
      officerDatabasePath: officers,
      now: () => new Date("2026-05-31T00:00:00Z"),
      writer: writer(),
    });
    assert.equal(kept.exitCode, 0);
    const saved = await fs.readFile(path.join(rosterDir, "kept.yaml"), "utf8");
    assert.match(saved, /staleness_overrides/);
    assert.match(saved, /warn: 7/);

    const missingFlags = await roster({ argv: ["import-json", "--account", "kept"], rosterDir, officerDatabasePath: officers, writer: writer() });
    assert.equal(missingFlags.exitCode, 2);
  });

  it("exports JSON to stdout and reports a missing roster directory", async () => {
    const dir = await tempDir("export");
    const rosterDir = path.join(dir, "roster");
    const officers = path.join(dir, "officers.json");
    await fs.mkdir(rosterDir);
    await seedOfficers(officers);
    await fs.writeFile(path.join(rosterDir, "alpha.yaml"), rosterYaml("alpha", [
      "  - id: kirk",
      "    owned: true",
      "    level: 10",
      "    rank: 2",
      "    promotions: 1",
    ].join("\n")), "utf8");

    const logs = writer();
    const exported = await roster({
      argv: ["export-json", "--account", "alpha"],
      rosterDir,
      officerDatabasePath: officers,
      now: () => new Date("2026-05-31T00:00:00Z"),
      writer: logs,
    });
    assert.equal(exported.exitCode, 0, logs.err.join("\n"));
    assert.match(logs.out.join("\n"), /"id": "kirk"/);
    assert.equal((await roster({ argv: ["export-json"], rosterDir, officerDatabasePath: officers, writer: writer() })).exitCode, 2);

    const missingDir = await roster({
      argv: ["status", "--all"],
      rosterDir: path.join(dir, "missing"),
      officerDatabasePath: officers,
      writer: writer(),
    });
    assert.equal(missingDir.exitCode, 1);
    assert.match(JSON.stringify(missingDir.result), /Could not read roster directory/);
  });
});
