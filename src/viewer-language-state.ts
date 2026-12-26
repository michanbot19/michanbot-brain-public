import type { ViewerLanguageSnapshot } from "./language-adaptation.ts";

/**
 * Minimal per-viewer language adaptation state persistence in D1 (`CHAT_MEMORY_DB`).
 *
 * Design guarantees:
 * - Keeps `established_language` strictly separate from inferred `broadcast_language_hint`.
 * - Never promotes a guessed language to `established_language` on response alone.
 * - Uses atomic conditional UPDATE leases to prevent duplicate cold-start introductions
 *   across concurrent interactions, while releasing the claim if delivery fails so the
 *   introduction remains eligible until confirmed sent.
 * - Backward-compatible with missing/legacy viewer records and auto-creates the table.
 */

export const INTRODUCTION_CLAIM_LEASE_MS = 60 * 1000;
/** Inactivity retention window (180 days) for viewer_language_state rows. */
export const VIEWER_LANGUAGE_STATE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

const ensuredDatabases = new WeakSet<ViewerStateDatabase>();

export interface ViewerStateKey {
  readonly platform: string;
  readonly channelId: string;
  readonly userId: string;
}

export interface ViewerLanguageRow {
  established_language?: string | null;
  broadcast_language_hint?: string | null;
  broadcast_language_status?: string | null;
  broadcast_language_fetched_at?: number | null;
  broadcast_language_expires_at?: number | null;
  language_introduction_sent?: number | boolean | null;
  language_introduction_claim_id?: string | null;
  language_introduction_claimed_at?: number | null;
  updated_at?: number | null;
}

interface ViewerStateStatement {
  bind(...values: Array<string | number | null>): ViewerStateStatement;
  run(): Promise<{ meta?: { changes?: number } }>;
  all(): Promise<{ results?: ViewerLanguageRow[] }>;
}

export interface ViewerStateDatabase {
  prepare(query: string): ViewerStateStatement;
}

export interface ViewerStateEnv {
  readonly CHAT_MEMORY_DB?: ViewerStateDatabase;
}

export interface PersistedViewerLanguageState extends ViewerLanguageSnapshot {
  readonly establishedLanguage: string | null;
  readonly broadcastLanguageHint: string | null;
  readonly broadcastLanguageStatus: string | null;
  readonly broadcastLanguageFetchedAt: number | null;
  readonly broadcastLanguageExpiresAt: number | null;
  readonly languageIntroductionSent: boolean;
  readonly updatedAt: number | null;
}

export async function ensureViewerLanguageStateTable(
  db: ViewerStateDatabase
): Promise<void> {
  if (ensuredDatabases.has(db)) {
    return;
  }

  await db.prepare(`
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
    )
  `).run();

  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_viewer_language_state_updated_at
      ON viewer_language_state (updated_at)
  `).run();

  ensuredDatabases.add(db);
}

function mapViewerRow(row: ViewerLanguageRow | undefined): PersistedViewerLanguageState | null {
  if (!row || typeof row !== "object") {
    return null;
  }

  return {
    establishedLanguage:
      typeof row.established_language === "string" && row.established_language.trim()
        ? row.established_language.trim()
        : null,
    broadcastLanguageHint:
      typeof row.broadcast_language_hint === "string" && row.broadcast_language_hint.trim()
        ? row.broadcast_language_hint.trim()
        : null,
    broadcastLanguageStatus:
      typeof row.broadcast_language_status === "string" && row.broadcast_language_status.trim()
        ? row.broadcast_language_status.trim()
        : null,
    broadcastLanguageFetchedAt:
      typeof row.broadcast_language_fetched_at === "number" && Number.isFinite(row.broadcast_language_fetched_at)
        ? row.broadcast_language_fetched_at
        : null,
    broadcastLanguageExpiresAt:
      typeof row.broadcast_language_expires_at === "number" && Number.isFinite(row.broadcast_language_expires_at)
        ? row.broadcast_language_expires_at
        : null,
    languageIntroductionSent:
      row.language_introduction_sent === 1 || row.language_introduction_sent === true,
    updatedAt:
      typeof row.updated_at === "number" && Number.isFinite(row.updated_at)
        ? row.updated_at
        : null
  };
}

export async function loadViewerLanguageState(
  db: ViewerStateDatabase,
  key: ViewerStateKey
): Promise<PersistedViewerLanguageState | null> {
  await ensureViewerLanguageStateTable(db);
  const result = await db.prepare(`
    SELECT
      established_language,
      broadcast_language_hint,
      broadcast_language_status,
      broadcast_language_fetched_at,
      broadcast_language_expires_at,
      language_introduction_sent,
      updated_at
    FROM viewer_language_state
    WHERE platform = ?
      AND channel_id = ?
      AND user_id = ?
    LIMIT 1
  `).bind(key.platform, key.channelId, key.userId).all();

  return mapViewerRow(result.results?.[0]);
}

/**
 * Persist an established conversational language derived ONLY from meaningful
 * viewer-provided input. Never overwrites broadcast hints or introduction flags.
 */
export async function upsertEstablishedLanguage(
  db: ViewerStateDatabase,
  key: ViewerStateKey,
  languageCode: string,
  now = Date.now()
): Promise<void> {
  await ensureViewerLanguageStateTable(db);
  await db.prepare(`
    INSERT INTO viewer_language_state (
      platform,
      channel_id,
      user_id,
      established_language,
      language_introduction_sent,
      updated_at
    )
    VALUES (?, ?, ?, ?, 0, ?)
    ON CONFLICT(platform, channel_id, user_id) DO UPDATE SET
      established_language = excluded.established_language,
      updated_at = excluded.updated_at
  `).bind(
    key.platform,
    key.channelId,
    key.userId,
    languageCode,
    now
  ).run();
}

/**
 * Cache a public Twitch broadcast language lookup result (including unavailable,
 * weak, or error backoff entries). Never touches established_language or intro flags.
 */
export async function upsertBroadcastLanguageCache(
  db: ViewerStateDatabase,
  key: ViewerStateKey,
  entry: {
    readonly hint: string | null;
    readonly status: "ok" | "weak" | "unavailable" | "error";
    readonly fetchedAt: number;
    readonly expiresAt: number;
  },
  now = Date.now()
): Promise<void> {
  await ensureViewerLanguageStateTable(db);
  await db.prepare(`
    INSERT INTO viewer_language_state (
      platform,
      channel_id,
      user_id,
      broadcast_language_hint,
      broadcast_language_status,
      broadcast_language_fetched_at,
      broadcast_language_expires_at,
      language_introduction_sent,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(platform, channel_id, user_id) DO UPDATE SET
      broadcast_language_hint = excluded.broadcast_language_hint,
      broadcast_language_status = excluded.broadcast_language_status,
      broadcast_language_fetched_at = excluded.broadcast_language_fetched_at,
      broadcast_language_expires_at = excluded.broadcast_language_expires_at,
      updated_at = excluded.updated_at
  `).bind(
    key.platform,
    key.channelId,
    key.userId,
    entry.hint,
    entry.status,
    entry.fetchedAt,
    entry.expiresAt,
    now
  ).run();
}

/**
 * Atomically claim the right to send the one-time cold-start introduction for a
 * viewer while an interaction is in flight. Concurrent interactions for the same
 * viewer observe `changes === 0` and omit the introduction.
 */
export async function claimLanguageIntroduction(
  db: ViewerStateDatabase,
  key: ViewerStateKey,
  claimId: string,
  now = Date.now(),
  leaseMs = INTRODUCTION_CLAIM_LEASE_MS
): Promise<boolean> {
  await ensureViewerLanguageStateTable(db);

  await db.prepare(`
    INSERT OR IGNORE INTO viewer_language_state (
      platform,
      channel_id,
      user_id,
      language_introduction_sent,
      updated_at
    )
    VALUES (?, ?, ?, 0, ?)
  `).bind(key.platform, key.channelId, key.userId, now).run();

  const expiredBefore = now - leaseMs;
  const result = await db.prepare(`
    UPDATE viewer_language_state
    SET
      language_introduction_claim_id = ?,
      language_introduction_claimed_at = ?,
      updated_at = ?
    WHERE platform = ?
      AND channel_id = ?
      AND user_id = ?
      AND language_introduction_sent = 0
      AND (
        language_introduction_claim_id IS NULL
        OR language_introduction_claim_id = ?
        OR language_introduction_claimed_at IS NULL
        OR language_introduction_claimed_at < ?
      )
  `).bind(
    claimId,
    now,
    now,
    key.platform,
    key.channelId,
    key.userId,
    claimId,
    expiredBefore
  ).run();

  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Permanently mark the viewer's language introduction as delivered ONLY AFTER
 * chat delivery has been confirmed.
 */
export async function commitLanguageIntroduction(
  db: ViewerStateDatabase,
  key: ViewerStateKey,
  now = Date.now()
): Promise<void> {
  await ensureViewerLanguageStateTable(db);
  await db.prepare(`
    INSERT INTO viewer_language_state (
      platform,
      channel_id,
      user_id,
      language_introduction_sent,
      language_introduction_claim_id,
      language_introduction_claimed_at,
      updated_at
    )
    VALUES (?, ?, ?, 1, NULL, NULL, ?)
    ON CONFLICT(platform, channel_id, user_id) DO UPDATE SET
      language_introduction_sent = 1,
      language_introduction_claim_id = NULL,
      language_introduction_claimed_at = NULL,
      updated_at = excluded.updated_at
  `).bind(key.platform, key.channelId, key.userId, now).run();
}

/**
 * Release an in-flight introduction claim after a generation or delivery failure
 * so the viewer remains eligible to receive the introduction once delivery succeeds.
 */
export async function releaseLanguageIntroductionClaim(
  db: ViewerStateDatabase,
  key: ViewerStateKey,
  claimId: string,
  now = Date.now()
): Promise<void> {
  await ensureViewerLanguageStateTable(db);
  await db.prepare(`
    UPDATE viewer_language_state
    SET
      language_introduction_claim_id = NULL,
      language_introduction_claimed_at = NULL,
      updated_at = ?
    WHERE platform = ?
      AND channel_id = ?
      AND user_id = ?
      AND language_introduction_sent = 0
      AND language_introduction_claim_id = ?
  `).bind(now, key.platform, key.channelId, key.userId, claimId).run();
}

/** Delete stored viewer language state for a specific user (privacy/deletion control). */
export async function deleteViewerLanguageState(
  db: ViewerStateDatabase,
  target: { readonly platform: string; readonly userId: string }
): Promise<number> {
  const platform = String(target.platform || "").trim();
  const userId = String(target.userId || "").trim();
  if (!platform || !userId) {
    throw new Error("Both platform and userId are required to delete viewer language state.");
  }

  await ensureViewerLanguageStateTable(db);
  const result = await db.prepare(`
    DELETE FROM viewer_language_state
    WHERE platform = ? AND user_id = ?
  `).bind(platform, userId).run();

  return result.meta?.changes ?? 0;
}

/**
 * Scheduled retention cleanup: purge viewer_language_state rows that have been
 * inactive longer than `retentionMs` (default 180 days).
 */
export async function purgeExpiredViewerLanguageState(
  db: ViewerStateDatabase,
  retentionMs = VIEWER_LANGUAGE_STATE_RETENTION_MS,
  now = Date.now()
): Promise<number> {
  await ensureViewerLanguageStateTable(db);
  const cutoff = now - retentionMs;
  const result = await db.prepare(`
    DELETE FROM viewer_language_state
    WHERE updated_at < ?
  `).bind(cutoff).run();

  const deletedRows = result.meta?.changes ?? 0;
  console.log("Scheduled viewer language state cleanup completed", {
    deletedRows,
    cutoff: new Date(cutoff).toISOString()
  });

  return deletedRows;
}
