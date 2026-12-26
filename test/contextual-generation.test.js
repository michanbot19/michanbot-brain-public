import test from "node:test";
import assert from "node:assert/strict";
import {
  startContextualReply, finishContextualReply,
  interpretModelResponse, sanitizeContext
} from "../src/contextual-generation.ts";

const base = { prompt: "Member: Mi\nMessage: What about that?", language: "English", maxLength: 250 };
function env() {
  return {
    GEMINI_MODEL: "test-primary",
    GEMINI_FALLBACK_MODEL: "test-fallback",
    GEMINI_API_KEY: "test-secret",
    MODULE_QUOTA: "gemini-kv",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MICHANBOT_CONFIG: {
      get: async key => key === "gemini:persona:core" ? "Cute, honest ExampleBot" : null,
      put: async () => {}
    },
    USER_RATE_LIMITER: { limit: async () => ({ success: true }) },
    CHANNEL_RATE_LIMITER: { limit: async () => ({ success: true }) }
  };
}
const response = parts => Response.json({
  candidates: [{ content: { role: "model", parts } }]
});
const called = { functionCall: { name: "get_recent_messages", args: { limit: 25 } } };

test("standalone response does not request message history", async () => {
  let calls = 0;
  const result = await startContextualReply(base, env(), async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(body.toolConfig.functionCallingConfig.mode, "AUTO");
    assert.equal(body.contents.length, 1);
    assert.equal(body.tools[0].functionDeclarations.length, 2);
    return response([{ text: "Hello!" }]);
  });
  assert.equal(calls, 1);
  assert.equal(result.text, "Hello!");
  assert.equal(result.toolCall, undefined);
});

test("Gemini tool call is validated and limited to 12 recent messages", async () => {
  const result = await startContextualReply(base, env(),
    async () => response([called]));
  assert.equal(result.toolCall.name, "get_recent_messages");
  assert.equal(result.toolCall.args.limit, 12);
  assert.equal(result.model, "test-primary");
  assert.ok(result.modelContent.parts[0].functionCall);
});

test("reply-parent tool call accepts no caller-provided channel ID", () => {
  const result = interpretModelResponse({ candidates: [{ content: { parts: [{
    functionCall: { name: "get_reply_parent", args: { channelId: "evil" } }
  }] } }] }, "test-primary", 250, true);
  assert.deepEqual(result.toolCall, { name: "get_reply_parent", args: {} });
});

test("completion sends only bounded tool result and disables extra tool calls", async () => {
  const first = await startContextualReply(base, env(),
    async () => response([called]));
  const result = await finishContextualReply({
    ...base, model: first.model,
    toolCall: first.toolCall,
    modelContent: first.modelContent,
    messages: Array.from({ length: 30 }, (_, i) => ({ author: "friend", text: "a".repeat(900) + i }))
  }, env(), async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.toolConfig.functionCallingConfig.mode, "NONE");
    assert.equal(body.contents.length, 3);
    const history = body.contents[2].parts[0].functionResponse.response.messages;
    assert.equal(history.length, 12);
    assert.equal(history[0].text.length, 500);
    return response([{ text: "We were talking about drawing." }]);
  });
  assert.equal(result.text, "We were talking about drawing.");
});

test("malicious continuation is rejected before API request", async () => {
  await assert.rejects(finishContextualReply({
    ...base, model: "test-primary",
    toolCall: { name: "get_any_channel" },
    modelContent: { parts: [{ functionCall: { name: "get_any_channel" } }] },
    messages: []
  }, env(), async () => { throw new Error("must not call"); }), /Invalid context continuation/);
});

test("untrusted context is sanitized and not sent automatically", () => {
  assert.deepEqual(sanitizeContext([{ author: "X", text: "test" }]), [{ author: "X", text: "test" }]);
  assert.deepEqual(sanitizeContext([]), []);
});

test("429 primary model switches to fallback and persists pause", async () => {
  const e = env();
  let paused = 0;
  e.MICHANBOT_CONFIG.put = async () => { paused++; };
  const models = [];
  const result = await startContextualReply(base, e, async (url) => {
    models.push(url);
    if (url.includes("test-primary")) {
      return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 });
    }
    return response([{ text: "Fallback!" }]);
  });
  assert.equal(result.text, "Fallback!");
  assert.equal(paused, 1);
  assert.equal(models.length, 2);
});

test("invalid prompt rejected before loading personality", async () => {
  await assert.rejects(startContextualReply({ ...base, prompt: "" }, env()), /Invalid context generation input/);
});
