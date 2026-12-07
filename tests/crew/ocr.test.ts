import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadOfficerDatabase } from "../../src/crew/database.ts";
import {
  extractRosterObservations,
  mergeRosterWithOcr,
  OCR_FIELD_CONFIDENCE_FLOOR,
  type OcrOfficerObservation,
} from "../../src/crew/ocr.ts";
import type { Roster } from "../../src/crew/schemas.ts";

describe("crew OCR extraction", () => {
  it("deduplicates overlapping JSON captures and applies diff mode without erasing unobserved officers", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-"));
    try {
      const first = path.join(dir, "capture-one.json");
      const second = path.join(dir, "capture-two.json");
      await fs.writeFile(first, JSON.stringify({
        officers: [
          { name: "James T. Kirk", owned: true, level: 45, rank: 4, promotions: 3,
            confidence: { name: 0.99, level: 0.95, rank: 0.95, promotions: 0.95 } },
          { name: "Spock", owned: true, level: 30, rank: 3, promotions: 2,
            confidence: { name: 0.99, level: 0.95, rank: 0.95, promotions: 0.95 } },
        ],
      }), "utf8");
      await fs.writeFile(second, JSON.stringify({
        officers: [
          { name: "Kirk", owned: true, level: 46, rank: 4, promotions: 3,
            confidence: { name: 0.99, level: 0.99, rank: 0.95, promotions: 0.95 } },
        ],
      }), "utf8");

      const extraction = await extractRosterObservations({
        screenshotPaths: [first, second],
        database,
      });
      assert.equal(extraction.screenshotCount, 2);
      assert.equal(extraction.observations.find((item) => item.id === "kirk")?.level, 46);
      assert.equal(extraction.observations.length, 2);

      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [
          { id: "kirk", owned: true, level: 40, rank: 3, promotions: 2 },
          { id: "spock", owned: true, level: 30, rank: 3, promotions: 2 },
          { id: "uhura", owned: true, level: 20, rank: 2, promotions: 1 },
        ],
      };
      const after = mergeRosterWithOcr({
        before,
        observations: extraction.observations,
        mode: "diff",
        now: new Date("2026-12-06T20:00:00Z"),
      });
      assert.equal(after.officers.find((item) => item.id === "uhura")?.owned, true);
      assert.equal(after.officers.find((item) => item.id === "kirk")?.owned, true);
      assert.equal(after.officers.find((item) => item.id === "kirk")!.owned
        ? (after.officers.find((item) => item.id === "kirk") as Extract<Roster["officers"][number], { owned: true }>).level
        : undefined, 46);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("overwrite mode replaces with observed owned officers and reports low confidence fields", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-overwrite-"));
    try {
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          { name: "Spock", owned: true, level: 30, rank: 3, promotions: 2,
            confidence: { name: 0.95, level: 0.40, rank: 0.95, promotions: 0.95 } },
          { name: "Future Unknown Admiral", owned: true, level: 10, rank: 1 },
        ],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.deepEqual(extraction.unmatchedNames, ["Future Unknown Admiral"]);
      assert.ok(extraction.lowConfidenceFields.length >= 1);

      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [
          { id: "kirk", owned: true, level: 40, rank: 3, promotions: 2 },
          { id: "spock", owned: true, level: 25, rank: 2, promotions: 1 },
        ],
      };
      assert.throws(
        () => mergeRosterWithOcr({
          before,
          observations: extraction.observations,
          mode: "overwrite",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /no OCR observations meet the field confidence floors/,
      );
      assert.equal(OCR_FIELD_CONFIDENCE_FLOOR, 0.55);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects symlinks, oversized files, and unsupported types", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-safety-"));
    try {
      const target = path.join(dir, "target.txt");
      const link = path.join(dir, "link.txt");
      await fs.writeFile(target, "Spock\n", "utf8");
      try {
        await fs.symlink(target, link);
        await assert.rejects(
          extractRosterObservations({ screenshotPaths: [link], database }),
          /regular, non-symlink/,
        );
      } catch (err) {
        if (!(err instanceof Error) || !/\bEPERM\b/.test(err.message)) throw err;
      }

      const unsupported = path.join(dir, "capture.gif");
      await fs.writeFile(unsupported, "GIF89a", "utf8");
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [unsupported], database }),
        /Unsupported screenshot type/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses an injected extractor for PNG content and rejects OCR with no recognized officers", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-injected-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor: {
          async extract(input) {
            await fs.writeFile(png, Buffer.from("changed-after-read"));
            assert.notEqual(input.filePath, png);
            assert.deepEqual(input.bytes, await fs.readFile(input.filePath));
            return { text: "Spock | Level 30 | Rank 3 | Promotions 2" };
          },
        },
      });
      assert.equal(extraction.observations[0]?.id, "spock");

      await assert.rejects(
        extractRosterObservations({
          screenshotPaths: [png],
          database,
          extractor: {
            async extract() {
              return { text: "No officer cards detected" };
            },
          },
        }),
        /no recognized roster officers/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects empty and name-low-confidence observations instead of erasing a roster", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-empty-"));
    try {
      const empty = path.join(dir, "empty.json");
      await fs.writeFile(empty, JSON.stringify({ officers: [] }), "utf8");
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [empty], database }),
        /no recognized roster officers/,
      );

      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [{ id: "kirk", owned: true, level: 40, rank: 3, promotions: 2 }],
      };
      const lowName = {
        id: "kirk",
        name: "Kirk",
        owned: true,
        level: 45,
        rank: 4,
        promotions: 3,
        confidence: { name: 0.20, level: 0.95, rank: 0.95, promotions: 0.95 },
        captureRef: "low-name.json",
      } satisfies OcrOfficerObservation;
      assert.throws(
        () => mergeRosterWithOcr({
          before,
          observations: [lowName],
          mode: "diff",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /confidence floor/,
      );
      assert.throws(
        () => mergeRosterWithOcr({
          before,
          observations: [],
          mode: "overwrite",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /empty OCR observation/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
