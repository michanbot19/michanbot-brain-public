import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMessage, isTwitchMention } from "../src/utils.ts";
import { getModelCandidates, parseGeminiLimitError, GeminiError } from "../src/quota.ts";

function message(overrides = {}) {
  return {
    platform: "twitch",
    channelId: "100000001",
    userId: "123",
    username: "viewer",
    text: "Hello",
    messageId: "m1",
    ...overrides
  };
}

test("normalizes standard Twitch messages", () => {
  const result = normalizeMessage(message());
  assert.equal(result.platform, "twitch");
  assert.equal(result.text, "Hello");
  assert.deepEqual(result.context, []);
  assert.equal(result.reply, null);
});

test("preserves native Twitch Reply parent metadata", () => {
  const result = normalizeMessage(message({
    reply: {
      parentMessageText: "  こんにちは  ",
      parentUsername: "someone",
      parentMessageId: "p1"
    }
  }));
  assert.equal(result.reply.parentMessageText, "こんにちは");
  assert.equal(result.reply.parentUsername, "someone");
});

test("rejects empty messages and missing required fields", () => {
  assert.throws(() => normalizeMessage(message({ text: " " })));
  assert.throws(() => normalizeMessage(message({ messageId: "" })));
});

test("detects mentions only for the exact configured bot login", () => {
  assert.equal(isTwitchMention("@example_bot hi", "example_bot"), true);
  assert.equal(isTwitchMention("hi @example_bot!", "example_bot"), true);
  assert.equal(isTwitchMention("@example_botextra hi", "example_bot"), false);
  assert.equal(isTwitchMention("example_bot hi", "example_bot"), false);
});

test("model candidate selection de-duplicates identical models", () => {
  assert.deepEqual(getModelCandidates({
    GEMINI_MODEL: "same-model",
    GEMINI_FALLBACK_MODEL: "same-model"
  }), ["same-model"]);
});

test("detects daily quota failures from Google error details", () => {
  const result = parseGeminiLimitError(JSON.stringify({
    error: {
      details: [{
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{ quotaId: "RequestsPerDay" }]
      }]
    }
  }));
  assert.equal(result.reason, "daily");
});

test("parses RetryInfo seconds and nanoseconds", () => {
  const result = parseGeminiLimitError(JSON.stringify({
    error: {
      details: [{
        "@type": "type.googleapis.com/google.rpc.RetryInfo",
        retryDelay: { seconds: "2", nanos: 500000000 }
      }]
    }
  }));
  assert.equal(result.reason, "rate");
  assert.equal(result.retryDelaySeconds, 2.5);
});

test("invalid API error JSON falls back safely", () => {
  assert.deepEqual(parseGeminiLimitError("invalid"), {
    reason: "rate",
    retryDelaySeconds: null
  });
});

test("Gemini errors retain quota and retry metadata", () => {
  const error = new GeminiError(429, "limit", true, 90);
  assert.equal(error.status, 429);
  assert.equal(error.quotaExceeded, true);
  assert.equal(error.retryDelaySeconds, 90);
});
