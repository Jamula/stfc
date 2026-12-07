/**
 * Authentication and authorization guard for the read-only STFC companion MCP
 * server.
 *
 * Defense-in-depth design:
 *   1. Fail-closed: if no bearer tokens AND no trusted SWA principal config
 *      are supplied, EVERY request is denied (401).
 *   2. Bearer tokens are matched using SHA-256 digests + `timingSafeEqual` so
 *      raw secrets are never compared with `===` or logged.
 *   3. SWA `X-MS-CLIENT-PRINCIPAL` headers are ONLY accepted when explicitly
 *      opted-in via `trustSwaPrincipal: true` (when behind Azure SWA / gateway),
 *      preventing header spoofing on standalone deployments.
 *   4. Every authenticated principal must pass the `allowedUsers` allowlist,
 *      carry the `mcp:read` scope (or `stfc_operator` role for SWA), and is
 *      strictly constrained to its authorized `allowedAccounts` scope.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { parsePrincipal } from "../../api/src/_lib/auth.ts";

export interface McpTokenDefinition {
  /** Secret bearer token value. Never echoed in logs or errors. */
  token: string;
  /** GitHub login / operator principal identifier. */
  principal: string;
  /** Scopes granted to this token; must include `"mcp:read"` for tool calls. */
  scopes: string[];
  /**
   * Account scope for `get_redeem_history`:
   *   - `"*"` grants access to all accounts (owner only)
   *   - `string[]` grants access strictly to those named accounts
   */
  allowedAccounts: "*" | string[];
}

export interface McpAuthConfig {
  /** Bearer tokens configured for remote ChatGPT / Copilot HTTP clients. */
  tokens?: McpTokenDefinition[];
  /** Comma-separated or array allowlist of permitted principal logins. */
  allowedUsers: string[];
  /** Owner login (receives `"*"` account scope when using SWA principal auth). */
  owner?: string;
  /**
   * Only enable when running behind Azure SWA / a trusted gateway that strips
   * client-supplied `X-MS-CLIENT-PRINCIPAL` headers. Defaults to `false`.
   */
  trustSwaPrincipal?: boolean;
  /** Required role when authenticating via SWA principal (default: `stfc_operator`). */
  requiredSwaRole?: string;
  /** Optional explicit per-user account scope map for SWA principals. */
  swaAccountScopes?: Record<string, "*" | string[]>;
}

export interface AuthenticatedPrincipal {
  principal: string;
  authMethod: "bearer" | "swa_principal" | "stdio_env";
  scopes: string[];
  allowedAccounts: "*" | string[];
  isOwner: boolean;
}

export type AuthErrorCode =
  | "AUTH_NOT_CONFIGURED"
  | "UNAUTHENTICATED"
  | "INVALID_CREDENTIALS"
  | "FORBIDDEN_USER"
  | "FORBIDDEN_SCOPE"
  | "ACCOUNT_SCOPE_DENIED";

export class McpAuthError extends Error {
  readonly status: 401 | 403;
  readonly code: AuthErrorCode;

  constructor(status: 401 | 403, code: AuthErrorCode, message: string) {
    super(message);
    this.name = "McpAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface HeaderMapLike {
  get(name: string): string | null;
}

interface DigestedToken {
  digest: Buffer;
  def: McpTokenDefinition;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export class McpAuthenticator {
  private readonly digestedTokens: DigestedToken[];
  private readonly allowedUsers: Set<string>;
  private readonly owner: string | null;
  private readonly trustSwaPrincipal: boolean;
  private readonly requiredSwaRole: string;
  private readonly swaAccountScopes: Record<string, "*" | string[]>;

  constructor(config: McpAuthConfig) {
    this.digestedTokens = (config.tokens ?? [])
      .filter((entry) => entry.token.trim().length > 0 && entry.principal.trim().length > 0)
      .map((entry) => ({
        digest: sha256(entry.token),
        def: {
          ...entry,
          principal: entry.principal.trim(),
          scopes: [...entry.scopes],
          allowedAccounts:
            entry.allowedAccounts === "*" ? "*" : entry.allowedAccounts.map((a) => a.trim()).filter(Boolean),
        },
      }));
    this.allowedUsers = new Set(
      config.allowedUsers.map((u) => u.trim()).filter((u) => u.length > 0),
    );
    this.owner = config.owner?.trim() ? config.owner.trim() : null;
    this.trustSwaPrincipal = config.trustSwaPrincipal === true;
    this.requiredSwaRole = config.requiredSwaRole ?? "stfc_operator";
    this.swaAccountScopes = config.swaAccountScopes ?? {};
  }

  /**
   * Authenticate an HTTP MCP request using Bearer token or (when explicitly
   * trusted) an SWA principal header. Always fails closed.
   */
  authenticateHeaders(headers: HeaderMapLike): AuthenticatedPrincipal {
    if (this.allowedUsers.size === 0 || (this.digestedTokens.length === 0 && !this.trustSwaPrincipal)) {
      throw new McpAuthError(
        401,
        "AUTH_NOT_CONFIGURED",
        "MCP authentication is not configured; refusing unauthenticated access.",
      );
    }

    const authHeader = headers.get("authorization");
    if (authHeader !== null && authHeader.trim().length > 0) {
      return this.authenticateBearer(authHeader);
    }

    if (this.trustSwaPrincipal) {
      const swaHeader = headers.get("x-ms-client-principal");
      if (swaHeader !== null && swaHeader.trim().length > 0) {
        return this.authenticateSwa(headers);
      }
    }

    throw new McpAuthError(
      401,
      "UNAUTHENTICATED",
      "Authentication required. Supply a valid Authorization: Bearer token.",
    );
  }

  /**
   * Authenticate a local stdio MCP session using an explicit configured
   * principal + bearer token pair (fail-closed if missing or invalid).
   */
  authenticateStdio(token: string | undefined): AuthenticatedPrincipal {
    if (this.allowedUsers.size === 0 || this.digestedTokens.length === 0) {
      throw new McpAuthError(
        401,
        "AUTH_NOT_CONFIGURED",
        "Stdio MCP authentication is not configured.",
      );
    }
    if (!token || token.trim().length === 0) {
      throw new McpAuthError(
        401,
        "UNAUTHENTICATED",
        "Missing STFC_MCP_AUTH_TOKEN for stdio MCP session.",
      );
    }
    const matched = this.matchToken(token.trim());
    if (!matched) {
      throw new McpAuthError(401, "INVALID_CREDENTIALS", "Invalid stdio MCP token.");
    }
    return this.authorizeTokenDefinition(matched, "stdio_env");
  }

  private authenticateBearer(authHeader: string): AuthenticatedPrincipal {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match?.[1]) {
      throw new McpAuthError(
        401,
        "INVALID_CREDENTIALS",
        "Malformed Authorization header; expected Bearer token.",
      );
    }

    const matched = this.matchToken(match[1]);
    if (!matched) {
      throw new McpAuthError(401, "INVALID_CREDENTIALS", "Invalid bearer token.");
    }

    return this.authorizeTokenDefinition(matched, "bearer");
  }

  private matchToken(rawToken: string): McpTokenDefinition | null {
    const candidateDigest = sha256(rawToken);
    let found: McpTokenDefinition | null = null;
    for (const entry of this.digestedTokens) {
      if (entry.digest.length === candidateDigest.length && timingSafeEqual(entry.digest, candidateDigest)) {
        found = entry.def;
      }
    }
    return found;
  }

  private authorizeTokenDefinition(
    def: McpTokenDefinition,
    authMethod: "bearer" | "stdio_env",
  ): AuthenticatedPrincipal {
    if (!this.allowedUsers.has(def.principal)) {
      throw new McpAuthError(403, "FORBIDDEN_USER", "Principal is not allowlisted for MCP access.");
    }
    if (!def.scopes.includes("mcp:read")) {
      throw new McpAuthError(403, "FORBIDDEN_SCOPE", "Token lacks required mcp:read scope.");
    }
    const isOwner = this.owner !== null && def.principal === this.owner;
    // Non-owner tokens cannot escalate to wildcard account scope unless explicitly granted;
    // owner still respects explicit per-token narrowing when configured.
    const allowedAccounts = def.allowedAccounts === "*" && !isOwner ? [] : def.allowedAccounts;
    return {
      principal: def.principal,
      authMethod,
      scopes: [...def.scopes],
      allowedAccounts,
      isOwner,
    };
  }

  private authenticateSwa(headers: HeaderMapLike): AuthenticatedPrincipal {
    const principal = parsePrincipal({ headers });
    if (!principal) {
      throw new McpAuthError(401, "INVALID_CREDENTIALS", "Malformed SWA principal header.");
    }
    if (!this.allowedUsers.has(principal.userDetails)) {
      throw new McpAuthError(403, "FORBIDDEN_USER", "Principal is not allowlisted for MCP access.");
    }
    if (!principal.userRoles.includes(this.requiredSwaRole)) {
      throw new McpAuthError(
        403,
        "FORBIDDEN_SCOPE",
        `Principal lacks required role "${this.requiredSwaRole}".`,
      );
    }
    const isOwner = this.owner !== null && principal.userDetails === this.owner;
    const configuredScope = this.swaAccountScopes[principal.userDetails];
    const allowedAccounts: "*" | string[] =
      configuredScope !== undefined
        ? configuredScope === "*" && !isOwner
          ? []
          : configuredScope
        : isOwner
          ? "*"
          : [];
    return {
      principal: principal.userDetails,
      authMethod: "swa_principal",
      scopes: ["mcp:read"],
      allowedAccounts,
      isOwner,
    };
  }
}

/**
 * Verify that `principal` is authorized to view history for `requestedAccount`
 * (or all permitted accounts when `requestedAccount` is omitted).
 *
 * Throws `McpAuthError(403, "ACCOUNT_SCOPE_DENIED")` if a caller explicitly
 * requests an account outside its authorized scope, without leaking whether
 * that account exists.
 */
export function assertAccountAccess(
  principal: AuthenticatedPrincipal,
  requestedAccount?: string,
): { allowAll: boolean; allowedLower: Set<string> } {
  if (principal.allowedAccounts === "*") {
    return { allowAll: true, allowedLower: new Set() };
  }
  const allowedLower = new Set(principal.allowedAccounts.map((a) => a.toLowerCase()));
  if (requestedAccount !== undefined) {
    const target = requestedAccount.trim().toLowerCase();
    if (target.length === 0 || !allowedLower.has(target)) {
      throw new McpAuthError(
        403,
        "ACCOUNT_SCOPE_DENIED",
        "Caller is not authorized to access redeem history for the requested account.",
      );
    }
  }
  return { allowAll: false, allowedLower };
}

/**
 * Parse auth config from environment variables:
 *   - `STFC_MCP_TOKENS`: JSON array of `McpTokenDefinition`
 *   - `STFC_ALLOWED_USERS`: comma-separated GitHub logins
 *   - `STFC_OWNER`: owner GitHub login
 *   - `STFC_MCP_TRUST_SWA_PRINCIPAL`: `"true"` to enable SWA principal auth
 */
export function loadAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): McpAuthConfig {
  const allowedUsers = (env.STFC_ALLOWED_USERS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  const owner = env.STFC_OWNER?.trim() || undefined;
  const trustSwaPrincipal = env.STFC_MCP_TRUST_SWA_PRINCIPAL === "true";

  let tokens: McpTokenDefinition[] = [];
  const rawTokens = env.STFC_MCP_TOKENS?.trim();
  if (rawTokens) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawTokens);
    } catch {
      throw new McpAuthError(401, "AUTH_NOT_CONFIGURED", "STFC_MCP_TOKENS is not valid JSON.");
    }
    if (!Array.isArray(parsed)) {
      throw new McpAuthError(401, "AUTH_NOT_CONFIGURED", "STFC_MCP_TOKENS must be a JSON array.");
    }
    tokens = parsed.filter(isTokenDefinition);
  }

  return {
    tokens,
    allowedUsers,
    owner,
    trustSwaPrincipal,
  };
}

function isTokenDefinition(value: unknown): value is McpTokenDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const validAccounts =
    obj.allowedAccounts === "*" ||
    (Array.isArray(obj.allowedAccounts) &&
      obj.allowedAccounts.every((item) => typeof item === "string"));
  return (
    typeof obj.token === "string" &&
    typeof obj.principal === "string" &&
    Array.isArray(obj.scopes) &&
    obj.scopes.every((s) => typeof s === "string") &&
    validAccounts
  );
}
