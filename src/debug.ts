import {
  assertBrainEnvironment,
  assertLegacyTwitchQueueEnvironment,
  ConfigurationError,
  getConfigKv,
  getConfigKvBindingName,
  getTwitchService,
  getTwitchServiceBindingName,
  normalizeBotLogin,
  normalizeOptionalBotLogin,
  readDefaultLanguage,
  readLanguageAdaptationConfig,
  readModuleSelection
} from "./environment.ts";
import { CORE_PERSONA_KEY } from "./persona.ts";
import { createModelSelectionModule } from "./modules/model-selection.ts";
import { createMemoryModule, loadOptionalMemory, loadOptionalUserMemory } from "./modules/memory.ts";
import { needsUserLanguageHistory } from "./language.ts";
import { resolveAdaptedLanguage, type LanguageAdaptationContext } from "./language-adaptation.ts";
import { loadViewerLanguageState } from "./viewer-language-state.ts";
import { checkGenerationRateLimit } from "./rate-limit.ts";
import { GeminiError, getModelCandidates } from "./quota.ts";
import { executeGeminiTwitchRequest, type GeminiDiagnosticAttempt } from "./gemini.ts";
import { assembleTwitchReplyRequest } from "./context/assembler.ts";
import { ContextAuthorizationError } from "./context/types.ts";
import { isTwitchMention, normalizeMessage, type NormalizedMessage } from "./utils.ts";
import { logBotError, logBotEvent } from "./diagnostics.ts";
import type { BrainQueueEnvironment, TwitchServiceBinding } from "./queue.ts";
import type { GenerationEnvironment } from "./generation-types.ts";

export type BrainDebugEnvironment = BrainQueueEnvironment & GenerationEnvironment;

export type DiagnosticStatus = "ok" | "warn" | "fail";
export type DiagnosticStepStatus = DiagnosticStatus | "skipped";

export interface DiagnosticCheck {
  readonly id: string;
  readonly label: string;
  readonly status: DiagnosticStatus;
  readonly summary: string;
  readonly fix?: string;
}

export interface BrainModelDiagnostic {
  readonly model: string;
  readonly role: "primary" | "fallback";
  readonly status: "ready" | "rate_limited" | "daily_limited";
  readonly resumeAt: number | null;
}

export interface BrainHealthDiagnostics {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly botLogin: string | null;
  readonly defaultLanguage: string | null;
  readonly models: readonly BrainModelDiagnostic[];
  readonly checks: readonly DiagnosticCheck[];
}

export interface DiagnosticStep {
  readonly id: string;
  readonly label: string;
  readonly status: DiagnosticStepStatus;
  readonly summary: string;
  readonly fix?: string;
  readonly durationMs?: number;
}

export interface DiagnoseTwitchReplyRpcInput {
  readonly message: unknown;
  readonly botLogin?: string;
  readonly platformContextEntries?: unknown;
  readonly platformInstructions?: string;
  readonly skipDelivery?: boolean;
}

export interface BrainTwitchReplyDiagnostic {
  readonly ok: boolean;
  readonly failedStage: string | null;
  readonly reason: string;
  readonly fix?: string;
  readonly replyText: string | null;
  readonly model: string | null;
  readonly delivered: boolean;
  readonly readyForDelivery?: boolean;
  readonly duplicate?: boolean;
  readonly twitchMessageId: string | null;
  readonly botLogin: string | null;
  readonly totalDurationMs: number;
  readonly modelAttempts: readonly GeminiDiagnosticAttempt[];
  readonly steps: readonly DiagnosticStep[];
}

function scrubPossibleSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/OAuth\s+\S+/gi, "OAuth [redacted]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted-api-key]")
    .slice(0, 220);
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return scrubPossibleSecrets(error.message.trim());
  }
  return "Unexpected error";
}

function formatResumeTime(resumeAt: number | null | undefined, now: number): string {
  if (typeof resumeAt !== "number" || !Number.isFinite(resumeAt)) {
    return "later";
  }
  const remainingSec = Math.max(1, Math.ceil((resumeAt - now) / 1000));
  if (remainingSec < 90) {
    return `in ~${remainingSec}s`;
  }
  const remainingMin = Math.ceil(remainingSec / 60);
  if (remainingMin < 90) {
    return `in ~${remainingMin} min`;
  }
  const remainingHours = Math.round((remainingMin / 60) * 10) / 10;
  return `in ~${remainingHours}h (${new Date(resumeAt).toISOString()})`;
}

function isAllowedTwitchDiagnosticMessage(
  input: NormalizedMessage
): input is NormalizedMessage & { platform: "twitch" } {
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

function describeConfigIssues(error: ConfigurationError): {
  summary: string;
  fix: string;
} {
  const names = error.issues.map(issue => issue.name);
  const missingApiKey = names.includes("GEMINI_API_KEY");
  const summary = missingApiKey && names.length === 1
    ? "GEMINI_API_KEY secret is missing in your Brain Worker."
    : `Brain configuration issues: ${names.join(", ")}.`;
  const fix = error.issues
    .slice(0, 3)
    .map(issue => `${issue.name}: ${issue.instruction}`)
    .join(" ");
  return { summary, fix };
}

/**
 * Read-only live health checks inside Brain.
 * Does not call Gemini or mutate KV/D1/rate limits, and never exposes secrets or persona text.
 */
export async function getBrainHealthDiagnostics(
  env: Partial<BrainDebugEnvironment>,
  options: { now?: () => number } = {}
): Promise<BrainHealthDiagnostics> {
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const now = nowFn();
  const checks: DiagnosticCheck[] = [];

  let botLogin: string | null = null;
  try {
    botLogin = normalizeOptionalBotLogin(env.BOT_LOGIN);
  } catch {
    botLogin = null;
  }

  let defaultLanguage: string | null = null;
  try {
    defaultLanguage = readDefaultLanguage(env);
  } catch {
    defaultLanguage = null;
  }

  // 1. Brain configuration, secrets & bindings
  let envValid = false;
  try {
    assertBrainEnvironment(env);
    envValid = true;
    checks.push({
      id: "brain_env",
      label: "Brain Configuration & Secrets",
      status: "ok",
      summary: botLogin
        ? `Configured for @${botLogin} (default language: ${defaultLanguage}).`
        : `Configured (default language: ${defaultLanguage}).`
    });
  } catch (error) {
    if (error instanceof ConfigurationError) {
      const details = describeConfigIssues(error);
      checks.push({
        id: "brain_env",
        label: "Brain Configuration & Secrets",
        status: "fail",
        summary: details.summary,
        fix: details.fix
      });
    } else {
      checks.push({
        id: "brain_env",
        label: "Brain Configuration & Secrets",
        status: "fail",
        summary: `Brain environment validation failed: ${safeErrorMessage(error)}`,
        fix: "Check your Brain Worker's variables, secrets, and bindings in Cloudflare Dashboard."
      });
    }
  }

  // 2. Core personality in Brain config KV (BRAIN_CONFIG or legacy MICHANBOT_CONFIG)
  const configKv = getConfigKv(env);
  const configKvBinding = getConfigKvBindingName(env);
  if (!configKv) {
    checks.push({
      id: "brain_core_persona",
      label: "Core Personality (Brain KV)",
      status: "fail",
      summary: "BRAIN_CONFIG KV binding is missing on your Brain Worker.",
      fix: "Bind your Brain config KV namespace as BRAIN_CONFIG in your Brain Worker and add the \"gemini:persona:core\" key."
    });
  } else {
    try {
      const persona = await configKv.get(CORE_PERSONA_KEY);
      if (typeof persona === "string" && persona.trim().length > 0) {
        checks.push({
          id: "brain_core_persona",
          label: "Core Personality (Brain KV)",
          status: "ok",
          summary: `Loaded "${CORE_PERSONA_KEY}" (${persona.trim().length.toLocaleString()} chars).`
        });
      } else {
        checks.push({
          id: "brain_core_persona",
          label: "Core Personality (Brain KV)",
          status: "fail",
          summary: `Core personality key "${CORE_PERSONA_KEY}" is missing or empty in Brain's ${configKvBinding} KV.`,
          fix: `Open Cloudflare Dashboard → Storage & databases → Workers KV, select your Brain config KV namespace (bound as ${configKvBinding}), and add key "${CORE_PERSONA_KEY}" with your bot's core personality.`
        });
      }
    } catch (error) {
      checks.push({
        id: "brain_core_persona",
        label: "Core Personality (Brain KV)",
        status: "fail",
        summary: `Failed to read "${CORE_PERSONA_KEY}" from ${configKvBinding} KV (${safeErrorMessage(error)}).`,
        fix: `Verify the ${configKvBinding} KV namespace ID and binding on your Brain Worker.`
      });
    }
  }

  // 3. Gemini models & active KV quota pauses (read-only, zero Gemini tokens spent)
  const models: BrainModelDiagnostic[] = [];
  let candidateModels: string[] = [];
  try {
    candidateModels = getModelCandidates(env);
  } catch {
    candidateModels = [];
  }

  if (candidateModels.length === 0) {
    checks.push({
      id: "brain_gemini_quota",
      label: "Gemini Models & Quota Status",
      status: "fail",
      summary: "GEMINI_MODEL and/or GEMINI_FALLBACK_MODEL is not configured in your Brain Worker.",
      fix: "Set vars.GEMINI_MODEL and vars.GEMINI_FALLBACK_MODEL in your Brain Worker's Settings → Variables and Secrets."
    });
  } else if (!configKv) {
    checks.push({
      id: "brain_gemini_quota",
      label: "Gemini Models & Quota Status",
      status: "fail",
      summary: "Cannot check Gemini quota pauses because BRAIN_CONFIG KV is unavailable.",
      fix: "Bind your Brain config KV namespace as BRAIN_CONFIG on your Brain Worker."
    });
  } else {
    try {
      const selection = createModelSelectionModule(env as GenerationEnvironment);
      for (let i = 0; i < candidateModels.length; i++) {
        const model = candidateModels[i];
        const role: "primary" | "fallback" = i === 0 ? "primary" : "fallback";
        const pause = await selection.getPause(model);
        if (!pause) {
          models.push({ model, role, status: "ready", resumeAt: null });
        } else {
          models.push({
            model,
            role,
            status: pause.reason === "daily" ? "daily_limited" : "rate_limited",
            resumeAt: pause.resumeAt
          });
        }
      }

      const readyModels = models.filter(m => m.status === "ready");
      const dailyPaused = models.filter(m => m.status === "daily_limited");
      const ratePaused = models.filter(m => m.status === "rate_limited");

      if (readyModels.length === 0) {
        const resumeCandidates = models
          .map(m => m.resumeAt)
          .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
        const earliestResumeAt = resumeCandidates.length ? Math.min(...resumeCandidates) : null;
        const allDaily = dailyPaused.length === models.length;
        checks.push({
          id: "brain_gemini_quota",
          label: "Gemini Models & Quota Status",
          status: "fail",
          summary: allDaily
            ? `All Gemini models (${models.map(m => m.model).join(", ")}) hit their daily quota limit; earliest pause ends ${formatResumeTime(earliestResumeAt, now)}.`
            : `All Gemini models (${models.map(m => m.model).join(", ")}) are currently paused (${ratePaused.length ? "rate limit" : "quota"}); earliest pause ends ${formatResumeTime(earliestResumeAt, now)}.`,
          fix: allDaily
            ? "Wait for Google Gemini's free-tier daily quota to reset, or configure another available Gemini model in your Brain Worker."
            : "Wait a short moment for the temporary rate-limit pause to clear, then test again."
        });
      } else if (models[0].status !== "ready") {
        const primary = models[0];
        const fallbackList = readyModels.map(m => m.model).join(", ");
        checks.push({
          id: "brain_gemini_quota",
          label: "Gemini Models & Quota Status",
          status: "warn",
          summary: `Primary model (${primary.model}) is ${primary.status === "daily_limited" ? "paused for daily quota" : "temporarily rate-limited"} (${formatResumeTime(primary.resumeAt, now)}); fallback ${fallbackList} is ready.`,
          fix: "Replies will automatically use the fallback model until the primary pause clears."
        });
      } else {
        const fallbackText = models.length > 1
          ? `, fallback ${models.slice(1).map(m => m.model).join(", ")} ready`
          : "";
        checks.push({
          id: "brain_gemini_quota",
          label: "Gemini Models & Quota Status",
          status: "ok",
          summary: `Primary ${models[0].model} ready${fallbackText} (no active quota pauses).`
        });
      }
    } catch (error) {
      checks.push({
        id: "brain_gemini_quota",
        label: "Gemini Models & Quota Status",
        status: "fail",
        summary: `Failed to inspect Gemini model quota state (${safeErrorMessage(error)}).`,
        fix: `Check MODULE_MODEL_SELECTION, MODULE_QUOTA, and ${configKvBinding} on your Brain Worker.`
      });
    }
  }

  // 4. Optional Chat Memory D1 database check (read-only)
  let memoryMode: string | null = null;
  try {
    memoryMode = readModuleSelection(env, "MODULE_MEMORY");
  } catch {
    memoryMode = null;
  }

  if (memoryMode === "disabled") {
    checks.push({
      id: "brain_memory_db",
      label: "Chat Memory Database (D1)",
      status: "ok",
      summary: "Chat memory is disabled (MODULE_MEMORY=disabled); replies still work without recent chat history."
    });
  } else if (typeof env.CHAT_MEMORY_DB?.prepare !== "function") {
    checks.push({
      id: "brain_memory_db",
      label: "Chat Memory Database (D1)",
      status: envValid ? "warn" : "fail",
      summary: "CHAT_MEMORY_DB binding is unavailable.",
      fix: "Bind CHAT_MEMORY_DB in your Brain Worker (or set MODULE_MEMORY to \"disabled\")."
    });
  } else {
    try {
      await env.CHAT_MEMORY_DB.prepare("SELECT 1 FROM chat_messages LIMIT 1").bind().all();
      checks.push({
        id: "brain_memory_db",
        label: "Chat Memory Database (D1)",
        status: "ok",
        summary: "CHAT_MEMORY_DB is reachable and the chat_messages table exists."
      });
    } catch (error) {
      const msg = safeErrorMessage(error);
      const missingTable = /no such table/i.test(msg);
      checks.push({
        id: "brain_memory_db",
        label: "Chat Memory Database (D1)",
        status: "warn",
        summary: missingTable
          ? "CHAT_MEMORY_DB is connected, but the chat_messages table has not been initialized yet (Brain creates it automatically on the first chat message; replies still work)."
          : `CHAT_MEMORY_DB query warning (${msg}); replies degrade gracefully without chat history.`,
        fix: missingTable
          ? "No manual SQL is required—send a chat message to initialize chat_messages automatically (or apply migrations/0001_chat_messages.sql via Wrangler if you prefer)."
          : "Check the CHAT_MEMORY_DB binding in your Brain Worker."
      });
    }
  }

  return {
    ok: checks.every(check => check.status !== "fail"),
    checkedAt: now,
    botLogin,
    defaultLanguage,
    models,
    checks
  };
}

function classifyGeminiFailure(
  error: unknown,
  attempts: readonly GeminiDiagnosticAttempt[],
  now: number
): { reason: string; fix: string } {
  const lastAttempt = attempts[attempts.length - 1];
  const isGeminiError = error instanceof GeminiError;
  const status = isGeminiError ? error.status : (lastAttempt?.status ?? 0);

  // Prefix with earlier paused/limited primary attempts if fallback was attempted and also failed.
  const earlierNotes = attempts.slice(0, -1).map(attempt => {
    if (attempt.outcome === "paused") {
      return `${attempt.model} was already paused (${attempt.reason === "daily" ? "daily quota" : "rate limit"})`;
    }
    if (attempt.outcome === "daily_limited") {
      return `${attempt.model} hit daily quota (HTTP 429)`;
    }
    if (attempt.outcome === "rate_limited") {
      return `${attempt.model} was rate-limited (HTTP 429)`;
    }
    return `${attempt.model} failed (${attempt.outcome})`;
  });
  const prefix = earlierNotes.length ? `${earlierNotes.join("; ")}; then ` : "";

  if (lastAttempt?.outcome === "http_error") {
    const model = lastAttempt.model;
    if (
      lastAttempt.errorReason === "API_KEY_INVALID" ||
      status === 401 ||
      lastAttempt.rpcStatus === "UNAUTHENTICATED"
    ) {
      return {
        reason: `${prefix}Google Gemini rejected GEMINI_API_KEY while calling ${model} (HTTP ${status}${lastAttempt.errorReason ? `, ${lastAttempt.errorReason}` : ""}).`,
        fix: "Verify or create a valid API key in Google AI Studio and update the GEMINI_API_KEY secret in your Brain Worker."
      };
    }
    if (
      status === 403 ||
      lastAttempt.rpcStatus === "PERMISSION_DENIED" ||
      lastAttempt.errorReason === "API_KEY_SERVICE_BLOCKED" ||
      lastAttempt.errorReason === "SERVICE_DISABLED" ||
      lastAttempt.errorReason === "BILLING_DISABLED"
    ) {
      return {
        reason: `${prefix}Google Gemini denied access for GEMINI_API_KEY on ${model} (HTTP ${status}${lastAttempt.errorReason ? `, ${lastAttempt.errorReason}` : ""}).`,
        fix: "Check API key restrictions and make sure the Generative Language API is enabled for this key in Google AI Studio / Google Cloud."
      };
    }
    if (status === 404 || lastAttempt.rpcStatus === "NOT_FOUND") {
      return {
        reason: `${prefix}Gemini model "${model}" was not found (HTTP 404).`,
        fix: "Update GEMINI_MODEL / GEMINI_FALLBACK_MODEL in your Brain Worker to valid, currently supported Gemini model names."
      };
    }
    if (status === 400 || lastAttempt.rpcStatus === "INVALID_ARGUMENT") {
      return {
        reason: `${prefix}Google Gemini rejected the request for ${model} (HTTP 400${lastAttempt.errorReason ? `, ${lastAttempt.errorReason}` : ""}).`,
        fix: "Check GEMINI_API_KEY validity, model name compatibility, and persona/instruction formatting."
      };
    }
    return {
      reason: `${prefix}Google Gemini returned HTTP ${status} while calling ${model}.`,
      fix: status >= 500
        ? "This is usually a temporary Google Gemini outage — wait a minute and try again."
        : "Check GEMINI_API_KEY and model settings in your Brain Worker."
    };
  }

  if (lastAttempt?.outcome === "empty" || (isGeminiError && status === 422)) {
    const finish = lastAttempt?.finishReason || "UNKNOWN";
    const block = lastAttempt?.blockReason || "NONE";
    const model = lastAttempt?.model || "Gemini";
    return {
      reason: `${prefix}${model} returned an empty reply (finishReason: ${finish}, blockReason: ${block}).`,
      fix: block !== "NONE" || finish === "SAFETY" || finish === "PROHIBITED_CONTENT"
        ? "Gemini's safety filter blocked this prompt or reply. Try a different test message or review your instructions."
        : "Try a shorter test message or check your Core Personality / Platform Instructions."
    };
  }

  if (lastAttempt?.outcome === "network_error") {
    return {
      reason: `${prefix}Request to Google Gemini (${lastAttempt.model}) timed out or hit a network error (${lastAttempt.reason || "network_error"}).`,
      fix: "Google Gemini may be slow or unreachable right now — wait a moment and try again."
    };
  }

  if (isGeminiError && error.quotaExceeded) {
    const resumeCandidates = attempts
      .map(a => a.resumeAt)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const earliest = resumeCandidates.length ? Math.min(...resumeCandidates) : null;
    const modelsList = [...new Set(attempts.map(a => a.model))].join(", ");
    return {
      reason: `All configured Gemini models${modelsList ? ` (${modelsList})` : ""} hit their daily free-tier quota limit; earliest pause ends ${formatResumeTime(earliest, now)}.`,
      fix: "Wait for Google Gemini's daily free-tier quota to reset, or configure another available model in your Brain Worker."
    };
  }

  if (isGeminiError && status === 429) {
    const waitText = typeof error.retryDelaySeconds === "number" && Number.isFinite(error.retryDelaySeconds)
      ? `~${Math.ceil(error.retryDelaySeconds)}s`
      : "about a minute";
    return {
      reason: `All configured Gemini models are temporarily rate-limited (HTTP 429). Retry in ${waitText}.`,
      fix: `Wait ${waitText} and run the test again.`
    };
  }

  return {
    reason: `${prefix}Gemini reply generation failed (${safeErrorMessage(error)}).`,
    fix: "Check your Brain Worker's Gemini API key, model settings, and Cloudflare Worker logs."
  };
}

function classifyDeliveryFailure(error: unknown, twitchBinding: string): { reason: string; fix: string } {
  const msg = safeErrorMessage(error);

  if (/Bot OAuth token missing|refresh token missing/i.test(msg)) {
    return {
      reason: `Twitch chat delivery failed because the bot OAuth token is missing (${msg}).`,
      fix: "Open Core in /admin and click Login Bot / Reconnect using an Incognito window."
    };
  }
  if (/token refresh failed/i.test(msg)) {
    return {
      reason: `Twitch rejected refreshing the bot OAuth token (${msg}).`,
      fix: "Open Core in /admin and reconnect the Bot Account (its authorization was revoked or expired)."
    };
  }
  if (/HTTP (401|403)/i.test(msg)) {
    return {
      reason: `Twitch rejected sending the chat message due to missing authorization (${msg}).`,
      fix: "Reconnect the Bot Account in Core (Incognito window) and make sure it has user:write:chat and user:bot scopes."
    };
  }
  const dropMatch = msg.match(/HTTP 200 \(([^)]+)\)/);
  if (dropMatch) {
    return {
      reason: `Twitch accepted the API request but dropped the chat message (drop reason: ${dropMatch[1]}).`,
      fix: "Check if the bot account is banned/timed out, blocked by AutoMod or blocked terms, or restricted by follower-only, sub-only, or slow mode. Running /mod <bot_username> in Twitch chat avoids most chat restrictions."
    };
  }
  if (/TWITCH_REMINDERS_DB/i.test(msg)) {
    return {
      reason: `Twitch Worker D1 database is unavailable (${msg}).`,
      fix: "Check the TWITCH_REMINDERS_DB D1 binding on your Twitch Worker."
    };
  }
  if (/not confirmed/i.test(msg)) {
    return {
      reason: "Twitch adapter did not confirm chat delivery.",
      fix: "Check your Twitch Worker logs and Bot Account authorization in Core."
    };
  }
  return {
    reason: `Failed to deliver the reply to Twitch chat (${msg}).`,
    fix: `Verify Brain's ${twitchBinding} service binding points to your Twitch Worker and check Bot Account authorization in Core.`
  };
}

function classifyContextFailure(error: unknown, twitchBinding: string): { reason: string; fix: string } {
  if (error instanceof ConfigurationError) {
    const details = describeConfigIssues(error);
    return { reason: details.summary, fix: details.fix };
  }
  if (error instanceof ContextAuthorizationError) {
    return {
      reason: `Context policy rejected the request: ${safeErrorMessage(error)}`,
      fix: "Check Platform Instructions in Core (make sure they are non-empty and within the 12,000-character limit) and verify both Workers are on compatible versions."
    };
  }
  const msg = safeErrorMessage(error);
  return {
    reason: `Brain could not assemble context/instructions from your Twitch Worker (${msg}).`,
    fix: `Verify Platform Instructions are saved in Core and that Brain's ${twitchBinding} service binding points to your Twitch Worker.`
  };
}

/**
 * Private RPC for the /admin Debug UI.
 * Runs the synchronous Twitch reply pipeline (config -> mention gate -> rate limit ->
 * context & persona assembly -> Gemini generation -> optional delivery) without
 * polluting chat_messages memory or mutating viewer_language_state.
 *
 * Accepts either:
 * - One-way RPC envelope (`{ message, botLogin, platformContextEntries, skipDelivery: true }`):
 *   requires no Brain -> Twitch service binding and returns `readyForDelivery: true`
 *   so Twitch performs live chat delivery locally.
 * - Legacy direct `NormalizedMessage` payload: preserves backward compatibility
 *   via `TWITCH_SERVICE` / `MICHANBOT_TWITCH` during rolling upgrades.
 */
export async function diagnoseTwitchReply(
  rawInput: unknown,
  env: BrainDebugEnvironment,
  options: { now?: () => number } = {}
): Promise<BrainTwitchReplyDiagnostic> {
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  const startedAt = nowFn();
  const steps: DiagnosticStep[] = [];
  const modelAttempts: GeminiDiagnosticAttempt[] = [];
  const twitchBinding = getTwitchServiceBindingName(env);

  const isEnvelope = Boolean(
    rawInput &&
    typeof rawInput === "object" &&
    "message" in (rawInput as Record<string, unknown>)
  );
  const envelope = isEnvelope ? rawInput as DiagnoseTwitchReplyRpcInput : null;
  const messagePayload = envelope ? envelope.message : rawInput;
  const skipDelivery = envelope ? envelope.skipDelivery !== false : false;
  const rawBotLogin =
    envelope && typeof envelope.botLogin === "string" && envelope.botLogin.trim()
      ? envelope.botLogin
      : env.BOT_LOGIN;

  let botLogin: string | null = null;
  try {
    botLogin = normalizeBotLogin(rawBotLogin);
  } catch {
    botLogin = null;
  }

  const finishFailure = (
    failedStage: string,
    reason: string,
    fix?: string,
    extra: Partial<Pick<BrainTwitchReplyDiagnostic, "replyText" | "model">> = {}
  ): BrainTwitchReplyDiagnostic => ({
    ok: false,
    failedStage,
    reason,
    ...(fix ? { fix } : {}),
    replyText: extra.replyText ?? null,
    model: extra.model ?? null,
    delivered: false,
    twitchMessageId: null,
    botLogin,
    totalDurationMs: Math.max(0, nowFn() - startedAt),
    modelAttempts,
    steps
  });

  // Step 1: Brain configuration & bindings
  const step1Start = nowFn();
  let memory;
  let effectiveBotLogin: string;
  try {
    if (isEnvelope && skipDelivery) {
      assertBrainEnvironment(env);
      effectiveBotLogin = normalizeBotLogin(rawBotLogin);
      botLogin = effectiveBotLogin;
    } else {
      assertLegacyTwitchQueueEnvironment(env);
      effectiveBotLogin = normalizeBotLogin(rawBotLogin);
      botLogin = effectiveBotLogin;
    }
    memory = createMemoryModule(env);
    steps.push({
      id: "brain_config",
      label: "Brain Configuration & Bindings",
      status: "ok",
      summary: `Brain is configured for @${effectiveBotLogin}.`,
      durationMs: Math.max(0, nowFn() - step1Start)
    });
  } catch (error) {
    const details = error instanceof ConfigurationError
      ? describeConfigIssues(error)
      : {
          summary: `Brain configuration error: ${safeErrorMessage(error)}`,
          fix: "Check your Brain Worker's variables, secrets, and bindings in Cloudflare Dashboard."
        };
    steps.push({
      id: "brain_config",
      label: "Brain Configuration & Bindings",
      status: "fail",
      summary: details.summary,
      fix: details.fix,
      durationMs: Math.max(0, nowFn() - step1Start)
    });
    return finishFailure("brain_config", details.summary, details.fix);
  }

  // Step 2: Message validation & mention gate (same rules as queue/twitch-rpc)
  const step2Start = nowFn();
  let input: NormalizedMessage;
  try {
    input = normalizeMessage(messagePayload);
    delete input.languageAdaptation;
  } catch (error) {
    const reason = `Invalid test message payload (${safeErrorMessage(error)}).`;
    const fix = "Enter a non-empty test message and try again.";
    steps.push({
      id: "mention_gate",
      label: "Message & Mention Gate",
      status: "fail",
      summary: reason,
      fix,
      durationMs: Math.max(0, nowFn() - step2Start)
    });
    return finishFailure("mention_gate", reason, fix);
  }

  if (!isAllowedTwitchDiagnosticMessage(input)) {
    const reason = "Message failed Brain's Twitch payload validation (missing channel/user/message ID or invalid username).";
    const fix = "Verify Streamer and Bot accounts are configured in Core.";
    steps.push({
      id: "mention_gate",
      label: "Message & Mention Gate",
      status: "fail",
      summary: reason,
      fix,
      durationMs: Math.max(0, nowFn() - step2Start)
    });
    return finishFailure("mention_gate", reason, fix);
  }

  const isAdapterEvent = Boolean(input.redemption) || Boolean(input.follow);
  if (!isAdapterEvent && input.text.trim().startsWith("!")) {
    const reason = "Message starts with \"!\", so Brain intentionally ignores it (to avoid replying to commands meant for other bots).";
    const fix = `Remove the leading "!" and mention @${effectiveBotLogin} instead.`;
    steps.push({
      id: "mention_gate",
      label: "Message & Mention Gate",
      status: "skipped",
      summary: reason,
      fix,
      durationMs: Math.max(0, nowFn() - step2Start)
    });
    return finishFailure("mention_gate", reason, fix);
  }

  if (!isAdapterEvent && !isTwitchMention(input.text, effectiveBotLogin)) {
    const otherMention = input.text.match(/@([a-z0-9_]{1,25})(?![a-z0-9_])/i);
    const reason = otherMention
      ? `Message mentioned @${otherMention[1]}, but the configured bot handle is @${effectiveBotLogin} — so Brain silently ignores it as ordinary chat.`
      : `Message did not mention @${effectiveBotLogin}, so Brain ignores it as ordinary chat.`;
    const fix = otherMention
      ? `Include @${effectiveBotLogin} in the test message (or update Bot Username in Core so it matches).`
      : `Include @${effectiveBotLogin} in the chat message to trigger a reply.`;
    steps.push({
      id: "mention_gate",
      label: "Message & Mention Gate",
      status: "skipped",
      summary: reason,
      fix,
      durationMs: Math.max(0, nowFn() - step2Start)
    });
    return finishFailure("mention_gate", reason, fix);
  }

  steps.push({
    id: "mention_gate",
    label: "Message & Mention Gate",
    status: "ok",
    summary: `Matched @${effectiveBotLogin} mention trigger.`,
    durationMs: Math.max(0, nowFn() - step2Start)
  });

  // Step 3: Per-user and per-channel rate limits
  const step3Start = nowFn();
  const rateDecision = await checkGenerationRateLimit(env, {
    platform: input.platform,
    channelId: input.channelId,
    userId: input.userId
  });
  if (!rateDecision.allowed) {
    const reason = rateDecision.scope === "user"
      ? "Per-user rate limit was triggered (too many bot replies to the same user within 60 seconds)."
      : "Per-channel rate limit was triggered (chat exceeded the 60-second channel reply limit).";
    const fix = "Wait up to 60 seconds for the rate-limit window to reset, then try again.";
    steps.push({
      id: "rate_limit",
      label: "Rate Limits",
      status: "fail",
      summary: reason,
      fix,
      durationMs: Math.max(0, nowFn() - step3Start)
    });
    return finishFailure("rate_limit", reason, fix);
  }

  steps.push({
    id: "rate_limit",
    label: "Rate Limits",
    status: "ok",
    summary: "Within per-user and per-channel rate limits.",
    durationMs: Math.max(0, nowFn() - step3Start)
  });

  // Step 4: Context & personality assembly
  const step4Start = nowFn();
  let requestBody: string;
  let enrichedInput: NormalizedMessage;
  try {
    const context = await loadOptionalMemory(memory, input, logBotError);
    const langConfig = readLanguageAdaptationConfig(env);
    const languageInputText = input.languageText ?? input.text;

    let userLanguageHistory: Array<{ username: string; text: string }> = [];
    let languageAdaptation: LanguageAdaptationContext | null = null;

    if (langConfig.enabled) {
      const db = env.CHAT_MEMORY_DB && typeof env.CHAT_MEMORY_DB.prepare === "function"
        ? env.CHAT_MEMORY_DB
        : null;
      const viewerState = db
        ? await loadViewerLanguageState(db, {
            platform: input.platform,
            channelId: input.channelId,
            userId: input.userId
          }).catch(() => null)
        : null;
      userLanguageHistory = await loadOptionalUserMemory(memory, input, logBotError);
      const decision = resolveAdaptedLanguage({
        text: languageInputText,
        context,
        reply: input.reply,
        botLogin: effectiveBotLogin,
        explicitLanguage: input.replyLanguage,
        username: input.username,
        userHistory: userLanguageHistory,
        viewerState,
        broadcastLanguageHint: viewerState?.broadcastLanguageHint ?? null,
        config: langConfig
      });
      // Read-only diagnostic: never claim or mutate cold-start introduction state.
      languageAdaptation = {
        enabled: true,
        resolvedLanguage: decision.language,
        resolvedLanguageCode: decision.languageCode,
        source: decision.source,
        confidence: decision.confidence,
        established: decision.established,
        includeIntroduction: false,
        bridgeLanguage: langConfig.bridgeLanguageName,
        bridgeLanguageCode: langConfig.bridgeLanguage
      };
    } else if (
      needsUserLanguageHistory(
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
    ) {
      userLanguageHistory = await loadOptionalUserMemory(memory, input, logBotError);
    }

    enrichedInput = {
      ...input,
      platform: "twitch",
      context,
      userLanguageHistory,
      ...(languageAdaptation ? { languageAdaptation } : {})
    };

    const payload = await assembleTwitchReplyRequest({
      env,
      input: enrichedInput,
      botLogin: effectiveBotLogin,
      defaultLanguage: readDefaultLanguage(env),
      platformContextEntries: envelope?.platformContextEntries,
      platformInstructions: envelope?.platformInstructions
    });
    requestBody = JSON.stringify(payload);

    steps.push({
      id: "context_assembly",
      label: "Context & Personality Assembly",
      status: "ok",
      summary: `Loaded Core Personality and Twitch instructions (${context.length} recent chat message${context.length === 1 ? "" : "s"} in context).`,
      durationMs: Math.max(0, nowFn() - step4Start)
    });
  } catch (error) {
    const details = classifyContextFailure(error, twitchBinding);
    steps.push({
      id: "context_assembly",
      label: "Context & Personality Assembly",
      status: "fail",
      summary: details.reason,
      fix: details.fix,
      durationMs: Math.max(0, nowFn() - step4Start)
    });
    return finishFailure("context_assembly", details.reason, details.fix);
  }

  // Step 5: Gemini AI generation
  const step5Start = nowFn();
  let generated: { text: string; model: string };
  try {
    logBotEvent("generation_started", { messageId: input.messageId });
    generated = await executeGeminiTwitchRequest(env, enrichedInput, requestBody, {
      onAttempt(attempt) {
        modelAttempts.push(attempt);
      }
    });
    logBotEvent("generation_completed", {
      messageId: input.messageId,
      model: generated.model,
      success: true
    });

    const fallbackNote = modelAttempts.length > 1
      ? ` (fallback after ${modelAttempts[0].model} was ${modelAttempts[0].outcome})`
      : "";
    steps.push({
      id: "gemini_generation",
      label: "Gemini AI Reply Generation",
      status: "ok",
      summary: `Generated reply with ${generated.model}${fallbackNote}.`,
      durationMs: Math.max(0, nowFn() - step5Start)
    });
  } catch (error) {
    const details = classifyGeminiFailure(error, modelAttempts, nowFn());
    steps.push({
      id: "gemini_generation",
      label: "Gemini AI Reply Generation",
      status: "fail",
      summary: details.reason,
      fix: details.fix,
      durationMs: Math.max(0, nowFn() - step5Start)
    });
    return finishFailure("gemini_generation", details.reason, details.fix);
  }

  // One-way mode: return generated reply so Twitch delivers locally without Brain -> Twitch callback.
  if (skipDelivery) {
    return {
      ok: true,
      failedStage: null,
      reason: `Generated reply with ${generated.model} (ready for Twitch chat delivery).`,
      replyText: generated.text,
      model: generated.model,
      delivered: false,
      readyForDelivery: true,
      twitchMessageId: null,
      botLogin: effectiveBotLogin,
      totalDurationMs: Math.max(0, nowFn() - startedAt),
      modelAttempts,
      steps
    };
  }

  // Step 6 (legacy mode): Live Twitch chat delivery via TWITCH_SERVICE / MICHANBOT_TWITCH
  const step6Start = nowFn();
  try {
    const twitch = getTwitchService<TwitchServiceBinding>(env);
    if (typeof twitch?.deliverReply !== "function") {
      throw new Error(`Missing ${twitchBinding} service binding`);
    }
    const delivery = await twitch.deliverReply({
      platform: "twitch",
      channelId: input.channelId,
      userId: input.userId,
      username: input.username,
      messageId: input.messageId,
      text: generated.text
    });

    if (!delivery?.delivered) {
      throw new Error("Twitch delivery not confirmed");
    }

    steps.push({
      id: "twitch_delivery",
      label: "Twitch Chat Delivery",
      status: "ok",
      summary: delivery.duplicate
        ? "Reply was already delivered (deduplicated)."
        : "Delivered reply to live Twitch chat.",
      durationMs: Math.max(0, nowFn() - step6Start)
    });

    return {
      ok: true,
      failedStage: null,
      reason: `Bot replied in Twitch chat using ${generated.model}.`,
      replyText: generated.text,
      model: generated.model,
      delivered: true,
      duplicate: Boolean(delivery.duplicate),
      twitchMessageId: typeof delivery.twitchMessageId === "string" ? delivery.twitchMessageId : null,
      botLogin: effectiveBotLogin,
      totalDurationMs: Math.max(0, nowFn() - startedAt),
      modelAttempts,
      steps
    };
  } catch (error) {
    const details = classifyDeliveryFailure(error, twitchBinding);
    steps.push({
      id: "twitch_delivery",
      label: "Twitch Chat Delivery",
      status: "fail",
      summary: details.reason,
      fix: details.fix,
      durationMs: Math.max(0, nowFn() - step6Start)
    });
    return finishFailure("twitch_delivery", details.reason, details.fix, {
      replyText: generated.text,
      model: generated.model
    });
  }
}
