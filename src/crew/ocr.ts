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
});
export type OcrOfficerObservation = z.infer<typeof OcrOfficerObservationSchema>;

export const OcrCaptureTextSchema = z.object({
  text: z.string().min(1),
  confidence: z
    .object({
      name: z.number().min(0).max(1).optional(),
      level: z.number().min(0).max(1).optional(),
      rank: z.number().min(0).max(1).optional(),
      promotions: z.number().min(0).max(1).optional(),
    })
    .passthrough()
    .optional(),
});

export const OcrCaptureObservationSchema = z.object({
  officers: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
      name: z.string().min(1).optional(),
      owned: z.boolean().optional(),
      level: z.number().int().min(1).max(100).optional(),
      rank: z.number().int().min(1).max(5).optional(),
      promotions: z.number().int().min(0).optional(),
      confidence: z
        .object({
          name: z.number().min(0).max(1).optional(),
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
  field: "name" | "level" | "rank" | "promotions";
  confidence: number;
}

export interface OcrExtractionResult {
  observations: OcrOfficerObservation[];
  unmatchedNames: string[];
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
              [imagePath, "stdout", "--psm", "11"],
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
        return { text: result.stdout };
      } catch (err) {
        if (err instanceof OcrError) throw err;
        throw new OcrModelUnavailableError(
          `Could not run local OCR for capture '${input.captureRef}': ${(err as Error).message}`,
        );
      }
    },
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
  const exact = normalizeLookupKey(rawName);
  if (lookup.has(exact)) return lookup.get(exact);
  const compact = normalizeCompactApostropheKey(rawName);
  if (lookup.has(compact)) return lookup.get(compact);

  const rawCompact = rawName.toLowerCase().trim();
  for (const [key, officer] of lookup) {
    if (key.length < 3) continue;
    if (rawCompact.includes(key) || normalizeLookupKey(rawCompact).includes(key)) return officer;
  }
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

function parseTextObservation(
  line: string,
  captureRef: string,
  lookup: Map<string, OfficerDatabase["officers"][number]>,
): OcrOfficerObservation | undefined {
  const cleaned = line
    .replace(/^[\s*•\-|]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /^[A-Z\s:_-]+$/.test(cleaned) && cleaned.length < 12) return undefined;

  const level = parseInteger(cleaned, /\b(?:level|lv\.?|lvl)\s*[:=-]?\s*(\d{1,3})\b/i);
  const rank = parseInteger(cleaned, /\b(?:rank|pips?)\s*[:=-]?\s*(\d)\b/i);
  const promotions = parseInteger(
    cleaned,
    /\b(?:promotions?|tiers?)\s*[:=-]?\s*(\d)\b/i,
  );
  const nameCandidates = cleaned
    .replace(/\b(?:level|lv\.?|lvl|rank|pips?|promotions?|tiers?)\b[^|]*$/gi, "")
    .replace(/[|,:]+/g, " ")
    .replace(/\b(?:level|lv\.?|lvl)\s*[:=-]?\s*\d{1,3}\b/gi, "")
    .replace(/\b(?:rank|pips?|promotions?|tiers?)\s*[:=-]?\s*\d\b/gi, "")
    .replace(/\b\d{1,3}\s*\/\s*\d\b/g, "")
    .replace(/\b\d{1,3}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const candidates = [nameCandidates, cleaned.split(/\b(?:level|lv\.?|lvl)\b/i)[0]!.trim()];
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
  if (!officer) return undefined;

  const owned = parseOwned(cleaned);
  const entry: Partial<OcrOfficerObservation> = {
    id: officer.id,
    name: rawName || officer.name,
    owned,
    ...(level !== undefined ? { level } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(promotions !== undefined ? { promotions } : {}),
    captureRef,
  };

  const confidence: OcrFieldConfidence = {
    name: rawName ? 0.95 : 0.7,
    level: level !== undefined ? 0.85 : 0,
    rank: rank !== undefined ? 0.85 : 0,
    promotions: promotions !== undefined ? 0.85 : 0,
  };

  if (owned && (level === undefined || rank === undefined)) {
    if (level === undefined) confidence.level = 0.45;
    if (rank === undefined) confidence.rank = 0.45;
  }
  if (!owned) {
    return OcrOfficerObservationSchema.parse({
      ...entry,
      level: undefined,
      rank: undefined,
      promotions: undefined,
      confidence: { name: confidence.name, level: 0, rank: 0, promotions: 0 },
    });
  }

  if (level === undefined || rank === undefined) return undefined;
  return OcrOfficerObservationSchema.parse({ ...entry, confidence });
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
          name: item.confidence?.name ?? 0.95,
          level: 0,
          rank: 0,
          promotions: 0,
        },
        captureRef,
      }));
      continue;
    }
    const level = item.level;
    const rank = item.rank;
    if (level === undefined || rank === undefined) continue;
    observations.push(OcrOfficerObservationSchema.parse({
      id: officer.id,
      name: officer.name,
      owned: true,
      level,
      rank,
      promotions: item.promotions ?? rank - 1,
      confidence: {
        name: item.confidence?.name ?? 0.95,
        level: item.confidence?.level ?? 0.85,
        rank: item.confidence?.rank ?? 0.85,
        promotions: item.confidence?.promotions ?? 0.85,
      },
      captureRef,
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
      textResult = { text: bytes.toString("utf8") };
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

    const observationCountBeforeCapture = observations.length;
    for (const line of textResult.text.split(/\r?\n/)) {
      const observation = parseTextObservation(line, captureRef, lookup);
      if (observation) observations.push(observation);
    }

    if (observations.length === observationCountBeforeCapture) {
      throw new OcrError(`OCR produced no recognized roster officers for '${filePath}'.`);
    }
  }

  const deduplicated = deduplicateObservations(observations);
  const lowConfidenceFields: LowConfidenceOcrField[] = [];
  for (const observation of deduplicated) {
    for (const field of ["name", "level", "rank", "promotions"] as const) {
      const confidence = observation.confidence[field];
      if (confidence > 0 && confidence < OCR_FIELD_CONFIDENCE_FLOOR) {
        lowConfidenceFields.push({
          captureRef: observation.captureRef,
          officerName: observation.name,
          officerId: observation.id,
          field,
          confidence,
        });
      }
    }
  }

  return {
    observations: deduplicated,
    unmatchedNames,
    lowConfidenceFields,
    captureRefs,
    screenshotCount: args.screenshotPaths.length,
  };
}

function deduplicateObservations(
  observations: OcrOfficerObservation[],
): OcrOfficerObservation[] {
  const byId = new Map<string, OcrOfficerObservation>();
  for (const observation of observations) {
    const existing = byId.get(observation.id);
    if (!existing) {
      byId.set(observation.id, observation);
      continue;
    }
    const merged: OcrOfficerObservation = { ...existing };
    if (observation.confidence.name > existing.confidence.name) {
      merged.name = observation.name;
      merged.confidence = {
        ...merged.confidence,
        name: observation.confidence.name,
      };
      if (observation.owned) {
        merged.owned = true;
      } else {
        merged.owned = false;
        delete merged.level;
        delete merged.rank;
        delete merged.promotions;
      }
    }
    for (const field of ["level", "rank", "promotions"] as const) {
      const candidateConfidence = observation.confidence[field];
      const existingConfidence = existing.confidence[field];
      if (candidateConfidence > existingConfidence) {
        if (field === "level" && observation.level !== undefined) merged.level = observation.level;
        if (field === "rank" && observation.rank !== undefined) merged.rank = observation.rank;
        if (field === "promotions" && observation.promotions !== undefined) {
          merged.promotions = observation.promotions;
        }
        merged.confidence = { ...merged.confidence, [field]: candidateConfidence };
      }
    }
    if (
      observation.owned === false &&
      existing.owned === true &&
      observation.confidence.name >= existing.confidence.name
    ) {
      merged.owned = false;
      delete merged.level;
      delete merged.rank;
      delete merged.promotions;
    }
    byId.set(observation.id, merged);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export type OcrMergeMode = "diff" | "overwrite";

export function mergeRosterWithOcr(args: {
  before: Roster;
  observations: OcrOfficerObservation[];
  mode: OcrMergeMode;
  now: Date;
}): Roster {
  if (args.observations.length === 0) {
    throw new OcrError("Refusing to merge an empty OCR observation batch.");
  }
  if (args.mode === "overwrite") {
    const officers: RosterEntry[] = args.observations
      .filter((observation) =>
        observation.owned &&
        observation.confidence.name >= OCR_FIELD_CONFIDENCE_FLOOR,
      )
      .filter((observation) =>
        observation.level !== undefined &&
        observation.rank !== undefined &&
        observation.confidence.level >= OCR_FIELD_CONFIDENCE_FLOOR &&
        observation.confidence.rank >= OCR_FIELD_CONFIDENCE_FLOOR,
      )
      .map((observation) => ({
        id: observation.id,
        owned: true,
        level: observation.level!,
        rank: observation.rank!,
        promotions: observation.promotions ?? observation.rank! - 1,
      }))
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
