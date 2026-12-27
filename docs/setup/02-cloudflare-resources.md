# Step 2: Create Storage & Settings in Cloudflare (`michanbot-brain`)

> **Browser-based deployment workflow** · **Estimated time:** ~10–15 minutes · **Tools needed:** Cloudflare Dashboard + GitHub in your browser.

In this step you will create Brain's two storage resources in Cloudflare Dashboard and create your `wrangler.jsonc` inside your private GitHub repository.

## 1. Create 2 resources in Cloudflare Dashboard

Sign in to <https://dash.cloudflare.com/> and create these two items:

### A. Create a KV Namespace *(stores your bot's core personality)*

1. Open **Workers KV**: <https://dash.cloudflare.com/?to=/:account/workers/kv/namespaces> *(sidebar: **Storage & databases → Workers KV**)*.
2. Click **Create instance** (or **Create a namespace**).
3. Name it something generic like `my-bot-config` *(any display name works—Brain connects by Namespace ID, while `"binding": "BRAIN_CONFIG"` in `wrangler.jsonc` stays unchanged)* and click **Create**.
4. Copy its **Namespace ID** (a 32-character ID) and save it in your notes.

### B. Create a D1 SQLite Database *(stores short-term chat memory)*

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
| `d1_databases[0].database_name` | Your D1 database name from Step 1B (e.g. `"my-bot-chat-memory"`) |
| `d1_databases[0].database_id` | Your D1 Database ID copied in Step 1B |
| `kv_namespaces[0].id` | Your KV Namespace ID copied in Step 1A *(keep `"binding": "BRAIN_CONFIG"` unchanged)* |
| `vars.GEMINI_MODEL` | Your primary Gemini model ID from Step 1 |
| `vars.GEMINI_FALLBACK_MODEL` | Your backup Gemini model ID from Step 1 |
| `vars.DEFAULT_LANGUAGE` | `"English"`, `"Thai"`, or `"Japanese"` (fallback reply language) |

5. Click **Commit changes...** → **Commit changes** to save `wrangler.jsonc`.

> **Using local `git` or an AI coding assistant?** Public clones list `/wrangler.jsonc` in `.gitignore` to prevent accidentally pushing personal resource IDs to a public repository. When deploying via **Cloudflare Workers Builds** from your own **private** repository, either remove `/wrangler.jsonc` from `.gitignore` in that private repo or stage it explicitly with `git add -f wrangler.jsonc` before pushing.

---

## Quick check before Step 3

- [ ] Your KV namespace and D1 database both appear in Cloudflare Dashboard
- [ ] Your private GitHub repo now has a `wrangler.jsonc` file with **no** `replace-with-...` or `00000000...` placeholders left

**Next:** [Step 3 — Set Your Bot's Core Personality](03-persona-and-secrets.md) *(~10–15 min)*
