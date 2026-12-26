import { readModuleSelection } from "../environment.ts";
import { selectModule } from "./registry.ts";
import { saveChatMemory, loadChatMemory, loadUserChatMemory, purgeExpiredMessages } from "../memory.ts";

/** Brain owns chat memory; Twitch receives only generated replies. */
export interface MemoryMessage {
  readonly messageId: string;
  readonly platform: string;
  readonly channelId: string;
  readonly username: string;
  readonly text: string;
}

export interface MemoryContext {
  readonly username: string;
  readonly text: string;
}

export interface MemoryModule {
  readonly name: "d1" | "disabled";
  save(message: MemoryMessage): Promise<void>;
  load(message: MemoryMessage): Promise<MemoryContext[]>;
  loadUser?(message: MemoryMessage): Promise<MemoryContext[]>;
}

export interface MemoryCleanupModule {
  readonly name: "d1" | "disabled";
  run(): Promise<void>;
}

export interface MemoryEnvironment {
  readonly MODULE_MEMORY?: string;
  readonly MODULE_MEMORY_CLEANUP?: string;
  readonly [binding: string]: unknown;
}

export interface MemoryHandlers {
  save(input: MemoryMessage, env: any): Promise<void>;
  load(input: MemoryMessage, env: any): Promise<MemoryContext[]>;
  loadUser?(input: MemoryMessage, env: any): Promise<MemoryContext[]>;
  cleanup(env: any): Promise<void>;
}

const productionHandlers: MemoryHandlers = {
  save: saveChatMemory,
  load: loadChatMemory,
  loadUser: loadUserChatMemory,
  cleanup: purgeExpiredMessages
};

/**
 * Resolve chat memory separately from cleanup. A cleanup-only configuration
 * error must not prevent chat from being processed.
 */
export function createMemoryModule(
  env: MemoryEnvironment,
  handlers: MemoryHandlers = productionHandlers
): MemoryModule {
  return selectModule<MemoryModule>(
    readModuleSelection(env, "MODULE_MEMORY"),
    {
      d1: {
        name: "d1",
        save: message => handlers.save(message, env),
        load: message => handlers.load(message, env),
        loadUser: message =>
          typeof handlers.loadUser === "function"
            ? handlers.loadUser(message, env)
            : Promise.resolve([])
      },
      disabled: {
        name: "disabled",
        async save() {},
        async load() { return []; },
        async loadUser() { return []; }
      }
    },
    "Unknown MODULE_MEMORY implementation"
  );
}

/**
 * Cleanup is an independently configured maintenance task. Turning off
 * chat-memory writes does not disable retention of already stored rows.
 */
export function createMemoryCleanupModule(
  env: MemoryEnvironment,
  handlers: MemoryHandlers = productionHandlers
): MemoryCleanupModule {
  return selectModule<MemoryCleanupModule>(
    readModuleSelection(env, "MODULE_MEMORY_CLEANUP"),
    {
      d1: { name: "d1", run: () => handlers.cleanup(env) },
      disabled: { name: "disabled", async run() {} }
    },
    "Unknown MODULE_MEMORY_CLEANUP implementation"
  );
}

/** Compatibility helper for callers that explicitly need both modules. */
export function createMemoryModules(
  env: MemoryEnvironment,
  handlers: MemoryHandlers = productionHandlers
): { memory: MemoryModule; cleanup: MemoryCleanupModule } {
  return {
    memory: createMemoryModule(env, handlers),
    cleanup: createMemoryCleanupModule(env, handlers)
  };
}

/** Optional memory errors should never hold up a chat reply. */
export async function saveOptionalMemory(
  memory: MemoryModule,
  message: MemoryMessage,
  log: (event: string, details: Record<string, unknown>) => void
): Promise<void> {
  if (memory.name === "disabled") return;
  try {
    await memory.save(message);
  } catch (error) {
    log("memory_save_failed", {
      messageId: message.messageId,
      reason: error instanceof Error ? error.name : "unknown",
      retryable: false,
      continuedWithoutMemory: true
    });
  }
}

export async function loadOptionalMemory(
  memory: MemoryModule,
  message: MemoryMessage,
  log: (event: string, details: Record<string, unknown>) => void
): Promise<MemoryContext[]> {
  if (memory.name === "disabled") return [];
  try {
    return await memory.load(message);
  } catch (error) {
    log("memory_load_failed", {
      messageId: message.messageId,
      reason: error instanceof Error ? error.name : "unknown",
      retryable: false,
      continuedWithoutMemory: true
    });
    return [];
  }
}

export async function loadOptionalUserMemory(
  memory: MemoryModule,
  message: MemoryMessage,
  log: (event: string, details: Record<string, unknown>) => void
): Promise<MemoryContext[]> {
  if (memory.name === "disabled" || typeof memory.loadUser !== "function") return [];
  try {
    return await memory.loadUser(message);
  } catch (error) {
    log("user_memory_load_failed", {
      messageId: message.messageId,
      reason: error instanceof Error ? error.name : "unknown",
      retryable: false,
      continuedWithoutMemory: true
    });
    return [];
  }
}
