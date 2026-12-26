/**
 * Outbound chat sanitizer and untrusted-input delimiter helpers.
 *
 * Defends Twitch and Discord chat against prompt-injection payloads that try to:
 * - Trigger Twitch/Discord moderation or bot commands (leading '/', '.', '!')
 * - Ping '@everyone', '@here', or raw Discord role/channel/user snowflaked mentions
 * - Inject bidi override / zero-width / ASCII control characters
 * - Break out of untrusted chat history delimiters in prompts
 */

const UNSAFE_CONTROL_AND_BIDI =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g;

export interface SanitizeOutboundOptions {
  readonly maxLength: number;
  readonly stripSurroundingQuotes?: boolean;
}

/**
 * Clean model-generated text before returning it to Twitch or Discord adapters.
 */
export function sanitizeOutboundText(
  rawText: unknown,
  options: SanitizeOutboundOptions
): string {
  let text = String(rawText || "")
    .replace(UNSAFE_CONTROL_AND_BIDI, "")
    .replace(/\s+/g, " ")
    .trim();

  if (options.stripSurroundingQuotes) {
    text = text.replace(/^["“”]+|["“”]+$/g, "").trim();
  }

  // Neutralize Discord mass-mention tokens and raw role/user/channel mention tags.
  text = text
    .replace(/@(everyone|here)\b/gi, "@ $1")
    .replace(/<@(&|!)?(\d+)>/g, "@$2")
    .replace(/<#(\d+)>/g, "#$1")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading characters that Twitch or Discord bots interpret as commands
  // (e.g. '/ban', '/timeout', '/raid', '.ban', '!cmd', '/// /vip').
  text = text.replace(/^(?:[/.!\\]+\s*)+/, "").trim();

  return Array.from(text)
    .slice(0, options.maxLength)
    .join("")
    .trim();
}

/**
 * Strip control/bidi characters and neutralize XML/delimiter-like tags inside
 * untrusted viewer text or usernames before embedding them in Gemini prompts.
 */
export function sanitizeUntrustedPromptText(rawText: unknown, maxChars = 1000): string {
  const cleaned = String(rawText || "")
    .replace(UNSAFE_CONTROL_AND_BIDI, "")
    .replace(/<\/?(?:untrusted|system|instructions|context|reply_target|viewer_message)[^>]*>/gi, "[tag]")
    .trim();

  return Array.from(cleaned).slice(0, maxChars).join("");
}

/**
 * Explicit Gemini safety thresholds across all generation paths so safety
 * behavior does not silently drift with upstream default changes, without
 * over-blocking normal conversational chat banter.
 */
export const GEMINI_SAFETY_SETTINGS = Object.freeze([
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" }
]);
