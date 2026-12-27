import {
  assertLegacyTwitchQueueEnvironment,
  ConfigurationError,
  getTwitchService,
  readLanguageAdaptationConfig
} from "./environment.ts";

import { normalizeMessage, isTwitchMention } from "./utils.ts";
import type { NormalizedMessage } from "./utils.ts";
import type { MemoryEnvironment } from "./modules/memory.ts";
import type { ReplyEnvironment } from "./modules/reply.ts";
import { createMemoryModule, saveOptionalMemory, loadOptionalMemory, loadOptionalUserMemory } from "./modules/memory.ts";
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
import type { RateLimitEnvironment } from "./rate-limit.ts";

import {
  logBotEvent,
  logBotError
} from "./diagnostics.ts";

/**
 * Structural Cloudflare Queue and service-binding contracts.
 * No runtime change to the Queue job or RPC arguments.
 */
export interface BrainQueueJob {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options: { delaySeconds: number }): void;
}

export interface BrainQueueBatch {
  readonly messages: readonly BrainQueueJob[];
}

export interface ViewerBroadcastLanguageRpcResult {
  readonly ok: boolean;
  readonly broadcasterLanguage: string | null;
  readonly status?: number;
  readonly reason?: string;
}

import type { ContextEntry } from "./context/types.ts";
import { ContextAuthorizationError } from "./context/types.ts";

export interface TwitchServiceBinding {
  getBrainInstructions(): Promise<string>;
  getContextEntries?(): Promise<readonly ContextEntry[]>;
  getViewerBroadcastLanguage?(input: {
    userId: string;
  }): Promise<ViewerBroadcastLanguageRpcResult | null>;
  deliverReply(input: {
    platform: string;
    channelId: string;
    userId: string;
    username: string;
    messageId: string;
    text: string;
  }): Promise<{ delivered?: boolean; duplicate?: boolean; twitchMessageId?: string | null } | null>;
  deliverDiagnosticFailure?(input: {
    platform: string;
    channelId: string;
    userId: string;
    username: string;
    messageId: string;
    stage: string;
    reason: string;
    detail?: string | null;
    status?: number;
    retryable?: boolean;
  }): Promise<{ delivered?: boolean; skipped?: boolean; reason?: string } | null>;
}

export interface BrainQueueEnvironment extends MemoryEnvironment, ReplyEnvironment, RateLimitEnvironment {
  readonly BOT_LOGIN?: string;
  readonly CHAT_MEMORY_DB?: ViewerStateDatabase;
  readonly TWITCH_SERVICE?: TwitchServiceBinding;
  /** Legacy alias retained for backward compatibility with existing deployments. */
  readonly MICHANBOT_TWITCH?: TwitchServiceBinding;
}

export interface ProcessQueuedMessageOptions {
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


// ============================================================
// QUEUE MESSAGE DECODING
// ============================================================

function decodeQueueJob(value: unknown): NormalizedMessage {
  const body = value as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    throw new Error("Invalid Queue message body");
  }

  if (body.version === 1 && body.message) {
    const normalized = normalizeMessage(body.message);
    // Language adaptation context is always computed internally by Brain, never
    // trusted from external queue payloads.
    delete normalized.languageAdaptation;
    return normalized;
  }

  throw new Error("Unsupported Queue message format");
}

// The authorized Twitch adapter validates broadcaster and bot identity before
// enqueueing. This legacy queue consumes only the Cloudflare-private Queue;
// do not grant additional producers access to it.
function isAllowedMessage(input: NormalizedMessage): input is NormalizedMessage & { platform: "twitch" } {
  return Boolean(
    input &&
    input.platform === "twitch" &&
    input.channelId &&
    input.userId &&
    input.userId &&
    input.messageId &&
    /^[a-z0-9_]{1,25}$/i.test(input.username) &&
    input.text.trim()
  );
}

/** Names the failed allow-checks (field names only; never logs values). */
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

// ============================================================
// DIAGNOSTIC ACK / RETRY HELPERS
// ============================================================

function acknowledge(job: BrainQueueJob, messageId: string | null, reason: string): void {
  logBotEvent("queue_acknowledged", {
    messageId,
    reason,
    acknowledged: true
  });

  job.ack();
}

function retry(job: BrainQueueJob, messageId: string, reason: string, delaySeconds: number): void {
  logBotEvent("retry_scheduled", {
    messageId,
    reason,
    attempt: job.attempts,
    retryDelaySeconds: delaySeconds,
    retryable: true
  });

  job.retry({
    delaySeconds
  });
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

async function notifyDiagnosticFailure(
  env: BrainQueueEnvironment,
  input: NormalizedMessage,
  failure: {
    readonly stage: string;
    readonly reason: string;
    readonly detail?: string | null;
    readonly status?: number;
    readonly retryable?: boolean;
  }
): Promise<void> {
  const twitch = getTwitchService<TwitchServiceBinding>(env);
  if (typeof twitch?.deliverDiagnosticFailure !== "function") {
    return;
  }
  try {
    await twitch.deliverDiagnosticFailure({
      platform: input.platform,
      channelId: input.channelId,
      userId: input.userId,
      username: input.username,
      messageId: input.messageId,
      stage: failure.stage,
      reason: failure.reason,
      ...(failure.detail ? { detail: failure.detail } : {}),
      ...(typeof failure.status === "number" && failure.status > 0 ? { status: failure.status } : {}),
      ...(typeof failure.retryable === "boolean" ? { retryable: failure.retryable } : {})
    });
  } catch (error) {
    logBotError("diagnostic_reply_rpc_failed", {
      messageId: input.messageId,
      reason: errorDetails(error).name || "unknown_error"
    });
  }
}

// ============================================================
// PROCESS ONE MESSAGE
// ============================================================

export async function processQueuedMessage(
  job: BrainQueueJob,
  env: BrainQueueEnvironment,
  options: ProcessQueuedMessageOptions = {}
): Promise<void> {
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const receivedAt = Date.now();
  let input: NormalizedMessage;

  try {
    input = decodeQueueJob(job.body);
  } catch (error) {
    logBotError("invalid_queue_message", {
      reason: "decode_failed",
      detail: errorDetails(error).message || "unknown_error"
    });

    acknowledge(job, null, "invalid_message");
    return;
  }

  const messageId = input.messageId;

  logBotEvent("brain_received", {
    messageId,
    attempt: job.attempts
  });

  let allowed = false;
  try {
    allowed = isAllowedMessage(input);
    // Reject unconfigured deployments before touching KV, D1 or Gemini.
    if (allowed) assertLegacyTwitchQueueEnvironment(env);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    for (const issue of error.issues) {
      logBotError("configuration_failed", {
        messageId,
        reason: `${issue.name}: ${issue.instruction}`,
        retryable: true
      });
    }
    if (isReplyTriggerMessage(input, env.BOT_LOGIN)) {
      await notifyDiagnosticFailure(env, input, {
        stage: "configuration",
        reason: "configuration_failed",
        detail: error.issues.map(issue => issue.name).join(", "),
        retryable: true
      });
    }
    retry(job, messageId, "configuration_failed", 30);
    return;
  }

  if (!allowed || input.platform !== "twitch") {
    logBotEvent("queue_message_rejected", {
      messageId,
      reason: "validation_failed",
      detail: describeRejection(input)
    });

    acknowledge(job, messageId, "rejected");
    return;
  }

  // ==========================================================
  // OPTIONAL CHAT MEMORY — NEVER BLOCK REQUIRED REPLY PIPELINE
  // ==========================================================

  // A missing/failing D1 backend degrades to no historical context.
  // Invalid module names are configuration errors, not silent disablement.
  let memory;

  try {
    memory = createMemoryModule(env);
  } catch (error) {
    // Invalid configuration is not the same as a D1 outage:
    // fail closed, log, and use the queue's existing retry policy.
    logBotError("module_configuration_failed", {
      messageId,
      module: "memory",
      reason: errorDetails(error).message || "invalid_configuration",
      retryable: true
    });

    if (isReplyTriggerMessage(input, env.BOT_LOGIN)) {
      await notifyDiagnosticFailure(env, input, {
        stage: "configuration",
        reason: "module_configuration_failed",
        retryable: true
      });
    }
    retry(job, messageId, "module_configuration_failed", 30);
    return;
  }

  const isRedemption = Boolean(input.redemption);
  const isFollow = Boolean(input.follow);
  // Trusted adapter events (redemptions, new follows) are not chat messages:
  // they are never stored in chat memory and bypass the @mention gate.
  const isAdapterEvent = isRedemption || isFollow;

  if (!isAdapterEvent) {
    await saveOptionalMemory(memory, input, logBotError);
  }

  // ==========================================================
  // ORDINARY CHAT & '!' COMMANDS: SAVE BUT DON'T GENERATE
  // ==========================================================

  // Ignore Twitch chat commands starting with '!' (such as "!so @bot" or
  // "!lurk @bot") so the AI does not reply to commands meant for other bots,
  // nor does it waste Gemini quota or user rate limits.
  if (
    !isAdapterEvent && (
      input.text.trim().startsWith("!") ||
      !isTwitchMention(input.text, env.BOT_LOGIN)
    )
  ) {
    logBotEvent("not_mentioned", {
      messageId,
      reason: "ordinary_chat"
    });

    acknowledge(job, messageId, "ordinary_chat");
    return;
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

  // ==========================================================
  // PER-USER AND PER-CHANNEL ABUSE RATE LIMITS
  // Only charge on the initial delivery attempt so Queue retries
  // on temporary Gemini/network errors do not double-count.
  // ==========================================================

  if ((job.attempts ?? 1) <= 1) {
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

      await notifyDiagnosticFailure(env, input, {
        stage: "rate_limit",
        reason: `${rateDecision.scope}_rate_limit`,
        retryable: false
      });

      acknowledge(job, messageId, `${rateDecision.scope}_rate_limited`);
      return;
    }
  }

  // ==========================================================
  // GENERATE AND DELIVER
  // ==========================================================

  let stage = "generation";
  const langConfig = readLanguageAdaptationConfig(env);
  const viewerKey: ViewerStateKey = {
    platform: input.platform,
    channelId: input.channelId,
    userId: input.userId
  };
  let claimedIntroduction = false;
  let adaptationDecision: LanguageAdaptationDecision | null = null;

  try {
    const context = await loadOptionalMemory(
      memory,
      input,
      logBotError
    );

    const languageInputText = input.redemption
      ? (input.redemption.userInput ? (input.languageText ?? input.redemption.userInput) : "")
      : isFollow
        // A follow carries no viewer text; rely on the viewer's own history or the default.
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
        botLogin: env.BOT_LOGIN,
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
        botLogin: env.BOT_LOGIN,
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
        } else {
          const wasPreviouslyFetched =
            typeof viewerState?.broadcastLanguageFetchedAt === "number" &&
            Number.isFinite(viewerState.broadcastLanguageFetchedAt);
          cacheStatus = wasPreviouslyFetched ? "expired" : "miss";

          const twitchForLookup = getTwitchService<TwitchServiceBinding>(env);
          if (typeof twitchForLookup?.getViewerBroadcastLanguage !== "function") {
            cacheStatus = "bypass";
            broadcastLookupFallbackReason = "twitch_rpc_unavailable";
          } else {
            let lookupResult: ViewerBroadcastLanguageRpcResult | null = null;
            try {
              lookupResult = await twitchForLookup.getViewerBroadcastLanguage({
                userId: input.userId
              });
            } catch (lookupError) {
              logBotError("language_adaptation_lookup_failed", {
                messageId,
                status: 0,
                reason: errorDetails(lookupError).name || "rpc_error",
                retryable: false
              });
            }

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
      }

      adaptationDecision = resolveAdaptedLanguage({
        text: languageInputText,
        context,
        reply: input.reply,
        botLogin: env.BOT_LOGIN,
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
        env.BOT_LOGIN,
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

    const reply = await createTwitchReplyModule(env).generate({
      ...input,
      platform: "twitch",
      context,
      userLanguageHistory,
      ...(languageAdaptation ? { languageAdaptation } : {})
    });

    logBotEvent("generation_completed", {
      messageId,
      model: reply.model,
      success: true
    });

    stage = "delivery";

    logBotEvent("delivery_started", {
      messageId
    });

    const twitch = getTwitchService<TwitchServiceBinding>(env);
    if (typeof twitch?.deliverReply !== "function") {
      throw new ConfigurationError([{
        name: "TWITCH_SERVICE",
        instruction: "Configure the TWITCH_SERVICE binding in wrangler.jsonc (services) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
      }]);
    }

    const delivery =
      await twitch.deliverReply({
        platform: input.platform,
        channelId: input.channelId,
        userId: input.userId,
        username: input.username,
        messageId,
        text: reply.text
      });

    if (!delivery?.delivered) {
      const error = Object.assign(
        new Error("Twitch delivery not confirmed"),
        { status: 502 }
      );

      throw error;
    }

    if (langConfig.enabled) {
      const committedAt = nowFn();
      if (claimedIntroduction) {
        await commitOptionalIntroduction(env, viewerKey, committedAt, messageId);
        claimedIntroduction = false;
      }
      if (adaptationDecision?.shouldUpdateEstablished) {
        await upsertOptionalEstablished(
          env,
          viewerKey,
          adaptationDecision.languageCode,
          committedAt,
          messageId
        );
      }
    }

    logBotEvent("delivery_completed", {
      messageId,
      model: reply.model,
      success: true,
      deliveryStatus:
        delivery.duplicate
          ? "already_sent"
          : "accepted",
      totalDurationMs: Date.now() - receivedAt
    });

    acknowledge(job, messageId, "delivered");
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

    const isGeminiError =
      error instanceof GeminiError;

    const totalDurationMs = Date.now() - receivedAt;

    if (error instanceof ContextAuthorizationError) {
      // Context validation is deterministic: retrying the same message only
      // repeats the failure. Log the Brain-authored policy message (it never
      // contains entry content) so the failing rule is visible, then drop.
      logBotError("processing_failed", {
        messageId,
        stage,
        status,
        reason: error.name,
        detail: error.message,
        attempt: job.attempts,
        totalDurationMs
      });
      logBotError("message_dropped", {
        messageId,
        stage,
        status,
        reason: "context_authorization_failed"
      });
      await notifyDiagnosticFailure(env, input, {
        stage,
        reason: "context_authorization_failed",
        retryable: false
      });
      acknowledge(job, messageId, "context_authorization_failed");
      return;
    }

    if (error instanceof ConfigurationError) {
      // Log *allowlisted* variable names and repair instructions, never
      // runtime values or arbitrary provider error bodies.
      for (const issue of error.issues) {
        logBotError("configuration_failed", {
          messageId,
          stage,
          reason: `${issue.name}: ${issue.instruction}`,
          attempt: job.attempts,
          retryable: true
        });
      }
      await notifyDiagnosticFailure(env, input, {
        stage,
        reason: "configuration_failed",
        detail: error.issues.map(issue => issue.name).join(", "),
        retryable: true
      });
      retry(job, messageId, "configuration_failed", 30);
      return;
    }

    // `detail` is the error message: Brain-authored for GeminiError (status and
    // model only, never response bodies) or the runtime/RPC error text otherwise.
    logBotError("processing_failed", {
      messageId,
      stage,
      status,
      reason: failure.name || "unknown_error",
      ...(failure.message ? { detail: failure.message } : {}),
      attempt: job.attempts,
      totalDurationMs
    });

    // ========================================================
    // DAILY QUOTA EXHAUSTED
    // Existing behavior: acknowledge, don't retry.
    // The Gemini module manages per-model pause keys.
    // ========================================================

    if (
      isGeminiError &&
      error.quotaExceeded === true
    ) {
      logBotError("message_dropped", {
        messageId,
        stage,
        status,
        reason: "all_models_daily_limited"
      });

      await notifyDiagnosticFailure(env, input, {
        stage,
        reason: "daily_quota_exhausted",
        status,
        retryable: false
      });

      acknowledge(
        job,
        messageId,
        "daily_quota_exhausted"
      );
      return;
    }

    // ========================================================
    // GEMINI RATE LIMIT
    // ========================================================

    if (isGeminiError && status === 429) {
      const delaySeconds =
        typeof error.retryDelaySeconds === "number" && Number.isFinite(error.retryDelaySeconds)
          ? Math.max(
            1,
            Math.ceil(error.retryDelaySeconds)
          )
          : 60;

      await notifyDiagnosticFailure(env, input, {
        stage,
        reason: "gemini_rate_limit",
        status: 429,
        retryable: true
      });

      retry(
        job,
        messageId,
        "gemini_rate_limit",
        delaySeconds
      );
      return;
    }

    // ========================================================
    // PERMANENT GEMINI ERROR
    // Preserve the existing non-retryable behavior.
    // ========================================================

    if (
      isGeminiError &&
      ![500, 502, 503, 504, 524].includes(status)
    ) {
      const geminiReason = status === 422
        ? "gemini_empty_response"
        : "non_retryable_gemini_error";
      logBotError("message_dropped", {
        messageId,
        stage,
        status,
        reason: geminiReason,
        acknowledged: true
      });

      await notifyDiagnosticFailure(env, input, {
        stage,
        reason: geminiReason,
        status,
        retryable: false
      });

      acknowledge(
        job,
        messageId,
        "non_retryable_gemini_error"
      );
      return;
    }

    // ========================================================
    // TEMPORARY / DELIVERY ERROR
    // ========================================================

    await notifyDiagnosticFailure(env, input, {
      stage,
      reason: `${stage}_failure`,
      detail: failure.message || null,
      status,
      retryable: true
    });

    retry(
      job,
      messageId,
      `${stage}_failure`,
      30
    );
  }
}

// ============================================================
// PUBLIC QUEUE HANDLER
// ============================================================

export async function handleQueue(batch: BrainQueueBatch, env: BrainQueueEnvironment): Promise<void> {
  for (const job of batch.messages) {
    await processQueuedMessage(job, env);
  }
}

// Compatibility aliases for modular Worker entrypoints.
export const processBrainQueueMessage =
  processQueuedMessage;

export const consumeQueue = handleQueue;
export const processQueueBatch = handleQueue;
