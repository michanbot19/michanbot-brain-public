import test from "node:test";
import assert from "node:assert/strict";
import * as typed from "../src/memory.ts";

function fakeDatabase(rows = [], changes = 2) {
  const statements = [];
  return {
    statements,
    env: {
      CHAT_MEMORY_DB: {
        prepare(sql) {
          const call = { sql, bindings: [] };
          statements.push(call);
          const statement = {
            bind(...values) { call.bindings = values; return statement; },
            async run() { return { meta: { changes } }; },
            async all() { return { results: rows }; }
          };
          return statement;
        }
      }
    }
  };
}


test("save retains original SQL, bound columns, and Unicode-safe 500-character limit", async () => {
  const { env, statements } = fakeDatabase();
  await typed.saveChatMemory({
    messageId: "id1", platform: "twitch", channelId: "channel1",
    username: "viewer", text: "🌻".repeat(501)
  }, env);
  assert.match(statements[0].sql, /INSERT OR IGNORE INTO chat_messages/);
  assert.deepEqual(statements[0].bindings.slice(0, 4), [
    "id1", "twitch", "channel1", "viewer"
  ]);
  assert.equal(Array.from(statements[0].bindings[4]).length, 500);
  assert.ok(Number.isFinite(statements[0].bindings[5]));
});

test("load keeps ordering, channel isolation, exclusion, and 5-minute bound", async () => {
  const { env, statements } = fakeDatabase([
    { username: "new", message_text: "second" },
    { username: "old", message_text: "first" }
  ]);
  const before = Date.now();
  const result = await typed.loadChatMemory({
    messageId: "current", platform: "twitch", channelId: "channel1",
    username: "viewer", text: "hello"
  }, env);
  const after = Date.now();
  assert.deepEqual(result, [
    { username: "old", text: "first" },
    { username: "new", text: "second" }
  ]);
  assert.match(statements[0].sql, /message_id != \?/);
  assert.match(statements[0].sql, /ORDER BY created_at DESC, rowid DESC/);
  assert.deepEqual(statements[0].bindings.slice(0, 3), ["twitch", "channel1", "current"]);
  assert.ok(statements[0].bindings[3] >= before - 300000);
  assert.ok(statements[0].bindings[4] <= after);
  assert.equal(statements[0].bindings[5], 20);
});

test("loadUserChatMemory queries case-insensitive user history across retention window", async () => {
  const { env, statements } = fakeDatabase([
    { username: "Viewer", message_text: "newer" },
    { username: "viewer", message_text: "older" }
  ]);
  const before = Date.now();
  const result = await typed.loadUserChatMemory({
    messageId: "current", platform: "twitch", channelId: "channel1",
    username: "Viewer", text: "hihi"
  }, env);
  const after = Date.now();
  assert.deepEqual(result, [
    { username: "viewer", text: "older" },
    { username: "Viewer", text: "newer" }
  ]);
  assert.match(statements[0].sql, /LOWER\(username\) = LOWER\(\?\)/);
  assert.match(statements[0].sql, /message_id != \?/);
  assert.deepEqual(statements[0].bindings.slice(0, 4), ["twitch", "channel1", "Viewer", "current"]);
  assert.ok(statements[0].bindings[4] >= before - 86400000);
  assert.ok(statements[0].bindings[5] <= after);
  assert.equal(statements[0].bindings[6], 10);
});

import { readFileSync } from "node:fs";

test("clear uses configured broadcaster and returns deleted row count", async () => {
  const { env, statements } = fakeDatabase([], 3);
  assert.equal(await typed.clearChatMemory(env, { platform: "twitch", channelId: "100000001" }), 3);
  assert.match(statements[0].sql, /DELETE FROM chat_messages/);
  assert.deepEqual(statements[0].bindings, ["twitch", "100000001"]);
});

test("deleteUserChatMemory deletes rows for a specific platform and case-insensitive username", async () => {
  const { env, statements } = fakeDatabase([], 4);
  assert.equal(await typed.deleteUserChatMemory(env, { platform: "twitch", username: "Viewer_One" }), 4);
  assert.match(statements[0].sql, /DELETE FROM chat_messages/);
  assert.match(statements[0].sql, /WHERE platform = \? AND LOWER\(username\) = LOWER\(\?\)/);
  assert.deepEqual(statements[0].bindings, ["twitch", "Viewer_One"]);
  await assert.rejects(() => typed.deleteUserChatMemory(env, { platform: "twitch", username: " " }), /Both platform and username are required/);
});

test("daily purge retains original 24-hour cutoff and query", async () => {
  const { env, statements } = fakeDatabase([], 1);
  const before = Date.now();
  await typed.purgeExpiredMessages(env);
  assert.match(statements[0].sql, /DELETE FROM chat_messages/);
  assert.match(statements[0].sql, /WHERE created_at < \?/);
  assert.ok(statements[0].bindings[0] >= before - 86400000);
  assert.ok(statements[0].bindings[0] <= Date.now() - 86400000);
});

test("versioned D1 migration defines chat_messages table and retention index", () => {
  const sql = readFileSync(new URL("../migrations/0001_chat_messages.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS chat_messages/);
  assert.match(sql, /idx_chat_messages_context/);
  assert.match(sql, /idx_chat_messages_created_at/);
});
