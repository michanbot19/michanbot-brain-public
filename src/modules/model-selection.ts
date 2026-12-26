import { readModuleSelection } from "../environment.ts";
import { selectModule } from "./registry.ts";
import { createQuotaModule } from "./quota.ts";
import type { getModelPause } from "../quota.ts";

/**
 * Required, typed model-selection boundary for Twitch generation.
 * The original quota helpers remain authoritative and are shared by
 * generic generation and Discord contextual RPCs.
 */
export interface ModelSelectionEnvironment {
  readonly MODULE_MODEL_SELECTION?: string;
  readonly [binding: string]: unknown;
}

export type ModelPause = Awaited<ReturnType<typeof getModelPause>>;

export interface ModelSelectionModule {
  candidates(): string[];
  getPause(model: string): Promise<ModelPause>;
}

export interface ModelSelectionHandlers {
  candidates(env: any): string[];
  getPause(env: any, model: string): Promise<ModelPause>;
}

const originalHandlers: ModelSelectionHandlers = {
  candidates: env => createQuotaModule(env).candidates(),
  getPause: (env, model) => createQuotaModule(env).getPause(model)
};

export function createModelSelectionModule(
  env: ModelSelectionEnvironment,
  handlers: ModelSelectionHandlers = originalHandlers
): ModelSelectionModule {
  const implementations: Record<string, ModelSelectionModule> = {
    "gemini-quota": {
      candidates: () => handlers.candidates(env),
      getPause: model => handlers.getPause(env, model)
    }
  };
  const selected = readModuleSelection(env, "MODULE_MODEL_SELECTION");
  return selectModule(selected, implementations, "Unknown or disabled required model selection module");
}
