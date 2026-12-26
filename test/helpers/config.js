/** Fake complete Worker configuration for tests; no real secrets or network calls. */
export function configuredEnv(overrides = {}) {
  return {
    BOT_LOGIN: "example_bot",
    GEMINI_MODEL: "test-primary",
    GEMINI_FALLBACK_MODEL: "test-fallback",
    GEMINI_API_KEY: "test-api-key",
    MODULE_MEMORY: "d1",
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv",
    CHAT_MEMORY_DB: { prepare() { throw new Error("D1 test stub should not be called"); } },
    MICHANBOT_CONFIG: {
      async get(key) { return key === "gemini:persona:core" ? "test personality" : null; },
      async put() {}
    },
    MICHANBOT_TWITCH: { async deliverReply() { return { delivered: true }; }, async getBrainInstructions() { return "Twitch chat rules"; } },
    USER_RATE_LIMITER: { async limit() { return { success: true }; } },
    CHANNEL_RATE_LIMITER: { async limit() { return { success: true }; } },
    ...overrides
  };
}

