import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { OfficerDatabase } from "./database.ts";
import type { Roster, RosterEntry } from "./schemas.ts";

export const OCR_FIELD_CONFIDENCE_FLOOR = 0.55;
export const OCR_MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;

export const OcrFieldConfidenceSchema = z.object({
  name: z.number().min(0).max(1),
  owned: z.number().min(0).max(1).optional(),
  level: z.number().min(0).max(1),
  rank: z.number().min(0).max(1),
  promotions: z.number().min(0).max(1),
});
export type OcrFieldConfidence = z.infer<typeof OcrFieldConfidenceSchema>;

export const OcrOfficerObservationSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  name: z.string().min(1),
  owned: z.boolean(),
  level: z.number().int().min(1).max(100).optional(),
  rank: z.number().int().min(1).max(5).optional(),
  promotions: z.number().int().min(0).optional(),
  confidence: OcrFieldConfidenceSchema,
  captureRef: z.string().min(1),
  fieldCaptureRefs: z.object({
    name: z.string().min(1).optional(),
    owned: z.string().min(1).optional(),
    level: z.string().min(1).optional(),
    rank: z.string().min(1).optional(),
    promotions: z.string().min(1).optional(),
  }).optional(),
});
export type OcrOfficerObservation = z.infer<typeof OcrOfficerObservationSchema>;

export const OcrCaptureTextSchema = z.object({
  text: z.string().min(1),
  confidence: z
    .object({
      name: z.number().min(0).max(1).optional(),
      owned: z.number().min(0).max(1).optional(),
      level: z.number().min(0).max(1).optional(),
      rank: z.number().min(0).max(1).optional(),
      promotions: z.number().min(0).max(1).optional(),
    })
    .passthrough()
    .refine(
      (value) =>
        ["name", "owned", "level", "rank", "promotions"].some(
          (field) => value[field as keyof typeof value] !== undefined,
        ),
      "confidence must include at least one recognized field",
    ),
}).superRefine((value, context) => {
  const requiredFields: Array<keyof OcrFieldConfidence> = ["name"];
  if (/\b(?:unowned|not owned|locked|missing)\b/i.test(value.text)) {
    requiredFields.push("owned");
  }
  if (/\b(?:level|lv\.?|lvl)\s*[:=-]?\s*\d+/i.test(value.text)) {
    requiredFields.push("level");
  }
  if (/\b(?:rank|pips?)\s*[:=-]?\s*\d+/i.test(value.text)) {
    requiredFields.push("rank");
  }
  if (/\b(?:promotions?|tiers?)\s*[:=-]?\s*\d+/i.test(value.text)) {
    requiredFields.push("promotions");
  }
  for (const field of requiredFields) {
    if (value.confidence[field] === undefined) {
      context.addIssue({
        code: "custom",
        path: ["confidence", field],
        message: `confidence.${field} is required for text containing ${field} data`,
      });
    }
  }
});

export const OcrCaptureObservationSchema = z.object({
  officers: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
      name: z.string().min(1).optional(),
      owned: z.boolean().optional(),
      level: z.number().int().optional(),
      rank: z.number().int().optional(),
      promotions: z.number().int().min(0).optional(),
      confidence: z
        .object({
          name: z.number().min(0).max(1).optional(),
          owned: z.number().min(0).max(1).optional(),
          level: z.number().min(0).max(1).optional(),
          rank: z.number().min(0).max(1).optional(),
          promotions: z.number().min(0).max(1).optional(),
        })
        .passthrough()
        .optional(),
    }),
  ),
});

export interface OcrTextResult {
  text: string;
  confidence?: Partial<OcrFieldConfidence>;
  lines?: OcrTextLine[];
}

interface OcrTextLine {
  text: string;
  confidence: Partial<OcrFieldConfidence>;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

export interface OcrScreenshotInput {
  captureRef: string;
  filePath: string;
  bytes: Buffer;
}

export interface OcrExtractor {
  extract(input: OcrScreenshotInput): Promise<OcrTextResult>;
}

export interface LowConfidenceOcrField {
  captureRef: string;
  officerName: string;
  officerId?: string;
  field: "name" | "owned" | "level" | "rank" | "promotions";
  confidence: number;
}

export interface IncompleteOcrOfficerCard {
  captureRef: string;
  officerName: string;
  officerId: string;
  missingFields: Array<"level" | "rank">;
}

export interface OcrExtractionResult {
  observations: OcrOfficerObservation[];
  unmatchedNames: string[];
  incompleteOfficerCards: IncompleteOcrOfficerCard[];
  lowConfidenceFields: LowConfidenceOcrField[];
  captureRefs: string[];
  screenshotCount: number;
}

export class OcrError extends Error {
  override readonly name = "OcrError";
}

export class OcrModelUnavailableError extends OcrError {
}

async function readRegularScreenshot(filePath: string): Promise<Buffer> {
  let handle;
  try {
    handle = await fs.open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ELOOP" || error.code === "EMLINK") {
      throw new OcrError(`Screenshot '${filePath}' must be a regular, non-symlink file.`);
    }
    throw new OcrError(`Could not read screenshot '${filePath}': ${error.message}`);
  }

  try {
    const [pathStat, openedStat] = await Promise.all([
      fs.lstat(filePath),
      handle.stat(),
    ]);
    if (
      pathStat.isSymbolicLink() ||
      !pathStat.isFile() ||
      !openedStat.isFile() ||
      pathStat.dev !== openedStat.dev ||
      pathStat.ino !== openedStat.ino
    ) {
      throw new OcrError(`Screenshot '${filePath}' must be a regular, non-symlink file.`);
    }
    if (openedStat.size > OCR_MAX_SCREENSHOT_BYTES) {
      throw new OcrError(
        `Screenshot '${filePath}' exceeds ${OCR_MAX_SCREENSHOT_BYTES} bytes.`,
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function extractFromImageSnapshot(args: {
  captureRef: string;
  extension: string;
  bytes: Buffer;
  extractor: OcrExtractor;
}): Promise<OcrTextResult> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "stfc-ocr-"));
  const snapshotPath = path.join(directory, `capture${args.extension}`);
  try {
    await fs.writeFile(snapshotPath, args.bytes, { flag: "wx", mode: 0o600 });
    return await args.extractor.extract({
      captureRef: args.captureRef,
      filePath: snapshotPath,
      bytes: args.bytes,
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

interface TesseractRunner {
  run(imagePath: string): Promise<{ stdout: string; stderr: string }>;
}

const execFileAsync = promisify(execFile);

export function createTesseractOcrExtractor(
  runner?: TesseractRunner,
): OcrExtractor {
  return {
    async extract(input: OcrScreenshotInput): Promise<OcrTextResult> {
      const implementation =
        runner ??
        ({
          run: async (imagePath: string) => {
            const result = await execFileAsync(
              "tesseract",
              [imagePath, "stdout", "--psm", "11", "tsv"],
              { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
            );
            return { stdout: result.stdout, stderr: result.stderr };
          },
        } satisfies TesseractRunner);

      try {
        const result = await implementation.run(input.filePath);
        if (result.stdout.trim().length === 0) {
          throw new OcrModelUnavailableError(
            `OCR returned no text for capture '${input.captureRef}'.`,
          );
        }
        const parsed = parseTesseractTsv(result.stdout);
        if (!parsed.text.trim()) {
          throw new OcrModelUnavailableError(
            `OCR returned no text for capture '${input.captureRef}'.`,
          );
        }
        return parsed;
      } catch (err) {
        if (err instanceof OcrError) throw err;
        throw new OcrModelUnavailableError(
          `Could not run local OCR for capture '${input.captureRef}': ${(err as Error).message}`,
        );
      }
    },
  };
}

function confidenceFromTsvWords(
  words: Array<{ text: string; confidence: number }>,
): Partial<OcrFieldConfidence> {
  const confidence: Partial<OcrFieldConfidence> = {};
  const scored = (values: number[]): number | undefined => {
    const valid = values.filter((value) => value >= 0);
    return valid.length > 0
      ? Math.min(...valid) / 100
      : undefined;
  };
  const labels = new Map<string, keyof OcrFieldConfidence>([
    ["level", "level"],
    ["lvl", "level"],
    ["lv", "level"],
    ["rank", "rank"],
    ["pip", "rank"],
    ["pips", "rank"],
    ["promotion", "promotions"],
    ["promotions", "promotions"],
    ["tier", "promotions"],
    ["tiers", "promotions"],
  ]);
  const normalizedWords = words.map((word) => ({
    ...word,
    normalized: word.text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ""),
  }));
  const isCombinedFieldToken = (text: string): boolean =>
    /^(?:level|lv\.?|lvl|rank|pips?|promotions?|tiers?)[\s:=-]*\d+$/i.test(text);
  for (let index = 0; index < normalizedWords.length; index++) {
    const combined = normalizedWords[index]!.text.match(
      /^(level|lv\.?|lvl|rank|pips?|promotions?|tiers?)[\s:=-]*(\d+)$/i,
    );
    if (combined) {
      const label = combined[1]!
        .toLowerCase()
        .replace(/\.$/, "");
      const field = labels.get(label);
      if (field) {
        confidence[field] = normalizedWords[index]!.confidence / 100;
        continue;
      }
    }
    const field = labels.get(normalizedWords[index]!.normalized);
    if (!field) continue;
    const value = normalizedWords.slice(index + 1, index + 3)
      .find((word) => /^\d+$/.test(word.normalized));
    if (value) confidence[field] = scored([normalizedWords[index]!.confidence, value.confidence]);
  }

  const statisticLabels = new Set([...labels.keys()]);
  confidence.name = scored(
    normalizedWords
      .filter((word) =>
        word.normalized.length > 0 &&
        !statisticLabels.has(word.normalized) &&
        !isCombinedFieldToken(word.text) &&
        !/^\d+$/.test(word.normalized) &&
        !["unowned", "not", "owned", "locked", "missing"].includes(word.normalized),
      )
      .map((word) => word.confidence),
  );
  const ownershipWords = normalizedWords.filter((word) =>
    ["unowned", "not", "owned", "locked", "missing"].includes(word.normalized),
  );
  if (ownershipWords.length > 0) {
    confidence.owned = scored(ownershipWords.map((word) => word.confidence));
  }
  return confidence;
}

function parseTesseractTsv(
  raw: string,
): OcrTextResult {
  const lines = new Map<string, Array<{
    text: string;
    confidence: number;
    left: number;
    top: number;
    width: number;
    height: number;
  }>>();
  for (const row of raw.split(/\r?\n/).slice(1)) {
    const columns = row.split("\t");
    if (columns.length < 12) continue;
    const text = columns[11]?.trim();
    if (!text) continue;
    const key = columns.slice(2, 5).join(":");
    const confidence = Number(columns[10]);
    const values = lines.get(key) ?? [];
    values.push({
      text,
      confidence,
      left: Number(columns[6]),
      top: Number(columns[7]),
      width: Number(columns[8]),
      height: Number(columns[9]),
    });
    lines.set(key, values);
  }
  const reconstructedLines = [...lines.values()].flatMap((words) => {
    const sorted = [...words].sort((a, b) => a.left - b.left);
    const runs: Array<typeof words> = [];
    let run: typeof words = [];
    for (const word of sorted) {
      const previous = run.at(-1);
      const gap = previous
        ? word.left - (previous.left + previous.width)
        : 0;
      const threshold = previous
        ? Math.max(previous.height, word.height) * 2
        : 0;
      if (previous && gap > threshold) {
        runs.push(run);
        run = [];
      }
      run.push(word);
    }
    if (run.length > 0) runs.push(run);
    return runs;
  }).map((words) => {
    const left = Math.min(...words.map((word) => word.left));
    const top = Math.min(...words.map((word) => word.top));
    const right = Math.max(...words.map((word) => word.left + word.width));
    const bottom = Math.max(...words.map((word) => word.top + word.height));
    return {
      text: words.map((word) => word.text).join(" "),
      confidence: confidenceFromTsvWords(words),
      left,
      top,
      width: right - left,
      height: bottom - top,
    };
  });
  return {
    text: reconstructedLines.map((line) => line.text).join("\n"),
    lines: reconstructedLines,
  };
}

function normalizeLookupKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeCompactApostropheKey(raw: string): string {
  return normalizeLookupKey(raw.replace(/['’`]/g, ""));
}

function buildLookup(database: OfficerDatabase): Map<string, OfficerDatabase["officers"][number]> {
  const lookup = new Map<string, OfficerDatabase["officers"][number]>();
  const register = (key: string, officer: OfficerDatabase["officers"][number], overwrite: boolean) => {
    const normalized = normalizeLookupKey(key);
    if (!normalized) return;
    if (overwrite || !lookup.has(normalized)) lookup.set(normalized, officer);
    const compact = normalizeCompactApostropheKey(key);
    if (compact && (overwrite || !lookup.has(compact))) lookup.set(compact, officer);
  };

  for (const officer of database.officers) {
    register(officer.id, officer, true);
    register(officer.name, officer, true);
  }
  for (const officer of database.officers) {
    for (const alias of officer.aliases ?? []) register(alias, officer, false);
  }
  return lookup;
}

function findOfficer(
  rawName: string,
  lookup: Map<string, OfficerDatabase["officers"][number]>,
): OfficerDatabase["officers"][number] | undefined {
  const withoutOwnershipStatus = rawName.replace(
    /\b(?:unowned|not owned|locked|missing)\b/gi,
    " ",
  );
  const exact = normalizeLookupKey(withoutOwnershipStatus);
  if (lookup.has(exact)) return lookup.get(exact);
  const compact = normalizeCompactApostropheKey(withoutOwnershipStatus);
  if (lookup.has(compact)) return lookup.get(compact);
  return undefined;
}

function parseInteger(text: string, pattern: RegExp): number | undefined {
  const match = text.match(pattern);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isInteger(value) ? value : undefined;
}

function parseOwned(text: string): boolean {
  return !/\b(?:unowned|not owned|locked|missing)\b/i.test(text);
}

function ownershipConfidence(
  observation: OcrOfficerObservation,
): number {
  return observation.confidence.owned ?? observation.confidence.name;
}

function isKnownUiText(text: string): boolean {
  return /^(?:total\s+power|power|officers?|roster|crew|owned|unowned|missing)(?:\s+\d+)?$/i
    .test(text.trim());
}

function isOfficerLikeText(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  return tokens.length <= 4 &&
    tokens.every((token) => /^[A-Za-z0-9][A-Za-z0-9.'’-]{1,63}$/.test(token)) &&
    (
      tokens.some((token) => /\d/.test(token)) ||
      tokens.some((token) => token === token.toUpperCase())
    );
}

function isOrdinaryUiText(text: string): boolean {
  return isKnownUiText(text) ||
    (
      /\d/.test(text) &&
      !isOfficerLikeText(text) &&
      !/\b(?:level|lv\.?|lvl|rank|pips?|promotions?|tiers?|unowned|not owned|locked|missing)\b/i.test(text)
    );
}

function isFieldOrStatusContinuation(text: string): boolean {
  const withoutRecognizedTokens = text
    .replace(/\b(?:level|lv\.?|lvl|rank|pips?|promotions?|tiers?)\s*[:=-]?\s*\d+\b/gi, "")
    .replace(/\b(?:unowned|not owned|locked|missing)\b/gi, "")
    .replace(/[\s|,:=-]/g, "");
  return withoutRecognizedTokens.length === 0;
}

function hasLineCoordinates(
  line: { left?: number; top?: number; width?: number; height?: number },
): boolean {
  return [line.left, line.top, line.width, line.height]
    .every((value) => typeof value === "number" && Number.isFinite(value));
}

function textObservationNameCandidates(
  text: string,
): string[] {
  const nameCandidates = text
    .replace(/\b(?:level|lv\.?|lvl|rank|pips?|promotions?|tiers?)\b[^|]*$/gi, "")
    .replace(/[|,:]+/g, " ")
    .replace(/\b(?:level|lv\.?|lvl)\s*[:=-]?\s*\d+\b/gi, "")
    .replace(/\b(?:rank|pips?|promotions?|tiers?)\s*[:=-]?\s*\d+\b/gi, "")
    .replace(/\b\d+\s*\/\s*\d+\b/g, "")
    .replace(/\b\d+\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [
    nameCandidates,
    text.split(/\b(?:level|lv\.?|lvl)\b/i)[0]!.trim(),
  ];
}

interface TextObservationParseResult {
  observation?: OcrOfficerObservation;
  unmatchedName?: string;
}

function parseTextObservation(
  line: string,
  captureRef: string,
  lookup: Map<string, OfficerDatabase["officers"][number]>,
  suppliedConfidence?: Partial<OcrFieldConfidence>,
): TextObservationParseResult {
  const cleaned = line
    .replace(/^[\s*•\-|]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const level = parseInteger(cleaned, /\b(?:level|lv\.?|lvl)\s*[:=-]?\s*(\d{1,3})\b/i);
  const rank = parseInteger(cleaned, /\b(?:rank|pips?)\s*[:=-]?\s*(\d+)\b/i);
  const promotionValue = parseInteger(
    cleaned,
    /\bpromotions?\s*[:=-]?\s*(\d+)\b/i,
  );
  const tier = parseInteger(cleaned, /\btiers?\s*[:=-]?\s*(\d+)\b/i);
  const promotions = promotionValue ?? (tier !== undefined && tier > 0 ? tier - 1 : undefined);
  const validLevel = level !== undefined && level >= 1 && level <= 100
    ? level
    : undefined;
  const validRank = rank !== undefined && rank >= 1 && rank <= 5
    ? rank
    : undefined;
  const candidates = textObservationNameCandidates(cleaned);
  let officer: OfficerDatabase["officers"][number] | undefined;
  let rawName = "";
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = findOfficer(candidate, lookup);
    if (match) {
      officer = match;
      rawName = candidate;
      break;
    }
  }
  if (!officer) {
    if (
      /^[A-Z\s:_-]+$/.test(cleaned) &&
      cleaned.length < 12 &&
      !isOfficerLikeText(cleaned)
    ) return {};
    if (isOrdinaryUiText(cleaned)) return {};
    return { unmatchedName: candidates[0] || cleaned };
  }

  const owned = parseOwned(cleaned);
  const entry: Partial<OcrOfficerObservation> = {
    id: officer.id,
    name: rawName || officer.name,
    owned,
    ...(validLevel !== undefined ? { level: validLevel } : {}),
    ...(validRank !== undefined ? { rank: validRank } : {}),
    ...(promotions !== undefined ? { promotions } : {}),
    captureRef,
    fieldCaptureRefs: {
      name: captureRef,
      owned: captureRef,
      ...(validLevel !== undefined ? { level: captureRef } : {}),
      ...(validRank !== undefined ? { rank: captureRef } : {}),
      ...(promotions !== undefined ? { promotions: captureRef } : {}),
    },
  };

  const confidence: OcrFieldConfidence = {
    name: suppliedConfidence?.name ?? 0,
    ...(suppliedConfidence?.owned !== undefined
      ? { owned: suppliedConfidence.owned }
      : {}),
    level: suppliedConfidence?.level ?? 0,
    rank: suppliedConfidence?.rank ?? 0,
    promotions: suppliedConfidence?.promotions ?? 0,
  };

  if (!owned) {
    return {
      observation: OcrOfficerObservationSchema.parse({
        ...entry,
        level: undefined,
        rank: undefined,
        promotions: undefined,
        fieldCaptureRefs: { name: captureRef, owned: captureRef },
        confidence: {
          name: confidence.name,
          ...(confidence.owned !== undefined ? { owned: confidence.owned } : {}),
          level: 0,
          rank: 0,
          promotions: 0,
        },
      }),
    };
  }

  return {
    observation: OcrOfficerObservationSchema.parse({ ...entry, confidence }),
  };
}

function parseTextObservations(
  textResult: OcrTextResult,
  captureRef: string,
  lookup: Map<string, OfficerDatabase["officers"][number]>,
): {
  observations: OcrOfficerObservation[];
  unmatchedNames: string[];
} {
  const sourceLines: OcrTextLine[] = textResult.lines?.map((line) => ({
    ...line,
    confidence: { ...textResult.confidence, ...line.confidence },
  })) ?? textResult.text
    .split(/\r?\n/)
    .map((text) => ({ text, confidence: textResult.confidence ?? {} }));
  type SourceLine = typeof sourceLines[number];
  const groups: OcrTextLine[][] = [];
  let current: OcrTextLine[] = [];
  const isRecognizedOfficerLine = (sourceLine: SourceLine): boolean =>
    textObservationNameCandidates(sourceLine.text.trim()).some(
      (candidate) => candidate.length > 0 && findOfficer(candidate, lookup) !== undefined,
    );
  const officerAnchors = sourceLines.filter((sourceLine) =>
    isRecognizedOfficerLine(sourceLine) ||
    (
      hasLineCoordinates(sourceLine) &&
      !isFieldOrStatusContinuation(sourceLine.text.trim()) &&
      !isOrdinaryUiText(sourceLine.text.trim())
    ),
  );
  const recognizedAnchorCount = officerAnchors
    .filter(isRecognizedOfficerLine)
    .length;
  const useSpatialGrouping =
    recognizedAnchorCount > 0 &&
    officerAnchors.every(hasLineCoordinates);

  const spatialGroups = new Map<SourceLine, SourceLine[]>();
  for (const anchor of officerAnchors) spatialGroups.set(anchor, [anchor]);
  for (const sourceLine of useSpatialGrouping ? sourceLines : []) {
    if (spatialGroups.has(sourceLine)) continue;
    if (!isFieldOrStatusContinuation(sourceLine.text.trim()) ||
        !hasLineCoordinates(sourceLine)) {
      spatialGroups.set(sourceLine, [sourceLine]);
      continue;
    }
    const lineCenter = sourceLine.left! + sourceLine.width! / 2;
    const candidates = officerAnchors
      .filter((anchor) => anchor.top! <= sourceLine.top!)
      .map((anchor) => ({
        anchor,
        distance: Math.abs(
          lineCenter - (anchor.left! + anchor.width! / 2),
        ),
        columnTolerance: Math.max(
          anchor.width!,
          anchor.height! * 2,
          sourceLine.width! * 0.5,
        ),
      }))
      .filter((candidate) =>
        candidate.distance <= candidate.columnTolerance,
      )
      .sort((a, b) =>
        b.anchor.top! - a.anchor.top! ||
        a.distance - b.distance,
      );
    const latestTop = candidates[0]?.anchor.top;
    const alignedCandidates = latestTop === undefined
      ? []
      : candidates.filter((candidate) =>
          Math.abs(candidate.anchor.top! - latestTop) <=
            Math.max(candidate.anchor.height!, sourceLine.height!),
        );
    if (
      alignedCandidates.length === 0 ||
      alignedCandidates.length > 1
    ) {
      throw new OcrError(
        `Ambiguous OCR layout for capture '${captureRef}'; cannot safely associate fields.`,
      );
    }
    spatialGroups.get(alignedCandidates[0]!.anchor)!.push(sourceLine);
  }
  if (useSpatialGrouping) {
    groups.push(...spatialGroups.values());
  }
  for (const sourceLine of useSpatialGrouping ? [] : sourceLines) {
    const line = sourceLine.text.trim();
    if (!line) continue;
    const startsOfficer = textObservationNameCandidates(line).some(
      (candidate) => candidate.length > 0 && findOfficer(candidate, lookup) !== undefined,
    );
    const isOfficerContinuation =
      isFieldOrStatusContinuation(line);
    if (startsOfficer) {
      if (current.length > 0) groups.push(current);
      current = [sourceLine];
    } else if (isOfficerContinuation) {
      if (current.length > 0) {
        current.push(sourceLine);
      }
    } else {
      if (current.length > 0) groups.push(current);
      current = [];
      groups.push([sourceLine]);
    }
  }
  if (current.length > 0) groups.push(current);

  const observations: OcrOfficerObservation[] = [];
  const unmatchedNames: string[] = [];
  for (const group of groups) {
    const confidence: Partial<OcrFieldConfidence> = {};
    for (const field of ["name", "owned", "level", "rank", "promotions"] as const) {
      const values = group
        .map((line) => line.confidence[field])
        .filter((value): value is number => value !== undefined);
      if (values.length > 0) confidence[field] = Math.min(...values);
    }
    const parsed = parseTextObservation(
      group.map((line) => line.text).join(" | "),
      captureRef,
      lookup,
      confidence,
    );
    if (parsed.observation) observations.push(parsed.observation);
    if (parsed.unmatchedName) unmatchedNames.push(parsed.unmatchedName);
  }
  return { observations, unmatchedNames };
}

function parseJsonObservation(
  rawJson: string,
  captureRef: string,
  lookup: Map<string, OfficerDatabase["officers"][number]>,
): { observations: OcrOfficerObservation[]; unmatchedNames: string[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }

  const collection = OcrCaptureObservationSchema.safeParse(parsed);
  if (!collection.success) return undefined;

  const observations: OcrOfficerObservation[] = [];
  const unmatchedNames: string[] = [];
  const seenUnmatched = new Set<string>();
  for (const item of collection.data.officers) {
    let officer = item.id ? lookup.get(normalizeLookupKey(item.id)) : undefined;
    if (!officer && item.name) officer = findOfficer(item.name, lookup);
    if (!officer) {
      const label = item.name ?? item.id ?? "(unnamed-entry)";
      if (!seenUnmatched.has(label)) {
        seenUnmatched.add(label);
        unmatchedNames.push(label);
      }
      continue;
    }
    const owned = item.owned ?? true;
    if (!owned) {
      observations.push(OcrOfficerObservationSchema.parse({
        id: officer.id,
        name: officer.name,
        owned: false,
        confidence: {
          name: item.confidence?.name ?? 0,
          ...(item.confidence?.owned !== undefined
            ? { owned: item.confidence.owned }
            : {}),
          level: 0,
          rank: 0,
          promotions: 0,
        },
        captureRef,
        fieldCaptureRefs: { name: captureRef, owned: captureRef },
      }));
      continue;
    }
    const level = item.level !== undefined &&
      item.level >= 1 &&
      item.level <= 100
      ? item.level
      : undefined;
    const rank = item.rank !== undefined &&
      item.rank >= 1 &&
      item.rank <= 5
      ? item.rank
      : undefined;
    observations.push(OcrOfficerObservationSchema.parse({
      id: officer.id,
      name: officer.name,
      owned: true,
      level,
      rank,
      promotions: item.promotions,
      confidence: {
        name: item.confidence?.name ?? 0,
        ...(item.confidence?.owned !== undefined
          ? { owned: item.confidence.owned }
          : {}),
        level: item.confidence?.level ?? 0,
        rank: item.confidence?.rank ?? 0,
        promotions: item.confidence?.promotions ?? 0,
      },
      captureRef,
      fieldCaptureRefs: {
        name: captureRef,
        owned: captureRef,
        ...(level !== undefined ? { level: captureRef } : {}),
        ...(rank !== undefined ? { rank: captureRef } : {}),
        ...(item.promotions !== undefined ? { promotions: captureRef } : {}),
      },
    }));
  }
  return { observations, unmatchedNames };
}

export async function extractRosterObservations(args: {
  screenshotPaths: string[];
  database: OfficerDatabase;
  extractor?: OcrExtractor;
  now?: Date;
}): Promise<OcrExtractionResult> {
  const extractor = args.extractor ?? createTesseractOcrExtractor();
  const lookup = buildLookup(args.database);
  const observations: OcrOfficerObservation[] = [];
  const unmatchedNames: string[] = [];
  const captureRefs: string[] = [];
  const seenUnmatched = new Set<string>();

  for (const filePath of args.screenshotPaths) {
    const captureRef = path.basename(filePath);
    captureRefs.push(captureRef);

    const bytes = await readRegularScreenshot(filePath);
    const extension = path.extname(filePath).toLowerCase();
    let textResult: OcrTextResult;
    if (extension === ".json") {
      const jsonText = bytes.toString("utf8");
      const direct = parseJsonObservation(jsonText, captureRef, lookup);
      if (!direct) throw new OcrError(`Invalid OCR fixture JSON '${filePath}'.`);
      if (direct.observations.length === 0) {
        throw new OcrError(
          `OCR produced no recognized roster officers for '${filePath}'.`,
        );
      }
      observations.push(...direct.observations);
      for (const name of direct.unmatchedNames) {
        if (!seenUnmatched.has(name)) {
          seenUnmatched.add(name);
          unmatchedNames.push(name);
        }
      }
      continue;
    }
    if (extension === ".txt") {
        let encoded: unknown;
        try {
          encoded = JSON.parse(bytes.toString("utf8"));
        } catch {
          throw new OcrError(
            `Plain text screenshots are unsupported for '${filePath}'; supply confidence-bearing OCR text JSON.`,
          );
        }
        const parsed = OcrCaptureTextSchema.safeParse(encoded);
        if (!parsed.success) {
          throw new OcrError(
            `Text OCR fixture '${filePath}' must include recognized field confidence matching its text.`,
          );
        }
        textResult = parsed.data;
    } else if (![".png", ".jpg", ".jpeg", ".webp"].includes(extension)) {
      throw new OcrError(
        `Unsupported screenshot type '${extension}' for '${filePath}'. Use PNG, JPG, JPEG, or WEBP.`,
      );
    } else {
      textResult = await extractFromImageSnapshot({
        captureRef,
        extension,
        bytes,
        extractor,
      });
    }

    const parsedText = parseTextObservations(textResult, captureRef, lookup);
    observations.push(...parsedText.observations);
    for (const name of parsedText.unmatchedNames) {
      if (!seenUnmatched.has(name)) {
        seenUnmatched.add(name);
        unmatchedNames.push(name);
      }
    }
    if (parsedText.observations.length === 0) {
      throw new OcrError(`OCR produced no recognized roster officers for '${filePath}'.`);
    }
  }

  const deduplicated = deduplicateObservations(observations);
  const uncertainIdentityKeys = new Set<string>();
  for (const id of new Set(observations.map((item) => item.id))) {
    const values = observations.filter((item) => item.id === id);
    if (
      values.some((item) =>
        item.confidence.name >= OCR_FIELD_CONFIDENCE_FLOOR,
      ) &&
      values.some((item) =>
        item.confidence.name < OCR_FIELD_CONFIDENCE_FLOOR,
      )
    ) {
      for (const uncertain of values.filter((item) =>
        item.confidence.name < OCR_FIELD_CONFIDENCE_FLOOR,
      )) {
        if (!seenUnmatched.has(uncertain.name)) {
          seenUnmatched.add(uncertain.name);
          unmatchedNames.push(uncertain.name);
        }
        uncertainIdentityKeys.add(
          `${uncertain.captureRef}:${uncertain.id}:name`,
        );
      }
    }
  }
  const lowConfidenceFields: LowConfidenceOcrField[] = [];
  const incompleteOfficerCards: IncompleteOcrOfficerCard[] = observations
    .filter((observation) =>
      observation.owned &&
      (observation.level === undefined || observation.rank === undefined),
    )
    .map((observation) => ({
      captureRef: observation.captureRef,
      officerName: observation.name,
      officerId: observation.id,
      missingFields: [
        ...(observation.level === undefined ? ["level" as const] : []),
        ...(observation.rank === undefined ? ["rank" as const] : []),
      ],
    }));
  const warningKey = (warning: LowConfidenceOcrField): string =>
    `${warning.captureRef}:${warning.officerId ?? ""}:${warning.field}:${warning.confidence}`;
  const warningKeys = new Set<string>();
  const addWarning = (warning: LowConfidenceOcrField): void => {
    const key = warningKey(warning);
    if (warningKeys.has(key)) return;
    warningKeys.add(key);
    lowConfidenceFields.push(warning);
  };
  for (const observation of observations) {
    for (const field of ["name", "owned", "level", "rank", "promotions"] as const) {
      const confidence = observation.confidence[field];
      if (confidence === undefined) continue;
      const fieldWasObserved =
        field === "name" ||
        field === "owned" ||
        observation.owned && observation[field] !== undefined;
      if (fieldWasObserved && confidence < OCR_FIELD_CONFIDENCE_FLOOR) {
        addWarning({
          captureRef: observation.fieldCaptureRefs?.[field] ?? observation.captureRef,
          officerName: observation.name,
          officerId: observation.id,
          field,
          confidence,
        });
      }
    }
    if (observation.owned && observation.promotions === undefined) {
      addWarning({
        captureRef: observation.captureRef,
        officerName: observation.name,
        officerId: observation.id,
        field: "promotions",
        confidence: observation.confidence.promotions,
      });
    }
  }
  for (const observation of observations) {
    const key = `${observation.captureRef}:${observation.id}:name`;
    if (uncertainIdentityKeys.has(key)) {
      addWarning({
        captureRef:
          observation.fieldCaptureRefs?.name ?? observation.captureRef,
        officerName: observation.name,
        officerId: observation.id,
        field: "name",
        confidence: observation.confidence.name,
      });
    }
  }

  return {
    observations: deduplicated,
    unmatchedNames,
    incompleteOfficerCards,
    lowConfidenceFields,
    captureRefs,
    screenshotCount: args.screenshotPaths.length,
  };
}

function deduplicateObservations(
  observations: OcrOfficerObservation[],
): OcrOfficerObservation[] {
  const byId = new Map<string, OcrOfficerObservation[]>();
  for (const observation of observations) {
    const values = byId.get(observation.id) ?? [];
    values.push(observation);
    byId.set(observation.id, values);
  }

  const selectNewest = (
    values: OcrOfficerObservation[],
  ): OcrOfficerObservation | undefined => values.at(-1);

  const mergedObservations: OcrOfficerObservation[] = [];
  for (const values of byId.values()) {
    const trustedIdentities = values.filter(
      (value) => value.confidence.name >= OCR_FIELD_CONFIDENCE_FLOOR,
    );
    const hasTrustedIdentity = trustedIdentities.length > 0;
    const identity = selectNewest(
      hasTrustedIdentity ? trustedIdentities : values,
    );
    if (!identity) continue;
    const eligibleIdentities = hasTrustedIdentity
      ? trustedIdentities
      : [identity];
    const ownership = selectNewest(
      eligibleIdentities.filter(
        (value) =>
          !hasTrustedIdentity ||
          ownershipConfidence(value) >= OCR_FIELD_CONFIDENCE_FLOOR,
      ),
    );
    const merged: OcrOfficerObservation = {
      ...identity,
      confidence: { ...identity.confidence },
      fieldCaptureRefs: identity.fieldCaptureRefs
        ? { ...identity.fieldCaptureRefs }
        : undefined,
    };
    merged.owned = ownership?.owned ?? identity.owned;
    const retainedOwnershipConfidence = ownership
      ? ownershipConfidence(ownership)
      : ownershipConfidence(identity);
    if (ownership || identity.confidence.owned !== undefined) {
      merged.confidence.owned = retainedOwnershipConfidence;
    } else {
      delete merged.confidence.owned;
    }
    merged.fieldCaptureRefs = {
      ...merged.fieldCaptureRefs,
      name: identity.fieldCaptureRefs?.name ?? identity.captureRef,
      ...(ownership
        ? {
            owned: ownership.fieldCaptureRefs?.owned ?? ownership.captureRef,
          }
        : {}),
    };

    delete merged.level;
    delete merged.rank;
    delete merged.promotions;
    delete merged.fieldCaptureRefs?.level;
    delete merged.fieldCaptureRefs?.rank;
    delete merged.fieldCaptureRefs?.promotions;
    const lastTrustedUnownedIndex = values.reduce(
      (latest, value, index) =>
        value.confidence.name >= OCR_FIELD_CONFIDENCE_FLOOR &&
        ownershipConfidence(value) >= OCR_FIELD_CONFIDENCE_FLOOR &&
        !value.owned
          ? index
          : latest,
      -1,
    );
    for (const field of ["level", "rank", "promotions"] as const) {
      const candidates = eligibleIdentities.filter((value) =>
        values.indexOf(value) > lastTrustedUnownedIndex &&
        value.owned &&
        (
          !hasTrustedIdentity ||
          ownershipConfidence(value) >= OCR_FIELD_CONFIDENCE_FLOOR
        ) &&
        value[field] !== undefined,
      );
      const trustedCandidates = candidates.filter((value) =>
        value.confidence[field] >= OCR_FIELD_CONFIDENCE_FLOOR,
      );
      const selected = selectNewest(
        trustedCandidates.length > 0 ? trustedCandidates : candidates,
      );
      if (!selected || !ownership?.owned) {
        merged.confidence[field] = 0;
        continue;
      }
      if (field === "level") merged.level = selected.level;
      if (field === "rank") merged.rank = selected.rank;
      if (field === "promotions") merged.promotions = selected.promotions;
      merged.confidence[field] = selected.confidence[field];
      merged.fieldCaptureRefs![field] =
        selected.fieldCaptureRefs?.[field] ?? selected.captureRef;
    }
    mergedObservations.push(merged);
  }
  return mergedObservations.sort((a, b) => a.id.localeCompare(b.id));
}

export type OcrMergeMode = "diff" | "overwrite";

export function mergeRosterWithOcr(args: {
  before: Roster;
  observations: OcrOfficerObservation[];
  mode: OcrMergeMode;
  now: Date;
  unmatchedNames?: string[];
}): Roster {
  if (args.observations.length === 0) {
    throw new OcrError("Refusing to merge an empty OCR observation batch.");
  }
  if (args.mode === "overwrite") {
    if (args.unmatchedNames && args.unmatchedNames.length > 0) {
      throw new OcrError(
        "Refusing overwrite: OCR contains unmatched officer cards.",
      );
    }
    const existingById = new Map(
      args.before.officers.map((entry) => [entry.id, entry]),
    );
    const officersById = new Map<string, RosterEntry>();
    const trust = (observation: OcrOfficerObservation): boolean =>
      observation.confidence.name >= OCR_FIELD_CONFIDENCE_FLOOR &&
      ownershipConfidence(observation) >= OCR_FIELD_CONFIDENCE_FLOOR &&
      (!observation.owned ||
        observation.level !== undefined &&
        observation.rank !== undefined &&
        observation.confidence.level >= OCR_FIELD_CONFIDENCE_FLOOR &&
        observation.confidence.rank >= OCR_FIELD_CONFIDENCE_FLOOR);
    const trustedObservationCount = args.observations
      .filter(trust)
      .length;
    if (trustedObservationCount === 0) {
      throw new OcrError(
        "Refusing overwrite: no OCR observations meet the field confidence floors.",
      );
    }
    for (const observation of args.observations) {
      const trusted = trust(observation);
      if (!trusted) {
        const existing = existingById.get(observation.id);
        if (existing) {
          officersById.set(existing.id, existing);
          continue;
        }
        if (observation.owned) {
          throw new OcrError(
            `Refusing overwrite: observed officer '${observation.id}' has low-confidence or incomplete fields.`,
          );
        }
        continue;
      }
      if (!observation.owned) continue;
      const existing = existingById.get(observation.id);
      officersById.set(observation.id, {
        id: observation.id,
        owned: true,
        level: observation.level!,
        rank: observation.rank!,
        promotions:
          observation.promotions !== undefined &&
          observation.confidence.promotions >= OCR_FIELD_CONFIDENCE_FLOOR
            ? observation.promotions
            : existing?.owned
              ? existing.promotions
              : observation.rank! - 1,
      });
    }
    const officers = [...officersById.values()]
      .sort((a, b) => a.id.localeCompare(b.id));
    if (officers.length === 0) {
      throw new OcrError(
        "Refusing overwrite: no OCR observations meet the field confidence floors.",
      );
    }

    return {
      account: args.before.account,
      last_updated: args.now.toISOString(),
      ...(args.before.staleness_overrides
        ? { staleness_overrides: args.before.staleness_overrides }
        : {}),
      officers,
    };
  }

  const officersById = new Map(args.before.officers.map((entry) => [entry.id, entry]));
  let appliedObservationCount = 0;
  for (const observation of args.observations) {
    if (observation.confidence.name < OCR_FIELD_CONFIDENCE_FLOOR) continue;
    if (ownershipConfidence(observation) < OCR_FIELD_CONFIDENCE_FLOOR) continue;
    if (
      observation.owned &&
      (
        observation.level === undefined ||
        observation.rank === undefined ||
        observation.confidence.level < OCR_FIELD_CONFIDENCE_FLOOR ||
        observation.confidence.rank < OCR_FIELD_CONFIDENCE_FLOOR
      )
    ) {
      continue;
    }
    if (!observation.owned) {
      officersById.set(observation.id, { id: observation.id, owned: false });
    } else {
      const existing = officersById.get(observation.id);
      let promotions = observation.rank! - 1;
      if (
        observation.confidence.promotions >= OCR_FIELD_CONFIDENCE_FLOOR &&
        observation.promotions !== undefined
      ) {
        promotions = observation.promotions;
      } else if (existing?.owned) {
        promotions = existing.promotions;
      }
      officersById.set(observation.id, {
        id: observation.id,
        owned: true,
        level: observation.level!,
        rank: observation.rank!,
        promotions,
      });
    }
    appliedObservationCount++;
  }
  if (appliedObservationCount === 0) {
    throw new OcrError(
      "Refusing to merge OCR observations below the name confidence floor.",
    );
  }

  return {
    account: args.before.account,
    last_updated: args.now.toISOString(),
    ...(args.before.staleness_overrides
      ? { staleness_overrides: args.before.staleness_overrides }
      : {}),
    officers: [...officersById.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export const applyOcrToRoster = mergeRosterWithOcr;
export const extractRosterFromScreenshots = extractRosterObservations;
