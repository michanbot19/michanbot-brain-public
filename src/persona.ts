import type { GenerationEnvironment } from "./generation-types.ts";
import { ConfigurationError } from "./environment.ts";

/**
 * Platform-agnostic character instructions.
 * The deprecated gemini:instructions key is intentionally NOT a fallback:
 * it contains Twitch-only assumptions and must not leak to Discord.
 */
export const CORE_PERSONA_KEY = "gemini:persona:core";

export async function readPersonaKey(env: Pick<GenerationEnvironment, "MICHANBOT_CONFIG">, key: string): Promise<string> {
  const value = await env.MICHANBOT_CONFIG.get(key);
  if (typeof value !== "string" || !value.trim()) {
    throw new ConfigurationError([{
      name: `MICHANBOT_CONFIG:${key}`,
      instruction: `Set KV key "${key}" in the MICHANBOT_CONFIG namespace using npx wrangler kv key put "${key}" --binding=MICHANBOT_CONFIG --path=./core-persona.txt --remote. See docs/CONFIGURATION.md. No default or legacy personality fallback exists.`
    }]);
  }
  return value.trim();
}

export function validateAdapterInstructions(value: unknown): string | undefined {
  if (value === undefined) return undefined; // Legacy RPC callers explicitly use core-only mode.
  if (typeof value !== "string" || !value.trim() || value.length > 12000) {
    throw new Error("Invalid trusted platformInstructions. Set a non-empty platform instruction string (max 12000 characters) in the calling adapter's private configuration; see docs/CONFIGURATION.md.");
  }
  return value.trim();
}

export function composePersona(core: string, platformInstructions?: string): string {
  // Platform instructions are trusted adapter configuration, never viewer chat.
  return platformInstructions ? `${core}\n\nPLATFORM-SPECIFIC INSTRUCTIONS (TRUSTED ADAPTER):\n${platformInstructions}` : core;
}

export async function getCorePersona(env: Pick<GenerationEnvironment, "MICHANBOT_CONFIG">): Promise<string> {
  return readPersonaKey(env, CORE_PERSONA_KEY);
}

/** Temporary Queue bridge until Twitch's adapter owns queue orchestration. */
export async function getLegacyTwitchPersona(
  env: Pick<GenerationEnvironment, "MICHANBOT_CONFIG">,
  trustedInstructions: string
): Promise<string> {
  const platform = validateAdapterInstructions(trustedInstructions);
  if (!platform) {
    throw new Error("Twitch adapter returned no platform instructions. Configure the instructions key in TWITCH_CONFIG (docs/CONFIGURATION.md).");
  }
  return composePersona(await getCorePersona(env), platform);
}
