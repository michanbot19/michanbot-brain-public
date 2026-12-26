import { readModuleSelection } from "../environment.ts";
import { selectModule } from "./registry.ts";
import { generateReply } from "../gemini.ts";

/**
 * Required Twitch reply generation interface. Memory is supplied by the
 * orchestrator and may be empty; generation never accesses memory directly.
 * Gemini's existing request/retry/quota logic stays in gemini.ts.
 */
export interface ReplyContextMessage {
  readonly username: string;
  readonly text: string;
}

export interface TwitchReplyInput {
  readonly platform: "twitch";
  readonly channelId: string;
  readonly userId: string;
  readonly username: string;
  readonly messageId: string;
  readonly text: string;
  readonly context: readonly ReplyContextMessage[];
  readonly [field: string]: unknown;
}

export interface GeneratedReply {
  readonly text: string;
  readonly model: string;
}

export interface ReplyGenerator {
  generate(input: TwitchReplyInput): Promise<GeneratedReply>;
}

export interface ReplyEnvironment {
  readonly MODULE_TWITCH_REPLY?: string;
  readonly [binding: string]: unknown;
}

export type GenerateReplyHandler =
  (input: TwitchReplyInput, env: any) => Promise<GeneratedReply>;

/**
 * Allowlisted, statically bundled implementations. No arbitrary code loading.
 * Required reply generation cannot be disabled; unknown selections fail.
 */
export function createTwitchReplyModule(
  env: ReplyEnvironment,
  generator: GenerateReplyHandler = async (input, env) => {
    const result = await generateReply(input, env);
    if (typeof result?.text !== "string" || !result.text.trim()) {
      throw new Error("Reply generator returned no text");
    }
    if (typeof result.model !== "string" || !result.model) {
      throw new Error("Reply generator returned no model");
    }
    return { text: result.text, model: result.model };
  }
): ReplyGenerator {
  const implementations: Record<string, ReplyGenerator> = {
    gemini: {
      generate(input) {
        return generator(input, env);
      }
    }
  };
  const selection = readModuleSelection(env, "MODULE_TWITCH_REPLY");
  return selectModule(selection, implementations, "Unknown or disabled required Twitch reply module");
}
