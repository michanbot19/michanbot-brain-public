import test from "node:test";
import assert from "node:assert/strict";
import * as typedUtils from "../src/utils.ts";


test("normalization retains shared-chat source fields and native reply", () => {
  const normalized = typedUtils.normalizeMessage({
    platform: "twitch", channelId: "channel", userId: 123,
    username: "viewer", messageId: "m1", text: "hello",
    languageText: "", sharedChat: true, sourceChannelId: "origin",
    sourceChannelLogin: "otherstream", sourceMessageId: "source-message",
    reply: {
      parentMessageId: "parent",
      parentMessageText: "  こんにちは  ",
      parentUserId: "4",
      parentUsername: "x".repeat(60),
      threadMessageId: "thread",
      threadUserId: "  77  ",
      threadUsername: "  " + "y".repeat(60) + "  "
    },
    context: [{ username: "user", text: "text" }]
  });
  assert.equal(normalized.userId, "123");
  assert.equal(normalized.languageText, "");
  assert.equal(normalized.sharedChat, true);
  assert.equal(normalized.sourceChannelId, "origin");
  assert.equal(normalized.sourceChannelLogin, "otherstream");
  assert.equal(normalized.sourceMessageId, "source-message");
  assert.equal(normalized.reply.parentMessageText, "こんにちは");
  assert.equal(normalized.reply.parentUsername.length, 50);
  assert.equal(normalized.reply.threadMessageId, "thread");
  assert.equal(normalized.reply.threadUserId, "77");
  assert.equal(normalized.reply.threadUsername.length, 50);
  assert.equal(normalized.context.length, 1);
});

test("reply text and optional input normalization preserve old fallback behavior", () => {
  const message = {
    platform: "twitch", channelId: "channel", userId: "123",
    username: "viewer", messageId: "m1", text: "hello"
  };
  assert.deepEqual(typedUtils.normalizeMessage(message).context, []);
  assert.equal(typedUtils.normalizeMessage(message).reply, null);
  assert.equal(typedUtils.normalizeMessage(message).supplementaryContext, null);
  assert.equal(typedUtils.normalizeMessage({
    ...message, supplementaryContext: "   "
  }).supplementaryContext, null);
  assert.equal(typedUtils.normalizeMessage({
    ...message, supplementaryContext: "  Supplementary item: meaning  "
  }).supplementaryContext, "Supplementary item: meaning");
  assert.equal(typedUtils.normalizeMessage({
    ...message, reply: { parentMessageText: " ".repeat(40) }
  }).reply, null);
  assert.equal(typedUtils.normalizeMessage({
    ...message, reply: { parentMessageText: "a".repeat(1200) }
  }).reply.parentMessageText.length, 1000);
  assert.equal(typedUtils.normalizeMessage(message).sourceChannelId, "channel");
  assert.equal(typedUtils.normalizeMessage(message).sourceMessageId, "m1");
  assert.throws(() => typedUtils.normalizeMessage(null), /Invalid message/);
  assert.throws(() => typedUtils.normalizeMessage({ ...message, text: " " }), /Missing required/);
});

test("mention matching retains exact Twitch handle behavior", () => {
  assert.equal(typedUtils.isTwitchMention("@example_bot hi", "example_bot"), true);
  assert.equal(typedUtils.isTwitchMention("@example_botextra hi", "example_bot"), false);
  assert.equal(typedUtils.isTwitchMention("example_bot hi", "example_bot"), false);
});

test("response and error helpers keep public response behavior", async () => {
  const result = typedUtils.jsonResponse({ ok: true }, 201);
  assert.equal(result.status, 201);
  assert.equal(result.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal(typedUtils.errorMessage(new Error("failure")), "failure");
  assert.equal(typedUtils.errorMessage("failure"), "failure");
  await typedUtils.sleep(0);
});
