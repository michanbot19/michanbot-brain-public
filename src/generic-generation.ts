import { validateAdapterInstructions } from "./persona.ts";
import { assertGenerationEnvironment } from "./environment.ts";
import type { GenerationEnvironment, GeminiApiResponse, GeneratedText, ReplyLanguage } from "./generation-types.ts";
import type { QuotaReason } from "./quota.ts";
import { enforceGenerationRateLimit } from "./rate-limit.ts";
import {
  assembleGenericTextRequest,
  validateGenericContextEntries,
  type ContextEntry
} from "./context/index.ts";

export interface GenericTextInput {
  prompt: string;
  language: ReplyLanguage;
  maxLength?: number;
  /** Trusted adapter configuration; never derive from a viewer message. */
  platformInstructions?: string;
  /** Optional v1 Context Provider entries validated against calling platform policy. */
  contextEntries?: readonly ContextEntry[];
  /** Optional rate-limiting context supplied by the calling adapter. */
  platform?: string;
  channelId?: string;
  userId?: string;
}

type GenericModelResult =
  | { text: string; model: string; limited?: never; reason?: never; resumeAt?: never }
  | { limited: true; reason: QuotaReason; resumeAt: number | null; text?: never; model?: never };

interface ValidatedInput {
  prompt: string;
  language: ReplyLanguage;
  maxLength: number;
  platformInstructions?: string;
  platform?: string;
  channelId?: string;
  userId?: string;
}


import { CONFIG } from "./config.ts";
import { createQuotaModule } from "./modules/quota.ts";

import {
  GeminiError
} from "./quota.ts";

import { sleep } from "./utils.ts";
import {
  sanitizeOutboundText,
  sanitizeUntrustedPromptText
} from "./sanitize.ts";

// ============================================================
// PLATFORM-NEUTRAL TEXT GENERATION
//
// Private RPC:
//   generateText({
//     prompt: string,
//     language: "Thai" | "Japanese" | "English",
//     maxLength: number
//   })
//
// No platform, stream, reminder, or schedule logic.
//
// Uses existing:
// - Gemini API key
// - Workers KV personality
// - Model selection
// - Quota pauses
// - Fallback models
// ============================================================

function log(event: string, fields: Record<string, unknown> = {}, error = false): void {
  const record = JSON.stringify({
    component: "michanbot-brain",
    module: "generic_generation",
    event,
    timestamp: new Date().toISOString(),
    ...fields
  });

  if (error) {
    console.error(record);
  } else {
    console.log(record);
  }
}

function validateInput(value: unknown): ValidatedInput {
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
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.prompt !== "string" ||
    !input.prompt.trim() ||
    input.prompt.length > 4000
  ) {
    throw new Error(
      "Invalid generic generation prompt."
    );
  }

  const allowedLanguages = [
    "Thai",
    "Japanese",
    "English"
  ];

  if (!allowedLanguages.includes(input.language as string)) {
    throw new Error(
      "Unsupported response language."
    );
  }

  const maxLength =
    Number.isInteger(input.maxLength)
      ? Math.max(
          40,
          Math.min(input.maxLength as number, 250)
        )
      : 250;

  const platform = typeof input.platform === "string" ? input.platform : undefined;
  const legacyPlatformInstructions = validateAdapterInstructions(input.platformInstructions);
  const { platformInstructions } = validateGenericContextEntries(
    input.contextEntries,
    platform,
    legacyPlatformInstructions
  );

  return {
    prompt: sanitizeUntrustedPromptText(input.prompt, 4000),
    language: input.language as ReplyLanguage,
    maxLength,
    platformInstructions,
    platform,
    channelId: typeof input.channelId === "string" ? input.channelId : undefined,
    userId: typeof input.userId === "string" ? input.userId : undefined
  };
}

function cleanOutput(text: unknown, maxLength: number): string {
  return sanitizeOutboundText(text, {
    maxLength,
    stripSurroundingQuotes: true
  });
}

async function requestModel(
  env: GenerationEnvironment,
  model: string,
  requestBody: string,
  maxLength: number
): Promise<GenericModelResult> {
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    `${encodeURIComponent(model)}:generateContent`;

  for (
    let attempt = 0;
    attempt < CONFIG.maxAttempts;
    attempt++
  ) {
    const startedAt = Date.now();
    let response;

    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.GEMINI_API_KEY
        },
        body: requestBody,
        signal: AbortSignal.timeout(
          CONFIG.requestTimeoutMs
        )
      });
    } catch (error) {
      log("network_error", {
        model,
        attempt: attempt + 1,
        reason: error instanceof Error ? error.name : "network_error"
      }, true);

      if (attempt + 1 < CONFIG.maxAttempts) {
        await sleep(1500);
        continue;
      }

      throw new GeminiError(
        503,
        "Generic generation network failure."
      );
    }

    // --------------------------------------------------------
    // QUOTA AND RATE LIMITS
    // --------------------------------------------------------

    if (response.status === 429) {
      const body =
        (await response.text()).slice(0, 12000);

      const limit =
        createQuotaModule(env).parseLimit(body);

      const pause = await createQuotaModule(env).pause(
        model,
        limit.reason,
        limit.retryDelaySeconds
      );

      log("model_limited", {
        model,
        reason: limit.reason,
        status: 429
      });

      return {
        limited: true,
        reason: limit.reason,
        resumeAt: pause.resumeAt
      };
    }

    // --------------------------------------------------------
    // OTHER API ERRORS
    // --------------------------------------------------------

    if (!response.ok) {
      await response.text();

      const retryable =
        [500, 502, 503, 504, 524].includes(
          response.status
        );

      log("api_error", {
        model,
        status: response.status,
        durationMs: Date.now() - startedAt
      }, true);

      if (
        retryable &&
        attempt + 1 < CONFIG.maxAttempts
      ) {
        await sleep(1500);
        continue;
      }

      // Do not silently fall back for invalid
      // requests or permission errors.
      throw new GeminiError(
        response.status,
        `Generic generation API error ${response.status}`
      );
    }

    const data = await response.json() as GeminiApiResponse;

    const candidate = data.candidates?.[0];
    const allParts = candidate?.content?.parts || [];
    const visibleParts = allParts.filter(part => part.thought !== true);

    const text = cleanOutput(
      (visibleParts.length ? visibleParts : allParts)
        .map(part => part.text || "")
        .join(" "),
      maxLength
    );

    if (!text) {
      log("empty_response", {
        model,
        finishReason:
          candidate?.finishReason || "UNKNOWN",
        blockReason:
          data.promptFeedback?.blockReason || "NONE"
      }, true);

      throw new GeminiError(
        422,
        "Gemini returned no usable text."
      );
    }

    log("generation_success", {
      model,
      durationMs: Date.now() - startedAt,
      inputTokens:
        data.usageMetadata?.promptTokenCount ?? 0,
      outputTokens:
        data.usageMetadata?.candidatesTokenCount ?? 0
    });

    return {
      text,
      model
    };
  }

  throw new GeminiError(
    503,
    "Generic generation failed."
  );
}

// ============================================================
// REUSE THE EXISTING MODEL FALLBACK SYSTEM
// ============================================================

export async function generateGenericText(
  rawInput: unknown,
  env: GenerationEnvironment
): Promise<GeneratedText> {
  const input = validateInput(rawInput);
  assertGenerationEnvironment(env);
  await enforceGenerationRateLimit(env, {
    platform: input.platform || "generic",
    channelId: input.channelId,
    userId: input.userId
  });

  const requestBody = JSON.stringify(
    await assembleGenericTextRequest(env, input)
  );

  const quota = createQuotaModule(env);
  const models = quota.candidates();

  let rateLimited = false;
  let dailyLimited = false;
  let earliestResumeAt: number | null = null;

  for (const model of models) {
    const pause = await quota.getPause(model);

    if (pause) {
      if (pause.reason === "daily") {
        dailyLimited = true;
      } else {
        rateLimited = true;

        if (typeof pause.resumeAt === "number" && Number.isFinite(pause.resumeAt)) {
          earliestResumeAt =
            earliestResumeAt === null
              ? pause.resumeAt
              : Math.min(
                  earliestResumeAt,
                  pause.resumeAt
                );
        }
      }

      continue;
    }

    const result = await requestModel(
      env,
      model,
      requestBody,
      input.maxLength
    );

    if (typeof result.text === "string") {
      return {
        text: result.text,
        model: result.model
      };
    }

    if (result.limited) {
      if (result.reason === "daily") {
        dailyLimited = true;
      } else {
        rateLimited = true;

        if (typeof result.resumeAt === "number" && Number.isFinite(result.resumeAt)) {
          earliestResumeAt =
            earliestResumeAt === null
              ? result.resumeAt
              : Math.min(
                  earliestResumeAt,
                  result.resumeAt
                );
        }
      }
    }
  }

  if (rateLimited) {
    const retrySeconds =
      earliestResumeAt === null
        ? CONFIG.rateLimitPauseSeconds
        : Math.max(
            1,
            Math.ceil(
              (earliestResumeAt - Date.now()) / 1000
            )
          );

    throw new GeminiError(
      429,
      "Generic generation temporarily rate limited.",
      false,
      retrySeconds
    );
  }

  if (dailyLimited) {
    throw new GeminiError(
      429,
      "Generic generation daily quota unavailable.",
      true
    );
  }

  throw new GeminiError(
    503,
    "No Gemini model available."
  );
}
