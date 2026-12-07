import { z } from "zod";

const DigestSourceSchema = z
  .object({
    channelLabel: z.string().min(1),
    timestamp: z.string().min(1),
    jumpLink: z.string().min(1),
  })
  .passthrough();

const DigestCodeListSchema = z.array(
  z
    .object({
      code: z.string().min(1),
      source: DigestSourceSchema,
    })
    .passthrough(),
);

const DigestRedeemedListSchema = z.array(
  z
    .object({
      code: z.string().min(1),
      accounts: z.array(z.string()),
      source: DigestSourceSchema,
    })
    .passthrough(),
);

const DigestFailedListSchema = z.array(
  z
    .object({
      code: z.string().min(1),
      outcome: z.string().min(1),
      source: DigestSourceSchema,
    })
    .passthrough(),
);

const DailyDigestStateSchema = z
  .object({
    date: z.string().min(1),
    generatedAt: z.string().min(1),
    codes: z
      .object({
        redeemed: DigestRedeemedListSchema,
        failed: DigestFailedListSchema,
        alreadyKnown: DigestCodeListSchema,
        deferredCap: DigestCodeListSchema,
      })
      .passthrough(),
    health: z
      .object({
        finishedAt: z.string().min(1),
        promoChannelsConfigured: z.number().int().nonnegative().optional(),
        promoChannelsRead: z.number().int().nonnegative().optional(),
        channelsErrored: z.array(z.unknown()),
        deadCodeCacheUnavailable: z.boolean().optional(),
        errorsByClass: z.record(z.string(), z.number().finite().nonnegative()),
      })
      .passthrough(),
  })
  .passthrough();

export type DailyDigestState = z.infer<typeof DailyDigestStateSchema>;

export type ParsedDailyDigestState =
  | { status: "absent"; digest: null }
  | { status: "invalid"; digest: null }
  | { status: "valid"; digest: DailyDigestState };

export function parseDailyDigestStateBlock(markdown: string): ParsedDailyDigestState {
  const marker = /<!--\s*\nDIGEST_STATE_V1\b/.exec(markdown);
  if (!marker) return { status: "absent", digest: null };

  const match = /<!--\s*\nDIGEST_STATE_V1\b[^\n]*\n([^\n]+)\n-->/m.exec(markdown);
  if (!match?.[1]) return { status: "invalid", digest: null };

  try {
    const parsed = DailyDigestStateSchema.safeParse(JSON.parse(match[1]));
    return parsed.success
      ? { status: "valid", digest: parsed.data }
      : { status: "invalid", digest: null };
  } catch {
    return { status: "invalid", digest: null };
  }
}
