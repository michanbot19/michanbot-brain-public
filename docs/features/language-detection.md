# Language Detection & Natural Language Adaptation

> Back to [MiChanBot Brain README](../../README.md)

MiChanBot Brain decides what language to reply in automatically, without requiring viewers to type commands. It has two modes: **Standard Detection** (on by default) and optional **Natural Language Adaptation** (for international/multilingual channels).

## How it works

### Mode 1: Standard Detection (default, `LANGUAGE_ADAPTATION_ENABLED="false"`)

Standard detection resolves replies to one of three languages—**Thai**, **Japanese**, or **English**—in strict priority order:

1. **Explicit override:** Per-event language set by the adapter (for example, a Channel Points reward configured to always reply in Japanese).
2. **Current message text:** Inspected after stripping `@mentions`, URLs, Twitch emote fragments, and matched custom glossary emotes.
   - Messages starting with `!` are ignored.
   - Neutral Twitch tokens (`lol`, `gg`, `www`, `pog`, `kappa`, `hi`, `yo`, `ty`, `brb`, `5555`, emojis, `_`-joined or `camelCase` emote names) do not force a switch to English.
3. **Native Twitch Reply parent:** If the viewer used Twitch's Reply button and their own message is neutral (for example, an emote or `"?"`), Brain checks the replied-to message.
4. **Thai numeric laughter:** Messages like `5555` or `5555+` resolve to **Thai**.
5. **Viewer's own recent history:** Checks the viewer's prior messages in the 5-minute chat window first, then up to 10 messages from that viewer in the last 24 hours (if D1 chat memory is enabled).
6. **Recent channel chat majority:** Votes across the last 5 meaningful messages in the channel (tie broken by most recent). **Skipped** for Channel Points redemptions and Follower Greetings so other viewers' chat does not override the redeemer's or follower's language.
7. **Default fallback:** `DEFAULT_LANGUAGE` (`English` in `wrangler.example.jsonc`; falls back to `Thai` if the variable is omitted completely).

### Mode 2: Natural Language Adaptation (optional, `LANGUAGE_ADAPTATION_ENABLED="true"`)

Designed for international streams where viewers may first interact without writing text (such as following or redeeming a 1-click reward) or may speak languages beyond Thai, Japanese, and English:

1. **Confirmed current input:** Same stripping and neutral-token rules as Standard mode, plus script detection for **Korean** (Hangul), **Arabic**, **Hindi** (Devanagari), and **Vietnamese** diacritics.
2. **Established viewer language:** Stored per `(platform, channel_id, user_id)` in D1 (`viewer_language_state`) once the viewer sends a clear message. Retained for **180 days** of inactivity and cleaned up by Brain's daily `0 18 * * *` UTC cron.
3. **Public Twitch broadcast language hint (unconfirmed):** Only when steps 1–2 have no signal and `LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED="true"`, Brain lazily asks `michanbot-twitch` to fetch the viewer's public `broadcaster_language` (`GET /helix/channels`, discarding all other channel fields).
   - Cached in D1 for `LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS` (default **7 days**; 5-minute backoff on transient errors).
   - Twitch's platform default `"en"` is treated as a **weak/unconfigured signal** when the channel's `DEFAULT_LANGUAGE` is non-English, falling back to `DEFAULT_LANGUAGE` instead of assuming English.
   - A broadcast hint is **never** promoted to `established_language` on its own.
4. **Default fallback + one-time bridge introduction:** When replying in an unconfirmed/guessed language and `LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED="true"`, Brain appends a short, natural sentence in `LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE` (default `en`) inviting the viewer to chat in whichever language they prefer—so the first uncertain reply can include two languages (the guessed reply language plus the short bridge invitation).
   - Claimed atomically in D1 (60-second lease) and marked sent **only after Twitch confirms delivery**, so it is sent at most once per viewer.
   - Reply character budget temporarily expands from **250 to 350 characters** (still safely below Twitch's 500-character limit); if too long, the introduction is shortened or dropped before truncating the actual reply (recognizing standard punctuation and Unicode emojis as sentence boundaries), and non-Gemini fallbacks use persona-neutral phrasing.

## Configuration & defaults

| Setting | Default | Description |
| --- | --- | --- |
| `DEFAULT_LANGUAGE` | `"Thai"` (runtime) / `"English"` (`wrangler.example.jsonc`) | Fallback language: `"English"`, `"Thai"`, or `"Japanese"` |
| `LANGUAGE_ADAPTATION_ENABLED` | `"false"` | Enable per-viewer state, 48 allowlisted ISO 639-1 languages, Twitch hint lookup, and cold-start intro |
| `LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE` | `"en"` | Language for the one-time cold-start invitation (ISO 639-1 code or name) |
| `LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED` | `"true"` | Allow lazy Twitch `broadcaster_language` lookup when unconfirmed |
| `LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS` | `"604800"` (7 days) | Cache TTL in seconds (minimum `60`) |
| `LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED` | `"true"` | Include one-time bridge invitation on unconfirmed cold starts |

> Brain automatically creates `viewer_language_state` on first D1 use (and `migrations/0002_viewer_language_state.sql` remains available for CLI workflows). In the one-way `Twitch → Brain` flow, `michanbot-twitch` performs the `broadcaster_language` lookup locally when Brain requests it *(legacy Brain-owned Queue deployments use `getViewerBroadcastLanguage()`)*.

## Limitations & edge cases

- **Heuristic script rules, not an ML language classifier:** Detection counts Unicode script characters and checks Latin words rather than running an AI classifier.
  - **Other Latin-script languages** (for example Spanish, French, German, Indonesian, or Tagalog) and **romanized Thai/Japanese** (such as `"sawadee"` or `"arigatou"`) are classified as **English** by the heuristic. (With Language Adaptation enabled, Gemini is additionally instructed to respond naturally if the viewer clearly wrote in another supported language, which helps reduce mismatches.)
  - **Chinese (Han/CJK) characters** overlap with Unicode block `U+3400–U+9FFF` used for Japanese kanji, so pure Chinese text is detected as **Japanese** by the script heuristic.
- **Standard mode only targets 3 languages:** With Language Adaptation off, Brain only resolves to `Thai`, `Japanese`, or `English`.
- **Uncertain replies may contain multiple languages:** When Language Adaptation's cold-start introduction is triggered on an unconfirmed reply (for example, a Thai main reply + an English bridge invitation), the message intentionally includes two languages.
- **Short neutral messages can inherit surrounding chat (Standard mode):** In Standard mode, a mention containing only emotes or `"?"` from a new viewer can inherit the majority language of the last 5 meaningful channel messages.
- **No viewer text on follows & 1-click redemptions:** These events carry no viewer text, so language can only come from explicit reward settings, prior viewer history, optional Twitch `broadcaster_language`, or `DEFAULT_LANGUAGE`.
- **Twitch `broadcaster_language` is often unset or inaccurate:** Viewers who never streamed (or never changed their dashboard language) often have empty, `"other"`, or default `"en"` values.
- **Per-viewer state requires D1:** If `CHAT_MEMORY_DB` is unavailable, Language Adaptation degrades gracefully without persisting viewer language or deduplicating introductions.
- **Custom emotes are only ignored if known:** Unlisted third-party emotes (such as lowercase BTTV/7TV codes without underscores or camelCase) may be treated as English words unless added to Twitch's Emote Meanings glossary.

## Related docs

- [Configuration Reference](../CONFIGURATION.md)
- [Setup Step 3 — Persona & Language Adaptation](../setup/03-persona-and-secrets.md)
- [Privacy Policy](../../PRIVACY.md)
