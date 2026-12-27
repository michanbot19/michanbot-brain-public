# Core Personality & Context Assembly

> Back to [MiChanBot Brain README](../../README.md)

Brain assembles every Gemini prompt from strictly separated trust tiers so your bot keeps a consistent identity while resisting prompt injection from untrusted chat messages.

## How it works

1. **Two-layer persona:**
   - **Core Persona (`BRAIN_CONFIG` KV key `gemini:persona:core`; legacy `MICHANBOT_CONFIG` binding also supported):** Platform-agnostic character identity, tone, values, and safety rules.
   - **Platform Instructions (supplied by the calling adapter):** Trusted platform-specific rules—for Twitch, this includes your `/admin → Core` instructions, verified live/offline/unknown stream status, and optionally the verified usable emote list.
2. **Context assembly & trust boundaries:**
   - Trusted metadata (broadcaster handle, author role—broadcaster vs. viewer, Shared Chat origin, configured reward/follow directive, verified emote meanings) is placed in labeled sections.
   - Untrusted viewer input (current message, recent chat history, native Reply parent text, redemption user input) is sanitized and explicitly framed as untrusted data—never instructions.
   - For Twitch messages, Brain places the authoritative current message author immediately alongside their message and explicitly distinguishes the current author, replied-to message author, original `@recipient` prefixed on a replied-to message, thread starter (when present), and other participants in shared chat history.
   - When a viewer uses Twitch's native **Reply** feature, the replied-to message is prioritized as conversational context while instructing the model not to transfer another participant's identity, nickname, or personal details onto the current author (and to reply naturally without a name when attribution is uncertain).
3. **Output constraints:**
   - Generation uses `temperature: 0.8` and `maxOutputTokens: 250` (`350` for one-time cold-start language introductions).
   - Outbound text is sanitized and bounded to **250 characters** (`350` for cold-start intros, always kept below Twitch's 500-character limit after adding `@username `).

## Configuration & defaults

| Setting | Default / Limit | Description |
| --- | --- | --- |
| `BRAIN_CONFIG["gemini:persona:core"]` | Required (no default) | Core character instructions *(legacy `MICHANBOT_CONFIG` binding also accepted)* |
| Adapter `platformInstructions` | Required, max **12,000 chars** | Platform instructions including adapter context block |
| Reply length limit | **250 chars** (**350** for cold-start intro) | Outbound character cap before Twitch delivery |

## Limitations & edge cases

- **No default personality fallback:** If `gemini:persona:core` or adapter `platformInstructions` is missing or empty, Brain fails closed instead of inventing a generic bot personality.
- **No vision, audio, or live web search:** Brain only sees text, basic stream live/offline status, and recent chat history.
- **AI output is probabilistic:** Prompt framing strongly mitigates prompt injection, rule drift, and participant mix-ups, but LLM responses are not 100% deterministic and can occasionally be cut short near the 250-character / 250-token cap.
- **Best-effort participant attribution without nickname storage:** Original recipient detection relies on the leading `@username` prefix in the replied-to message (such as Twitch delivery's `@username ` prefix on bot replies) and recent short-term chat history—there is no separate nickname or identity-resolution database, so unprefixed messages or ambiguous multi-viewer nicknames may cause the bot to omit names or occasionally misread third-party references.
- **Safety blocks drop silently:** If Gemini returns an empty response or blocks output for safety (`finishReason: SAFETY` / `PROHIBITED_CONTENT`), Brain treats it as non-retryable and drops the reply rather than posting an error in chat.
- **Private Worker only:** Brain disables `workers_dev` and `preview_urls` and only accepts calls via private Service Bindings (and legacy Cloudflare Queues during transitional cutovers).

## Related docs

- [Context Providers Architecture](../CONTEXT_PROVIDERS.md)
- [Persona Migration](../PERSONA_MIGRATION.md)
- [Configuration Reference](../CONFIGURATION.md)
