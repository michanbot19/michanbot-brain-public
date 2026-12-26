
/**
 * Structured production diagnostics for michanbot-brain.
 *
 * Safe to log:
 * - Twitch message IDs
 * - Lifecycle stages
 * - HTTP status
 * - Model name
 * - Gemini finish reason
 * - Token usage
 *
 * Never logs API keys, OAuth tokens, chat text,
 * personality instructions or complete API bodies.
 */

const ALLOWED = new Set([
  "messageId",
  "stage",
  "reason",
  "model",
  "fallbackUsed",
  "attempt",
  "status",
  "finishReason",
  "blockReason",
  "durationMs",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "retryDelaySeconds",
  "retryable",
  "acknowledged",
  "success",
  "deliveryStatus",
  "eventType",
  "language",
  "source",
  "confidence",
  "established",
  "introduction",
  "cache",
  "fallbackReason",
  "replyLanguage",
  "languageSource",
  "isRedemption",
  // Error detail: Brain-authored or runtime error messages (never API bodies).
  "detail",
  // Previously passed by callers but dropped by the allowlist.
  "module",
  "rewardId",
  // Context pipeline: identifiers, policy, and type:length summaries only.
  "provider",
  "providerPolicy",
  "entries",
  "rpcMethod",
  "twitchInstructionsLength",
  "corePersonaLength",
  "historyLength",
  "languageInstructionsLength",
  "requestEntries",
  "totalDurationMs"
]);

export type DiagnosticFields = Readonly<Record<string, unknown>>;

function sanitize(fields: DiagnosticFields = {}): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};

  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED.has(key)) continue;

    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      result[key] =
        typeof value === "string"
          ? value.slice(0, 250)
          : value;
    }
  }

  return result;
}

function makeEntry(event: string, fields: DiagnosticFields): Record<string, string | number | boolean> {
  return {
    component: "michanbot-brain",
    event,
    timestamp: new Date().toISOString(),
    ...sanitize(fields)
  };
}

export function logBotEvent(event: string, fields: DiagnosticFields = {}): void {
  console.log(
    JSON.stringify(makeEntry(event, fields))
  );
}

export function logBotError(event: string, fields: DiagnosticFields = {}): void {
  console.error(
    JSON.stringify(makeEntry(event, fields))
  );
}
