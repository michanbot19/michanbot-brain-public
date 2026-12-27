# Step 1: Accounts & Gemini API Key (`michanbot-brain`)

> **Browser-based deployment workflow** · **Estimated time:** ~15–20 minutes *(faster if you already have GitHub and Cloudflare accounts)* · **Tools needed:** Just your web browser (no terminal or coding tools).
>
> *Prefer deploying from your terminal with Wrangler CLI and a local git-ignored `wrangler.jsonc` instead? Use the [Developer / CLI Setup Guide](../SETUP_GUIDE.md).*

`michanbot-brain` is the AI engine behind your Twitch bot. It is designed to run on low-cost or free tiers from **GitHub**, **Cloudflare**, and **Google AI Studio** for small-to-medium channels, subject to each provider's current quotas and terms.

## What you need

- A **GitHub** account (<https://github.com/>)
- A **Cloudflare** account (<https://dash.cloudflare.com/>)
- A Google account for **Google AI Studio** (<https://aistudio.google.com/>) — under Google's Gemini API Additional Terms of Service, you must be **18+**, and you may **not** use the API in a channel or service directed towards or likely to be accessed by individuals under 18

## 1. Make your own private copy on GitHub

1. Open the public **[michanbot-brain-public](https://github.com/michanbot19/michanbot-brain-public)** repository page on GitHub.
2. Click **Use this template** → **Create a new repository** *(if "Use this template" is not shown, click **+** in the top-right of GitHub → **Import repository** and paste `https://github.com/michanbot19/michanbot-brain-public.git`)*.
3. Give it a name (for example `my-bot-brain`) and set visibility to **Private**.
4. Click **Create repository**.

> **How private repository configuration works:** In this browser-based workflow, you will store your non-secret `wrangler.jsonc` (Worker name and Cloudflare resource IDs) inside your own **Private** GitHub copy so Cloudflare Workers Builds can deploy it automatically. Never paste API keys or secrets (such as `GEMINI_API_KEY`) into GitHub—all secrets live strictly in Cloudflare Dashboard. Do not switch your personal copy to Public later without removing `wrangler.jsonc` and rewriting Git history.

## 2. Sign in to Cloudflare

1. Go to <https://dash.cloudflare.com/> and sign up or log in.
2. The **Workers Free** plan is enough for small-to-medium channels (Cloudflare Queues Free includes 10,000 ops/day ≈ ~3,300 chat messages/day).

## 3. Get a Google Gemini API key

1. Open Google AI Studio's API keys page at <https://aistudio.google.com/api-keys> *(or <https://aistudio.google.com/apikey>; in the left panel, **Dashboard → API keys**)* and accept the Terms of Service if prompted.
2. Copy your API key into a password manager or private note:
   - For brand-new accounts, Google AI Studio automatically creates a default Google Cloud project and API key—copy that key directly if one is already listed, or click **Create API key** to generate one.
   - **Keep this key private**—you will paste it into Cloudflare's secret settings in Step 4 (never paste it into GitHub).
3. Open your AI Studio **Rate limits** dashboard at <https://aistudio.google.com/rate-limit> to see which **Text-out** Gemini models have active quota for your account tier, check their exact lowercase model IDs on <https://aistudio.google.com/docs/models>, and note down **two model IDs**:
   - A **primary model** (e.g. a current Gemini Flash-Lite Text-out model with high daily RPD quota)
   - A **backup model** (a second Text-out model Brain can switch to if the primary hits a rate limit)

> **Eligibility & data terms:** Review [PRIVACY.md](../../PRIVACY.md) and [Google's Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) before going live:
> - **Age restriction:** Operators must be **18+**, and Google prohibits using the Gemini API in any website, application, or service (such as a channel or server) directed towards or likely to be accessed by individuals under 18.
> - **Regional & data terms:** Google requires **Paid Services** when serving users in the EEA, Switzerland, or the UK, and warns not to submit sensitive/personal data on Unpaid Services.

---

## Quick check before Step 2

Confirm you have all three ready before moving on:

- [ ] Your own **private** copy of `michanbot-brain-public` on GitHub
- [ ] You can sign in to the **Cloudflare Dashboard**
- [ ] Your **Gemini API key** and **two Gemini model IDs** saved privately

**Next:** [Step 2 — Create Storage & Settings in Cloudflare](02-cloudflare-resources.md) *(~15–20 min)*
