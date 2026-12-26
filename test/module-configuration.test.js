import { configuredEnv } from "./helpers/config.js";
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker-core.ts";
import { describeModuleConfiguration } from "../src/modules/status.ts";
import { createMemoryModule, createMemoryCleanupModule } from "../src/modules/memory.ts";
import { processQueuedMessage } from "../src/queue.ts";

const validMessage = {
  version: 1,
  message: {
    platform: "twitch", channelId: "100000001", userId: "123",
    username: "viewer", text: "@example_bot hello",
    messageId: "config-test-1", context: []
  }
};

function makeJob() {
  const actions = [];
  return {
    body: validMessage,
    attempts: 1,
    actions,
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

test("describeModuleConfiguration reports configured module values and GET / returns canonical status", async () => {
  const env = configuredEnv({
    MODULE_MEMORY: "disabled",
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv"
  });
  const response = await worker.fetch(new Request("https://example.com/"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "online",
    service: "michanbot-brain",
    readiness: "configuration"
  });

  const moduleConfiguration = describeModuleConfiguration(env);
  assert.equal(moduleConfiguration.configurationValid, true);
  assert.equal(moduleConfiguration.modules.memory.configured, "disabled");
  assert.equal(moduleConfiguration.modules.memoryCleanup.configured, "d1");
  assert.equal(moduleConfiguration.retentionWarning, false);
});

test("GET / fails closed without leaking setting names when module selections are invalid", async () => {
  const env = configuredEnv({
    MODULE_MEMORY: "typo", MODULE_TWITCH_REPLY: "disabled"
  });
  const response = await worker.fetch(new Request("https://example.com/"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    status: "unavailable",
    service: "michanbot-brain",
    readiness: "configuration"
  });
  const moduleConfiguration = describeModuleConfiguration(env);
  assert.equal(moduleConfiguration.configurationValid, false);
});

test("health warns about disabled retention with memory writes enabled", () => {
  const data = describeModuleConfiguration({
    MODULE_MEMORY: "d1", MODULE_MEMORY_CLEANUP: "disabled"
  });
  assert.equal(data.retentionWarning, true);
});

test("cleanup-only misconfiguration does not break the chat memory selection", async () => {
  const env = { MODULE_MEMORY: "disabled", MODULE_MEMORY_CLEANUP: "unknown" };
  const memory = createMemoryModule(env);
  assert.deepEqual(await memory.load(validMessage.message), []);
  assert.throws(() => createMemoryCleanupModule(env), /MODULE_MEMORY_CLEANUP/);
});

test("invalid memory config causes structured queue retry without sending a reply", async () => {
  const job = makeJob();
  let called = 0;
  await processQueuedMessage(job, configuredEnv({
    MODULE_MEMORY: "bad-provider",
    MICHANBOT_CONFIG: { async get() { called++; return null; }, async put() {} },
    MICHANBOT_TWITCH: { async deliverReply() { called++; } }
  }));
  assert.equal(called, 0);
  assert.deepEqual(job.actions, [["retry", { delaySeconds: 30 }]]);
});

test("invalid cleanup config fails closed instead of silently processing chat", async () => {
  const job = makeJob();
  job.body = { version: 1, message: {
    ...validMessage.message, text: "hello everyone"
  }};
  let delivered = 0;
  await processQueuedMessage(job, configuredEnv({
    MODULE_MEMORY: "disabled",
    MODULE_MEMORY_CLEANUP: "invalid",
    MICHANBOT_TWITCH: { async deliverReply() { delivered++; } }
  }));
  assert.equal(delivered, 0);
  assert.deepEqual(job.actions, [["retry", { delaySeconds: 30 }]]);
});
