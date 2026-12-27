# Splitting a Twitch-centric bot personality safely

Originally, Brain's `gemini:instructions` combined the bot's core personality with the assumption that the broadcaster was running a live Twitch stream. Because Discord and generic generation read the same KV key, a Discord conversation could inherit stream-specific identity and live-status claims.

**We do not delete the old key or replace existing personality content automatically.** Export your private prompt, split it into a reviewed Brain core persona and platform-specific instructions, and provision them in the owning Workers before deploying.

## `gemini:persona:core` (Brain KV)

Keep your character's full reusable identity and behavioral rules in `BRAIN_CONFIG` *(or legacy `MICHANBOT_CONFIG`)* under `gemini:persona:core`:

- Character identity: nicknames, pronouns, tone, and speaking style
- Personality balance: moods, opinions, gentle humor, and kindness
- Natural, explicitly fictional character roleplay; no fabricated real-life claims
- Language behavior, honorific conventions, and emoji preferences
- Knowledge boundaries, honesty, privacy, jailbreak resistance, and safety
- No factual assertions about anyone's current activity without verified context

**Exclude** Twitch-specific assumptions (watching a live stream or screen), Twitch emotes, Twitch usernames, and private streamer facts. Keep shared character details intact in `gemini:persona:core`.

Example opening sentence (see [examples/sample-persona.txt](../examples/sample-persona.txt) for a neutral starter):

> You are ExampleBot, a friendly, cheerful fictional companion who enjoys creative conversation and keeps replies concise and welcoming.

## Twitch platform instructions (`TWITCH_CONFIG` KV key `instructions`)

In the **Twitch adapter**, keep Twitch-only rules in its own `TWITCH_CONFIG` KV namespace (managed via `/admin` or Wrangler KV):

- Twitch chat style and response length; Twitch emote semantics and mention formatting
- Stream/screen awareness: do **not** pretend to see the screen, hear audio, or know what is currently on stream
- Channel-specific context and broadcaster notes (kept strictly in your private KV, never committed to Git)
- Verified streaming status only when the Twitch adapter supplies it

Make the stream rule explicit:

> You may be replying in Twitch chat, but that alone does not establish that the broadcaster is live. Do not claim the broadcaster is currently streaming or on screen without verified live status provided by the Twitch adapter.

In the one-way `Twitch → Brain` architecture, `michanbot-twitch` loads these instructions from `TWITCH_CONFIG` locally and passes them to Brain as trusted `platformContextEntries` on `processTwitchMessage()` / `diagnoseTwitchReply()` *(legacy `getContextEntries()` / `getBrainInstructions()` RPCs remain only for transitional Queue cutovers)*.

## Discord platform instructions (`DISCORD_CONFIG` KV key `instructions`)

Keep Discord behavior separate from core and Twitch. A minimal additional policy:

> You are chatting with a Discord community member, not viewing a live stream. Do not assume the broadcaster is streaming or mention a stream unprompted. If asked whether a stream is live, say you cannot verify current status without an official status signal. Never invent stream events. Continue to follow your core character and language conventions.

The Discord Worker loads its platform instructions from its own private configuration and passes them via `platformInstructions` / `contextEntries` on generic and contextual generation.

## Twitch broadcaster context

Twitch's EventSub normalizer supplies `channelLogin` (the broadcaster's channel) alongside `channelId`. Brain adds the login to the current Twitch message context rather than hardcoding any account-specific names or streamer facts in Brain source code.

`channelLogin` must not be confused with `sourceChannelLogin`, which may identify another channel in Stream Together Shared Chat.

## Upgrade checklist

1. Back up your existing KV value `gemini:instructions` outside the repository.
2. Split it into a platform-neutral core persona (`gemini:persona:core`) and separate Twitch/Discord platform instructions.
3. Review that `gemini:persona:core` contains no unverified current-stream claims and works cleanly in both Discord and Twitch.
4. Provision `gemini:persona:core` in Brain KV and platform instructions in each adapter as described in [CONFIGURATION.md](CONFIGURATION.md).
5. Test a Twitch mention, a Discord generic message, and a Discord contextual follow-up.

The deprecated `gemini:instructions` key is intentionally **not** read as an automatic fallback.
