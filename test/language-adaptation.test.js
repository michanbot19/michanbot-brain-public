import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { processQueuedMessage } from "../src/queue.ts";
import { readLanguageAdaptationConfig, assertBrainEnvironment } from "../src/environment.ts";
import {
  buildNonGeminiFallbackReply,
  composeBoundedReply,
  enforceLengthWithIntroductionPreservation,
  evaluateBroadcastLanguageHint,
  identifyAdaptedLanguage,
  normalizeLanguageSpec
} from "../src/language-adaptation.ts";
import {
  deleteViewerLanguageState,
  loadViewerLanguageState,
  purgeExpiredViewerLanguageState,
  upsertEstablishedLanguage,
  VIEWER_LANGUAGE_STATE_RETENTION_MS
} from "../src/viewer-language-state.ts";
import workerCore from "../src/worker-core.ts";
import { configuredEnv } from "./helpers/config.js";

/** Real in-memory SQLite adapter matching Cloudflare D1's prepare/bind/run/all API. */
function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  const migration1 = readFileSync(new URL("../migrations/0001_chat_messages.sql", import.meta.url), "utf8");
  const migration2 = readFileSync(new URL("../migrations/0002_viewer_language_state.sql", import.meta.url), "utf8");
  sqlite.exec(migration1);
  sqlite.exec(migration2);

  return {
    sqlite,
    db: {
      prepare(sql) {
        let bound = [];
        const statement = {
          bind(...values) {
            bound = values;
            return statement;
          },
          async run() {
            const stmt = sqlite.prepare(sql);
            const info = stmt.run(...bound);
            return { meta: { changes: Number(info.changes ?? 0) } };
          },
          async all() {
            const stmt = sqlite.prepare(sql);
            const results = stmt.all(...bound);
            return { results };
          }
        };
        return statement;
      }
    }
  };
}

function makeJob(messageOverrides = {}) {
  const actions = [];
  return {
    actions,
    attempts: 1,
    body: {
      version: 1,
      message: {
        platform: "twitch",
        channelId: "100000001",
        channelLogin: "example_streamer",
        userId: "10001",
        username: "viewer_aaa",
        text: "[Channel Points Redemption: Headpat]",
        languageText: "",
        messageId: "redemption:red-1",
        redemption: {
          redemptionId: "red-1",
          rewardId: "reward-headpat",
          rewardTitle: "Headpat",
          prompt: "Thank the viewer warmly for the headpat!",
          userInput: null
        },
        context: [],
        ...messageOverrides
      }
    },
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

function makeMentionJob(text, overrides = {}) {
  return makeJob({
    text,
    languageText: text,
    messageId: `msg-${Math.random().toString(36).slice(2, 8)}`,
    redemption: null,
    ...overrides
  });
}

function mockGeminiFetch(replyFactory) {
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const parsed = JSON.parse(options.body);
    bodies.push(parsed);
    const text = typeof replyFactory === "function" ? replyFactory(parsed, bodies.length) : replyFactory;
    return Response.json({
      candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15, totalTokenCount: 40 }
    });
  };
  return {
    bodies,
    restore() {
      globalThis.fetch = originalFetch;
    }
  };
}

function captureLogs() {
  const events = [];
  const errors = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = line => {
    try { events.push(JSON.parse(String(line))); } catch { events.push(line); }
  };
  console.error = line => {
    try { errors.push(JSON.parse(String(line))); } catch { errors.push(line); }
  };
  return {
    events,
    errors,
    restore() {
      console.log = origLog;
      console.error = origErr;
    }
  };
}

test("readLanguageAdaptationConfig defaults disabled, validates overrides, and rejects malformed values", () => {
  const defaults = readLanguageAdaptationConfig({});
  assert.deepEqual(defaults, {
    enabled: false,
    defaultLanguage: "th",
    defaultLanguageName: "Thai",
    bridgeLanguage: "en",
    bridgeLanguageName: "English",
    broadcastLanguageLookupEnabled: true,
    broadcastLanguageCacheTtlSeconds: 604800,
    coldStartIntroductionEnabled: true
  });

  const custom = readLanguageAdaptationConfig({
    DEFAULT_LANGUAGE: "Japanese",
    LANGUAGE_ADAPTATION_ENABLED: "true",
    LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE: "English",
    LANGUAGE_ADAPTATION_BROADCAST_LOOKUP_ENABLED: "false",
    LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS: "86400",
    LANGUAGE_ADAPTATION_COLD_START_INTRO_ENABLED: "false"
  });
  assert.deepEqual(custom, {
    enabled: true,
    defaultLanguage: "ja",
    defaultLanguageName: "Japanese",
    bridgeLanguage: "en",
    bridgeLanguageName: "English",
    broadcastLanguageLookupEnabled: false,
    broadcastLanguageCacheTtlSeconds: 86400,
    coldStartIntroductionEnabled: false
  });

  assert.throws(() => readLanguageAdaptationConfig({ LANGUAGE_ADAPTATION_ENABLED: "maybe" }), /LANGUAGE_ADAPTATION_ENABLED/);
  assert.throws(() => readLanguageAdaptationConfig({ LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS: "10" }), /LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS/);
  assert.throws(() => readLanguageAdaptationConfig({ LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE: "klingon" }), /LANGUAGE_ADAPTATION_BRIDGE_LANGUAGE/);
  assert.throws(() => assertBrainEnvironment(configuredEnv({ LANGUAGE_ADAPTATION_ENABLED: "yes" })), /LANGUAGE_ADAPTATION_ENABLED/);
});

test("Scenario 1 & 2: new viewer with Thai redemption input or Japanese message gets confirmed response with no intro and no Twitch lookup", async () => {
  const { db } = createSqliteD1();
  let twitchLookups = 0;
  const gemini = mockGeminiFetch("ขอบคุณนะคะ~");

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { twitchLookups++; return { ok: true, broadcasterLanguage: "en" }; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    // Scenario 1: New viewer, Thai redemption input -> Thai response, no introduction.
    const thaiRedemption = makeJob({
      userId: "2001",
      username: "thai_newbie",
      messageId: "redemption:thai-1",
      text: "ลูบหัวหน่อยค่า",
      languageText: "ลูบหัวหน่อยค่า",
      redemption: {
        redemptionId: "thai-1",
        rewardId: "rw-headpat",
        rewardTitle: "Headpat",
        prompt: "React warmly to headpat",
        userInput: "ลูบหัวหน่อยค่า"
      }
    });
    await processQueuedMessage(thaiRedemption, env);
    assert.deepEqual(thaiRedemption.actions, [["ack"]]);
    assert.equal(twitchLookups, 0);
    const sys1 = gemini.bodies[0].systemInstruction.parts[0].text;
    assert.match(sys1, /Resolved response language: Thai \(th\)/);
    assert.match(sys1, /Language status: established/);
    assert.match(sys1, /Include language introduction: false/);
    const state1 = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "2001" });
    assert.equal(state1?.establishedLanguage, "th");
    assert.equal(state1?.languageIntroductionSent, false);

    // Scenario 2: New viewer, Japanese message -> Japanese response, no introduction.
    const jpMessage = makeMentionJob("@example_bot こんにちは！今日もかわいいね", {
      userId: "2002",
      username: "jp_newbie",
      messageId: "msg-jp-1"
    });
    await processQueuedMessage(jpMessage, env);
    assert.deepEqual(jpMessage.actions, [["ack"]]);
    assert.equal(twitchLookups, 0);
    const sys2 = gemini.bodies[1].systemInstruction.parts[0].text;
    assert.match(sys2, /Resolved response language: Japanese \(ja\)/);
    assert.match(sys2, /Language status: established/);
    assert.match(sys2, /Include language introduction: false/);
    const state2 = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "2002" });
    assert.equal(state2?.establishedLanguage, "ja");
  } finally {
    gemini.restore();
  }
});

test("Scenario 3 & 6 & 10: Japanese broadcast language hint triggers Japanese + English intro once, does not promote hint, and adapts naturally when viewer speaks English", async () => {
  const { db } = createSqliteD1();
  let twitchLookups = 0;
  let now = 1_700_000_000_000;
  const gemini = mockGeminiFetch((_body, count) => {
    if (count === 1) return "わぁ！aaaさん、ありがとう〜！😊 Feel free to talk to me in whichever language you're comfortable with!";
    if (count === 2) return "また話しかけてくれたの？ありがとう〜！";
    return "Happy to help this time~ 😊";
  });
  const logs = captureLogs();

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() {
          twitchLookups++;
          return { ok: true, broadcasterLanguage: "ja", status: 200, reason: "ok" };
        },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    // Scenario 3: First Bonk redemption -> Japanese broadcast language hint + English introduction.
    const bonk1 = makeJob({ userId: "3001", username: "viewer_aaa", messageId: "redemption:bonk-1" });
    await processQueuedMessage(bonk1, env, { now: () => now });
    assert.deepEqual(bonk1.actions, [["ack"]]);
    assert.equal(twitchLookups, 1);

    const sys1 = gemini.bodies[0].systemInstruction.parts[0].text;
    assert.match(sys1, /Resolved response language: Japanese \(ja\)/);
    assert.match(sys1, /Language source: twitch_broadcast_language/);
    assert.match(sys1, /Language status: unconfirmed/);
    assert.match(sys1, /Include language introduction: true/);
    assert.match(sys1, /Bridge language: English \(en\)/);

    // Hint must NOT be promoted to establishedLanguage, while introduction IS marked delivered.
    const afterFirst = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "3001" });
    assert.equal(afterFirst?.establishedLanguage, null);
    assert.equal(afterFirst?.broadcastLanguageHint, "ja");
    assert.equal(afterFirst?.languageIntroductionSent, true);

    const diag1 = logs.events.find(e => e?.event === "language_adaptation" && e?.messageId === "redemption:bonk-1");
    assert.equal(diag1.eventType, "channel_point_redemption");
    assert.equal(diag1.language, "ja");
    assert.equal(diag1.source, "twitch_broadcast_language");
    assert.equal(diag1.established, false);
    assert.equal(diag1.introduction, true);
    assert.equal(diag1.cache, "miss");
    assert.equal(diag1.username, undefined);
    assert.equal(diag1.userId, undefined);

    // Scenario 6: Same unknown viewer redeems again -> cache hit, Japanese response WITHOUT repeated intro.
    now += 60_000;
    const bonk2 = makeJob({ userId: "3001", username: "viewer_aaa", messageId: "redemption:bonk-2" });
    await processQueuedMessage(bonk2, env, { now: () => now });
    assert.equal(twitchLookups, 1, "must reuse 7-day broadcast language cache");
    const sys2 = gemini.bodies[1].systemInstruction.parts[0].text;
    assert.match(sys2, /Resolved response language: Japanese \(ja\)/);
    assert.match(sys2, /Include language introduction: false/);

    const diag2 = logs.events.find(e => e?.event === "language_adaptation" && e?.messageId === "redemption:bonk-2");
    assert.equal(diag2.cache, "hit");
    assert.equal(diag2.introduction, false);

    // Scenario 10: Viewer changes language after initial introduction -> "Haha sorry ExampleBot!" establishes English.
    now += 60_000;
    const followUp = makeMentionJob("@example_bot Haha sorry ExampleBot!", {
      userId: "3001",
      username: "viewer_aaa",
      messageId: "msg-en-followup"
    });
    await processQueuedMessage(followUp, env, { now: () => now });
    const sys3 = gemini.bodies[2].systemInstruction.parts[0].text;
    assert.match(sys3, /Resolved response language: English \(en\)/);
    assert.match(sys3, /Language source: current_message/);
    assert.match(sys3, /Language status: established/);
    assert.match(sys3, /Include language introduction: false/);

    const afterFollowUp = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "3001" });
    assert.equal(afterFollowUp?.establishedLanguage, "en");

    // Subsequent emote-only redemption now uses established English (no intro, no Twitch lookup).
    now += 60_000;
    const bonk3 = makeJob({ userId: "3001", username: "viewer_aaa", messageId: "redemption:bonk-3" });
    await processQueuedMessage(bonk3, env, { now: () => now });
    assert.equal(twitchLookups, 1);
    const sys4 = gemini.bodies[3].systemInstruction.parts[0].text;
    assert.match(sys4, /Resolved response language: English \(en\)/);
    assert.match(sys4, /Language source: established_viewer/);
    assert.match(sys4, /Include language introduction: false/);
  } finally {
    gemini.restore();
    logs.restore();
  }
});

test("Scenario 4 & 5: missing/weak broadcast hint and Twitch API failure both fall back to default Thai with English introduction", async () => {
  const { db } = createSqliteD1();
  const gemini = mockGeminiFetch("ขอบคุณที่แวะมาทักทายนะ~ 😊 Sorry if this isn't a language you speak! Talk to me in yours and I'll do my best to adapt~");
  const logs = captureLogs();

  try {
    // Scenario 4a: "other" / empty hint.
    let lookupResponse = { ok: true, broadcasterLanguage: "other", status: 200, reason: "ok" };
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { return lookupResponse; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const jobNoHint = makeJob({ userId: "4001", username: "no_hint_user", messageId: "redemption:nohint-1" });
    await processQueuedMessage(jobNoHint, env);
    assert.deepEqual(jobNoHint.actions, [["ack"]]);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Resolved response language: Thai \(th\)/);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Include language introduction: true/);

    // Scenario 4b: Twitch default "en" treated as weak signal on Thai-default channel.
    lookupResponse = { ok: true, broadcasterLanguage: "en", status: 200, reason: "ok" };
    const jobWeakEn = makeJob({ userId: "4002", username: "weak_en_user", messageId: "redemption:weaken-1" });
    await processQueuedMessage(jobWeakEn, env);
    assert.deepEqual(jobWeakEn.actions, [["ack"]]);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Resolved response language: Thai \(th\)/);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Include language introduction: true/);
    const weakDiag = logs.events.find(e => e?.event === "language_adaptation" && e?.messageId === "redemption:weaken-1");
    assert.equal(weakDiag.fallbackReason, "weak_broadcast_language");

    // Scenario 5: Twitch API unavailable (throws / 503 / 429) must NOT prevent response.
    const failingEnv = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() {
          return { ok: false, broadcasterLanguage: null, status: 429, reason: "rate_limited" };
        },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const jobApiDown = makeJob({ userId: "4003", username: "api_down_user", messageId: "redemption:apidown-1" });
    await processQueuedMessage(jobApiDown, failingEnv);
    assert.deepEqual(jobApiDown.actions, [["ack"]]);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Resolved response language: Thai \(th\)/);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Include language introduction: true/);
    const downDiag = logs.events.find(e => e?.event === "language_adaptation" && e?.messageId === "redemption:apidown-1");
    assert.equal(downDiag.cache, "error");
    assert.equal(downDiag.fallbackReason, "twitch_api_error");
  } finally {
    gemini.restore();
    logs.restore();
  }
});

test("Scenario 7, 8 & 9: established Thai viewer emote stays Thai, clear English overrides to English, Thai with English loanwords stays Thai", async () => {
  const { db } = createSqliteD1();
  await upsertEstablishedLanguage(db, { platform: "twitch", channelId: "100000001", userId: "5001" }, "th", 1_700_000_000_000);
  let twitchLookups = 0;
  const gemini = mockGeminiFetch("ตอบกลับค่า~");

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { twitchLookups++; return { ok: true, broadcasterLanguage: "ja" }; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    // Scenario 7: Established Thai viewer sends an emote -> Thai response, no overwrite.
    const emoteJob = makeMentionJob("@example_bot Kappa", {
      userId: "5001",
      username: "thai_regular",
      languageText: "@example_bot ",
      messageId: "msg-emote-1"
    });
    await processQueuedMessage(emoteJob, env);
    assert.equal(twitchLookups, 0);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Resolved response language: Thai \(th\)/);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Include language introduction: false/);
    let state = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "5001" });
    assert.equal(state?.establishedLanguage, "th");

    // Scenario 9: Thai sentence containing English loanwords -> Thai response.
    const loanwordJob = makeMentionJob("@example_bot วันนี้เล่น Valorant กับดู stream สนุกมาก", {
      userId: "5001",
      username: "thai_regular",
      messageId: "msg-loanword-1"
    });
    await processQueuedMessage(loanwordJob, env);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Resolved response language: Thai \(th\)/);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Language source: current_message/);

    // Scenario 8: Established Thai viewer writes a clear English sentence -> English response & updated state.
    const englishJob = makeMentionJob("@example_bot How are you doing today?", {
      userId: "5001",
      username: "thai_regular",
      messageId: "msg-switch-en"
    });
    await processQueuedMessage(englishJob, env);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Resolved response language: English \(en\)/);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Language source: current_message/);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Include language introduction: false/);
    state = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "5001" });
    assert.equal(state?.establishedLanguage, "en");
  } finally {
    gemini.restore();
  }
});

test("Scenario 11: multiple simultaneous redemptions from the same unknown viewer produce at most one introduction", async () => {
  const { db } = createSqliteD1();
  const gemini = mockGeminiFetch(async () => "ขอบคุณนะ~");
  const originalFetch = globalThis.fetch;
  const promptBodies = [];
  globalThis.fetch = async (_url, options) => {
    promptBodies.push(JSON.parse(options.body));
    await new Promise(resolve => setTimeout(resolve, 15));
    return Response.json({
      candidates: [{ content: { parts: [{ text: "ขอบคุณนะ~" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 }
    });
  };

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() {
          return { ok: true, broadcasterLanguage: "ja", status: 200, reason: "ok" };
        },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const jobA = makeJob({ userId: "6001", username: "burst_viewer", messageId: "redemption:burst-a" });
    const jobB = makeJob({ userId: "6001", username: "burst_viewer", messageId: "redemption:burst-b" });
    await Promise.all([
      processQueuedMessage(jobA, env),
      processQueuedMessage(jobB, env)
    ]);

    assert.deepEqual(jobA.actions, [["ack"]]);
    assert.deepEqual(jobB.actions, [["ack"]]);
    assert.equal(promptBodies.length, 2);

    const introFlags = promptBodies.map(body =>
      /Include language introduction: true/.test(body.systemInstruction.parts[0].text)
    );
    assert.equal(introFlags.filter(Boolean).length, 1, "exactly one simultaneous redemption may include the introduction");
    const state = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "6001" });
    assert.equal(state?.languageIntroductionSent, true);
  } finally {
    globalThis.fetch = originalFetch;
    void gemini;
  }
});

test("Scenario 12: when chat message delivery fails, introduction claim is released and remains eligible", async () => {
  const { db } = createSqliteD1();
  const gemini = mockGeminiFetch("ขอบคุณนะ~ Feel free to talk to me in your language!");
  let shouldFailDelivery = true;

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() {
          return { ok: true, broadcasterLanguage: null, status: 200, reason: "empty" };
        },
        async deliverReply() {
          if (shouldFailDelivery) {
            return { delivered: false, duplicate: false };
          }
          return { delivered: true, duplicate: false };
        }
      }
    });

    const attempt1 = makeJob({ userId: "7001", username: "retry_viewer", messageId: "redemption:fail-1" });
    await processQueuedMessage(attempt1, env);
    assert.deepEqual(attempt1.actions, [["retry", { delaySeconds: 30 }]]);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Include language introduction: true/);

    // Introduction must NOT be marked sent after failed delivery.
    const afterFailure = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "7001" });
    assert.equal(afterFailure?.languageIntroductionSent, false);

    // Next attempt succeeds -> still eligible for introduction, and now latched!
    shouldFailDelivery = false;
    const attempt2 = makeJob({ userId: "7001", username: "retry_viewer", messageId: "redemption:fail-2" });
    await processQueuedMessage(attempt2, env);
    assert.deepEqual(attempt2.actions, [["ack"]]);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Include language introduction: true/);

    const afterSuccess = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "7001" });
    assert.equal(afterSuccess?.languageIntroductionSent, true);
  } finally {
    gemini.restore();
  }
});

test("Scenario 13: broadcast language cache refreshes after TTL expiration", async () => {
  const { db } = createSqliteD1();
  const gemini = mockGeminiFetch("OK!");
  let now = 1_700_000_000_000;
  let twitchLang = "ja";
  let lookups = 0;

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      LANGUAGE_ADAPTATION_BROADCAST_CACHE_TTL_SECONDS: "604800",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() {
          lookups++;
          return { ok: true, broadcasterLanguage: twitchLang, status: 200, reason: "ok" };
        },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    await processQueuedMessage(
      makeJob({ userId: "8001", username: "cache_user", messageId: "redemption:cache-1" }),
      env,
      { now: () => now }
    );
    assert.equal(lookups, 1);
    assert.match(gemini.bodies[0].systemInstruction.parts[0].text, /Resolved response language: Japanese \(ja\)/);

    // 6 days later -> still cached (no new lookup).
    now += 6 * 24 * 60 * 60 * 1000;
    twitchLang = "ko";
    await processQueuedMessage(
      makeJob({ userId: "8001", username: "cache_user", messageId: "redemption:cache-2" }),
      env,
      { now: () => now }
    );
    assert.equal(lookups, 1);
    assert.match(gemini.bodies[1].systemInstruction.parts[0].text, /Resolved response language: Japanese \(ja\)/);

    // Past 7 days -> cache expired, refreshes hint to Korean ("ko")!
    now += 2 * 24 * 60 * 60 * 1000;
    await processQueuedMessage(
      makeJob({ userId: "8001", username: "cache_user", messageId: "redemption:cache-3" }),
      env,
      { now: () => now }
    );
    assert.equal(lookups, 2);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Resolved response language: Korean \(ko\)/);
    assert.match(gemini.bodies[2].systemInstruction.parts[0].text, /Include language introduction: false/);
  } finally {
    gemini.restore();
  }
});

test("Scenario 14: existing viewer with chat history and no viewer_language_state row stays backward-compatible without intro or Twitch lookup", async () => {
  const { sqlite, db } = createSqliteD1();
  // Simulate an existing viewer from before language adaptation existed.
  sqlite.prepare(`
    INSERT INTO chat_messages (message_id, platform, channel_id, username, message_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run("old-msg-1", "twitch", "100000001", "legacy_viewer", "สวัสดีค่าทุกคน", Date.now() - 600_000);

  let twitchLookups = 0;
  const gemini = mockGeminiFetch("ขอบคุณค่า~");

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { twitchLookups++; return { ok: true, broadcasterLanguage: "ja" }; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const job = makeJob({ userId: "9001", username: "legacy_viewer", messageId: "redemption:legacy-1" });
    await processQueuedMessage(job, env);
    assert.deepEqual(job.actions, [["ack"]]);
    assert.equal(twitchLookups, 0);
    const sys = gemini.bodies[0].systemInstruction.parts[0].text;
    assert.match(sys, /Resolved response language: Thai \(th\)/);
    assert.match(sys, /Language source: user_history/);
    assert.match(sys, /Include language introduction: false/);

    // Backfilled into viewer_language_state so it persists beyond 24h chat_messages retention.
    const state = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "9001" });
    assert.equal(state?.establishedLanguage, "th");
  } finally {
    gemini.restore();
  }
});

test("Scenario 15: feature disabled preserves exact legacy behavior with zero viewer state or Twitch lookups", async () => {
  let twitchLookups = 0;
  const sqlStatements = [];
  const gemini = mockGeminiFetch("ไฮไฮค่า~");

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "false",
      CHAT_MEMORY_DB: {
        prepare(sql) {
          sqlStatements.push(sql);
          return {
            bind() { return this; },
            async run() { return { meta: { changes: 0 } }; },
            async all() { return { results: [] }; }
          };
        }
      },
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { twitchLookups++; return { ok: true, broadcasterLanguage: "ja" }; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const job = makeJob({ userId: "9901", username: "disabled_test", messageId: "redemption:disabled-1" });
    await processQueuedMessage(job, env);
    assert.deepEqual(job.actions, [["ack"]]);
    assert.equal(twitchLookups, 0);
    assert.ok(!sqlStatements.some(sql => sql.includes("viewer_language_state")));
    const sys = gemini.bodies[0].systemInstruction.parts[0].text;
    assert.doesNotMatch(sys, /LANGUAGE ADAPTATION CONTEXT/);
    assert.match(sys, /Required response language: Thai\./);
  } finally {
    gemini.restore();
  }
});

test("Passive viewers / ordinary chat never trigger Twitch broadcast language lookups or viewer_language_state writes", async () => {
  const { db } = createSqliteD1();
  let twitchLookups = 0;
  let geminiCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    geminiCalled = true;
    throw new Error("should not call Gemini for ordinary chat");
  };

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { twitchLookups++; return { ok: true, broadcasterLanguage: "ja" }; },
        async deliverReply() { throw new Error("should not deliver for ordinary chat"); }
      }
    });

    const passiveJob = makeMentionJob("hello everyone!", {
      userId: "9999",
      username: "passive_lurker",
      messageId: "msg-lurk-1"
    });
    await processQueuedMessage(passiveJob, env);
    assert.deepEqual(passiveJob.actions, [["ack"]]);
    assert.equal(twitchLookups, 0);
    assert.equal(geminiCalled, false);
    const state = await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "9999" });
    assert.equal(state, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Multilingual support beyond Thai/English/Japanese, non-Gemini localized fallback, length preservation, and privacy deletion", async () => {
  assert.deepEqual(identifyAdaptedLanguage("안녕하세요 봇!"), { code: "ko", name: "Korean" });
  assert.deepEqual(identifyAdaptedLanguage("Cảm ơn bạn nhiều lắm!"), { code: "vi", name: "Vietnamese" });
  assert.deepEqual(normalizeLanguageSpec("es"), { code: "es", name: "Spanish" });
  assert.deepEqual(normalizeLanguageSpec("zh-tw"), { code: "zh", name: "Chinese" });
  assert.equal(evaluateBroadcastLanguageHint("fr", "th").usable, true);
  assert.equal(evaluateBroadcastLanguageHint("en", "th").usable, false);
  assert.equal(evaluateBroadcastLanguageHint("en", "en").usable, true);

  // Non-Gemini localized fallback includes meaningful response + bridge intro, never emoji-only.
  const fallbackJa = buildNonGeminiFallbackReply({
    isRedemption: true,
    rewardTitle: "Headpat",
    username: "viewer_aaa",
    maxLength: 250,
    adaptation: {
      enabled: true,
      resolvedLanguage: "Japanese",
      resolvedLanguageCode: "ja",
      source: "twitch_broadcast_language",
      confidence: "unconfirmed",
      established: false,
      includeIntroduction: true,
      bridgeLanguage: "English",
      bridgeLanguageCode: "en"
    }
  });
  assert.match(fallbackJa, /ありがとう/);
  assert.match(fallbackJa, /language/i);
  assert.ok(Array.from(fallbackJa).length <= 250);

  // Length preservation: shorten/drop optional intro before truncating meaningful event response.
  const longMain = "ขอบคุณที่แวะมาทักทายนะคุณ aaa~ ดีใจมากเลยที่ได้คุยกันในแชทวันนี้ด้วยกันนะ 😊";
  const longIntro = "Sorry if this isn't a language you speak! Feel free to talk to me in whichever language you're comfortable with and I'll do my very best to adapt to you~";
  const boundedShortIntro = composeBoundedReply(longMain, longIntro, 115, "en");
  assert.ok(boundedShortIntro.startsWith(longMain), "meaningful Thai response must be preserved intact");
  assert.ok(Array.from(boundedShortIntro).length <= 115);

  const boundedDropIntro = composeBoundedReply(longMain, longIntro, 80, "en");
  assert.equal(boundedDropIntro, longMain);

  const geminiOverlong = `${longMain} ${longIntro}`;
  const fitted = enforceLengthWithIntroductionPreservation(geminiOverlong, {
    maxLength: 115,
    includeIntroduction: true,
    resolvedLanguageCode: "th",
    bridgeLanguageCode: "en"
  });
  assert.ok(fitted.startsWith(longMain), "Gemini overlong reply must preserve meaningful main response");
  assert.ok(Array.from(fitted).length <= 115);

  // Privacy deletion helper removes viewer_language_state row.
  const { db } = createSqliteD1();
  await upsertEstablishedLanguage(db, { platform: "twitch", channelId: "100000001", userId: "del-1" }, "ko", 1000);
  assert.equal(await deleteViewerLanguageState(db, { platform: "twitch", userId: "del-1" }), 1);
  assert.equal(await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "del-1" }), null);
});

test("ensureViewerLanguageStateTable memoizes DDL per database instance to avoid redundant D1 round-trips", async () => {
  const { db } = createSqliteD1();
  let ddlCount = 0;
  const countingDb = {
    prepare(sql) {
      if (/CREATE TABLE|CREATE INDEX/i.test(sql)) {
        ddlCount++;
      }
      return db.prepare(sql);
    }
  };

  const key = { platform: "twitch", channelId: "100000001", userId: "memo-1" };
  await loadViewerLanguageState(countingDb, key);
  await upsertEstablishedLanguage(countingDb, key, "th", 1000);
  await loadViewerLanguageState(countingDb, key);
  await deleteViewerLanguageState(countingDb, { platform: "twitch", userId: "memo-1" });

  // One CREATE TABLE + one CREATE INDEX for the entire DB instance lifetime.
  assert.equal(ddlCount, 2);
});

test("cold-start introduction replies receive a 350-char budget and 350 maxOutputTokens while normal replies stay at 250", async () => {
  const { db } = createSqliteD1();
  const delivered = [];
  const introReply =
    "ขอบคุณที่แวะมาคุยกันนะคุณ viewer_budget~ บอทดีใจมากๆ เลยที่ได้ทักทายและคุยเล่นกับทุกคนในแชทวันนี้ สู้ๆ ไปด้วยกันนะ 🎉 " +
    "Sorry if this isn't a language you speak! Feel free to talk to me in whichever language you're comfortable with and I'll do my very best to adapt to you anytime~";
  // Sanity check: introReply is between 250 and 350 chars.
  assert.ok(Array.from(introReply).length > 250 && Array.from(introReply).length <= 350);

  const longNormalReply = "a".repeat(310);
  const gemini = mockGeminiFetch((_body, callIndex) =>
    callIndex === 1 ? introReply : longNormalReply
  );

  try {
    const env = configuredEnv({
      LANGUAGE_ADAPTATION_ENABLED: "true",
      CHAT_MEMORY_DB: db,
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async getViewerBroadcastLanguage() { return { ok: true, broadcasterLanguage: null, status: 200, reason: "empty" }; },
        async deliverReply(payload) { delivered.push(payload.text); return { delivered: true, duplicate: false }; }
      }
    });

    // 1. Cold-start redemption with introduction -> 350-char budget + 350 maxOutputTokens.
    const coldJob = makeJob({ userId: "budget-1", username: "viewer_budget", messageId: "redemption:budget-1" });
    await processQueuedMessage(coldJob, env);
    assert.equal(gemini.bodies[0].generationConfig.maxOutputTokens, 350);
    assert.equal(delivered[0], introReply, "full cold-start reply + intro under 350 chars should be preserved intact");

    // 2. Subsequent normal reply (no introduction) -> stays capped at 250 chars & 250 maxOutputTokens.
    const normalJob = makeMentionJob("@example_bot Hello ExampleBot!", {
      userId: "budget-1",
      username: "viewer_budget",
      messageId: "msg-budget-2"
    });
    await processQueuedMessage(normalJob, env);
    assert.equal(gemini.bodies[1].generationConfig.maxOutputTokens, 250);
    assert.equal(Array.from(delivered[1]).length, 250);
  } finally {
    gemini.restore();
  }
});

test("scheduled daily cleanup purges viewer_language_state rows inactive for more than 180 days while keeping active rows", async () => {
  const { db } = createSqliteD1();
  const now = Date.now();
  const staleAt = now - VIEWER_LANGUAGE_STATE_RETENTION_MS - 86_400_000;
  const freshAt = now - 30 * 86_400_000;

  await upsertEstablishedLanguage(db, { platform: "twitch", channelId: "100000001", userId: "stale-user" }, "ja", staleAt);
  await upsertEstablishedLanguage(db, { platform: "twitch", channelId: "100000001", userId: "active-user" }, "th", freshAt);

  // Direct helper check with deterministic clock.
  const deletedDirect = await purgeExpiredViewerLanguageState(db, VIEWER_LANGUAGE_STATE_RETENTION_MS, now);
  assert.equal(deletedDirect, 1);
  assert.equal(await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "stale-user" }), null);
  assert.equal((await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "active-user" }))?.establishedLanguage, "th");

  // Scheduled cron integration check (runs even when MODULE_MEMORY_CLEANUP is disabled if adaptation is enabled).
  await upsertEstablishedLanguage(db, { platform: "twitch", channelId: "100000001", userId: "stale-cron" }, "en", staleAt);
  const env = configuredEnv({
    MODULE_MEMORY_CLEANUP: "disabled",
    LANGUAGE_ADAPTATION_ENABLED: "true",
    CHAT_MEMORY_DB: db
  });
  await workerCore.scheduled({}, env);
  assert.equal(await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "stale-cron" }), null);
  assert.equal((await loadViewerLanguageState(db, { platform: "twitch", channelId: "100000001", userId: "active-user" }))?.establishedLanguage, "th");
});
