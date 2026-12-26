import {
  assertBrainEnvironment,
  assertLegacyTwitchQueueEnvironment,
  readLanguageAdaptationConfig
} from "./environment.ts";
import type { GenerationEnvironment } from "./generation-types.ts";
/**
 * Shared Brain HTTP, Queue and scheduled cleanup entrypoints.
 * Strict TypeScript source with legacy JavaScript compatibility.
 */
import { jsonResponse } from "./utils.ts";
import { processBrainQueueMessage } from "./queue.ts";
import type { BrainQueueBatch, BrainQueueEnvironment } from "./queue.ts";
import { createMemoryCleanupModule } from "./modules/memory.ts";
import type { ModuleStatusEnvironment } from "./modules/status.ts";
import { purgeExpiredViewerLanguageState } from "./viewer-language-state.ts";

export type BrainWorkerEnvironment = BrainQueueEnvironment & ModuleStatusEnvironment & Pick<GenerationEnvironment, "MICHANBOT_CONFIG">;

export interface BrainWorkerCore {
  fetch(request: Request, env: BrainWorkerEnvironment): Promise<Response>;
  queue(batch: BrainQueueBatch, env: BrainWorkerEnvironment, ctx?: unknown): Promise<void>;
  scheduled(controller: unknown, env: BrainWorkerEnvironment, ctx?: unknown): Promise<void>;
}

const workerCore: BrainWorkerCore = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      try {
        // Configuration readiness check only: validates required bindings and vars without
        // reading KV/D1, leaking missing setting names, or proving live Gemini/Twitch connectivity.
        assertLegacyTwitchQueueEnvironment(env);
        return jsonResponse({
          status: "online",
          service: "michanbot-brain",
          readiness: "configuration"
        }, 200);
      } catch {
        return jsonResponse({
          status: "unavailable",
          service: "michanbot-brain",
          readiness: "configuration"
        }, 503);
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  },

  async queue(batch, env, _ctx) {
    for (const message of batch.messages) {
      await processBrainQueueMessage(message, env);
    }
  },

  async scheduled(_controller, env, _ctx) {
    assertBrainEnvironment(env);
    const cleanup = createMemoryCleanupModule(env);
    await cleanup.run();

    const adaptationEnabled = readLanguageAdaptationConfig(env).enabled;
    if (
      (cleanup.name === "d1" || adaptationEnabled) &&
      env.CHAT_MEMORY_DB &&
      typeof env.CHAT_MEMORY_DB.prepare === "function"
    ) {
      await purgeExpiredViewerLanguageState(env.CHAT_MEMORY_DB);
    }
  }
};

export default workerCore;
