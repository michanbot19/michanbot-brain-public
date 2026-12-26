/**
 * Offline local harness demonstrating how a platform adapter (Twitch / Discord)
 * interacts with MiChanBot Brain via:
 *   1. Cloudflare Queue consumer (`processQueuedMessage`)
 *   2. Platform-neutral `generateGenericText()` RPC
 *   3. Discord on-demand context `startContextualReply()` / `finishContextualReply()` RPCs
 *
 * Run locally without any Cloudflare or Gemini credentials:
 *   node examples/local-harness.mjs
 */

import { readFileSync } from "node:fs";
import { processQueuedMessage } from "../src/queue.ts";
import { generateGenericText } from "../src/generic-generation.ts";
import { startContextualReply, finishContextualReply } from "../src/contextual-generation.ts";

const samplePersona = readFileSync(
  new URL("./sample-persona.txt", import.meta.url),
  "utf8"
).trim();

export function createHarnessEnvironment(overrides = {}) {
  const deliveredReplies = [];
  const memoryRows = [];

  const env = {
    BOT_LOGIN: "sample_bot",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    GEMINI_FALLBACK_MODEL: "gemini-3.1-flash-lite",
    GEMINI_API_KEY: "local-harness-fake-api-key",
    MODULE_MEMORY: "d1",
    MODULE_MEMORY_CLEANUP: "d1",
    MODULE_TWITCH_REPLY: "gemini",
    MODULE_MODEL_SELECTION: "gemini-quota",
    MODULE_QUOTA: "gemini-kv",
    MICHANBOT_CONFIG: {
      async get(key) {
        return key === "gemini:persona:core" ? samplePersona : null;
      },
      async put() {}
    },
    CHAT_MEMORY_DB: {
      prepare(sql) {
        return {
          bind(...values) {
            return {
              async run() {
                if (sql.includes("INSERT")) {
                  memoryRows.push({
                    message_id: values[0],
                    platform: values[1],
                    channel_id: values[2],
                    username: values[3],
                    message_text: values[4],
                    created_at: values[5]
                  });
                }
                return { meta: { changes: 1 } };
              },
              async all() {
                return { results: memoryRows.slice(-5) };
              }
            };
          }
        };
      }
    },
    MICHANBOT_TWITCH: {
      async getBrainInstructions() {
        return "Platform: Twitch chat. Keep replies under 200 characters and do not assume the channel is live.";
      },
      async deliverReply(payload) {
        deliveredReplies.push(payload);
        return { delivered: true, duplicate: false };
      }
    },
    USER_RATE_LIMITER: { async limit() { return { success: true }; } },
    CHANNEL_RATE_LIMITER: { async limit() { return { success: true }; } },
    ...overrides
  };

  return { env, deliveredReplies, memoryRows };
}

export async function runLocalHarness() {
  const { env, deliveredReplies } = createHarnessEnvironment();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const userPrompt = body.contents?.[0]?.parts?.[0]?.text || "";
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            text: `Hello from sample_bot! (received ${userPrompt.length} chars)`
          }]
        },
        finishReason: "STOP"
      }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 }
    });
  };

  try {
    // 1. Simulate a Twitch Queue mention
    const acked = [];
    await processQueuedMessage({
      attempts: 1,
      body: {
        version: 1,
        message: {
          platform: "twitch",
          channelId: "channel-1",
          userId: "viewer-42",
          username: "alice",
          text: "@sample_bot hello there!",
          messageId: "msg-100",
          context: []
        }
      },
      ack() { acked.push("msg-100"); },
      retry() { throw new Error("Unexpected retry in local harness"); }
    }, env);

    // 2. Simulate a generic text RPC call
    const generic = await generateGenericText({
      prompt: "Write a short welcome message for new chatters.",
      language: "English",
      maxLength: 160
    }, env);

    // 3. Simulate a Discord contextual reply with a single history tool lookup
    const firstTurn = await startContextualReply({
      prompt: "Member: bob\nMessage: What did alice just ask?",
      language: "English",
      platform: "discord",
      channelId: "discord-chan-1",
      userId: "bob-1"
    }, env, async () => Response.json({
      candidates: [{
        content: {
          parts: [{
            functionCall: { name: "get_recent_messages", args: { limit: 3 } },
            thoughtSignature: "harness-sig"
          }]
        }
      }]
    }));

    let contextualReply = null;
    if ("toolCall" in firstTurn) {
      contextualReply = await finishContextualReply({
        prompt: "Member: bob\nMessage: What did alice just ask?",
        language: "English",
        model: firstTurn.model,
        toolCall: firstTurn.toolCall,
        modelContent: firstTurn.modelContent,
        messages: [{ author: "alice", text: "Hello there!" }]
      }, env, async () => Response.json({
        candidates: [{
          content: { parts: [{ text: "Alice just greeted everyone!" }] }
        }]
      }));
    }

    return {
      twitchDelivered: deliveredReplies,
      genericReply: generic,
      contextualReply
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const output = await runLocalHarness();
  console.log(JSON.stringify(output, null, 2));
}
