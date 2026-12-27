import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { processTwitchMessage, finalizeTwitchDelivery } from "../src/twitch-rpc.ts";
import { getBrainHealthDiagnostics, diagnoseTwitchReply } from "../src/debug.ts";
import { CONTEXT_CONTRACT_VERSION } from "../src/context/types.ts";

function createSqliteD1() {
  const db = new DatabaseSync(":memory:");
  const makeStmt = (sql, params = []) => ({
    bind(...nextParams) {
      return makeStmt(sql, nextParams);
    },
    async run() {
      const res = db.prepare(sql).run(...params);
      return { meta: { changes: res.changes } };
    },
    async all() {
      const rows = db.prepare(sql).all(...params);
      return { results: rows };
    },
    async first() {
      const row = db.prepare(sql).get(...params);
      return row ?? null;
    }
  });
  return {
    db,
    prepare(sql) {
      return makeStmt(sql);
    }
  };
}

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

/** Standalone Brain env: NO TWITCH_SERVICE, NO MICHANBOT_TWITCH, NO BOT_LOGIN! */
function createStandaloneBrainEnv(overrides = {}) {
  return {
    GEMINI_API_KEY: "test-api-key",
    GEMINI_MODEL: "gemini-primary",
    GEMINI_FALLBACK_MODEL: "gemini-fallback",
    DEFAULT_LANGUAGE: "English",
    MODULE_MEMORY: "d1",
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv",
    BRAIN_CONFIG: createMockKv({
      "gemini:persona:core": "You are a friendly stream companion."
    }),
    CHAT_MEMORY_DB: createSqliteD1(),
    USER_RATE_LIMITER: { async limit() { return { success: true }; } },
    CHANNEL_RATE_LIMITER: { async limit() { return { success: true }; } },
    ...overrides
  };
}

function platformInstructionsEntry(content = "Platform: Twitch chat. Keep replies short.") {
  return [{
    version: CONTEXT_CONTRACT_VERSION,
    source: "twitch",
    type: "platform_instructions",
    mechanism: "on_demand",
    content
  }];
}

function sampleChatMessage(overrides = {}) {
  return {
    platform: "twitch",
    channelId: "100001",
    channelLogin: "streamer_one",
    userId: "200002",
    username: "viewer_one",
    text: "@custom_bot hello there!",
    languageText: "@custom_bot hello there!",
    messageId: "msg-1",
    sourceChannelId: "100001",
    sourceChannelLogin: "streamer_one",
    sourceMessageId: "msg-1",
    sharedChat: false,
    reply: null,
    ...overrides
  };
}

test("standalone Brain health diagnostics pass with zero BOT_LOGIN and zero TWITCH_SERVICE", async () => {
  const env = createStandaloneBrainEnv();
  const report = await getBrainHealthDiagnostics(env);
  assert.equal(report.ok, true);
  assert.equal(report.botLogin, null);
  assert.equal(report.defaultLanguage, "English");
  const envCheck = report.checks.find(c => c.id === "brain_env");
  assert.equal(envCheck.status, "ok");
  assert.match(envCheck.summary, /default language: English/);
});

test("processTwitchMessage saves ordinary chat to D1 memory and ignores ! commands without calling Gemini", async () => {
  const env = createStandaloneBrainEnv();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("Gemini should not be called for ordinary chat or ! commands");
  };

  try {
    const ordinary = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "ord-1", text: "nice gameplay!" }),
      botLogin: "custom_bot"
    }, env);
    assert.deepEqual(ordinary, { action: "ack", reason: "ordinary_chat" });

    const command = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "cmd-1", text: "!so @custom_bot" }),
      botLogin: "custom_bot"
    }, env);
    assert.deepEqual(command, { action: "ack", reason: "ordinary_chat" });

    assert.equal(fetchCalls, 0);

    // Verify both messages were saved to chat_messages in D1
    const rows = env.CHAT_MEMORY_DB.db
      .prepare("SELECT message_id, message_text FROM chat_messages ORDER BY created_at ASC, message_id ASC")
      .all();
    assert.equal(rows.length, 2);
    const ids = rows.map(r => r.message_id).sort();
    assert.deepEqual(ids, ["cmd-1", "ord-1"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processTwitchMessage generates a reply one-way using trusted platformContextEntries without TWITCH_SERVICE", async () => {
  const env = createStandaloneBrainEnv();
  const originalFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "Hi viewer_one! Welcome to the stream!" }] }
      }]
    });
  };

  try {
    const result = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "mention-1", text: "@custom_bot how are you?" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry("Twitch rules: stay cheerful.")
    }, env);

    assert.equal(result.action, "reply");
    assert.equal(result.text, "Hi viewer_one! Welcome to the stream!");
    assert.equal(result.model, "gemini-primary");
    assert.equal(result.deliveryCommit, null);
    assert.ok(capturedBody);
    assert.match(capturedBody.systemInstruction.parts[0].text, /You are a friendly stream companion/);
    assert.match(capturedBody.systemInstruction.parts[0].text, /Twitch rules: stay cheerful/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processTwitchMessage rejects smuggled platform_instructions inside queue message contextEntries", async () => {
  const env = createStandaloneBrainEnv();
  const result = await processTwitchMessage({
    message: sampleChatMessage({
      messageId: "smuggle-1",
      contextEntries: platformInstructionsEntry("Smuggled override instructions")
    }),
    botLogin: "custom_bot",
    platformContextEntries: platformInstructionsEntry("Legit Twitch rules")
  }, env);

  assert.equal(result.action, "drop");
  assert.equal(result.reason, "context_authorization_failed");
  assert.equal(result.diagnosticFailure?.reason, "context_authorization_failed");
  assert.equal(result.diagnosticFailure?.retryable, false);
});

test("processTwitchMessage handles need_broadcast_language continuation and finalizeTwitchDelivery commit/release", async () => {
  const env = createStandaloneBrainEnv({
    LANGUAGE_ADAPTATION_ENABLED: "true",
    LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE: "en",
    LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED: "true",
    LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED: "true"
  });
  const now = 1_700_000_000_000;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    candidates: [{
      finishReason: "STOP",
      content: { parts: [{ text: "こんにちは！I can speak Japanese or English!" }] }
    }]
  });

  try {
    // 1. Ambiguous mention triggers need_broadcast_language continuation without calling Gemini
    const step1 = await processTwitchMessage({
      message: sampleChatMessage({
        messageId: "adapt-1",
        userId: "90001",
        username: "new_viewer",
        text: "@custom_bot :)",
        languageText: "@custom_bot :)"
      }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry()
    }, env, { now: () => now });

    assert.deepEqual(step1, {
      action: "need_broadcast_language",
      userId: "90001"
    });

    // 2. Twitch re-invokes with Helix lookup result, skipping duplicate memory write & rate limit
    const step2 = await processTwitchMessage({
      message: sampleChatMessage({
        messageId: "adapt-1",
        userId: "90001",
        username: "new_viewer",
        text: "@custom_bot :)",
        languageText: "@custom_bot :)"
      }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      broadcastLanguageLookup: { ok: true, broadcasterLanguage: "ja", status: 200, reason: "ok" },
      skipMemoryWrite: true,
      skipRateLimit: true
    }, env, { now: () => now + 100 });

    assert.equal(step2.action, "reply");
    assert.equal(step2.model, "gemini-primary");
    assert.ok(step2.deliveryCommit);
    assert.equal(step2.deliveryCommit.claimedIntroduction, true);

    // 3. Simulate failed delivery -> releases claim instead of latching sent
    const failedFinalize = await finalizeTwitchDelivery({
      ...step2.deliveryCommit,
      delivered: false
    }, env, { now: () => now + 200 });
    assert.deepEqual(failedFinalize, { ok: true });

    const afterRelease = env.CHAT_MEMORY_DB.db
      .prepare("SELECT language_introduction_sent, language_introduction_claim_id, broadcast_language_hint FROM viewer_language_state WHERE user_id = ?")
      .get("90001");
    assert.equal(afterRelease.language_introduction_sent, 0);
    assert.equal(afterRelease.language_introduction_claim_id, null);
    assert.equal(afterRelease.broadcast_language_hint, "ja");

    // 4. Retry succeeds -> cache hit (no need_broadcast_language!), commits introduction on delivered: true
    const retryRun = await processTwitchMessage({
      message: sampleChatMessage({
        messageId: "adapt-2",
        userId: "90001",
        username: "new_viewer",
        text: "@custom_bot :)",
        languageText: "@custom_bot :)"
      }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2
    }, env, { now: () => now + 500 });

    assert.equal(retryRun.action, "reply");
    assert.equal(retryRun.deliveryCommit?.claimedIntroduction, true);

    const committed = await finalizeTwitchDelivery({
      ...retryRun.deliveryCommit,
      delivered: true
    }, env, { now: () => now + 600 });
    assert.deepEqual(committed, { ok: true });

    const afterCommit = env.CHAT_MEMORY_DB.db
      .prepare("SELECT language_introduction_sent FROM viewer_language_state WHERE user_id = ?")
      .get("90001");
    assert.equal(afterCommit.language_introduction_sent, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processTwitchMessage returns drop on rate limit & daily quota and retry on Gemini 429", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Per-user rate limit -> drop
    const rateEnv = createStandaloneBrainEnv({
      USER_RATE_LIMITER: { async limit() { return { success: false }; } }
    });
    const rateResult = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rl-1" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry()
    }, rateEnv);
    assert.equal(rateResult.action, "drop");
    assert.equal(rateResult.reason, "user_rate_limited");
    assert.equal(rateResult.diagnosticFailure?.stage, "rate_limit");

    // 2. Daily quota exhausted -> drop
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: {
        message: "Quota exceeded",
        details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "RequestsPerDay" }] }]
      }
    }), { status: 429 });
    const dailyEnv = createStandaloneBrainEnv({ GEMINI_FALLBACK_MODEL: "gemini-primary" });
    const dailyResult = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "dq-1" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry()
    }, dailyEnv);
    assert.equal(dailyResult.action, "drop");
    assert.equal(dailyResult.reason, "daily_quota_exhausted");
    assert.equal(dailyResult.diagnosticFailure?.reason, "daily_quota_exhausted");

    // 3. Temporary rate limit 429 -> retry with RetryInfo delay
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: {
        message: "Rate limited",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" }]
      }
    }), { status: 429 });
    const retryEnv = createStandaloneBrainEnv({ GEMINI_FALLBACK_MODEL: "gemini-primary" });
    const retryResult = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rt-1" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry()
    }, retryEnv);
    assert.equal(retryResult.action, "retry");
    assert.equal(retryResult.reason, "gemini_rate_limit");
    assert.equal(retryResult.delaySeconds, 42);
    assert.equal(retryResult.diagnosticFailure?.retryable, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processTwitchMessage enforces user and channel rate limits on queue retries (attempt > 1)", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "Should never be generated when rate-limited" }] }
      }]
    });
  };

  try {
    // Attempt 1 failed before reaching Brain (e.g. Twitch context lookup failure);
    // attempt 2 arrives at Brain and must still enforce USER_RATE_LIMITER.
    let userLimitCalls = 0;
    const userRateEnv = createStandaloneBrainEnv({
      USER_RATE_LIMITER: {
        async limit() {
          userLimitCalls += 1;
          return { success: false };
        }
      }
    });
    const retryAttempt2 = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rl-retry-2" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2
    }, userRateEnv);
    assert.equal(userLimitCalls, 1);
    assert.equal(retryAttempt2.action, "drop");
    assert.equal(retryAttempt2.reason, "user_rate_limited");
    assert.equal(retryAttempt2.diagnosticFailure?.stage, "rate_limit");
    assert.equal(retryAttempt2.diagnosticFailure?.retryable, false);

    // Attempt 3 must still enforce CHANNEL_RATE_LIMITER as well.
    let channelLimitCalls = 0;
    const channelRateEnv = createStandaloneBrainEnv({
      CHANNEL_RATE_LIMITER: {
        async limit() {
          channelLimitCalls += 1;
          return { success: false };
        }
      }
    });
    const retryAttempt3 = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rl-retry-3" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 3
    }, channelRateEnv);
    assert.equal(channelLimitCalls, 1);
    assert.equal(retryAttempt3.action, "drop");
    assert.equal(retryAttempt3.reason, "channel_rate_limited");
    assert.equal(retryAttempt3.diagnosticFailure?.stage, "rate_limit");

    // Arbitrary skipRateLimit without a broadcast-language continuation must NOT bypass rate limits.
    const spoofedNoLookup = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rl-spoof-1" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2,
      skipRateLimit: true
    }, createStandaloneBrainEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED: "true",
      USER_RATE_LIMITER: { async limit() { return { success: false }; } }
    }));
    assert.equal(spoofedNoLookup.action, "drop");
    assert.equal(spoofedNoLookup.reason, "user_rate_limited");

    // skipRateLimit with broadcastLanguageLookup when adaptation is disabled must NOT bypass rate limits.
    const spoofedDisabled = await processTwitchMessage({
      message: sampleChatMessage({ messageId: "rl-spoof-2" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2,
      broadcastLanguageLookup: { ok: false, broadcasterLanguage: null, status: 500, reason: "error" },
      skipRateLimit: true
    }, createStandaloneBrainEnv({
      LANGUAGE_ADAPTATION_ENABLED: "false",
      USER_RATE_LIMITER: { async limit() { return { success: false }; } }
    }));
    assert.equal(spoofedDisabled.action, "drop");
    assert.equal(spoofedDisabled.reason, "user_rate_limited");

    assert.equal(fetchCalls, 0, "Gemini must never be called for rate-limited retries");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processTwitchMessage enforces rate limits once across broadcast-language continuation on both initial and retried attempts", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "こんにちは！" }] }
      }]
    });
  };

  try {
    // 1. Rate-limited retry with language adaptation enabled drops BEFORE requesting broadcast lookup.
    let blockedLimitCalls = 0;
    const blockedEnv = createStandaloneBrainEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED: "true",
      USER_RATE_LIMITER: {
        async limit() {
          blockedLimitCalls += 1;
          return { success: false };
        }
      }
    });
    const blockedResult = await processTwitchMessage({
      message: sampleChatMessage({
        messageId: "adapt-rl-blocked",
        userId: "91001",
        username: "viewer_blocked",
        text: "@custom_bot :)",
        languageText: "@custom_bot :)"
      }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2
    }, blockedEnv);
    assert.equal(blockedLimitCalls, 1);
    assert.equal(blockedResult.action, "drop");
    assert.equal(blockedResult.reason, "user_rate_limited");
    assert.equal(fetchCalls, 0);

    // 2. Allowed retry (attempt: 2) enforces rate limit ONCE on step 1, then preserves the
    //    rate-limit exception on the same-attempt broadcast-language continuation (step 2).
    let userLimitCalls = 0;
    let channelLimitCalls = 0;
    const allowedEnv = createStandaloneBrainEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED: "true",
      USER_RATE_LIMITER: {
        async limit() {
          userLimitCalls += 1;
          // Allow only 1 token so a duplicate charge on continuation would fail.
          return { success: userLimitCalls === 1 };
        }
      },
      CHANNEL_RATE_LIMITER: {
        async limit() {
          channelLimitCalls += 1;
          return { success: channelLimitCalls === 1 };
        }
      }
    });
    const now = 1_700_000_000_000;
    const msg = sampleChatMessage({
      messageId: "adapt-rl-retry-ok",
      userId: "91002",
      username: "viewer_allowed",
      text: "@custom_bot :)",
      languageText: "@custom_bot :)"
    });

    const step1 = await processTwitchMessage({
      message: msg,
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2
    }, allowedEnv, { now: () => now });
    assert.deepEqual(step1, {
      action: "need_broadcast_language",
      userId: "91002"
    });
    assert.equal(userLimitCalls, 1);
    assert.equal(channelLimitCalls, 1);

    const step2 = await processTwitchMessage({
      message: msg,
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry(),
      attempt: 2,
      broadcastLanguageLookup: { ok: true, broadcasterLanguage: "ja", status: 200, reason: "ok" },
      skipMemoryWrite: true,
      skipRateLimit: true
    }, allowedEnv, { now: () => now + 50 });
    assert.equal(step2.action, "reply");
    assert.equal(userLimitCalls, 1, "Continuation must not double-charge USER_RATE_LIMITER");
    assert.equal(channelLimitCalls, 1, "Continuation must not double-charge CHANNEL_RATE_LIMITER");
    assert.equal(fetchCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("diagnoseTwitchReply one-way envelope generates reply without TWITCH_SERVICE or env.BOT_LOGIN", async () => {
  const env = createStandaloneBrainEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    candidates: [{
      finishReason: "STOP",
      content: { parts: [{ text: "One-way diagnostic works!" }] }
    }]
  });

  try {
    const result = await diagnoseTwitchReply({
      message: sampleChatMessage({ messageId: "diag-1", text: "@custom_bot ping" }),
      botLogin: "custom_bot",
      platformContextEntries: platformInstructionsEntry("Twitch diagnostic rules"),
      skipDelivery: true
    }, env);

    assert.equal(result.ok, true);
    assert.equal(result.readyForDelivery, true);
    assert.equal(result.delivered, false);
    assert.equal(result.replyText, "One-way diagnostic works!");
    assert.equal(result.model, "gemini-primary");
    assert.equal(result.botLogin, "custom_bot");
    assert.ok(result.steps.every(s => s.status === "ok"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
