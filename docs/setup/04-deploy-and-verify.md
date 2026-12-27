# Step 4: Deploy Brain & Add Your API Key (`michanbot-brain`)

> **Browser-based deployment workflow** · **Estimated time:** ~10 minutes · **Tools needed:** Cloudflare Dashboard in your browser.

Now you will connect your private GitHub copy of `michanbot-brain` to Cloudflare so it goes live automatically, then add your secret Gemini API key.

## 1. Deploy from GitHub in Cloudflare Dashboard (first-time bootstrap deploy)

1. Open **Workers & Pages**: <https://dash.cloudflare.com/?to=/:account/workers-and-pages> *(sidebar: **Compute & AI → Workers & Pages**)*.
2. Click **Create application** → **From Git repository** → **Connect GitHub** *(connect your GitHub account if prompted and grant access to your private `michanbot-brain` repo)*.
3. Select your private `michanbot-brain` repository.
4. Keep the default deploy command (`npx wrangler deploy`) and click **Deploy**.
   - Because Step 2 temporarily omitted `services`, `queues`, and `triggers` for this first deploy (matching the CLI `npm run deploy:bootstrap` step), Cloudflare creates your Brain Worker cleanly without activating Twitch delivery, Queue consumption, or daily Cron cleanup before `michanbot-twitch` exists.
   - From now on, any edit you commit on GitHub will automatically redeploy Brain.

## 2. Add your Gemini API key as a Secret

1. Open your Brain Worker in **Workers & Pages** (<https://dash.cloudflare.com/?to=/:account/workers-and-pages>).
2. Go to **Settings → Variables and Secrets** and click **Add**.
3. Set:
   - **Type:** `Secret`
   - **Variable name:** `GEMINI_API_KEY`
   - **Value:** Paste your Google AI Studio API key from Step 1
4. Click **Deploy** (or **Save**).

## 3. Deploy `michanbot-twitch`, then activate Brain's full configuration

Because Cloudflare checks Service Bindings on deploy, follow this exact order so neither Worker fails looking for the other:

1. Keep these two names handy and set up **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** starting at its [`docs/setup/01-prerequisites.md`](https://github.com/michanbot19/michanbot-twitch-public/blob/main/docs/setup/01-prerequisites.md):
   - Your **Brain Worker name** (e.g. `my-bot-brain`)
   - Your shared **Queue name** (e.g. `my-bot-replies`)
2. Right after `michanbot-twitch` finishes deploying in its Step 3 (before registering EventSub), come back to your private `michanbot-brain` repo on GitHub, edit `wrangler.jsonc`, and restore all three blocks (`queues`, `triggers`, and `services`) using your real Queue name and Twitch Worker name:

```jsonc
  "queues": {
    "consumers": [
      {
        "queue": "my-bot-replies",
        "max_batch_size": 1,
        "max_batch_timeout": 5,
        "max_retries": 3,
        "retry_delay": 0
      }
    ]
  },
  "triggers": { "crons": ["0 18 * * *"] },
  "services": [
    {
      "binding": "TWITCH_SERVICE",
      "service": "my-bot-twitch"
    }
  ],
```

3. Commit the change, then open your **Brain Worker** in **Cloudflare Dashboard → Compute & AI → Workers & Pages → Builds** (or **Deployments**) and **confirm the new build/deployment succeeded and is active** (with `TWITCH_SERVICE`, the Queue consumer, and the daily cleanup Cron listed under **Settings → Bindings** / **Trigger Events**). Only after confirming a successful Brain deployment should you finish the `/setup` wizard and EventSub registration in `michanbot-twitch`!
   - **Never repeat the bootstrap omission on an already-live Brain Worker**—removing `services`, `queues`, or `triggers` from a live deployment disconnects Twitch delivery and queue processing.

---

## Quick check

- [ ] Your Brain Worker appears under **Workers & Pages** with an active deployment
- [ ] Under **Settings → Variables and Secrets**, `GEMINI_API_KEY` is listed as a **Secret** *(its value stays hidden)*
- [ ] After deploying `michanbot-twitch`, you restored `queues`, `triggers`, and `services` in Brain's `wrangler.jsonc` and confirmed in **Cloudflare Dashboard → your Brain Worker → Builds / Deployments** that the redeploy succeeded and is active
- [ ] Tip for later: once Twitch is connected, you can watch live activity and troubleshoot anytime in **Cloudflare Dashboard → your Brain Worker → Observability → Logs**

*(Prefer deploying from the command line instead? See the [Developer / CLI Setup Guide](../SETUP_GUIDE.md).)*
