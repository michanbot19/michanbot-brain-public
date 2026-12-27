# AI Model Fallback, Quota Handling & Rate Limits

> Back to [MiChanBot Brain README](../../README.md)

Brain is built to stay reliable on low-cost and free tiers by failing over between Gemini models automatically and throttling abuse before spending tokens.

## How it works

### Model fallback & quota pauses
1. Brain tries `GEMINI_MODEL` first, then `GEMINI_FALLBACK_MODEL`.
2. Each model call has a **30-second timeout** and up to **2 attempts** (with a 1.5s retry delay) for network errors or transient 5xx responses (`500`, `502`, `503`, `504`, `524`).
3. On **HTTP 429**, Brain parses Gemini's error metadata to classify:
   - **Temporary rate limit (RPM):** Pauses that model in KV (`gemini_quota_pause:<model>`) for Gemini's `RetryInfo` duration or **60 seconds** by default, then immediately tries the fallback model.
   - **Daily quota limit (RPD):** Pauses that model in KV for **24 hours** (`86400s`, or `RetryInfo`), then immediately tries the fallback model.
4. **If all configured models are unavailable:**
   - **Temporary rate limit:** Requeues the job in Cloudflare Queues with a delay until the earliest pause expires (`max_retries: 3`).
   - **Daily quota exhausted:** Acknowledges and drops the message cleanly so it does not loop or burn queue retries.

### Abuse rate limits
Before calling Gemini, Brain checks two Cloudflare Rate Limiting bindings on every `processTwitchMessage()` delivery attempt—including Queue retries, so an earlier failure before reaching Brain (such as a Twitch context lookup or RPC error) can never bypass rate limiting. Within the same processing attempt, the trusted broadcast-language continuation (`broadcastLanguageLookup` with `skipRateLimit: true`) is exempted so a cold-start language lookup does not charge the rate limiter twice:
- **Per-user limiter (`USER_RATE_LIMITER`):** Checked first so one spammer cannot block the whole channel. Default template: **10 replies / 60 seconds** per user.
- **Per-channel limiter (`CHANNEL_RATE_LIMITER`):** Default template: **30 replies / 60 seconds** per channel.

Rate-limited requests are acknowledged and silently skipped.

## Configuration & defaults

| Setting | Default | Description |
| --- | --- | --- |
| `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL` | Required | Primary and backup Gemini model IDs |
| `USER_RATE_LIMITER` | `10` per `60s` (`wrangler.example.jsonc`) | Per-user generation cap |
| `CHANNEL_RATE_LIMITER` | `30` per `60s` (`wrangler.example.jsonc`) | Per-channel generation cap |
| `MODULE_MODEL_SELECTION` / `MODULE_QUOTA` | `"gemini-quota"` / `"gemini-kv"` | Quota-aware selection and KV pause store (`BRAIN_CONFIG` binding; legacy `MICHANBOT_CONFIG` also accepted) |

## Limitations & edge cases

- **Silent during full daily quota exhaustion:** Once both primary and fallback models hit their daily Gemini limits, the bot stops replying until a pause expires or another model is configured.
- **Shared quota across all features:** Chat replies, Channel Points redemptions, Follower Greetings, Break Reminders, and `/admin → Debug` live tests all draw from the same Gemini API key and rate limits.
- **Cloudflare Free Plan message cap:** Very busy streams can hit Cloudflare Queues Free limits (10,000 ops/day ≈ ~3,300 chat messages/day).
- **Provider eligibility & regional terms:** Under Google's Gemini API Additional Terms of Service, operators must be **18+**, the API **cannot** be used in services directed towards or likely to be accessed by individuals under 18, and **Paid Services** are required when serving users in the EEA, Switzerland, or the UK—see [PRIVACY.md](../../PRIVACY.md).
- **Eventually consistent limits & conservative retry accounting:** Cloudflare KV pause flags and Rate Limiting bindings are edge-distributed/eventually consistent, so brief bursts across edge locations may slightly exceed configured thresholds. Because Brain enforces rate limits conservatively on Queue retries (without tracking extra per-message state), a message that fails transiently *after* passing rate limiting and is retried by Cloudflare Queues counts against the rate-limit window again on the retry attempt.
- **Silent by default during failures (opt-in diagnostic reply on Twitch):** Dropped or failed Twitch replies (rate limit, daily quota, Gemini errors, configuration failures, or delivery failures) are always logged to Cloudflare Worker Observability Logs and remain silent in chat by default. Brain returns structured, secret-free `diagnosticFailure` metadata from `processTwitchMessage()` *(or calls `TWITCH_SERVICE.deliverDiagnosticFailure(...)` in legacy Queue mode)* so `michanbot-twitch` can post a concise failure reason only if **Developer → Diagnostic Reply** (`TWITCH_CONFIG["diagnostic_reply"]`, OFF by default) is turned ON in `/admin` (deduplicated per message ID for 1 hour in Twitch D1 `twitch_message_dedup`, physically cleaned up daily within ~25 hours; never triggered on ordinary chat or `!` commands). Because a diagnostic notice may be posted before requeuing **retryable** failures (such as temporary Gemini HTTP 429 or transient generation/delivery errors), a diagnostic notice may appear in Twitch chat **before** a subsequent Queue retry succeeds and posts the normal reply.

## Related docs

- [Model Selection Module](../MODEL_SELECTION_MODULE.md)
- [Quota Module](../QUOTA_MODULE.md)
- [Privacy Policy](../../PRIVACY.md)
