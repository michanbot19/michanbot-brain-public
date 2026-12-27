# Brain memory & module architecture

In the one-way `Twitch → Brain` architecture, `michanbot-twitch` owns Cloudflare Queue production/consumption and calls Brain's private `processTwitchMessage()` and `finalizeTwitchDelivery()` RPCs over a Service Binding. Brain validates normalized messages, manages short-term D1 memory (when enabled), runs language detection/adaptation, calls Gemini with quota-aware model fallback, and returns the generated reply (or retry/drop decision) for `michanbot-twitch` to deliver locally. *(Brain's legacy `queue()` consumer remains temporarily available for rolling production cutovers.)* Message deduplication is owned by `michanbot-twitch` (in D1 `twitch_message_dedup`).

## Module configuration

All module selectors must be set explicitly in `wrangler.jsonc` `vars` (omitting them throws `ConfigurationError` — there are no silent runtime defaults). The standard configuration in `wrangler.example.jsonc` is:

```text
MODULE_MEMORY=d1
MODULE_MEMORY_CLEANUP=d1
MODULE_TWITCH_REPLY=gemini
MODULE_MODEL_SELECTION=gemini-quota
MODULE_QUOTA=gemini-kv
```

- `MODULE_MEMORY=d1`: save channel messages and retrieve recent context (`src/memory.ts`, wrapped by `src/modules/memory.ts`).
- `MODULE_MEMORY=disabled`: skip chat-memory writes and lookups; AI replies continue without conversation history.
- `MODULE_MEMORY_CLEANUP=d1`: daily `0 18 * * *` UTC cron purges `chat_messages` older than 24 hours and `viewer_language_state` untouched for more than 180 days (also runs when `LANGUAGE_ADAPTATION_ENABLED="true"`).
- `MODULE_MEMORY_CLEANUP=disabled`: skip daily `chat_messages` cleanup; **only use with an independent retention process**, or stored rows can remain indefinitely.

Unknown module names fail closed instead of falling back.

A D1 error during chat-memory save/load is logged and isolated — it **does not retry the entire Queue job** or prevent Gemini from replying. Memory cleanup errors still fail the scheduled invocation for operational visibility.

## Rollback and testing

```sh
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run --config wrangler.example.jsonc
```

If chat memory causes trouble, set `MODULE_MEMORY=disabled` and redeploy while keeping `MODULE_MEMORY_CLEANUP=d1` so existing rows still expire.

The Worker sets `keep_vars: true`: check effective deployed environment variables when changing settings via dashboard or Wrangler.
