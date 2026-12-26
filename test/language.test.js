import test from "node:test";
import assert from "node:assert/strict";
import { detectReplyLanguage } from "../src/gemini.ts";
import { identifyLanguage, needsUserLanguageHistory } from "../src/language.ts";
import { assertBrainEnvironment, readDefaultLanguage } from "../src/environment.ts";
import { processQueuedMessage } from "../src/queue.ts";
import { normalizeMessage } from "../src/utils.ts";
import { configuredEnv } from "./helpers/config.js";

test("emote-only messages inherit recent meaningful chat language", () => {
  const input = normalizeMessage({
    platform: "twitch", channelId: "100000001",
    userId: "123", username: "viewer", messageId: "m1",
    text: "@example_bot Kappa", languageText: "@example_bot "
  });
  assert.equal(
    detectReplyLanguage(input.languageText, [{ text: "สวัสดีจ้า" }], null, "example_bot"),
    "Thai"
  );
});

test("emote-only replies inherit the native parent language first", () => {
  assert.equal(detectReplyLanguage("", [
    { text: "Hello" }
  ], { parentMessageText: "こんにちは" }), "Japanese");
});

test("mixed language and emote uses the actual words", () => {
  assert.equal(detectReplyLanguage("Hello ", [
    { text: "สวัสดี" }
  ]), "English");
});

test("emote-only without context defaults to Thai and supports configurable defaultLanguage", () => {
  assert.equal(detectReplyLanguage(""), "Thai");
  assert.equal(detectReplyLanguage("", [], null, "example_bot", { defaultLanguage: "English" }), "English");
  assert.equal(detectReplyLanguage("", [], null, "example_bot", { defaultLanguage: "Japanese" }), "Japanese");
});

test("Thai-style laughter defaults to Thai even after unrelated English chat", () => {
  assert.equal(detectReplyLanguage("5555"), "Thai");
  assert.equal(detectReplyLanguage("5555+", [{ username: "other", text: "nice stream" }]), "Thai");
});

test("explicit language override takes highest precedence for redemptions and special events", () => {
  assert.equal(
    detectReplyLanguage("Hello everyone", [{ username: "viewer", text: "Hello" }], null, "example_bot", {
      explicitLanguage: "Thai",
      username: "viewer"
    }),
    "Thai"
  );
  const normalized = normalizeMessage({
    platform: "twitch", channelId: "100000001",
    userId: "123", username: "viewer", messageId: "r1",
    text: "hihi", languageText: "", replyLanguage: "Japanese"
  });
  assert.equal(normalized.replyLanguage, "Japanese");
  const invalidOverride = normalizeMessage({
    platform: "twitch", channelId: "100000001",
    userId: "123", username: "viewer", messageId: "r2",
    text: "hihi", languageText: "", replyLanguage: "Klingon"
  });
  assert.equal(invalidOverride.replyLanguage, null);
});

test("mentions, URLs, !commands, camelCase/underscore emotes, and neutral slang do not force English", () => {
  const neutralSamples = [
    "@example_streamer @someone",
    "https://twitch.tv/example_streamer",
    "!lurk @example_bot",
    "!so example_streamer",
    "sampleHi sampleLove",
    "sample_wave PogChamp peepoHappy",
    "gg wp o7",
    "hihi!",
    "hi",
    "KEKW LULW Sadge",
    "5555"
  ];
  for (const sample of neutralSamples) {
    assert.equal(identifyLanguage(sample, { botLogin: "example_bot" }), null, sample);
  }
  assert.equal(identifyLanguage("hi there!", { botLogin: "example_bot" }), "English");
  assert.equal(identifyLanguage("ดู stream วันนี้สนุกมาก", { botLogin: "example_bot" }), "Thai");
  assert.equal(identifyLanguage("かわいい stream!", { botLogin: "example_bot" }), "Japanese");
});

test("author's own chat history takes precedence over another viewer's recent message", () => {
  // Thai regular redeems 1-click "hihi" (empty languageText) right after someone else says English.
  assert.equal(
    detectReplyLanguage(
      "",
      [
        { username: "thai_fan", text: "สวัสดีค่า" },
        { username: "eng_viewer", text: "nice art!" }
      ],
      null,
      "example_bot",
      { username: "Thai_Fan" }
    ),
    "Thai"
  );

  // User spoke earlier (outside 5-minute channel context), supplied via wider userHistory.
  assert.equal(
    detectReplyLanguage(
      "",
      [{ username: "thai_fan", text: "สวัสดีค่า" }],
      null,
      "example_bot",
      {
        username: "jp_viewer",
        userHistory: [
          { username: "jp_viewer", text: "こんにちは！" },
          { username: "jp_viewer", text: "sampleHi" }
        ]
      }
    ),
    "Japanese"
  );
});

test("channel context uses majority vote over recent meaningful messages and ignores noise", () => {
  // 2 Thai vs 1 stray English + noise (!lurk, emote, gg) -> Thai wins.
  assert.equal(
    detectReplyLanguage(
      "",
      [
        { username: "u1", text: "สวัสดีครับ" },
        { username: "u2", text: "วาดสวยมาก" },
        { username: "u3", text: "nice drawing!" },
        { username: "u4", text: "!lurk" },
        { username: "u5", text: "sampleHi" },
        { username: "u6", text: "gg" }
      ],
      null,
      "example_bot",
      { username: "new_viewer" }
    ),
    "Thai"
  );

  // Tie between Thai and English breaks in favor of most recent meaningful message.
  assert.equal(
    detectReplyLanguage(
      "",
      [
        { username: "u1", text: "สวัสดีครับ" },
        { username: "u2", text: "nice drawing!" }
      ],
      null,
      "example_bot",
      { username: "new_viewer" }
    ),
    "English"
  );
});

test("needsUserLanguageHistory avoids extra D1 lookups when language is already known", () => {
  assert.equal(needsUserLanguageHistory("Hello", [], null, "example_bot", { username: "v1" }), false);
  assert.equal(needsUserLanguageHistory("", [], null, "example_bot", { username: "v1", explicitLanguage: "Thai" }), false);
  assert.equal(needsUserLanguageHistory("", [], { parentMessageText: "สวัสดี" }, "example_bot", { username: "v1" }), false);
  assert.equal(needsUserLanguageHistory("5555", [], null, "example_bot", { username: "v1" }), false);
  assert.equal(
    needsUserLanguageHistory("", [{ username: "v1", text: "สวัสดี" }], null, "example_bot", { username: "v1" }),
    false
  );
  // Emote-only or 1-click redemption where user hasn't spoken in the 5-minute channel window -> true.
  assert.equal(
    needsUserLanguageHistory("", [{ username: "other", text: "Hello" }], null, "example_bot", { username: "v1" }),
    true
  );
});

test("DEFAULT_LANGUAGE env var is optional, defaults to Thai, and rejects invalid values", () => {
  assert.equal(readDefaultLanguage({}), "Thai");
  assert.equal(readDefaultLanguage({ DEFAULT_LANGUAGE: "English" }), "English");
  assert.equal(readDefaultLanguage({ DEFAULT_LANGUAGE: "Japanese" }), "Japanese");
  assert.throws(() => readDefaultLanguage({ DEFAULT_LANGUAGE: "French" }), /DEFAULT_LANGUAGE/);
  assert.throws(() => assertBrainEnvironment(configuredEnv({ DEFAULT_LANGUAGE: "French" })), /DEFAULT_LANGUAGE/);
});

test("queue pipeline loads wider user language history for emote-only mentions and replies in user's language", async () => {
  const queries = [];
  const geminiBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    geminiBodies.push(JSON.parse(options.body));
    return Response.json({
      candidates: [{ content: { parts: [{ text: "こんにちは！" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 }
    });
  };

  try {
    const env = configuredEnv({
      CHAT_MEMORY_DB: {
        prepare(sql) {
          queries.push(sql);
          return {
            bind() {
              return {
                async run() { return { meta: { changes: 1 } }; },
                async all() {
                  if (sql.includes("LOWER(username)")) {
                    return { results: [{ username: "jp_fan", message_text: "こんにちは！" }] };
                  }
                  return { results: [{ username: "other", message_text: "Hello everyone" }] };
                }
              };
            }
          };
        }
      },
      MICHANBOT_TWITCH: {
        async getBrainInstructions() { return "Twitch rules"; },
        async deliverReply() { return { delivered: true, duplicate: false }; }
      }
    });

    const actions = [];
    await processQueuedMessage({
      attempts: 1,
      body: {
        version: 1,
        message: {
          platform: "twitch",
          channelId: "100000001",
          userId: "jp1",
          username: "jp_fan",
          text: "@example_bot hihi",
          languageText: "@example_bot hihi",
          messageId: "m-hihi",
          context: []
        }
      },
      ack() { actions.push("ack"); },
      retry() { actions.push("retry"); }
    }, env);

    assert.deepEqual(actions, ["ack"]);
    assert.ok(queries.some(sql => sql.includes("LOWER(username)")), "wider user language query ran");
    assert.match(geminiBodies[0].systemInstruction.parts[0].text, /Required response language: Japanese\./);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

