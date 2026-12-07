import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadOfficerDatabase } from "../../src/crew/database.ts";
import { exportSpocksClubRoster, importSpocksClubRoster } from "../../src/crew/spocksClub.ts";
import { roster } from "../../src/skills/roster.ts";

describe("spocksClub — JSON roster import/export compatibility (#472)", () => {
  it("matches officers by id or display name, converts tier -> promotions, and surfaces unmatched names", async () => {
    const db = await loadOfficerDatabase();
    const fixedNow = new Date("2026-11-26T20:00:00.000Z");

    const rawJson = JSON.stringify({
      officers: [
        { id: "external-kirk-slug", name: "James T. Kirk", owned: true, level: 45, rank: 4, tier: 4 },
        { id: "chen", unlocked: true, level: 30, rank: 5, tier: 5 },
        { id: "gorkon", owned: false, level: 0, rank: 0 },
        { name: "Future Unreleased Admiral", owned: true, level: 10, rank: 1, tier: 1 },
      ],
    });

    const imported = importSpocksClubRoster({
      rawJson,
      account: "main",
      database: db,
      now: fixedNow,
    });

    assert.equal(imported.importedCount, 3);
    assert.deepEqual(imported.unmatchedOfficers, ["Future Unreleased Admiral"]);

    const kirk = imported.roster.officers.find((o) => o.id === "kirk");
    assert.deepEqual(kirk, {
      id: "kirk",
      owned: true,
      level: 45,
      rank: 4,
      promotions: 3,
    });

    const gorkon = imported.roster.officers.find((o) => o.id === "gorkon");
    assert.deepEqual(gorkon, { id: "gorkon", owned: false });

    const exported = exportSpocksClubRoster({
      roster: imported.roster,
      database: db,
      now: fixedNow,
    });
    assert.equal(exported.format, "spocks.club-compatible/v1");
    assert.equal(exported.account, "main");
    const exportedKirk = exported.officers.find((o) => o.id === "kirk");
    assert.equal(exportedKirk?.tier, 4);
    assert.equal(exportedKirk?.promotions, 3);
  });

  it("accepts tier: 0 unowned exports, round-trips high promotions, and blocks path traversal in --account", async () => {
    const db = await loadOfficerDatabase();
    const imported = importSpocksClubRoster({
      rawJson: JSON.stringify([
        { id: "gorkon", tier: 0, level: 0, rank: 0 },
        { id: "kirk", owned: true, level: 60, rank: 5, promotions: 12 },
      ]),
      account: "main",
      database: db,
    });
    assert.deepEqual(
      imported.roster.officers.find((o) => o.id === "gorkon"),
      { id: "gorkon", owned: false },
    );
    const reimported = importSpocksClubRoster({
      rawJson: JSON.stringify(exportSpocksClubRoster({ roster: imported.roster, database: db })),
      account: "main",
      database: db,
    });
    assert.equal(reimported.roster.officers.find((o) => o.id === "kirk")?.owned, true);

    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-roster-traversal-"));
    try {
      const dummyInput = path.join(dir, "in.json");
      await fs.writeFile(dummyInput, "[]", "utf8");
      const writer = { log: () => {}, error: () => {} };
      for (const unsafe of ["../outside", "sub/nested", "main:stream"]) {
        const imp = await roster({
          argv: ["import-json", "--account", unsafe, "--file", dummyInput],
          rosterDir: dir,
          writer,
        });
        assert.equal(imp.exitCode, 2, `import-json must reject unsafe --account ${unsafe}`);
        const exp = await roster({
          argv: ["export-json", "--account", unsafe],
          rosterDir: dir,
          writer,
        });
        assert.equal(exp.exitCode, 2, `export-json must reject unsafe --account ${unsafe}`);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports CLI round-trip via `roster import-json` and `roster export-json`", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-spocks-club-"));
    try {
      const rosterDir = path.join(dir, "roster");
      const inputJson = path.join(dir, "input.json");
      const outputJson = path.join(dir, "output.json");
      await fs.mkdir(rosterDir, { recursive: true });
      await fs.writeFile(
        inputJson,
        JSON.stringify([{ id: "spock", owned: true, level: 40, rank: 4, tier: 4 }]),
        "utf8",
      );

      const logs: string[] = [];
      const errors: string[] = [];
      const writer = {
        log: (...parts: unknown[]) => logs.push(parts.join(" ")),
        error: (...parts: unknown[]) => errors.push(parts.join(" ")),
      };

      const imp = await roster({
        argv: ["import-json", "--account", "main", "--file", inputJson],
        rosterDir,
        now: () => new Date("2026-11-26T20:00:00.000Z"),
        writer,
      });
      assert.equal(imp.exitCode, 0, errors.join("\n"));

      // Overwriting an existing roster without --force must be rejected.
      const overwriteBlocked = await roster({
        argv: ["import-json", "--account", "main", "--file", inputJson],
        rosterDir,
        writer,
      });
      assert.equal(overwriteBlocked.exitCode, 1);

      // Zero-match imports must fail without erasing the existing roster.
      const unmatchedInput = path.join(dir, "unmatched.json");
      await fs.writeFile(
        unmatchedInput,
        JSON.stringify([{ name: "Nonexistent Officer", owned: true, level: 10, rank: 1 }]),
        "utf8",
      );
      const zeroMatch = await roster({
        argv: ["import-json", "--account", "main", "--file", unmatchedInput, "--force"],
        rosterDir,
        writer,
      });
      assert.equal(zeroMatch.exitCode, 1);

      // --force overwrite succeeds when valid matches exist.
      const forced = await roster({
        argv: ["import-json", "--account", "main", "--file", inputJson, "--force"],
        rosterDir,
        now: () => new Date("2026-11-26T20:02:00.000Z"),
        writer,
      });
      assert.equal(forced.exitCode, 0, errors.join("\n"));

      const exp = await roster({
        argv: ["export-json", "--account", "main", "--out", outputJson],
        rosterDir,
        now: () => new Date("2026-11-26T20:05:00.000Z"),
        writer,
      });
      assert.equal(exp.exitCode, 0, errors.join("\n"));

      const parsedOut = JSON.parse(await fs.readFile(outputJson, "utf8")) as {
        account: string;
        officers: Array<{ id: string; tier?: number; level?: number }>;
      };
      assert.equal(parsedOut.account, "main");
      assert.equal(parsedOut.officers.length, 1);
      assert.equal(parsedOut.officers[0]?.id, "spock");
      assert.equal(parsedOut.officers[0]?.tier, 4);
      assert.equal(parsedOut.officers[0]?.level, 40);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("normalizes iOS OFFICERS grid card headers, dropped/curly apostrophes, and overlapping-page duplicates", async () => {
    const db = await loadOfficerDatabase();
    const fixedNow = new Date("2026-11-27T00:00:00.000Z");

    // Sanitized fixture derived from real 2000x921 iOS OFFICERS 6x2 grid captures:
    // - Short ALL-CAPS card titles ("KIRK", "PIKE", "KHAN") map to full officer entries via id
    // - Apostrophe names ("T’PRING" curly or OCR-dropped "TPRING") resolve to "t-pring"
    // - Rank pips 1..5 map to promotions 0..4 when explicit promotions are absent
    // - Overlapping sort/scroll captures ("MOREAU", "KEENSER") deduplicate cleanly
    const rawJson = JSON.stringify({
      officers: [
        { name: "MOREAU", owned: true, level: 15, rank: 3 },
        { name: "T’PRING", owned: true, level: 30, rank: 5 },
        { name: "BAROT", owned: true, level: 30, rank: 5 },
        { name: "STONN", owned: true, level: 30, rank: 5 },
        { name: "KEENSER", owned: true, level: 20, rank: 4 },
        // Overlapping second grid capture (e.g. UPGRADEABLE vs RARITY sort)
        { name: "MOREAU", owned: true, level: 15, rank: 3 },
        { name: "KEENSER", owned: true, level: 20, rank: 4 },
        { name: "KIRK", owned: true, level: 15, rank: 3 },
        { name: "PIKE", owned: true, level: 15, rank: 3 },
        { name: "KHAN", owned: true, level: 20, rank: 4 },
        // OCR-dropped apostrophe variant
        { name: "TPRING", owned: true, level: 30, rank: 5 },
        { name: "BYR CHKELRER", owned: true, level: 10, rank: 2 },
        { name: "MIRROR PICARD", owned: true, level: 5, rank: 1 },
        { name: "UNRELEASED QUANTUM ADMIRAL", owned: true, level: 10, rank: 1 },
      ],
    });

    const imported = importSpocksClubRoster({
      rawJson,
      account: "fixture",
      database: db,
      now: fixedNow,
    });

    assert.deepEqual(
      imported.roster.officers,
      [
        { id: "barot", owned: true, level: 30, rank: 5, promotions: 4 },
        { id: "byr-chkelrer", owned: true, level: 10, rank: 2, promotions: 1 },
        { id: "keenser", owned: true, level: 20, rank: 4, promotions: 3 },
        { id: "khan", owned: true, level: 20, rank: 4, promotions: 3 },
        { id: "kirk", owned: true, level: 15, rank: 3, promotions: 2 },
        { id: "mirror-picard", owned: true, level: 5, rank: 1, promotions: 0 },
        { id: "moreau", owned: true, level: 15, rank: 3, promotions: 2 },
        { id: "pike", owned: true, level: 15, rank: 3, promotions: 2 },
        { id: "stonn", owned: true, level: 30, rank: 5, promotions: 4 },
        { id: "t-pring", owned: true, level: 30, rank: 5, promotions: 4 },
      ],
    );
    assert.deepEqual(imported.unmatchedOfficers, ["UNRELEASED QUANTUM ADMIRAL"]);
  });

  it("supports object-map officers, nested data/roster wrappers, aliases, and tier-to-rank normalization", async () => {
    const db = await loadOfficerDatabase();
    const fixedNow = new Date("2026-12-06T00:00:00.000Z");

    const mapPayload = JSON.stringify({
      officers: {
        "snw-pike": { owned: true, level: 30, tier: 5 },
        "jlp": { displayName: "JLP", level: 25, tier: 4 },
        "5-of-11": { display_name: "5 of 11", unlocked: true, level: 20, tier: 3 },
        "belanna": { name: "B’Élanna Torres", owned: true, level: 15, promotions: 2 },
        "unknown-hero": { name: "Unknown Future Hero", owned: true, level: 10, tier: 2 },
      },
    });

    const fromMap = importSpocksClubRoster({
      rawJson: mapPayload,
      account: "sync",
      database: db,
      now: fixedNow,
    });

    assert.equal(fromMap.importedCount, 4);
    assert.deepEqual(fromMap.unmatchedOfficers, ["Unknown Future Hero"]);
    assert.deepEqual(fromMap.roster.officers, [
      { id: "belanna-torres", owned: true, level: 15, rank: 3, promotions: 2 },
      { id: "five-of-eleven", owned: true, level: 20, rank: 3, promotions: 2 },
      { id: "picard", owned: true, level: 25, rank: 4, promotions: 3 },
      { id: "snw-pike", owned: true, level: 30, rank: 5, promotions: 4 },
    ]);

    const wrapped = importSpocksClubRoster({
      rawJson: JSON.stringify({
        data: {
          officers: [
            { officer_id: "ent-e-data", owned: true, level: 30, tier: 5 },
            { name: "7 of 9", level: 25, tier: 4 },
          ],
        },
      }),
      account: "wrapped",
      database: db,
      now: fixedNow,
    });
    assert.deepEqual(
      wrapped.roster.officers.map((o) => o.id),
      ["ent-e-data", "seven-of-nine"],
    );
  });

  it("ignores invalid passthrough officers field when roster or data.officers validates, and prioritizes map keys over display names", async () => {
    const db = await loadOfficerDatabase();
    const fixedNow = new Date("2026-12-06T00:00:00.000Z");

    const nullOfficersWithRoster = importSpocksClubRoster({
      rawJson: JSON.stringify({
        officers: null,
        roster: [{ id: "spock", owned: true, level: 20, rank: 3 }],
      }),
      account: "fallback-roster",
      database: db,
      now: fixedNow,
    });
    assert.deepEqual(nullOfficersWithRoster.roster.officers, [
      { id: "spock", owned: true, level: 20, rank: 3, promotions: 2 },
    ]);

    const invalidOfficersWithData = importSpocksClubRoster({
      rawJson: JSON.stringify({
        officers: "not-a-collection",
        data: { officers: [{ id: "kirk", owned: true, level: 30, tier: 4 }] },
      }),
      account: "fallback-data",
      database: db,
      now: fixedNow,
    });
    assert.deepEqual(invalidOfficersWithData.roster.officers, [
      { id: "kirk", owned: true, level: 30, rank: 4, promotions: 3 },
    ]);

    const mapKeyPrecedence = importSpocksClubRoster({
      rawJson: JSON.stringify({
        officers: {
          "snw-spock": { name: "Spock", owned: true, level: 20, rank: 3 },
          "12345": { name: "Spock", owned: true, level: 15, rank: 2 },
        },
      }),
      account: "variant-map",
      database: db,
      now: fixedNow,
    });
    assert.equal(mapKeyPrecedence.unmatchedOfficers.length, 0);
    assert.deepEqual(mapKeyPrecedence.roster.officers, [
      { id: "snw-spock", owned: true, level: 20, rank: 3, promotions: 2 },
      { id: "spock", owned: true, level: 15, rank: 2, promotions: 1 },
    ]);
  });

  it("round-trips a 220+ officer spocks.club export cleanly across the full dataset", async () => {
    const db = await loadOfficerDatabase();
    const fixedNow = new Date("2026-12-06T00:00:00.000Z");
    assert.ok(db.officers.length >= 250);

    const originalRoster = {
      account: "large",
      last_updated: fixedNow.toISOString(),
      officers: db.officers.slice(0, 225).map((officer, index) =>
        index % 10 === 0
          ? { id: officer.id, owned: false as const }
          : {
              id: officer.id,
              owned: true as const,
              level: 1 + (index % 30),
              rank: 1 + (index % 5),
              promotions: index % 5,
            },
      ),
    };

    const exported = exportSpocksClubRoster({ roster: originalRoster, database: db, now: fixedNow });
    assert.equal(exported.officers.length, 225);

    const reimported = importSpocksClubRoster({
      rawJson: JSON.stringify(exported),
      account: "large",
      database: db,
      now: fixedNow,
    });
    assert.equal(reimported.unmatchedOfficers.length, 0);
    assert.equal(reimported.importedCount, 225);
    assert.deepEqual(
      reimported.roster.officers,
      [...originalRoster.officers].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});
