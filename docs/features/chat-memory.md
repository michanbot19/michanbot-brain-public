# Short-Term Chat Memory

> Back to [MiChanBot Brain README](../../README.md)

Brain keeps a rolling, privacy-first buffer of recent Twitch chat in Cloudflare D1 (`CHAT_MEMORY_DB`) so replies feel natural in context without building long-term user profiles.

## How it works

- **What is saved:** Ordinary Twitch chat messages (including `@mentions` and `!` commands) are stored in `chat_messages` (`INSERT OR IGNORE` by `message_id`), truncated to **500 characters**.
- **What is NOT saved:** Channel Points redemptions, Follower Greetings, `/admin → Debug` test messages, and **the bot's own outgoing replies** (which Twitch EventSub normalization filters out by `botId`).
- **Context window per reply:** Loads up to **20 messages** from the last **5 minutes** in the same channel (excluding the triggering message).
- **Wider language lookup:** When language detection needs user history, Brain can inspect up to **10 messages** from that viewer within the **24-hour** read cutoff.
- **Automatic table setup:** Brain automatically creates `chat_messages` and its indexes (`CREATE TABLE IF NOT EXISTS`) on first D1 access (memoized per Worker isolate), so browser-setup users do not need to run SQL migrations manually. Versioned SQL files under `migrations/` remain available for CLI workflows.
- **Automatic cleanup:** A daily Cron (`0 18 * * *` UTC) deletes `chat_messages` older than 24 hours (so physical rows are purged within ~48 hours) and deletes `viewer_language_state` rows untouched for more than **180 days**.
- **Graceful degradation:** Chat memory is optional. If D1 is temporarily unavailable, Brain logs a warning and still generates replies without historical context.

## Configuration & defaults

| Setting | Default | Description |
| --- | --- | --- |
| `MODULE_MEMORY` | `"d1"` (`"disabled"` to turn off) | Enables or disables chat memory reads/writes |
| `MODULE_MEMORY_CLEANUP` | `"d1"` (`"disabled"` to turn off) | Daily retention purge cron (`0 18 * * *` UTC) |
| Context window | **5 minutes**, max **20 messages** | Policy constant in `src/config.ts` |
| Read cutoff & purge | **24-hour** read cutoff; purged within **~48 hours** | Enforced by query cutoff + daily `0 18 * * *` UTC cron |

## Limitations & edge cases

- **No cross-stream or long-term memory:** Messages older than 5 minutes are not included in conversational context, and reads never extend past 24 hours.
- **Bot's own replies are not in `chat_messages`:** Because the bot ignores its own EventSub chat events, multi-turn back-and-forth relies on viewers' messages and Twitch's native Reply parent (`parent_message_body`), not a transcript of what the bot previously said.
- **Fast chats push out older context quickly:** In very active chats (>20 messages in 5 minutes), only the 20 most recent messages are included.
- **Messages over 500 characters are clipped** when saved to D1.
- **Twitch-only:** Discord uses its own on-demand REST history lookup and never writes to Brain's D1 `chat_messages` table.

## Related docs

- [Privacy Policy](../../PRIVACY.md)
- [Module Architecture](../MODULES.md)
