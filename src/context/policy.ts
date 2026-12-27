import {
  CONTEXT_CONTRACT_VERSION,
  ContextAuthorizationError,
  type ContextEntry,
  type ContextEntryType,
  type ContextMetadataValue,
  type ContextProductionMechanism,
  type ContextScope,
  type ContextTrustTier,
  type ValidatedContextEntry
} from "./types.ts";

/**
 * Trusted provider authorization policies controlled exclusively by Brain
 * application code. External callers cannot self-declare trust, priority,
 * or cross-platform sources.
 */

const ALLOWED_ENTRY_KEYS = new Set<string>([
  "version",
  "source",
  "type",
  "content",
  "mechanism",
  "observedAt",
  "expiresAt",
  "scope",
  "metadata"
]);

const ALLOWED_SCOPE_KEYS = new Set<string>([
  "platform",
  "channelId",
  "userId",
  "messageId"
]);

const ALLOWED_MECHANISMS = new Set<ContextProductionMechanism>([
  "request",
  "on_demand",
  "cached"
]);

const MAX_CONTENT_LENGTH_BY_TYPE: Readonly<Record<ContextEntryType, number>> = Object.freeze({
  platform_instructions: 12000,
  platform_context: 2000,
  event_context: 2000,
  supplementary_context: 4000,
  conversation_history: 16000,
  viewer_language: 8000,
  observation: 4000
});

const MAX_ENTRIES_PER_COLLECTION = 16;
const MAX_METADATA_KEYS = 16;

export interface ContextEntryPolicy {
  readonly authorizedSource: string;
  readonly allowedTypes: readonly ContextEntryType[];
  readonly maxEntries?: number;
  readonly allowEmptyContentTypes?: readonly ContextEntryType[];
  /**
   * Optional per-type content length overrides for Brain-owned providers.
   * Defaults to MAX_CONTENT_LENGTH_BY_TYPE when omitted.
   */
  readonly maxContentLengthByType?: Readonly<Partial<Record<ContextEntryType, number>>>;
}

export const BRAIN_CORE_PERSONA_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "brain.persona",
  allowedTypes: Object.freeze(["platform_instructions"] as const),
  // The core persona is Brain-owned KV configuration (`gemini:persona:core`)
  // and was never length-capped before the context-provider migration. The
  // 12000-character limit applies to adapter-supplied instructions only.
  maxContentLengthByType: Object.freeze({ platform_instructions: Number.POSITIVE_INFINITY })
});

export const BRAIN_MEMORY_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "brain.memory",
  allowedTypes: Object.freeze(["conversation_history"] as const)
});

export const BRAIN_LANGUAGE_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "brain.language",
  allowedTypes: Object.freeze(["viewer_language"] as const)
});

/** Twitch on-demand RPC (`TWITCH_SERVICE.getContextEntries` / `getBrainInstructions`; legacy `MICHANBOT_TWITCH` also supported). */
export const TWITCH_RPC_INSTRUCTIONS_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "twitch",
  allowedTypes: Object.freeze(["platform_instructions"] as const)
});

/**
 * Twitch queue message `contextEntries`.
 * Intentionally excludes `platform_instructions` (must come from `TWITCH_SERVICE` RPC)
 * and `viewer_language` / `conversation_history` (owned internally by Brain).
 */
export const TWITCH_QUEUE_REQUEST_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "twitch",
  allowedTypes: Object.freeze(["platform_context", "supplementary_context"] as const)
});

/** Discord contextual RPC initial turn (`startContextualReply`). */
export const DISCORD_CONTEXTUAL_START_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "discord",
  allowedTypes: Object.freeze(["platform_instructions", "event_context"] as const)
});

/** Discord contextual RPC continuation turn (`finishContextualReply`). */
export const DISCORD_CONTEXTUAL_FINISH_POLICY: ContextEntryPolicy = Object.freeze({
  authorizedSource: "discord",
  allowedTypes: Object.freeze(["platform_instructions", "event_context", "conversation_history"] as const)
});

/** Platform-specific generic RPC (`generateText`) policies. */
export const GENERIC_RPC_PLATFORM_POLICIES: Readonly<Record<string, ContextEntryPolicy>> = Object.freeze({
  twitch: Object.freeze({
    authorizedSource: "twitch",
    allowedTypes: Object.freeze(["platform_instructions"] as const)
  }),
  discord: Object.freeze({
    authorizedSource: "discord",
    allowedTypes: Object.freeze(["platform_instructions"] as const)
  })
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateIsoTimestamp(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 64) {
    throw new ContextAuthorizationError(`Invalid context entry ${fieldName} timestamp.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ContextAuthorizationError(`Invalid context entry ${fieldName} timestamp.`);
  }
  return value.trim();
}

function validateScope(value: unknown): ContextScope | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new ContextAuthorizationError("Invalid context entry scope.");
  }
  const scope: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!ALLOWED_SCOPE_KEYS.has(key)) {
      throw new ContextAuthorizationError(`Unauthorized context scope field "${key}".`);
    }
    if (raw === undefined) continue;
    if (typeof raw !== "string" || raw.length > 128) {
      throw new ContextAuthorizationError(`Invalid context scope value for "${key}".`);
    }
    scope[key] = raw;
  }
  return Object.keys(scope).length > 0 ? scope as ContextScope : undefined;
}

function validateMetadata(value: unknown): Readonly<Record<string, ContextMetadataValue>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new ContextAuthorizationError("Invalid context entry metadata.");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_KEYS) {
    throw new ContextAuthorizationError("Context entry metadata exceeds maximum key count.");
  }
  const metadata: Record<string, ContextMetadataValue> = {};
  for (const [key, raw] of entries) {
    if (!key || key.length > 64) {
      throw new ContextAuthorizationError("Invalid context entry metadata key.");
    }
    if (
      raw !== null &&
      typeof raw !== "string" &&
      typeof raw !== "number" &&
      typeof raw !== "boolean"
    ) {
      throw new ContextAuthorizationError(`Invalid context metadata value for "${key}".`);
    }
    if (typeof raw === "string" && raw.length > 256) {
      throw new ContextAuthorizationError(`Context metadata value for "${key}" is too long.`);
    }
    if (typeof raw === "number" && !Number.isFinite(raw)) {
      throw new ContextAuthorizationError(`Context metadata value for "${key}" must be finite.`);
    }
    metadata[key] = raw;
  }
  return Object.keys(metadata).length > 0 ? Object.freeze(metadata) : undefined;
}

/**
 * Determine trust tier solely from Brain's trusted provider identity and
 * validated context type. Untrusted data types never elevate to instruction tier.
 */
export function resolveTrustTier(authorizedSource: string, type: ContextEntryType): ContextTrustTier {
  if (authorizedSource === "brain.persona" && type === "platform_instructions") {
    return "core_instruction";
  }
  if ((authorizedSource === "twitch" || authorizedSource === "discord") && type === "platform_instructions") {
    return "platform_instruction";
  }
  if (type === "conversation_history" || type === "observation") {
    return "untrusted_data";
  }
  if (type === "viewer_language") {
    return authorizedSource === "brain.language" ? "trusted_metadata" : "untrusted_data";
  }
  if (type === "platform_context" || type === "event_context" || type === "supplementary_context") {
    return "trusted_metadata";
  }
  return "untrusted_data";
}

export interface ValidateContextEntriesOptions {
  readonly now?: number;
  /** When true, expired entries are skipped rather than rejected (for optional/cached entries). */
  readonly skipExpired?: boolean;
}

/**
 * Validate and authorize a batch of context entries against a Brain-controlled policy.
 * Rejects unknown/forged privilege keys, wrong contract versions, unauthorized
 * sources (cross-platform injection), and disallowed entry types.
 */
export function validateContextEntries(
  rawEntries: unknown,
  policy: ContextEntryPolicy,
  options: ValidateContextEntriesOptions = {}
): ValidatedContextEntry[] {
  if (rawEntries === undefined || rawEntries === null) {
    return [];
  }
  if (!Array.isArray(rawEntries)) {
    throw new ContextAuthorizationError("Context entries must be an array.");
  }
  const maxEntries = policy.maxEntries ?? MAX_ENTRIES_PER_COLLECTION;
  if (rawEntries.length > maxEntries) {
    throw new ContextAuthorizationError(`Context entries exceed maximum limit of ${maxEntries}.`);
  }

  const now = options.now ?? Date.now();
  const skipExpired = options.skipExpired ?? true;
  const validated: ValidatedContextEntry[] = [];

  for (const raw of rawEntries) {
    if (!isPlainObject(raw)) {
      throw new ContextAuthorizationError("Each context entry must be an object.");
    }

    for (const key of Object.keys(raw)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        throw new ContextAuthorizationError(
          `Disallowed context entry field "${key}". Trust and priority cannot be self-declared.`
        );
      }
    }

    if (raw.version !== CONTEXT_CONTRACT_VERSION) {
      throw new ContextAuthorizationError(
        `Unsupported context contract version: ${String(raw.version)}.`
      );
    }

    if (typeof raw.source !== "string" || !raw.source.trim()) {
      throw new ContextAuthorizationError("Context entry is missing a valid source.");
    }
    const source = raw.source.trim();
    if (source !== policy.authorizedSource) {
      throw new ContextAuthorizationError(
        `Unauthorized context source "${source}" for provider boundary "${policy.authorizedSource}".`
      );
    }

    if (typeof raw.type !== "string" || !Object.prototype.hasOwnProperty.call(MAX_CONTENT_LENGTH_BY_TYPE, raw.type)) {
      throw new ContextAuthorizationError(`Unknown context entry type "${String(raw.type)}".`);
    }
    const type = raw.type as ContextEntryType;
    if (!policy.allowedTypes.includes(type)) {
      throw new ContextAuthorizationError(
        `Context type "${type}" is not authorized for source "${policy.authorizedSource}".`
      );
    }

    if (typeof raw.content !== "string") {
      throw new ContextAuthorizationError(`Context entry "${type}" content must be a string.`);
    }
    const allowEmpty = policy.allowEmptyContentTypes?.includes(type) === true;
    const trimmed = raw.content.trim();
    const maxLen = policy.maxContentLengthByType?.[type] ?? MAX_CONTENT_LENGTH_BY_TYPE[type];
    if ((!allowEmpty && !trimmed) || raw.content.length > maxLen) {
      if (type === "platform_instructions") {
        const detail = !trimmed
          ? "content is empty"
          : `content length ${raw.content.length} exceeds max ${maxLen}`;
        throw new ContextAuthorizationError(
          `Invalid trusted platformInstructions from "${source}" (${detail}). Set a non-empty platform instruction string (max ${maxLen} characters) in the calling adapter's private configuration; see docs/CONFIGURATION.md.`
        );
      }
      throw new ContextAuthorizationError(
        `Invalid content length for context entry type "${type}" from "${source}" (length ${raw.content.length}, max ${maxLen} characters).`
      );
    }

    let mechanism: ContextProductionMechanism | undefined;
    if (raw.mechanism !== undefined) {
      if (typeof raw.mechanism !== "string" || !ALLOWED_MECHANISMS.has(raw.mechanism as ContextProductionMechanism)) {
        throw new ContextAuthorizationError(`Invalid context mechanism "${String(raw.mechanism)}".`);
      }
      mechanism = raw.mechanism as ContextProductionMechanism;
    }

    const observedAt = validateIsoTimestamp(raw.observedAt, "observedAt");
    const expiresAt = validateIsoTimestamp(raw.expiresAt, "expiresAt");
    if (expiresAt && Date.parse(expiresAt) <= now) {
      if (skipExpired) {
        continue;
      }
      throw new ContextAuthorizationError(`Required context entry "${type}" from "${source}" has expired.`);
    }

    const scope = validateScope(raw.scope);
    const metadata = validateMetadata(raw.metadata);

    const entry: ContextEntry = {
      version: CONTEXT_CONTRACT_VERSION,
      source,
      type,
      content: trimmed,
      ...(mechanism ? { mechanism } : {}),
      ...(observedAt ? { observedAt } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(scope ? { scope } : {}),
      ...(metadata ? { metadata } : {})
    };

    validated.push({
      entry,
      authorizedProvider: policy.authorizedSource,
      trustTier: resolveTrustTier(policy.authorizedSource, type)
    });
  }

  return validated;
}

/**
 * Resolve the authorized context policy for a `generateText` caller platform.
 * Unknown or omitted platforms cannot supply `contextEntries`.
 */
export function resolveGenericRpcPolicy(platform: string | undefined): ContextEntryPolicy {
  if (!platform || !Object.prototype.hasOwnProperty.call(GENERIC_RPC_PLATFORM_POLICIES, platform)) {
    throw new ContextAuthorizationError(
      `Context entries on generateText require an authorized platform ("twitch" or "discord"); received "${String(platform ?? "")}".`
    );
  }
  return GENERIC_RPC_PLATFORM_POLICIES[platform];
}
