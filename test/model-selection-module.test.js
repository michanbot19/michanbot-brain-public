import test from "node:test";
import assert from "node:assert/strict";
import { createModelSelectionModule } from "../src/modules/model-selection.ts";

test("default selection retains primary/fallback order and original pause lookups", async () => {
  const env = { MODULE_MODEL_SELECTION: "gemini-quota", MODULE_QUOTA: "gemini-kv", GEMINI_MODEL: "primary", GEMINI_FALLBACK_MODEL: "fallback",
    MICHANBOT_CONFIG: { get: async () => null } };
  const selector = createModelSelectionModule(env);
  assert.deepEqual(selector.candidates(), ["primary", "fallback"]);
  assert.equal(await selector.getPause("primary"), null);
});

test("injected implementation receives original env and model unchanged", async () => {
  const env = { MODULE_MODEL_SELECTION: "gemini-quota" };
  const calls = [];
  const module = createModelSelectionModule(env, {
    candidates(receivedEnv) {
      calls.push(["candidates", receivedEnv]);
      return ["first", "second"];
    },
    async getPause(receivedEnv, model) {
      calls.push(["pause", receivedEnv, model]);
      return { reason: "rate", resumeAt: 1234 };
    }
  });
  assert.deepEqual(module.candidates(), ["first", "second"]);
  assert.deepEqual(await module.getPause("first"), {
    reason: "rate", resumeAt: 1234
  });
  assert.deepEqual(calls, [["candidates", env], ["pause", env, "first"]]);
});

test("unknown and disabled selection fails rather than silently changing models", () => {
  for (const value of ["disabled", "", "unknown"]) {
    assert.throws(
      () => createModelSelectionModule({ MODULE_MODEL_SELECTION: value }),
      /MODULE_MODEL_SELECTION/
    );
  }
});

test("KV pause lookup errors are propagated rather than treated as unpaused", async () => {
  const module = createModelSelectionModule({ MODULE_MODEL_SELECTION: "gemini-quota" }, {
    candidates: () => ["model"],
    async getPause() { throw new Error("KV unavailable"); }
  });
  await assert.rejects(module.getPause("model"), /KV unavailable/);
});
