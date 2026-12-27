
import { CONFIG } from "./config.ts";
import {
  ConfigurationError,
  getConfigKv,
  readRequiredEnv,
  type BrainConfigKvEnv
} from "./environment.ts";

export type QuotaReason = "daily" | "rate";
export interface QuotaPause {
  reason: QuotaReason;
  resumeAt: number | null;
  source?: "RetryInfo" | "default";
  legacy?: boolean;
}
export interface QuotaEnvironment extends BrainConfigKvEnv {
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
}
export interface GeminiLimitInfo {
  reason: QuotaReason;
  retryDelaySeconds: number | null;
}
interface GeminiErrorDetails {
  error?: {
    status?: unknown;
    details?: Array<{
      "@type"?: string;
      reason?: unknown;
      retryDelay?: unknown;
      retry_delay?: unknown;
      violations?: Array<{ description?: string; quotaId?: string; quota_id?: string }>;
    }>;
    message?: string;
  };
}

const ALLOWED_GEMINI_RPC_STATUSES = new Set([
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "INTERNAL"
]);

const ALLOWED_GEMINI_ERROR_REASONS = new Set([
  "API_KEY_INVALID",
  "API_KEY_SERVICE_BLOCKED",
  "API_KEY_HTTP_REFERRER_BLOCKED",
  "API_KEY_IP_ADDRESS_BLOCKED",
  "API_KEY_ANDROID_APP_BLOCKED",
  "API_KEY_IOS_APP_BLOCKED",
  "BILLING_DISABLED",
  "SERVICE_DISABLED",
  "RATE_LIMIT_EXCEEDED"
]);

export interface GeminiErrorMetadata {
  readonly rpcStatus: string | null;
  readonly errorReason: string | null;
}

/**
 * Extract only allowlisted Google RPC status and ErrorInfo reason codes from a
 * Gemini HTTP error body. Never returns raw provider messages or request text.
 */
export function parseGeminiErrorMetadata(errorBody: string): GeminiErrorMetadata {
  let data: GeminiErrorDetails;
  try {
    data = JSON.parse(errorBody) as GeminiErrorDetails;
  } catch {
    return { rpcStatus: null, errorReason: null };
  }

  const rawStatus = typeof data.error?.status === "string" ? data.error.status.trim() : "";
  const rpcStatus = ALLOWED_GEMINI_RPC_STATUSES.has(rawStatus) ? rawStatus : null;

  let errorReason: string | null = null;
  const details = Array.isArray(data.error?.details) ? data.error!.details! : [];
  for (const detail of details) {
    const type = String(detail["@type"] || "");
    if (type.endsWith("google.rpc.ErrorInfo") && typeof detail.reason === "string") {
      const candidate = detail.reason.trim();
      if (ALLOWED_GEMINI_ERROR_REASONS.has(candidate)) {
        errorReason = candidate;
        break;
      }
    }
  }

  return { rpcStatus, errorReason };
}


// ============================================================
// MODEL SELECTION
// ============================================================

export function getModel(env: Pick<QuotaEnvironment, "GEMINI_MODEL">): string {
  return readRequiredEnv(env, "GEMINI_MODEL");
}

export function getFallbackModel(env: Pick<QuotaEnvironment, "GEMINI_FALLBACK_MODEL">): string {
  return readRequiredEnv(env, "GEMINI_FALLBACK_MODEL");
}

export function getModelCandidates(env: Pick<QuotaEnvironment, "GEMINI_MODEL" | "GEMINI_FALLBACK_MODEL">): string[] {
  return [...new Set([
    getModel(env),
    getFallbackModel(env)
  ])];
}

// ============================================================
// GEMINI ERROR TYPE
// ============================================================

export class GeminiError extends Error {
  readonly status: number;
  readonly quotaExceeded: boolean;
  readonly retryDelaySeconds: number | null;

  constructor(
    status: number,
    message: string,
    quotaExceeded = false,
    retryDelaySeconds: number | null = null
  ) {
    super(message);
    this.status = status;
    this.quotaExceeded = quotaExceeded;
    this.retryDelaySeconds = retryDelaySeconds;

    this.name = "GeminiError";
    this.status = status;
    this.quotaExceeded = quotaExceeded;
    this.retryDelaySeconds = retryDelaySeconds;
  }
}

// ============================================================
// RETRYINFO DURATION PARSING
// ============================================================

function parseDurationSeconds(value: unknown): number | null {
  if (typeof value === "string") {
    const match = value.match(
      /^(\d+(?:\.\d+)?)s$/
    );

    if (!match) {
      return null;
    }

    const seconds = Number(match[1]);

    return Number.isFinite(seconds)
      ? seconds
      : null;
  }

  if (value && typeof value === "object") {
    const duration = value as { seconds?: number | string; nanos?: number | string };
    const seconds = Number(duration.seconds || 0);
    const nanos = Number(duration.nanos || 0);

    if (
      Number.isFinite(seconds) &&
      Number.isFinite(nanos) &&
      seconds >= 0 &&
      nanos >= 0
    ) {
      return seconds + nanos / 1e9;
    }
  }

  return null;
}

// ============================================================
// GEMINI QUOTA ERROR DETAILS
// ============================================================

export function parseGeminiLimitError(errorBody: string): GeminiLimitInfo {
  let data: GeminiErrorDetails;

  try {
    data = JSON.parse(errorBody) as GeminiErrorDetails;
  } catch {
    data = {};
  }

  const error = data.error || {};
  const details = Array.isArray(error.details)
    ? error.details
    : [];

  let retryDelaySeconds = null;
  let dailyQuota = false;

  for (const detail of details) {
    const type = String(detail["@type"] || "");

    if (type.endsWith("google.rpc.RetryInfo")) {
      const delay = parseDurationSeconds(
        detail.retryDelay ?? detail.retry_delay
      );

      if (delay !== null) {
        retryDelaySeconds = delay;
      }
    }

    if (type.endsWith("google.rpc.QuotaFailure")) {
      const violations = Array.isArray(
        detail.violations
      )
        ? detail.violations
        : [];

      for (const violation of violations) {
        const description = [
          violation.description,
          violation.quotaId,
          violation.quota_id
        ].filter(Boolean).join(" ");

        if (
          /per[\s_-]*day|PerDay|\bRPD\b|daily/i
            .test(description)
        ) {
          dailyQuota = true;
        }
      }
    }
  }

  if (!dailyQuota) {
    const message = String(error.message || "");

    dailyQuota =
      /requests[\s_-]*per[\s_-]*day|per[\s_-]*day|PerDay|\bRPD\b|daily[\s_-]*quota/i
        .test(message);
  }

  return {
    reason: dailyQuota ? "daily" : "rate",
    retryDelaySeconds
  };
}

// ============================================================
// KV MODEL PAUSE MANAGEMENT
// ============================================================

function getModelPauseKey(model: string): string {
  return `gemini_quota_pause:${model}`;
}

export async function getModelPause(env: BrainConfigKvEnv, model: string): Promise<QuotaPause | null> {
  const kv = getConfigKv(env);
  if (!kv) {
    throw new ConfigurationError([{
      name: "BRAIN_CONFIG",
      instruction: "Configure the BRAIN_CONFIG binding in wrangler.jsonc (kv_namespaces) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
    }]);
  }
  const stored = await kv.get(
    getModelPauseKey(model)
  );

  if (!stored) {
    return null;
  }

  let pause: QuotaPause;

  try {
    pause = JSON.parse(stored) as QuotaPause;
  } catch {
    // Legacy values from the previous version.
    return {
      reason: stored === "rate" ? "rate" : "daily",
      resumeAt: null,
      legacy: true
    };
  }

  if (
    !pause ||
    typeof pause !== "object" ||
    typeof pause.resumeAt !== "number" ||
    !Number.isFinite(pause.resumeAt)
  ) {
    return {
      reason: "daily",
      resumeAt: null,
      legacy: true
    };
  }

  // The logical pause may end before KV expiration.
  if (Date.now() >= pause.resumeAt) {
    return null;
  }

  return pause;
}

export async function pauseModel(
  env: BrainConfigKvEnv,
  model: string,
  reason: QuotaReason,
  retryDelaySeconds: number | null
): Promise<QuotaPause> {
  const kv = getConfigKv(env);
  if (!kv || typeof kv.put !== "function") {
    throw new ConfigurationError([{
      name: "BRAIN_CONFIG",
      instruction: "Configure the BRAIN_CONFIG binding in wrangler.jsonc (kv_namespaces) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
    }]);
  }

  const fallbackSeconds =
    reason === "daily"
      ? CONFIG.dailyQuotaPauseSeconds
      : CONFIG.rateLimitPauseSeconds;

  const hasRetryInfo =
    typeof retryDelaySeconds === "number" &&
    Number.isFinite(retryDelaySeconds) &&
    retryDelaySeconds >= 0;

  const delaySeconds = hasRetryInfo
    ? Math.max(1, retryDelaySeconds)
    : fallbackSeconds;

  const now = Date.now();

  const resumeAt =
    now + Math.ceil(delaySeconds * 1000);

  const pause: QuotaPause = {
    reason,
    resumeAt,
    source: hasRetryInfo
      ? "RetryInfo"
      : "default"
  };

  const expirationTtl = Math.max(
    60,
    Math.ceil(delaySeconds) + 5
  );

  await kv.put(
    getModelPauseKey(model),
    JSON.stringify(pause),
    { expirationTtl }
  );

  console.warn("Gemini model paused", {
    model,
    reason,
    source: pause.source,
    delaySeconds,
    resumeAt: new Date(resumeAt).toISOString()
  });

  return pause;
}
