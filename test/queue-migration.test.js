import test from "node:test";
import assert from "node:assert/strict";
import * as typed from "../src/queue.ts";


test("compatibility aliases retain their original function identity", () => {
  assert.strictEqual(typed.processBrainQueueMessage, typed.processQueuedMessage);
  assert.strictEqual(typed.consumeQueue, typed.handleQueue);
  assert.strictEqual(typed.processQueueBatch, typed.handleQueue);
});

test("non-Twitch messages are acknowledged without triggering generation", async () => {
  const events = [];
  const job = {
    body: { version: 1, message: {
      platform: "discord",
      channelId: "other-platform",
      userId: "viewer-id",
      username: "viewer",
      text: "@example_bot hi",
      messageId: "m1"
    } },
    attempts: 1,
    ack() { events.push("ack"); },
    retry() { events.push("retry"); }
  };
  await typed.processQueuedMessage(job, { TWITCH_BROADCASTER_ID: "100000001", TWITCH_BOT_ID: "200000002" });
  assert.deepEqual(events, ["ack"]);
});

test("invalid and legacy unversioned queue payloads are acknowledged without accessing providers", async () => {
  for (const body of [
    { version: 99 },
    { broadcasterId: "100000001", chatterId: "123", username: "viewer", text: "@example_bot hi", messageId: "legacy-1" }
  ]) {
    const actions = [];
    const job = {
      body,
      attempts: 1,
      ack() { actions.push("ack"); },
      retry() { actions.push("retry"); }
    };
    await typed.processQueuedMessage(job, {});
    assert.deepEqual(actions, ["ack"]);
  }
});
