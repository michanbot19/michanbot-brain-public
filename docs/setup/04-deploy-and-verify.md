# Step 4: Deploy Brain & Add Your API Key (`michanbot-brain`)

> **Browser-based deployment workflow** · **Estimated time:** ~5–10 minutes · **Tools needed:** Cloudflare Dashboard in your browser.

Now you will connect your private GitHub copy of `michanbot-brain` to Cloudflare so it deploys automatically, then add your secret Gemini API key.

## 1. Deploy from GitHub in Cloudflare Dashboard

1. Open **Workers & Pages**: <https://dash.cloudflare.com/?to=/:account/workers-and-pages> *(sidebar: **Compute & AI → Workers & Pages**)*.
2. Click **Create application** → **From Git repository** → **Connect GitHub** *(connect your GitHub account if prompted and grant access to your private `michanbot-brain` repo)*.
3. Select your private `michanbot-brain` repository.
4. Keep the default deploy command (`npx wrangler deploy`) and click **Deploy**.
   - Brain is completely standalone—it deploys in a single pass with no need to edit Brain again later.
   - From now on, any edit you commit on GitHub will automatically redeploy Brain.

## 2. Add your Gemini API key as a Secret

1. Open your Brain Worker in **Workers & Pages** (<https://dash.cloudflare.com/?to=/:account/workers-and-pages>).
2. Go to **Settings → Variables and Secrets** and click **Add**.
3. Set:
   - **Type:** `Secret`
   - **Variable name:** `GEMINI_API_KEY`
   - **Value:** Paste your Google AI Studio API key from Step 1
4. Click **Deploy** (or **Save**).

## 3. Next: connect Twitch

Brain is completely ready! Keep your **Brain Worker name** (e.g. `my-bot-brain`) handy and move on to **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** starting at its [`docs/setup/01-prerequisites.md`](https://github.com/michanbot19/michanbot-twitch-public/blob/main/docs/setup/01-prerequisites.md).

---

## Quick check

- [ ] Your Brain Worker appears under **Workers & Pages** with an active deployment
- [ ] Under **Settings → Variables and Secrets**, `GEMINI_API_KEY` is listed as a **Secret** *(its value stays hidden)*
- [ ] Tip for later: once Twitch is connected, you can watch live activity and troubleshoot anytime in **Cloudflare Dashboard → your Brain Worker → Observability → Logs**

*(Prefer deploying from the command line instead? See the [Developer / CLI Setup Guide](../SETUP_GUIDE.md).)*
