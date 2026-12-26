import { validateAdapterInstructions } from "./persona.ts";
import { assertGenerationEnvironment } from "./environment.ts";
import type { GenerationEnvironment, GeminiApiResponse, GeminiPart, GeneratedText, ReplyLanguage } from "./generation-types.ts";
import { enforceGenerationRateLimit } from "./rate-limit.ts";
import {
  assembleDiscordContextualRequest,
  validateDiscordContextualEntries,
  type ContextEntry
} from "./context/index.ts";

export interface ContextualInput {
  prompt: string;
  language: ReplyLanguage;
  maxLength?: number;
  /** Trusted adapter configuration (never user-supplied chat text). */
  platformInstructions?: string;
  /** Optional v1 Context Provider entries validated against Discord contextual policy. */
  contextEntries?: readonly ContextEntry[];
  /** Optional rate-limiting context supplied by the calling adapter. */
  platform?: string;
  channelId?: string;
  userId?: string;
}

export interface ContextualContinuation extends ContextualInput {
  model?: string;
  toolCall?: { name?: string };
  modelContent?: { parts?: GeminiPart[] };
  messages?: unknown;
}

interface ValidatedContext {
  prompt: string;
  language: ReplyLanguage;
  maxLength: number;
  platformInstructions?: string;
  eventContextLines: readonly string[];
  historyMessagesFromEntry?: unknown[];
  platform?: string;
  channelId?: string;
  userId?: string;
}

interface ContextualToolResponse {
  toolCall: { name: string; args: { limit?: number } };
  modelContent: { parts: GeminiPart[] };
  model: string;
}

export type ContextualResponse = GeneratedText | ContextualToolResponse;

type ModelCall = { limited: true; data?: never } | { data: GeminiApiResponse; limited?: never };

// Optional, Discord-facing on-demand context RPC.
// Existing Twitch queue and generateText() are intentionally untouched.
// Gemini may request ONE bounded lookup; the Discord adapter executes it.

import { CONFIG } from "./config.ts";
import { createQuotaModule } from "./modules/quota.ts";
import {
  GeminiError
} from "./quota.ts";
import {
  sanitizeOutboundText,
  sanitizeUntrustedPromptText
} from "./sanitize.ts";

export const HISTORY_TOOLS = Object.freeze(["get_recent_messages", "get_reply_parent"]);
const MAX_PROMPT = 4000;
const MAX_HISTORY = 12;
const TOOL_DECLARATIONS = [{
  name: "get_recent_messages",
  description: "Look up earlier messages in the current Discord channel only when the current request needs nearby conversation context. Do not call for standalone requests.",
  parameters: {
    type: "OBJECT",
    properties: {
      limit: { type: "INTEGER", description: "How many recent messages (1-12)." }
    },
    required: ["limit"]
  }
}, {
  name: "get_reply_parent",
  description: "Look up the specific Discord message this current message replies to, if any. Use for follow-up questions about that parent.",
  parameters: {
    type: "OBJECT",
    properties: {},
    required: []
  }
}];

function validate(value: unknown, phase: "start" | "finish" = "start"): ValidatedContext {
  const input = value as {
    prompt?: unknown;
    language?: unknown;
    maxLength?: unknown;
    platformInstructions?: unknown;
    contextEntries?: unknown;
    platform?: unknown;
    channelId?: unknown;
    userId?: unknown;
  } | null;
  if (!input || typeof input.prompt !== "string" ||
      !input.prompt.trim() || input.prompt.length > MAX_PROMPT ||
      !["Thai", "English", "Japanese"].includes(input.language as string)) {
    throw new Error("Invalid context generation input");
  }
  const cleanedPrompt = sanitizeUntrustedPromptText(input.prompt, MAX_PROMPT);
  if (!cleanedPrompt) {
    throw new Error("Invalid context generation input");
  }
  const legacyPlatformInstructions = validateAdapterInstructions(input.platformInstructions);
  const {
    platformInstructions,
    eventContextLines,
    historyMessagesFromEntry
  } = validateDiscordContextualEntries(input.contextEntries, phase, legacyPlatformInstructions);

  return {
    prompt: cleanedPrompt,
    language: input.language as ReplyLanguage,
    maxLength: Number.isInteger(input.maxLength as number)
      ? Math.max(40, Math.min(250, input.maxLength as number)) : 250,
    platformInstructions,
    eventContextLines,
    historyMessagesFromEntry,
    platform: typeof input.platform === "string" ? input.platform : undefined,
    channelId: typeof input.channelId === "string" ? input.channelId : undefined,
    userId: typeof input.userId === "string" ? input.userId : undefined
  };
}

function clip(text: unknown, maxLength: number): string {
  return sanitizeOutboundText(text, { maxLength });
}

export function sanitizeContext(raw: unknown): Array<{ author: string; text: string }> {
  const list = (Array.isArray(raw) ? raw : []) as Array<{ author?: unknown; text?: unknown } | null>;
  return list.slice(0, MAX_HISTORY).map(item => ({
    author: sanitizeUntrustedPromptText(item?.author || "member", 80) || "member",
    text: sanitizeUntrustedPromptText(item?.text || "", 500)
  })).filter(item => item.text.trim());
}

/**
 * Strip any caller-injected text or unknown fields from continuation model
 * parts so an adapter or tampered continuation payload cannot spoof prior
 * model instructions. Only the validated functionCall and optional Gemini
 * thoughtSignature / thought boolean (plus thought text when signed or flagged
 * as a thought) are retained.
 */
function sanitizeContinuationParts(parts: unknown, expectedName: string): GeminiPart[] | null {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > 8) {
    return null;
  }
  if (JSON.stringify(parts).length > 8000) {
    return null;
  }

  const sanitized: GeminiPart[] = [];
  let matchedCallCount = 0;

  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== "object") return null;
    const part = rawPart as Record<string, unknown>;

    const allowedKeys = new Set(["functionCall", "thoughtSignature", "thought", "text"]);
    for (const key of Object.keys(part)) {
      if (!allowedKeys.has(key)) return null;
    }

    const hasThoughtFlag = part.thought === true;
    const hasThoughtSignature = typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0 && part.thoughtSignature.length <= 4096;
    const hasFunctionCall = part.functionCall !== undefined;

    // A plain text part with no thought flag, thoughtSignature, or functionCall
    // is rejected in finishContextualReply so callers cannot inject fake model text.
    if (part.text !== undefined && !hasThoughtFlag && !hasThoughtSignature && !hasFunctionCall) {
      return null;
    }

    const cleanPart: GeminiPart = {};
    if (hasThoughtFlag) {
      cleanPart.thought = true;
    }
    if (hasThoughtSignature) {
      cleanPart.thoughtSignature = part.thoughtSignature as string;
    }
    // Preserve model thought text only when accompanied by thought: true or a thoughtSignature.
    if (typeof part.text === "string" && (hasThoughtFlag || hasThoughtSignature) && !hasFunctionCall) {
      cleanPart.text = part.text.slice(0, 4000);
    }

    if (hasFunctionCall) {
      if (!part.functionCall || typeof part.functionCall !== "object") return null;
      const call = part.functionCall as { name?: unknown; args?: unknown };
      if (call.name !== expectedName) return null;
      matchedCallCount++;
      cleanPart.functionCall = {
        name: expectedName,
        args: expectedName === "get_recent_messages" && call.args && typeof call.args === "object"
          ? { limit: Math.max(1, Math.min(MAX_HISTORY, Math.floor(Number((call.args as Record<string, unknown>).limit) || 8))) }
          : {}
      };
    }

    if (Object.keys(cleanPart).length === 0) return null;
    sanitized.push(cleanPart);
  }

  return matchedCallCount === 1 ? sanitized : null;
}

import { ContextAuthorizationError } from "./context/index.ts";

async function buildBody(
  env: GenerationEnvironment,
  input: ValidatedContext,
  previous?: { parts: GeminiPart[] },
  lookup?: { name: string; messages: unknown }
): Promise<string> {
  const sanitizedLookup = lookup
    ? { name: lookup.name, messages: sanitizeContext(lookup.messages) }
    : undefined;
  return JSON.stringify(
    await assembleDiscordContextualRequest({
      env,
      prompt: input.prompt,
      language: input.language,
      maxLength: input.maxLength,
      platformInstructions: input.platformInstructions,
      eventContextLines: input.eventContextLines,
      toolDeclarations: TOOL_DECLARATIONS,
      previous,
      lookup: sanitizedLookup
    })
  );
}

async function callModel(env: GenerationEnvironment, model: string, body: string, request: typeof fetch = fetch): Promise<ModelCall> {
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) + ":generateContent";
  for (let attempt = 0; attempt < CONFIG.maxAttempts; attempt++) {
    let response;
    try {
      response = await request(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY
        },
        body,
        signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
      });
    } catch {
      if (attempt + 1 < CONFIG.maxAttempts) continue;
      throw new GeminiError(503, "Context generation network failure");
    }
    if (response.status === 429) {
      const quota = createQuotaModule(env);
      const limit = quota.parseLimit((await response.text()).slice(0, 12000));
      await quota.pause(model, limit.reason, limit.retryDelaySeconds);
      return { limited: true };
    }
    if (!response.ok) {
      if ([500, 502, 503, 504, 524].includes(response.status) && attempt + 1 < CONFIG.maxAttempts) {
        await response.text();
        continue;
      }
      throw new GeminiError(response.status, "Context generation API error: " + response.status);
    }
    return { data: await response.json() as GeminiApiResponse };
  }
  throw new GeminiError(503, "Context generation failed");
}

export function interpretModelResponse(data: GeminiApiResponse, model: string, maxLength: number, allowToolCall: boolean): ContextualResponse {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  if (allowToolCall) {
    const call = parts.find(part => part.functionCall)?.functionCall;
    if (call && HISTORY_TOOLS.includes(call.name)) {
      const sanitizedParts = sanitizeContinuationParts(
        parts.filter(part => part.functionCall || part.thoughtSignature || part.thought === true),
        call.name
      );
      if (sanitizedParts) {
        // Don't trust model-controlled limits or arbitrary function names.
        return {
          toolCall: {
            name: call.name,
            args: call.name === "get_recent_messages"
              ? { limit: Math.max(1, Math.min(MAX_HISTORY, Math.floor(Number(call.args?.limit) || 8))) }
              : {}
          },
          modelContent: { parts: sanitizedParts },
          model
        };
      }
    }
  }
  const visibleParts = parts.filter(part => part.thought !== true);
  const text = clip((visibleParts.length ? visibleParts : parts).map(part => part.text || "").join(" "), maxLength);
  if (!text) throw new GeminiError(422, "Context generation returned no usable text");
  return { text, model };
}

export async function startContextualReply(rawInput: unknown, env: GenerationEnvironment, request: typeof fetch = fetch): Promise<ContextualResponse> {
  const input = validate(rawInput, "start");
  assertGenerationEnvironment(env);
  await enforceGenerationRateLimit(env, {
    platform: input.platform || "discord",
    channelId: input.channelId,
    userId: input.userId
  });
  const body = await buildBody(env, input);
  const quota = createQuotaModule(env);
  for (const model of quota.candidates()) {
    if (await quota.getPause(model)) continue;
    const result = await callModel(env, model, body, request);
    if (!result.limited) {
      return interpretModelResponse(result.data, model, input.maxLength, true);
    }
  }
  throw new GeminiError(429, "No context generation model available");
}

export async function finishContextualReply(rawInput: ContextualContinuation, env: GenerationEnvironment, request: typeof fetch = fetch): Promise<ContextualResponse> {
  const input = validate(rawInput, "finish");
  assertGenerationEnvironment(env);
  const model = String(rawInput.model || "");
  const name = rawInput.toolCall?.name;
  const quota = createQuotaModule(env);
  const sanitizedParts = typeof name === "string" && HISTORY_TOOLS.includes(name)
    ? sanitizeContinuationParts(rawInput.modelContent?.parts, name)
    : null;
  if (!quota.candidates().includes(model) || !sanitizedParts) {
    throw new Error("Invalid context continuation");
  }

  let resolvedMessages: unknown = rawInput.messages;
  if (input.historyMessagesFromEntry !== undefined) {
    if (rawInput.messages !== undefined) {
      const legacySanitized = JSON.stringify(sanitizeContext(rawInput.messages));
      const entrySanitized = JSON.stringify(sanitizeContext(input.historyMessagesFromEntry));
      if (legacySanitized !== entrySanitized) {
        throw new ContextAuthorizationError(
          "Conflicting legacy messages and contextEntries conversation_history."
        );
      }
    } else {
      resolvedMessages = input.historyMessagesFromEntry;
    }
  }

  if (await quota.getPause(model)) throw new GeminiError(429, "Model paused");
  const body = await buildBody(env, input,
    { parts: sanitizedParts }, { name: name as string, messages: resolvedMessages });
  const result = await callModel(env, model, body, request);
  if (result.limited) throw new GeminiError(429, "Context continuation model limited");
  return interpretModelResponse(result.data, model, input.maxLength, false);
}
