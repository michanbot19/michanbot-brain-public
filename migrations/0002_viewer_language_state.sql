-- Minimal per-viewer language adaptation state for cold-start multilingual replies.
-- Stores only viewer_id keyed language preferences, cached public broadcast language
-- hints, and one-time cold-start introduction tracking (no raw chat text or PII).
-- Apply with: npx wrangler d1 migrations apply CHAT_MEMORY_DB --remote

CREATE TABLE IF NOT EXISTS viewer_language_state (
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  established_language TEXT,
  broadcast_language_hint TEXT,
  broadcast_language_status TEXT,
  broadcast_language_fetched_at INTEGER,
  broadcast_language_expires_at INTEGER,
  language_introduction_sent INTEGER NOT NULL DEFAULT 0,
  language_introduction_claim_id TEXT,
  language_introduction_claimed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_viewer_language_state_updated_at
  ON viewer_language_state (updated_at);
