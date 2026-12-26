import { logBotError } from "../diagnostics.ts";

/**
 * Context-pipeline diagnostics.
 *
 * Logs only provider identifiers, consumption policy, entry types and
 * content lengths, and Brain-authored error messages. Never logs entry
 * content (persona, platform instructions, chat history, or viewer text).
 */

const MAX_SUMMARY_ENTRIES = 16;

function errorParts(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || "Error", message: error.message || "" };
  }
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown };
    return {
      name: typeof record.name === "string" ? record.name : "unknown_error",
      message: typeof record.message === "string" ? record.message : ""
    };
  }
  return { name: "unknown_error", message: "" };
}

/**
 * Summarize raw context entries as `type:length` pairs, e.g.
 * `platform_instructions:15234,platform_context:120`. Content is never included.
 */
export function summarizeContextEntries(rawEntries: unknown): string {
  if (rawEntries === undefined || rawEntries === null) return "none";
  if (!Array.isArray(rawEntries)) return `not_array:${typeof rawEntries}`;
  if (rawEntries.length === 0) return "empty";

  const parts = rawEntries.slice(0, MAX_SUMMARY_ENTRIES).map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid_entry";
    const record = raw as { type?: unknown; source?: unknown; content?: unknown };
    const type = typeof record.type === "string" ? record.type.slice(0, 32) : "unknown_type";
    const length = typeof record.content === "string" ? String(record.content.length) : "non_string";
    return `${type}:${length}`;
  });
  if (rawEntries.length > MAX_SUMMARY_ENTRIES) {
    parts.push(`+${rawEntries.length - MAX_SUMMARY_ENTRIES}_more`);
  }
  return parts.join(",");
}

export interface ContextFailureLog {
  readonly provider: string;
  readonly error: unknown;
  readonly messageId?: string;
  readonly providerPolicy?: string;
  readonly rawEntries?: unknown;
  /** True when an optional provider failed and generation continues without it. */
  readonly degraded?: boolean;
}

export function logContextFailure(details: ContextFailureLog): void {
  const { name, message } = errorParts(details.error);
  logBotError(details.degraded ? "context_provider_degraded" : "context_provider_failed", {
    ...(details.messageId ? { messageId: details.messageId } : {}),
    provider: details.provider,
    ...(details.providerPolicy ? { providerPolicy: details.providerPolicy } : {}),
    reason: name,
    ...(message ? { detail: message } : {}),
    ...(details.rawEntries !== undefined
      ? { entries: summarizeContextEntries(details.rawEntries) }
      : {})
  });
}

/**
 * Run a synchronous context-boundary validation, logging which boundary
 * rejected the entries (with a safe type/length summary) before rethrowing.
 */
export function withContextFailureLog<T>(
  provider: string,
  rawEntries: unknown,
  validate: () => T,
  messageId?: string
): T {
  try {
    return validate();
  } catch (error) {
    logContextFailure({ provider, error, rawEntries, messageId });
    throw error;
  }
}
