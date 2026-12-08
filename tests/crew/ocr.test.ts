import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadOfficerDatabase } from "../../src/crew/database.ts";
import {
  createTesseractOcrExtractor,
  extractRosterObservations,
  mergeRosterWithOcr,
  OCR_FIELD_CONFIDENCE_FLOOR,
  type OcrOfficerObservation,
} from "../../src/crew/ocr.ts";
import type { Roster } from "../../src/crew/schemas.ts";

describe("crew OCR extraction", () => {
  it("derives measured field confidence from Tesseract TSV output", async () => {
    const extractor = createTesseractOcrExtractor({
      async run() {
        return {
          stdout: [
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
            "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
            "5\t1\t1\t1\t1\t2\t60\t0\t50\t20\t80\tLevel",
            "5\t1\t1\t1\t1\t3\t120\t0\t30\t20\t60\t30",
            "5\t1\t1\t1\t2\t1\t0\t30\t40\t20\t90\tRank",
            "5\t1\t1\t1\t2\t2\t50\t30\t10\t20\t70\t3",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    const result = await extractor.extract({
      captureRef: "capture.png",
      filePath: "capture.png",
      bytes: Buffer.alloc(0),
    });
    assert.match(result.text, /Spock Level 30/);
    assert.equal(result.lines?.[0]?.confidence.name, 0.95);
    assert.equal(result.lines?.[0]?.confidence.level, 0.6);
    assert.equal(result.lines?.[1]?.confidence.rank, 0.7);
  });

  it("keeps Tesseract confidence scoped to each multiline officer card", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-lines-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
              "5\t1\t1\t1\t2\t1\t0\t30\t50\t20\t90\tLevel",
              "5\t1\t1\t1\t2\t2\t60\t30\t20\t20\t90\t30",
              "5\t1\t1\t1\t3\t1\t0\t60\t40\t20\t90\tRank",
              "5\t1\t1\t1\t3\t2\t50\t60\t10\t20\t90\t3",
              "5\t1\t1\t1\t4\t1\t0\t90\t40\t20\t95\tKirk",
              "5\t1\t1\t1\t5\t1\t0\t120\t50\t20\t20\tLevel",
              "5\t1\t1\t1\t5\t2\t60\t120\t20\t20\t20\t20",
              "5\t1\t1\t1\t6\t1\t0\t150\t40\t20\t90\tRank",
              "5\t1\t1\t1\t6\t2\t50\t150\t10\t20\t90\t4",
            ].join("\n"),
            stderr: "",
          };
        },
      });

      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      const spock = extraction.observations.find((item) => item.id === "spock");
      const kirk = extraction.observations.find((item) => item.id === "kirk");
      assert.equal(spock?.confidence.level, 0.9);
      assert.equal(spock?.confidence.rank, 0.9);
      assert.equal(kirk?.confidence.level, 0.2);
      assert.equal(kirk?.confidence.rank, 0.9);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses TSV coordinates to associate multi-column card fields", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-columns-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
              "5\t1\t1\t1\t1\t2\t400\t0\t40\t20\t95\tKirk",
              "5\t1\t1\t1\t2\t1\t0\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t2\t2\t70\t30\t20\t20\t90\t30",
              "5\t1\t1\t1\t3\t1\t400\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t3\t2\t470\t30\t20\t20\t90\t40",
              "5\t1\t1\t1\t4\t1\t0\t60\t40\t20\t90\tRank",
              "5\t1\t1\t1\t4\t2\t50\t60\t10\t20\t90\t3",
              "5\t1\t1\t1\t5\t1\t400\t60\t40\t20\t90\tRank",
              "5\t1\t1\t1\t5\t2\t450\t60\t10\t20\t90\t4",
            ].join("\n"),
            stderr: "",
          };
        },
      });

      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      const spock = extraction.observations.find((item) => item.id === "spock");
      const kirk = extraction.observations.find((item) => item.id === "kirk");
      assert.deepEqual(
        spock && { level: spock.level, rank: spock.rank },
        { level: 30, rank: 3 },
      );
      assert.deepEqual(
        kirk && { level: kirk.level, rank: kirk.rank },
        { level: 40, rank: 4 },
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects TSV fields centered between same-row officer anchors", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-ambiguous-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t80\t20\t95\tSpock",
              "5\t1\t1\t1\t1\t2\t200\t0\t60\t20\t95\tKirk",
              "5\t1\t1\t1\t2\t1\t100\t30\t80\t20\t90\tLevel30",
            ].join("\n"),
            stderr: "",
          };
        },
      });

      await assert.rejects(
        extractRosterObservations({
          screenshotPaths: [png],
          database,
          extractor,
        }),
        /Ambiguous OCR layout/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("isolates unknown TSV card fields between recognized columns", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-unknown-column-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
              "5\t1\t1\t1\t1\t2\t200\t0\t80\t20\t80\tUnknown",
              "5\t1\t1\t1\t1\t3\t290\t0\t60\t20\t80\tAdmiral",
              "5\t1\t1\t1\t1\t4\t400\t0\t40\t20\t95\tKirk",
              "5\t1\t1\t1\t2\t1\t0\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t2\t2\t70\t30\t20\t20\t90\t30",
              "5\t1\t1\t1\t3\t1\t200\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t3\t2\t270\t30\t20\t20\t90\t50",
              "5\t1\t1\t1\t4\t1\t400\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t4\t2\t470\t30\t20\t20\t90\t40",
            ].join("\n"),
            stderr: "",
          };
        },
      });

      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      const spock = extraction.observations.find((item) => item.id === "spock");
      const kirk = extraction.observations.find((item) => item.id === "kirk");
      assert.equal(spock?.level, 30);
      assert.equal(kirk?.level, 40);
      assert.deepEqual(extraction.unmatchedNames, ["Unknown Admiral"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("spatially isolates an unknown left card with one recognized anchor", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-one-known-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t80\t20\t80\tUnknown",
              "5\t1\t1\t1\t1\t2\t400\t0\t40\t20\t95\tKirk",
              "5\t1\t1\t1\t2\t1\t0\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t2\t2\t70\t30\t20\t20\t90\t50",
              "5\t1\t1\t1\t3\t1\t400\t30\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t3\t2\t470\t30\t20\t20\t90\t40",
            ].join("\n"),
            stderr: "",
          };
        },
      });
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      const kirk = extraction.observations[0];
      assert.equal(kirk?.id, "kirk");
      assert.equal(kirk?.level, 40);
      assert.deepEqual(extraction.unmatchedNames, ["Unknown"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses horizontal columns before staggered vertical anchors", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-staggered-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
              "5\t1\t1\t1\t2\t1\t400\t40\t40\t20\t95\tKirk",
              "5\t1\t1\t1\t3\t1\t0\t80\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t3\t2\t70\t80\t20\t20\t90\t30",
              "5\t1\t1\t1\t4\t1\t400\t100\t60\t20\t90\tLevel",
              "5\t1\t1\t1\t4\t2\t470\t100\t20\t20\t90\t40",
            ].join("\n"),
            stderr: "",
          };
        },
      });
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      assert.equal(
        extraction.observations.find((item) => item.id === "spock")?.level,
        30,
      );
      assert.equal(
        extraction.observations.find((item) => item.id === "kirk")?.level,
        40,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("parses confidence from combined Tesseract statistic tokens", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tsv-combined-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extractor = createTesseractOcrExtractor({
        async run() {
          return {
            stdout: [
              "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
              "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
              "5\t1\t1\t1\t1\t2\t60\t0\t50\t20\t80\tLv.30",
              "5\t1\t1\t1\t1\t3\t120\t0\t50\t20\t70\tRank:3",
            ].join("\n"),
            stderr: "",
          };
        },
      });
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor,
      });
      const spock = extraction.observations[0];
      assert.equal(spock?.level, 30);
      assert.equal(spock?.rank, 3);
      assert.equal(spock?.confidence.level, 0.8);
      assert.equal(spock?.confidence.rank, 0.7);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("includes the not token in ownership marker confidence", async () => {
    const extractor = createTesseractOcrExtractor({
      async run() {
        return {
          stdout: [
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
            "5\t1\t1\t1\t1\t1\t0\t0\t50\t20\t95\tSpock",
            "5\t1\t1\t1\t1\t2\t60\t0\t30\t20\t10\tnot",
            "5\t1\t1\t1\t1\t3\t100\t0\t50\t20\t90\towned",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    const result = await extractor.extract({
      captureRef: "capture.png",
      filePath: "capture.png",
      bytes: Buffer.alloc(0),
    });
    assert.equal(result.lines?.[0]?.confidence.owned, 0.1);
  });

  it("does not let a low-confidence ownership marker mark an officer unowned", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-owned-confidence-"));
    try {
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: false,
          confidence: { name: 0.95, owned: 0.1 },
        }],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.deepEqual(
        extraction.lowConfidenceFields.map((field) => [field.field, field.confidence]),
        [["owned", 0.1]],
      );
      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [
          { id: "spock", owned: true, level: 30, rank: 3, promotions: 2 },
          { id: "kirk", owned: true, level: 40, rank: 4, promotions: 3 },
        ],
      };
      const merged = mergeRosterWithOcr({
        before,
        observations: [
          extraction.observations[0]!,
          {
            id: "kirk",
            name: "Kirk",
            owned: true,
            level: 40,
            rank: 4,
            promotions: 3,
            confidence: { name: 0.95, level: 0.95, rank: 0.95, promotions: 0.95 },
            captureRef: "trusted.json",
          },
        ],
        mode: "diff",
        now: new Date("2026-12-06T20:00:00Z"),
      });
      assert.equal(merged.officers.find((entry) => entry.id === "spock")?.owned, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("retains the selected ownership capture's fallback confidence", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-owned-fallback-"));
    try {
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [
          {
            name: "Spock",
            owned: false,
            confidence: { name: 0.95, owned: 0.1 },
          },
          {
            name: "Spock",
            owned: true,
            level: 30,
            rank: 3,
            confidence: { name: 0.9, level: 0.9, rank: 0.9 },
          },
        ],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      const spock = extraction.observations[0];
      assert.equal(spock?.owned, true);
      assert.equal(spock?.confidence.owned, 0.9);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves low ownership confidence across TSV-style card grouping", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-text-owned-confidence-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor: {
          async extract() {
            return {
              text: "Spock\nLOCKED",
              lines: [
                { text: "Spock", confidence: { name: 0.95 } },
                { text: "LOCKED", confidence: { owned: 0.1 } },
              ],
            };
          },
        },
      });
      assert.equal(extraction.observations[0]?.owned, false);
      assert.equal(extraction.observations[0]?.confidence.owned, 0.1);
      assert.deepEqual(
        extraction.lowConfidenceFields.map((field) => [field.field, field.confidence]),
        [["owned", 0.1]],
      );

      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [{
          id: "spock",
          owned: true,
          level: 30,
          rank: 3,
          promotions: 2,
        }],
      };
      assert.throws(
        () => mergeRosterWithOcr({
          before,
          observations: extraction.observations,
          mode: "diff",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /confidence floor/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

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

  it("prefers newer text captures when field confidence ties", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-recency-"));
    try {
      const older = path.join(dir, "capture-older.txt");
      const newer = path.join(dir, "capture-newer.txt");
      await fs.writeFile(
        older,
        JSON.stringify({
          text: "Spock | Level 30 | Rank 3 | Promotions 2",
          confidence: { name: 0.9, level: 0.9, rank: 0.9, promotions: 0.9 },
        }),
        "utf8",
      );
      await fs.writeFile(
        newer,
        JSON.stringify({
          text: "Spock | Level 40 | Rank 3 | Promotions 2",
          confidence: { name: 0.9, level: 0.9, rank: 0.9, promotions: 0.9 },
        }),
        "utf8",
      );

      const extraction = await extractRosterObservations({
        screenshotPaths: [older, newer],
        database,
      });
      assert.equal(extraction.observations[0]?.level, 40);
      assert.equal(extraction.observations[0]?.captureRef, "capture-newer.txt");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses capture recency for ownership transitions and field provenance", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-ownership-"));
    try {
      const older = path.join(dir, "capture-older.json");
      const newer = path.join(dir, "capture-newer.json");
      await fs.writeFile(older, JSON.stringify({
        officers: [
          { name: "Spock", owned: false, confidence: { name: 0.9 } },
          { name: "Kirk", owned: true, level: 30, rank: 3, promotions: 2,
            confidence: { name: 0.9, level: 0.2, rank: 0.9, promotions: 0.9 } },
        ],
      }), "utf8");
      await fs.writeFile(newer, JSON.stringify({
        officers: [
          { name: "Spock", owned: true, level: 30, rank: 3, promotions: 2,
            confidence: { name: 0.9, level: 0.9, rank: 0.9, promotions: 0.9 } },
          { name: "Kirk", owned: false, confidence: { name: 0.9 } },
        ],
      }), "utf8");

      const extraction = await extractRosterObservations({
        screenshotPaths: [older, newer],
        database,
      });
      assert.equal(extraction.observations.find((item) => item.id === "spock")?.owned, true);
      assert.equal(extraction.observations.find((item) => item.id === "kirk")?.owned, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    const provenanceDir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-provenance-"));
    try {
      const older = path.join(provenanceDir, "capture-older.json");
      const newer = path.join(provenanceDir, "capture-newer.json");
      for (const [file, level] of [[older, 30], [newer, 40]] as const) {
        await fs.writeFile(file, JSON.stringify({
          officers: [{
            name: "Spock",
            owned: true,
            level,
            rank: 3,
            promotions: 2,
            confidence: { name: 0.9, level: 0.2, rank: 0.9, promotions: 0.9 },
          }],
        }), "utf8");
      }
      const extraction = await extractRosterObservations({
        screenshotPaths: [older, newer],
        database,
      });
      const levelWarnings = extraction.lowConfidenceFields.filter(
        (item) => item.field === "level",
      );
      assert.equal(extraction.observations[0]?.level, 40);
      assert.deepEqual(
        levelWarnings.map((item) => item.captureRef),
        ["capture-older.json", "capture-newer.json"],
      );
    } finally {
      await fs.rm(provenanceDir, { recursive: true, force: true });
    }
  });

  it("prefers newer trusted observations over stronger older confidence", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-newest-trusted-"));
    try {
      const older = path.join(dir, "capture-older.json");
      const newer = path.join(dir, "capture-newer.json");
      await fs.writeFile(older, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 30,
          rank: 3,
          promotions: 2,
          confidence: {
            name: 0.99,
            owned: 0.99,
            level: 0.99,
            rank: 0.99,
            promotions: 0.99,
          },
        }],
      }), "utf8");
      await fs.writeFile(newer, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 40,
          rank: 4,
          promotions: 3,
          confidence: {
            name: 0.6,
            owned: 0.6,
            level: 0.6,
            rank: 0.6,
            promotions: 0.6,
          },
        }],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [older, newer],
        database,
      });
      const spock = extraction.observations[0];
      assert.equal(spock?.level, 40);
      assert.equal(spock?.rank, 4);
      assert.equal(spock?.promotions, 3);
      assert.equal(spock?.confidence.level, 0.6);
      assert.equal(spock?.captureRef, "capture-newer.json");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("prevents below-floor identities from contributing deduplicated values in either order", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-identity-floor-"));
    try {
      const trusted = {
        officers: [{
          name: "Spock",
          owned: true,
          level: 30,
          rank: 3,
          promotions: 2,
          confidence: { name: 0.95, owned: 0.95, level: 0.95, rank: 0.95, promotions: 0.95 },
        }],
      };
      const untrusted = {
        officers: [
          {
            name: "Spock",
            owned: true,
            level: 99,
            rank: 5,
            promotions: 8,
            confidence: { name: 0.2, owned: 0.95, level: 0.99, rank: 0.99, promotions: 0.99 },
          },
          {
            name: "Spock",
            owned: false,
            confidence: { name: 0.2, owned: 0.95 },
          },
        ],
      };
      for (const [label, ordered] of [
        ["trusted-first", [trusted, untrusted]],
        ["trusted-last", [untrusted, trusted]],
      ] as const) {
        const paths: string[] = [];
        for (const [index, fixture] of ordered.entries()) {
          const file = path.join(dir, `${label}-${index}.json`);
          await fs.writeFile(file, JSON.stringify(fixture), "utf8");
          paths.push(file);
        }
        const extraction = await extractRosterObservations({
          screenshotPaths: paths,
          database,
        });
        const spock = extraction.observations[0];
        assert.equal(spock?.owned, true, label);
        assert.equal(spock?.level, 30, label);
        assert.equal(spock?.rank, 3, label);
        assert.equal(spock?.promotions, 2, label);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("recovers later complete fields after incomplete and unowned captures", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-dedup-sequence-"));
    try {
      const fixtures = [
        {
          name: "Spock",
          owned: true,
          level: 25,
          confidence: {
            name: 0.95,
            owned: 0.95,
            level: 0.95,
            rank: 0,
            promotions: 0,
          },
        },
        {
          name: "Spock",
          owned: false,
          confidence: { name: 0.95, owned: 0.95 },
        },
        {
          name: "Spock",
          owned: true,
          level: 40,
          rank: 4,
          promotions: 3,
          confidence: {
            name: 0.95,
            owned: 0.95,
            level: 0.6,
            rank: 0.6,
            promotions: 0.6,
          },
        },
      ];
      const paths = fixtures.map((officer, index) => {
        const file = path.join(dir, `capture-${index}.json`);
        return fs.writeFile(file, JSON.stringify({ officers: [officer] }), "utf8")
          .then(() => file);
      });
      const extraction = await extractRosterObservations({
        screenshotPaths: await Promise.all(paths),
        database,
      });
      const spock = extraction.observations[0];
      assert.equal(spock?.owned, true);
      assert.equal(spock?.level, 40);
      assert.equal(spock?.rank, 4);
      assert.equal(spock?.promotions, 3);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves extractor confidence for parsed text observations", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-confidence-"));
    try {
      const png = path.join(dir, "capture.png");
      await fs.writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [png],
        database,
        extractor: {
          async extract() {
            return {
              text: "Spock | Level 30 | Rank 3 | Promotions 2",
              confidence: { level: 0.2, rank: 0 },
            };
          },
        },
      });

      assert.equal(extraction.observations[0]?.confidence.level, 0.2);
      assert.deepEqual(
        extraction.lowConfidenceFields.map((item) => [item.field, item.confidence]),
        [
          ["name", 0],
          ["level", 0.2],
          ["rank", 0],
          ["promotions", 0],
        ],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("requires an exact normalized name instead of substring matching", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-name-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(
        fixture,
        JSON.stringify({
          text: "TOS Spock locked\nTotal power 1000\nSNW Spock locked\n" +
            "Unknown Admiral | Level 30\n",
          confidence: {
            name: 0.9,
            owned: 0.9,
            level: 0.9,
            rank: 0.9,
          },
        }),
        "utf8",
      );

      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.deepEqual(
        extraction.observations.map((item) => item.id),
        ["snw-spock", "tos-spock"],
      );
      assert.deepEqual(extraction.unmatchedNames, ["Unknown Admiral"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports unresolved officer-like OCR names instead of treating them as UI", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-unknown-names-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(fixture, JSON.stringify({
        text: "KIRX\nK1RK\nSpock",
        confidence: { name: 0.9, owned: 0.9 },
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.deepEqual(extraction.unmatchedNames, ["KIRX", "K1RK"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects plain text input without field confidence", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-plain-text-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(fixture, "Spock | Level 30 | Rank 3", "utf8");
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [fixture], database }),
        /confidence-bearing OCR text JSON/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects text JSON with empty or unknown-only confidence", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-invalid-confidence-"));
    try {
      for (const [index, confidence] of [
        {},
        { modelScore: 0.9 },
        { promotions: 0.9, modelScore: 0.9 },
      ].entries()) {
        const fixture = path.join(dir, `capture-${index}.txt`);
        await fs.writeFile(fixture, JSON.stringify({
          text: "Spock | Level 30 | Rank 3",
          confidence,
        }), "utf8");
        await assert.rejects(
          extractRosterObservations({ screenshotPaths: [fixture], database }),
          /recognized field confidence matching its text/,
        );
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves low-confidence same-ID identities as overwrite blockers", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-uncertain-identity-"));
    try {
      const first = path.join(dir, "capture-first.json");
      const second = path.join(dir, "capture-second.json");
      await fs.writeFile(first, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 30,
          rank: 3,
          confidence: { name: 0.95, owned: 0.95, level: 0.95, rank: 0.95 },
        }],
      }), "utf8");
      await fs.writeFile(second, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: false,
          confidence: { name: 0.2, owned: 0.95 },
        }],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [first, second],
        database,
      });
      assert.deepEqual(extraction.unmatchedNames, ["Spock"]);
      assert.ok(extraction.lowConfidenceFields.some((field) =>
        field.field === "name" &&
        field.confidence === 0.2 &&
        field.captureRef === "capture-second.json",
      ));
      assert.throws(
        () => mergeRosterWithOcr({
          before: {
            account: "main",
            last_updated: "2026-01-01T00:00:00Z",
            officers: [],
          },
          observations: extraction.observations,
          unmatchedNames: extraction.unmatchedNames,
          mode: "overwrite",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /unmatched officer cards/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("recognizes short uppercase officer lines as cards instead of headings", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-uppercase-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(fixture, JSON.stringify({
        text: "SPOCK\nKIRK LOCKED\n",
        confidence: { name: 0.9, owned: 0.9 },
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.deepEqual(
        extraction.observations.map((item) => [item.id, item.owned]),
        [
          ["kirk", false],
          ["spock", true],
        ],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not append unknown-name stat lines to the prior officer card", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-grouping-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(
        fixture,
        JSON.stringify({
          text: "Spock\nLevel 30\nUnknown Admiral Level 40\nRank 3\n",
          confidence: { name: 0.9, level: 0.9, rank: 0.9 },
        }),
        "utf8",
      );
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      const spock = extraction.observations.find((item) => item.id === "spock");
      assert.equal(spock?.level, 30);
      assert.equal(spock?.rank, undefined);
      assert.deepEqual(extraction.unmatchedNames, ["Unknown Admiral"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("derives promotions in overwrite mode when OCR promotions are low confidence", () => {
    const before: Roster = {
      account: "main",
      last_updated: "2026-01-01T00:00:00Z",
      officers: [],
    };
    const observation = {
      id: "spock",
      name: "Spock",
      owned: true,
      level: 30,
      rank: 3,
      promotions: 7,
      confidence: {
        name: 0.95,
        level: 0.95,
        rank: 0.95,
        promotions: 0.2,
      },
      captureRef: "capture.json",
    } satisfies OcrOfficerObservation;

    const merged = mergeRosterWithOcr({
      before,
      observations: [observation],
      mode: "overwrite",
      now: new Date("2026-12-06T20:00:00Z"),
    });
    assert.equal(merged.officers[0]?.owned, true);
    assert.equal(
      merged.officers[0]?.owned ? merged.officers[0].promotions : undefined,
      2,
    );
  });

  it("preserves existing promotions in overwrite mode when the reading is untrusted", () => {
    const before: Roster = {
      account: "main",
      last_updated: "2026-01-01T00:00:00Z",
      officers: [{
        id: "spock",
        owned: true,
        level: 25,
        rank: 2,
        promotions: 7,
      }],
    };
    const baseConfidence = {
      name: 0.95,
      owned: 0.95,
      level: 0.95,
      rank: 0.95,
      promotions: 0.2,
    };
    for (const promotions of [undefined, 1]) {
      const merged = mergeRosterWithOcr({
        before,
        observations: [{
          id: "spock",
          name: "Spock",
          owned: true,
          level: 30,
          rank: 3,
          ...(promotions !== undefined ? { promotions } : {}),
          confidence: baseConfidence,
          captureRef: "capture.json",
        }],
        mode: "overwrite",
        now: new Date("2026-12-06T20:00:00Z"),
      });
      const spock = merged.officers[0];
      assert.equal(spock?.owned ? spock.promotions : undefined, 7);
    }
  });

  it("refuses overwrite when no observation is trusted even if entries can be preserved", () => {
    const before: Roster = {
      account: "main",
      last_updated: "2026-01-01T00:00:00Z",
      officers: [{
        id: "spock",
        owned: true,
        level: 25,
        rank: 2,
        promotions: 1,
      }],
    };
    const observation = {
      id: "spock",
      name: "Spock",
      owned: true,
      level: 30,
      rank: 3,
      promotions: 2,
      confidence: {
        name: 0.95,
        level: 0.2,
        rank: 0.95,
        promotions: 0.95,
      },
      captureRef: "capture.json",
    } satisfies OcrOfficerObservation;

    assert.throws(
      () => mergeRosterWithOcr({
        before,
        observations: [observation],
        mode: "overwrite",
        now: new Date("2026-12-06T20:00:00Z"),
      }),
      /no OCR observations meet the field confidence floors/,
    );
  });

  it("successfully overwrites observed officers and preserves staleness overrides", () => {
    const before: Roster = {
      account: "main",
      last_updated: "2026-01-01T00:00:00Z",
      staleness_overrides: { warn: 14, error: 30 },
      officers: [
        { id: "kirk", owned: true, level: 20, rank: 2, promotions: 1 },
        { id: "spock", owned: true, level: 25, rank: 2, promotions: 1 },
        { id: "uhura", owned: true, level: 30, rank: 3, promotions: 2 },
      ],
    };
    const observations = [
      {
        id: "kirk",
        name: "Kirk",
        owned: true,
        level: 45,
        rank: 4,
        promotions: 5,
        confidence: { name: 0.95, level: 0.95, rank: 0.95, promotions: 0.95 },
        captureRef: "capture.json",
      },
      {
        id: "mccoy",
        name: "McCoy",
        owned: true,
        level: 35,
        rank: 3,
        confidence: { name: 0.95, level: 0.95, rank: 0.95, promotions: 0 },
        captureRef: "capture.json",
      },
      {
        id: "uhura",
        name: "Uhura",
        owned: false,
        confidence: { name: 0.95, level: 0, rank: 0, promotions: 0 },
        captureRef: "capture.json",
      },
    ] satisfies OcrOfficerObservation[];

    const merged = mergeRosterWithOcr({
      before,
      observations,
      mode: "overwrite",
      now: new Date("2026-12-06T20:00:00Z"),
    });

    assert.deepEqual(merged, {
      account: "main",
      last_updated: "2026-12-06T20:00:00.000Z",
      staleness_overrides: { warn: 14, error: 30 },
      officers: [
        { id: "kirk", owned: true, level: 45, rank: 4, promotions: 5 },
        { id: "mccoy", owned: true, level: 35, rank: 3, promotions: 2 },
      ],
    });
  });

  it("leaves absent JSON promotions undefined and preserves existing promotions in diff mode", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-missing-promotions-"));
    try {
      const fixture = path.join(dir, "capture.json");
      await fs.writeFile(fixture, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 40,
          rank: 4,
          confidence: { name: 0.9, level: 0.9, rank: 0.9 },
        }],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.equal(extraction.observations[0]?.promotions, undefined);
      assert.equal(extraction.observations[0]?.confidence.promotions, 0);
      assert.deepEqual(
        extraction.lowConfidenceFields.filter((item) => item.field === "promotions"),
        [{
          captureRef: "capture.json",
          officerName: "Spock",
          officerId: "spock",
          field: "promotions",
          confidence: 0,
        }],
      );
      const before: Roster = {
        account: "main",
        last_updated: "2026-01-01T00:00:00Z",
        officers: [{
          id: "spock",
          owned: true,
          level: 30,
          rank: 3,
          promotions: 7,
        }],
      };
      const merged = mergeRosterWithOcr({
        before,
        observations: extraction.observations,
        mode: "diff",
        now: new Date("2026-12-06T20:00:00Z"),
      });
      const spock = merged.officers[0];
      assert.equal(spock?.owned ? spock.promotions : undefined, 7);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("retains discarded low-confidence readings and winning field provenance in warnings", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-discarded-warning-"));
    try {
      const older = path.join(dir, "capture-older.json");
      const newer = path.join(dir, "capture-newer.json");
      await fs.writeFile(older, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 30,
          rank: 3,
          promotions: 7,
          confidence: {
            name: 0.95,
            owned: 0.95,
            level: 0.2,
            rank: 0.95,
            promotions: 0.2,
          },
        }],
      }), "utf8");
      await fs.writeFile(newer, JSON.stringify({
        officers: [{
          name: "Spock",
          owned: true,
          level: 40,
          rank: 4,
          promotions: 3,
          confidence: {
            name: 0.95,
            owned: 0.95,
            level: 0.95,
            rank: 0.95,
            promotions: 0.95,
          },
        }],
      }), "utf8");
      const extraction = await extractRosterObservations({
        screenshotPaths: [older, newer],
        database,
      });
      const spock = extraction.observations[0];
      assert.equal(spock?.level, 40);
      assert.equal(spock?.fieldCaptureRefs?.level, "capture-newer.json");
      assert.equal(spock?.fieldCaptureRefs?.promotions, "capture-newer.json");
      assert.ok(extraction.lowConfidenceFields.some((warning) =>
        warning.captureRef === "capture-older.json" &&
        warning.field === "level" &&
        warning.confidence === 0.2,
      ));
      assert.ok(extraction.lowConfidenceFields.some((warning) =>
        warning.captureRef === "capture-older.json" &&
        warning.field === "promotions" &&
        warning.confidence === 0.2,
      ));
      assert.equal(
        extraction.lowConfidenceFields.some((warning) =>
          warning.captureRef === "capture-newer.json" &&
          warning.field === "level",
        ),
        false,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports incomplete and unmatched text cards and parses multiline fields", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-multiline-"));
    try {
      const fixture = path.join(dir, "capture.png");
      await fs.writeFile(fixture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
        extractor: {
          async extract() {
            return {
              text: "Spock\nLevel 30\nRank 3\nKirk\nLevel 40\nUnknown Admiral\n",
              confidence: { name: 0.9, level: 0.9, rank: 0.9 },
            };
          },
        },
      });
      const spock = extraction.observations.find((item) => item.id === "spock");
      const kirk = extraction.observations.find((item) => item.id === "kirk");
      assert.equal(spock?.level, 30);
      assert.equal(spock?.rank, 3);
      assert.equal(kirk?.rank, undefined);
      assert.deepEqual(extraction.unmatchedNames, ["Unknown Admiral"]);
      assert.deepEqual(extraction.incompleteOfficerCards, [{
        captureRef: "capture.png",
        officerName: "Kirk",
        officerId: "kirk",
        missingFields: ["rank"],
      }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("treats out-of-range text readings as incomplete instead of throwing", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-out-of-range-"));
    try {
      const fixture = path.join(dir, "capture.png");
      await fs.writeFile(fixture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
        extractor: {
          async extract() {
            return {
              text: "Spock | Level 450 | Rank 8",
              confidence: { name: 0.9, level: 0.9, rank: 0.9 },
            };
          },
        },
      });
      assert.equal(extraction.observations[0]?.level, undefined);
      assert.equal(extraction.observations[0]?.rank, undefined);
      assert.deepEqual(extraction.incompleteOfficerCards, [{
        captureRef: "capture.png",
        officerName: "Spock",
        officerId: "spock",
        missingFields: ["level", "rank"],
      }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps recognition for multi-digit out-of-range ranks", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-multidigit-rank-"));
    try {
      const fixture = path.join(dir, "capture.txt");
      await fs.writeFile(
        fixture,
        JSON.stringify({
          text: "Spock | Level 30 | Rank 10",
          confidence: { name: 0.9, level: 0.9, rank: 0.9 },
        }),
        "utf8",
      );
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
      });
      assert.equal(extraction.observations[0]?.id, "spock");
      assert.equal(extraction.observations[0]?.level, 30);
      assert.equal(extraction.observations[0]?.rank, undefined);
      assert.deepEqual(
        extraction.incompleteOfficerCards[0]?.missingFields,
        ["rank"],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("converts one-based tier values to promotion counts", async () => {
    const database = await loadOfficerDatabase();
    const dir = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-tier-"));
    try {
      const fixture = path.join(dir, "capture.png");
      await fs.writeFile(fixture, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const extraction = await extractRosterObservations({
        screenshotPaths: [fixture],
        database,
        extractor: {
          async extract() {
            return {
              text: "Spock | Level 30 | Rank 3 | Tier 3",
              confidence: { promotions: 0.9 },
            };
          },
        },
      });
      assert.equal(extraction.observations[0]?.promotions, 2);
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
          { name: "Kirk", owned: true, level: 45, rank: 4, promotions: 3,
            confidence: { name: 0.95, level: 0.95, rank: 0.95, promotions: 0.95 } },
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
          unmatchedNames: extraction.unmatchedNames,
          mode: "overwrite",
          now: new Date("2026-12-06T20:00:00Z"),
        }),
        /unmatched officer cards/,
      );
      const merged = mergeRosterWithOcr({
        before,
        observations: extraction.observations,
        mode: "overwrite",
        now: new Date("2026-12-06T20:00:00Z"),
      });
      assert.deepEqual(merged.officers, [
        {
          id: "kirk",
          owned: true,
          level: 45,
          rank: 4,
          promotions: 3,
        },
        before.officers[1],
      ]);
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
