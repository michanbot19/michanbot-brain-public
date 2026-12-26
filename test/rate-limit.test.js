import test from "node:test";
import assert from "node:assert/strict";
import { processQueuedMessage } from "../src/queue.ts";
import { generateGenericText } from "../src/generic-generation.ts";
import { startContextualReply } from "../src/contextual-generation.ts";
import { configuredEnv } from "./helpers/config.js";

function makeQueueJob(text = "@example_bot hello", userId = "viewer-1", channelId = "100000001") {
  const actions = [];
  return {
    actions,
    attempts: 1,
    body: {
      version: 1,
      message: {
        platform: "twitch",
        channelId,
        userId,
        username: "viewer",
        text,
        messageId: "msg-rate-test",
        context: []
      }
    },
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

test("per-user rate limit acknowledges and drops Twitch mention spam without calling Gemini or draining channel limit", async () => {
  const userKeys = [];
  const channelKeys = [];
  let delivered = 0;
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async () => {
    geminiCalls++;
    throw new Error("Gemini must not be called when user is rate limited");
  };

  try {
    const env = configuredEnv({
      MODULE_MEMORY: "disabled",
      USER_RATE_LIMITER: {
        async limit({ key }) {
          userKeys.push(key);
          return { success: false };
        }
      },
      CHANNEL_RATE_LIMITER: {
        async limit({ key }) {
          channelKeys.push(key);
          return { success: true };
        }
      },
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async deliverReply() { delivered++; return { delivered: true }; }
      }
    });

    const job = makeQueueJob();
    await processQueuedMessage(job, env);

    assert.deepEqual(userKeys, ["twitch:100000001:viewer-1"]);
    assert.deepEqual(channelKeys, [], "channel rate limiter must not be decremented when user limit rejects first");
    assert.equal(geminiCalls, 0);
    assert.equal(delivered, 0);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("per-channel rate limit acknowledges and drops Twitch mention burst without calling Gemini", async () => {
  const userKeys = [];
  const channelKeys = [];
  let delivered = 0;
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async () => {
    geminiCalls++;
    throw new Error("Gemini must not be called when channel is rate limited");
  };

  try {
    const env = configuredEnv({
      MODULE_MEMORY: "disabled",
      USER_RATE_LIMITER: {
        async limit({ key }) {
          userKeys.push(key);
          return { success: true };
        }
      },
      CHANNEL_RATE_LIMITER: {
        async limit({ key }) {
          channelKeys.push(key);
          return { success: false };
        }
      },
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async deliverReply() { delivered++; return { delivered: true }; }
      }
    });

    const job = makeQueueJob();
    await processQueuedMessage(job, env);

    assert.deepEqual(userKeys, ["twitch:100000001:viewer-1"]);
    assert.deepEqual(channelKeys, ["twitch:100000001"]);
    assert.equal(geminiCalls, 0);
    assert.equal(delivered, 0);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ordinary non-mention chat does not consume user or channel generation rate limits", async () => {
  let limitCalls = 0;
  const env = configuredEnv({
    MODULE_MEMORY: "disabled",
    USER_RATE_LIMITER: { async limit() { limitCalls++; return { success: true }; } },
    CHANNEL_RATE_LIMITER: { async limit() { limitCalls++; return { success: true }; } }
  });

  const job = makeQueueJob("just chatting without tagging the bot");
  await processQueuedMessage(job, env);

  assert.equal(limitCalls, 0);
  assert.deepEqual(job.actions, [["ack"]]);
});

test("generateGenericText and startContextualReply enforce per-user and per-channel rate limits before KV or Gemini calls", async () => {
  let kvCalls = 0;
  const limitedEnv = configuredEnv({
    MICHANBOT_CONFIG: { async get() { kvCalls++; return "persona"; }, async put() {} },
    USER_RATE_LIMITER: { async limit() { return { success: false }; } }
  });

  await assert.rejects(
    () => generateGenericText({
      prompt: "Hello",
      language: "English",
      platform: "discord",
      channelId: "chan-1",
      userId: "user-1"
    }, limitedEnv),
    error => error.name === "GeminiError" && error.status === 429 && /rate limit exceeded \(user\)/i.test(error.message)
  );

  await assert.rejects(
    () => startContextualReply({
      prompt: "Hello",
      language: "English",
      platform: "discord",
      channelId: "chan-1",
      userId: "user-1"
    }, limitedEnv, async () => { throw new Error("must not call Gemini"); }),
    error => error.name === "GeminiError" && error.status === 429 && /rate limit exceeded \(user\)/i.test(error.message)
  );

  assert.equal(kvCalls, 0, "persona KV must not be read when rate limited");
});

test("queue retry attempts (attempts > 1) do not double-charge user or channel rate limiters", async () => {
  let limitCalls = 0;
  let delivered = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    candidates: [{ content: { parts: [{ text: "Recovered after retry!" }] }, finishReason: "STOP" }]
  });

  try {
    const env = configuredEnv({
      MODULE_MEMORY: "disabled",
      USER_RATE_LIMITER: { async limit() { limitCalls++; return { success: false }; } },
      CHANNEL_RATE_LIMITER: { async limit() { limitCalls++; return { success: false }; } },
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async deliverReply() { delivered++; return { delivered: true }; }
      }
    });

    const job = makeQueueJob();
    job.attempts = 2;
    await processQueuedMessage(job, env);

    assert.equal(limitCalls, 0, "retry attempt must not re-charge rate limiters");
    assert.equal(delivered, 1);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy RPC calls without channelId or userId do not hit a shared global channel rate limit", async () => {
  let channelLimitCalls = 0;
  const env = configuredEnv({
    CHANNEL_RATE_LIMITER: { async limit() { channelLimitCalls++; return { success: false }; } }
  });

  const result = await startContextualReply({
    prompt: "Hello from Discord without channelId",
    language: "English"
  }, env, async () => Response.json({
    candidates: [{ content: { parts: [{ text: "Hi there!" }] } }]
  }));

  assert.equal(result.text, "Hi there!");
  assert.equal(channelLimitCalls, 0);
});
