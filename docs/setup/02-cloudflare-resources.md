# Step 2: Create Storage & Settings in Cloudflare (`michanbot-brain`)

> **Browser-based deployment workflow** · **Estimated time:** ~15–20 minutes · **Tools needed:** Cloudflare Dashboard + GitHub in your browser.

In this step you will click through Cloudflare Dashboard to create Brain's storage and create your `wrangler.jsonc` inside your private GitHub repository.

## 1. Create 3 resources in Cloudflare Dashboard

Sign in to <https://dash.cloudflare.com/> and create these three items:

### A. Create a Queue *(passes messages between Twitch and Brain)*

1. Open **Queues**: <https://dash.cloudflare.com/?to=/:account/workers/queues> *(sidebar: **Compute & AI → Queues** — click **Enable Queues** if prompted)*.
2. Click **Create queue**.
3. Enter a name like `my-bot-replies` and click **Create queue**.
4. **Save this exact Queue name**—you will reuse the same Queue when setting up `michanbot-twitch` later (do not create a second one).

### B. Create a KV Namespace *(stores your bot's core personality)*

1. Open **Workers KV**: <https://dash.cloudflare.com/?to=/:account/workers/kv/namespaces> *(sidebar: **Storage & databases → Workers KV**)*.
2. Click **Create instance** (or **Create a namespace**).
3. Name it something generic like `my-bot-config` *(any display name works—Brain connects by Namespace ID, while `"binding": "BRAIN_CONFIG"` in `wrangler.jsonc` stays unchanged)* and click **Create**.
4. Copy its **Namespace ID** (a 32-character ID) and save it in your notes.

### C. Create a D1 SQLite Database *(stores short-term chat memory)*

1. Open **D1 SQLite Database**: <https://dash.cloudflare.com/?to=/:account/workers/d1> *(sidebar: **Storage & databases → D1 SQLite Database**)*.
2. Click **Create Database**.
3. Name it `my-bot-chat-memory` and click **Create**.
4. Copy its **Database ID** (looks like `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) and save it in your notes.
   *(No SQL commands needed—`michanbot-brain` creates its own database tables (`chat_messages` and `viewer_language_state`) automatically on first use!)*

## 2. Create your `wrangler.jsonc` in your private GitHub repo

> **Why `.gitignore` lists `/wrangler.jsonc`:** The public repository ignores `/wrangler.jsonc` so local CLI users cannot accidentally push personal resource IDs to a public fork. In this **browser-based workflow**, GitHub's web editor (**Add file → Create new file**) lets you create `wrangler.jsonc` directly inside your **private** repository so Cloudflare Workers Builds can deploy it. Never put secrets (such as `GEMINI_API_KEY`) inside `wrangler.jsonc`.

1. Open your **private** `michanbot-brain` repository on GitHub.
2. Open **`wrangler.example.jsonc`** and click **Copy raw file** *(keep `wrangler.example.jsonc` untouched so automated checks keep working)*.
3. Back on your repository home page, click **Add file → Create new file**, name it **`wrangler.jsonc`**, and paste the contents.
4. Replace every placeholder value using the table below:

| Field in `wrangler.jsonc` | What to put here |
| --- | --- |
| `name` | A name for your Brain Worker (e.g. `"my-bot-brain"`) |
| `d1_databases[0].database_name` | Your D1 database name from Step 1C (e.g. `"my-bot-chat-memory"`) |
| `d1_databases[0].database_id` | Your D1 Database ID copied in Step 1C |
| `kv_namespaces[0].id` | Your KV Namespace ID copied in Step 1B *(keep `"binding": "BRAIN_CONFIG"` unchanged)* |
| `vars.BOT_LOGIN` | Your Twitch **Bot Account's** lowercase username (e.g. `"my_twitch_bot"`). **Must match** the Bot Username you save in `michanbot-twitch` (`/setup`, `/admin`, or `TWITCH_BOT_LOGIN`)—changing accounts in Twitch `/admin` does **not** update Brain's `BOT_LOGIN` automatically. |
| `vars.GEMINI_MODEL` | Your primary Gemini model ID from Step 1 |
| `vars.GEMINI_FALLBACK_MODEL` | Your backup Gemini model ID from Step 1 |
| `vars.DEFAULT_LANGUAGE` | `"English"`, `"Thai"`, or `"Japanese"` (fallback reply language) |

5. **First-time bootstrap deploy only — temporarily omit `services`, `queues`, and `triggers`:**
   Because Cloudflare validates Service Bindings on deploy and `michanbot-twitch` does not exist yet, **temporarily remove (or comment out with `//`) the `"services"`, `"queues"`, and `"triggers"` blocks** in `wrangler.jsonc` for this initial bootstrap commit.
   - This matches the CLI `npm run deploy:bootstrap` step so Twitch delivery, Queue consumption, and daily Cron cleanup stay inactive until `michanbot-twitch` is deployed.
   - Keep your Queue name (e.g. `"my-bot-replies"`) and planned Twitch Worker name (e.g. `"my-bot-twitch"`) noted down—you will restore all three blocks right after deploying `michanbot-twitch` in Step 4.
   - **Never remove `services`, `queues`, or `triggers` on an already-running production Brain Worker.**
6. Click **Commit changes...** → **Commit changes** to save `wrangler.jsonc`.

> **Using local `git` or an AI coding assistant?** Public clones list `/wrangler.jsonc` in `.gitignore` to prevent accidentally pushing personal resource IDs to a public repository. When deploying via **Cloudflare Workers Builds** from your own **private** repository, either remove `/wrangler.jsonc` from `.gitignore` in that private repo or stage it explicitly with `git add -f wrangler.jsonc` before pushing.

---

## Quick check before Step 3

- [ ] Your Queue, KV namespace, and D1 database all appear in Cloudflare Dashboard
- [ ] Your private GitHub repo now has a `wrangler.jsonc` file with **no** `replace-with-...` or `00000000...` placeholders left, and with `services`, `queues`, and `triggers` temporarily omitted for the initial bootstrap deploy

**Next:** [Step 3 — Set Your Bot's Core Personality](03-persona-and-secrets.md) *(~10–15 min)*
