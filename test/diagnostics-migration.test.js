import test from "node:test";
import assert from "node:assert/strict";
import * as typed from "../src/diagnostics.ts";


test("structured events preserve allowlisted metadata and redact sensitive content", () => {
  const original = console.log;
  const events = [];
  console.log = value => events.push(JSON.parse(value));
  try {
    typed.logBotEvent("reply_completed", {
      messageId: "message-id",
      status: 200,
      success: true,
      stage: "delivery",
      secret: "NEVER_LOG_THIS",
      text: "PRIVATE_CHAT_TEXT",
      apiKey: "NEVER_LOG_THIS_EITHER",
      model: "m".repeat(300),
      retryDelaySeconds: null,
      nested: { ignored: true }
    });
  } finally {
    console.log = original;
  }
  assert.equal(events.length, 1);
  const entry = events[0];
  assert.equal(entry.component, "michanbot-brain");
  assert.equal(entry.event, "reply_completed");
  assert.ok(!Number.isNaN(Date.parse(entry.timestamp)));
  assert.equal(entry.messageId, "message-id");
  assert.equal(entry.status, 200);
  assert.equal(entry.success, true);
  assert.equal(entry.stage, "delivery");
  assert.equal(entry.model.length, 250);
  for (const key of ["secret", "text", "apiKey", "nested", "retryDelaySeconds"]) {
    assert.equal(Object.hasOwn(entry, key), false, key);
  }
});

test("errors keep the original error output channel and event format", () => {
  const original = console.error;
  const entries = [];
  console.error = value => entries.push(JSON.parse(value));
  try {
    typed.logBotError("failure", {
      reason: "kv_error",
      retryable: true,
      attempt: 3,
      messageId: "m2",
      unsafe: "do not log"
    });
  } finally {
    console.error = original;
  }
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, "failure");
  assert.equal(entries[0].reason, "kv_error");
  assert.equal(entries[0].retryable, true);
  assert.equal(entries[0].attempt, 3);
  assert.equal(entries[0].messageId, "m2");
  assert.equal(entries[0].unsafe, undefined);
});
