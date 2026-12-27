/**
 * Strict, user-actionable Worker configuration checks.
 * Never include configured values or secret contents in errors.
 */
export interface ConfigurationIssue {
  readonly name: string;
  readonly instruction: string;
}

export class ConfigurationError extends Error {
  readonly code = "CONFIGURATION_ERROR";
  readonly issues: readonly ConfigurationIssue[];
  constructor(issues: readonly ConfigurationIssue[]) {
    super(
      "MiChanBot Brain configuration is incomplete or invalid. " +
      issues.map(issue => `${issue.name}: ${issue.instruction}`).join(" ")
    );
    this.issues = issues;
    this.name = "ConfigurationError";
  }
}

type ConfigSource = Record<string, unknown>;
function source(value: unknown): ConfigSource {
  return value && typeof value === "object" ? value as ConfigSource : {};
}

const modelVars = ["GEMINI_MODEL", "GEMINI_FALLBACK_MODEL"] as const;
const moduleValues = {
  MODULE_MEMORY: ["d1", "disabled"],
  MODULE_MEMORY_CLEANUP: ["d1", "disabled"],
  MODULE_TWITCH_REPLY: ["gemini"],
  MODULE_MODEL_SELECTION: ["gemini-quota"],
  MODULE_QUOTA: ["gemini-kv"]
} as const;

export function readRequiredEnv(env: unknown, name: string): string {
  const value = source(env)[name];
  if (typeof value !== "string" || !value.trim()) {
    const isSecret = name === "GEMINI_API_KEY";
    const instruction = isSecret
      ? `Run npx wrangler secret put ${name} for the Brain Worker (or set ${name} in .dev.vars for local development). See docs/CONFIGURATION.md.`
      : `Set vars.${name} in wrangler.jsonc (or your Cloudflare Worker environment), then redeploy. See docs/CONFIGURATION.md.`;
    throw new ConfigurationError([{ name, instruction }]);
  }
  return value.trim();
}

/** Validate and normalize a required BOT_LOGIN handle (with or without leading '@'). */
export function normalizeBotLogin(rawLogin: unknown): string {
  if (typeof rawLogin !== "string" || !rawLogin.trim()) {
    throw new ConfigurationError([{
      name: "BOT_LOGIN",
      instruction: 'Set vars.BOT_LOGIN in wrangler.jsonc to your bot handle (1-25 letters, digits, or underscores, for example "my_bot"), then redeploy. See docs/CONFIGURATION.md.'
    }]);
  }
  const trimmed = rawLogin.trim().replace(/^@/, "");
  if (!/^[a-z0-9_]{1,25}$/i.test(trimmed)) {
    throw new ConfigurationError([{
      name: "BOT_LOGIN",
      instruction: 'Set vars.BOT_LOGIN in wrangler.jsonc to a valid bot handle (1-25 letters, digits, or underscores, for example "my_bot"), then redeploy. See docs/CONFIGURATION.md.'
    }]);
  }
  return trimmed.toLowerCase();
}

/** Validate and normalize an optional BOT_LOGIN handle (returns null when omitted). */
export function normalizeOptionalBotLogin(rawLogin: unknown): string | null {
  if (rawLogin === undefined || rawLogin === null) {
    return null;
  }
  if (typeof rawLogin === "string" && !rawLogin.trim()) {
    return null;
  }
  return normalizeBotLogin(rawLogin);
}

import type { ReplyLanguage } from "./generation-types.ts";
import { ALLOWED_REPLY_LANGUAGES, DEFAULT_FALLBACK_LANGUAGE, isReplyLanguage } from "./language.ts";
import {
  DEFAULT_BRIDGE_LANGUAGE_CODE,
  DEFAULT_BROADCAST_CACHE_TTL_SECONDS,
  normalizeLanguageSpec,
  type LanguageAdaptationConfig
} from "./language-adaptation.ts";

export function readDefaultLanguage(env: unknown): ReplyLanguage {
  const value = source(env).DEFAULT_LANGUAGE;
  if (value === undefined || value === null) {
    return DEFAULT_FALLBACK_LANGUAGE;
  }
  if (typeof value === "string" && !value.trim()) {
    return DEFAULT_FALLBACK_LANGUAGE;
  }
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!isReplyLanguage(trimmed)) {
    throw new ConfigurationError([{
      name: "DEFAULT_LANGUAGE",
      instruction: `Set vars.DEFAULT_LANGUAGE in wrangler.jsonc to one of: ${ALLOWED_REPLY_LANGUAGES.join(", ")} (or omit it to default to ${DEFAULT_FALLBACK_LANGUAGE}). See docs/CONFIGURATION.md.`
    }]);
  }
  return trimmed;
}

function readOptionalBooleanVar(env: ConfigSource, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return fallback;
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new ConfigurationError([{
    name,
    instruction: `Set vars.${name} in wrangler.jsonc to "true" or "false" (or omit it to default to "${fallback}"). See docs/CONFIGURATION.md.`
  }]);
}

function readOptionalPositiveIntVar(env: ConfigSource, name: string, fallback: number, min = 60): number {
  const value = env[name];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === "string" && !value.trim()) {
    return fallback;
  }
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new ConfigurationError([{
      name,
      instruction: `Set vars.${name} in wrangler.jsonc to an integer >= ${min} (or omit it to default to ${fallback}). See docs/CONFIGURATION.md.`
    }]);
  }
  return parsed;
}

/**
 * Read optional cold-start Natural Language Adaptation configuration.
 * Feature-flagged off by default (`LANGUAGE_ADAPTATION_ENABLED` omitted or "false")
 * so existing deployments keep identical behavior until explicitly opted in.
 */
export function readLanguageAdaptationConfig(value: unknown): LanguageAdaptationConfig {
  const env = source(value);
  const issues: ConfigurationIssue[] = [];

  let defaultLanguageName: ReplyLanguage = DEFAULT_FALLBACK_LANGUAGE;
  capture(issues, () => {
    defaultLanguageName = readDefaultLanguage(env);
  });

  let enabled = false;
  capture(issues, () => {
    enabled = readOptionalBooleanVar(env, "LANGUAGE_ADAPTATION_ENABLED", false);
  });

  let broadcastLanguageLookupEnabled = true;
  capture(issues, () => {
    broadcastLanguageLookupEnabled = readOptionalBooleanVar(
      env,
      "LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED",
      true
    );
  });

  let broadcastLanguageCacheTtlSeconds = DEFAULT_BROADCAST_CACHE_TTL_SECONDS;
  capture(issues, () => {
    broadcastLanguageCacheTtlSeconds = readOptionalPositiveIntVar(
      env,
      "LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS",
      DEFAULT_BROADCAST_CACHE_TTL_SECONDS,
      60
    );
  });

  let coldStartIntroductionEnabled = true;
  capture(issues, () => {
    coldStartIntroductionEnabled = readOptionalBooleanVar(
      env,
      "LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED",
      true
    );
  });

  let bridgeSpec = normalizeLanguageSpec(DEFAULT_BRIDGE_LANGUAGE_CODE)!;
  const rawBridge = env.LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE;
  if (rawBridge !== undefined && rawBridge !== null && !(typeof rawBridge === "string" && !rawBridge.trim())) {
    const parsedBridge = normalizeLanguageSpec(rawBridge);
    if (!parsedBridge) {
      issues.push({
        name: "LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE",
        instruction: 'Set vars.LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE in wrangler.jsonc to a valid ISO 639-1 code or language name (for example "en" or "English"), or omit it to default to "en". See docs/CONFIGURATION.md.'
      });
    } else {
      bridgeSpec = parsedBridge;
    }
  }

  if (issues.length) {
    throw new ConfigurationError(issues);
  }

  const defaultSpec = normalizeLanguageSpec(defaultLanguageName)!;
  return {
    enabled,
    defaultLanguage: defaultSpec.code,
    defaultLanguageName: defaultSpec.name,
    bridgeLanguage: bridgeSpec.code,
    bridgeLanguageName: bridgeSpec.name,
    broadcastLanguageLookupEnabled,
    broadcastLanguageCacheTtlSeconds,
    coldStartIntroductionEnabled
  };
}

export function readModuleSelection(
  env: unknown,
  name: keyof typeof moduleValues
): string {
  const selection = readRequiredEnv(env, name);
  const allowed: readonly string[] = moduleValues[name];
  if (!allowed.includes(selection)) {
    throw new ConfigurationError([{
      name,
      instruction: `Set vars.${name} in wrangler.jsonc to one of: ${allowed.join(", ")}. See docs/CONFIGURATION.md.`
    }]);
  }
  return selection;
}

function capture(issues: ConfigurationIssue[], check: () => unknown): void {
  try {
    check();
  } catch (error) {
    if (error instanceof ConfigurationError) {
      issues.push(...error.issues);
    } else {
      throw error;
    }
  }
}

export interface BrainConfigKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

export interface BrainConfigKvEnv {
  BRAIN_CONFIG?: BrainConfigKv;
  /** Legacy alias retained for backward compatibility with existing deployments. */
  MICHANBOT_CONFIG?: BrainConfigKv;
}

export const CONFIG_KV_BINDING_NAMES = ["BRAIN_CONFIG", "MICHANBOT_CONFIG"] as const;

function isValidBinding(binding: unknown, methods: readonly string[]): boolean {
  return Boolean(
    binding &&
    (typeof binding === "object" || typeof binding === "function") &&
    methods.every(method => typeof (binding as ConfigSource)[method] === "function")
  );
}

/**
 * Resolve Brain's config KV namespace binding, preferring `BRAIN_CONFIG`
 * and falling back to the legacy `MICHANBOT_CONFIG` binding when present.
 */
export function getConfigKv(env: unknown): BrainConfigKv | null {
  const map = source(env);
  for (const name of CONFIG_KV_BINDING_NAMES) {
    const candidate = map[name];
    if (isValidBinding(candidate, ["get"])) {
      return candidate as BrainConfigKv;
    }
  }
  return null;
}

/** Returns the active config KV binding name ("BRAIN_CONFIG" or legacy "MICHANBOT_CONFIG") for diagnostics. */
export function getConfigKvBindingName(env: unknown): "BRAIN_CONFIG" | "MICHANBOT_CONFIG" {
  const map = source(env);
  for (const name of CONFIG_KV_BINDING_NAMES) {
    if (isValidBinding(map[name], ["get"])) {
      return name;
    }
  }
  return "BRAIN_CONFIG";
}

function checkBinding(env: ConfigSource, issues: ConfigurationIssue[], name: string, methods: readonly string[], section: string): void {
  const binding = env[name];
  if (!isValidBinding(binding, methods)) {
    issues.push({
      name,
      instruction: `Configure the ${name} binding in wrangler.jsonc (${section}) and provision its Cloudflare resource. See docs/CONFIGURATION.md.`
    });
  }
}

function checkConfigKvBinding(env: ConfigSource, issues: ConfigurationIssue[]): void {
  const primary = env.BRAIN_CONFIG;
  if (primary !== undefined && primary !== null) {
    if (!isValidBinding(primary, ["get", "put"])) {
      issues.push({
        name: "BRAIN_CONFIG",
        instruction: "Configure the BRAIN_CONFIG binding in wrangler.jsonc (kv_namespaces) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
      });
    }
    return;
  }
  if (isValidBinding(env.MICHANBOT_CONFIG, ["get", "put"])) {
    return;
  }
  issues.push({
    name: "BRAIN_CONFIG",
    instruction: "Configure the BRAIN_CONFIG binding in wrangler.jsonc (kv_namespaces) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
  });
}

function checkOptionalBinding(env: ConfigSource, issues: ConfigurationIssue[], name: string, methods: readonly string[], section: string): void {
  const binding = env[name];
  if (binding === undefined || binding === null) {
    return;
  }
  if (!isValidBinding(binding, methods)) {
    issues.push({
      name,
      instruction: `Configure the ${name} binding in wrangler.jsonc (${section}) and provision its Cloudflare resource. See docs/CONFIGURATION.md.`
    });
  }
}

/**
 * Validate the full application before accepting work. The check does not
 * contact Cloudflare, KV, Gemini, or Twitch and never prints secret values.
 */
export function assertBrainEnvironment(value: unknown): void {
  const env = source(value);
  const issues: ConfigurationIssue[] = [];
  capture(issues, () => normalizeOptionalBotLogin(env.BOT_LOGIN));
  capture(issues, () => readLanguageAdaptationConfig(env));
  for (const name of [...modelVars, "GEMINI_API_KEY"]) {
    capture(issues, () => readRequiredEnv(env, name));
  }
  for (const name of Object.keys(moduleValues) as Array<keyof typeof moduleValues>) {
    capture(issues, () => readModuleSelection(env, name));
  }
  checkConfigKvBinding(env, issues);
  checkBinding(env, issues, "CHAT_MEMORY_DB", ["prepare"], "d1_databases");
  checkOptionalBinding(env, issues, "USER_RATE_LIMITER", ["limit"], "ratelimits");
  checkOptionalBinding(env, issues, "CHANNEL_RATE_LIMITER", ["limit"], "ratelimits");
  if (issues.length) throw new ConfigurationError(issues);
}

/** Required settings for every model-backed generation RPC. */
export function assertGenerationEnvironment(value: unknown): void {
  const env = source(value);
  const issues: ConfigurationIssue[] = [];
  for (const name of [...modelVars, "GEMINI_API_KEY"]) {
    capture(issues, () => readRequiredEnv(env, name));
  }
  for (const name of ["MODULE_QUOTA", "MODULE_MODEL_SELECTION"] as const) {
    capture(issues, () => readModuleSelection(env, name));
  }
  checkConfigKvBinding(env, issues);
  checkOptionalBinding(env, issues, "USER_RATE_LIMITER", ["limit"], "ratelimits");
  checkOptionalBinding(env, issues, "CHANNEL_RATE_LIMITER", ["limit"], "ratelimits");
  if (issues.length) throw new ConfigurationError(issues);
}

export const TWITCH_SERVICE_BINDING_NAMES = ["TWITCH_SERVICE", "MICHANBOT_TWITCH"] as const;

/**
 * Resolve Brain's Twitch adapter service binding, preferring `TWITCH_SERVICE`
 * and falling back to the legacy `MICHANBOT_TWITCH` binding when present.
 */
export function getTwitchService<T = Record<string, unknown>>(env: unknown): T | null {
  const map = source(env);
  for (const name of TWITCH_SERVICE_BINDING_NAMES) {
    const candidate = map[name];
    if (
      candidate &&
      (typeof candidate === "object" || typeof candidate === "function")
    ) {
      return candidate as T;
    }
  }
  return null;
}

/** Returns the active Twitch service binding name ("TWITCH_SERVICE" or legacy "MICHANBOT_TWITCH") for diagnostics. */
export function getTwitchServiceBindingName(env: unknown): "TWITCH_SERVICE" | "MICHANBOT_TWITCH" {
  const map = source(env);
  for (const name of TWITCH_SERVICE_BINDING_NAMES) {
    const candidate = map[name];
    if (
      candidate &&
      (typeof candidate === "object" || typeof candidate === "function")
    ) {
      return name;
    }
  }
  return "TWITCH_SERVICE";
}

function checkTwitchServiceBinding(env: ConfigSource, issues: ConfigurationIssue[]): void {
  const primary = env.TWITCH_SERVICE;
  if (primary !== undefined && primary !== null) {
    if (!isValidBinding(primary, ["deliverReply", "getBrainInstructions"])) {
      issues.push({
        name: "TWITCH_SERVICE",
        instruction: "Configure the TWITCH_SERVICE binding in wrangler.jsonc (services) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
      });
    }
    return;
  }
  if (isValidBinding(env.MICHANBOT_TWITCH, ["deliverReply", "getBrainInstructions"])) {
    return;
  }
  issues.push({
    name: "TWITCH_SERVICE",
    instruction: "Configure the TWITCH_SERVICE binding in wrangler.jsonc (services) and provision its Cloudflare resource. See docs/CONFIGURATION.md."
  });
}

/** Transitional Twitch queue binding, validated only when Brain's legacy Queue consumer is used. */
export function assertLegacyTwitchQueueEnvironment(value: unknown): void {
  const env = source(value);
  const issues: ConfigurationIssue[] = [];
  capture(issues, () => assertBrainEnvironment(value));
  if (!issues.some(issue => issue.name === "BOT_LOGIN")) {
    capture(issues, () => normalizeBotLogin(env.BOT_LOGIN));
  }
  checkTwitchServiceBinding(env, issues);
  if (issues.length) throw new ConfigurationError(issues);
}
