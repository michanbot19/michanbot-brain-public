import test from "node:test";
import assert from "node:assert/strict";
import { processQueuedMessage } from "../src/queue.ts";
import { configuredEnv } from "./helpers/config.js";

function makeQueueJob(text = "@example_bot hello", overrides = {}) {
  const actions = [];
  return {
    actions,
    attempts: 1,
    body: {
      version: 1,
      message: {
        platform: "twitch",
        channelId: "100000001",
        userId: "viewer-1",
        username: "viewer",
        text,
        messageId: "msg-diag-1",
        context: [],
        ...overrides
      }
    },
    ack() { actions.push(["ack"]); },
    retry(options) { actions.push(["retry", options]); }
  };
}

test("processQueuedMessage notifies deliverDiagnosticFailure on user/channel rate limits, quota exhaustion, Gemini errors, config errors, and delivery failures", async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Per-user rate limit
    {
      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        USER_RATE_LIMITER: { async limit() { return { success: false }; } },
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.deepEqual(job.actions, [["ack"]]);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "rate_limit");
      assert.equal(diagnostics[0].reason, "user_rate_limit");
      assert.equal(diagnostics[0].messageId, "msg-diag-1");
    }

    // 2. Per-channel rate limit
    {
      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        CHANNEL_RATE_LIMITER: { async limit() { return { success: false }; } },
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.deepEqual(job.actions, [["ack"]]);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "rate_limit");
      assert.equal(diagnostics[0].reason, "channel_rate_limit");
    }

    // 3. Gemini 429 rate limit (retryable)
    {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: { code: 429, message: "Rate limit exceeded" }
      }), { status: 429, headers: { "Content-Type": "application/json" } });

      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        GEMINI_FALLBACK_MODEL: "test-primary",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.equal(job.actions[0][0], "retry");
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "generation");
      assert.equal(diagnostics[0].reason, "gemini_rate_limit");
      assert.equal(diagnostics[0].retryable, true);
    }

    // 4. Daily quota exhausted across all models
    {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: {
          code: 429,
          message: "Quota exceeded",
          details: [{
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }]
          }]
        }
      }), { status: 429, headers: { "Content-Type": "application/json" } });

      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        GEMINI_FALLBACK_MODEL: "test-primary",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.deepEqual(job.actions, [["ack"]]);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "generation");
      assert.equal(diagnostics[0].reason, "daily_quota_exhausted");
      assert.equal(diagnostics[0].retryable, false);
    }

    // 5. Non-retryable Gemini API error (HTTP 400)
    {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: { code: 400, message: "Invalid argument" }
      }), { status: 400, headers: { "Content-Type": "application/json" } });

      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        GEMINI_FALLBACK_MODEL: "test-primary",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.deepEqual(job.actions, [["ack"]]);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "generation");
      assert.equal(diagnostics[0].reason, "non_retryable_gemini_error");
      assert.equal(diagnostics[0].status, 400);
    }

    // 6. Missing configuration on mention
    {
      const diagnostics = [];
      const env = configuredEnv({
        GEMINI_API_KEY: "",
        MODULE_MEMORY: "disabled",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { throw new Error("must not deliver reply"); },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.equal(job.actions[0][0], "retry");
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "configuration");
      assert.equal(diagnostics[0].reason, "configuration_failed");
    }

    // 7. Twitch delivery failure
    {
      globalThis.fetch = async () => Response.json({
        candidates: [{ content: { parts: [{ text: "Hi viewer!" }] }, finishReason: "STOP" }]
      });

      const diagnostics = [];
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() {
            const err = new Error("Twitch chat API unavailable");
            err.status = 502;
            throw err;
          },
          async deliverDiagnosticFailure(input) { diagnostics.push(input); return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.equal(job.actions[0][0], "retry");
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].stage, "delivery");
      assert.equal(diagnostics[0].reason, "delivery_failure");
      assert.equal(diagnostics[0].status, 502);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("processQueuedMessage never calls deliverDiagnosticFailure for successful replies, ordinary chat, or ! commands, and ignores diagnostic RPC errors", async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Successful reply does not trigger diagnostic failure
    {
      globalThis.fetch = async () => Response.json({
        candidates: [{ content: { parts: [{ text: "Hello there!" }] }, finishReason: "STOP" }]
      });
      let diagCalls = 0;
      let delivered = 0;
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { delivered++; return { delivered: true }; },
          async deliverDiagnosticFailure() { diagCalls++; return { delivered: true }; }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.equal(delivered, 1);
      assert.equal(diagCalls, 0);
      assert.deepEqual(job.actions, [["ack"]]);
    }

    // 2. Ordinary non-mention chat and ! commands do not trigger diagnostic failure even when config is missing
    for (const text of ["just chatting normally", "!so @example_bot"]) {
      let diagCalls = 0;
      const env = configuredEnv({
        GEMINI_API_KEY: "",
        MODULE_MEMORY: "disabled",
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { return { delivered: true }; },
          async deliverDiagnosticFailure() { diagCalls++; return { delivered: true }; }
        }
      });
      const job = makeQueueJob(text);
      await processQueuedMessage(job, env);
      assert.equal(diagCalls, 0, `must not notify diagnostics for "${text}"`);
      assert.equal(job.actions[0][0], "retry");
    }

    // 3. Throwing deliverDiagnosticFailure never disrupts ack/retry handling
    {
      const env = configuredEnv({
        MODULE_MEMORY: "disabled",
        USER_RATE_LIMITER: { async limit() { return { success: false }; } },
        MICHANBOT_TWITCH: {
          async getBrainInstructions() { return "Twitch rules"; },
          async deliverReply() { return { delivered: true }; },
          async deliverDiagnosticFailure() { throw new Error("diagnostic RPC unavailable"); }
        }
      });
      const job = makeQueueJob();
      await processQueuedMessage(job, env);
      assert.deepEqual(job.actions, [["ack"]]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
