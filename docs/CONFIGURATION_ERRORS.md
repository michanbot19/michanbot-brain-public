# Diagnosing missing Brain configuration

The Brain Worker is **not ready** if a required variable, secret, Cloudflare binding, or shared persona KV value is missing. It must fail with a clear setup instruction; it must not silently select a default model, personality, module, account, or credentials.

This document describes how standalone `michanbot-brain` diagnoses missing configuration in the one-way `Twitch → Brain` architecture *(while noting optional legacy Queue-consumer fields retained for rolling cutovers)*.

**Configuration files:** In the CLI workflow, run `npm run setup` to create a local, git-ignored `wrangler.jsonc` from `wrangler.example.jsonc`, replace all placeholders, and use `npm run deploy` to enforce the preflight guard (see [docs/SETUP_GUIDE.md](SETUP_GUIDE.md)). In the browser workflow, edit `wrangler.jsonc` inside your own **private** GitHub repository (see [docs/setup/02-cloudflare-resources.md](setup/02-cloudflare-resources.md)).

## Step 1: Verify readiness

Brain is an internal Service-Binding RPC Worker (`"workers_dev": false` in `wrangler.example.jsonc`). It does not expose configuration issue lists or chat memory over HTTP.

If `fetch()` is called on `/`, it performs a structural configuration check only (never proving live Gemini/Twitch connectivity) and returns HTTP **200** `{"status":"online","service":"michanbot-brain","readiness":"configuration"}` or HTTP **503** `{"status":"unavailable","service":"michanbot-brain","readiness":"configuration"}` without reading KV or listing missing setting names.

When an RPC call (`processTwitchMessage`, `diagnoseTwitchReply`, `generateText`, Discord contextual RPCs) or scheduled cleanup runs against an incomplete configuration, Brain fails closed and logs actionable repair instructions to Worker logs (`npx wrangler tail`) without ever logging secret values or prompt contents.

## Step 2: Fix the reported issue

Run the commands in your `michanbot-brain` checkout directory, using the correct Wrangler account:

| Missing/invalid item | Fix |
| --- | --- |
| `GEMINI_API_KEY` | Deploy Brain first, then run `npx wrangler secret put GEMINI_API_KEY` |
| `BOT_LOGIN` *(legacy queue only)* | Optional for standalone Brain (`michanbot-twitch` passes `botLogin` per RPC call); if set in `vars`, must be a valid 1–25 char lowercase Twitch handle |
| `GEMINI_MODEL` | Set `vars.GEMINI_MODEL` to a model your Gemini account can use in `wrangler.jsonc` |
| `GEMINI_FALLBACK_MODEL` | Set `vars.GEMINI_FALLBACK_MODEL` explicitly (may equal the primary model) |
| `MODULE_MEMORY` / `MODULE_MEMORY_CLEANUP` | Set each to `d1` or `disabled` in `wrangler.jsonc` `vars` (no silent runtime defaults) |
| `MODULE_TWITCH_REPLY` | Set to `gemini` in `vars` |
| `MODULE_MODEL_SELECTION` | Set to `gemini-quota` in `vars` |
| `MODULE_QUOTA` | Set to `gemini-kv` in `vars` |
| `DEFAULT_LANGUAGE` *(optional)* | Omit (defaults to `"Thai"`) or set to `"English"`, `"Thai"`, or `"Japanese"` |
| `LANGUAGE_ADAPTATION_ENABLED` *(optional)* | Omit (defaults to `"false"`) or set to `"true"` / `"false"` |
| `LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE` *(optional)* | Omit (defaults to `"en"`) or set to a valid ISO 639-1 code / language name |
| `LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED` *(optional)* | Omit (defaults to `"true"`) or set to `"true"` / `"false"` |
| `LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS` *(optional)* | Omit (defaults to `604800`) or set to an integer `>= 60` |
| `LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED` *(optional)* | Omit (defaults to `"true"`) or set to `"true"` / `"false"` |
| `BRAIN_CONFIG` | Configure `kv_namespaces` binding (`BRAIN_CONFIG`; legacy `MICHANBOT_CONFIG` also accepted) and provision the KV namespace |
| `CHAT_MEMORY_DB` | Configure `d1_databases` with your database; apply migrations (`npx wrangler d1 migrations apply CHAT_MEMORY_DB --remote`) or let Brain auto-create tables on first use |
| `TWITCH_SERVICE` *(legacy queue only)* | Not required for standalone one-way `Twitch → Brain` deployments; only validated when Brain's legacy Queue consumer is used (`TWITCH_SERVICE` or legacy `MICHANBOT_TWITCH`) |
| `USER_RATE_LIMITER` / `CHANNEL_RATE_LIMITER` *(optional)* | Optional `ratelimits` bindings in `wrangler.jsonc`; if configured, must expose `.limit()` |
| `BRAIN_CONFIG:gemini:persona:core` | Upload a platform-neutral core persona into `BRAIN_CONFIG` KV |

To set the shared core persona (save the UTF-8 text in `core-persona.txt` outside Git):

```sh
npx wrangler kv key put "gemini:persona:core" \
  --binding=BRAIN_CONFIG \
  --path=./core-persona.txt \
  --remote
```

The deprecated `gemini:instructions` key is **never** read as a fallback. Do not copy Twitch-only rules into the shared core persona; streamer/channel-specific behavior belongs to the Twitch adapter.

`wrangler secret put` publishes a new Worker version immediately. Do not put real secret values in `wrangler.jsonc`, GitHub, issue reports, tests, or screenshots.

## Step 3: Recheck

Because Brain sets `"workers_dev": false`, verify readiness through Worker logs (`npx wrangler tail <your-brain-worker>`) or a bound adapter's RPC call rather than a public HTTP endpoint.

The Twitch Queue continues retrying qualifying messages after a configuration failure; it does **not** substitute a made-up personality or model. Read safe Worker logs with `npx wrangler tail <your-brain-worker>` for named configuration repair hints. Normal chat preserves the existing quota/model retry behavior when correctly configured.

### Local development

Create a local `.dev.vars` for secrets, configure `vars` and development bindings separately, and use `npm run dev`. Never commit `.dev.vars`. A local KV namespace is independent of production unless you intentionally configure remote access.
