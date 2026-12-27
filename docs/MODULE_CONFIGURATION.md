# Module configuration and health reporting

The Brain Worker runs with `"workers_dev": false` and treats `GET /` (and `HEAD /`) as a minimal structural readiness check:

- **HTTP `200`** `{ "status": "online", "service": "michanbot-brain", "readiness": "configuration" }` — when all required variables, secrets, and bindings (`assertBrainEnvironment` and `assertLegacyTwitchQueueEnvironment`, including `TWITCH_SERVICE` or legacy `MICHANBOT_TWITCH`) pass structural validation.
- **HTTP `503`** `{ "status": "unavailable", "service": "michanbot-brain", "readiness": "configuration" }` — when any required configuration is missing or invalid.

`GET /` validates Worker configuration readiness only — it does **not** read KV, query D1, call Twitch/Gemini, prove live upstream health, or disclose missing variable names over HTTP. Detailed actionable diagnostics are logged to Worker logs (`npx wrangler tail`). All other HTTP routes return **HTTP `404`** `{ "error": "Not found" }` — Brain has no HTTP memory-admin or generation routes.

## Required module selectors

Every module selector must be configured explicitly in `wrangler.jsonc` `vars` (there are **no silent runtime defaults**):

- `MODULE_MEMORY`: `"d1"` or `"disabled"`
- `MODULE_MEMORY_CLEANUP`: `"d1"` or `"disabled"`
- `MODULE_TWITCH_REPLY`: `"gemini"`
- `MODULE_MODEL_SELECTION`: `"gemini-quota"`
- `MODULE_QUOTA`: `"gemini-kv"`

Never set `MODULE_MEMORY="d1"` with `MODULE_MEMORY_CLEANUP="disabled"` unless you run an independent retention cleanup process.

## Queue behavior

Missing or invalid required configuration is treated as a `ConfigurationError`, not a transient storage outage. The Twitch Queue consumer logs `configuration_failed` and retries rather than acknowledging the message or silently substituting defaults. Operational D1 chat-memory read/write errors degrade safely to empty memory without blocking Gemini replies.

For complete variable tables and repair commands, see [CONFIGURATION.md](CONFIGURATION.md) and [CONFIGURATION_ERRORS.md](CONFIGURATION_ERRORS.md).
