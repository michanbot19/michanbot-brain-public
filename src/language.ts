import type { ReplyLanguage } from "./generation-types.ts";

export const ALLOWED_REPLY_LANGUAGES: readonly ReplyLanguage[] = [
  "Thai",
  "Japanese",
  "English"
];

export const DEFAULT_FALLBACK_LANGUAGE: ReplyLanguage = "Thai";

const CHANNEL_CONTEXT_VOTE_WINDOW = 5;

const ALL_MENTIONS_PATTERN = /(^|\s)@[a-z0-9_]{1,25}(?![a-z0-9_])/gi;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/gi;
const EDGE_PUNCTUATION_PATTERN = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const INNER_PUNCTUATION_PATTERN = /[\p{P}\p{S}]+/gu;
const CAMEL_CASE_PATTERN = /[a-z][A-Z]/;

// Universal Twitch/chat laughter, emotes, and short interjections that should
// not force a switch to English on a multilingual channel.
const NEUTRAL_LATIN_TOKEN_PATTERN = new RegExp(
  "^(?:" +
    "5{2,}|" +
    "lol+|lmao+|lmfao+|rofl+|w{2,}|" +
    "ha(?:ha)*|he(?:he)*|hi(?:hi)+|ke(?:ke)+|xd+|" +
    "kekw|lul+w?|lule|omegalul|" +
    "ok+|k+|gg+|wp|ggwp|gl|hf|glhf|" +
    "o7|rip|f|uwu|owo|ez|" +
    "pog+|poggers|kappa|sadge|copium|bedge|based|" +
    "clap|hype|prayge|aware|nodders|wiggle|catjam|yep|nope|huh|icant|bonk|boop|" +
    "hi|yo|ty|thx|np|brb|afk|lurk|lurking|bye|byebye|omg|wtf" +
  ")$",
  "i"
);

export type LanguageResolutionSource =
  | "explicit"
  | "current_message"
  | "reply_parent"
  | "thai_laughter"
  | "user_context"
  | "user_history"
  | "channel_context"
  | "default";

export interface ResolvedReplyLanguage {
  readonly language: ReplyLanguage;
  readonly source: LanguageResolutionSource;
}

export interface ReplyParentLanguageContext {
  readonly parentMessageText?: string | null;
}

export interface LanguageContextEntry {
  readonly username?: string | null;
  readonly text?: string | null;
  readonly languageText?: string | null;
}

export interface IdentifyLanguageOptions {
  readonly botLogin?: unknown;
  readonly ignoredTokens?: ReadonlySet<string> | ReadonlyArray<string>;
}

export interface DetectReplyLanguageOptions {
  /** Explicit override (for example a per-reward language setting in KV). */
  readonly explicitLanguage?: ReplyLanguage | null;
  /** Author username of the current message or event. */
  readonly username?: string | null;
  /** Additional user-specific recent messages loaded from memory. */
  readonly userHistory?: ReadonlyArray<LanguageContextEntry | null>;
  /**
   * Skip other viewers' recent channel chat when no author-specific history is
   * found (used for Channel Points redemptions so they rely only on the
   * redeemer's own history before falling back to the default language).
   */
  readonly ignoreChannelContext?: boolean;
  /** Fallback language when no current or historical language signal exists. */
  readonly defaultLanguage?: ReplyLanguage;
  /** Optional known emote codes to ignore when evaluating plain text. */
  readonly ignoredTokens?: ReadonlySet<string> | ReadonlyArray<string>;
}

export function isReplyLanguage(value: unknown): value is ReplyLanguage {
  return (
    typeof value === "string" &&
    (ALLOWED_REPLY_LANGUAGES as readonly string[]).includes(value)
  );
}

function toIgnoredSet(
  ignoredTokens?: ReadonlySet<string> | ReadonlyArray<string>
): ReadonlySet<string> | null {
  if (!ignoredTokens) return null;
  if ("size" in ignoredTokens) {
    return ignoredTokens.size > 0 ? ignoredTokens : null;
  }
  return ignoredTokens.length > 0 ? new Set(ignoredTokens) : null;
}

function stripMentionsAndUrls(text: unknown, botLogin?: unknown): string {
  let result = String(text ?? "");
  if (typeof botLogin === "string") {
    const handle = botLogin.trim().replace(/^@/, "");
    if (/^[a-z0-9_]{1,25}$/i.test(handle)) {
      result = result.replace(new RegExp(`@${handle}(?![a-z0-9_])`, "gi"), "");
    }
  }
  return result
    .replace(ALL_MENTIONS_PATTERN, "$1")
    .replace(URL_PATTERN, " ")
    .trim();
}

export function isThaiLaughter(text: unknown, botLogin?: unknown): boolean {
  const raw = String(text ?? "").trim();
  if (!raw || raw.startsWith("!")) return false;
  const cleaned = stripMentionsAndUrls(raw, botLogin);
  return /^5{2,}[+!?.\s]*$/.test(cleaned);
}

export function identifyLanguage(
  text: unknown,
  options: IdentifyLanguageOptions | unknown = {}
): ReplyLanguage | null {
  const opts: IdentifyLanguageOptions =
    options && typeof options === "object" && !Array.isArray(options)
      ? (options as IdentifyLanguageOptions)
      : { botLogin: options };

  const raw = String(text ?? "").trim();
  if (!raw || raw.startsWith("!")) {
    return null;
  }

  const cleaned = stripMentionsAndUrls(raw, opts.botLogin);
  if (!cleaned) {
    return null;
  }

  const thaiCount = (cleaned.match(/[\u0E00-\u0E7F]/g) || []).length;
  const japaneseCount = (
    cleaned.match(/[\u3040-\u30FF\u3400-\u9FFF\uFF66-\uFF9F]/g) || []
  ).length;

  if (thaiCount > japaneseCount && thaiCount > 0) {
    return "Thai";
  }

  if (japaneseCount > 0) {
    return "Japanese";
  }

  const ignored = toIgnoredSet(opts.ignoredTokens);

  for (const rawToken of cleaned.split(/\s+/)) {
    const token = rawToken.replace(EDGE_PUNCTUATION_PATTERN, "");
    if (!token) continue;
    if (ignored?.has(token)) continue;
    // Skip underscore-joined identifiers (custom emotes/usernames) and camelCase emotes.
    if (token.includes("_")) continue;
    if (CAMEL_CASE_PATTERN.test(token)) continue;

    const alphaNum = token.toLowerCase().replace(INNER_PUNCTUATION_PATTERN, "");
    if (!alphaNum || /\d/.test(alphaNum)) continue;
    if (NEUTRAL_LATIN_TOKEN_PATTERN.test(alphaNum)) continue;

    if (/[a-z]{2,}/i.test(alphaNum)) {
      return "English";
    }
  }

  return null;
}

function normalizeUsername(username: unknown): string {
  return typeof username === "string" ? username.trim().toLowerCase() : "";
}

function entryLanguageText(entry: LanguageContextEntry | null | undefined): string {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.languageText === "string") return entry.languageText;
  return typeof entry.text === "string" ? entry.text : "";
}

function detectLanguageFromEntries(
  entries: ReadonlyArray<LanguageContextEntry | null> | undefined,
  opts: IdentifyLanguageOptions,
  filterUsername?: string
): ReplyLanguage | null {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry) continue;
    if (filterUsername && normalizeUsername(entry.username) !== filterUsername) {
      continue;
    }
    const language = identifyLanguage(entryLanguageText(entry), opts);
    if (language) {
      return language;
    }
  }

  return null;
}

function detectChannelContextLanguage(
  context: ReadonlyArray<LanguageContextEntry | null> | undefined,
  opts: IdentifyLanguageOptions
): ReplyLanguage | null {
  if (!Array.isArray(context) || context.length === 0) {
    return null;
  }

  const counts: Record<ReplyLanguage, number> = {
    Thai: 0,
    Japanese: 0,
    English: 0
  };
  const latestIndex: Record<ReplyLanguage, number> = {
    Thai: -1,
    Japanese: -1,
    English: -1
  };

  let meaningful = 0;

  for (let i = context.length - 1; i >= 0 && meaningful < CHANNEL_CONTEXT_VOTE_WINDOW; i--) {
    const language = identifyLanguage(entryLanguageText(context[i]), opts);
    if (!language) continue;
    counts[language]++;
    if (latestIndex[language] === -1) {
      latestIndex[language] = i;
    }
    meaningful++;
  }

  if (meaningful === 0) {
    return null;
  }

  let winner: ReplyLanguage = "Thai";
  let bestCount = -1;
  let bestIndex = -1;

  for (const lang of ALLOWED_REPLY_LANGUAGES) {
    const count = counts[lang];
    const index = latestIndex[lang];
    if (count > bestCount || (count === bestCount && index > bestIndex)) {
      winner = lang;
      bestCount = count;
      bestIndex = index;
    }
  }

  return winner;
}

/**
 * Returns true only when current text, reply parent, Thai laughter, and the
 * already-loaded channel context do not identify the author's language, so the
 * caller can avoid an extra D1 user-history lookup for normal chat messages.
 */
export function needsUserLanguageHistory(
  text: unknown,
  context: ReadonlyArray<LanguageContextEntry | null> = [],
  reply: ReplyParentLanguageContext | null = null,
  botLogin?: unknown,
  options: DetectReplyLanguageOptions = {}
): boolean {
  if (isReplyLanguage(options.explicitLanguage)) {
    return false;
  }

  const targetUsername = normalizeUsername(options.username);
  if (!targetUsername) {
    return false;
  }

  const tokenOpts: IdentifyLanguageOptions = {
    botLogin,
    ignoredTokens: options.ignoredTokens
  };

  if (identifyLanguage(text, tokenOpts)) {
    return false;
  }

  if (reply?.parentMessageText && identifyLanguage(reply.parentMessageText, tokenOpts)) {
    return false;
  }

  if (isThaiLaughter(text, botLogin)) {
    return false;
  }

  if (detectLanguageFromEntries(context, tokenOpts, targetUsername)) {
    return false;
  }

  return true;
}

export function resolveReplyLanguage(
  text: unknown,
  context: ReadonlyArray<LanguageContextEntry | null> = [],
  reply: ReplyParentLanguageContext | null = null,
  botLogin?: unknown,
  options: DetectReplyLanguageOptions = {}
): ResolvedReplyLanguage {
  // 1. Explicit per-event or per-reward override (e.g. channel point reward config).
  if (isReplyLanguage(options.explicitLanguage)) {
    return { language: options.explicitLanguage, source: "explicit" };
  }

  const tokenOpts: IdentifyLanguageOptions = {
    botLogin,
    ignoredTokens: options.ignoredTokens
  };

  // 2. Explicit language in the current message or viewer redemption input.
  const current = identifyLanguage(text, tokenOpts);
  if (current) {
    return { language: current, source: "current_message" };
  }

  // 3. Native Twitch Reply parent takes precedence over unrelated chat.
  if (reply?.parentMessageText) {
    const parentLanguage = identifyLanguage(reply.parentMessageText, tokenOpts);
    if (parentLanguage) {
      return { language: parentLanguage, source: "reply_parent" };
    }
  }

  // 4. Thai-style numeric laughter ("5555", "5555+").
  if (isThaiLaughter(text, botLogin)) {
    return { language: "Thai", source: "thai_laughter" };
  }

  // 5. The current user's own recent chat history (in-window context first, then wider user history).
  const targetUsername = normalizeUsername(options.username);
  if (targetUsername) {
    const inContextUserLang = detectLanguageFromEntries(context, tokenOpts, targetUsername);
    if (inContextUserLang) {
      return { language: inContextUserLang, source: "user_context" };
    }
    const widerUserLang = detectLanguageFromEntries(options.userHistory, tokenOpts);
    if (widerUserLang) {
      return { language: widerUserLang, source: "user_history" };
    }
  }

  // 6. Majority of recent meaningful channel chat messages (skipped when
  //    ignoreChannelContext is set, e.g. for Channel Points redemptions).
  if (!options.ignoreChannelContext) {
    const channelLanguage = detectChannelContextLanguage(context, tokenOpts);
    if (channelLanguage) {
      return { language: channelLanguage, source: "channel_context" };
    }
  }

  // 7. Configured channel default language.
  return {
    language: isReplyLanguage(options.defaultLanguage)
      ? options.defaultLanguage
      : DEFAULT_FALLBACK_LANGUAGE,
    source: "default"
  };
}

export function detectReplyLanguage(
  text: unknown,
  context: ReadonlyArray<LanguageContextEntry | null> = [],
  reply: ReplyParentLanguageContext | null = null,
  botLogin?: unknown,
  options: DetectReplyLanguageOptions = {}
): ReplyLanguage {
  return resolveReplyLanguage(text, context, reply, botLogin, options).language;
}
