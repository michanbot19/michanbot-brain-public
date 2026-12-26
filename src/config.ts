/** Shared, immutable non-deployment policy constants. Account IDs and model names are required environment variables. */
export interface BrainConfig {
  readonly maxReplyLength: number;
  readonly requestTimeoutMs: number;
  readonly maxAttempts: number;
  readonly rateLimitPauseSeconds: number;
  readonly dailyQuotaPauseSeconds: number;
  readonly memoryWindowMs: number;
  readonly memoryMaxMessages: number;
  readonly memoryMaxTextLength: number;
  readonly retentionMs: number;
}

export const CONFIG: Readonly<BrainConfig> = {

  maxReplyLength: 250,
  requestTimeoutMs: 30000,
  maxAttempts: 2,

  rateLimitPauseSeconds: 60,
  dailyQuotaPauseSeconds: 86400,

  memoryWindowMs: 5 * 60 * 1000,
  memoryMaxMessages: 20,
  memoryMaxTextLength: 500,
  retentionMs: 24 * 60 * 60 * 1000
};
