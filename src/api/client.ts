// Thin fetch wrapper. Owns timeouts, header construction, JSON parsing,
// zod validation, retries, and the typed-error taxonomy the orchestrator
// branches on. The Authorization header is set here and never rendered
// into any thrown error or log line — the redactor in lib/redact backs
// that up as a second line of defense.

import type { ZodType } from "zod";
import { redactString, redactValue } from "../lib/redact.ts";
import {
  AuthMeResponseSchema,
  ClaimResponseSchema,
  GiftsResponseSchema,
  RedeemResponseSchema,
  type GiftsResponse,
  type RedeemResponse,
} from "./schemas.ts";

type GiftsLike = GiftsResponse;
type RedeemLike = RedeemResponse;

export const DEFAULT_BASE_URL =
  "https://cdn-nv3-webstore-api.startrek.digitgaming.com/api/v2";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DIAGNOSTIC_TIMEOUT_MS = 1_000;
const MAX_DIAGNOSTIC_BODY_CHARS = 500;

export class ApiError extends Error {
  override readonly name: string = "ApiError";
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  constructor(message: string, status?: number, options?: { retryAfterMs?: number }) {
    super(message);
    this.status = status;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export class TokenExpiredError extends ApiError {
  override readonly name = "TokenExpiredError";
}

export class TransientError extends ApiError {
  override readonly name = "TransientError";
}

export class AmbiguousResponseError extends ApiError {
  override readonly name = "AmbiguousResponseError";
}

export class SchemaMismatchError extends ApiError {
  override readonly name = "SchemaMismatchError";
}

export type HttpMethod = "GET" | "OPTIONS" | "POST" | "PUT" | "DELETE";

// RFC 9110 safe methods this client will re-send. HEAD is deliberately
// omitted: this client always parses a JSON body (see parseAndValidate), and
// a real HEAD response has none, so claiming HEAD support here would be
// untested and unusable without separate bodyless-response handling that no
// endpoint on this client actually needs. Everything not in this set is
// treated as side-effecting and is sent exactly once, however the server
// answered — see the replay policy on request().
const SAFE_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>(["GET", "OPTIONS"]);

export interface ApiClientOptions {
  token: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Test seam and safety bound for reading a 5xx response diagnostic body. */
  diagnosticTimeoutMs?: number;
}

export interface RequestArgs<T> {
  path: string;
  schema: ZodType<T>;
  method?: HttpMethod;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  expectedStatus?: number;
  rejectRedirects?: boolean;
}

export class ApiClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly diagnosticTimeoutMs: number;

  constructor(opts: ApiClientOptions) {
    this.token = opts.token;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.diagnosticTimeoutMs =
      opts.diagnosticTimeoutMs !== undefined &&
      Number.isFinite(opts.diagnosticTimeoutMs) &&
      opts.diagnosticTimeoutMs > 0
        ? opts.diagnosticTimeoutMs
        : DEFAULT_DIAGNOSTIC_TIMEOUT_MS;
  }

  // Replay policy (#243, constrained by #204).
  //
  // A request is re-sent ONLY when its method is safe (GET/OPTIONS).
  // For those, one bounded sequence composes the pre-existing single
  // transient retry with a single auth corroboration, in either order, under
  // a shared three-attempt cap. `TokenExpiredError` therefore requires TWO
  // observed rejections: the spurious 401 in #243 no longer stops redemption
  // and no longer files a false P1.
  //
  // A side-effecting request (POST/PUT/DELETE) is never replayed. An auth
  // response is not proof that an upstream or proxy applied nothing before
  // emitting it, and this repo already refused that gamble for gift claims in
  // #204. Its lone 401/403 is surfaced as a TransientError, which maps to the
  // TRANSIENT outcome — visible, and degrading for the account, never silently
  // benign. It deliberately does NOT claim TOKEN_EXPIRED, because that verdict
  // would rest on an uncorroborated single response. Genuine token death is
  // still caught, because every run reaches the store through safe reads
  // first (/auth/me, then /offers/gifts): those corroborate, yield
  // TOKEN_EXPIRED, and preserve the all-accounts-rejected exit code 2.
  async request<T>(args: RequestArgs<T>): Promise<T> {
    const method: HttpMethod = args.method ?? "GET";
    return SAFE_METHODS.has(method)
      ? this.requestSafe(args, method)
      : this.requestOnce(args, method);
  }

  /** Side-effecting request: exactly one call, no replay, ever. */
  private async requestOnce<T>(args: RequestArgs<T>, method: HttpMethod): Promise<T> {
    try {
      return await this.attempt(args, method);
    } catch (err) {
      if (err instanceof TokenExpiredError) {
        throw new TransientError(
          redactString(
            `Authentication rejected (${err.status}) on ${method} ${args.path}; ` +
              `${method} is not safe to replay, so this rejection is reported as transient ` +
              `rather than corroborated token expiry`,
          ),
          err.status,
        );
      }
      throw err;
    }
  }

  private requestSafe<T>(args: RequestArgs<T>, method: HttpMethod): Promise<T> {
    return withSafeGetRetries(() => this.attempt(args, method));
  }

  private async attempt<T>(args: RequestArgs<T>, method: HttpMethod): Promise<T> {
    const url = this.buildUrl(args.path);
    const signal = args.signal ?? AbortSignal.timeout(args.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.token}`,
    };

    const init: RequestInit = { method, headers, signal };
    if (args.body !== undefined && (method === "POST" || method === "PUT")) {
      init.body = JSON.stringify(args.body);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, init);
    } catch (err) {
      throw wrapNetworkError(err, method, args.path);
    }

    return parseAndValidate(res, args.schema, method, args.path, {
      expectedStatus: args.expectedStatus,
      rejectRedirects: args.rejectRedirects,
      diagnosticTimeoutMs: this.diagnosticTimeoutMs,
    });
  }

  private buildUrl(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    const p = path.startsWith("/") ? path : `/${path}`;
    return `${this.baseUrl}${p}`;
  }

  // -- Endpoint methods. The orchestrator and tests' fake clients use these,
  // -- so they MUST live on the client (not as module functions in
  // -- endpoints.ts) or the test's FakeClient interface cannot satisfy
  // -- ApiClient's structural shape. endpoints.ts re-exports them as
  // -- standalone functions for the diagnostic skills.

  getMe(): Promise<unknown> {
    // Schema declared in api/schemas.ts; imported lazily here to avoid a
    // circular import (endpoints.ts -> client.ts -> schemas.ts is fine).
    return this.request({ path: "/auth/me", method: "GET", schema: AuthMeResponseSchema });
  }

  async listGifts(options: { expectedStatus?: number; rejectRedirects?: boolean } = {}): Promise<GiftsLike> {
    // The list endpoint without ?available=true returns the entire bundle
    // catalog (mostly bundles you can't claim). With ?available=true it
    // returns the subset the player can act on right now.
    return this.request({
      path: "/offers/gifts?available=true",
      method: "GET",
      schema: GiftsResponseSchema,
      ...options,
    });
  }

  /** List all gift bundles (catalog) — for the diagnostic `list-gifts` skill. */
  async listAllGifts(): Promise<GiftsLike> {
    return this.request({ path: "/offers/gifts", method: "GET", schema: GiftsResponseSchema });
  }

  claimGift(bundleId: number | string): Promise<unknown> {
    return this.request({
      path: "/offers/gifts/claim",
      method: "POST",
      body: { bundleId },
      schema: ClaimResponseSchema,
    });
  }

  redeemCode(code: string): Promise<RedeemLike> {
    return this.request({
      path: "/redeem/claim",
      method: "POST",
      body: { promo_code: code },
      schema: RedeemResponseSchema,
    });
  }
}

/**
 * Safe GET retry policy shared by ApiClient reads and recovery identity probes.
 * The bounded sequence allows one transient retry and one auth corroboration.
 */
export async function withSafeGetRetries<T>(request: () => Promise<T>): Promise<T> {
  const maxAttempts = 3;
  let authRejections = 0;
  let transientRetries = 0;

  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    try {
      return await request();
    } catch (err) {
      if (err instanceof TokenExpiredError) {
        authRejections += 1;
        if (authRejections >= 2) throw err;
      } else if (
        transientRetries === 0 &&
        (err instanceof TransientError || err instanceof TypeError)
      ) {
        transientRetries += 1;
      } else {
        throw err;
      }

      await sleep(jitter(500, 1000));
    }
  }

  return await request();
}

function wrapNetworkError(err: unknown, method: HttpMethod, path: string): TransientError {
  const detail = err instanceof Error ? err.message : String(err);
  return new TransientError(
    redactString(`Network failure on ${method} ${path}: ${detail}`),
  );
}

export async function readResponseText(res: Response, method: HttpMethod, path: string): Promise<string> {
  try {
    return await res.text();
  } catch (err) {
    if (SAFE_METHODS.has(method)) throw wrapNetworkError(err, method, path);

    const detail = err instanceof Error ? err.message : String(err);
    throw new AmbiguousResponseError(
      redactString(
        `Could not read the HTTP ${res.status} response body for ${method} ${path}; ` +
          `the operation result is unknown: ${detail}`,
      ),
      res.status,
    );
  }
}

async function parseAndValidate<T>(
  res: Response,
  schema: ZodType<T>,
  method: HttpMethod,
  path: string,
  options: {
    expectedStatus?: number;
    rejectRedirects?: boolean;
    diagnosticTimeoutMs?: number;
  } = {},
): Promise<T> {
  const status = res.status;

  if (status === 401 || status === 403) {
    throw new TokenExpiredError(
      redactString(`Authentication rejected (${status}) on ${method} ${path}`),
      status,
    );
  }

  if (status >= 500 && status <= 599) {
    const body = await readResponseTextLimited(
      res,
      MAX_DIAGNOSTIC_BODY_CHARS,
      options.diagnosticTimeoutMs ?? DEFAULT_DIAGNOSTIC_TIMEOUT_MS,
    );
    const bodyDetail =
      body.state === "complete"
        ? body.text.trim().length > 0
          ? `: ${truncate(redactResponseBody(body.text), MAX_DIAGNOSTIC_BODY_CHARS)}`
          : ""
        : `: response body omitted (${body.state})`;
    throw new TransientError(
      redactString(`Server error ${status} on ${method} ${path}${bodyDetail}`),
      status,
    );
  }

  if (status >= 400 && status <= 499) {
    const body = await safeReadText(res);
    throw new ApiError(
      redactString(`HTTP ${status} on ${method} ${path}: ${truncate(body, 500)}`),
      status,
      { retryAfterMs: status === 429 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined },
    );
  }

  if (options.rejectRedirects && res.redirected) {
    throw new ApiError(
      redactString(`Unexpected redirect on ${method} ${path}`),
      status,
    );
  }
  if (options.expectedStatus !== undefined && status !== options.expectedStatus) {
    throw new ApiError(
      redactString(`Unexpected HTTP ${status} on ${method} ${path}; expected ${options.expectedStatus}`),
      status,
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!/json/i.test(contentType)) {
    const body = await safeReadText(res);
    throw new SchemaMismatchError(
      redactString(
        `Expected JSON from ${method} ${path} (status ${status}, content-type "${contentType}"): ${truncate(body, 200)}`,
      ),
      status,
    );
  }

  const body = await readResponseText(res, method, path);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SchemaMismatchError(
      redactString(`Failed to parse JSON from ${method} ${path}: ${detail}`),
      status,
    );
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new SchemaMismatchError(
      redactString(`Response from ${method} ${path} failed schema validation: ${parsed.error.message}`),
      status,
    );
  }
  return parsed.data;
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "(could not read body)";
  }
}

type LimitedResponseBody =
  | { state: "complete"; text: string }
  | { state: "truncated" | "timed out" | "unreadable"; text: "" };

class DiagnosticBodyTimeoutError extends Error {
  override readonly name = "DiagnosticBodyTimeoutError";
}

async function readResponseTextLimited(
  res: Response,
  maxChars: number,
  timeoutMs: number,
): Promise<LimitedResponseBody> {
  if (!res.body) {
    try {
      return { state: "complete", text: await res.text() };
    } catch {
      return { state: "unreadable", text: "" };
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  let completed = false;
  try {
    while (text.length < maxChars) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new DiagnosticBodyTimeoutError("diagnostic body read timed out");
      const { done, value } = await readDiagnosticChunk(reader, remainingMs);
      if (done) {
        text += decoder.decode();
        completed = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!completed) return { state: "truncated", text: "" };
    return { state: "complete", text };
  } catch (err) {
    return {
      state: err instanceof DiagnosticBodyTimeoutError ? "timed out" : "unreadable",
      text: "",
    };
  } finally {
    if (!completed) {
      try {
        void reader.cancel().catch(() => undefined);
      } catch {
        // Cancellation is best-effort after the diagnostic deadline expires.
      }
    }
  }
}

async function readDiagnosticChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new DiagnosticBodyTimeoutError("diagnostic body read timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function redactResponseBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    return JSON.stringify(redactValue(parsed));
  } catch {
    return "(response body omitted: not valid JSON)";
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function jitter(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;

  const asSeconds = Number(value);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.max(0, Math.ceil(asSeconds * 1000));
  }

  const asDate = Date.parse(value);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - Date.now());
  }

  return undefined;
}
