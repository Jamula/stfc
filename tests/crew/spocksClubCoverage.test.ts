import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadOfficerDatabase } from "../../src/crew/database.ts";
import { importSpocksClubRoster } from "../../src/crew/spocksClub.ts";

describe("spocks.club import coverage gaps", () => {
  it("rejects malformed JSON and invalid payloads at the root and nested paths", async () => {
    const database = await loadOfficerDatabase();
    assert.throws(
      () => importSpocksClubRoster({ rawJson: "{", account: "main", database }),
      /Malformed spocks\.club JSON/,
    );
    assert.throws(
      () => importSpocksClubRoster({ rawJson: "42", account: "main", database }),
      /Invalid spocks\.club JSON at \(root\)/,
    );
    assert.throws(
      () => importSpocksClubRoster({
        rawJson: JSON.stringify({ officers: [{ level: 1.5 }] }),
        account: "main",
        database,
      }),
      /Invalid spocks\.club JSON at /,
    );
  });

  it("reports unnamed entries and defaults rank when ownership is explicit without rank data", async () => {
    const database = await loadOfficerDatabase();
    const imported = importSpocksClubRoster({
      rawJson: JSON.stringify({
        officers: [
          {},
          { id: "kirk", owned: true },
          { name: "   " },
        ],
      }),
      account: "main",
      database,
      now: new Date("2026-05-31T00:00:00Z"),
    });
    assert.ok(imported.unmatchedOfficers.includes("(unnamed-entry)"));
    const kirk = imported.roster.officers.find((officer) => officer.id === "kirk");
    assert.deepEqual(kirk, {
      id: "kirk",
      owned: true,
      level: 1,
      rank: 1,
      promotions: 0,
    });
  });
});
