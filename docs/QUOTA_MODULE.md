# Shared quota module

The required `MODULE_QUOTA=gemini-kv` implementation (`src/modules/quota.ts`) wraps `src/quota.ts`:

- `candidates()`: primary model then fallback, de-duplicated
- `getPause(model)`: KV pause lookup (`gemini_quota_pause:<model>`)
- `parseLimit(errorBody)`: Google `RetryInfo` / daily quota classification
- `pause(model, reason, retryDelaySeconds)`: KV pause write with TTL (`max(60, ceil(delaySeconds) + 5)`)

The same factory is used by Twitch chat generation, generic generation (`generateText`), and contextual-generation RPCs (`startContextualReply`, `finishContextualReply`). The module is required and has **no silent runtime default**: omitting `MODULE_QUOTA`, setting `disabled`, or passing an unknown value throws `ConfigurationError`.

Validation:

```sh
npm ci && npm run typecheck && npm test && npx wrangler deploy --dry-run --config wrangler.example.jsonc
```
