import { CONFIG } from "./config.ts";

export interface MemoryScope {
  readonly platform: string;
  readonly channelId: string;
}

/** Minimal structural D1 contract for the four existing memory queries. */
export interface MemoryRow {
  username: string;
  message_text: string;
}

interface MemoryStatement {
  bind(...values: (string | number)[]): MemoryStatement;
  run(): Promise<{ meta?: { changes?: number } }>;
  all(): Promise<{ results?: MemoryRow[] }>;
}

export interface MemoryDatabase {
  prepare(query: string): MemoryStatement;
}

export interface MemoryStoreEnv {
  CHAT_MEMORY_DB: MemoryDatabase;
}

export interface StoredChatMessage {
  messageId: string;
  platform: string;
  channelId: string;
  username: string;
  text: string;
}

export interface ChatContextEntry {
  username: string;
  text: string;
}

const ensuredDatabases = new WeakSet<MemoryDatabase>();

/**
 * Ensure the `chat_messages` table and its indexes exist before querying D1.
 * Memoized per D1 binding instance so DDL runs at most once per Worker isolate.
 */
export async function ensureChatMessagesTable(db: MemoryDatabase): Promise<void> {
  if (ensuredDatabases.has(db)) {
    return;
  }

  await db.prepare(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      message_id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      username TEXT NOT NULL,
      message_text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `).bind().run();

  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_chat_messages_context
      ON chat_messages (platform, channel_id, created_at)
  `).bind().run();

  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at
      ON chat_messages (created_at)
  `).bind().run();

  ensuredDatabases.add(db);
}


// ============================================================
// SAVE CHAT MESSAGE
// ============================================================

export async function saveChatMemory(input: StoredChatMessage, env: MemoryStoreEnv): Promise<void> {
  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  await env.CHAT_MEMORY_DB.prepare(`
    INSERT OR IGNORE INTO chat_messages
      (
        message_id,
        platform,
        channel_id,
        username,
        message_text,
        created_at
      )
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    input.messageId,
    input.platform,
    input.channelId,
    input.username,
    Array.from(input.text)
      .slice(0, CONFIG.memoryMaxTextLength)
      .join(""),
    Date.now()
  ).run();
}

// ============================================================
// LOAD RECENT CHAT CONTEXT
// ============================================================

export async function loadChatMemory(input: StoredChatMessage, env: MemoryStoreEnv): Promise<ChatContextEntry[]> {
  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  const now = Date.now();
  const effectiveWindowMs = Math.min(CONFIG.memoryWindowMs, CONFIG.retentionMs);
  const cutoff = now - effectiveWindowMs;

  const result = await env.CHAT_MEMORY_DB.prepare(`
    SELECT username, message_text
    FROM chat_messages
    WHERE platform = ?
      AND channel_id = ?
      AND message_id != ?
      AND created_at >= ?
      AND created_at <= ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `).bind(
    input.platform,
    input.channelId,
    input.messageId,
    cutoff,
    now,
    CONFIG.memoryMaxMessages
  ).all();

  return (result.results || [])
    .reverse()
    .map(row => ({
      username: row.username,
      text: row.message_text
    }));
}

const USER_LANGUAGE_HISTORY_LIMIT = 10;

// ============================================================
// LOAD RECENT MESSAGES FOR A SPECIFIC USER (LANGUAGE HISTORY)
// ============================================================

export async function loadUserChatMemory(
  input: StoredChatMessage,
  env: MemoryStoreEnv
): Promise<ChatContextEntry[]> {
  const username = String(input.username || "").trim();
  if (!username) {
    return [];
  }

  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  const now = Date.now();
  const cutoff = now - CONFIG.retentionMs;

  const result = await env.CHAT_MEMORY_DB.prepare(`
    SELECT username, message_text
    FROM chat_messages
    WHERE platform = ?
      AND channel_id = ?
      AND LOWER(username) = LOWER(?)
      AND message_id != ?
      AND created_at >= ?
      AND created_at <= ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `).bind(
    input.platform,
    input.channelId,
    username,
    input.messageId,
    cutoff,
    now,
    USER_LANGUAGE_HISTORY_LIMIT
  ).all();

  return (result.results || [])
    .reverse()
    .map(row => ({
      username: row.username,
      text: row.message_text
    }));
}

// ============================================================
// MANUALLY CLEAR CHANNEL MEMORY
// ============================================================

export async function clearChatMemory(env: MemoryStoreEnv, scope: MemoryScope): Promise<number> {
  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  const result = await env.CHAT_MEMORY_DB.prepare(`
    DELETE FROM chat_messages
    WHERE platform = ? AND channel_id = ?
  `).bind(
    scope.platform,
    scope.channelId
  ).run();

  return result.meta?.changes ?? 0;
}

// ============================================================
// DELETE SPECIFIC USER'S CHAT MEMORY
// ============================================================

export async function deleteUserChatMemory(
  env: MemoryStoreEnv,
  target: { readonly platform: string; readonly username: string }
): Promise<number> {
  const platform = String(target.platform || "").trim();
  const username = String(target.username || "").trim();
  if (!platform || !username) {
    throw new Error("Both platform and username are required to delete user chat memory.");
  }

  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  const result = await env.CHAT_MEMORY_DB.prepare(`
    DELETE FROM chat_messages
    WHERE platform = ? AND LOWER(username) = LOWER(?)
  `).bind(
    platform,
    username
  ).run();

  return result.meta?.changes ?? 0;
}

// ============================================================
// SCHEDULED RETENTION CLEANUP
// ============================================================

export async function purgeExpiredMessages(env: MemoryStoreEnv): Promise<void> {
  await ensureChatMessagesTable(env.CHAT_MEMORY_DB);

  const cutoff =
    Date.now() - CONFIG.retentionMs;

  const result = await env.CHAT_MEMORY_DB.prepare(`
    DELETE FROM chat_messages
    WHERE created_at < ?
  `).bind(cutoff).run();

  console.log("Scheduled chat memory cleanup completed", {
    deletedRows: result.meta?.changes ?? 0,
    cutoff: new Date(cutoff).toISOString()
  });
}
