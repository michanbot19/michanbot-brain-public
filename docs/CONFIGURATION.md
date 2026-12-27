# Required configuration

MiChanBot Brain does not silently select model names, module implementations or personality instructions. Missing required settings fail with actionable errors. Secret values are never included in diagnostics.

**Configuration files (CLI vs. browser workflow):**
- **CLI workflow:** Run `npm run setup` to copy `wrangler.example.jsonc` to a local, git-ignored `wrangler.jsonc` and replace every placeholder. `npm run deploy` runs a preflight guard (`scripts/check-private-config.mjs`) against missing or placeholder configuration; CI uses only `wrangler.example.jsonc`. See [docs/SETUP_GUIDE.md](SETUP_GUIDE.md).
- **Browser / Cloudflare Workers Builds workflow:** Create your own **private** GitHub repository and create `wrangler.jsonc` there via GitHub's web editor (keeping all secrets strictly in Cloudflare Dashboard, never in Git). See [docs/setup/02-cloudflare-resources.md](setup/02-cloudflare-resources.md).

## Required setup for Brain

The shared Brain persona and Twitch-specific instructions live in separate resources. **Do not deploy while the old Twitch-specific `gemini:instructions` key is your only personality key.** Before deploying, provision the following KV value in `BRAIN_CONFIG`:

- `gemini:persona:core` — **shared character identity, values, language policy, safety and interests**. Keep platform-specific claims (live stream status, screen watching, Twitch emotes) out of the core persona.
- **Twitch-only instructions live in the Twitch adapter's `TWITCH_CONFIG` KV namespace** (under key `instructions`). In the one-way architecture, `michanbot-twitch` loads its own instructions locally and passes them directly over the private `processTwitchMessage()` / `diagnoseTwitchReply()` Service Binding RPC. *(Legacy Brain Queue deployments also continue falling back to `TWITCH_SERVICE` / `MICHANBOT_TWITCH` RPCs during rolling cutovers.)* No Twitch persona KV key is required in Brain.

A missing key is a configuration error. The deprecated `gemini:instructions` is **never read as a fallback**.

For fresh open-source installations, you can start from the neutral sample persona in [`examples/sample-persona.txt`](../examples/sample-persona.txt). For existing accounts, retrieve and review your saved prompt privately, split it as described in [PERSONA_MIGRATION.md](PERSONA_MIGRATION.md), then upload each file to KV. Example command:

```sh
npx wrangler kv key put --binding BRAIN_CONFIG "gemini:persona:core" --path=./examples/sample-persona.txt --remote
```

Never commit private prompt contents or tokens. Verify your Wrangler version supports the shown command flags; alternatively configure the keys from Cloudflare's dashboard.

The **Twitch-specific channel and bot IDs remain in the Twitch adapter**. Do not configure `TWITCH_BROADCASTER_ID`, `TWITCH_BOT_ID`, or `TWITCH_BROADCASTER_LOGIN` in Brain.

### Bot handle (`BOT_LOGIN`)

- In the one-way `Twitch → Brain` architecture, **`BOT_LOGIN` is NOT required in Brain** — `michanbot-twitch` passes its authoritative bot username (configured via `/setup`, `/admin`, or `TWITCH_BOT_LOGIN`) directly in each `processTwitchMessage()` / `diagnoseTwitchReply()` RPC call.
- `vars.BOT_LOGIN` remains supported as an optional legacy var (required only if you still run Brain's transitional Queue consumer directly). If set, it must be a valid 1–25 character Twitch handle.
- Optional `michanbot-discord` mentions are resolved by Discord bot user ID inside `michanbot-discord` and do not depend on `BOT_LOGIN`.

## Required Worker variables

| Variable | Setup | Description |
| --- | --- | --- |
| `GEMINI_MODEL` | `wrangler.jsonc` `vars` | Primary model (no built-in model name) |
| `GEMINI_FALLBACK_MODEL` | `vars` | Explicit fallback model; may equal primary to disable fallback rotation |
| `GEMINI_API_KEY` | `npx wrangler secret put GEMINI_API_KEY` | Gemini credential |
| `MODULE_MEMORY` | `vars` | `d1` or `disabled` |
| `MODULE_MEMORY_CLEANUP` | `vars` | `d1` or `disabled` |
| `MODULE_TWITCH_REPLY` | `vars` | `gemini` |
| `MODULE_MODEL_SELECTION` | `vars` | `gemini-quota` |
| `MODULE_QUOTA` | `vars` | `gemini-kv` |

Do not disable retention cleanup while enabling memory writes without an independent retention policy. Model *fallback behavior on rate limits* remains supported; absent configuration values have no fallback.

### Optional Natural Language Adaptation variables

Cold-start multilingual adaptation is gated behind an opt-in configuration flag so existing deployments remain unchanged until enabled:

| Variable | Default | Description |
| --- | --- | --- |
| `LANGUAGE_ADAPTATION_ENABLED` | `"false"` | Set to `"true"` to enable cold-start language adaptation (viewer language state, public Twitch `broadcaster_language` hints, and one-time natural bridge introductions) |
| `DEFAULT_LANGUAGE` | `"Thai"` | Fallback channel language when no language signal exists (`Thai`, `English`, or `Japanese`) |
| `LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE` | `"en"` | ISO 639-1 code or language name used for the short cold-start invitation when response language is unconfirmed |
| `LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED` | `"true"` | When `"true"`, requests a lazy Twitch `broadcaster_language` lookup (`GET /helix/channels`) from the Twitch adapter only when current message and established viewer language are unavailable |
| `LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS` | `"604800"` | Cache TTL (in seconds, minimum `60`, default 7 days) for viewer broadcast language lookups |
| `LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED` | `"true"` | When `"true"`, includes a natural one-time bridge-language introduction on unconfirmed cold-start replies |

Brain auto-creates `viewer_language_state` on first use (or apply `migrations/0002_viewer_language_state.sql` via `npx wrangler d1 migrations apply CHAT_MEMORY_DB --remote`).

## Bindings

**Required bindings:**
- `BRAIN_CONFIG`: KV namespace storing the platform-neutral core persona (`gemini:persona:core`) and Gemini quota pause markers. *(Legacy `MICHANBOT_CONFIG` binding remains supported as a backward-compatible fallback for existing deployments.)*
- `CHAT_MEMORY_DB`: D1 database (checked unconditionally by `assertBrainEnvironment` for HTTP `/`, `processTwitchMessage`, and scheduled cleanup; `generateText` / Discord RPCs work without it).

**Optional bindings:**
- `USER_RATE_LIMITER`: Cloudflare Workers Rate Limiting binding (`ratelimits`) enforcing per-user generation cooldowns (for example 10 requests / 60s per `platform:channelId:userId`). If omitted, per-user rate limiting is skipped cleanly.
- `CHANNEL_RATE_LIMITER`: Cloudflare Workers Rate Limiting binding (`ratelimits`) enforcing per-channel generation budgets (for example 30 requests / 60s per `platform:channelId`). If omitted, per-channel rate limiting is skipped cleanly.
- `TWITCH_SERVICE` *(legacy transitional queue only)*: Not needed in the one-way `Twitch → Brain` architecture; retained (along with legacy `MICHANBOT_TWITCH`) only for existing deployments still consuming a Queue inside Brain during rolling cutovers.

### Trusted platform instructions (additive RPC field)

Private `processTwitchMessage`, `diagnoseTwitchReply`, `generateText`, `startContextualReply`, and `finishContextualReply` RPCs accept trusted platform instructions (`platformContextEntries` / `platformInstructions`). When omitted on `generateText` or Discord RPCs, those RPCs use **core persona only**, never a Twitch/Discord guess or fallback. Adapters read their platform instructions from **their own private KV namespaces** (`TWITCH_CONFIG` / `DISCORD_CONFIG` key `instructions`) and pass them as trusted configuration over the Service Binding RPC. The value must not be derived from viewer chat, message history, or arbitrary public requests.

## Diagnosing configuration

Brain is an internal Service-Binding RPC Worker (`"workers_dev": false` in `wrangler.example.jsonc`). It does not expose any administrative or memory-management HTTP endpoints, and no longer uses `TEST_API_SECRET`, `ADMIN_API_TOKEN`, or `MEMORY_ADMIN_SCOPE`.

`GET /` returns `{ "status": "online", "service": "michanbot-brain", "readiness": "configuration" }` (HTTP `200`) or `{ "status": "unavailable", "service": "michanbot-brain", "readiness": "configuration" }` (HTTP `503`), validating standalone Brain configuration (`assertBrainEnvironment`) only — it does not read KV/D1, require Twitch bindings, prove live Gemini connectivity, or disclose missing setting names over HTTP. Detailed configuration errors and repair instructions are logged to Worker logs (`npx wrangler tail`) when RPC or scheduled cleanup calls run.

For exact commands, safe JSON examples and troubleshooting, see [CONFIGURATION_ERRORS.md](CONFIGURATION_ERRORS.md).

Eligible Queue messages retry when required configuration is missing instead of silently using defaults. Configuration errors are logged with the missing setting name and repair command, without serializing secret values or private prompts. The intentional Gemini model fallback and optional D1 memory runtime-error policy remain unchanged.
