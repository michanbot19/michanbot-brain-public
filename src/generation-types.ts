import type { QuotaEnvironment } from "./quota.ts";
import type { RateLimitEnvironment } from "./rate-limit.ts";

export type ReplyLanguage = "Thai" | "Japanese" | "English";

/** Existing KV, Gemini, quota and rate-limit bindings shared across all three generation RPCs. */
export interface GenerationEnvironment extends QuotaEnvironment, RateLimitEnvironment {
  readonly [binding: string]: unknown;
  GEMINI_API_KEY: string;
  MODULE_QUOTA?: string;
  MODULE_MODEL_SELECTION?: string;
  BOT_LOGIN?: string;
}

export interface GeminiFunctionCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface GeminiPart {
  text?: string;
  functionCall?: GeminiFunctionCall;
  [key: string]: unknown;
}

/** Only fields consumed by the generation implementations are modeled. */
export interface GeminiApiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

export interface GeneratedText {
  text: string;
  model: string;
}
