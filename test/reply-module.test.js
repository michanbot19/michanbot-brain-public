import test from "node:test";
import assert from "node:assert/strict";
import { createTwitchReplyModule } from "../src/modules/reply.ts";

const input = {
  platform: "twitch",
  channelId: "100000001",
  userId: "123",
  username: "viewer",
  messageId: "message-1",
  text: "@example_bot hello",
  context: []
};

test("default module delegates unchanged input and env to existing generator", async () => {
  const env = { MODULE_TWITCH_REPLY: "gemini" };
  const calls = [];
  const generator = async (receivedInput, receivedEnv) => {
    calls.push([receivedInput, receivedEnv]);
    return { text: "hello!", model: "model-one" };
  };
  const module = createTwitchReplyModule(env, generator);
  assert.deepEqual(await module.generate(input), { text: "hello!", model: "model-one" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], input);
  assert.equal(calls[0][1], env);
});

test("empty memory history does not prevent generation", async () => {
  const module = createTwitchReplyModule({ MODULE_TWITCH_REPLY: "gemini" }, async given => {
    assert.deepEqual(given.context, []);
    return { text: "สวัสดี", model: "model-one" };
  });
  assert.equal((await module.generate(input)).text, "สวัสดี");
});

test("required reply module cannot be disabled or silently misconfigured", () => {
  const generator = async () => ({ text: "ok", model: "test" });
  for (const selection of ["disabled", "typo", ""]) {
    assert.throws(
      () => createTwitchReplyModule({ MODULE_TWITCH_REPLY: selection }, generator),
      /MODULE_TWITCH_REPLY/
    );
  }
});

test("generator errors propagate to the unchanged queue retry policy", async () => {
  const module = createTwitchReplyModule({ MODULE_TWITCH_REPLY: "gemini" }, async () => {
    const error = new Error("Gemini unavailable");
    error.status = 503;
    throw error;
  });
  await assert.rejects(module.generate(input), error => error.status === 503);
});
