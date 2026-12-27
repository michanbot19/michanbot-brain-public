import type { BrainWorkerEnvironment } from "./worker-core.ts";
import type { BrainQueueBatch } from "./queue.ts";
import type { GenerationEnvironment, GeneratedText } from "./generation-types.ts";
import type { GenericTextInput } from "./generic-generation.ts";
import type { ContextualInput, ContextualContinuation, ContextualResponse } from "./contextual-generation.ts";

type BrainBindings = BrainWorkerEnvironment & GenerationEnvironment;


import { WorkerEntrypoint } from "cloudflare:workers";

import ExistingBrain from "./worker-core.ts";
import { startContextualReply, finishContextualReply } from "./contextual-generation.ts";

import {
  generateGenericText
} from "./generic-generation.ts";
import {
  getBrainHealthDiagnostics,
  diagnoseTwitchReply,
  type BrainHealthDiagnostics,
  type BrainTwitchReplyDiagnostic
} from "./debug.ts";
import {
  processTwitchMessage,
  finalizeTwitchDelivery,
  type TwitchMessageRpcInput,
  type TwitchMessageRpcResult,
  type FinalizeTwitchDeliveryInput
} from "./twitch-rpc.ts";

// ============================================================
// SHARED BRAIN ENTRYPOINT
//
// Preserves:
// - Existing HTTP readiness route
// - Daily D1 memory cleanup
// - Legacy Queue consumer (kept for rolling production cutover)
//
// Private RPCs:
// - processTwitchMessage() / finalizeTwitchDelivery() (one-way Twitch orchestration)
// - startContextualReply() / finishContextualReply() (Discord contextual turns)
// - generateText() (platform-neutral text generation)
// - getHealthDiagnostics() / diagnoseTwitchReply() (/admin Debug UI)
//
// No Twitch reminder or scheduling knowledge.
// ============================================================

export default class MiChanBotBrain
  extends WorkerEntrypoint<BrainBindings> {

  async fetch(request: Request): Promise<Response> {
    return ExistingBrain.fetch(
      request,
      this.env
    );
  }

  async queue(batch: BrainQueueBatch): Promise<void> {
    return ExistingBrain.queue(
      batch,
      this.env,
      this.ctx
    );
  }

  async scheduled(controller: unknown): Promise<void> {
    if (
      typeof ExistingBrain.scheduled === "function"
    ) {
      return ExistingBrain.scheduled(
        controller,
        this.env,
        this.ctx
      );
    }
  }

  // One-way Twitch adapter orchestration RPCs (Twitch owns Queue production & consumption).
  async processTwitchMessage(input: TwitchMessageRpcInput): Promise<TwitchMessageRpcResult> {
    return processTwitchMessage(input, this.env);
  }

  async finalizeTwitchDelivery(input: FinalizeTwitchDeliveryInput): Promise<{ readonly ok: boolean }> {
    return finalizeTwitchDelivery(input, this.env);
  }

  // Additive opt-in RPCs; existing Twitch handlers and generateText are unchanged.
  async startContextualReply(input: ContextualInput): Promise<ContextualResponse> {
    return startContextualReply(input, this.env);
  }

  async finishContextualReply(input: ContextualContinuation): Promise<ContextualResponse> {
    return finishContextualReply(input, this.env);
  }

  // Private RPC accessible to Workers with
  // an explicit service binding to Brain.
  //
  // No public HTTP generation endpoint.
  async generateText(input: GenericTextInput): Promise<GeneratedText> {
    return generateGenericText(
      input,
      this.env
    );
  }

  /** Private read-only health check RPC for the /admin Debug UI. */
  async getHealthDiagnostics(): Promise<BrainHealthDiagnostics> {
    return getBrainHealthDiagnostics(this.env);
  }

  /** Private full end-to-end Twitch reply diagnostic RPC for the /admin Debug UI. */
  async diagnoseTwitchReply(input: unknown): Promise<BrainTwitchReplyDiagnostic> {
    return diagnoseTwitchReply(input, this.env);
  }
}
