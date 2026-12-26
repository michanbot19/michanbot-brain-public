import test from "node:test";
import assert from "node:assert/strict";

import * as typedGemini from "../src/gemini.ts";
import * as typedGeneric from "../src/generic-generation.ts";
import * as typedContext from "../src/contextual-generation.ts";




test("generic generation rejects invalid input before calling external services", async () => {
  await assert.rejects(typedGeneric.generateGenericText({ prompt: "" }, {}), /Invalid generic generation prompt/);
  await assert.rejects(typedGeneric.generateGenericText({ prompt: "hi", language: "Klingon" }, {}), /Unsupported response language/);
});

test("Twitch generator retains required normalized message validation", async () => {
  await assert.rejects(typedGemini.generateReply({ platform: "twitch" }, {}), /Missing required message fields/);
});

test("contextual RPC preserves its bounded history tool allowlist", () => {
  assert.deepEqual(typedContext.HISTORY_TOOLS, ["get_recent_messages", "get_reply_parent"]);
  assert.equal(typeof typedContext.startContextualReply, "function");
  assert.equal(typeof typedContext.finishContextualReply, "function");
});
