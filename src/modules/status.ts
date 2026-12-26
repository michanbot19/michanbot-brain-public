/**
 * Non-invasive configuration visibility for / health.
 * This reports selection and validity only; it does not test D1, KV, or Gemini.
 * Never expose secrets or entire environment values.
 */
export interface ModuleStatusEnvironment {
  readonly MODULE_MEMORY?: string;
  readonly MODULE_MEMORY_CLEANUP?: string;
  readonly MODULE_TWITCH_REPLY?: string;
  readonly MODULE_MODEL_SELECTION?: string;
  readonly MODULE_QUOTA?: string;
}

type ModuleName =
  | "memory"
  | "memoryCleanup"
  | "twitchReply"
  | "modelSelection"
  | "quota";

interface ModuleDescriptor {
  readonly configured: string;
  readonly valid: boolean;
}

export interface ModuleConfigurationStatus {
  readonly modules: Record<ModuleName, ModuleDescriptor>;
  readonly configurationValid: boolean;
  readonly retentionWarning: boolean;
}

const allowed = {
  memory: ["d1", "disabled"],
  memoryCleanup: ["d1", "disabled"],
  twitchReply: ["gemini"],
  modelSelection: ["gemini-quota"],
  quota: ["gemini-kv"]
} as const;

export function describeModuleConfiguration(
  env: ModuleStatusEnvironment
): ModuleConfigurationStatus {
  const selections = {
    memory: env.MODULE_MEMORY ?? "(missing)",
    memoryCleanup: env.MODULE_MEMORY_CLEANUP ?? "(missing)",
    twitchReply: env.MODULE_TWITCH_REPLY ?? "(missing)",
    modelSelection: env.MODULE_MODEL_SELECTION ?? "(missing)",
    quota: env.MODULE_QUOTA ?? "(missing)"
  };

  const modules = {} as Record<ModuleName, ModuleDescriptor>;
  for (const name of Object.keys(allowed) as ModuleName[]) {
    const configured = selections[name];
    modules[name] = {
      configured,
      valid: (allowed[name] as readonly string[]).includes(configured)
    };
  }

  return {
    modules,
    configurationValid: Object.values(modules).every(item => item.valid),
    retentionWarning:
      modules.memory.configured === "d1" &&
      modules.memoryCleanup.configured === "disabled"
  };
}
