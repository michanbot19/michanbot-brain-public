/**
 * Common, versionable Context Provider contract for MiChanBot.
 *
 * Intentionally decoupled from Twitch, Discord, Gemini, or any external
 * provider implementation. Trust tiers and instruction priority are NEVER
 * self-declared on wire entries; Brain's policy layer assigns them strictly
 * from trusted caller/transport identity.
 */

export const CONTEXT_CONTRACT_VERSION = 1 as const;

export type ContextEntryType =
  | "platform_instructions"
  | "platform_context"
  | "event_context"
  | "supplementary_context"
  | "conversation_history"
  | "viewer_language"
  | "observation";

export type ContextProductionMechanism =
  | "request"
  | "on_demand"
  | "cached";

/**
 * Consumption policy extension point for current and future providers:
 * - `required`: must succeed for generation to proceed (e.g. core persona, platform instructions)
 * - `optional_bounded`: optional retrieval with bounded latency (future providers)
 * - `cache_only`: read-only consumption from pre-populated cache/store (future async providers)
 * - `on_demand`: fetched synchronously only when needed (e.g. Discord history tool lookup)
 */
export type ContextConsumptionPolicy =
  | "required"
  | "optional_bounded"
  | "cache_only"
  | "on_demand";

/**
 * Trust tier assigned exclusively by Brain's internal policy validator.
 * Never accepted from caller-provided metadata.
 */
export type ContextTrustTier =
  | "core_instruction"
  | "platform_instruction"
  | "trusted_metadata"
  | "untrusted_data";

export interface ContextScope {
  readonly platform?: string;
  readonly channelId?: string;
  readonly userId?: string;
  readonly messageId?: string;
}

export type ContextMetadataValue = string | number | boolean | null;

export interface ContextEntry {
  readonly version: typeof CONTEXT_CONTRACT_VERSION;
  readonly source: string;
  readonly type: ContextEntryType;
  readonly content: string;
  readonly mechanism?: ContextProductionMechanism;
  readonly observedAt?: string;
  readonly expiresAt?: string;
  readonly scope?: ContextScope;
  readonly metadata?: Readonly<Record<string, ContextMetadataValue>>;
}

export interface ValidatedContextEntry {
  readonly entry: ContextEntry;
  readonly authorizedProvider: string;
  readonly trustTier: ContextTrustTier;
}

export interface ContextProvider<TRequest = unknown> {
  readonly id: string;
  readonly mechanism: ContextProductionMechanism;
  readonly policy: ContextConsumptionPolicy;
  readonly allowedTypes: readonly ContextEntryType[];
  /** Optional latency bound metadata for future optional_bounded providers. */
  readonly maxLatencyMs?: number;
  /** Optional Brain-controlled per-type content length overrides. */
  readonly maxContentLengthByType?: Readonly<Partial<Record<ContextEntryType, number>>>;
  collect(request: TRequest): Promise<readonly ContextEntry[]> | readonly ContextEntry[];
}

export class ContextAuthorizationError extends Error {
  readonly code = "CONTEXT_AUTHORIZATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ContextAuthorizationError";
  }
}
