import test from "node:test";
import assert from "node:assert/strict";
import { getBrainHealthDiagnostics, diagnoseTwitchReply } from "../src/debug.ts";
import { parseGeminiErrorMetadata } from "../src/quota.ts";

function createMockKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    }
  };
}

function createMockDb(options = {}) {
  return {
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        async run() {
          return { meta: { changes: 0 } };
        },
        async all() {
          if (options.failSql && sql.includes(options.failSql)) {
            throw new Error(options.errorMessage || "no such table: chat_messages");
          }
          return { results: options.rows || [] };
        }
      };
    }
  };
}

function createBrainEnv(overrides = {}) {
  return {
    BOT_LOGIN: "example_bot",
    GEMINI_API_KEY: "test-api-key-never-leak",
    GEMINI_MODEL: "gemini-primary",
    GEMINI_FALLBACK_MODEL: "gemini-fallback",
    DEFAULT_LANGUAGE: "English",
    MODULE_MEMORY: "d1",
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv",
    BRAIN_CONFIG: createMockKv({
      "gemini:persona:core": "SECRET_CORE_PERSONA_TEXT_DO_NOT_LEAK"
    }),
    CHAT_MEMORY_DB: createMockDb(),
    TWITCH_SERVICE: {
      async getBrainInstructions() {
        return "SECRET_TWITCH_INSTRUCTIONS_TEXT";
      },
      async deliverReply() {
        return { delivered: true, duplicate: false, twitchMessageId: "tw-msg-1" };
      }
    },
    ...overrides
  };
}

function sampleTwitchMessage(overrides = {}) {
  return {
    platform: "twitch",
    channelId: "100000001",
    channelLogin: "example_streamer",
    userId: "100000001",
    username: "example_streamer",
    text: "@example_bot hello test",
    languageText: "@example_bot hello test",
    messageId: "debug-msg-1",
    sourceChannelId: "100000001",
    sourceChannelLogin: "example_streamer",
    sourceMessageId: "debug-msg-1",
    sharedChat: false,
    reply: null,
    context: [],
    ...overrides
  };
}

test("parseGeminiErrorMetadata extracts only allowlisted Google RPC status and ErrorInfo reason", () => {
  const parsed = parseGeminiErrorMetadata(JSON.stringify({
    error: {
      status: "INVALID_ARGUMENT",
      message: "API key test-api-key-never-leak is not valid",
      details: [{
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID"
      }]
    }
  }));
  assert.deepEqual(parsed, {
    rpcStatus: "INVALID_ARGUMENT",
    errorReason: "API_KEY_INVALID"
  });

  const unknown = parseGeminiErrorMetadata(JSON.stringify({
    error: {
      status: "UNTRUSTED_CUSTOM_STATUS",
      details: [{
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "ARBITRARY_SECRET_LEAK"
      }]
    }
  }));
  assert.deepEqual(unknown, { rpcStatus: null, errorReason: null });
});

test("getBrainHealthDiagnostics reports healthy Brain without leaking secrets or persona text", async () => {
  const env = createBrainEnv();
  const report = await getBrainHealthDiagnostics(env);
  assert.equal(report.ok, true);
  assert.equal(report.botLogin, "example_bot");
  assert.equal(report.defaultLanguage, "English");
  assert.equal(report.models.length, 2);
  assert.deepEqual(report.models.map(m => m.status), ["ready", "ready"]);
  assert.ok(report.checks.every(c => c.status === "ok"));

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("test-api-key-never-leak"), false);
  assert.equal(serialized.includes("SECRET_CORE_PERSONA_TEXT"), false);
});

test("getBrainHealthDiagnostics supports legacy MICHANBOT_CONFIG binding when BRAIN_CONFIG is absent", async () => {
  const env = createBrainEnv({
    BRAIN_CONFIG: undefined,
    MICHANBOT_CONFIG: createMockKv({ "gemini:persona:core": "Legacy persona text" })
  });
  const report = await getBrainHealthDiagnostics(env);
  assert.equal(report.ok, true);
  assert.ok(report.checks.every(c => c.status === "ok"));
});

test("getBrainHealthDiagnostics flags missing GEMINI_API_KEY, missing core persona, and daily quota pauses", async () => {
  const now = Date.now();
  const kv = createMockKv({
    "gemini_quota_pause:gemini-primary": JSON.stringify({ reason: "daily", resumeAt: now + 3600_000 }),
    "gemini_quota_pause:gemini-fallback": JSON.stringify({ reason: "daily", resumeAt: now + 7200_000 })
  });
  const env = createBrainEnv({
    GEMINI_API_KEY: "",
    BRAIN_CONFIG: kv,
    CHAT_MEMORY_DB: createMockDb({ failSql: "chat_messages", errorMessage: "D1_ERROR: no such table: chat_messages" })
  });

  const report = await getBrainHealthDiagnostics(env, { now: () => now });
  assert.equal(report.ok, false);

  const byId = Object.fromEntries(report.checks.map(c => [c.id, c]));
  assert.equal(byId.brain_env.status, "fail");
  assert.match(byId.brain_env.summary, /GEMINI_API_KEY/);
  assert.equal(byId.brain_core_persona.status, "fail");
  assert.match(byId.brain_core_persona.summary, /gemini:persona:core/);
  assert.equal(byId.brain_gemini_quota.status, "fail");
  assert.match(byId.brain_gemini_quota.summary, /daily quota/i);
  assert.equal(byId.brain_memory_db.status, "warn");
  assert.match(byId.brain_memory_db.summary, /chat_messages/);
});

test("getBrainHealthDiagnostics warns when primary model is paused and fallback is ready", async () => {
  const now = Date.now();
  const env = createBrainEnv({
    BRAIN_CONFIG: createMockKv({
      "gemini:persona:core": "Persona text",
      "gemini_quota_pause:gemini-primary": JSON.stringify({ reason: "rate", resumeAt: now + 45_000 })
    })
  });
  const report = await getBrainHealthDiagnostics(env, { now: () => now });
  assert.equal(report.ok, true);
  const quotaCheck = report.checks.find(c => c.id === "brain_gemini_quota");
  assert.equal(quotaCheck.status, "warn");
  assert.match(quotaCheck.summary, /fallback gemini-fallback is ready/i);
});

test("diagnoseTwitchReply explains '!' commands and BOT_LOGIN mismatches at the mention gate", async () => {
  const env = createBrainEnv();

  const bang = await diagnoseTwitchReply(sampleTwitchMessage({ text: "!lurk @example_bot" }), env);
  assert.equal(bang.ok, false);
  assert.equal(bang.failedStage, "mention_gate");
  assert.match(bang.reason, /starts with "!"/);

  const wrongMention = await diagnoseTwitchReply(sampleTwitchMessage({ text: "@other_bot hi" }), env);
  assert.equal(wrongMention.ok, false);
  assert.equal(wrongMention.failedStage, "mention_gate");
  assert.match(wrongMention.reason, /@other_bot/);
  assert.match(wrongMention.reason, /@example_bot/);
});

test("diagnoseTwitchReply explains rate-limit blocks before calling Gemini", async () => {
  const env = createBrainEnv({
    USER_RATE_LIMITER: {
      async limit() {
        return { success: false };
      }
    }
  });
  const result = await diagnoseTwitchReply(sampleTwitchMessage(), env);
  assert.equal(result.ok, false);
  assert.equal(result.failedStage, "rate_limit");
  assert.match(result.reason, /Per-user rate limit/i);
});

test("diagnoseTwitchReply explains Gemini 401/404/422/429 errors clearly without leaking keys", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Invalid API key (400 + API_KEY_INVALID)
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: {
        status: "INVALID_ARGUMENT",
        message: "API key test-api-key-never-leak invalid",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]
      }
    }), { status: 400 });

    const invalidKey = await diagnoseTwitchReply(sampleTwitchMessage(), createBrainEnv());
    assert.equal(invalidKey.ok, false);
    assert.equal(invalidKey.failedStage, "gemini_generation");
    assert.match(invalidKey.reason, /GEMINI_API_KEY/);
    assert.equal(JSON.stringify(invalidKey).includes("test-api-key-never-leak"), false);

    // 2. Model not found (404)
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { status: "NOT_FOUND", message: "models/bad-model is not found" }
    }), { status: 404 });

    const notFound = await diagnoseTwitchReply(sampleTwitchMessage(), createBrainEnv({ GEMINI_MODEL: "bad-model" }));
    assert.equal(notFound.ok, false);
    assert.equal(notFound.failedStage, "gemini_generation");
    assert.match(notFound.reason, /bad-model.*not found/i);

    // 3. Empty / safety-blocked reply (200 with finishReason SAFETY)
    globalThis.fetch = async () => Response.json({
      candidates: [{ finishReason: "SAFETY", content: { parts: [] } }],
      promptFeedback: { blockReason: "SAFETY" }
    });

    const safety = await diagnoseTwitchReply(sampleTwitchMessage(), createBrainEnv());
    assert.equal(safety.ok, false);
    assert.equal(safety.failedStage, "gemini_generation");
    assert.match(safety.reason, /finishReason: SAFETY/);
    assert.match(safety.reason, /blockReason: SAFETY/);

    // 4. Primary daily paused + fallback 429 daily
    const now = Date.now();
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: {
        message: "Quota exceeded for RequestsPerDay",
        details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "RequestsPerDay" }] }]
      }
    }), { status: 429 });

    const envQuota = createBrainEnv({
      BRAIN_CONFIG: createMockKv({
        "gemini:persona:core": "Persona",
        "gemini_quota_pause:gemini-primary": JSON.stringify({ reason: "daily", resumeAt: now + 3600_000 })
      })
    });
    const daily = await diagnoseTwitchReply(sampleTwitchMessage(), envQuota, { now: () => now });
    assert.equal(daily.ok, false);
    assert.equal(daily.failedStage, "gemini_generation");
    assert.match(daily.reason, /daily free-tier quota/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("diagnoseTwitchReply explains Twitch chat delivery drop_reason and succeeds end-to-end", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "Hello streamer! Everything works!" }] }
      }]
    });

    // Delivery dropped by Twitch (e.g. follower-only / banned)
    const droppedEnv = createBrainEnv({
      TWITCH_SERVICE: {
        async getBrainInstructions() { return "Twitch instructions"; },
        async deliverReply() {
          throw new Error("Twitch chat delivery failed: HTTP 200 (msg_rejected_mandatory)");
        }
      }
    });
    const dropped = await diagnoseTwitchReply(sampleTwitchMessage(), droppedEnv);
    assert.equal(dropped.ok, false);
    assert.equal(dropped.failedStage, "twitch_delivery");
    assert.equal(dropped.replyText, "Hello streamer! Everything works!");
    assert.equal(dropped.model, "gemini-primary");
    assert.match(dropped.reason, /drop reason: msg_rejected_mandatory/i);

    // Full end-to-end success
    const deliveredPayloads = [];
    const okEnv = createBrainEnv({
      TWITCH_SERVICE: {
        async getBrainInstructions() { return "Twitch instructions"; },
        async deliverReply(payload) {
          deliveredPayloads.push(payload);
          return { delivered: true, duplicate: false, twitchMessageId: "helix-sent-42" };
        }
      }
    });
    const ok = await diagnoseTwitchReply(sampleTwitchMessage(), okEnv);
    assert.equal(ok.ok, true);
    assert.equal(ok.failedStage, null);
    assert.equal(ok.delivered, true);
    assert.equal(ok.twitchMessageId, "helix-sent-42");
    assert.equal(ok.replyText, "Hello streamer! Everything works!");
    assert.equal(ok.model, "gemini-primary");
    assert.equal(deliveredPayloads.length, 1);
    assert.equal(deliveredPayloads[0].text, "Hello streamer! Everything works!");
    assert.ok(ok.steps.every(s => s.status === "ok"));

    // Legacy MICHANBOT_TWITCH service binding fallback end-to-end
    const legacyDelivered = [];
    const legacyEnv = createBrainEnv({
      TWITCH_SERVICE: undefined,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Legacy Twitch instructions"; },
        async deliverReply(payload) {
          legacyDelivered.push(payload);
          return { delivered: true, duplicate: false, twitchMessageId: "legacy-sent-7" };
        }
      }
    });
    const legacyResult = await diagnoseTwitchReply(sampleTwitchMessage(), legacyEnv);
    assert.equal(legacyResult.ok, true);
    assert.equal(legacyResult.delivered, true);
    assert.equal(legacyResult.twitchMessageId, "legacy-sent-7");
    assert.equal(legacyDelivered.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
