# MiChanBot Brain

Shared AI engine for [MiChanBot Twitch](https://github.com/michanbot19/michanbot-twitch-public), running in the cloud on Cloudflare Workers and Google Gemini.

> **Pairs with Twitch:** `michanbot-brain` is the AI backend only. Set this up first, then set up **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** to connect it to your Twitch channel.

---

## What it does

- **[In-character chat replies & persona](docs/features/persona-and-context.md):** Generates friendly replies when viewers `@mention` or reply to your bot, redeem configured Channel Points rewards, follow your channel (optional), or when it's time for a gentle stream break reminder.
- **[Your own personality & languages](docs/features/language-detection.md):** Uses the character personality you write, and can optionally adapt to each viewer's language naturally.
- **[Short-term chat memory](docs/features/chat-memory.md):** Remembers the last few minutes of chat so replies make sense in context, then forgets it automatically.
- **[Automatic backup AI model & rate limits](docs/features/quota-and-rate-limits.md):** If your main free Gemini model hits a rate limit, Brain automatically switches to your backup model.
- **100% cloud-hosted:** No local PC or always-on server required.

## How it works

```mermaid
flowchart LR
    Twitch["Twitch<br/>Chat & Channel Events"]

    subgraph Cloudflare["Your Cloudflare Account (Free Plan)"]
        Adapter["michanbot-twitch<br/>Twitch Adapter & Queue<br/>/setup & /admin UI"]
        Brain["michanbot-brain (this repo)<br/>Private AI Engine<br/>Persona & 24h Memory"]
        Adapter <-->|"One-way RPC<br/>(events, context & reply)"| Brain
    end

    Gemini["Google Gemini<br/>Primary & Backup<br/>AI Models"]

    Twitch -->|"Mentions, rewards,<br/>follows"| Adapter
    Adapter -->|"Chat replies &<br/>break reminders"| Twitch
    Brain <-->|"Generate<br/>reply"| Gemini

    style Brain stroke-width:3px
```

Both Workers live in the same Cloudflare account: **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** connects to Twitch, owns its Cloudflare Queue, and hosts your `/setup` and `/admin` pages, while **`michanbot-brain`** stays standalone and private inside Cloudflare to manage your bot's personality, short-term chat memory, and Gemini requests—receiving one-way RPC calls from `michanbot-twitch` with no reverse binding required.

## Why it's built this way

1. **Privacy first** — Chat history is only read from the last 24 hours and automatically purged by daily cleanup (within ~48 hours physically), private chat text and keys are never logged by application diagnostics, and Brain is not publicly accessible from the internet. See [PRIVACY.md](PRIVACY.md).
2. **Low-cost & free-tier friendly** — Designed to fit within Cloudflare's free plan and Google Gemini's unpaid quota for small-to-medium streams, subject to provider eligibility, regional paid-service terms, and daily/per-minute quotas.
3. **Friendly over smart** — Built to feel like a warm, cozy stream companion rather than a search engine.

## Good to know

- **AI-driven implementation:** I only maintain the overall development direction and architecture. The detailed implementation is mainly driven by AI—correctness and security aren't guaranteed, so please review and use it at your own risk.
- **No stream vision or audio:** The bot only reads chat messages and basic stream status (live or offline)—it cannot see your screen or hear stream audio.
- **Best-effort language detection:** The bot tries to guess the reply language from the message itself, recent chat, and channel info—which isn't always perfect. When unsure, it may fall back to your default language or answer in multiple languages. See [Language Detection](docs/features/language-detection.md) for details.
- **Short-term memory only:** It only loads a few minutes of recent chat for replies (enforcing a 24-hour read cutoff, with physical rows purged within ~48 hours by the daily cron), so it won't remember yesterday's stream.
- **Provider eligibility & quotas:** Busy chats can hit Google Gemini rate limits (causing brief pauses or fallback replies) or Cloudflare Queues Free limits (10,000 ops/day ≈ ~3,300 chat messages/day). Under Google's Gemini API Additional Terms of Service, operators must be **18+**, the API **cannot** be used in services directed towards or likely to be accessed by individuals under 18, and **Paid Services** are required when serving users in the EEA, Switzerland, or the UK—see [PRIVACY.md](PRIVACY.md).
- **Needs a platform adapter:** Brain does not connect to Twitch directly—pair it with **[michanbot-twitch-public](https://github.com/michanbot19/michanbot-twitch-public)** for the core Twitch bot. Optional extensions (`michanbot-discord-public` for Discord chat, `michanbot-monitor-public` for health checks) are separate repositories and are not required.

---

## Setup

Choose **one** deployment workflow (do not mix them on the same repository):

### Option A: Browser-based setup *(no terminal or coding tools needed — ~1 hour)*

Creates your own **private** GitHub repository containing your non-secret `wrangler.jsonc` and deploys automatically through Cloudflare Workers Builds:

1. **[Step 1 — Accounts & Gemini API Key](docs/setup/01-prerequisites.md)** *(~15–20 min)*
2. **[Step 2 — Create Storage & Settings in Cloudflare](docs/setup/02-cloudflare-resources.md)** *(~15–20 min)*
3. **[Step 3 — Set Your Bot's Core Personality](docs/setup/03-persona-and-secrets.md)** *(~10–15 min)*
4. **[Step 4 — Deploy Brain & Add Your API Key](docs/setup/04-deploy-and-verify.md)** *(~10 min)*

> **Using an AI assistant?** You can also open your favorite AI coding tool and ask:
> *"Help me set up this bot for my Twitch channel. Follow `docs/setup/01-prerequisites.md` (and then set up `michanbot-twitch-public`)."*

### Option B: CLI-based setup *(Wrangler CLI for developers)*

Clones the repository locally, keeps your `wrangler.jsonc` **git-ignored** (`npm run setup`), and deploys Brain standalone in a single step with `npm run deploy`. See the **[Developer / CLI Setup Guide](docs/SETUP_GUIDE.md)**.

---

## Links

- **[MiChanBot Twitch](https://github.com/michanbot19/michanbot-twitch-public)** — Core Twitch adapter (required to connect to Twitch chat)
- Optional extensions: **[MiChanBot Discord](https://github.com/michanbot19/michanbot-discord-public)** · **[MiChanBot Monitor](https://github.com/michanbot19/michanbot-monitor-public)**
- [Feature requests & contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
- [Privacy policy](PRIVACY.md) · [Security policy](SECURITY.md) · [MIT License](LICENSE)

<details>
<summary>Technical documentation (for developers)</summary>

- [CLI Setup Guide](docs/SETUP_GUIDE.md)
- [Configuration Reference](docs/CONFIGURATION.md)
- [Configuration Errors](docs/CONFIGURATION_ERRORS.md)
- [Context Providers](docs/CONTEXT_PROVIDERS.md)
- [Module Architecture](docs/MODULES.md)

</details>
