import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { loadOfficerDatabase } from "../../src/crew/database.ts";
import {
  createTesseractOcrExtractor,
  extractRosterObservations,
  mergeRosterWithOcr,
  OcrError,
  OcrModelUnavailableError,
  type OcrOfficerObservation,
} from "../../src/crew/ocr.ts";
import type { Roster } from "../../src/crew/schemas.ts";

const REPO = path.resolve(import.meta.dirname, "../..");

function observation(overrides: Partial<OcrOfficerObservation> = {}): OcrOfficerObservation {
  return {
    id: "kirk",
    name: "James T. Kirk",
    owned: true,
    level: 10,
    rank: 2,
    promotions: 1,
    confidence: { name: 0.9, owned: 0.9, level: 0.9, rank: 0.9, promotions: 0.9 },
    captureRef: "shot.png",
    ...overrides,
  };
}

function roster(officers: Roster["officers"] = []): Roster {
  return {
    account: "alpha",
    last_updated: "2026-05-20T00:00:00Z",
    staleness_overrides: { warn: 7, error: 30 },
    officers,
  };
}

describe("ocr coverage gaps", () => {
  it("rejects missing, oversized, and symlink screenshots", async () => {
    const dir = await fs.mkdtemp(path.join(REPO, "coverage-ocr-read-"));
    const database = await loadOfficerDatabase();
    try {
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [path.join(dir, "missing.png")], database }),
        /Could not read screenshot/,
      );

      const huge = path.join(dir, "huge.png");
      await fs.writeFile(huge, Buffer.alloc(20 * 1024 * 1024 + 1));
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [huge], database, extractor: { async extract() { return { text: "x", confidence: { name: 1 } }; } } }),
        /exceeds/,
      );

      const target = path.join(dir, "target.png");
      const link = path.join(dir, "link.png");
      await fs.writeFile(target, Buffer.from("png"));
      try {
        await fs.symlink(target, link, "file");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
        return;
      }
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [link], database }),
        /regular, non-symlink file/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("covers tesseract runner failures and empty OCR text", async () => {
    const empty = createTesseractOcrExtractor({
      async run() { return { stdout: "   ", stderr: "" }; },
    });
    await assert.rejects(empty.extract({ captureRef: "empty.png", filePath: "empty.png", bytes: Buffer.from("x") }), OcrModelUnavailableError);

    const headerOnly = createTesseractOcrExtractor({
      async run() { return { stdout: "level\tpage\tblock\tpar\tline\tword\tleft\ttop\twidth\theight\tconf\ttext\n", stderr: "" }; },
    });
    await assert.rejects(headerOnly.extract({ captureRef: "header.png", filePath: "header.png", bytes: Buffer.from("x") }), /OCR returned no text/);

    const rethrow = createTesseractOcrExtractor({
      async run() { throw new OcrError("already classified"); },
    });
    await assert.rejects(rethrow.extract({ captureRef: "re.png", filePath: "re.png", bytes: Buffer.from("x") }), /already classified/);

    const wrapped = createTesseractOcrExtractor({
      async run() { throw new Error("tesseract missing"); },
    });
    await assert.rejects(wrapped.extract({ captureRef: "wrap.png", filePath: "wrap.png", bytes: Buffer.from("x") }), /Could not run local OCR/);

    const local = createTesseractOcrExtractor();
    await assert.rejects(
      local.extract({ captureRef: "local.png", filePath: path.join(REPO, "coverage-ocr-no-such.png"), bytes: Buffer.from("x") }),
      OcrError,
    );
  });

  it("groups spatial OCR lines and rejects ambiguous columns", async () => {
    const dir = await fs.mkdtemp(path.join(REPO, "coverage-ocr-spatial-"));
    const database = await loadOfficerDatabase();
    const image = path.join(dir, "roster.png");
    await fs.writeFile(image, Buffer.from("not-a-real-png"));
    try {
      const extracted = await extractRosterObservations({
        screenshotPaths: [image],
        database,
        extractor: {
          async extract() {
            return {
              text: "James T. Kirk",
              confidence: { name: 0.99, level: 0.99, rank: 0.99 },
              lines: [
                { text: "James T. Kirk", confidence: { name: 0.99 }, left: 10, top: 10, width: 120, height: 18 },
                { text: "Level 40 Rank 3", confidence: { level: 0.99, rank: 0.99 }, left: 12, top: 36, width: 90, height: 16 },
                { text: "Power 100", confidence: { name: 0.2 }, left: 400, top: 36, width: 40, height: 16 },
              ],
            };
          },
        },
      });
      assert.ok(extracted.observations.some((item) => item.id === "kirk"));

      await assert.rejects(extractRosterObservations({
        screenshotPaths: [image],
        database,
        extractor: {
          async extract() {
            return {
              text: "James T. Kirk",
              confidence: { name: 0.99, level: 0.99 },
              lines: [
                { text: "James T. Kirk", confidence: { name: 0.99 }, left: 10, top: 20, width: 80, height: 18 },
                { text: "Spock", confidence: { name: 0.99 }, left: 30, top: 20, width: 80, height: 18 },
                { text: "Level 12", confidence: { level: 0.99 }, left: 20, top: 50, width: 40, height: 16 },
              ],
            };
          },
        },
      }), /Ambiguous OCR layout/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid JSON fixtures and out-of-range levels", async () => {
    const dir = await fs.mkdtemp(path.join(REPO, "coverage-ocr-json-"));
    const database = await loadOfficerDatabase();
    try {
      const invalid = path.join(dir, "bad.json");
      await fs.writeFile(invalid, "{", "utf8");
      await assert.rejects(
        extractRosterObservations({ screenshotPaths: [invalid], database }),
        /Invalid OCR fixture JSON/,
      );

      const ranged = path.join(dir, "range.json");
      await fs.writeFile(ranged, JSON.stringify({
        officers: [{ id: "kirk", owned: true, level: 0, rank: 9, confidence: { name: 0.9, level: 0.9, rank: 0.9 } }],
      }), "utf8");
      const extracted = await extractRosterObservations({ screenshotPaths: [ranged], database });
      const kirk = extracted.observations.find((item) => item.id === "kirk");
      assert.equal(kirk?.level, undefined);
      assert.equal(kirk?.rank, undefined);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("covers overwrite refusals, unowned diff merges, and staleness preservation", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    assert.throws(() => mergeRosterWithOcr({
      before: roster(),
      observations: [observation({ confidence: { name: 0.1, owned: 0.1, level: 0.1, rank: 0.1, promotions: 0.1 } })],
      mode: "overwrite",
      now,
    }), /no OCR observations meet the field confidence floors/);

    assert.throws(() => mergeRosterWithOcr({
      before: roster(),
      observations: [
        observation({ id: "spock", name: "Spock" }),
        observation({ confidence: { name: 0.2, owned: 0.2, level: 0.2, rank: 0.2, promotions: 0.2 } }),
      ],
      mode: "overwrite",
      now,
    }), /low-confidence or incomplete fields/);

    assert.throws(() => mergeRosterWithOcr({
      before: roster(),
      observations: [observation({ owned: false, level: undefined, rank: undefined, promotions: undefined })],
      mode: "overwrite",
      now,
    }), /no OCR observations meet the field confidence floors/);

    const merged = mergeRosterWithOcr({
      before: roster([{ id: "spock", owned: true, level: 5, rank: 1, promotions: 0 }]),
      observations: [observation({ id: "kirk", owned: false, level: undefined, rank: undefined, promotions: undefined })],
      mode: "diff",
      now,
    });
    assert.equal(merged.officers.find((officer) => officer.id === "kirk")?.owned, false);
    assert.deepEqual(merged.staleness_overrides, { warn: 7, error: 30 });
  });
});
