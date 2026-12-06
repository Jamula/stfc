/**
 * Sliding-window rate limiter enforcing both per-principal and global request
 * ceilings for the read-only MCP server.
 */

export interface RateLimitConfig {
  /** Sliding window length in milliseconds (default: 60_000 = 1 minute). */
  windowMs?: number;
  /** Maximum requests per principal per window (default: 30). */
  maxPerPrincipal?: number;
  /** Maximum requests globally across all principals per window (default: 120). */
  maxGlobal?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  scope: "principal" | "global";
}

export class McpRateLimiter {
  private readonly windowMs: number;
  private readonly maxPerPrincipal: number;
  private readonly maxGlobal: number;
  private readonly now: () => number;
  private readonly perPrincipal = new Map<string, number[]>();
  private globalTimestamps: number[] = [];

  constructor(config: RateLimitConfig = {}) {
    this.windowMs = Math.max(1_000, config.windowMs ?? 60_000);
    this.maxPerPrincipal = Math.max(1, config.maxPerPrincipal ?? 30);
    this.maxGlobal = Math.max(1, config.maxGlobal ?? 120);
    this.now = config.now ?? (() => Date.now());
  }

  check(principalKey: string): RateLimitDecision {
    const current = this.now();
    const cutoff = current - this.windowMs;

    this.globalTimestamps = this.globalTimestamps.filter((ts) => ts > cutoff);
    if (this.globalTimestamps.length >= this.maxGlobal) {
      const oldest = this.globalTimestamps[0] ?? current;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1_000));
      return {
        allowed: false,
        limit: this.maxGlobal,
        remaining: 0,
        retryAfterSeconds,
        scope: "global",
      };
    }

    const existing = (this.perPrincipal.get(principalKey) ?? []).filter((ts) => ts > cutoff);
    if (existing.length >= this.maxPerPrincipal) {
      this.perPrincipal.set(principalKey, existing);
      const oldest = existing[0] ?? current;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1_000));
      return {
        allowed: false,
        limit: this.maxPerPrincipal,
        remaining: 0,
        retryAfterSeconds,
        scope: "principal",
      };
    }

    existing.push(current);
    this.perPrincipal.set(principalKey, existing);
    this.globalTimestamps.push(current);

    // Opportunistically prune idle principal buckets to keep memory bounded.
    if (this.perPrincipal.size > 256) {
      for (const [key, timestamps] of this.perPrincipal) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          this.perPrincipal.delete(key);
        }
      }
    }

    return {
      allowed: true,
      limit: this.maxPerPrincipal,
      remaining: Math.max(0, this.maxPerPrincipal - existing.length),
      retryAfterSeconds: 0,
      scope: "principal",
    };
  }
}
