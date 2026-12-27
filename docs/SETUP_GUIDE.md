# Complete CLI Setup Guide (`michanbot-brain`)

> **CLI-based deployment workflow (Wrangler CLI).** This guide uses a local clone with a **git-ignored** `wrangler.jsonc` deployed from your terminal.
>
> **Prefer a browser-only setup (no terminal needed)?** Follow the browser workflow starting at **[docs/setup/01-prerequisites.md](setup/01-prerequisites.md)**, which stores non-secret `wrangler.jsonc` inside your own **private** GitHub copy for Cloudflare Workers Builds. Choose one workflow and do not mix them on the same checkout.

## 1. Prerequisites

- **Node.js 24** (`node -v`) and **npm**
- **Cloudflare account** (Workers Free is supported) logged in with `npx wrangler login`
- **Google AI Studio API key** from <https://aistudio.google.com/api-keys> *(or <https://aistudio.google.com/apikey>)*
  - **Eligibility:** Under [Google's Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms), operators must be **18+**, the API **cannot** be used in services directed towards or likely to be accessed by individuals under 18, and **Paid Services** are required when serving users in the EEA, Switzerland, or the UK. See [PRIVACY.md](../PRIVACY.md).

```sh
git clone https://github.com/michanbot19/michanbot-brain-public.git
cd michanbot-brain-public
npm ci
```

## 2. Provision Cloudflare resources

```sh
npx wrangler kv namespace create my-bot-config
npx wrangler d1 create my-bot-chat-memory
```

*(Brain no longer requires a Cloudflare Queue or Twitch Service Binding—the Queue lives inside `michanbot-twitch`.)*

## 3. Configure local `wrangler.jsonc`

```sh
npm run setup
```

`npm run setup` copies `wrangler.example.jsonc` to your local **git-ignored** `wrangler.jsonc` (and refuses to overwrite an existing file). Replace every placeholder in `wrangler.jsonc`:
- `name`: your Brain Worker name (e.g. `"my-bot-brain"`)
- `d1_databases[0].database_name`: `"my-bot-chat-memory"`
- `d1_databases[0].database_id`: your D1 UUID
- `kv_namespaces[0].id`: your KV namespace ID from Step 2 *(keep `"binding": "BRAIN_CONFIG"` unchanged)*
- `vars.GEMINI_MODEL` & `vars.GEMINI_FALLBACK_MODEL`: explicit Gemini model IDs
- `vars.DEFAULT_LANGUAGE`: `"English"`, `"Thai"`, or `"Japanese"` (omitting defaults to `"Thai"`)
- Optional `LANGUAGE_ADAPTATION_*` vars (see [CONFIGURATION.md](CONFIGURATION.md))

> **Private repository note:** In public clones, `/wrangler.jsonc` is git-ignored so personal resource IDs are never committed accidentally. Only commit non-secret `wrangler.jsonc` if you intentionally maintain a **private** deployment repository connected to Cloudflare Workers Builds—and never place secrets (such as `GEMINI_API_KEY`) inside `wrangler.jsonc`.

## 4. Apply D1 migrations & upload core persona

```sh
npx wrangler d1 migrations apply CHAT_MEMORY_DB --remote
npx wrangler kv key put "gemini:persona:core" \
  --binding=BRAIN_CONFIG \
  --path=./examples/sample-persona.txt \
  --remote
```

The SQL migration files under `migrations/` are the single source of truth for Brain's D1 schema. This command applies both `migrations/0001_chat_messages.sql` (`chat_messages`) and `migrations/0002_viewer_language_state.sql` (`viewer_language_state`). *(Brain also auto-creates both tables with `CREATE TABLE IF NOT EXISTS` on first D1 access if a brand-new database has not been migrated manually.)* Keep Twitch-specific rules out of `gemini:persona:core` — those belong in `michanbot-twitch`'s `TWITCH_CONFIG` KV namespace.

## 5. Validate, deploy Brain, and set secret

Brain is completely standalone and deploys in a single step:

```sh
npm run typecheck
npm test
npm run deploy:check
npm run deploy
npx wrangler secret put GEMINI_API_KEY
```

Then deploy **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** pointing its `BRAIN_SERVICE` service binding at your Brain Worker name (`my-bot-brain`), and finish Twitch `/setup`.

Watch live logs with `npx wrangler tail <your-brain-worker>`. See [CONFIGURATION_ERRORS.md](CONFIGURATION_ERRORS.md) for any logged configuration diagnostics.
