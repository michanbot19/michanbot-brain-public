import { readModuleSelection } from "../environment.ts";
import { selectModule } from "./registry.ts";
import {
  getModelCandidates,
  getModelPause,
  pauseModel,
  parseGeminiLimitError
} from "../quota.ts";

/**
 * One shared, required quota policy for Twitch replies, Discord context
 * generation, and generic text generation. The current implementation
 * delegates to the existing functions and KV keys without policy changes.
 */
export interface QuotaModule {
  candidates(): string[];
  getPause(model: string): ReturnType<typeof getModelPause>;
  pause(model: string, reason: string, retryDelaySeconds: number | null): ReturnType<typeof pauseModel>;
  parseLimit(errorBody: string): ReturnType<typeof parseGeminiLimitError>;
}

export interface QuotaEnvironment {
  readonly MODULE_QUOTA?: string;
  readonly [binding: string]: unknown;
}

export interface QuotaHandlers {
  candidates(env: any): string[];
  getPause(env: any, model: string): ReturnType<typeof getModelPause>;
  pause(env: any, model: string, reason: string, retryDelaySeconds: number | null): ReturnType<typeof pauseModel>;
  parseLimit(body: string): ReturnType<typeof parseGeminiLimitError>;
}

const originalHandlers: QuotaHandlers = {
  candidates: getModelCandidates,
  getPause: getModelPause,
  pause: pauseModel,
  parseLimit: parseGeminiLimitError
};

export function createQuotaModule(
  env: QuotaEnvironment,
  handlers: QuotaHandlers = originalHandlers
): QuotaModule {
  const implementations: Record<string, QuotaModule> = {
    "gemini-kv": {
      candidates: () => handlers.candidates(env),
      getPause: model => handlers.getPause(env, model),
      pause: (model, reason, retryDelaySeconds) =>
        handlers.pause(env, model, reason, retryDelaySeconds),
      parseLimit: body => handlers.parseLimit(body)
    }
  };

  const selection = readModuleSelection(env, "MODULE_QUOTA");
  return selectModule(selection, implementations, "Unknown or disabled required quota module");
}
