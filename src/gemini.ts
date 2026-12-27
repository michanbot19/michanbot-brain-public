import { assertGenerationEnvironment, readDefaultLanguage } from "./environment.ts";
import type { NormalizedMessage } from "./utils.ts";
import type { GenerationEnvironment, GeminiApiResponse, GeneratedText } from "./generation-types.ts";
import type { QuotaReason } from "./quota.ts";
import {
  COLD_START_INTRO_MAX_REPLY_LENGTH,
  computeEffectiveTwitchReplyLimit,
  enforceLengthWithIntroductionPreservation
} from "./language-adaptation.ts";
import { assembleTwitchReplyRequest } from "./context/assembler.ts";

export { detectReplyLanguage, resolveReplyLanguage } from "./language.ts";

type ModelRequestResult =
  | { success: true; text: string; model: string; limited?: never }
  | { success: false; limited: true; reason: QuotaReason; resumeAt: number | null; model: string; text?: never };


import { CONFIG } from "./config.ts";
import { createModelSelectionModule } from "./modules/model-selection.ts";
import { createQuotaModule } from "./modules/quota.ts";

import {
  GeminiError,
  parseGeminiErrorMetadata
} from "./quota.ts";

import {
  sleep,
  normalizeMessage
} from "./utils.ts";

import {
  logBotEvent,
  logBotError
} from "./diagnostics.ts";

import {
  sanitizeOutboundText
} from "./sanitize.ts";

// ============================================================
// GEMINI REQUEST + DIAGNOSTICS
// ============================================================

export interface GeminiDiagnosticAttempt {
  readonly model: string;
  readonly outcome:
    | "success"
    | "paused"
    | "rate_limited"
    | "daily_limited"
    | "empty"
    | "http_error"
    | "network_error"
    | "invalid_json";
  readonly status?: number;
  readonly reason?: string | null;
  readonly rpcStatus?: string | null;
  readonly errorReason?: string | null;
  readonly finishReason?: string;
  readonly blockReason?: string;
  readonly resumeAt?: number | null;
  readonly durationMs?: number;
}

export interface ExecuteGeminiOptions {
  readonly onAttempt?: (attempt: GeminiDiagnosticAttempt) => void;
}

interface ReplyFormattingOptions {
  readonly maxLength: number;
  readonly includeIntroduction?: boolean;
  readonly resolvedLanguageCode?: string;
  readonly bridgeLanguageCode?: string;
}

async function requestGeminiModel(
  env: GenerationEnvironment,
  model: string,
  requestBody: string,
  messageId: string,
  formatting: ReplyFormattingOptions = { maxLength: CONFIG.maxReplyLength },
  options: ExecuteGeminiOptions = {}
): Promise<ModelRequestResult> {
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    `${encodeURIComponent(model)}:generateContent`;

  for (
    let attempt = 0;
    attempt < CONFIG.maxAttempts;
    attempt++
  ) {
    const startedAt = Date.now();

    logBotEvent("gemini_request_started", {
      messageId,
      model,
      attempt: attempt + 1
    });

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
      const reason = error instanceof Error ? error.name : "network_error";
      const durationMs = Date.now() - startedAt;

      logBotError("gemini_network_error", {
        messageId,
        model,
        attempt: attempt + 1,
        reason,
        durationMs,
        retryable:
          attempt + 1 < CONFIG.maxAttempts
      });

      if (attempt + 1 < CONFIG.maxAttempts) {
        await sleep(1500);
        continue;
      }

      options.onAttempt?.({
        model,
        outcome: "network_error",
        status: 503,
        reason,
        durationMs
      });

      throw new GeminiError(
        503,
        `Gemini network or timeout error (${model}).`
      );
    }

    // --------------------------------------------------------
    // HTTP 429
    // --------------------------------------------------------

    if (response.status === 429) {
      const errorBody =
        (await response.text()).slice(0, 12000);
      const durationMs = Date.now() - startedAt;

      const quota = createQuotaModule(env);
      const limit = quota.parseLimit(
        errorBody
      );

      const pause = await quota.pause(
        model,
        limit.reason,
        limit.retryDelaySeconds
      );

      logBotError("gemini_rate_limited", {
        messageId,
        model,
        status: 429,
        reason: limit.reason,
        retryDelaySeconds:
          limit.retryDelaySeconds,
        durationMs
      });

      options.onAttempt?.({
        model,
        outcome: limit.reason === "daily" ? "daily_limited" : "rate_limited",
        status: 429,
        reason: limit.reason,
        resumeAt: pause.resumeAt,
        durationMs
      });

      return {
        success: false,
        limited: true,
        reason: limit.reason,
        resumeAt: pause.resumeAt,
        model
      };
    }

    // --------------------------------------------------------
    // OTHER HTTP ERRORS
    // --------------------------------------------------------

    if (!response.ok) {
      const errorBody = (await response.text()).slice(0, 12000);
      const errorMeta = parseGeminiErrorMetadata(errorBody);
      const durationMs = Date.now() - startedAt;

      const retryable =
        [500, 502, 503, 504, 524].includes(
          response.status
        );

      logBotError("gemini_http_error", {
        messageId,
        model,
        status: response.status,
        durationMs,
        retryable:
          retryable &&
          attempt + 1 < CONFIG.maxAttempts
      });

      if (
        retryable &&
        attempt + 1 < CONFIG.maxAttempts
      ) {
        await sleep(1500);
        continue;
      }

      options.onAttempt?.({
        model,
        outcome: "http_error",
        status: response.status,
        rpcStatus: errorMeta.rpcStatus,
        errorReason: errorMeta.errorReason,
        durationMs
      });

      throw new GeminiError(
        response.status,
        `Gemini API error: ${response.status} (${model})`
      );
    }

    // --------------------------------------------------------
    // SUCCESS RESPONSE
    // --------------------------------------------------------

    let data: GeminiApiResponse;

    try {
      data = await response.json() as GeminiApiResponse;
    } catch {
      const durationMs = Date.now() - startedAt;
      logBotError("gemini_invalid_json", {
        messageId,
        model,
        status: response.status
      });

      options.onAttempt?.({
        model,
        outcome: "invalid_json",
        status: 502,
        durationMs
      });

      throw new GeminiError(
        502,
        `Gemini returned invalid JSON (${model}).`
      );
    }

    const candidate = data.candidates?.[0];

    const finishReason =
      candidate?.finishReason || "UNKNOWN";

    const blockReason =
      data.promptFeedback?.blockReason || "NONE";

    const usage = data.usageMetadata || {};
    const durationMs = Date.now() - startedAt;

    const metadata = {
      messageId,
      model,
      finishReason,
      blockReason,
      inputTokens:
        usage.promptTokenCount ?? 0,
      outputTokens:
        usage.candidatesTokenCount ?? 0,
      totalTokens:
        usage.totalTokenCount ?? 0,
      durationMs
    };

    const allParts = candidate?.content?.parts || [];
    const visibleParts = allParts.filter(part => part.thought !== true);
    const rawReply = (visibleParts.length ? visibleParts : allParts)
      .map(part =>
        typeof part.text === "string"
          ? part.text
          : ""
      )
      .join(" ");

    const finalReply = formatting.includeIntroduction
      ? enforceLengthWithIntroductionPreservation(rawReply, formatting)
      : sanitizeOutboundText(rawReply, { maxLength: formatting.maxLength });

    if (!finalReply) {
      logBotError(
        "gemini_empty_response",
        metadata
      );

      options.onAttempt?.({
        model,
        outcome: "empty",
        status: 422,
        finishReason,
        blockReason,
        durationMs
      });

      throw new GeminiError(
        422,
        `Gemini returned an empty reply (${model}).`
      );
    }

    logBotEvent("gemini_success", {
      ...metadata,
      success: true
    });

    options.onAttempt?.({
      model,
      outcome: "success",
      status: 200,
      finishReason,
      blockReason,
      durationMs
    });

    return {
      success: true,
      text: finalReply,
      model
    };
  }

  throw new GeminiError(
    503,
    `Gemini request failed (${model}).`
  );
}

// ============================================================
// PRIMARY / FALLBACK MODELS
// ============================================================

export async function executeGeminiTwitchRequest(
  env: GenerationEnvironment,
  input: NormalizedMessage,
  requestBody: string,
  options: ExecuteGeminiOptions = {}
): Promise<GeneratedText> {
  const adaptation = input.languageAdaptation?.enabled ? input.languageAdaptation : null;
  const replyFormatting: ReplyFormattingOptions = adaptation
    ? {
        maxLength: computeEffectiveTwitchReplyLimit(
          adaptation.includeIntroduction
            ? COLD_START_INTRO_MAX_REPLY_LENGTH
            : CONFIG.maxReplyLength,
          input.username
        ),
        includeIntroduction: adaptation.includeIntroduction,
        resolvedLanguageCode: adaptation.resolvedLanguageCode,
        bridgeLanguageCode: adaptation.bridgeLanguageCode
      }
    : { maxLength: CONFIG.maxReplyLength };

  const selection = createModelSelectionModule(env);
  const models = selection.candidates();

  let rateLimited = false;
  let dailyLimited = false;
  let earliestRateResumeAt: number | null = null;

  for (const model of models) {
    const pause = await selection.getPause(model);

    if (pause) {
      logBotEvent("gemini_model_paused", {
        messageId: input.messageId,
        model,
        reason: pause.reason
      });

      options.onAttempt?.({
        model,
        outcome: "paused",
        reason: pause.reason,
        resumeAt: pause.resumeAt
      });

      if (pause.reason === "rate") {
        rateLimited = true;

        if (pause.resumeAt) {
          earliestRateResumeAt =
            earliestRateResumeAt === null
              ? pause.resumeAt
              : Math.min(
                  earliestRateResumeAt,
                  pause.resumeAt
                );
        }
      } else {
        dailyLimited = true;
      }

      continue;
    }

    const result = await requestGeminiModel(
      env,
      model,
      requestBody,
      input.messageId,
      replyFormatting,
      options
    );

    if (result.success) {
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

        earliestRateResumeAt =
          earliestRateResumeAt === null
            ? result.resumeAt
            : Math.min(
                earliestRateResumeAt,
                result.resumeAt ?? 0
              );
      }

      logBotEvent("gemini_fallback_attempt", {
        messageId: input.messageId,
        model,
        reason: result.reason
      });
    }
  }

  if (rateLimited) {
    let retryDelaySeconds =
      CONFIG.rateLimitPauseSeconds;

    if (earliestRateResumeAt !== null) {
      retryDelaySeconds = Math.max(
        1,
        Math.ceil(
          (earliestRateResumeAt - Date.now()) / 1000
        )
      );
    }

    throw new GeminiError(
      429,
      "All Gemini models currently unavailable; temporary rate limit detected.",
      false,
      retryDelaySeconds
    );
  }

  if (dailyLimited) {
    throw new GeminiError(
      429,
      "All Gemini models have daily quota pauses.",
      true
    );
  }

  throw new GeminiError(
    503,
    "No Gemini model is available."
  );
}

export interface GenerateReplyOptions {
  readonly botLogin?: unknown;
  readonly platformContextEntries?: unknown;
  readonly platformInstructions?: string;
}

async function callGemini(
  env: GenerationEnvironment,
  input: NormalizedMessage,
  options: GenerateReplyOptions = {}
): Promise<GeneratedText> {
  const requestBody = JSON.stringify(
    await assembleTwitchReplyRequest({
      env,
      input,
      botLogin: options.botLogin ?? env.BOT_LOGIN,
      defaultLanguage: readDefaultLanguage(env),
      platformContextEntries: options.platformContextEntries,
      platformInstructions: options.platformInstructions
    })
  );

  return executeGeminiTwitchRequest(env, input, requestBody);
}

// ============================================================
// PUBLIC GENERATION INTERFACE
// ============================================================

export async function generateReply(
  input: unknown,
  env: GenerationEnvironment,
  options: GenerateReplyOptions = {}
): Promise<GeneratedText> {
  const message = normalizeMessage(input);
  assertGenerationEnvironment(env);

  logBotEvent("generation_started", {
    messageId: message.messageId
  });

  return callGemini(env, message, options);
}
