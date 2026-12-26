import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG as typedConfig } from "../src/config.ts";
import { getModelCandidates } from "../src/quota.ts";


test("Brain runtime defaults are preserved during config migration", () => {
  assert.deepEqual(typedConfig, {
    maxReplyLength: 250,
    requestTimeoutMs: 30000,
    maxAttempts: 2,
    rateLimitPauseSeconds: 60,
    dailyQuotaPauseSeconds: 86400,
    memoryWindowMs: 300000,
    memoryMaxMessages: 20,
    memoryMaxTextLength: 500,
    retentionMs: 86400000
  });
});

test("Gemini models are required rather than silently falling back", () => {
  assert.throws(() => getModelCandidates({}), /GEMINI_MODEL.*wrangler.jsonc/);
  assert.throws(() => getModelCandidates({ GEMINI_MODEL: "primary" }), /GEMINI_FALLBACK_MODEL.*wrangler.jsonc/);
  assert.deepEqual(getModelCandidates({ GEMINI_MODEL: "primary", GEMINI_FALLBACK_MODEL: "backup" }), ["primary", "backup"]);
});
