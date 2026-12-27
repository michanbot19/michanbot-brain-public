# MiChanBot Context Provider Architecture

This document describes the Context Provider pattern introduced across `michanbot-brain`, `michanbot-twitch`, and `michanbot-discord`, the trust and authorization boundaries enforced by Brain, the backward-compatible deployment sequence, and how future optional or asynchronous providers can be added safely.

## 1. Decentralized Context Ownership

Each service owns production of its domain-specific context while Brain owns validation, trust enforcement, instruction hierarchy, and final model-request assembly:

| Service | Owned Context | Production Mechanism |
| --- | --- | --- |
| `michanbot-twitch` | Twitch instructions + verified stream status (`platform_instructions`), broadcaster channel & Shared Chat context (`platform_context`), matched channel emotes (`supplementary_context`), break reminder live instructions (`platform_instructions`) | Trusted `platformContextEntries` passed on `processTwitchMessage()` / `diagnoseTwitchReply()`, request-provided `contextEntries` on Queue messages and `generateText` *(legacy pull RPCs `getContextEntries()` / `getBrainInstructions()` retained only for rolling cutovers)* |
| `michanbot-discord` | Discord instructions (`platform_instructions`), native reply parent availability (`event_context`), bounded on-demand REST history (`conversation_history`) | Request-provided `contextEntries` on `generateText` / `startContextualReply` and on-demand `conversation_history` on `finishContextualReply` |
| `michanbot-brain` | Core personality (`brain.persona` KV), chat memory (`brain.memory` D1), language detection & cold-start adaptation (`brain.language`), context authorization policies, and Gemini request assembly | Internal on-demand providers + centralized Context Assembler (`src/context/`) |

## 2. Common Context Contract (v1)

Services communicate using a lightweight, versionable structural contract without requiring a shared package or extra repository:

```ts
export const CONTEXT_CONTRACT_VERSION = 1 as const;

export type ContextEntryType =
  | "platform_instructions"
  | "platform_context"
  | "event_context"
  | "supplementary_context"
  | "conversation_history"
  | "viewer_language"
  | "observation";

export interface ContextEntry {
  readonly version: 1;
  readonly source: string;
  readonly type: ContextEntryType;
  readonly content: string;
  readonly mechanism?: "request" | "on_demand" | "cached";
  readonly observedAt?: string; // ISO-8601
  readonly expiresAt?: string;  // ISO-8601
  readonly scope?: {
    readonly platform?: string;
    readonly channelId?: string;
    readonly userId?: string;
    readonly messageId?: string;
  };
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
}
```

### Design invariants

- **No self-declared trust or priority**: `ContextEntry` intentionally has no `trusted`, `trustTier`, `priority`, or `role` fields. Brain's validator (`src/context/policy.ts`) rejects any unknown or privilege-escalation fields (`ContextAuthorizationError`).
- **Platform- and model-agnostic**: The contract is not coupled to Twitch, Discord, or Gemini.

## 3. Trust Boundaries and Authorization Policy

Brain maps `(calling transport / authorized provider identity, entry.type)` to a `ContextTrustTier` strictly in trusted application code (`src/context/policy.ts`):

| Entrypoint / Transport | Authorized `source` | Allowed `type`s | Trust Tier |
| --- | --- | --- | --- |
| Internal Core Persona (`brain.persona`) | `brain.persona` | `platform_instructions` | `core_instruction` |
| Twitch private RPC (`processTwitchMessage` `platformContextEntries`, or legacy `TWITCH_SERVICE`) | `twitch` | `platform_instructions` | `platform_instruction` |
| Twitch Queue message `contextEntries` | `twitch` | `platform_context`, `supplementary_context` | `trusted_metadata` (sanitized) |
| Generic RPC `generateText` (`platform: "twitch"`) | `twitch` | `platform_instructions` | `platform_instruction` |
| Generic RPC `generateText` (`platform: "discord"`) | `discord` | `platform_instructions` | `platform_instruction` |
| Discord `startContextualReply` | `discord` | `platform_instructions`, `event_context` | `platform_instruction` / `trusted_metadata` |
| Discord `finishContextualReply` | `discord` | `platform_instructions`, `event_context`, `conversation_history` | `platform_instruction` / `trusted_metadata` / `untrusted_data` |
| Internal Memory (`brain.memory`) | `brain.memory` | `conversation_history` | `untrusted_data` |
| Internal Language (`brain.language`) | `brain.language` | `viewer_language` | `trusted_metadata` |

Key security properties enforced by Brain:

1. **No cross-platform injection**: `source: "discord"` is rejected on Twitch paths, and `source: "twitch"` is rejected on Discord paths (including `startContextualReply` / `finishContextualReply`, even if a caller sets `platform: "twitch"`).
2. **No instruction smuggling through queues or history**: Twitch Queue message `contextEntries` cannot supply `platform_instructions` (those must come via the separate trusted `platformContextEntries` field on the private `processTwitchMessage()` RPC, or legacy `TWITCH_SERVICE` RPC). `conversation_history` and `observation` always receive `trustTier: "untrusted_data"` and can never be placed into `systemInstruction`.
3. **No ambiguous dual-format smuggling**: When a transitional caller supplies both a legacy field (e.g., `platformInstructions`, `supplementaryContext`, `messages`) and the corresponding v1 `contextEntries` item, Brain deduplicates them only when they match and fails closed (`ContextAuthorizationError`) if they conflict.

## 4. Backward Compatibility & Safe Deployment Sequence

Twitch, Discord, and Brain remain independently deployable. No simultaneous deployment is required.

### Compatibility matrix

- **One-way Twitch + Standalone Brain (current default):** `michanbot-twitch` owns its Cloudflare Queue and passes trusted `platformContextEntries` directly on `processTwitchMessage()` / `diagnoseTwitchReply()` (with `platform_context` and `supplementary_context` on the queued message). Brain validates all `contextEntries` and never needs a reverse `TWITCH_SERVICE` binding.
- **Legacy transitional cutovers:** Brain's legacy Queue consumer still supports pulling `getContextEntries()` / `getBrainInstructions()` from `TWITCH_SERVICE` (or `MICHANBOT_TWITCH`) and deduplicating against legacy fields until cutover completes.

### Recommended rolling deployment order

1. **Deploy standalone `michanbot-brain` first**: Gains `processTwitchMessage()`, `finalizeTwitchDelivery()`, and v1 `contextEntries` validation/assembly while remaining backward-compatible with legacy adapters.
2. **Deploy `michanbot-twitch` second**: Consumes its own Queue, passes trusted `platformContextEntries` on `processTwitchMessage()`, attaches v1 `platform_context` / `supplementary_context` entries on queued messages, and attaches v1 `platform_instructions` on break reminders.
3. **Deploy `michanbot-discord` third (optional)**: Attaches v1 `platform_instructions`, `event_context`, and `conversation_history` entries alongside legacy fields.
4. **Future cleanup**: Legacy duplicate fields (`platformInstructions`, `supplementaryContext`, `getBrainInstructions`) and Brain's transitional Queue consumer can be retired once no running Worker depends on them.

## 5. Intentional Behavior-Preservation Boundaries

To guarantee strict no-op behavior preservation and retain Brain's untrusted-input sanitization guarantees:

- **Twitch `reply`, `redemption`, and `follow` event data**: Remain structured fields on `NormalizedMessage` rather than pre-rendered strings from Twitch, because they combine trusted owner directives (`redemption.prompt`, `follow.prompt`) with untrusted viewer text (`reply.parentMessageText`, `redemption.userInput`) that Brain must sanitize and also inspect for language detection and queue routing.
- **Discord contextual system framing and tool declarations**: Remain inside `assembleDiscordContextualRequest` in `michanbot-brain` so the exact pre-migration Gemini `systemInstruction` wording, `TOOL_DECLARATIONS`, and continuation verification (`sanitizeContinuationParts`) remain byte-for-byte unchanged.

## 6. Adding Future Optional and Asynchronous Context Providers

Brain's `ContextProvider<TRequest>` interface (`src/context/types.ts`) and `collectValidatedContext()` orchestrator (`src/context/providers.ts`) support four consumption policies:

- `required`: Failure aborts generation (e.g., `brain.persona`, platform instructions).
- `optional_bounded`: Optional on-demand lookup with an explicit latency budget (`maxLatencyMs`); failures or timeouts degrade cleanly to empty context without blocking replies.
- `cache_only`: Reads pre-computed context from a cache or store populated asynchronously outside the response lifecycle; never waits for fresh analysis or an external connection.
- `on_demand`: Triggered explicitly only when needed (e.g., bounded history lookup).

### Example: Introducing an asynchronous visual-awareness provider

A future visual-awareness producer (for example, an external local service analyzing periodic stream snapshots) should follow this pattern:

1. **Decoupled production**: Run analysis independently of chatbot turns and write short, sanitized text observations with `observedAt` and a tight `expiresAt` TTL into a cache/store readable by Brain. Never require the chatbot reply path to wait for live inference or an active local connection.
2. **Register a `cache_only` provider in Brain**:
   - Implement `ContextProvider<TRequest>` with `mechanism: "cached"`, `policy: "cache_only"`, and `allowedTypes: ["observation"]`.
   - `collect()` performs a non-blocking cache read and returns `[]` if absent, stale, or unavailable.
3. **Enforce strict trust & expiration**:
   - Brain's `validateContextEntries()` automatically drops entries whose `expiresAt <= now` when `policy !== "required"`.
   - `resolveTrustTier(source, "observation")` always assigns `trustTier: "untrusted_data"` so visual observations are sanitized via `sanitizeUntrustedPromptText()` and injected only into an explicitly delimited untrusted user-context section—never into `systemInstruction`.
4. **Preserve failure isolation**:
   - `collectValidatedContext()` catches operational failures from `cache_only` / `optional_bounded` providers while still failing closed on `ContextAuthorizationError` (policy violations) and `required` providers.
   - If the external producer is offline, disconnected, or slow, normal Twitch and Discord responses continue uninterrupted.
