import test from "node:test";
import assert from "node:assert/strict";
import {
  ConfigurationError, assertBrainEnvironment, assertGenerationEnvironment,
  assertLegacyTwitchQueueEnvironment, readRequiredEnv, readModuleSelection
} from "../src/environment.ts";
import { getCorePersona } from "../src/persona.ts";
import { configuredEnv } from "./helpers/config.js";
import worker from "../src/worker-core.ts";
import { processQueuedMessage } from "../src/queue.ts";
import { generateGenericText } from "../src/generic-generation.ts";

test("complete, explicit environment passes without contacting providers", () => {
  assert.doesNotThrow(() => assertBrainEnvironment(configuredEnv()));
  assert.doesNotThrow(() => assertGenerationEnvironment(configuredEnv()));
});

test("missing, blank and malformed required values fail with update instructions", () => {
  assert.throws(() => readRequiredEnv({}, "GEMINI_MODEL"), /GEMINI_MODEL.*wrangler.jsonc/);
  assert.throws(() => readRequiredEnv({ GEMINI_API_KEY: "  " }, "GEMINI_API_KEY"), /wrangler secret put GEMINI_API_KEY/);
  assert.throws(() => readModuleSelection({}, "MODULE_MEMORY"), /MODULE_MEMORY.*wrangler.jsonc/);
  assert.throws(() => readModuleSelection({ MODULE_MEMORY: "unknown" }, "MODULE_MEMORY"), /d1, disabled/);
});

test("full validation collects all missing required settings and binding instructions", () => {
  let caught;
  try { assertBrainEnvironment({ USER_RATE_LIMITER: {}, CHANNEL_RATE_LIMITER: {} }); } catch (error) { caught = error; }
  assert.ok(caught instanceof ConfigurationError);
  const names = caught.issues.map(issue => issue.name);
  for (const name of [
    "BOT_LOGIN",
    "GEMINI_MODEL", "GEMINI_FALLBACK_MODEL", "GEMINI_API_KEY",
    "MODULE_MEMORY", "MODULE_QUOTA",
    "MICHANBOT_CONFIG", "CHAT_MEMORY_DB",
    "USER_RATE_LIMITER", "CHANNEL_RATE_LIMITER"
  ]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(!names.includes("MICHANBOT_TOKENS"));
  assert.ok(caught.issues.every(issue => issue.instruction.includes("wrangler") || issue.instruction.includes("docs/CONFIGURATION.md")));

  // Absent rate limiters degrade gracefully without blocking Brain or Discord
  assert.doesNotThrow(() => assertBrainEnvironment(configuredEnv({
    USER_RATE_LIMITER: undefined,
    CHANNEL_RATE_LIMITER: undefined
  })));
});

test("public GET / returns minimal status without reading KV or leaking configuration names", async () => {
  let kvReads = 0;
  const misconfigured = configuredEnv({
    GEMINI_API_KEY: undefined,
    MODULE_QUOTA: "invalid",
    MICHANBOT_CONFIG: { async get() { kvReads++; return "persona"; }, async put() {} }
  });
  const badResponse = await worker.fetch(new Request("https://brain.test/"), misconfigured);
  assert.equal(badResponse.status, 503);
  assert.deepEqual(await badResponse.json(), {
    status: "unavailable",
    service: "michanbot-brain",
    readiness: "configuration"
  });
  assert.equal(kvReads, 0);

  const okResponse = await worker.fetch(new Request("https://brain.test/"), configuredEnv({
    MICHANBOT_CONFIG: { async get() { kvReads++; return "persona"; }, async put() {} }
  }));
  assert.equal(okResponse.status, 200);
  assert.deepEqual(await okResponse.json(), {
    status: "online",
    service: "michanbot-brain",
    readiness: "configuration"
  });
  assert.equal(kvReads, 0);
});

test("removed /manage-memory and /admin/status routes return 404", async () => {
  for (const path of ["/manage-memory", "/admin/status"]) {
    const response = await worker.fetch(new Request(`https://brain.test${path}`), configuredEnv());
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Not found" });
  }
});

test("a required setting missing on an eligible Twitch message schedules retry rather than acknowledgement or delivery", async () => {
  const actions = [];
  let delivered = 0;
  const env = configuredEnv({
    GEMINI_API_KEY: undefined,
    MICHANBOT_TWITCH: { async deliverReply() { delivered++; return { delivered: true }; } }
  });
  const job = {
    body: { version: 1, message: {
      platform: "twitch", channelId: "100000001", userId: "999",
      username: "viewer", messageId: "missing-config", text: "@example_bot hello"
    } },
    attempts: 1,
    ack() { actions.push("ack"); },
    retry(options) { actions.push(["retry", options]); }
  };
  await processQueuedMessage(job, env);
  assert.deepEqual(actions, [["retry", { delaySeconds: 30 }]]);
  assert.equal(delivered, 0);
});

test("missing personality KV key supplies a configuration repair instruction", async () => {
  const env = configuredEnv({
    MICHANBOT_CONFIG: { async get() { return null; }, async put() {} }
  });
  await assert.rejects(
    generateGenericText({ prompt: "Hello", language: "English" }, env),
    /gemini:persona:core.*docs\/CONFIGURATION.md/
  );
});

test("transitional Twitch queue validation fails closed when getBrainInstructions RPC is missing", async () => {
  const env = configuredEnv({
    MICHANBOT_TWITCH: { async deliverReply() { return { delivered: true }; } }
  });
  assert.throws(
    () => assertLegacyTwitchQueueEnvironment(env),
    /MICHANBOT_TWITCH.*services/
  );
  const response = await worker.fetch(new Request("https://brain.test/"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    status: "unavailable",
    service: "michanbot-brain",
    readiness: "configuration"
  });
});

test("getCorePersona checks actual required personality KV content and never falls back to legacy key", async () => {
  const keys = [];
  const env = configuredEnv({
    MICHANBOT_CONFIG: {
      async get(key) {
        keys.push(key);
        return key === "gemini:instructions" ? "old twitch-only personality" : null;
      },
      async put() {}
    }
  });
  await assert.rejects(
    () => getCorePersona(env),
    error => {
      assert.ok(error instanceof ConfigurationError);
      const persona = error.issues.find(issue => issue.name === "MICHANBOT_CONFIG:gemini:persona:core");
      assert.ok(persona);
      assert.match(persona.instruction, /wrangler kv key put/);
      assert.match(persona.instruction, /--remote/);
      return true;
    }
  );
  assert.deepEqual(keys, ["gemini:persona:core"]);
});

test("a missing core persona retries Twitch Queue without Gemini or delivery and logs a repair hint", async () => {
  const calls = [];
  const logs = [];
  const env = configuredEnv({
    MODULE_MEMORY: "disabled",
    MICHANBOT_CONFIG: { async get() { return null; }, async put() {} },
    MICHANBOT_TWITCH: {
      async getBrainInstructions() { return "Twitch chat rules"; },
      async deliverReply() { calls.push("delivered"); return { delivered: true }; }
    }
  });
  const job = {
    attempts: 1,
    body: { version: 1, message: {
      platform: "twitch", channelId: "test-channel", userId: "test-viewer",
      username: "viewer", messageId: "no-persona", text: "@example_bot hello"
    } },
    ack() { calls.push("ack"); },
    retry(options) { calls.push(["retry", options]); }
  };
  const previous = console.error;
  console.error = line => { logs.push(line); };
  try {
    await processQueuedMessage(job, env);
  } finally {
    console.error = previous;
  }
  assert.deepEqual(calls, [["retry", { delaySeconds: 30 }]]);
  assert.ok(logs.some(line => line.includes("MICHANBOT_CONFIG:gemini:persona:core") && line.includes("wrangler kv key put")));
});
