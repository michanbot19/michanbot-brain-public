import test from "node:test";
import assert from "node:assert/strict";
import { processQueuedMessage } from "../src/queue.ts";

function makeJob(text = "@example_bot hello") {
  const actions = [];
  return {
    actions,
    attempts: 1,
    body: {
      version: 1,
      message: {
        platform: "twitch",
        channelId: "100000001",
        userId: "123",
        username: "viewer",
        text,
        messageId: "test-message-1",
        context: []
      }
    },
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

function makeEnv({ memory = "d1", memoryError = false, configError = false, duplicateDelivery = false } = {}) {
  const delivered = [];
  let dbCalls = 0;
  const dbSql = [];
  const env = {
    BOT_LOGIN: "example_bot",
    MODULE_MEMORY: memory,
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv",
    GEMINI_MODEL: "test-primary",
    GEMINI_FALLBACK_MODEL: "test-fallback",
    GEMINI_API_KEY: "test-key",
    BRAIN_CONFIG: {
      async get(key) {
        if (configError) throw new Error("KV unavailable");
        return key === "gemini:persona:core" ? "ExampleBot is cheerful and friendly." : null;
      },
      async put() {}
    },
    CHAT_MEMORY_DB: {
      prepare(sql) {
        dbCalls++;
        dbSql.push(sql);
        if (memoryError) throw new Error("D1 unavailable");
        return {
          bind() {
            return {
              async run() { return { meta: { changes: 1 } }; },
              async all() { return { results: [] }; }
            };
          }
        };
      }
    },
    TWITCH_SERVICE: {
      async getBrainInstructions() { return "Use Twitch chat style and do not assume stream status."; },
      async deliverReply(payload) {
        delivered.push(payload);
        return { delivered: true, duplicate: duplicateDelivery };
      }
    },
    USER_RATE_LIMITER: { async limit() { return { success: true }; } },
    CHANNEL_RATE_LIMITER: { async limit() { return { success: true }; } }
  };
  return {
    env,
    delivered,
    getDbCalls: () => dbCalls,
    getDataDbSql: () => dbSql.filter(sql => !/^\s*CREATE\s+(?:TABLE|INDEX)\b/i.test(sql))
  };
}

function mockGemini(callback) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (callback) return callback(url, options);
    return Response.json({
      candidates: [{ content: { parts: [{ text: "Hello! ✨" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 }
    });
  };
  return {
    requests,
    restore() { globalThis.fetch = original; }
  };
}

test("memory D1 save and load errors do not prevent exactly one generated reply", async () => {
  const { env, delivered, getDbCalls } = makeEnv({ memoryError: true });
  const job = makeJob();
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(getDbCalls(), 2, "both optional memory calls attempted");
    assert.equal(mock.requests.length, 1, "Gemini called once");
    assert.equal(delivered.length, 1, "Twitch called once");
    assert.equal(delivered[0].text, "Hello! ✨");
    assert.deepEqual(job.actions, [["ack"]], "queue acknowledged rather than retried");
  } finally {
    mock.restore();
  }
});

test("disabled memory avoids D1 calls and still sends a reply", async () => {
  const { env, delivered, getDbCalls } = makeEnv({ memory: "disabled" });
  const job = makeJob();
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(getDbCalls(), 0);
    assert.equal(mock.requests.length, 1);
    assert.equal(delivered.length, 1);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    mock.restore();
  }
});

test("ordinary chat is retained but never triggers generation or delivery", async () => {
  const { env, delivered, getDataDbSql } = makeEnv();
  const job = makeJob("hello everyone");
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    const dataQueries = getDataDbSql();
    assert.equal(dataQueries.length, 1, "ordinary chat saved for context");
    assert.match(dataQueries[0], /INSERT OR IGNORE INTO chat_messages/);
    assert.equal(mock.requests.length, 0);
    assert.equal(delivered.length, 0);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    mock.restore();
  }
});

test("Twitch duplicate delivery marker is acknowledged cleanly", async () => {
  const { env, delivered } = makeEnv({ duplicateDelivery: true });
  const job = makeJob();
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(mock.requests.length, 1);
    assert.equal(delivered.length, 1);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    mock.restore();
  }
});

test("KV config failure schedules retry rather than dropping the message", async () => {
  const { env, delivered } = makeEnv({ configError: true, memory: "disabled" });
  const job = makeJob();
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(mock.requests.length, 0);
    assert.equal(delivered.length, 0);
    assert.deepEqual(job.actions, [["retry", { delaySeconds: 30 }]]);
  } finally {
    mock.restore();
  }
});

test("failed Gemini request does not send a reply and retries through queue", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const job = makeJob();
  // Both model requests fail with a non-quota temporary error; preserve retry.
  const mock = mockGemini(async () =>
    new Response("service unavailable", { status: 503 })
  );
  try {
    await processQueuedMessage(job, env);
    assert.equal(delivered.length, 0);
    assert.equal(job.actions[0][0], "retry");
    assert.equal(job.actions[0][1].delaySeconds, 30);
  } finally {
    mock.restore();
  }
});

test("Brain-owned core persona longer than the adapter instruction cap still generates a reply", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const longPersona = "ExampleBot is cheerful and friendly. ".repeat(500); // ~17000 chars
  assert.ok(longPersona.length > 12000);
  env.BRAIN_CONFIG = {
    async get(key) { return key === "gemini:persona:core" ? longPersona : null; },
    async put() {}
  };
  const job = makeJob();
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(mock.requests.length, 1);
    assert.equal(delivered.length, 1);
    assert.deepEqual(job.actions, [["ack"]]);
  } finally {
    mock.restore();
  }
});

test("context authorization failures log the policy reason and are dropped instead of retried", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  env.TWITCH_SERVICE = {
    ...env.TWITCH_SERVICE,
    async getContextEntries() {
      return [{
        version: 1,
        source: "twitch",
        type: "platform_instructions",
        mechanism: "on_demand",
        content: "x".repeat(12001)
      }];
    }
  };
  const job = makeJob();
  const mock = mockGemini();
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(" ")); };
  try {
    await processQueuedMessage(job, env);
  } finally {
    console.error = originalError;
    mock.restore();
  }
  assert.equal(mock.requests.length, 0);
  assert.equal(delivered.length, 0);
  assert.deepEqual(job.actions, [["ack"]]);
  const entries = logged.map(line => JSON.parse(line));
  const failed = entries.find(e => e.event === "processing_failed");
  assert.equal(failed.reason, "ContextAuthorizationError");
  assert.match(failed.detail, /Invalid trusted platformInstructions from "twitch" \(content length 12001 exceeds max 12000\)/);
  assert.equal(typeof failed.totalDurationMs, "number");
  const providerFailure = entries.find(
    e => e.event === "context_provider_failed" && e.provider === "twitch.getContextEntries"
  );
  assert.ok(providerFailure, "logs which provider boundary rejected the entries");
  assert.equal(providerFailure.messageId, "test-message-1");
  assert.equal(providerFailure.entries, "platform_instructions:12001");
  assert.ok(entries.some(e => e.event === "message_dropped" && e.reason === "context_authorization_failed"));
  assert.ok(!logged.join("\n").includes("xxxxxxxx"), "context content is never logged");
});

test("successful Twitch replies log a content-free context_assembled summary", async () => {
  const { env } = makeEnv({ memory: "disabled" });
  const job = makeJob();
  const mock = mockGemini();
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.map(String).join(" ")); };
  try {
    await processQueuedMessage(job, env);
  } finally {
    console.log = originalLog;
    mock.restore();
  }
  const entries = logged.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const assembled = entries.find(e => e.event === "context_assembled");
  assert.ok(assembled);
  assert.equal(assembled.messageId, "test-message-1");
  assert.equal(assembled.rpcMethod, "getBrainInstructions");
  assert.equal(assembled.corePersonaLength, "ExampleBot is cheerful and friendly.".length);
  assert.equal(assembled.twitchInstructionsLength, "Use Twitch chat style and do not assume stream status.".length);
  assert.ok(!logged.join("\n").includes("ExampleBot is cheerful"), "persona content is never logged");
  const completed = entries.find(e => e.event === "delivery_completed");
  assert.equal(typeof completed.totalDurationMs, "number");
});

test("Gemini sees trusted Twitch broadcaster identity in ordinary chat without assuming live status", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const job = makeJob("@example_bot who is the streamer?");
  job.body.message.channelLogin = "example_streamer";
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.deepEqual(job.actions, [["ack"]]);
    assert.equal(delivered.length, 1);
    const body = JSON.parse(mock.requests[0].options.body);
    const userText = body.contents[0].parts[0].text;
    assert.match(userText, /Current Twitch broadcaster\/streamer channel: @example_streamer/);
    assert.match(userText, /does not establish live status/);
    assert.doesNotMatch(userText, /@someone_else/);
  } finally {
    mock.restore();
  }
});

test("Shared Chat keeps source origin separate from the channel's streamer", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const job = makeJob("@example_bot whose channel is this?");
  Object.assign(job.body.message, {
    channelLogin: "example_streamer",
    sourceChannelLogin: "collab_owner",
    sharedChat: true
  });
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.deepEqual(job.actions, [["ack"]]);
    assert.equal(delivered.length, 1);
    const body = JSON.parse(mock.requests[0].options.body);
    const userText = body.contents[0].parts[0].text;
    assert.match(userText, /Current Twitch broadcaster\/streamer channel: @example_streamer/);
    assert.match(userText, /originated in Twitch channel "collab_owner"/);
    assert.doesNotMatch(userText, /broadcaster\/streamer channel: @collab_owner/);
  } finally {
    mock.restore();
  }
});

test("when the broadcaster messages the bot, the assistant is still ExampleBot", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const job = makeJob("@example_bot บอทเป็นใคร แล้วรู้จักสตรีมเมอร์ไหม");
  job.body.message.channelLogin = "example_streamer";
  job.body.message.userId = job.body.message.channelId;
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.deepEqual(job.actions, [["ack"]]);
    assert.equal(delivered.length, 1);
    const body = JSON.parse(mock.requests[0].options.body);
    const systemText = body.systemInstruction.parts[0].text;
    const userText = body.contents[0].parts[0].text;
    // Bot/streamer identity rules come from Twitch's platform instructions;
    // Brain adds only per-message facts to the user turn.
    assert.match(systemText, /Use Twitch chat style and do not assume stream status/);
    assert.doesNotMatch(systemText, /TWITCH CHAT ROLE BOUNDARY/);
    assert.match(userText, /Author role: The message author is the human broadcaster\/channel owner/);
    assert.match(userText, /Current Twitch broadcaster\/streamer channel: @example_streamer/);
  } finally {
    mock.restore();
  }
});

test("when a viewer asks about the streamer, known profile facts are separate from current activity", async () => {
  const { env, delivered } = makeEnv({ memory: "disabled" });
  const job = makeJob("@example_bot who is ExampleStreamer and what kind of streams do they do?");
  job.body.message.channelLogin = "example_streamer";
  const mock = mockGemini();
  try {
    await processQueuedMessage(job, env);
    assert.equal(delivered.length, 1);
    const body = JSON.parse(mock.requests[0].options.body);
    const systemText = body.systemInstruction.parts[0].text;
    const userText = body.contents[0].parts[0].text;
    assert.match(systemText, /Use Twitch chat style and do not assume stream status/);
    assert.doesNotMatch(systemText, /TWITCH CHAT ROLE BOUNDARY/);
    assert.match(userText, /Author role: The message author is a chat participant, not the AI bot/);
    assert.match(userText, /Current Twitch broadcaster\/streamer channel: @example_streamer. This is the channel owner, not the bot/);
  } finally {
    mock.restore();
  }
});
