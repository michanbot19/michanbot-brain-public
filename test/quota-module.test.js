import test from "node:test";
import assert from "node:assert/strict";
import { createQuotaModule } from "../src/modules/quota.ts";

function env() {
  const values = new Map();
  const puts = [];
  return {
    MODULE_QUOTA: "gemini-kv",
    GEMINI_MODEL: "primary-model",
    GEMINI_FALLBACK_MODEL: "fallback-model",
    MICHANBOT_CONFIG: {
      get: async key => values.get(key) ?? null,
      put: async (key, value, options) => {
        values.set(key, value);
        puts.push({ key, value, options });
      }
    },
    puts
  };
}

test("default shared module retains model priority and deduplicates identical choices", () => {
  const e = env();
  assert.deepEqual(createQuotaModule(e).candidates(), ["primary-model", "fallback-model"]);
  e.GEMINI_FALLBACK_MODEL = "primary-model";
  assert.deepEqual(createQuotaModule(e).candidates(), ["primary-model"]);
});

test("429 RetryInfo uses existing parser and persists the existing KV pause key", async () => {
  const e = env();
  const quota = createQuotaModule(e);
  const limit = quota.parseLimit(JSON.stringify({ error: { details: [{
    "@type": "type.googleapis.com/google.rpc.RetryInfo",
    retryDelay: "90s"
  }] } }));
  assert.deepEqual(limit, { reason: "rate", retryDelaySeconds: 90 });
  const pause = await quota.pause("primary-model", limit.reason, limit.retryDelaySeconds);
  assert.equal(e.puts.length, 1);
  assert.equal(e.puts[0].key, "gemini_quota_pause:primary-model");
  assert.equal(pause.reason, "rate");
  assert.equal((await quota.getPause("primary-model")).reason, "rate");
});

test("daily quotas retain daily classification and default pause", () => {
  const quota = createQuotaModule(env());
  const limit = quota.parseLimit(JSON.stringify({ error: { details: [{
    "@type": "type.googleapis.com/google.rpc.QuotaFailure",
    violations: [{ quotaId: "RequestsPerDay" }]
  }] } }));
  assert.equal(limit.reason, "daily");
});

test("all shared calls delegate unchanged values to the selected implementation", async () => {
  const environment = { MODULE_QUOTA: "gemini-kv" };
  const calls = [];
  const handlers = {
    candidates(e) { calls.push(["candidates", e]); return ["model"]; },
    async getPause(e, m) { calls.push(["getPause", e, m]); return null; },
    async pause(e, m, reason, seconds) {
      calls.push(["pause", e, m, reason, seconds]);
      return { reason, resumeAt: 1234, source: "default" };
    },
    parseLimit(body) {
      calls.push(["parseLimit", body]);
      return { reason: "rate", retryDelaySeconds: 5 };
    }
  };
  const quota = createQuotaModule(environment, handlers);
  assert.deepEqual(quota.candidates(), ["model"]);
  assert.equal(await quota.getPause("model"), null);
  assert.equal(quota.parseLimit("429").retryDelaySeconds, 5);
  assert.equal((await quota.pause("model", "rate", 5)).resumeAt, 1234);
  assert.deepEqual(calls, [
    ["candidates", environment],
    ["getPause", environment, "model"],
    ["parseLimit", "429"],
    ["pause", environment, "model", "rate", 5]
  ]);
});

test("invalid or disabled quota selection fails closed", () => {
  for (const value of ["disabled", "missing", ""]) {
    assert.throws(
      () => createQuotaModule({ MODULE_QUOTA: value }),
      /MODULE_QUOTA/
    );
  }
});

test("KV errors propagate; quota checks are never silently ignored", async () => {
  const quota = createQuotaModule({
    MODULE_QUOTA: "gemini-kv",
    MICHANBOT_CONFIG: { get: async () => { throw new Error("KV down"); } }
  });
  await assert.rejects(quota.getPause("primary-model"), /KV down/);
});
