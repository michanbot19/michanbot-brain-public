import {
  assertBrainEnvironment,
  ConfigurationError,
  normalizeBotLogin,
  readLanguageAdaptationConfig
} from "./environment.ts";
import { normalizeMessage, isTwitchMention, type NormalizedMessage } from "./utils.ts";
import {
  createMemoryModule,
  saveOptionalMemory,
  loadOptionalMemory,
  loadOptionalUserMemory
} from "./modules/memory.ts";
import { createTwitchReplyModule } from "./modules/reply.ts";
import { needsUserLanguageHistory } from "./language.ts";
import {
  evaluateBroadcastLanguageHint,
  hasConfirmedOrEstablishedLanguage,
  isBroadcastLanguageCacheFresh,
  resolveAdaptedLanguage,
  TRANSIENT_LOOKUP_BACKOFF_MS,
  type BroadcastCacheStatus,
  type LanguageAdaptationContext,
  type LanguageAdaptationDecision
} from "./language-adaptation.ts";
import {
  claimLanguageIntroduction,
  commitLanguageIntroduction,
  loadViewerLanguageState,
  releaseLanguageIntroductionClaim,
  upsertBroadcastLanguageCache,
  upsertEstablishedLanguage,
  type PersistedViewerLanguageState,
  type ViewerStateDatabase,
  type ViewerStateKey
} from "./viewer-language-state.ts";
import { GeminiError } from "./quota.ts";
import { checkGenerationRateLimit } from "./rate-limit.ts";
import { logBotEvent, logBotError } from "./diagnostics.ts";
import { ContextAuthorizationError, type ContextEntry } from "./context/types.ts";
import type { BrainQueueEnvironment, ViewerBroadcastLanguageRpcResult } from "./queue.ts";

// ============================================================
// ONE-WAY TWITCH -> BRAIN RPC CONTRACTS
//
// Lets michanbot-twitch own Cloudflare Queue production and
// consumption without any Brain -> Twitch Service Binding.
// ============================================================

export interface TwitchMessageRpcInput {
  readonly message: unknown;
  readonly botLogin?: string;
  readonly platformContextEntries?: readonly ContextEntry[];
  readonly platformInstructions?: string;
  readonly attempt?: number;
  readonly broadcastLanguageLookup?: ViewerBroadcastLanguageRpcResult | null;
  readonly skipMemoryWrite?: boolean;
  /**
   * Honored only for the trusted same-attempt broadcast-language continuation
   * (`broadcastLanguageLookup !== undefined` with language adaptation lookup enabled).
   * Queue retries never bypass rate limiting.
   */
  readonly skipRateLimit?: boolean;
}

export interface TwitchDiagnosticFailurePayload {
  readonly stage: string;
  readonly reason: string;
  readonly detail?: string | null;
  readonly status?: number;
  readonly retryable?: boolean;
}

export interface TwitchDeliveryCommitPayload {
  readonly viewerKey: ViewerStateKey;
  readonly messageId: string;
  readonly claimedIntroduction: boolean;
  readonly establishedLanguageCode: string | null;
}

export type TwitchMessageRpcResult =
  | {
      readonly action: "ack";
      readonly reason: string;
    }
  | {
      readonly action: "need_broadcast_language";
      readonly userId: string;
    }
  | {
      readonly action: "reply";
      readonly text: string;
      readonly model: string;
      readonly deliveryCommit: TwitchDeliveryCommitPayload | null;
    }
  | {
      readonly action: "retry";
      readonly reason: string;
      readonly delaySeconds: number;
      readonly diagnosticFailure?: TwitchDiagnosticFailurePayload;
    }
  | {
      readonly action: "drop";
      readonly reason: string;
      readonly diagnosticFailure?: TwitchDiagnosticFailurePayload;
    };

export interface FinalizeTwitchDeliveryInput {
  readonly viewerKey: ViewerStateKey;
  readonly messageId: string;
  readonly delivered: boolean;
  readonly claimedIntroduction: boolean;
  readonly establishedLanguageCode?: string | null;
}

export interface ProcessTwitchMessageOptions {
  readonly now?: () => number;
}

function errorDetails(error: unknown): { name?: string; message?: string; status?: number } {
  return error instanceof Error
    ? error as Error & { status?: number }
    : error && typeof error === "object"
      ? error as { name?: string; message?: string; status?: number }
      : {};
}

function getViewerStateDb(env: BrainQueueEnvironment): ViewerStateDatabase | null {
  const db = env.CHAT_MEMORY_DB;
  return db && typeof db.prepare === "function" ? db : null;
}

async function loadOptionalViewerState(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  messageId: string
): Promise<PersistedViewerLanguageState | null> {
  const db = getViewerStateDb(env);
  if (!db) return null;
  try {
    return await loadViewerLanguageState(db, key);
  } catch (error) {
    logBotError("viewer_language_state_load_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
    return null;
  }
}

async function upsertOptionalBroadcastCache(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  entry: {
    readonly hint: string | null;
    readonly status: "ok" | "weak" | "unavailable" | "error";
    readonly fetchedAt: number;
    readonly expiresAt: number;
  },
  now: number,
  messageId: string
): Promise<void> {
  const db = getViewerStateDb(env);
  if (!db) return;
  try {
    await upsertBroadcastLanguageCache(db, key, entry, now);
  } catch (error) {
    logBotError("viewer_language_cache_write_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
  }
}

async function claimOptionalIntroduction(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  claimId: string,
  now: number,
  messageId: string
): Promise<boolean> {
  const db = getViewerStateDb(env);
  if (!db) return false;
  try {
    return await claimLanguageIntroduction(db, key, claimId, now);
  } catch (error) {
    logBotError("viewer_language_intro_claim_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
    return false;
  }
}

async function commitOptionalIntroduction(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  now: number,
  messageId: string
): Promise<void> {
  const db = getViewerStateDb(env);
  if (!db) return;
  try {
    await commitLanguageIntroduction(db, key, now);
  } catch (error) {
    logBotError("viewer_language_intro_commit_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
  }
}

async function releaseOptionalIntroduction(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  claimId: string,
  now: number,
  messageId: string
): Promise<void> {
  const db = getViewerStateDb(env);
  if (!db) return;
  try {
    await releaseLanguageIntroductionClaim(db, key, claimId, now);
  } catch (error) {
    logBotError("viewer_language_intro_release_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
  }
}

async function upsertOptionalEstablished(
  env: BrainQueueEnvironment,
  key: ViewerStateKey,
  languageCode: string,
  now: number,
  messageId: string
): Promise<void> {
  const db = getViewerStateDb(env);
  if (!db) return;
  try {
    await upsertEstablishedLanguage(db, key, languageCode, now);
  } catch (error) {
    logBotError("viewer_language_established_write_failed", {
      messageId,
      reason: errorDetails(error).name || "unknown_error",
      retryable: false
    });
  }
}

function isAllowedTwitchMessage(input: NormalizedMessage): input is NormalizedMessage & { platform: "twitch" } {
  return Boolean(
    input &&
    input.platform === "twitch" &&
    input.channelId &&
    input.userId &&
    input.messageId &&
    /^[a-z0-9_]{1,25}$/i.test(input.username) &&
    input.text.trim()
  );
}

function describeRejection(input: NormalizedMessage): string {
  const failed: string[] = [];
  if (input.platform !== "twitch") failed.push("platform_not_twitch");
  if (!input.channelId) failed.push("channelId");
  if (!input.userId) failed.push("userId");
  if (!input.messageId) failed.push("messageId");
  if (!/^[a-z0-9_]{1,25}$/i.test(input.username)) failed.push("username_format");
  if (!input.text.trim()) failed.push("text_empty");
  return failed.length ? failed.join(",") : "unknown";
}

function isReplyTriggerMessage(input: NormalizedMessage, botLogin: string | undefined): boolean {
  if (Boolean(input.redemption) || Boolean(input.follow)) {
    return true;
  }
  return Boolean(
    botLogin &&
    !input.text.trim().startsWith("!") &&
    isTwitchMention(input.text, botLogin)
  );
}

/**
 * One-way Twitch -> Brain message orchestration RPC.
 * Handles D1 chat memory, mention/command gating, per-user/per-channel rate limits,
 * language adaptation, context assembly, and Gemini generation without calling back into Twitch.
 */
export async function processTwitchMessage(
  rawRequest: TwitchMessageRpcInput,
  env: BrainQueueEnvironment,
  options: ProcessTwitchMessageOptions = {}
): Promise<TwitchMessageRpcResult> {
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const receivedAt = Date.now();
  const attempt =
    typeof rawRequest?.attempt === "number" && Number.isFinite(rawRequest.attempt) && rawRequest.attempt > 0
      ? Math.floor(rawRequest.attempt)
      : 1;

  let input: NormalizedMessage;
  try {
    if (!rawRequest || typeof rawRequest !== "object" || !rawRequest.message) {
      throw new Error("Missing Twitch message payload");
    }
    input = normalizeMessage(rawRequest.message);
    // Language adaptation context is always computed internally by Brain.
    delete input.languageAdaptation;
  } catch (error) {
    logBotError("invalid_queue_message", {
      reason: "decode_failed",
      detail: errorDetails(error).message || "unknown_error"
    });
    return { action: "ack", reason: "invalid_message" };
  }

  const messageId = input.messageId;
  logBotEvent("brain_received", {
    messageId,
    attempt
  });

  if (!isAllowedTwitchMessage(input)) {
    logBotEvent("queue_message_rejected", {
      messageId,
      reason: "validation_failed",
      detail: describeRejection(input)
    });
    return { action: "ack", reason: "rejected" };
  }

  const rawBotLogin =
    typeof rawRequest.botLogin === "string" && rawRequest.botLogin.trim()
      ? rawRequest.botLogin
      : env.BOT_LOGIN;

  let effectiveBotLogin: string;
  try {
    assertBrainEnvironment(env);
    effectiveBotLogin = normalizeBotLogin(rawBotLogin);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    for (const issue of error.issues) {
      logBotError("configuration_failed", {
        messageId,
        reason: `${issue.name}: ${issue.instruction}`,
        retryable: true
      });
    }
    const candidateLogin = typeof rawBotLogin === "string" ? rawBotLogin.trim().replace(/^@/, "") : undefined;
    return {
      action: "retry",
      reason: "configuration_failed",
      delaySeconds: 30,
      ...(isReplyTriggerMessage(input, candidateLogin)
        ? {
            diagnosticFailure: {
              stage: "configuration",
              reason: "configuration_failed",
              detail: error.issues.map(issue => issue.name).join(", "),
              retryable: true
            }
          }
        : {})
    };
  }

  let memory;
  try {
    memory = createMemoryModule(env);
  } catch (error) {
    logBotError("module_configuration_failed", {
      messageId,
      module: "memory",
      reason: errorDetails(error).message || "invalid_configuration",
      retryable: true
    });
    return {
      action: "retry",
      reason: "module_configuration_failed",
      delaySeconds: 30,
      ...(isReplyTriggerMessage(input, effectiveBotLogin)
        ? {
            diagnosticFailure: {
              stage: "configuration",
              reason: "module_configuration_failed",
              retryable: true
            }
          }
        : {})
    };
  }

  const isRedemption = Boolean(input.redemption);
  const isFollow = Boolean(input.follow);
  const isAdapterEvent = isRedemption || isFollow;

  if (!isAdapterEvent && !rawRequest.skipMemoryWrite) {
    await saveOptionalMemory(memory, input, logBotError);
  }

  if (
    !isAdapterEvent && (
      input.text.trim().startsWith("!") ||
      !isTwitchMention(input.text, effectiveBotLogin)
    )
  ) {
    logBotEvent("not_mentioned", {
      messageId,
      reason: "ordinary_chat"
    });
    return { action: "ack", reason: "ordinary_chat" };
  }

  if (isRedemption) {
    logBotEvent("redemption_detected", {
      messageId,
      rewardId: input.redemption!.rewardId
    });
  } else if (isFollow) {
    logBotEvent("follow_detected", {
      messageId
    });
  } else {
    logBotEvent("mention_detected", {
      messageId
    });
  }

  const langConfig = readLanguageAdaptationConfig(env);
  // Queue retries must not bypass rate limiting because an earlier attempt may
  // have failed before reaching Brain (e.g. Twitch context lookup or RPC error).
  // Only skip duplicate accounting on the trusted same-attempt broadcast-language
  // continuation after Brain already enforced rate limits on the initial turn.
  const isBroadcastLanguageContinuation =
    rawRequest.skipRateLimit === true &&
    rawRequest.broadcastLanguageLookup !== undefined &&
    langConfig.enabled &&
    langConfig.broadcastLanguageLookupEnabled;

  if (!isBroadcastLanguageContinuation) {
    const rateDecision = await checkGenerationRateLimit(env, {
      platform: input.platform,
      channelId: input.channelId,
      userId: input.userId
    });

    if (!rateDecision.allowed) {
      logBotEvent("rate_limited", {
        messageId,
        reason: `${rateDecision.scope}_rate_limit`
      });
      return {
        action: "drop",
        reason: `${rateDecision.scope}_rate_limited`,
        diagnosticFailure: {
          stage: "rate_limit",
          reason: `${rateDecision.scope}_rate_limit`,
          retryable: false
        }
      };
    }
  }

  const viewerKey: ViewerStateKey = {
    platform: input.platform,
    channelId: input.channelId,
    userId: input.userId
  };
  let claimedIntroduction = false;
  let adaptationDecision: LanguageAdaptationDecision | null = null;

  try {
    const context = await loadOptionalMemory(memory, input, logBotError);

    const languageInputText = input.redemption
      ? (input.redemption.userInput ? (input.languageText ?? input.redemption.userInput) : "")
      : isFollow
        ? ""
        : (input.languageText ?? input.text);

    let userLanguageHistory: Array<{ username: string; text: string }> = [];
    let languageAdaptation: LanguageAdaptationContext | null = null;

    if (langConfig.enabled) {
      const now = nowFn();
      const viewerState = await loadOptionalViewerState(env, viewerKey, messageId);

      const hasKnownBeforeHistory = hasConfirmedOrEstablishedLanguage({
        text: languageInputText,
        context,
        reply: input.reply,
        botLogin: effectiveBotLogin,
        explicitLanguage: input.replyLanguage,
        username: input.username,
        viewerState
      });

      if (!hasKnownBeforeHistory) {
        userLanguageHistory = await loadOptionalUserMemory(memory, input, logBotError);
      }

      const hasKnownAfterHistory = hasKnownBeforeHistory || hasConfirmedOrEstablishedLanguage({
        text: languageInputText,
        context,
        reply: input.reply,
        botLogin: effectiveBotLogin,
        explicitLanguage: input.replyLanguage,
        username: input.username,
        userHistory: userLanguageHistory,
        viewerState
      });

      let broadcastLanguageHint: string | null = null;
      let cacheStatus: BroadcastCacheStatus = "not_needed";
      let broadcastLookupFallbackReason: string | null = null;

      if (!hasKnownAfterHistory) {
        if (!langConfig.broadcastLanguageLookupEnabled) {
          cacheStatus = "disabled";
          broadcastLookupFallbackReason = "lookup_disabled";
        } else if (isBroadcastLanguageCacheFresh(viewerState, langConfig.broadcastLanguageCacheTtlSeconds, now)) {
          cacheStatus = "hit";
          broadcastLanguageHint = viewerState?.broadcastLanguageHint ?? null;
          if (viewerState?.broadcastLanguageStatus === "error") {
            broadcastLookupFallbackReason = "twitch_api_error_cached";
          }
        } else if (rawRequest.broadcastLanguageLookup === undefined) {
          // One-way continuation: let Twitch run the Helix lookup locally and re-invoke.
          return {
            action: "need_broadcast_language",
            userId: input.userId
          };
        } else {
          const wasPreviouslyFetched =
            typeof viewerState?.broadcastLanguageFetchedAt === "number" &&
            Number.isFinite(viewerState.broadcastLanguageFetchedAt);
          cacheStatus = wasPreviouslyFetched ? "expired" : "miss";

          const lookupResult = rawRequest.broadcastLanguageLookup;
          const ttlMs = langConfig.broadcastLanguageCacheTtlSeconds * 1000;
          if (lookupResult && lookupResult.ok === true) {
            const evaluation = evaluateBroadcastLanguageHint(
              lookupResult.broadcasterLanguage,
              langConfig.defaultLanguage
            );
            broadcastLanguageHint = evaluation.code;
            await upsertOptionalBroadcastCache(
              env,
              viewerKey,
              {
                hint: evaluation.code,
                status: evaluation.status,
                fetchedAt: now,
                expiresAt: now + ttlMs
              },
              now,
              messageId
            );
          } else {
            cacheStatus = "error";
            broadcastLookupFallbackReason = "twitch_api_error";
            if (lookupResult) {
              logBotError("language_adaptation_lookup_failed", {
                messageId,
                status: typeof lookupResult.status === "number" ? lookupResult.status : 0,
                reason: lookupResult.reason || "twitch_api_error",
                retryable: false
              });
            }
            await upsertOptionalBroadcastCache(
              env,
              viewerKey,
              {
                hint: null,
                status: "error",
                fetchedAt: now,
                expiresAt: now + Math.min(ttlMs, TRANSIENT_LOOKUP_BACKOFF_MS)
              },
              now,
              messageId
            );
          }
        }
      }

      adaptationDecision = resolveAdaptedLanguage({
        text: languageInputText,
        context,
        reply: input.reply,
        botLogin: effectiveBotLogin,
        explicitLanguage: input.replyLanguage,
        username: input.username,
        userHistory: userLanguageHistory,
        viewerState,
        broadcastLanguageHint,
        broadcastLookupFallbackReason,
        config: langConfig
      });

      if (adaptationDecision.eligibleForIntroduction && !viewerState?.languageIntroductionSent) {
        claimedIntroduction = await claimOptionalIntroduction(
          env,
          viewerKey,
          messageId,
          now,
          messageId
        );
      }

      languageAdaptation = {
        enabled: true,
        resolvedLanguage: adaptationDecision.language,
        resolvedLanguageCode: adaptationDecision.languageCode,
        source: adaptationDecision.source,
        confidence: adaptationDecision.confidence,
        established: adaptationDecision.established,
        includeIntroduction: claimedIntroduction,
        bridgeLanguage: langConfig.bridgeLanguageName,
        bridgeLanguageCode: langConfig.bridgeLanguage
      };

      logBotEvent("language_adaptation", {
        messageId,
        eventType: isRedemption ? "channel_point_redemption" : isFollow ? "channel_follow" : "chat_mention",
        language: adaptationDecision.languageCode,
        source: adaptationDecision.source,
        confidence: adaptationDecision.confidence,
        established: adaptationDecision.established,
        introduction: claimedIntroduction,
        cache: cacheStatus,
        ...(adaptationDecision.fallbackReason
          ? { fallbackReason: adaptationDecision.fallbackReason }
          : {})
      });
    } else {
      userLanguageHistory = needsUserLanguageHistory(
        languageInputText,
        context,
        input.reply,
        effectiveBotLogin,
        {
          explicitLanguage: input.replyLanguage,
          username: input.username,
          ignoreChannelContext: isAdapterEvent
        }
      )
        ? await loadOptionalUserMemory(memory, input, logBotError)
        : [];
    }

    logBotEvent("generation_started", {
      messageId
    });

    const reply = await createTwitchReplyModule(env).generate(
      {
        ...input,
        platform: "twitch",
        context,
        userLanguageHistory,
        ...(languageAdaptation ? { languageAdaptation } : {})
      },
      {
        botLogin: effectiveBotLogin,
        platformContextEntries: rawRequest.platformContextEntries,
        platformInstructions: rawRequest.platformInstructions
      }
    );

    logBotEvent("generation_completed", {
      messageId,
      model: reply.model,
      success: true
    });

    const establishedLanguageCode =
      langConfig.enabled && adaptationDecision?.shouldUpdateEstablished
        ? adaptationDecision.languageCode
        : null;

    const deliveryCommit: TwitchDeliveryCommitPayload | null =
      langConfig.enabled && (claimedIntroduction || establishedLanguageCode)
        ? {
            viewerKey,
            messageId,
            claimedIntroduction,
            establishedLanguageCode
          }
        : null;

    return {
      action: "reply",
      text: reply.text,
      model: reply.model,
      deliveryCommit
    };
  } catch (error) {
    if (claimedIntroduction) {
      await releaseOptionalIntroduction(env, viewerKey, messageId, nowFn(), messageId);
      claimedIntroduction = false;
    }

    const failure = errorDetails(error);
    const status =
      Number.isFinite(failure.status)
        ? failure.status as number
        : 0;
    const isGeminiError = error instanceof GeminiError;
    const totalDurationMs = Date.now() - receivedAt;

    if (error instanceof ContextAuthorizationError) {
      logBotError("processing_failed", {
        messageId,
        stage: "generation",
        status,
        reason: error.name,
        detail: error.message,
        attempt,
        totalDurationMs
      });
      logBotError("message_dropped", {
        messageId,
        stage: "generation",
        status,
        reason: "context_authorization_failed"
      });
      return {
        action: "drop",
        reason: "context_authorization_failed",
        diagnosticFailure: {
          stage: "generation",
          reason: "context_authorization_failed",
          retryable: false
        }
      };
    }

    if (error instanceof ConfigurationError) {
      for (const issue of error.issues) {
        logBotError("configuration_failed", {
          messageId,
          stage: "generation",
          reason: `${issue.name}: ${issue.instruction}`,
          attempt,
          retryable: true
        });
      }
      return {
        action: "retry",
        reason: "configuration_failed",
        delaySeconds: 30,
        diagnosticFailure: {
          stage: "generation",
          reason: "configuration_failed",
          detail: error.issues.map(issue => issue.name).join(", "),
          retryable: true
        }
      };
    }

    logBotError("processing_failed", {
      messageId,
      stage: "generation",
      status,
      reason: failure.name || "unknown_error",
      ...(failure.message ? { detail: failure.message } : {}),
      attempt,
      totalDurationMs
    });

    if (isGeminiError && error.quotaExceeded === true) {
      logBotError("message_dropped", {
        messageId,
        stage: "generation",
        status,
        reason: "all_models_daily_limited"
      });
      return {
        action: "drop",
        reason: "daily_quota_exhausted",
        diagnosticFailure: {
          stage: "generation",
          reason: "daily_quota_exhausted",
          status,
          retryable: false
        }
      };
    }

    if (isGeminiError && status === 429) {
      const delaySeconds =
        typeof error.retryDelaySeconds === "number" && Number.isFinite(error.retryDelaySeconds)
          ? Math.max(1, Math.ceil(error.retryDelaySeconds))
          : 60;
      return {
        action: "retry",
        reason: "gemini_rate_limit",
        delaySeconds,
        diagnosticFailure: {
          stage: "generation",
          reason: "gemini_rate_limit",
          status: 429,
          retryable: true
        }
      };
    }

    if (isGeminiError && ![500, 502, 503, 504, 524].includes(status)) {
      const geminiReason = status === 422
        ? "gemini_empty_response"
        : "non_retryable_gemini_error";
      logBotError("message_dropped", {
        messageId,
        stage: "generation",
        status,
        reason: geminiReason,
        acknowledged: true
      });
      return {
        action: "drop",
        reason: "non_retryable_gemini_error",
        diagnosticFailure: {
          stage: "generation",
          reason: geminiReason,
          status,
          retryable: false
        }
      };
    }

    return {
      action: "retry",
      reason: "generation_failure",
      delaySeconds: 30,
      diagnosticFailure: {
        stage: "generation",
        reason: "generation_failure",
        detail: failure.message || null,
        status,
        retryable: true
      }
    };
  }
}

/**
 * Post-delivery confirmation RPC called by michanbot-twitch after chat delivery
 * succeeds or fails, committing or releasing language adaptation state.
 */
export async function finalizeTwitchDelivery(
  rawRequest: FinalizeTwitchDeliveryInput,
  env: BrainQueueEnvironment,
  options: ProcessTwitchMessageOptions = {}
): Promise<{ readonly ok: boolean }> {
  if (!rawRequest || typeof rawRequest !== "object" || !rawRequest.viewerKey || !rawRequest.messageId) {
    return { ok: false };
  }

  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const now = nowFn();
  const { viewerKey, messageId, delivered, claimedIntroduction, establishedLanguageCode } = rawRequest;

  if (delivered) {
    if (claimedIntroduction) {
      await commitOptionalIntroduction(env, viewerKey, now, messageId);
    }
    if (typeof establishedLanguageCode === "string" && establishedLanguageCode.trim()) {
      await upsertOptionalEstablished(env, viewerKey, establishedLanguageCode.trim(), now, messageId);
    }
  } else if (claimedIntroduction) {
    await releaseOptionalIntroduction(env, viewerKey, messageId, now, messageId);
  }

  return { ok: true };
}
