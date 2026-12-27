# Step 3: Set Your Bot's Core Personality (`michanbot-brain`)

> **Estimated time:** ~10–15 minutes · **Tools needed:** Cloudflare Dashboard in your browser.

In this step you will write your bot's core personality so it knows how to speak and behave.

## 1. Add your core personality in Cloudflare KV

1. Open [examples/sample-persona.txt](../../examples/sample-persona.txt) in another browser tab to use as a starting template.
2. Open **Workers KV** at <https://dash.cloudflare.com/?to=/:account/workers/kv/namespaces> *(sidebar: **Storage & databases → Workers KV**)* and click your Brain config KV namespace from Step 2 (e.g. `my-bot-config`).
3. Open the **KV Pairs** tab and click **Add entry** (or fill in the Key/Value boxes):
   - **Key:** `gemini:persona:core` *(must match this exact name)*
   - **Value:** Paste the starter text from `examples/sample-persona.txt` and customize your bot's name, tone, and speaking style.
4. Click **Add entry** / **Save**.

> **Tip:** Put your bot's general personality here (name, warmth, tone, boundaries). Twitch-specific details like your streamer info, chat rules, and emote meanings go into Twitch's `/admin` dashboard later.

## 2. Optional: turn on automatic multi-language replies

By default, your bot detects the language of each message and falls back to `DEFAULT_LANGUAGE`.

If you have an international chat and want the bot to **remember each viewer's preferred language** and introduce itself naturally when unsure:

1. Open `wrangler.jsonc` in your private GitHub repository and click the **Edit (pencil)** icon.
2. Find the five optional `LANGUAGE_ADAPTATION_*` lines near the bottom and remove the `//` at the start of each line so they look like this:

```jsonc
"LANGUAGE_ADAPTATION_ENABLED": "true",
"LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE": "en",
"LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED": "true",
"LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS": "604800",
"LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED": "true",
```

3. Click **Commit changes**. *(Skip this section if you prefer to keep the simpler default.)*

---

## Quick check before Step 4

- [ ] Inside your Cloudflare KV namespace's **KV Pairs** tab, you see `gemini:persona:core` saved with your bot's personality text

**Next:** [Step 4 — Deploy Brain & Add Your API Key](04-deploy-and-verify.md) *(~10 min)*
