import { GeminiError } from "./quota.ts";

export interface RateLimiterBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export interface RateLimitEnvironment {
  USER_RATE_LIMITER?: RateLimiterBinding;
  CHANNEL_RATE_LIMITER?: RateLimiterBinding;
}

export interface RateLimitSubject {
  /** Platform identifier (for example "twitch", "discord", "rpc"). */
  platform?: string;
  /** Optional channel or scope identifier. */
  channelId?: string;
  /** Optional user or caller identifier. */
  userId?: string;
}

export type RateLimitCheckResult =
  | { allowed: true; scope?: never }
  | { allowed: false; scope: "user" | "channel" };

function sanitizeKeySegment(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().slice(0, 128);
  return cleaned || fallback;
}

/**
 * Evaluate per-user and per-channel Cloudflare Rate Limiting bindings before
 * spending Gemini tokens. Checks user limits first so one noisy user does not
 * exhaust the shared channel bucket.
 */
export async function checkGenerationRateLimit(
  env: RateLimitEnvironment,
  subject: RateLimitSubject
): Promise<RateLimitCheckResult> {
  const platform = sanitizeKeySegment(subject.platform, "rpc");
  const channelId = typeof subject.channelId === "string" && subject.channelId.trim()
    ? sanitizeKeySegment(subject.channelId, "")
    : "";
  const userId = typeof subject.userId === "string" && subject.userId.trim()
    ? sanitizeKeySegment(subject.userId, "")
    : "";

  if (userId && typeof env.USER_RATE_LIMITER?.limit === "function") {
    const scopeSegment = channelId || "global";
    const userResult = await env.USER_RATE_LIMITER.limit({
      key: `${platform}:${scopeSegment}:${userId}`
    });
    if (!userResult.success) {
      return { allowed: false, scope: "user" };
    }
  }

  if (channelId && typeof env.CHANNEL_RATE_LIMITER?.limit === "function") {
    const channelResult = await env.CHANNEL_RATE_LIMITER.limit({
      key: `${platform}:${channelId}`
    });
    if (!channelResult.success) {
      return { allowed: false, scope: "channel" };
    }
  }

  return { allowed: true };
}

/** Throw a non-quota 429 GeminiError when an RPC caller exceeds the rate limit. */
export async function enforceGenerationRateLimit(
  env: RateLimitEnvironment,
  subject: RateLimitSubject
): Promise<void> {
  const decision = await checkGenerationRateLimit(env, subject);
  if (!decision.allowed) {
    throw new GeminiError(
      429,
      `Generation rate limit exceeded (${decision.scope}).`,
      false,
      10
    );
  }
}
