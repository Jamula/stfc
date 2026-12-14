#!/usr/bin/env node

import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import process from "node:process";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateDiscordCdnUrl } from "../shared/discord-cdn.ts";
import { redactMcpString, sanitizeGiftTitle } from "../src/mcp/redact.ts";
import {
  GameStatePersistedManifestEntrySchema,
  GameStateManifestEntrySchema,
  PersistedGameStateIndexEntrySchema,
} from "../src/discord/schemas.ts";
import {
  isAutomationStateCommitPublished,
  reconcileAutomationStateAfterPushFailure,
} from "./automation-state-retry.ts";

export interface DiscordAttachment {
  url: string;
  filename: string;
  size: number;
  content_type?: string;
}

export interface ValidatedDiscordPayload {
  command: string;
  interaction_token: string;
  application_id: string;
  [key: string]: unknown;
}

export interface DiscordClientPayload extends ValidatedDiscordPayload {
  guild_id?: string;
  channel_id?: string;
  discord_message_id?: string;
  jumplink?: string;
  uploader?: string;
  uploader_handle?: string;
  member_handle?: string;
  member?: string;
  note?: string;
  attachment?: DiscordAttachment;
}

export interface PersistedDailyIndexEntry {
  filename: string;
  size_bytes: number;
  [key: string]: unknown;
}

export interface DailyIndexEntry extends PersistedDailyIndexEntry {
  captured_at: string;
  uploader: string;
  note: string;
}

export interface PersistedDailyManifestEntry {
  filename: string;
  r2_bucket: string;
  r2_key: string;
  [key: string]: unknown;
}

export interface DailyManifestEntry extends PersistedDailyManifestEntry {
  sha256: string;
  size_bytes?: number;
  content_type?: string;
  captured_at?: string;
  uploader?: string;
  note?: string;
  access?: string;
  retention?: string;
  verification?: string;
  verified_sha256?: string;
  verified_size_bytes?: number;
}

export interface DailyManifest {
  version: number;
  bucket: string;
  files: PersistedDailyManifestEntry[];
  [key: string]: unknown;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DiscordFetchImpl = (url: string, init?: any) => Promise<any>;

export type SignedR2FetchImpl = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    signal: AbortSignal;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Promise<any>;

export interface SignedR2RequestOptions {
  config: R2Config;
  key: string;
  buffer?: Buffer;
  contentType?: string;
  ifNoneMatch?: "*";
  fetchImpl?: SignedR2FetchImpl;
  now?: Date;
  timeoutMs?: number;
}

export type ReadFileLike = (path: string, enc: BufferEncoding) => Promise<string>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WriteFileLike = (path: string, data: any, enc?: BufferEncoding) => Promise<void>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MkdirLike = (path: string, opts?: any) => Promise<unknown>;
export type RenameLike = (from: string, to: string) => Promise<void>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RmLike = (path: string, opts?: any) => Promise<void>;
export type RunGhLike = (args: string[]) => Promise<string>;
export type RunGitLike = (args: string[], opts?: { stdin?: string }) => Promise<string>;
export type ReconcileAutomationStateLike = (args: {
  stateDir: string;
  ref: string;
  relativePaths: string[];
  validateRemoteStateImpl?: (args: {
    stateDir: string;
    ref: string;
    remoteCommit: string;
  }) => Promise<void>;
}) => Promise<string>;
export type RunArtifactHygieneLike = () => Promise<void>;

export class AutomationStatePublicationError extends Error {
  readonly publicationUncertain: boolean;
  readonly attempts: number;
  readonly pushError: unknown;
  readonly confirmationError?: unknown;
  readonly reconcileError?: unknown;

  constructor({
    message,
    publicationUncertain,
    attempts,
    pushError,
    confirmationError,
    reconcileError,
  }: {
    message: string;
    publicationUncertain: boolean;
    attempts: number;
    pushError: unknown;
    confirmationError?: unknown;
    reconcileError?: unknown;
  }) {
    super(message);
    this.name = "AutomationStatePublicationError";
    this.publicationUncertain = publicationUncertain;
    this.attempts = attempts;
    this.pushError = pushError;
    this.confirmationError = confirmationError;
    this.reconcileError = reconcileError;
  }
}

export async function publishAutomationStateCommit({
  stateDir,
  ref,
  relativePaths,
  runGit,
  reconcileAutomationStateImpl = reconcileAutomationStateAfterPushFailure,
  validateRemoteStateImpl,
  maxAttempts = 3,
}: {
  stateDir: string;
  ref: string;
  relativePaths: string[];
  runGit: RunGitLike;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
  validateRemoteStateImpl?: (args: {
    stateDir: string;
    ref: string;
    remoteCommit: string;
  }) => Promise<void>;
  maxAttempts?: number;
}): Promise<{ commit: string; attempts: number; confirmedAfterPushFailure: boolean }> {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be a positive integer");
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const commit = (await runGit(["rev-parse", "HEAD"])).trim();
    try {
      await runGit(["push", "--no-verify", "origin", `HEAD:${ref}`]);
      return { commit, attempts: attempt, confirmedAfterPushFailure: false };
    } catch (pushError: unknown) {
      let published: boolean;
      try {
        published = await isAutomationStateCommitPublished({
          stateDir,
          ref,
          commit,
          runGitImpl: runGit,
        });
      } catch (confirmationError: unknown) {
        throw new AutomationStatePublicationError({
          message: `automation-state commit ${commit} remained uncertain after attempt ${attempt}; push error: ${gitErrorText(pushError, "unknown", 96)}; confirmation error: ${gitErrorText(confirmationError, "unknown", 96)}`,
          publicationUncertain: true,
          attempts: attempt,
          pushError,
          confirmationError,
        });
      }

      if (published) {
        return { commit, attempts: attempt, confirmedAfterPushFailure: true };
      }

      const rawPushMessage =
        pushError instanceof Error
          ? pushError.message
          : typeof pushError === "string"
            ? pushError
            : "push failed";
      const pushMessage = gitErrorText(pushError, "push failed", 500);
      if (
        attempt === maxAttempts ||
        !/non-fast-forward|fetch first|rejected/i.test(rawPushMessage)
      ) {
        throw new AutomationStatePublicationError({
          message: `automation-state commit ${commit} was not published after push attempt ${attempt}: ${pushMessage}`,
          publicationUncertain: false,
          attempts: attempt,
          pushError,
        });
      }

      try {
        await reconcileAutomationStateImpl({
          stateDir,
          ref,
          relativePaths,
          validateRemoteStateImpl,
        });
      } catch (reconcileError: unknown) {
        throw new AutomationStatePublicationError({
          message: `automation-state push recovery failed after attempt ${attempt}: ${errorText(reconcileError, "reconcile failed", 500)}`,
          publicationUncertain: false,
          attempts: attempt,
          pushError,
          reconcileError,
        });
      }
    }
  }

  throw new Error("unreachable automation-state publication state");
}

export interface HandleGameStateOptions {
  payload: DiscordClientPayload;
  repo: string;
  ref: string;
  serverUrl: string;
  r2Config?: R2Config;
  fetchImpl?: DiscordFetchImpl;
  runGit?: RunGitLike;
  readFileImpl?: ReadFileLike;
  writeFileImpl?: WriteFileLike;
  mkdirImpl?: MkdirLike;
  renameImpl?: RenameLike;
  rmImpl?: RmLike;
  nowFn?: () => Date;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
  persistPrePutReservationImpl?: typeof persistPrePutReservation;
  clearPostOutcomeReservationImpl?: typeof clearPostOutcomeReservation;
}

export interface ResolveResponseTextOptions {
  payload: DiscordClientPayload;
  repo: string;
  workflowRef: string;
  stateRef: string;
  serverUrl: string;
  historyPath: string;
  r2Config?: R2Config;
  runGh?: RunGhLike;
  runGit?: RunGitLike;
  readFileImpl?: ReadFileLike;
  writeFileImpl?: WriteFileLike;
  mkdirImpl?: MkdirLike;
  renameImpl?: RenameLike;
  rmImpl?: RmLike;
  fetchImpl?: DiscordFetchImpl;
  nowFn?: () => Date;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
  persistPrePutReservationImpl?: typeof persistPrePutReservation;
  clearPostOutcomeReservationImpl?: typeof clearPostOutcomeReservation;
}

export interface RunCliOptions {
  env?: Record<string, string | undefined>;
  runGh?: RunGhLike;
  runGit?: RunGitLike;
  fetchImpl?: DiscordFetchImpl;
  readFileImpl?: ReadFileLike;
  writeFileImpl?: WriteFileLike;
  mkdirImpl?: MkdirLike;
  renameImpl?: RenameLike;
  rmImpl?: RmLike;
  nowFn?: () => Date;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
  persistPrePutReservationImpl?: typeof persistPrePutReservation;
  clearPostOutcomeReservationImpl?: typeof clearPostOutcomeReservation;
  stdout?: { write: (chunk: string) => unknown };
  stderr?: { write: (chunk: string) => unknown };
}

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DISCORD_API_BASE = "https://discord.com/api/v10";
const GAME_STATE_BASE_DIR = "data/discord/game-state";
const GAME_STATE_RESERVATIONS_PATH = "data/discord/game-state/_verification-reservations.json";
const GAME_STATE_R2_BUCKET = "stfc-game-state";
const R2_ENV_NAMES: Record<string, string> = {
  accountId: "CLOUDFLARE_ACCOUNT_ID",
  accessKeyId: "CLOUDFLARE_R2_ACCESS_KEY_ID",
  secretAccessKey: "CLOUDFLARE_R2_SECRET_ACCESS_KEY",
};
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_DAILY_BYTES = 100 * 1024 * 1024;
const MAX_DAILY_FILES = 20;
const R2_REQUEST_TIMEOUT_MS = 30_000;
const DISCORD_FOLLOWUP_TIMEOUT_MS = 30_000;
const MAX_DISCORD_FOLLOWUP_CONTENT_LENGTH = 2_000;
const MAX_REDEEM_HISTORY_SOURCE_LENGTH = 256 * 1024;
const REDEEM_HISTORY_HEADER = [
  "Date (UTC)",
  "Time (UTC)",
  "Account",
  "Gifts claimed",
] as const;

class R2UploadFailureError extends Error {}
export class R2ExistingObjectError extends R2UploadFailureError {}
class R2VerificationFailureError extends Error {
  readonly preserveObject: boolean;
  readonly recoveryLocation: string | undefined;
  readonly cleanupOutcome: string | undefined;
  constructor(message: string, options?: {
    preserveObject?: boolean;
    recoveryLocation?: string;
    cleanupOutcome?: string;
    cause?: unknown;
  }) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.preserveObject = options?.preserveObject ?? false;
    this.recoveryLocation = options?.recoveryLocation;
    this.cleanupOutcome = options?.cleanupOutcome;
  }
}

function combineReservationPublicationError(
  originalError: unknown,
  reservationError: unknown,
  bucket: string,
  key: string,
  cleanupOutcome: string,
): R2VerificationFailureError {
  const original = errorTextWithoutCleanupDirective(originalError, "unknown", 240);
  const reservation = errorText(reservationError, "unknown", 240);
  return new R2VerificationFailureError(
    `R2 recovery: possibly remaining at ${bucket}/${key}; cleanup status: ${cleanupOutcome}; reservation publication failed: ${reservation}; reconciliation required; save/push error: ${original}`,
    {
      preserveObject: true,
      recoveryLocation: `${bucket}/${key}`,
      cleanupOutcome,
      cause: new AggregateError([originalError, reservationError]),
    },
  );
}

function withoutCleanupDirective(message: string): string {
  return message.replace(/;\s*cleanup:\s*[^;]+$/i, "");
}

function validatePayload(payload: unknown): asserts payload is ValidatedDiscordPayload {
  if (!payload || typeof payload !== "object") {
    throw new Error("client_payload must be a JSON object");
  }
  const obj = payload as Record<string, unknown>;

  const required = ["command", "interaction_token", "application_id"];
  const missing = required.filter((key) => typeof obj[key] !== "string" || (obj[key] as string).length === 0);
  if (missing.length > 0) {
    throw new Error(`Missing required client_payload field(s): ${missing.join(", ")}`);
  }

  if (obj["command"] === "game-state") {
    validateGameStatePayload(obj as DiscordClientPayload);
  }
}

function validateGameStatePayload(payload: DiscordClientPayload): void {
  const attachment = payload.attachment as Partial<DiscordAttachment> | undefined;
  const missing: string[] = [];
  if (!attachment || typeof attachment !== "object") {
    missing.push("attachment");
  } else {
    if (typeof attachment.url !== "string" || attachment.url.length === 0) missing.push("attachment.url");
    if (typeof attachment.filename !== "string" || attachment.filename.length === 0) missing.push("attachment.filename");
    if (!Number.isFinite(Number(attachment.size))) missing.push("attachment.size");
  }
  if (missing.length > 0) {
    throw new Error(`Missing required game-state field(s): ${missing.join(", ")}`);
  }

  const checkedAttachment = attachment as DiscordAttachment;
  const size = Number(checkedAttachment.size);
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("attachment.size must be a positive integer");
  }
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new Error("attachment exceeds 50MB limit");
  }

  validateCdnUrl(checkedAttachment.url);
}

export function sanitizeFilename(input: unknown): string {
  let value = typeof input === "string" ? input : "";
  value = value.normalize("NFKC");
  value = value.replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
  value = value.replace(/[/\\]/g, "");
  value = value.replace(/\.\./g, "");
  value = value.replace(/\0/g, "");
  value = value.replace(/[;&|`$()<>*?[\]{}'"\n\r\t]/g, "");
  value = value.replace(/\.{2,}/g, ".");
  value = value.replace(/[^A-Za-z0-9._-]/g, "");
  value = value.slice(0, 100);

  if (value.length === 0) {
    value = "upload.bin";
  }

  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error("sanitized filename contained illegal characters");
  }

  return value;
}

function sanitizeLine(input: unknown, fallback = "unknown", maxLength = 120): string {
  const raw = typeof input === "string" ? input : "";
  const clean = raw
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[@`$<>\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return clean.length > 0 ? clean : fallback;
}

function errorText(input: unknown, fallback = "unknown", maxLength = 240): string {
  const raw = input instanceof Error
    ? input.message
    : typeof input === "string"
      ? input
      : fallback;
  return sanitizeLine(raw, fallback, maxLength);
}

function errorTextWithoutCleanupDirective(
  input: unknown,
  fallback = "unknown",
  maxLength = 240,
): string {
  const raw = input instanceof Error
    ? input.message
    : typeof input === "string"
      ? input
      : fallback;
  return errorText(withoutCleanupDirective(raw), fallback, maxLength);
}

function gitErrorText(input: unknown, fallback = "unknown", maxLength = 240): string {
  const raw = input instanceof Error
    ? input.message
    : typeof input === "string"
      ? input
      : fallback;
  const compact = raw
    .replace(/^Command failed:\s+git[^\n]*(?:\n|$)/i, "")
    .replace(/^git\b.*? failed:\s*/i, "")
    .trim();
  return sanitizeLine(compact || raw, fallback, maxLength);
}

function redactArtifactText(input: unknown): string {
  const clean = sanitizeLine(input, "no note", 120);
  return clean
    .replace(/\b(?:discord[_-]?bot[_-]?token|github[_-]?token|api[_-]?key|secret|bearer|password|credential)\b/gi, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (value) =>
      value.length >= 32 ? "[redacted]" : value,
    );
}

function parseAllowedGuildIds(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function assertGuildAllowed(
  payload: DiscordClientPayload,
  allowedGuildIds: readonly string[],
): void {
  if (!["game-state", "trigger-redeem"].includes(payload.command)) return;

  if (!payload.guild_id || typeof payload.guild_id !== "string") {
    throw new Error(`${payload.command} requires guild_id`);
  }
  if (!Array.isArray(allowedGuildIds) || allowedGuildIds.length === 0) {
    throw new Error(`ALLOWED_GUILD_IDS is required for ${payload.command}`);
  }
  if (!allowedGuildIds.includes(payload.guild_id)) {
    throw new Error(`guild is not allowlisted for ${payload.command}`);
  }
}

function validateCdnUrl(rawUrl: string): URL {
  return validateDiscordCdnUrl(rawUrl);
}

function splitMarkdownRow(line: string): string[] {
  const inner = line.slice(1, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index]!;
    if (character === "\\" && inner[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (character === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(current.trim());
  return cells;
}

function cleanRedeemHistoryField(input: string): string {
  const normalized = input
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[@`$<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return redactMcpString(normalized);
}

function sanitizeRedeemHistoryField(input: string): string {
  const clean = sanitizeGiftTitle(
    redactMcpString(cleanRedeemHistoryField(input)),
  );
  return (clean.length > 0 ? clean : "unknown")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

function sanitizeRedeemHistoryGifts(input: string): string {
  const redactedField = cleanRedeemHistoryField(input);
  return redactedField
    .split(",")
    .map((gift) => sanitizeRedeemHistoryField(gift))
    .join(", ");
}

function formatRedeemStatus(historyContent: string, maxLines = 10): string {
  const lines = historyContent
    .slice(0, MAX_REDEEM_HISTORY_SOURCE_LENGTH)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const tableDivider = lines.findIndex((line) =>
    /^\|\s*-{3,}\s*(?:\|\s*-{3,}\s*){3}\|$/.test(line),
  );
  if (tableDivider < 1) return "No valid redemption history is available yet.";

  const headerLine = lines[tableDivider - 1]!;
  const headerCells =
    headerLine.startsWith("|") && headerLine.endsWith("|")
      ? splitMarkdownRow(headerLine)
      : [];
  if (
    headerCells.length !== REDEEM_HISTORY_HEADER.length ||
    headerCells.some(
      (cell, index) => cell.toLowerCase() !== REDEEM_HISTORY_HEADER[index]!.toLowerCase(),
    )
  ) {
    return "No valid redemption history is available yet.";
  }

  const rowLimit = Math.max(0, Math.min(10, Math.trunc(maxLines)));
  const rows: string[] = [];
  for (const line of lines.slice(tableDivider + 1)) {
    if (rows.length >= rowLimit) break;
    if (!line.startsWith("|") || !line.endsWith("|")) continue;

    const cells = splitMarkdownRow(line);
    if (cells.length !== 4) continue;
    const [dateUtc, timeUtc, account, gifts] = cells as [string, string, string, string];
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(dateUtc) ||
      !/^\d{2}:\d{2}$/.test(timeUtc) ||
      account.length === 0 ||
      gifts.length === 0
    ) {
      continue;
    }

    const timestamp = `${dateUtc}T${timeUtc}:00.000Z`;
    const timestampMs = Date.parse(timestamp);
    if (
      !Number.isFinite(timestampMs) ||
      new Date(timestampMs).toISOString().slice(0, 16) !== timestamp.slice(0, 16)
    ) {
      continue;
    }

    rows.push(
      `| ${dateUtc} | ${timeUtc} | ${sanitizeRedeemHistoryField(account)} | ${sanitizeRedeemHistoryGifts(gifts)} |`,
    );
  }

  if (rows.length === 0) return "No redemption history is available yet.";

  const header = [
    "Latest redeem history:",
    "```text",
    `| ${REDEEM_HISTORY_HEADER.join(" | ")} |`,
    "| --- | --- | --- | --- |",
  ].join("\n");
  const closingFence = "```";
  let visibleRows = rows;
  let omitted = 0;
  while (visibleRows.length > 0) {
    omitted = rows.length - visibleRows.length;
    const omissionNotice =
      omitted > 0 ? `… ${omitted} redemption row${omitted === 1 ? "" : "s"} omitted.` : "";
    const content = [
      header,
      ...visibleRows,
      ...(omissionNotice ? [omissionNotice] : []),
      closingFence,
    ].join("\n");
    if (content.length <= MAX_DISCORD_FOLLOWUP_CONTENT_LENGTH) return content;
    visibleRows = visibleRows.slice(0, -1);
  }

  omitted = rows.length;
  return [
    header,
    `… ${omitted} redemption row${omitted === 1 ? "" : "s"} omitted.`,
    closingFence,
  ].join("\n");
}

async function triggerRedeemWorkflow({
  runGh = defaultRunGh,
  repo,
  ref,
  serverUrl = "https://github.com",
  nowFn = () => new Date(),
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  runGh?: RunGhLike;
  repo: string;
  ref: string;
  serverUrl?: string;
  nowFn?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ runId: string; runUrl: string }> {
  const dispatchedAt = nowFn().getTime();
  await runGh(["workflow", "run", "redeem.yml", "--repo", repo, "--ref", ref]);

  for (let attempt = 0; attempt < 5; attempt++) {
    const out = await runGh([
      "run",
      "list",
      "--workflow",
      "redeem.yml",
      "--event",
      "workflow_dispatch",
      "--branch",
      ref,
      "--limit",
      "5",
      "--json",
      "databaseId,url,createdAt,headBranch",
      "--repo",
      repo,
    ]);
    const runs: unknown = JSON.parse(out || "[]");
    const run = Array.isArray(runs)
      ? (runs as Array<Record<string, unknown> | null | undefined>).find((candidate) => {
          const createdAt = Date.parse(String(candidate?.["createdAt"] ?? ""));
          return (
            Boolean(candidate?.["databaseId"]) &&
            candidate?.["headBranch"] === ref &&
            Number.isFinite(createdAt) &&
            createdAt >= dispatchedAt - 5_000
          );
        })
      : undefined;
    if (run) {
      const runId = String(run["databaseId"]);
      const runUrl =
        typeof run["url"] === "string" && run["url"].length > 0
          ? run["url"]
          : `${serverUrl}/${repo}/actions/runs/${runId}`;
      return { runId, runUrl };
    }
    await sleep(1200);
  }

  throw new Error("Redeem workflow dispatch succeeded, but run ID was not discoverable yet");
}

export async function postDiscordFollowup({
  applicationId,
  interactionToken,
  content,
  botToken,
  fetchImpl = fetch,
  allowedMentions,
  timeoutMs = DISCORD_FOLLOWUP_TIMEOUT_MS,
}: {
  applicationId: string;
  interactionToken: string;
  content: string;
  botToken: string;
  fetchImpl?: DiscordFetchImpl;
  allowedMentions?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<unknown> {
  const url = `${DISCORD_API_BASE}/webhooks/${applicationId}/${interactionToken}`;
  const safeContent = content
    .replace(/\u0000/g, "")
    .slice(0, MAX_DISCORD_FOLLOWUP_CONTENT_LENGTH);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bot ${botToken}`,
        "Content-Type": "application/json",
      },
      // codeql[js/file-access-to-http] - Only this intended request-body sink receives file-backed redeem history, after strict four-column/date validation, secret redaction, Markdown escaping, a ten-row limit, and the 2,000-character Discord cap.
      body: JSON.stringify({
        content: safeContent,
        ...(allowedMentions ? { allowed_mentions: allowedMentions } : {}),
      }),
      signal: controller.signal,
    });

    if (response.ok) {
      return;
    }

    const bodyText: string = await response.text();
    let parsed: Record<string, unknown> | null;
    try {
      parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    const message = parsed && typeof parsed["message"] === "string" ? parsed["message"] : bodyText;
    const code =
      parsed && typeof parsed["code"] !== "undefined" ? ` code=${String(parsed["code"])}` : "";
    throw new Error(
      `Discord POST failed: status=${response.status}${code} message=${String(message).slice(0, 300)}`,
    );
  } catch (error: unknown) {
    if (controller.signal.aborted) {
      throw new Error(`Discord POST timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadDiscordAttachment({
  attachment,
  fetchImpl = fetch,
  timeoutMs = 30_000,
}: {
  attachment: DiscordAttachment;
  fetchImpl?: DiscordFetchImpl;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; responseContentType: string }> {
  validateCdnUrl(attachment.url);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(attachment.url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "stfc-discord-handler/1.0",
        Accept: "*/*",
      },
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error("download failed: redirects are not allowed");
    }
    if (!response.ok) {
      throw new Error(`download failed: status ${response.status}`);
    }

    if (typeof response.url === "string" && response.url.length > 0) {
      validateCdnUrl(response.url);
    }

    const contentLengthHeader: string | null | undefined = response.headers?.get?.("content-length");
    const declaredLength = Number(contentLengthHeader);
    if (!contentLengthHeader || !Number.isFinite(declaredLength) || !Number.isInteger(declaredLength)) {
      throw new Error("download failed: missing or invalid Content-Length");
    }

    const expectedSize = Number(attachment.size);
    if (declaredLength !== expectedSize) {
      throw new Error("download failed: Content-Length does not match attachment.size");
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength !== expectedSize) {
      throw new Error("download failed: body size does not match attachment.size");
    }

    return {
      buffer,
      responseContentType: response.headers?.get?.("content-type") || "application/octet-stream",
    };
  } catch (error: unknown) {
    if (
      error instanceof R2VerificationFailureError &&
      error.preserveObject
    ) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("download failed: request timed out");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readDailyIndex(
  indexPath: string,
  readFileImpl: ReadFileLike,
): Promise<{ files: PersistedDailyIndexEntry[] }> {
  let doc: { files: PersistedDailyIndexEntry[] };
  try {
    const raw = await readFileImpl(indexPath, "utf8");
    const parsed = JSON.parse(raw) as { files?: unknown } | null;
    if (!Array.isArray(parsed?.files)) {
      throw new Error("daily index is malformed: expected a files array");
    }
    doc = { files: parsed.files as PersistedDailyIndexEntry[] };
  } catch (error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
    doc = { files: [] };
  }

  const existingFiles = doc.files;
  if (
    existingFiles.some(
      (file: unknown) =>
        !PersistedGameStateIndexEntrySchema.safeParse(file).success,
    )
  ) {
    throw new Error("daily index is malformed: invalid file entry");
  }
  return doc;
}

function assertDailyIndexHasNoPreservedReservations(
  indexPath: string,
  index: { files: PersistedDailyIndexEntry[] },
): void {
  const dailyPreservedReservations = index.files.filter(
    (file) => file.status === "verification-preserved",
  );
  if (dailyPreservedReservations.length === 0) return;

  const locations = dailyPreservedReservations
    .map((file) => typeof file.r2_key === "string" ? String(file.r2_key) : "unknown")
    .slice(0, 5)
    .join(", ");
  throw new R2VerificationFailureError(
    `R2 reconciliation required before another capture; preserved uploads: ${locations}; reconcile or remove each reserved object and update ${indexPath}`,
    {
      preserveObject: true,
      cleanupOutcome: "not attempted",
      recoveryLocation: locations,
    },
  );
}

async function readPreservedReservations(
  readFileImpl: ReadFileLike,
): Promise<Record<string, unknown>[]> {
  try {
    const raw = await readFileImpl(GAME_STATE_RESERVATIONS_PATH, "utf8");
    const parsed = JSON.parse(raw) as { reservations?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.reservations)) {
      throw new Error("R2 preserved reservation registry is malformed");
    }
    const entries: Record<string, unknown>[] = [];
    for (const entry of parsed.reservations) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("R2 preserved reservation registry contains a malformed entry");
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.r2_key !== "string" || record.r2_key.length === 0) {
        throw new Error("R2 preserved reservation registry entry is missing r2_key");
      }
      entries.push(record);
    }
    return entries;
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function appendDailyIndexEntry(
  doc: { files: PersistedDailyIndexEntry[] },
  entry: DailyIndexEntry,
): { files: PersistedDailyIndexEntry[] } {
  if (!Number.isSafeInteger(entry.size_bytes) || entry.size_bytes <= 0) {
    throw new Error("daily index entry has an invalid size_bytes value");
  }
  const existingBytes = doc.files.reduce((sum, file) => sum + file.size_bytes, 0);
  if (doc.files.length >= MAX_DAILY_FILES) {
    throw new Error(`daily file cap exceeded (${MAX_DAILY_FILES} files)`);
  }
  if (existingBytes + Number(entry.size_bytes) > MAX_DAILY_BYTES) {
    throw new Error(`daily byte cap exceeded (${MAX_DAILY_BYTES} bytes)`);
  }

  doc.files.push(entry);
  return doc;
}

async function writeDailyJsonAtomic(
  filePath: string,
  doc: unknown,
  writeFileImpl: WriteFileLike,
  renameImpl: RenameLike,
): Promise<void> {
  const tempPath = `${filePath}.tmp`;
  await writeFileImpl(tempPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  await renameImpl(tempPath, filePath);
}

export async function updateDailyIndexAtomic({
  indexPath,
  entry,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  renameImpl = rename,
}: {
  indexPath: string;
  entry: DailyIndexEntry;
  readFileImpl?: ReadFileLike;
  writeFileImpl?: WriteFileLike;
  renameImpl?: RenameLike;
}): Promise<{ files: PersistedDailyIndexEntry[] }> {
  const doc = appendDailyIndexEntry(await readDailyIndex(indexPath, readFileImpl), entry);
  await writeDailyJsonAtomic(indexPath, doc, writeFileImpl, renameImpl);
  return doc;
}

async function readDailyManifest(
  manifestPath: string,
  readFileImpl: ReadFileLike,
  bucket: string,
): Promise<DailyManifest> {
  if (typeof bucket !== "string" || bucket.length === 0) {
    throw new Error("daily manifest requires a non-empty bucket");
  }
  let raw: string;
  try {
    raw = await readFileImpl(manifestPath, "utf8");
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { version: 1, bucket, files: [] };
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("daily manifest is malformed: expected a files array");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj["files"])) {
    throw new Error("daily manifest is malformed: expected a files array");
  }
  const version = obj["version"];
  if (version !== undefined && (!Number.isSafeInteger(version) || (version as number) < 1)) {
    throw new Error("daily manifest is malformed: invalid version");
  }
  if (version !== undefined && version !== 1) {
    throw new Error(`daily manifest version ${String(version)} is unsupported; supported version is 1`);
  }
  const files = obj["files"] as unknown[];
  if (
    files.some(
      (file) =>
        !file ||
        typeof file !== "object" ||
        Array.isArray(file) ||
        typeof (file as Record<string, unknown>)["filename"] !== "string" ||
        typeof (file as Record<string, unknown>)["r2_bucket"] !== "string" ||
        typeof (file as Record<string, unknown>)["r2_key"] !== "string",
    )
  ) {
    throw new Error("daily manifest is malformed: invalid file entry");
  }
  if (
    files.some((file) => {
      const result = GameStatePersistedManifestEntrySchema.safeParse(file);
      return !result.success;
    })
  ) {
    throw new Error("daily manifest is malformed: invalid file entry");
  }
  const typedFiles = files as PersistedDailyManifestEntry[];
  if (obj["bucket"] !== undefined && typeof obj["bucket"] !== "string") {
    throw new Error("daily manifest is malformed: invalid bucket");
  }
  const manifestBucket = (obj["bucket"] as string | undefined) ?? typedFiles[0]?.r2_bucket ?? bucket;
  if (manifestBucket !== bucket || typedFiles.some((file) => file.r2_bucket !== manifestBucket)) {
    throw new Error(
      "daily manifest bucket mismatch: keep the existing bucket for this day; migrate objects explicitly before changing it",
    );
  }
  return {
    ...obj,
    version: (version as number | undefined) ?? 1,
    bucket: manifestBucket,
    files: typedFiles,
  };
}

export async function updateDailyManifestAtomic({
  manifestPath,
  entry,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  renameImpl = rename,
}: {
  manifestPath: string;
  entry: DailyManifestEntry;
  readFileImpl?: ReadFileLike;
  writeFileImpl?: WriteFileLike;
  renameImpl?: RenameLike;
}): Promise<DailyManifest> {
  if (!GameStateManifestEntrySchema.safeParse(entry).success) {
    throw new Error("daily manifest is malformed: invalid file entry");
  }
  const doc = await readDailyManifest(manifestPath, readFileImpl, entry.r2_bucket);
  doc.files.push(entry);
  await writeDailyJsonAtomic(manifestPath, doc, writeFileImpl, renameImpl);
  return doc;
}

function r2ConfigFromEnv(env: Record<string, string | undefined>): R2Config {
  const raw = {
    accountId: env["CLOUDFLARE_ACCOUNT_ID"],
    accessKeyId: env["CLOUDFLARE_R2_ACCESS_KEY_ID"],
    secretAccessKey: env["CLOUDFLARE_R2_SECRET_ACCESS_KEY"],
    bucket: env["STFC_GAME_STATE_R2_BUCKET"] || GAME_STATE_R2_BUCKET,
  };
  const missing = Object.entries(raw)
    .filter(([key, value]) => key !== "bucket" && (typeof value !== "string" || value.length === 0))
    .map(([key]) => R2_ENV_NAMES[key] || key);
  if (missing.length > 0) {
    throw new Error(`Missing required R2 env var(s): ${missing.join(", ")}`);
  }
  return raw as R2Config;
}

async function signedR2Request({
  config,
  method,
  key,
  buffer = Buffer.alloc(0),
  contentType,
  ifNoneMatch,
  fetchImpl = fetch as unknown as SignedR2FetchImpl,
  now = new Date(),
  timeoutMs = R2_REQUEST_TIMEOUT_MS,
}: SignedR2RequestOptions & { method: "PUT" | "GET" | "DELETE" }): Promise<{
  bucket: string;
  key: string;
  sha256: string;
  size: number;
}> {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const pathname = `/${config.bucket}/${encodedKey}`;
  const url = `https://${host}${pathname}`;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const shortDate = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(buffer);
  const r2Method = method as "PUT" | "GET" | "DELETE";
  const credentialScope = `${shortDate}/auto/s3/aws4_request`;
  const signedHeaders = ifNoneMatch
    ? "host;if-none-match;x-amz-content-sha256;x-amz-date"
    : "host;x-amz-content-sha256;x-amz-date";
  const canonicalHeaders = [
    `host:${host}`,
    ...(ifNoneMatch ? [`if-none-match:${ifNoneMatch}`] : []),
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${amzDate}`,
    "",
  ].join("\n");
  const canonicalRequest = [
    method,
    pathname,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = getSignatureKey(config.secretAccessKey, shortDate, "auto", "s3");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization = [
    "AWS4-HMAC-SHA256 ",
    `Credential=${config.accessKeyId}/${credentialScope}, `,
    `SignedHeaders=${signedHeaders}, `,
    `Signature=${signature}`,
  ].join("");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let response: any;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: authorization,
          ...(contentType ? { "Content-Type": contentType } : {}),
          ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
          "User-Agent": "stfc-discord-handler/1.0",
          "x-amz-content-sha256": payloadHash,
          "x-amz-date": amzDate,
        },
        body: method === "PUT" ? buffer : undefined,
        signal: controller.signal,
      });
    } catch (error: unknown) {
      const action =
        r2Method === "PUT" ? "upload" : r2Method === "GET" ? "verification" : "cleanup";
      if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        const failure = `R2 ${action} failed: request timed out`;
        if (method === "PUT") {
          throw new R2UploadFailureError(
            `${failure}; outcome uncertain; possible object at ${config.bucket}/${key}`,
            { cause: error },
          );
        }
        if ((r2Method as string) === "GET") {
          throw new R2VerificationFailureError(
            `R2 verification failed: request timed out; object at ${config.bucket}/${key} was not retried; cleanup: not attempted`,
            {
              preserveObject: true,
              recoveryLocation: `${config.bucket}/${key}`,
              cleanupOutcome: "not attempted",
              cause: error,
            },
          );
        }
        throw new Error(failure, { cause: error });
      }
      if (method === "PUT") {
        const reason = errorText(error, "unknown", 240);
        throw new R2UploadFailureError(
          `R2 upload failed: ${reason}; outcome uncertain; possible object at ${config.bucket}/${key}`,
          { cause: error },
        );
      }
      if ((r2Method as string) === "GET") {
        const reason = errorText(error, "unknown", 240);
        throw new R2VerificationFailureError(
          `R2 verification failed: ${reason}; object location: ${config.bucket}/${key}; cleanup: not attempted`,
          {
            preserveObject: true,
            recoveryLocation: `${config.bucket}/${key}`,
            cleanupOutcome: "not attempted",
            cause: error,
          },
        );
      }
      throw error;
    }

    if ((r2Method as string) === "GET") {
      if (!response.ok) {
        let body = "";
        if (typeof response.text === "function") {
          try {
            body = await response.text();
          } catch {
            body = "";
          }
        }
        throw new R2VerificationFailureError(
          `R2 verification failed: status ${String(response.status)}${body ? ` ${body.slice(0, 200)}` : ""}; object location: ${config.bucket}/${key}; cleanup: ${response.status === 404 ? "DELETE attempt may remove the missing object" : "not attempted"}`,
          {
            preserveObject: response.status !== 404,
            recoveryLocation: `${config.bucket}/${key}`,
            cleanupOutcome: response.status === 404 ? "delete attempted" : "not attempted",
          },
        );
      }
      if (typeof response.arrayBuffer !== "function") {
        throw new R2VerificationFailureError(
          `R2 verification failed: retrieved object has no byte body; object location: ${config.bucket}/${key}; cleanup: not attempted`,
          {
            preserveObject: true,
            recoveryLocation: `${config.bucket}/${key}`,
            cleanupOutcome: "not attempted",
          },
        );
      }
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error: unknown) {
        throw new R2VerificationFailureError(
          `R2 verification failed: retrieved object body could not be read; object location: ${config.bucket}/${key}; cleanup: not attempted`,
          {
            preserveObject: true,
            recoveryLocation: `${config.bucket}/${key}`,
            cleanupOutcome: "not attempted",
            cause: error,
          },
        );
      }
      return {
        bucket: config.bucket,
        key,
        sha256: sha256Hex(bytes),
        size: bytes.length,
      };
    }
    if (response.status === 404 && method === "DELETE") {
      return { bucket: config.bucket, key, sha256: payloadHash, size: 0 };
    }
    if (response.status === 412 && method === "PUT") {
      throw new R2ExistingObjectError(
        `R2 upload rejected existing object at ${config.bucket}/${key}`,
      );
    }
    if (!response.ok) {
      let body = "";
      if (typeof response.text === "function") {
        try {
          body = await response.text();
        } catch (error: unknown) {
          if ((r2Method as string) === "GET") {
            throw new R2VerificationFailureError(
              `R2 verification failed: error response body could not be read; object location: ${config.bucket}/${key}; cleanup: not attempted`,
              {
                preserveObject: response.status !== 404,
                recoveryLocation: `${config.bucket}/${key}`,
                cleanupOutcome: "not attempted",
                cause: error,
              },
            );
          }
          if (method === "PUT") {
            throw new R2UploadFailureError(
              `R2 upload failed: status ${String(response.status)}; upload error response body could not be read; outcome uncertain; possible object at ${config.bucket}/${key}`,
              { cause: error },
            );
          }
        }
      }
      const action =
        r2Method === "PUT" ? "upload" : (r2Method as string) === "GET" ? "verification" : "cleanup";
      const failure = `R2 ${action} failed: status ${String(response.status)}${body ? ` ${body.slice(0, 200)}` : ""}`;
      if (method === "PUT") {
        const location =
          response.status >= 500
            ? `outcome uncertain; possible object at ${config.bucket}/${key}`
            : `object location: ${config.bucket}/${key}`;
        throw new R2UploadFailureError(`${failure}; ${location}`);
      }
      if ((r2Method as string) === "GET") {
        throw new R2VerificationFailureError(
          `R2 verification failed: status ${String(response.status)}${body ? ` ${body.slice(0, 200)}` : ""}; object location: ${config.bucket}/${key}; cleanup: ${response.status === 404 ? "DELETE attempt may remove the missing object" : "not attempted"}`,
          {
            preserveObject: response.status !== 404,
            recoveryLocation: `${config.bucket}/${key}`,
            cleanupOutcome: response.status === 404 ? "delete attempted" : "not attempted",
          },
        );
      }
      throw new Error(failure);
    }

    return { bucket: config.bucket, key, sha256: payloadHash, size: buffer.byteLength };
  } finally {
    clearTimeout(timer);
  }
}

export async function uploadR2Object(options: SignedR2RequestOptions): Promise<{
  bucket: string;
  key: string;
  sha256: string;
  size: number;
}> {
  return signedR2Request({ ...options, method: "PUT" });
}

export async function getR2Object(options: SignedR2RequestOptions): Promise<{
  bucket: string;
  key: string;
  sha256: string;
  size: number;
}> {
  return signedR2Request({ ...options, method: "GET" });
}

export async function verifyR2Object(
  options: SignedR2RequestOptions & { expectedSha256: string; expectedSize: number },
): Promise<{ bucket: string; key: string; sha256: string; size: number }> {
  const retrieved = await signedR2Request({ ...options, method: "GET" });
  if (retrieved.size !== options.expectedSize) {
    throw new R2VerificationFailureError(
      `R2 verification failed: retrieved object size mismatch (expected ${options.expectedSize}, got ${retrieved.size}); object location: ${retrieved.bucket}/${retrieved.key}; cleanup: pending`,
      {
        recoveryLocation: `${retrieved.bucket}/${retrieved.key}`,
        cleanupOutcome: "pending",
      },
    );
  }
  if (retrieved.sha256 !== options.expectedSha256) {
    throw new R2VerificationFailureError(
      `R2 verification failed: retrieved object SHA-256 mismatch (expected ${options.expectedSha256}, got ${retrieved.sha256}); object location: ${retrieved.bucket}/${retrieved.key}; cleanup: pending`,
      {
        recoveryLocation: `${retrieved.bucket}/${retrieved.key}`,
        cleanupOutcome: "pending",
      },
    );
  }
  return retrieved;
}

export async function deleteR2Object(options: SignedR2RequestOptions): Promise<{
  bucket: string;
  key: string;
  sha256: string;
  size: number;
}> {
  return signedR2Request({ ...options, method: "DELETE" });
}

export async function prepareReservationWorktree(
  runGit: RunGitLike,
  ref: string,
): Promise<boolean> {
  try {
    await runGit(["rev-parse", "--verify", "HEAD"]);
  } catch {
    return false;
  }
  await runGit(["reset", "--mixed", "HEAD"]);
  try {
    await runGit(["fetch", "--prune", "origin", ref]);
  } catch {
    // Preserve the existing remote handling in the caller; fetch failures
    // must not hide the R2 object or create a duplicate on push retry.
  }
  return true;
}

export async function rejectRemoteReservationReplayOnRoot({
  ref,
  runGit,
  remoteCommit,
}: {
  ref: string;
  runGit: RunGitLike;
  remoteCommit?: string;
}): Promise<void> {
  const headLine = await runGit(["rev-list", "--parents", "-n", "1", "HEAD"]);
  if (headLine.trim().split(/\s+/).length > 1) return;

  const remoteRef = remoteCommit ?? `origin/${ref}`;
  const registryPaths = (
    await runGit([
      "ls-tree",
      "-r",
      "--name-only",
      remoteRef,
      "--",
      GAME_STATE_RESERVATIONS_PATH,
    ])
  ).trim();
  if (!registryPaths) return;

  const raw = await runGit([
    "show",
    `${remoteRef}:${GAME_STATE_RESERVATIONS_PATH}`,
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as { reservations?: unknown }).reservations)
  ) {
    throw new Error(
      "remote automation-state reservation registry is malformed; refusing orphan replay",
    );
  }
  const reservations = (parsed as { reservations: unknown[] }).reservations;
  if (reservations.length > 0) {
    throw new Error(
      `remote automation-state contains ${reservations.length} reservation(s); refusing orphan registry replay before R2 upload`,
    );
  }
}

export async function persistPreservedR2Reservation({
  indexPath,
  r2Bucket,
  r2Key,
  sha256,
  size,
  capturedAt,
  uploader,
  note,
  sourceUrl,
  filenameOriginal,
  contentType,
  guildId,
  channelId,
  discordMessageId,
  ref,
  runGit,
  reconcileAutomationStateImpl,
  readFileImpl,
  writeFileImpl,
  renameImpl,
  runArtifactHygieneImpl = defaultRunArtifactHygiene,
}: {
  indexPath: string;
  r2Bucket: string;
  r2Key: string;
  sha256: string;
  size: number;
  capturedAt: string;
  uploader: string;
  note: string;
  sourceUrl: string;
  filenameOriginal: string;
  contentType: string;
  guildId?: string;
  channelId?: string;
  discordMessageId?: string;
  ref: string;
  runGit: RunGitLike;
  reconcileAutomationStateImpl: ReconcileAutomationStateLike;
  readFileImpl: ReadFileLike;
  writeFileImpl: WriteFileLike;
  renameImpl: RenameLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
}): Promise<string> {
  const hasHead = await prepareReservationWorktree(runGit, ref);
  if (hasHead && runGit === defaultRunGit) {
    await reconcileAutomationStateImpl({
      stateDir: process.cwd(),
      ref,
      relativePaths: [indexPath, GAME_STATE_RESERVATIONS_PATH],
    });
  }

  const existingIndex = await readDailyIndex(indexPath, readFileImpl);
  const indexEntry: DailyIndexEntry = {
    filename: r2Key.split("/").at(-1) || "upload.bin",
    captured_at: capturedAt,
    uploader,
    note: redactArtifactText(note),
    size_bytes: size,
    status: "verification-preserved",
    r2_bucket: r2Bucket,
    r2_key: r2Key,
    sha256,
    verification: "preserved",
    reconciliation: "required",
    source_url: "link omitted in reservation",
    filename_original: sanitizeFilename(filenameOriginal),
    content_type: contentType,
    guild_id: guildId ?? null,
    channel_id: channelId ?? null,
    discord_message_id: discordMessageId ?? null,
  };
  const filteredIndex = {
    files: existingIndex.files.filter(
      (file) => file.filename !== indexEntry.filename,
    ),
  };
  const reservationIndex = appendDailyIndexEntry(filteredIndex, indexEntry);
  await writeDailyJsonAtomic(indexPath, reservationIndex, writeFileImpl, renameImpl);

  const reservations = await readPreservedReservations(readFileImpl);
  const registryEntry = {
    r2_bucket: r2Bucket,
    r2_key: r2Key,
    sha256,
    size_bytes: size,
    status: "verification-preserved",
    verification: "preserved",
    reconciliation: "required",
    captured_at: capturedAt,
    index_path: indexPath,
  };
  // lgtm[js/http-to-file-access] - Explicitly validated, reconciliation-gated game-state metadata.
  await writeDailyJsonAtomic(
    GAME_STATE_RESERVATIONS_PATH,
    {
      version: 1,
      reservations: [...reservations.filter((entry) => entry.r2_key !== r2Key), registryEntry],
    },
    writeFileImpl,
    renameImpl,
  );

  await runGit(["config", "user.email", "actions@github.com"]);
  await runGit(["config", "user.name", "github-actions[bot]"]);
  await runGit(["add", "--", indexPath]);
  await runGit(["add", "--", GAME_STATE_RESERVATIONS_PATH]);
  await runArtifactHygieneImpl();

  await runGit(["commit", "--no-verify", "-F", "-"], {
    stdin: [
      "data(game-state): preserve R2 upload for reconciliation",
      "",
      `Index: ${indexPath}`,
      `R2: ${r2Bucket}/${r2Key}`,
      `SHA-256: ${sha256}`,
      "Status: verification-preserved",
      "Reconciliation: required",
      `Source: ${sourceUrl}`,
    ].join("\n") + "\n",
  });

  try {
    await publishAutomationStateCommit({
      stateDir: process.cwd(),
      ref,
      relativePaths: [indexPath, GAME_STATE_RESERVATIONS_PATH],
      runGit,
      reconcileAutomationStateImpl,
    });
    return (await runGit(["rev-parse", "HEAD"])).trim();
  } catch (pushError: unknown) {
    if (
      pushError instanceof AutomationStatePublicationError &&
      pushError.publicationUncertain
    ) {
      throw new R2VerificationFailureError(
        `R2 reconciliation reservation publication uncertain: ${errorText(pushError, "confirmation failed", 500)}; object location: ${r2Bucket}/${r2Key}; index: ${indexPath}`,
        {
          preserveObject: true,
          recoveryLocation: `${r2Bucket}/${r2Key}`,
          cleanupOutcome: "not attempted",
          cause: pushError,
        },
      );
    }
    const message = errorText(pushError, "push failed", 500);
    throw new R2VerificationFailureError(
      `R2 reconciliation reservation publication failed; object location: ${r2Bucket}/${r2Key}; index: ${indexPath}; push error: ${message}`,
      {
        preserveObject: true,
        recoveryLocation: `${r2Bucket}/${r2Key}`,
        cleanupOutcome: "not attempted",
        cause: pushError,
      },
    );
  }
  throw new R2VerificationFailureError(
    `R2 reconciliation reservation publication could not be confirmed; object location: ${r2Bucket}/${r2Key}; index: ${indexPath}`,
    {
      preserveObject: true,
      recoveryLocation: `${r2Bucket}/${r2Key}`,
      cleanupOutcome: "not attempted",
    },
  );
}

export async function persistPrePutReservation({
  r2Bucket,
  r2Key,
  sha256,
  size,
  capturedAt,
  uploader,
  note,
  sourceUrl,
  filenameOriginal,
  contentType,
  guildId,
  channelId,
  discordMessageId,
  ref,
  runGit,
  readFileImpl,
  writeFileImpl,
  renameImpl,
  runArtifactHygieneImpl = defaultRunArtifactHygiene,
  reconcileAutomationStateImpl = reconcileAutomationStateAfterPushFailure,
}: {
  r2Bucket: string;
  r2Key: string;
  sha256: string;
  size: number;
  capturedAt: string;
  uploader: string;
  note: string;
  sourceUrl: string;
  filenameOriginal: string;
  contentType: string;
  guildId?: string;
  channelId?: string;
  discordMessageId?: string;
  ref: string;
  runGit: RunGitLike;
  readFileImpl: ReadFileLike;
  writeFileImpl: WriteFileLike;
  renameImpl: RenameLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
}): Promise<string> {
  await prepareReservationWorktree(runGit, ref);
  const existing = await readPreservedReservations(readFileImpl);
  const entry = {
    r2_bucket: r2Bucket,
    r2_key: r2Key,
    sha256,
    size_bytes: size,
    captured_at: capturedAt,
    uploader,
    note,
    source_url: sourceUrl,
    filename_original: filenameOriginal,
    content_type: contentType,
    guild_id: guildId ?? null,
    channel_id: channelId ?? null,
    discord_message_id: discordMessageId ?? null,
    status: "upload-in-progress",
    reconciliation: "required",
  };
  await writeDailyJsonAtomic(
    GAME_STATE_RESERVATIONS_PATH,
    {
      version: 1,
      reservations: [...existing.filter((item) => item.r2_key !== r2Key), entry],
    },
    writeFileImpl,
    renameImpl,
  );

  await runGit(["config", "user.email", "actions@github.com"]);
  await runGit(["config", "user.name", "github-actions[bot]"]);
  await runGit(["add", "--", GAME_STATE_RESERVATIONS_PATH]);
  await runArtifactHygieneImpl();
  await runGit(["commit", "--no-verify", "-F", "-"], {
    stdin: [
      "data(game-state): reserve R2 upload",
      "",
      `R2: ${r2Bucket}/${r2Key}`,
      `SHA-256: ${sha256}`,
      "Status: upload-in-progress",
      "Reconciliation: required",
      `Source: ${sourceUrl}`,
    ].join("\n") + "\n",
  });

  try {
    await publishAutomationStateCommit({
      stateDir: process.cwd(),
      ref,
      relativePaths: [GAME_STATE_RESERVATIONS_PATH],
      runGit,
      reconcileAutomationStateImpl,
      validateRemoteStateImpl: ({ remoteCommit: reconciledRemoteCommit }) =>
        rejectRemoteReservationReplayOnRoot({
          ref,
          runGit,
          remoteCommit: reconciledRemoteCommit,
        }),
    });
  } catch (pushError: unknown) {
    const outcome =
      pushError instanceof AutomationStatePublicationError && pushError.publicationUncertain
        ? "uncertain"
        : "failed";
    throw new R2VerificationFailureError(
      `R2 pre-upload reservation publication ${outcome}: ${errorText(pushError, "publication failed", 500)}; object location: ${r2Bucket}/${r2Key}; registry: ${GAME_STATE_RESERVATIONS_PATH}; no PUT attempted`,
      {
        preserveObject: true,
        recoveryLocation: `${r2Bucket}/${r2Key}`,
        cleanupOutcome: "not attempted",
        cause: pushError,
      },
    );
  }
  return (await runGit(["rev-parse", "HEAD"])).trim();
}

export async function clearPostOutcomeReservation({
  r2Key,
  ref,
  runGit,
  readFileImpl,
  writeFileImpl,
  renameImpl,
  runArtifactHygieneImpl = defaultRunArtifactHygiene,
  reconcileAutomationStateImpl = reconcileAutomationStateAfterPushFailure,
}: {
  r2Key: string;
  ref: string;
  runGit: RunGitLike;
  readFileImpl: ReadFileLike;
  writeFileImpl: WriteFileLike;
  renameImpl: RenameLike;
  runArtifactHygieneImpl?: RunArtifactHygieneLike;
  reconcileAutomationStateImpl?: ReconcileAutomationStateLike;
}): Promise<string> {
  await prepareReservationWorktree(runGit, ref);
  const existing = await readPreservedReservations(readFileImpl);
  const matchingReservation = existing.find((entry) => entry.r2_key === r2Key);
  const date = r2Key.split("/")[0] || "unknown";
  const indexPath = `${GAME_STATE_BASE_DIR}/${date}/_index.json`;
  let matchingPreservedIndex = false;
  let indexChanged = false;
  try {
    const existingIndex = await readDailyIndex(indexPath, readFileImpl);
    matchingPreservedIndex = existingIndex.files.some(
      (entry) => entry.r2_key === r2Key && entry.status === "verification-preserved",
    );
  } catch (error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  if (!matchingReservation && !matchingPreservedIndex) {
    try {
      return (await runGit(["rev-parse", "HEAD"])).trim();
    } catch {
      return "unborn";
    }
  }
  const filtered = existing.filter((entry) => entry.r2_key !== r2Key);
  try {
    const existingIndex = await readDailyIndex(indexPath, readFileImpl);
    const changedFiles: PersistedDailyIndexEntry[] = [];
    for (const entry of existingIndex.files) {
      if (entry.r2_key !== r2Key) {
        changedFiles.push(entry);
        continue;
      }
      if (entry.status === "verification-preserved") {
        indexChanged = true;
        changedFiles.push({
          ...entry,
          status: "captured",
          reconciliation: "satisfied",
          verification: "retrieved-byte-match",
          verified_sha256:
            typeof matchingReservation?.sha256 === "string"
              ? matchingReservation.sha256
              : typeof entry.sha256 === "string"
                ? entry.sha256
                : undefined,
        });
      }
    }
    if (indexChanged) {
      await writeDailyJsonAtomic(
        indexPath,
        { files: changedFiles },
        writeFileImpl,
        renameImpl,
      );
    }
  } catch (error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  await writeDailyJsonAtomic(
    GAME_STATE_RESERVATIONS_PATH,
    { version: 1, reservations: filtered },
    writeFileImpl,
    renameImpl,
  );
  await runGit(["config", "user.email", "actions@github.com"]);
  await runGit(["config", "user.name", "github-actions[bot]"]);
  await runGit(["add", "--", GAME_STATE_RESERVATIONS_PATH]);
  if (indexChanged) {
    await runGit(["add", "--", indexPath]);
  }
  await runArtifactHygieneImpl();
  await runGit(["commit", "--no-verify", "-F", "-"], {
    stdin: [
      "data(game-state): clear R2 outcome reservation",
      "",
      `R2 key: ${r2Key}`,
      "Status: reconciled",
    ].join("\n") + "\n",
  });
  await publishAutomationStateCommit({
    stateDir: process.cwd(),
    ref,
    relativePaths: [
      GAME_STATE_RESERVATIONS_PATH,
      ...(indexChanged ? [indexPath] : []),
    ],
    runGit,
    reconcileAutomationStateImpl,
  });
  return (await runGit(["rev-parse", "HEAD"])).trim();
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function getSignatureKey(
  secretAccessKey: string,
  dateStamp: string,
  regionName: string,
  serviceName: string,
): Buffer {
  const kDate = createHmac("sha256", `AWS4${secretAccessKey}`).update(dateStamp).digest();
  const kRegion = createHmac("sha256", kDate).update(regionName).digest();
  const kService = createHmac("sha256", kRegion).update(serviceName).digest();
  return createHmac("sha256", kService).update("aws4_request").digest();
}

async function handleGameStateCommand({
  payload,
  repo,
  ref,
  serverUrl,
  r2Config,
  fetchImpl = fetch,
  runGit = defaultRunGit,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  renameImpl = rename,
  nowFn = () => new Date(),
  reconcileAutomationStateImpl = reconcileAutomationStateAfterPushFailure,
  runArtifactHygieneImpl = defaultRunArtifactHygiene,
  persistPrePutReservationImpl = persistPrePutReservation,
  clearPostOutcomeReservationImpl = clearPostOutcomeReservation,
}: HandleGameStateOptions): Promise<{
  responseText: string;
  outFile: string;
  fileUrl: string;
}> {
  validateGameStatePayload(payload);
  if (!r2Config) {
    throw new Error("R2 config is required for game-state uploads");
  }

  const attachment = payload.attachment as DiscordAttachment;
  const now = nowFn();
  const capturedAtUtc = now.toISOString();
  const today = capturedAtUtc.slice(0, 10);
  const hhmmss = capturedAtUtc.slice(11, 19).replace(/:/g, "");
  const ms = capturedAtUtc.slice(20, 23);

  const cleanName = sanitizeFilename(attachment.filename);
  const outDir = `${GAME_STATE_BASE_DIR}/${today}`;
  const outFile = `${outDir}/${hhmmss}${ms}-${cleanName}`;

  const baseDirAbs = path.resolve(GAME_STATE_BASE_DIR);
  const outFileAbs = path.resolve(outFile);
  if (!(outFileAbs === baseDirAbs || outFileAbs.startsWith(`${baseDirAbs}${path.sep}`))) {
    throw new Error("resolved output path escapes data/discord/game-state");
  }

  const safeUploader = sanitizeLine(payload.uploader || payload.member || "unknown", "unknown");
  const safeNote = sanitizeLine(payload.note, "no note");
  const handleCandidate = sanitizeLine(
    payload.uploader_handle || payload.member_handle || payload.member || "unknown",
    "unknown",
  );
  const reservedDiscordHandle =
    /discord[_-]?bot[_-]?token/i.test(handleCandidate) ||
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(handleCandidate);
  const safeUploaderHandle = reservedDiscordHandle ? safeUploader : handleCandidate;
  const r2Key = `${today}/${path.basename(outFile)}`;
  const lineagePath = `${outFile}.lineage.json`;
  const indexPath = `${outDir}/_index.json`;
  const manifestPath = `${outDir}/manifest.json`;
  const preservedReservations = await readPreservedReservations(readFileImpl);
  if (preservedReservations.length > 0) {
    const locations = preservedReservations
      .map((reservation) => typeof reservation.r2_key === "string" ? String(reservation.r2_key) : "unknown")
      .slice(0, 5)
      .join(", ");
    throw new R2VerificationFailureError(
      `R2 reconciliation required before another capture; preserved uploads: ${locations}; reconcile or remove each reservation at ${GAME_STATE_RESERVATIONS_PATH} and its daily index`,
      {
        preserveObject: true,
        cleanupOutcome: "not attempted",
        recoveryLocation: locations,
      },
    );
  }
  const indexEntry: DailyIndexEntry = {
    filename: path.basename(outFile),
    captured_at: capturedAtUtc,
    uploader: safeUploaderHandle,
    note: safeNote,
    size_bytes: Number(attachment.size),
  };
  const initialIndex = await readDailyIndex(indexPath, readFileImpl);
  assertDailyIndexHasNoPreservedReservations(indexPath, initialIndex);
  appendDailyIndexEntry(
    { files: [...initialIndex.files] },
    indexEntry,
  );
  await readDailyManifest(manifestPath, readFileImpl, r2Config.bucket);
  const sourceUrl =
    typeof payload.jumplink === "string" && payload.jumplink.length > 0
      ? payload.jumplink
      : `https://discord.com/channels/${payload.guild_id || "@me"}/${payload.channel_id || "unknown"}/${payload.discord_message_id || "..."}`;

  await mkdirImpl(outDir, { recursive: true });
  const { buffer, responseContentType } = await downloadDiscordAttachment({ attachment, fetchImpl });
  const contentType =
    typeof attachment.content_type === "string" && attachment.content_type.length > 0
      ? attachment.content_type
      : responseContentType;
  const uploadSha256 = sha256Hex(buffer);
  let preUploadReservationPublished = false;
  if (
    runGit === defaultRunGit ||
    persistPrePutReservationImpl !== persistPrePutReservation
  ) {
    await persistPrePutReservationImpl({
      r2Bucket: r2Config.bucket,
      r2Key,
      sha256: uploadSha256,
      size: buffer.byteLength,
      capturedAt: capturedAtUtc,
      uploader: safeUploaderHandle,
      note: safeNote,
      sourceUrl,
      filenameOriginal: String(attachment.filename),
      contentType,
      guildId: payload.guild_id,
      channelId: payload.channel_id,
      discordMessageId: payload.discord_message_id,
      ref,
      runGit,
      readFileImpl,
      writeFileImpl,
      renameImpl,
      runArtifactHygieneImpl,
      reconcileAutomationStateImpl,
    });
    preUploadReservationPublished = true;
  }
  let indexDoc: ReturnType<typeof appendDailyIndexEntry>;
  let manifestDoc: Awaited<ReturnType<typeof readDailyManifest>>;
  try {
    const refreshedIndex = await readDailyIndex(indexPath, readFileImpl);
    assertDailyIndexHasNoPreservedReservations(indexPath, refreshedIndex);
    indexDoc = appendDailyIndexEntry(
      { files: [...refreshedIndex.files] },
      indexEntry,
    );
    manifestDoc = await readDailyManifest(
      manifestPath,
      readFileImpl,
      r2Config.bucket,
    );
  } catch (validationError: unknown) {
    if (!preUploadReservationPublished) throw validationError;
    try {
      await clearPostOutcomeReservationImpl({
        r2Key,
        ref,
        runGit,
        readFileImpl,
        writeFileImpl,
        renameImpl,
        runArtifactHygieneImpl,
        reconcileAutomationStateImpl,
      });
    } catch (cleanupError: unknown) {
      throw new R2VerificationFailureError(
        `R2 pre-upload validation failed: ${errorText(validationError, "invalid refreshed state", 240)}; reservation cleanup failed: ${errorText(cleanupError, "cleanup failed", 240)}; no PUT attempted`,
        {
          cleanupOutcome: "failed",
          cause: new AggregateError([validationError, cleanupError]),
        },
      );
    }
    throw new R2VerificationFailureError(
      `R2 pre-upload validation failed: ${errorText(validationError, "invalid refreshed state", 240)}; reservation cleanup completed; no PUT attempted`,
      {
        cleanupOutcome: "succeeded",
        cause: validationError,
      },
    );
  }
  let upload: { bucket: string; key: string; sha256: string; size: number };
  try {
    upload = await uploadR2Object({
      config: r2Config,
      key: r2Key,
      buffer,
      contentType,
      fetchImpl: fetchImpl as SignedR2FetchImpl,
      now,
    });
  } catch (uploadError: unknown) {
    if (preUploadReservationPublished) {
      const uploadMessage = uploadError instanceof Error ? uploadError.message : String(uploadError);
      if (!/outcome uncertain|possible object at/i.test(uploadMessage)) {
        try {
          await clearPostOutcomeReservationImpl({
            r2Key,
            ref,
            runGit,
            readFileImpl,
            writeFileImpl,
            renameImpl,
            runArtifactHygieneImpl,
            reconcileAutomationStateImpl,
          });
        } catch (cleanupError: unknown) {
          throw new R2VerificationFailureError(
            `R2 upload failed for target ${r2Config.bucket}/${r2Key}; reservation cleanup failed: ${errorText(cleanupError, "cleanup failed", 240)}; reconciliation required; upload error: ${errorText(uploadError, "upload failed", 240)}`,
            {
              recoveryLocation: `${r2Config.bucket}/${r2Key}`,
              cleanupOutcome: "failed",
              cause: new AggregateError([uploadError, cleanupError]),
            },
          );
        }
      }
    }
    throw uploadError;
  }
  let verified: { bucket: string; key: string; sha256: string; size: number };
  try {
    verified = await verifyR2Object({
      config: r2Config,
      key: r2Key,
      expectedSha256: upload.sha256,
      expectedSize: upload.size,
      fetchImpl: fetchImpl as SignedR2FetchImpl,
      now,
    });
  } catch (error: unknown) {
    if (error instanceof R2VerificationFailureError && error.preserveObject) {
      let reservationCommit: string;
      try {
        reservationCommit = await persistPreservedR2Reservation({
          indexPath,
          r2Bucket: r2Config.bucket,
          r2Key,
          sha256: upload.sha256,
          size: upload.size,
          capturedAt: capturedAtUtc,
          uploader: safeUploaderHandle,
          note: safeNote,
          sourceUrl,
          filenameOriginal: String(attachment.filename),
          contentType,
          guildId: payload.guild_id,
          channelId: payload.channel_id,
          discordMessageId: payload.discord_message_id,
          ref,
          runGit,
          reconcileAutomationStateImpl,
          readFileImpl,
          writeFileImpl,
          renameImpl,
          runArtifactHygieneImpl,
        });
      } catch (reservationError: unknown) {
        if (
          reservationError instanceof R2VerificationFailureError &&
          reservationError.preserveObject
        ) {
          throw combineReservationPublicationError(
            error,
            reservationError,
            r2Config.bucket,
            r2Key,
            "not attempted",
          );
        }
        const reservationFailure =
          reservationError instanceof Error
            ? reservationError.message
            : String(reservationError);
        throw new R2VerificationFailureError(
          `R2 recovery: possibly remaining at ${r2Config.bucket}/${r2Key}; recovery reservation publication failed: ${errorText(reservationFailure, "unknown", 240)}; reconciliation required; save/push error: ${errorText(error, "unknown", 240)}`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "not attempted",
            cause: new AggregateError([error, reservationError]),
          },
        );
      }
      throw new R2VerificationFailureError(
        `${error.message}; recovery reservation: ${indexPath} @ ${reservationCommit}; reconciliation required before another capture`,
        {
          preserveObject: true,
          recoveryLocation: `${r2Config.bucket}/${r2Key}`,
          cleanupOutcome: "not attempted",
          cause: error,
        },
      );
    }
    const verificationFailure = errorTextWithoutCleanupDirective(error, "unknown", 240);
    try {
      await deleteR2Object({
        config: r2Config,
        key: r2Key,
        fetchImpl: fetchImpl as SignedR2FetchImpl,
        now: nowFn(),
      });
    } catch (cleanupError: unknown) {
      const cleanupFailure =
        errorText(cleanupError, "unknown", 240);
      try {
        await persistPreservedR2Reservation({
          indexPath,
          r2Bucket: r2Config.bucket,
          r2Key,
          sha256: upload.sha256,
          size: upload.size,
          capturedAt: capturedAtUtc,
          uploader: safeUploaderHandle,
          note: safeNote,
          sourceUrl,
          filenameOriginal: String(attachment.filename),
          contentType,
          guildId: payload.guild_id,
          channelId: payload.channel_id,
          discordMessageId: payload.discord_message_id,
          ref,
          runGit,
          reconcileAutomationStateImpl,
          readFileImpl,
          writeFileImpl,
          renameImpl,
          runArtifactHygieneImpl,
        });
      } catch (reservationError: unknown) {
        if (
          reservationError instanceof R2VerificationFailureError &&
          reservationError.preserveObject
        ) {
          throw combineReservationPublicationError(
            error,
            reservationError,
            r2Config.bucket,
            r2Key,
            "failed",
          );
        }
        const reservationFailure =
          reservationError instanceof Error
            ? reservationError.message
            : String(reservationError);
        throw new R2VerificationFailureError(
          `R2 recovery: possibly remaining at ${r2Config.bucket}/${r2Key}; cleanup status: failed (${errorText(cleanupFailure, "unknown", 240)}); recovery reservation publication failed: ${errorText(reservationFailure, "unknown", 240)}; reconciliation required; verification/save error: ${errorText(verificationFailure, "unknown", 240)}`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "failed",
            cause: new AggregateError([error, cleanupError, reservationError]),
          },
        );
      }
      throw new R2VerificationFailureError(
        `${verificationFailure}; cleanup failed: ${cleanupFailure}; recovery reservation: ${indexPath}; reconciliation required before another capture`,
        {
          preserveObject: true,
          recoveryLocation: `${r2Config.bucket}/${r2Key}`,
          cleanupOutcome: "failed",
          cause: new AggregateError([error, cleanupError]),
        },
      );
    }
    if (preUploadReservationPublished) {
      try {
        await clearPostOutcomeReservationImpl({
          r2Key,
          ref,
          runGit,
          readFileImpl,
          writeFileImpl,
          renameImpl,
          runArtifactHygieneImpl,
          reconcileAutomationStateImpl,
        });
      } catch (reservationError: unknown) {
        throw new R2VerificationFailureError(
          `R2 recovery: object location ${r2Config.bucket}/${r2Key}; cleanup status: succeeded; reservation cleanup failed: ${errorText(reservationError, "cleanup failed", 240)}; reconciliation required; verification error: ${verificationFailure}`,
          {
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "succeeded",
            cause: new AggregateError([error, reservationError]),
          },
        );
      }
    }
    throw new R2VerificationFailureError(
      `R2 recovery: object location ${r2Config.bucket}/${r2Key}; cleanup status: succeeded; reconciliation: complete; verification error: ${verificationFailure}`,
      {
        recoveryLocation: `${r2Config.bucket}/${r2Key}`,
        cleanupOutcome: "succeeded",
      },
    );
  }

  const lineage = {
    discord_message_id: payload.discord_message_id ?? null,
    channel_id: payload.channel_id ?? null,
    guild_id: payload.guild_id ?? null,
    uploader: safeUploader,
    uploader_handle: safeUploaderHandle,
    captured_at_utc: capturedAtUtc,
    note: safeNote,
    source_url: sourceUrl,
    content_type: contentType,
    size_bytes: Number(attachment.size),
    sha256: upload.sha256,
    r2_bucket: upload.bucket,
    r2_key: upload.key,
    filename_original: String(attachment.filename),
    filename_stored: cleanName,
    verification: "retrieved-byte-match",
    verified_sha256: verified.sha256,
    verified_size_bytes: verified.size,
  };

  let commitPushed = false;
  let publicationUncertain = false;
  try {
    // codeql[js/http-to-file-access] - The path and every persisted field are validated and sanitized before this intended metadata write.
    await writeFileImpl(lineagePath, `${JSON.stringify(lineage, null, 2)}\n`, "utf8");
    await writeDailyJsonAtomic(indexPath, indexDoc, writeFileImpl, renameImpl);
    manifestDoc.files.push({
      filename: path.basename(outFile),
      r2_bucket: upload.bucket,
      r2_key: upload.key,
      sha256: upload.sha256,
      size_bytes: upload.size,
      content_type: contentType,
      captured_at: capturedAtUtc,
      uploader: safeUploaderHandle,
      note: safeNote,
      access: "signed-url-required",
      retention: "owner-decision-pending",
      verification: "retrieved-byte-match",
      verified_sha256: verified.sha256,
      verified_size_bytes: verified.size,
    });
    await writeDailyJsonAtomic(manifestPath, manifestDoc, writeFileImpl, renameImpl);

    await runGit(["config", "user.email", "actions@github.com"]);
    await runGit(["config", "user.name", "github-actions[bot]"]);
    await runGit(["add", "--", lineagePath]);
    await runGit(["add", "--", indexPath]);
    await runGit(["add", "--", manifestPath]);
    await runArtifactHygieneImpl();

    const commitMessage = [
      `data(game-state): ${safeNote || "no note"}`,
      "",
      `Manifest: ${manifestPath}`,
      `R2: ${upload.bucket}/${upload.key}`,
      `Uploader: ${safeUploaderHandle}`,
      `Source: ${sourceUrl}`,
    ].join("\n");
    await runGit(["commit", "--no-verify", "-F", "-"], { stdin: `${commitMessage}\n` });

    try {
      await publishAutomationStateCommit({
        stateDir: process.cwd(),
        ref,
        relativePaths: [lineagePath, indexPath, manifestPath],
        runGit,
        reconcileAutomationStateImpl,
      });
    } catch (pushError: unknown) {
      if (
        pushError instanceof AutomationStatePublicationError &&
        pushError.publicationUncertain
      ) {
        publicationUncertain = true;
        throw new R2VerificationFailureError(
          `R2 recovery: ${errorText(pushError, "confirmation failed", 240)}; preserved R2 object ${upload.bucket}/${upload.key}; publication status: uncertain; cleanup: not attempted; reconciliation required`,
          {
            preserveObject: true,
            recoveryLocation: `${upload.bucket}/${upload.key}`,
            cleanupOutcome: "not attempted",
            cause: pushError,
          },
        );
      }
      throw pushError;
    }
    commitPushed = true;
    if (preUploadReservationPublished) {
      try {
        await clearPostOutcomeReservationImpl({
          r2Key,
          ref,
          runGit,
          readFileImpl,
          writeFileImpl,
          renameImpl,
          runArtifactHygieneImpl,
          reconcileAutomationStateImpl,
        });
      } catch (reservationError: unknown) {
        throw new R2VerificationFailureError(
          `R2 capture published at ${r2Config.bucket}/${r2Key}, but reservation cleanup failed: ${errorText(reservationError, "cleanup failed", 240)}; reconciliation required; manifest: ${manifestPath}`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "not attempted",
            cause: reservationError,
          },
        );
      }
    }
  } catch (error: unknown) {
    if (
      error instanceof R2VerificationFailureError &&
      error.preserveObject &&
      !publicationUncertain
    ) {
      throw error;
    }
    if (
      error instanceof Error &&
      /R2 verification failed/.test(error.message) &&
      !/status 404/.test(error.message)
    ) {
      throw error;
    }
    if (publicationUncertain) {
      let reservationCommit: string;
      try {
        reservationCommit = await persistPreservedR2Reservation({
          indexPath,
          r2Bucket: r2Config.bucket,
          r2Key,
          sha256: upload.sha256,
          size: upload.size,
          capturedAt: capturedAtUtc,
          uploader: safeUploaderHandle,
          note: safeNote,
          sourceUrl,
          filenameOriginal: String(attachment.filename),
          contentType,
          guildId: payload.guild_id,
          channelId: payload.channel_id,
          discordMessageId: payload.discord_message_id,
          ref,
          runGit,
          reconcileAutomationStateImpl,
          readFileImpl,
          writeFileImpl,
          renameImpl,
          runArtifactHygieneImpl,
        });
      } catch (reservationError: unknown) {
        if (
          reservationError instanceof R2VerificationFailureError &&
          reservationError.preserveObject
        ) {
          throw combineReservationPublicationError(
            error,
            reservationError,
            r2Config.bucket,
            r2Key,
            "not attempted",
          );
        }
        const reservationFailure =
          reservationError instanceof Error
            ? reservationError.message
            : String(reservationError);
        throw new R2VerificationFailureError(
          `R2 recovery: preserved R2 object ${r2Config.bucket}/${r2Key}; publication status: uncertain; cleanup: not attempted; recovery reservation publication failed: ${errorText(reservationFailure, "unknown", 240)}; reconciliation required; save/push error: ${errorText(error, "unknown", 240)}`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "not attempted",
            cause: new AggregateError([error, reservationError]),
          },
        );
      }
      throw new R2VerificationFailureError(
        `R2 recovery: preserved R2 object ${r2Config.bucket}/${r2Key}; publication status: uncertain; cleanup: not attempted; recovery reservation published: ${indexPath} @ ${reservationCommit}; reconciliation required; save/push error: ${errorText(error, "unknown", 240)}`,
        {
          preserveObject: true,
          recoveryLocation: `${r2Config.bucket}/${r2Key}`,
          cleanupOutcome: "not attempted",
          cause: error,
        },
      );
    }
    if (!commitPushed && !publicationUncertain) {
      if (
        error instanceof Error &&
        /body stream lost/.test(error.message)
      ) {
        throw new R2VerificationFailureError(
          `R2 verification failed: retrieved object body could not be read; object location: ${r2Config.bucket}/${r2Key}; cleanup: not attempted`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "not attempted",
            cause: error,
          },
        );
      }
      if (
        error instanceof R2VerificationFailureError ||
        (error instanceof Error && /R2 verification failed/.test(error.message))
      ) {
        throw error;
      }
      if (
        (error instanceof R2VerificationFailureError && error.preserveObject) ||
        (
          error instanceof Error &&
          /R2 verification failed/.test(error.message) &&
          !/status 404/.test(error.message)
        )
      ) {
        throw error;
      }
      try {
        await deleteR2Object({
          config: r2Config,
          key: r2Key,
          fetchImpl: fetchImpl as SignedR2FetchImpl,
          now: nowFn(),
        });
      } catch (cleanupError: unknown) {
        const failure = error instanceof Error ? error.message : String(error);
        const cleanupFailure =
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        try {
          await persistPreservedR2Reservation({
            indexPath,
            r2Bucket: r2Config.bucket,
            r2Key,
            sha256: upload.sha256,
            size: upload.size,
            capturedAt: capturedAtUtc,
            uploader: safeUploaderHandle,
            note: safeNote,
            sourceUrl,
            filenameOriginal: String(attachment.filename),
            contentType,
            guildId: payload.guild_id,
            channelId: payload.channel_id,
            discordMessageId: payload.discord_message_id,
            ref,
            runGit,
            reconcileAutomationStateImpl,
            readFileImpl,
            writeFileImpl,
            renameImpl,
            runArtifactHygieneImpl,
          });
        } catch (reservationError: unknown) {
          if (
            reservationError instanceof R2VerificationFailureError &&
            reservationError.preserveObject
          ) {
            throw combineReservationPublicationError(
              error,
              reservationError,
              r2Config.bucket,
              r2Key,
              "failed",
            );
          }
          const reservationFailure =
            reservationError instanceof Error
              ? reservationError.message
              : String(reservationError);
          throw new R2VerificationFailureError(
            `R2 recovery: possibly remaining at ${r2Config.bucket}/${r2Key}; cleanup status: failed (${errorText(cleanupFailure, "unknown", 240)}); reservation publication failed: ${errorText(reservationFailure, "unknown", 240)}; reconciliation required; save failed (${errorText(failure, "unknown", 240)})`,
            {
              preserveObject: true,
              recoveryLocation: `${r2Config.bucket}/${r2Key}`,
              cleanupOutcome: "failed",
              cause: new AggregateError([error, cleanupError, reservationError]),
            },
          );
        }
        throw new R2VerificationFailureError(
          `R2 recovery: possibly remaining at ${r2Config.bucket}/${r2Key}; cleanup status: failed (${errorText(cleanupFailure, "unknown", 240)}); recovery reservation publication succeeded; reconciliation required; save failed (${errorText(failure, "unknown", 240)})`,
          {
            preserveObject: true,
            recoveryLocation: `${r2Config.bucket}/${r2Key}`,
            cleanupOutcome: "failed",
            cause: new AggregateError([error, cleanupError]),
          },
        );
      }
      throw new R2VerificationFailureError(
        `R2 recovery: object location ${r2Config.bucket}/${r2Key}; cleanup status: succeeded; reconciliation required; save failed: ${errorText(error, "unknown", 240)}`,
        {
          recoveryLocation: `${r2Config.bucket}/${r2Key}`,
          cleanupOutcome: "succeeded",
        },
      );
    }
    throw error;
  }

  const sha = (await runGit(["rev-parse", "HEAD"])).trim();
  const manifestUrl = `${serverUrl}/${repo}/blob/${sha}/${manifestPath}`;

  return {
    responseText: `📁 Saved ${manifestUrl} (R2 key: ${upload.key})`,
    outFile: manifestPath,
    fileUrl: manifestUrl,
  };
}

export async function resolveResponseText({
  payload,
  repo,
  workflowRef,
  stateRef,
  serverUrl,
  historyPath,
  r2Config,
  runGh,
  runGit,
  readFileImpl = readFile,
  writeFileImpl,
  mkdirImpl,
  renameImpl,
  rmImpl,
  fetchImpl,
  nowFn,
  reconcileAutomationStateImpl,
  runArtifactHygieneImpl,
  persistPrePutReservationImpl,
  clearPostOutcomeReservationImpl,
}: ResolveResponseTextOptions): Promise<string> {
  const command = payload.command;

  if (command === "redeem-status") {
    const history = await readFileImpl(historyPath, "utf8");
    return formatRedeemStatus(history);
  }

  if (command === "trigger-redeem") {
    const { runId, runUrl } = await triggerRedeemWorkflow({
      runGh,
      repo,
      ref: workflowRef,
      serverUrl,
      nowFn,
    });
    return `Redeem triggered — run ID ${runId}\n${runUrl}`;
  }

  if (command === "game-state") {
    const { responseText } = await handleGameStateCommand({
      payload,
      repo,
      ref: stateRef,
      serverUrl,
      r2Config,
      fetchImpl,
      runGit,
      readFileImpl,
      writeFileImpl,
      mkdirImpl,
      renameImpl,
      rmImpl,
      nowFn,
      reconcileAutomationStateImpl,
      runArtifactHygieneImpl,
      persistPrePutReservationImpl,
      clearPostOutcomeReservationImpl,
    });
    return responseText;
  }

  return `Unknown command: ${command}`;
}

export async function runCli({
  env = process.env,
  runGh = defaultRunGh,
  runGit = defaultRunGit,
  fetchImpl = fetch,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  renameImpl = rename,
  rmImpl = rm,
  nowFn = () => new Date(),
  reconcileAutomationStateImpl = reconcileAutomationStateAfterPushFailure,
  runArtifactHygieneImpl = defaultRunArtifactHygiene,
  persistPrePutReservationImpl = persistPrePutReservation,
  clearPostOutcomeReservationImpl = clearPostOutcomeReservation,
  stdout = process.stdout,
  stderr = process.stderr,
}: RunCliOptions = {}): Promise<number> {
  let payload: DiscordClientPayload | undefined;
  let completedResponseText: string | undefined;
  try {
    if (!env["DISCORD_BOT_TOKEN"]) {
      throw new Error("DISCORD_BOT_TOKEN env var not set");
    }
    if (!env["DISCORD_CLIENT_PAYLOAD"]) {
      throw new Error("DISCORD_CLIENT_PAYLOAD env var not set");
    }

    const rawPayload: unknown = JSON.parse(env["DISCORD_CLIENT_PAYLOAD"]);
    if (rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)) {
      payload = rawPayload as DiscordClientPayload;
    }
    validatePayload(rawPayload);
    payload = rawPayload as DiscordClientPayload;
    assertGuildAllowed(payload, parseAllowedGuildIds(env["ALLOWED_GUILD_IDS"]));

    const repo = env["GITHUB_REPOSITORY"];
    if (!repo) throw new Error("GITHUB_REPOSITORY env var not set");

    const workflowRef = env["GITHUB_REF_NAME"] || "main";
    const stateRef = env["STFC_STATE_BRANCH"] || "automation-state";
    const serverUrl = env["GITHUB_SERVER_URL"] || "https://github.com";
    const historyPath = env["REDEEM_HISTORY_PATH"] || "docs/redeem-history.md";
    const r2Config = payload.command === "game-state" ? r2ConfigFromEnv(env) : undefined;

    completedResponseText = await resolveResponseText({
      payload,
      repo,
      workflowRef,
      stateRef,
      serverUrl,
      historyPath,
      r2Config,
      runGh,
      runGit,
      fetchImpl,
      readFileImpl,
      writeFileImpl,
      mkdirImpl,
      renameImpl,
      rmImpl,
      nowFn,
      reconcileAutomationStateImpl,
      runArtifactHygieneImpl,
      persistPrePutReservationImpl,
      clearPostOutcomeReservationImpl,
    });

    await postDiscordFollowup({
      applicationId: payload.application_id,
      interactionToken: payload.interaction_token,
      content: completedResponseText,
      botToken: env["DISCORD_BOT_TOKEN"],
      fetchImpl,
      allowedMentions: { parse: [] },
    });

    stdout.write(`Handled command: ${payload.command}\n`);
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);

    if (
      payload &&
      env["DISCORD_BOT_TOKEN"] &&
      payload.application_id &&
      payload.interaction_token
    ) {
      try {
        const deliveryUnconfirmed = completedResponseText !== undefined;
        await postDiscordFollowup({
          applicationId: payload.application_id,
          interactionToken: payload.interaction_token,
          content: deliveryUnconfirmed
            ? `⚠️ Command completed, but Discord delivery is unconfirmed: ${sanitizeLine(
                message,
                "delivery failed",
                160,
              )}\nCheck Actions before retrying; the operation may have completed.\n${completedResponseText}`
            : `❌ ${sanitizeLine(
                message,
                "command failed",
                error instanceof R2UploadFailureError || error instanceof R2VerificationFailureError
                  ? 1800
                  : 120,
              )}`,
          botToken: env["DISCORD_BOT_TOKEN"],
          fetchImpl,
          allowedMentions: { parse: [] },
        });
      } catch {
        // best effort follow-up only
      }
    }

    return 1;
  }
}

async function defaultRunGh(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("gh", args, {
      env: process.env,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  } catch (error: unknown) {
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    const suffix = stderr.length > 0 ? `: ${stderr}` : "";
    throw new Error(`gh ${args.join(" ")} failed${suffix}`);
  }
}

async function defaultRunGit(args: string[], { stdin }: { stdin?: string } = {}): Promise<string> {
  return runCommand("git", args, { stdin });
}

async function defaultRunArtifactHygiene(): Promise<void> {
  await runCommand(process.execPath, [path.join(SCRIPT_DIR, "check-artifact-hygiene.ts"), "--staged"]);
}

function runCommand(
  command: string,
  args: string[],
  { stdin }: { stdin?: string } = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });

    child.on("error", (error: Error) => {
      reject(error);
    });

    child.on("close", (code: number | null) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        const suffix = stderr.trim() ? `: ${stderr.trim()}` : "";
        reject(Object.assign(new Error(`${command} ${args.join(" ")} failed${suffix}`), { code }));
      }
    });

    if (typeof stdin === "string") {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

const isMain =
  (process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false) ||
  Boolean(process.argv[1]?.endsWith("discord-handler.ts"));
if (isMain) {
  runCli().then((code) => process.exit(code));
}
