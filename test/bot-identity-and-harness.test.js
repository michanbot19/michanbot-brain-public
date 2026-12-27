import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isTwitchMention, stripBotMentions } from "../src/utils.ts";
import { detectReplyLanguage } from "../src/gemini.ts";
import { normalizeBotLogin, assertBrainEnvironment, assertLegacyTwitchQueueEnvironment } from "../src/environment.ts";
import { processQueuedMessage } from "../src/queue.ts";
import { configuredEnv } from "./helpers/config.js";
import { runLocalHarness } from "../examples/local-harness.mjs";

test("BOT_LOGIN fails closed when malformed, is optional for standalone Brain, and required for legacy Queue", () => {
  assert.throws(() => normalizeBotLogin(undefined), /BOT_LOGIN.*wrangler\.jsonc/);
  assert.throws(() => normalizeBotLogin("  "), /BOT_LOGIN.*wrangler\.jsonc/);
  assert.throws(() => normalizeBotLogin("invalid handle with spaces!"), /BOT_LOGIN/);
  assert.doesNotThrow(() => assertBrainEnvironment(configuredEnv({ BOT_LOGIN: undefined })));
  assert.throws(() => assertBrainEnvironment(configuredEnv({ BOT_LOGIN: "bad handle!" })), /BOT_LOGIN/);
  assert.throws(() => assertLegacyTwitchQueueEnvironment(configuredEnv({ BOT_LOGIN: undefined })), /BOT_LOGIN/);

  assert.equal(normalizeBotLogin("@Custom_Bot1"), "custom_bot1");
  assert.throws(() => isTwitchMention("@example_bot hello", undefined), /BOT_LOGIN/);
  assert.equal(isTwitchMention("@custom_bot hello", "custom_bot"), true);
  assert.equal(isTwitchMention("@example_bot hello", "custom_bot"), false);
  assert.equal(stripBotMentions("  @Custom_Bot 5555  ", "custom_bot"), "5555");
  assert.equal(detectReplyLanguage("@Custom_Bot 5555", [], null, "custom_bot"), "Thai");
});

test("Twitch ! commands are ignored even when the bot is mentioned", async () => {

  let rateLimiterCalls = 0;
  let delivered = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Gemini must not be called for ! commands");
  };

  try {
    const env = configuredEnv({
      MODULE_MEMORY: "disabled",
      USER_RATE_LIMITER: { async limit() { rateLimiterCalls++; return { success: true }; } },
      CHANNEL_RATE_LIMITER: { async limit() { rateLimiterCalls++; return { success: true }; } },
      TWITCH_SERVICE: {
        async getBrainInstructions() { return "Twitch rules"; },
        async deliverReply() { delivered++; return { delivered: true }; }
      }
    });

    for (const text of ["!lurk @example_bot", "!so @example_bot", "!uptime"]) {
      const actions = [];
      await processQueuedMessage({
        attempts: 1,
        body: {
          version: 1,
          message: {
            platform: "twitch",
            channelId: "100000001",
            userId: "viewer-1",
            username: "viewer",
            text,
            messageId: "cmd-msg",
            context: []
          }
        },
        ack() { actions.push("ack"); },
        retry() { actions.push("retry"); }
      }, env);
      assert.deepEqual(actions, ["ack"], text);
    }

    assert.equal(rateLimiterCalls, 0, "! commands must not consume generation rate limits");
    assert.equal(delivered, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sample persona is neutral and does not expose private ExampleBot character lore", () => {
  const persona = readFileSync(new URL("../examples/sample-persona.txt", import.meta.url), "utf8");
  assert.ok(persona.length >= 100);
  assert.doesNotMatch(persona, /@example_private|twitch\.tv/i);
});

test("offline local harness exercises Twitch Queue, generic RPC, and Discord contextual RPC end to end", async () => {
  const result = await runLocalHarness();
  assert.equal(result.twitchDelivered.length, 1);
  assert.equal(result.twitchDelivered[0].username, "alice");
  assert.match(result.twitchDelivered[0].text, /Hello from sample_bot!/);
  assert.match(result.genericReply.text, /Hello from sample_bot!/);
  assert.equal(result.contextualReply.text, "Alice just greeted everyone!");
});
