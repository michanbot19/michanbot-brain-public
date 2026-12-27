import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as typed from "../src/memory.ts";

function fakeDatabase(rows = [], changes = 2) {
  const statements = [];
  return {
    statements,
    dataStatements() {
      return statements.filter(call => !/^\s*CREATE\s+(?:TABLE|INDEX)\b/i.test(call.sql));
    },
    ddlStatements() {
      return statements.filter(call => /^\s*CREATE\s+(?:TABLE|INDEX)\b/i.test(call.sql));
    },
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

function createEmptySqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  return {
    sqlite,
    env: {
      CHAT_MEMORY_DB: {
        prepare(sql) {
          let bound = [];
          const statement = {
            bind(...values) {
              bound = values;
              return statement;
            },
            async run() {
              const info = sqlite.prepare(sql).run(...bound);
              return { meta: { changes: Number(info.changes ?? 0) } };
            },
            async all() {
              const results = sqlite.prepare(sql).all(...bound);
              return { results };
            }
          };
          return statement;
        }
      }
    }
  };
}


test("save retains original SQL, bound columns, and Unicode-safe 500-character limit", async () => {
  const db = fakeDatabase();
  await typed.saveChatMemory({
    messageId: "id1", platform: "twitch", channelId: "channel1",
    username: "viewer", text: "🌻".repeat(501)
  }, db.env);
  assert.equal(db.ddlStatements().length, 3);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /INSERT OR IGNORE INTO chat_messages/);
  assert.deepEqual(stmt.bindings.slice(0, 4), [
    "id1", "twitch", "channel1", "viewer"
  ]);
  assert.equal(Array.from(stmt.bindings[4]).length, 500);
  assert.ok(Number.isFinite(stmt.bindings[5]));
});

test("load keeps ordering, channel isolation, exclusion, and 5-minute bound", async () => {
  const db = fakeDatabase([
    { username: "new", message_text: "second" },
    { username: "old", message_text: "first" }
  ]);
  const before = Date.now();
  const result = await typed.loadChatMemory({
    messageId: "current", platform: "twitch", channelId: "channel1",
    username: "viewer", text: "hello"
  }, db.env);
  const after = Date.now();
  assert.deepEqual(result, [
    { username: "old", text: "first" },
    { username: "new", text: "second" }
  ]);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /message_id != \?/);
  assert.match(stmt.sql, /ORDER BY created_at DESC, rowid DESC/);
  assert.deepEqual(stmt.bindings.slice(0, 3), ["twitch", "channel1", "current"]);
  assert.ok(stmt.bindings[3] >= before - 300000);
  assert.ok(stmt.bindings[4] <= after);
  assert.equal(stmt.bindings[5], 20);
});

test("loadUserChatMemory queries case-insensitive user history across retention window", async () => {
  const db = fakeDatabase([
    { username: "Viewer", message_text: "newer" },
    { username: "viewer", message_text: "older" }
  ]);
  const before = Date.now();
  const result = await typed.loadUserChatMemory({
    messageId: "current", platform: "twitch", channelId: "channel1",
    username: "Viewer", text: "hihi"
  }, db.env);
  const after = Date.now();
  assert.deepEqual(result, [
    { username: "viewer", text: "older" },
    { username: "Viewer", text: "newer" }
  ]);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /LOWER\(username\) = LOWER\(\?\)/);
  assert.match(stmt.sql, /message_id != \?/);
  assert.deepEqual(stmt.bindings.slice(0, 4), ["twitch", "channel1", "Viewer", "current"]);
  assert.ok(stmt.bindings[4] >= before - 86400000);
  assert.ok(stmt.bindings[5] <= after);
  assert.equal(stmt.bindings[6], 10);
});

test("clear uses configured broadcaster and returns deleted row count", async () => {
  const db = fakeDatabase([], 3);
  assert.equal(await typed.clearChatMemory(db.env, { platform: "twitch", channelId: "100000001" }), 3);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /DELETE FROM chat_messages/);
  assert.deepEqual(stmt.bindings, ["twitch", "100000001"]);
});

test("deleteUserChatMemory deletes rows for a specific platform and case-insensitive username", async () => {
  const db = fakeDatabase([], 4);
  assert.equal(await typed.deleteUserChatMemory(db.env, { platform: "twitch", username: "Viewer_One" }), 4);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /DELETE FROM chat_messages/);
  assert.match(stmt.sql, /WHERE platform = \? AND LOWER\(username\) = LOWER\(\?\)/);
  assert.deepEqual(stmt.bindings, ["twitch", "Viewer_One"]);
  await assert.rejects(() => typed.deleteUserChatMemory(db.env, { platform: "twitch", username: " " }), /Both platform and username are required/);
});

test("daily purge retains original 24-hour cutoff and query", async () => {
  const db = fakeDatabase([], 1);
  const before = Date.now();
  await typed.purgeExpiredMessages(db.env);
  const [stmt] = db.dataStatements();
  assert.match(stmt.sql, /DELETE FROM chat_messages/);
  assert.match(stmt.sql, /WHERE created_at < \?/);
  assert.ok(stmt.bindings[0] >= before - 86400000);
  assert.ok(stmt.bindings[0] <= Date.now() - 86400000);
});

test("ensureChatMessagesTable memoizes DDL per DB instance and retries after transient errors", async () => {
  const db = fakeDatabase();
  const sample = {
    messageId: "m1", platform: "twitch", channelId: "c1",
    username: "viewer", text: "hi"
  };
  await typed.saveChatMemory(sample, db.env);
  await typed.loadChatMemory(sample, db.env);
  await typed.loadUserChatMemory(sample, db.env);
  await typed.clearChatMemory(db.env, { platform: "twitch", channelId: "c1" });
  await typed.deleteUserChatMemory(db.env, { platform: "twitch", username: "viewer" });
  await typed.purgeExpiredMessages(db.env);

  // One CREATE TABLE + two CREATE INDEX statements across all operations on the same DB instance.
  assert.equal(db.ddlStatements().length, 3);
  assert.match(db.ddlStatements()[0].sql, /CREATE TABLE IF NOT EXISTS chat_messages/);
  assert.match(db.ddlStatements()[1].sql, /CREATE INDEX IF NOT EXISTS idx_chat_messages_context/);
  assert.match(db.ddlStatements()[2].sql, /CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at/);

  // Transient DDL error must not poison the WeakSet cache.
  let failOnce = true;
  let ddlAttempts = 0;
  const flakyDb = {
    prepare(sql) {
      return {
        bind() { return this; },
        async run() {
          if (/CREATE TABLE/i.test(sql)) {
            ddlAttempts += 1;
            if (failOnce) {
              failOnce = false;
              throw new Error("transient D1 error");
            }
          }
          return { meta: { changes: 0 } };
        },
        async all() { return { results: [] }; }
      };
    }
  };

  await assert.rejects(() => typed.ensureChatMessagesTable(flakyDb), /transient D1 error/);
  await typed.ensureChatMessagesTable(flakyDb);
  await typed.ensureChatMessagesTable(flakyDb);
  assert.equal(ddlAttempts, 2);
});

test("chat memory operations auto-create chat_messages and indexes on a brand-new empty SQLite database", async () => {
  const { env, sqlite } = createEmptySqliteD1();
  try {
    await typed.saveChatMemory({
      messageId: "msg-1",
      platform: "twitch",
      channelId: "chan-1",
      username: "Alice",
      text: "hello chat!"
    }, env);

    const recent = await typed.loadChatMemory({
      messageId: "msg-2",
      platform: "twitch",
      channelId: "chan-1",
      username: "Bob",
      text: "@bot hi"
    }, env);
    assert.deepEqual(recent, [{ username: "Alice", text: "hello chat!" }]);

    const userHistory = await typed.loadUserChatMemory({
      messageId: "msg-2",
      platform: "twitch",
      channelId: "chan-1",
      username: "alice",
      text: "@bot hi"
    }, env);
    assert.deepEqual(userHistory, [{ username: "Alice", text: "hello chat!" }]);

    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'chat_messages'")
      .all()
      .map(row => row.name);
    assert.ok(indexes.includes("idx_chat_messages_context"));
    assert.ok(indexes.includes("idx_chat_messages_created_at"));

    const deleted = await typed.deleteUserChatMemory(env, { platform: "twitch", username: "alice" });
    assert.equal(deleted, 1);
  } finally {
    sqlite.close();
  }
});

test("versioned D1 migration defines chat_messages table and retention index", () => {
  const sql = readFileSync(new URL("../migrations/0001_chat_messages.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS chat_messages/);
  assert.match(sql, /idx_chat_messages_context/);
  assert.match(sql, /idx_chat_messages_created_at/);
});
