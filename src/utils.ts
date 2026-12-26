import type { ReplyLanguage } from "./generation-types.ts";
import { isReplyLanguage } from "./language.ts";
import {
  normalizeLanguageSpec,
  type AdaptedLanguageSource,
  type LanguageAdaptationContext,
  type LanguageConfidence
} from "./language-adaptation.ts";

/** Public message and authorization types for Brain's shared utilities. */
export interface TwitchReplyParent {
  parentMessageId: string;
  parentMessageText: string;
  parentUserId: string;
  parentUsername: string;
  threadMessageId: string;
  threadUserId?: string;
  threadUsername?: string;
}

export interface TwitchRedemptionContext {
  readonly redemptionId: string;
  readonly rewardId: string;
  readonly rewardTitle: string;
  /** Trusted per-reward directive configured by the channel owner in TWITCH_CONFIG KV. */
  readonly prompt: string;
  /** Optional untrusted text entered by the redeeming viewer. */
  readonly userInput: string | null;
}

export interface TwitchFollowContext {
  /** RFC3339 timestamp from the Twitch channel.follow event. */
  readonly followedAt: string;
  /** Trusted greeting directive configured by the channel owner in TWITCH_CONFIG KV. */
  readonly prompt: string;
}

export interface NormalizedMessage {
  platform: string;
  channelId: string;
  /** Optional Twitch broadcaster login supplied by the trusted adapter. */
  channelLogin?: string;
  userId: string;
  username: string;
  text: string;
  languageText: string | null;
  /** Optional explicit reply language override supplied by the trusted adapter (e.g., per-reward config). */
  replyLanguage?: ReplyLanguage | null;
  messageId: string;
  sourceChannelId: string;
  sourceChannelLogin: string;
  sourceMessageId: string;
  sharedChat: boolean;
  reply: TwitchReplyParent | null;
  /** Optional Twitch Channel Points redemption context supplied by the trusted adapter. */
  redemption?: TwitchRedemptionContext | null;
  /** Optional Twitch new-follower greeting context supplied by the trusted adapter. */
  follow?: TwitchFollowContext | null;
  /** Optional supplementary information supplied by the trusted platform adapter. */
  supplementaryContext?: string | null;
  context: unknown[];
  /** Optional wider recent messages from the same user for language detection. */
  userLanguageHistory?: ReadonlyArray<{ username?: string; text?: string; languageText?: string | null }>;
  /** Optional internal trusted language adaptation context computed by Brain queue orchestration. */
  languageAdaptation?: LanguageAdaptationContext | null;
  /** Optional v1 context entries attached by the calling adapter (validated by Brain context policy). */
  contextEntries?: unknown;
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(data, null, 2),
    {
      status,
      headers: {
        "Content-Type":
          "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    }
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve =>
    setTimeout(resolve, ms)
  );
}

// ============================================================
// NATIVE TWITCH REPLY NORMALIZATION
// ============================================================

function normalizeReply(value: unknown): TwitchReplyParent | null {
  const input = value as Record<string, unknown> | null;
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.parentMessageText !== "string"
  ) {
    return null;
  }

  const parentMessageText =
    input.parentMessageText.trim().slice(0, 1000);

  if (!parentMessageText) {
    return null;
  }

  const threadUserId = String(input.threadUserId || "").trim().slice(0, 64);
  const threadUsername = String(input.threadUsername || "").trim().slice(0, 50);

  return {
    parentMessageId: String(
      input.parentMessageId || ""
    ).trim(),
    parentMessageText,
    parentUserId: String(
      input.parentUserId || ""
    ).trim(),
    parentUsername: String(
      input.parentUsername || ""
    ).trim().slice(0, 50),
    threadMessageId: String(
      input.threadMessageId || ""
    ).trim(),
    ...(threadUserId ? { threadUserId } : {}),
    ...(threadUsername ? { threadUsername } : {})
  };
}

function normalizeRedemption(value: unknown): TwitchRedemptionContext | null {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }

  const redemptionId = typeof input.redemptionId === "string"
    ? input.redemptionId.trim().slice(0, 128)
    : "";
  const rewardId = typeof input.rewardId === "string"
    ? input.rewardId.trim().slice(0, 128)
    : "";
  const rewardTitle = typeof input.rewardTitle === "string"
    ? input.rewardTitle.trim().slice(0, 200)
    : "";
  const prompt = typeof input.prompt === "string"
    ? input.prompt.trim().slice(0, 1000)
    : "";

  if (!redemptionId || !rewardId || !rewardTitle || !prompt) {
    return null;
  }

  const rawUserInput = typeof input.userInput === "string"
    ? input.userInput.trim().slice(0, 500)
    : "";

  return {
    redemptionId,
    rewardId,
    rewardTitle,
    prompt,
    userInput: rawUserInput || null
  };
}

function normalizeFollow(value: unknown): TwitchFollowContext | null {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }

  const followedAt = typeof input.followedAt === "string"
    ? input.followedAt.trim().slice(0, 64)
    : "";
  const prompt = typeof input.prompt === "string"
    ? input.prompt.trim().slice(0, 1000)
    : "";

  if (!followedAt || !prompt) {
    return null;
  }

  return { followedAt, prompt };
}

const ALLOWED_ADAPTED_SOURCES = new Set<AdaptedLanguageSource>([
  "explicit",
  "current_message",
  "reply_parent",
  "thai_laughter",
  "established_viewer",
  "user_context",
  "user_history",
  "twitch_broadcast_language",
  "default"
]);

const ALLOWED_CONFIDENCES = new Set<LanguageConfidence>([
  "confirmed",
  "established",
  "unconfirmed",
  "unknown"
]);

function normalizeLanguageAdaptation(value: unknown): LanguageAdaptationContext | null {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object" || Array.isArray(input) || input.enabled !== true) {
    return null;
  }

  const resolvedSpec =
    normalizeLanguageSpec(input.resolvedLanguageCode) ||
    normalizeLanguageSpec(input.resolvedLanguage);
  const bridgeSpec =
    normalizeLanguageSpec(input.bridgeLanguageCode) ||
    normalizeLanguageSpec(input.bridgeLanguage);

  if (
    !resolvedSpec ||
    !bridgeSpec ||
    typeof input.source !== "string" ||
    !ALLOWED_ADAPTED_SOURCES.has(input.source as AdaptedLanguageSource) ||
    typeof input.confidence !== "string" ||
    !ALLOWED_CONFIDENCES.has(input.confidence as LanguageConfidence) ||
    typeof input.established !== "boolean" ||
    typeof input.includeIntroduction !== "boolean"
  ) {
    return null;
  }

  return {
    enabled: true,
    resolvedLanguage: resolvedSpec.name,
    resolvedLanguageCode: resolvedSpec.code,
    source: input.source as AdaptedLanguageSource,
    confidence: input.confidence as LanguageConfidence,
    established: input.established,
    includeIntroduction: input.includeIntroduction,
    bridgeLanguage: bridgeSpec.name,
    bridgeLanguageCode: bridgeSpec.code
  };
}

// ============================================================
// NORMALIZE INCOMING MESSAGE
// ============================================================

export function normalizeMessage(value: unknown): NormalizedMessage {
  const input = value as Record<string, unknown> | null;
  if (!input || typeof input !== "object") {
    throw new Error("Invalid message.");
  }

  const rawSupplementary =
    typeof input.supplementaryContext === "string"
      ? input.supplementaryContext.trim().slice(0, 4000)
      : "";

  const message: NormalizedMessage = {
    platform: String(input.platform || ""),
    channelId: String(input.channelId || ""),
    channelLogin: typeof input.channelLogin === "string" && /^[a-z0-9_]{1,25}$/i.test(input.channelLogin) ? input.channelLogin : "",
    userId: String(input.userId || ""),
    username: String(input.username || ""),
    text: String(input.text || ""),
    // Optional Twitch fragment text with emote identifiers removed.
    // An empty string is intentional for emote-only messages.
    languageText: typeof input.languageText === "string"
      ? input.languageText
      : null,
    replyLanguage: isReplyLanguage(input.replyLanguage)
      ? input.replyLanguage
      : null,
    messageId: String(input.messageId || ""),

    sourceChannelId: String(
      input.sourceChannelId ||
      input.channelId ||
      ""
    ),

    sourceChannelLogin: String(
      input.sourceChannelLogin || ""
    ),

    sourceMessageId: String(
      input.sourceMessageId ||
      input.messageId ||
      ""
    ),

    sharedChat: input.sharedChat === true,

    // NEW: Native Twitch Reply parent.
    reply: normalizeReply(input.reply),

    redemption: normalizeRedemption(input.redemption),

    supplementaryContext: rawSupplementary ? rawSupplementary : null,

    context: Array.isArray(input.context)
      ? input.context
      : [],

    userLanguageHistory: Array.isArray(input.userLanguageHistory)
      ? input.userLanguageHistory
      : []
  };

  const languageAdaptation = normalizeLanguageAdaptation(input.languageAdaptation);
  if (languageAdaptation) {
    message.languageAdaptation = languageAdaptation;
  }

  if (input.contextEntries !== undefined) {
    message.contextEntries = input.contextEntries;
  }

  // A redemption directive takes precedence; one message never carries two event directives.
  const follow = message.redemption ? null : normalizeFollow(input.follow);
  if (follow) {
    message.follow = follow;
  }

  if (
    !message.platform ||
    !message.channelId ||
    !message.userId ||
    !message.username ||
    !message.messageId ||
    !message.text.trim()
  ) {
    throw new Error(
      "Missing required message fields."
    );
  }

  return message;
}

import { normalizeBotLogin } from "./environment.ts";

function buildMentionRegex(botLogin: unknown, globalFlag = false): RegExp {
  const login = normalizeBotLogin(botLogin);
  return new RegExp(`@${login}(?![a-z0-9_])`, globalFlag ? "gi" : "i");
}

export function isTwitchMention(text: unknown, botLogin: unknown): boolean {
  return buildMentionRegex(botLogin, false).test(
    String(text || "")
  );
}

export function stripBotMentions(text: unknown, botLogin?: unknown): string {
  const raw = String(text || "");
  if (botLogin === undefined || botLogin === null || botLogin === "") {
    return raw.trim();
  }
  return raw
    .replace(buildMentionRegex(botLogin, true), "")
    .trim();
}
