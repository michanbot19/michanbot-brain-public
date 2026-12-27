# Privacy & Data Retention Policy

MiChanBot Brain processes chat messages and events from connected platform adapters (such as Twitch and optional Discord) to generate conversational replies using the Google Gemini API.

## What data is processed and stored

1. **Short-lived D1 chat memory (`CHAT_MEMORY_DB`, `chat_messages`)** — When `MODULE_MEMORY` is set to `"d1"`, Brain stores **all ordinary eligible channel chat messages** delivered through the Queue (not only direct `@mentions` — including ordinary channel chat and `!` commands, before mention filtering runs) with:
   - `message_id` (platform message identifier)
   - `platform` (for example `"twitch"`)
   - `channel_id` (channel/room identifier)
   - `username` (display/login handle at the time of the message)
   - `message_text` (truncated to a maximum of 500 Unicode characters)
   - `created_at` (Unix epoch timestamp in milliseconds)
   Follower greeting and Channel Points redemption events are **not** inserted into `chat_messages`. When `MODULE_MEMORY` is set to `"disabled"`, no chat messages are read from or written to D1.

2. **Minimal viewer language adaptation state (`CHAT_MEMORY_DB`, `viewer_language_state`)** — Only written when `LANGUAGE_ADAPTATION_ENABLED` is `"true"` and a viewer directly interacts with the bot (mentions, Channel Points redemptions, or new-follower greeting events — never for passive viewers/lurkers). Stores only:
   - `platform`, `channel_id`, `user_id`
   - `established_language` (ISO 639-1 code derived strictly from meaningful viewer-provided messages; never promoted from guessed hints)
   - `broadcast_language_hint`, `broadcast_language_status`, `broadcast_language_fetched_at`, `broadcast_language_expires_at` (cache of Twitch's public `broadcaster_language` from `GET /helix/channels`, TTL configurable via `LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS`, default 7 days — never biographies, follows, or location)
   - `language_introduction_sent` (one-time boolean latched only after chat delivery succeeds) and short-lived in-flight claim metadata (`language_introduction_claim_id`, `language_introduction_claimed_at`)
   - `updated_at`
   No chat message text or usernames are stored in `viewer_language_state`.

3. **Core persona & quota state (`BRAIN_CONFIG` KV; legacy `MICHANBOT_CONFIG` also supported)** — Stores operator-authored character instructions (`gemini:persona:core`) and short-lived per-model Gemini rate-limit / daily-quota pause timestamps (`gemini_quota_pause:<model>`) with automatic TTL expiration. No chat message text is stored in KV.

4. **Application diagnostics & Cloudflare operational logs** — Application logs (`src/diagnostics.ts`) use a strict field allowlist (`messageId`, `stage`, `reason`, `model`, `status`, token counts, latency, and non-PII language resolution metadata such as ISO code, source, confidence, cache status, and introduction flag). Chat text, usernames, user IDs, prompts, persona instructions, and API keys are omitted from application diagnostics.
   - **Optional Twitch Diagnostic Reply hook (`TWITCH_SERVICE.deliverDiagnosticFailure`; legacy `MICHANBOT_TWITCH` also supported):** When a queued Twitch reply fails (rate limit, daily quota, Gemini error, configuration error, or delivery failure), Brain notifies `michanbot-twitch` over the private service binding with structured failure metadata (`platform`, `channelId`, `userId`, `username`, `messageId`, `stage`, `reason`, allowlisted config/error detail, HTTP `status`, and `retryable`)—never API keys, tokens, prompts, or persona text. `michanbot-twitch` stays silent in chat unless the operator explicitly enabled `/admin → Developer → Diagnostic Reply` (`TWITCH_CONFIG["diagnostic_reply"]`, OFF by default), in which case Twitch deduplicates the diagnostic notice in its own D1 `twitch_message_dedup` table (1-hour logical expiry, physically purged daily within ~25 hours). For retryable failures, a diagnostic message may be posted before a later Queue retry succeeds and posts the normal reply.
   - **Important:** `wrangler.example.jsonc` enables Cloudflare Workers observability logs (`observability.logs.persist: true`, `invocation_logs: true`). Cloudflare operational/invocation logs (request metadata, timestamps, Worker logs) are managed and retained by Cloudflare separately from local D1 retention, under your Cloudflare account settings and Cloudflare's terms.

## Retention and automatic deletion

- **Active read cutoffs:**
  - Conversational context reads only messages from the last **5 minutes** (`CONFIG.memoryWindowMs`, up to 20 messages) in the same `platform` and `channel_id`.
  - Viewer language resolution (`loadUserChatMemory()`) may also read up to 10 of that user's own messages within a strict **24-hour** read cutoff (`CONFIG.retentionMs`). Expired rows are never read by application queries even before background cleanup runs.
- **Physical D1 deletion window (up to ~48 hours for chat messages):**
  - The scheduled Cloudflare Cron Trigger runs **once daily** at `0 18 * * *` UTC (`wrangler.example.jsonc`).
  - When `MODULE_MEMORY_CLEANUP` is `"d1"`, `purgeExpiredMessages()` deletes `chat_messages` rows with `created_at < now - 24 hours`. Because cleanup runs once every 24 hours, a row written shortly after the daily run can physically remain in D1 for **nearly 48 hours** before the next scheduled purge removes it.
  - When `MODULE_MEMORY_CLEANUP` is `"d1"` or `LANGUAGE_ADAPTATION_ENABLED` is `"true"`, `purgeExpiredViewerLanguageState()` deletes `viewer_language_state` rows untouched for more than **180 days** (so physical storage can last up to **~181 days** depending on cron timing).
  - Never disable `MODULE_MEMORY_CLEANUP` while `MODULE_MEMORY="d1"` unless you run your own scheduled purge.

## Third-party processing & upstream terms

When a viewer interacts with the bot (mentions, replies, Channel Points redemptions, enabled follower greetings, or optional Discord mentions/bounded channel history), the current message/event prompt, recent context (up to 20 Twitch messages within 5 minutes, or bounded on-demand Discord history when enabled), and persona instructions are sent over HTTPS to the **Google Gemini API** (`generativelanguage.googleapis.com`). When `LANGUAGE_ADAPTATION_ENABLED="true"` and `LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED="true"`, Brain may also ask `michanbot-twitch` to read a viewer's public `broadcaster_language` from the **Twitch Helix API**.

Operators deploying this Worker are responsible for reviewing upstream provider eligibility, retention, and data-handling terms — in particular:

- **Google Gemini API Additional Terms of Service** (<https://ai.google.dev/gemini-api/terms>):
  - **Age requirements & under-18 restriction:** Operators must be **18 years of age or older** to use the Gemini API. In addition, Google's terms prohibit using the Gemini API as part of any website, application, or other service ("API Client") that is **directed towards or likely to be accessed by individuals under the age of 18**. Operators are responsible for evaluating their Twitch channel, Discord server, and audience/age-gating settings before enabling Gemini-backed replies.
  - **Regional Paid Services requirement:** Google's terms restrict operators to **Paid Services** when making API clients available to users in the **European Economic Area (EEA), Switzerland, or the United Kingdom**.
  - **Unpaid vs Paid data handling:** On **Unpaid Services** (free tier without an active Cloud Billing account, outside EEA/CH/UK), Google may use submitted prompts and generated responses to provide, improve, and develop its products (including de-identified human review), and warns not to submit sensitive, confidential, or personal information. On **Paid Services** (Cloud project with active billing), Google does not use prompts/responses to improve products and logs them only for a limited period for abuse monitoring and legal compliance.
- **Cloudflare & platform adapters:** Cloudflare Workers/D1/KV/Queues/Logs, Twitch, and (if deployed) Discord each apply their own operational retention and privacy policies outside Brain's D1 tables.

## User data deletion

Operators can delete stored chat history or viewer language state at any time using Wrangler and Cloudflare IAM authentication (or programmatically via `deleteUserChatMemory()` / `clearChatMemory()` in `src/memory.ts` and `deleteViewerLanguageState()` in `src/viewer-language-state.ts`):

```sh
# Delete all stored messages for a specific username on a platform:
npx wrangler d1 execute CHAT_MEMORY_DB --remote \
  --command "DELETE FROM chat_messages WHERE platform = 'twitch' AND LOWER(username) = LOWER('<username>')"

# Delete viewer language adaptation state for a specific user ID:
npx wrangler d1 execute CHAT_MEMORY_DB --remote \
  --command "DELETE FROM viewer_language_state WHERE platform = 'twitch' AND user_id = '<user-id>'"

# Delete all stored messages for a channel:
npx wrangler d1 execute CHAT_MEMORY_DB --remote \
  --command "DELETE FROM chat_messages WHERE platform = 'twitch' AND channel_id = '<channel-id>'"
```
