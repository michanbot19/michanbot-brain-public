import test from "node:test";
import assert from "node:assert/strict";
import { getCorePersona, getLegacyTwitchPersona, validateAdapterInstructions, composePersona } from "../src/persona.ts";
import { generateGenericText } from "../src/generic-generation.ts";
import { startContextualReply } from "../src/contextual-generation.ts";
import { configuredEnv } from "./helpers/config.js";

const CORE = "You are a warm, friendly community chat assistant.";
const TWITCH = "Twitch chat: use streamer context only when it is verified.";
const DISCORD = "Discord: do not assume anyone is currently live or watching a stream.";

function makeEnv() {
  const keys = [];
  return {
    keys,
    env: configuredEnv({
      MICHANBOT_CONFIG: {
        async get(key) {
          keys.push(key);
          if (key === "gemini:persona:core") return CORE;
          if (key === "gemini:instructions") return "LEAKED_OLD_TWITCH_PROMPT";
          return null;
        },
        async put() {}
      }
    })
  };
}

test("core persona is the only KV prompt read for generic/Discord generation", async () => {
  const { env, keys } = makeEnv();
  assert.equal(await getCorePersona(env), CORE);
  assert.deepEqual(keys, ["gemini:persona:core"]);
});

test("temporary Twitch queue composes core with private adapter RPC instructions", async () => {
  const { env, keys } = makeEnv();
  assert.equal(await getLegacyTwitchPersona(env, TWITCH),
    CORE + "\n\nPLATFORM-SPECIFIC INSTRUCTIONS (TRUSTED ADAPTER):\n" + TWITCH);
  assert.deepEqual(keys, ["gemini:persona:core"]);
  await assert.rejects(getLegacyTwitchPersona(env, ""), /Invalid trusted platformInstructions/);
});

test("missing core instructions fail without reading deprecated KV key", async () => {
  const keys = [];
  const env = { MICHANBOT_CONFIG: { async get(key) { keys.push(key); return key === "gemini:instructions" ? "old stream prompt" : null; } } };
  await assert.rejects(getCorePersona(env), /gemini:persona:core.*docs\/CONFIGURATION.md/);
  assert.deepEqual(keys, ["gemini:persona:core"]);
});

test("platform instructions are explicit, validated, and never guessed", () => {
  assert.equal(composePersona(CORE), CORE);
  assert.equal(validateAdapterInstructions(undefined), undefined);
  assert.throws(() => validateAdapterInstructions("  "), /Invalid trusted platformInstructions/);
  assert.throws(() => validateAdapterInstructions(9), /Invalid trusted platformInstructions/);
  assert.equal(composePersona(CORE, DISCORD).includes(DISCORD), true);
});

test("generic RPC sends core-only personality and no old Twitch stream policy", async () => {
  const { env, keys } = makeEnv();
  let requestBody;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return Response.json({ candidates: [{ content: { parts: [{ text: "Hi!" }] } }] });
  };
  try {
    const result = await generateGenericText({ prompt: "Say hello", language: "English" }, env);
    assert.equal(result.text, "Hi!");
    const prompt = requestBody.systemInstruction.parts[0].text;
    assert.ok(prompt.includes(CORE));
    assert.ok(!prompt.includes(TWITCH));
    assert.ok(!prompt.includes("LEAKED_OLD_TWITCH_PROMPT"));
    assert.deepEqual(keys.filter(key => !key.startsWith("gemini_quota_pause:")), ["gemini:persona:core"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("contextual Discord RPC combines core with trusted Discord instructions only", async () => {
  const { env, keys } = makeEnv();
  const result = await startContextualReply({
    prompt: "A message from a Discord member",
    language: "English",
    platformInstructions: DISCORD
  }, env, async (_url, options) => {
    const body = JSON.parse(options.body);
    const policy = body.systemInstruction.parts[0].text;
    assert.ok(policy.includes(CORE));
    assert.ok(policy.includes(DISCORD));
    assert.ok(!policy.includes(TWITCH));
    assert.ok(!policy.includes("LEAKED_OLD_TWITCH_PROMPT"));
    return Response.json({ candidates: [{ content: { parts: [{ text: "Hello" }] } }] });
  });
  assert.equal(result.text, "Hello");
  assert.deepEqual(keys.filter(key => !key.startsWith("gemini_quota_pause:")), ["gemini:persona:core"]);
});
