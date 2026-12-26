-- Short-lived chat memory table and indexes for MiChanBot Brain.
-- Apply with: npx wrangler d1 migrations apply CHAT_MEMORY_DB --remote

CREATE TABLE IF NOT EXISTS chat_messages (
  message_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  username TEXT NOT NULL,
  message_text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_context
  ON chat_messages (platform, channel_id, created_at);

CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at
  ON chat_messages (created_at);
