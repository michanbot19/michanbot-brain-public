# Required Twitch reply generator

The Twitch Queue consumer calls a required, typed `ReplyGenerator` interface (`src/modules/reply.ts`). The registered implementation `gemini` delegates to `generateReply(input, env)` in `src/gemini.ts`.

- `MODULE_TWITCH_REPLY=gemini` — required explicit configuration in `wrangler.jsonc` `vars` (no silent runtime default).
- `MODULE_TWITCH_REPLY=disabled` or unknown values — **not allowed**; throws `ConfigurationError`.
- The Queue consumer (`src/queue.ts`) owns validation, rate limiting, optional D1 memory, language adaptation, retries, and Twitch RPC delivery (`deliverReply`). Message deduplication is owned by `michanbot-twitch`.
- Prompt assembly and trust enforcement are owned by `src/context/assembler.ts` and `src/context/policy.ts`, while `src/gemini.ts` handles Gemini API calls, model fallback, and quota handling.

Validation:

```sh
npm ci && npm run typecheck && npm test && npx wrangler deploy --dry-run --config wrangler.example.jsonc
```
