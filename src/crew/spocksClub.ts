import { z } from "zod";
import type { OfficerDatabase } from "./database.ts";
import { RosterSchema, type Officer, type Roster, type RosterEntry } from "./schemas.ts";

/**
 * Permissive `spocks.club`-compatible officer entry shape.
 *
 * Community exports commonly supply either a canonical kebab-case `id` or a
 * display `name`, plus `tier` (1..5, where tier 1 corresponds to 0 promotions)
 * or explicit `promotions`, `rank` (1..5), `level` (1..100), and optional
 * `owned` / `unlocked` flags.
 */
const SpocksClubOfficerInputSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]).optional(),
    officerId: z.union([z.string().min(1), z.number().int()]).optional(),
    officer_id: z.union([z.string().min(1), z.number().int()]).optional(),
    name: z.string().min(1).optional(),
    displayName: z.string().min(1).optional(),
    display_name: z.string().min(1).optional(),
    owned: z.boolean().optional(),
    unlocked: z.boolean().optional(),
    level: z.number().int().min(0).max(100).optional(),
    rank: z.number().int().min(0).max(5).optional(),
    tier: z.number().int().min(0).optional(),
    promotions: z.number().int().min(0).optional(),
  })
  .passthrough();

const SpocksClubOfficerCollectionSchema = z.union([
  z.array(SpocksClubOfficerInputSchema),
  z.record(z.string().min(1), SpocksClubOfficerInputSchema),
]);

const SpocksClubPayloadSchema = z.union([
  z.array(SpocksClubOfficerInputSchema).transform((collection) => ({ collection })),
  z
    .object({
      officers: SpocksClubOfficerCollectionSchema,
    })
    .passthrough()
    .transform((payload) => ({ collection: payload.officers })),
  z
    .object({
      roster: SpocksClubOfficerCollectionSchema,
    })
    .passthrough()
    .transform((payload) => ({ collection: payload.roster })),
  z
    .object({
      data: z
        .object({
          officers: SpocksClubOfficerCollectionSchema,
        })
        .passthrough(),
    })
    .passthrough()
    .transform((payload) => ({ collection: payload.data.officers })),
]);

export interface SpocksClubExportOfficer {
  id: string;
  name: string;
  owned: boolean;
  level?: number;
  rank?: number;
  tier?: number;
  promotions?: number;
}

export interface SpocksClubExportPayload {
  format: "spocks.club-compatible/v1";
  account: string;
  exportedAt: string;
  officers: SpocksClubExportOfficer[];
}

export interface SpocksClubImportResult {
  roster: Roster;
  importedCount: number;
  unmatchedOfficers: string[];
}

export function normalizeLookupKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeCompactApostropheKey(raw: string): string {
  return normalizeLookupKey(raw.replace(/['’`]/g, ""));
}

export function registerLookupKey(map: Map<string, Officer>, key: string, officer: Officer, overwrite: boolean): void {
  if (!key) return;
  if (overwrite || !map.has(key)) {
    map.set(key, officer);
  }
}

export function buildOfficerLookup(database: OfficerDatabase): Map<string, Officer> {
  const map = new Map<string, Officer>();
  for (const officer of database.officers) {
    registerLookupKey(map, officer.id, officer, true);
    registerLookupKey(map, normalizeLookupKey(officer.name), officer, true);
    registerLookupKey(map, normalizeCompactApostropheKey(officer.name), officer, true);
  }
  for (const officer of database.officers) {
    for (const alias of officer.aliases ?? []) {
      registerLookupKey(map, normalizeLookupKey(alias), officer, false);
      registerLookupKey(map, normalizeCompactApostropheKey(alias), officer, false);
    }
  }
  return map;
}

type SpocksClubOfficerInput = z.infer<typeof SpocksClubOfficerInputSchema>;
type SpocksClubOfficerCollection = z.infer<typeof SpocksClubOfficerCollectionSchema>;

function normalizeCollection(
  collection: SpocksClubOfficerCollection,
): Array<SpocksClubOfficerInput & { _mapKey?: string }> {
  if (Array.isArray(collection)) return collection;
  return Object.entries(collection)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([mapKey, value]) => ({ ...value, _mapKey: mapKey }));
}

function extractRawOfficers(
  data: z.infer<typeof SpocksClubPayloadSchema>,
): Array<SpocksClubOfficerInput & { _mapKey?: string }> {
  return normalizeCollection(data.collection);
}

function toTrimmedKey(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  return text.length > 0 ? text : undefined;
}

export function resolveOfficerFromLookup(
  lookup: ReadonlyMap<string, Officer>,
  candidates: readonly (string | undefined)[],
): Officer | undefined {
  for (const raw of candidates) {
    const key = raw?.trim();
    if (!key) continue;
    const matched =
      lookup.get(key) ??
      lookup.get(normalizeLookupKey(key)) ??
      lookup.get(normalizeCompactApostropheKey(key));
    if (matched) return matched;
  }
  return undefined;
}

/**
 * Convert a `spocks.club`-style JSON officer array or `{ officers: [...] }`
 * object into a validated STFC `Roster` while reporting unmatched officers
 * instead of silently corrupting or crashing on newer game additions.
 */
export function importSpocksClubRoster(args: {
  rawJson: string;
  account: string;
  database: OfficerDatabase;
  now?: Date;
}): SpocksClubImportResult {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(args.rawJson);
  } catch (err) {
    throw new Error(`Malformed spocks.club JSON: ${(err as Error).message}`);
  }

  const parsed = SpocksClubPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? first.path.join(".") : "(root)";
    throw new Error(`Invalid spocks.club JSON at ${where}: ${first?.message ?? parsed.error.message}`);
  }

  const rawOfficers = extractRawOfficers(parsed.data);
  const lookup = buildOfficerLookup(args.database);
  const entriesById = new Map<string, RosterEntry>();
  const unmatchedOfficers: string[] = [];
  const seenUnmatched = new Set<string>();

  for (const item of rawOfficers) {
    const displayName = toTrimmedKey(item.name) ?? toTrimmedKey(item.displayName) ?? toTrimmedKey(item.display_name);
    const candidateKeys = [
      toTrimmedKey(item.id),
      toTrimmedKey(item.officerId),
      toTrimmedKey(item.officer_id),
      toTrimmedKey(item._mapKey),
      displayName,
    ].filter((value): value is string => Boolean(value));
    if (candidateKeys.length === 0) {
      if (!seenUnmatched.has("(unnamed-entry)")) {
        seenUnmatched.add("(unnamed-entry)");
        unmatchedOfficers.push("(unnamed-entry)");
      }
      continue;
    }
    const matched = resolveOfficerFromLookup(lookup, candidateKeys);
    if (!matched) {
      const label = displayName || candidateKeys[0]!;
      const dedupKey = normalizeLookupKey(label) || label.toLowerCase();
      if (!seenUnmatched.has(dedupKey)) {
        seenUnmatched.add(dedupKey);
        unmatchedOfficers.push(label);
      }
      continue;
    }

    const isOwned =
      item.owned !== undefined
        ? item.owned
        : item.unlocked !== undefined
          ? item.unlocked
          : (item.level ?? 0) >= 1 ||
            (item.rank ?? 0) >= 1 ||
            (item.tier ?? 0) >= 1 ||
            (item.promotions ?? 0) >= 1;

    if (!isOwned) {
      entriesById.set(matched.id, { id: matched.id, owned: false });
      continue;
    }

    const level = Math.max(1, item.level ?? 1);
    const derivedRank =
      item.rank !== undefined && item.rank >= 1
        ? item.rank
        : item.tier !== undefined && item.tier >= 1
          ? Math.min(5, item.tier)
          : item.promotions !== undefined
            ? Math.min(5, item.promotions + 1)
            : 1;
    const rank = Math.min(5, Math.max(1, derivedRank));
    const promotions =
      item.promotions !== undefined
        ? item.promotions
        : item.tier !== undefined
          ? Math.max(0, item.tier - 1)
          : Math.max(0, rank - 1);

    entriesById.set(matched.id, {
      id: matched.id,
      owned: true,
      level,
      rank,
      promotions,
    });
  }

  const now = args.now ?? new Date();
  const roster = RosterSchema.parse({
    account: args.account,
    last_updated: now.toISOString(),
    officers: [...entriesById.values()].sort((a, b) => a.id.localeCompare(b.id)),
  });

  return {
    roster,
    importedCount: roster.officers.length,
    unmatchedOfficers,
  };
}

/**
 * Export a validated `Roster` to a deterministic `spocks.club`-compatible JSON
 * payload enriched with canonical officer display names from `OfficerDatabase`.
 */
export function exportSpocksClubRoster(args: {
  roster: Roster;
  database: OfficerDatabase;
  now?: Date;
}): SpocksClubExportPayload {
  const now = args.now ?? new Date();
  const sorted = [...args.roster.officers].sort((a, b) => a.id.localeCompare(b.id));
  const officers: SpocksClubExportOfficer[] = sorted.map((entry) => {
    const meta = args.database.byId.get(entry.id);
    const name = meta?.name ?? entry.id;
    if (!entry.owned) {
      return {
        id: entry.id,
        name,
        owned: false,
      };
    }
    return {
      id: entry.id,
      name,
      owned: true,
      level: entry.level,
      rank: entry.rank,
      tier: entry.promotions + 1,
      promotions: entry.promotions,
    };
  });

  return {
    format: "spocks.club-compatible/v1",
    account: args.roster.account,
    exportedAt: now.toISOString(),
    officers,
  };
}
