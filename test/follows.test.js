import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMessage } from "../src/utils.ts";
import { processQueuedMessage } from "../src/queue.ts";
import { configuredEnv } from "./helpers/config.js";

function makeFollowJob(overrides = {}) {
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
        userId: "viewer-77",
        username: "new_fan",
        text: "[New follower]",
        languageText: "",
        messageId: "follow:viewer-77:2026-12-17T10:00:00.000Z",
        follow: {
          followedAt: "2026-12-17T10:00:00.000Z",
          prompt: "Welcome the new follower warmly in one short sentence."
        },
        context: [],
        ...overrides
      }
    },
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

function makeEnv({ sqlCalls, delivered, userHistory = [] }) {
  return configuredEnv({
    CHAT_MEMORY_DB: {
      prepare(sql) {
        sqlCalls.push(sql);
        return {
          bind() {
            return {
              async run() { return { meta: { changes: 1 } }; },
              async all() {
                if (sql.includes("LOWER(username)")) {
                  return { results: userHistory };
                }
                return { results: [{ username: "other_viewer", message_text: "nice stream!" }] };
              }
            };
          }
        };
      }
    },
    MICHANBOT_TWITCH: {
      async getBrainInstructions() { return "Twitch rules"; },
      async deliverReply(payload) {
        delivered.push(payload);
        return { delivered: true, duplicate: false };
      }
    }
  });
}

test("normalizeMessage validates follow metadata and keeps redemption precedence", () => {
  const base = {
    platform: "twitch",
    channelId: "100000001",
    userId: "123",
    username: "viewer",
    messageId: "follow:123:t",
    text: "[New follower]",
    languageText: ""
  };

  const valid = normalizeMessage({
    ...base,
    follow: { followedAt: " 2026-12-17T10:00:00Z ", prompt: "  Welcome them!  " }
  });
  assert.deepEqual(valid.follow, { followedAt: "2026-12-17T10:00:00Z", prompt: "Welcome them!" });

  const missingPrompt = normalizeMessage({ ...base, follow: { followedAt: "t", prompt: "  " } });
  assert.equal(missingPrompt.follow, undefined);

  const both = normalizeMessage({
    ...base,
    redemption: { redemptionId: "r1", rewardId: "rw1", rewardTitle: "hihi", prompt: "Greet" },
    follow: { followedAt: "t", prompt: "Welcome" }
  });
  assert.ok(both.redemption);
  assert.equal(both.follow, undefined);
});

test("new follower greeting bypasses @mention, skips chat memory write, and delivers a reply", async () => {
  const sqlCalls = [];
  const geminiBodies = [];
  const delivered = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    geminiBodies.push(JSON.parse(options.body));
    return Response.json({
      candidates: [{ content: { parts: [{ text: "ยินดีต้อนรับค่า~" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6 }
    });
  };

  try {
    const env = makeEnv({ sqlCalls, delivered });
    const job = makeFollowJob();
    await processQueuedMessage(job, env);

    assert.deepEqual(job.actions, [["ack"]]);
    assert.ok(!sqlCalls.some(sql => sql.includes("INSERT")), "follow must not write synthetic text to chat_messages");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].messageId, "follow:viewer-77:2026-12-17T10:00:00.000Z");
    assert.equal(delivered[0].username, "new_fan");
    assert.equal(delivered[0].text, "ยินดีต้อนรับค่า~");

    const systemText = geminiBodies[0].systemInstruction.parts[0].text;
    const userText = geminiBodies[0].contents[0].parts[0].text;
    // Other viewers' English chat must not drive the greeting language.
    assert.match(systemText, /Required response language: Thai\./);
    assert.match(userText, /TWITCH NEW FOLLOWER:/);
    assert.match(userText, /@new_fan just followed the channel/);
    assert.match(userText, /Welcome the new follower warmly in one short sentence\./);
    assert.doesNotMatch(userText, /Current viewer message:/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("new follower greeting uses the follower's own past chat language when known", async () => {
  const sqlCalls = [];
  const geminiBodies = [];
  const delivered = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    geminiBodies.push(JSON.parse(options.body));
    return Response.json({
      candidates: [{ content: { parts: [{ text: "Welcome aboard!" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4 }
    });
  };

  try {
    const env = makeEnv({
      sqlCalls,
      delivered,
      userHistory: [{ username: "new_fan", message_text: "hello everyone, love this stream" }]
    });
    await processQueuedMessage(makeFollowJob(), env);

    assert.equal(delivered.length, 1);
    const systemText = geminiBodies[0].systemInstruction.parts[0].text;
    assert.match(systemText, /Required response language: English\./);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
