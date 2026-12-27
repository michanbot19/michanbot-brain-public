import test from "node:test";
import assert from "node:assert/strict";
import * as typedQuota from "../src/quota.ts";

function env() {
  const kv = new Map();
  const writes = [];
  return {
    kv,
    writes,
    GEMINI_MODEL: "primary",
    GEMINI_FALLBACK_MODEL: "fallback",
    BRAIN_CONFIG: {
      async get(key) { return kv.get(key) ?? null; },
      async put(key, value, options) {
        writes.push({ key, value, options });
        kv.set(key, value);
      }
    }
  };
}


test("primary and fallback order, trimming and dedup are preserved", () => {
  const e = env();
  e.GEMINI_MODEL = "  primary  ";
  e.GEMINI_FALLBACK_MODEL = "primary";
  assert.deepEqual(typedQuota.getModelCandidates(e), ["primary"]);
  e.GEMINI_FALLBACK_MODEL = " fallback ";
  assert.deepEqual(typedQuota.getModelCandidates(e), ["primary", "fallback"]);
});

test("legacy KV pause values retain compatibility", async () => {
  const e = env();
  e.kv.set("gemini_quota_pause:primary", "rate");
  assert.deepEqual(await typedQuota.getModelPause(e, "primary"), {
    reason: "rate", resumeAt: null, legacy: true
  });
  e.kv.set("gemini_quota_pause:primary", "broken-json");
  assert.deepEqual(await typedQuota.getModelPause(e, "primary"), {
    reason: "daily", resumeAt: null, legacy: true
  });
});

test("expired KV pause is logically cleared without writing KV", async () => {
  const e = env();
  e.kv.set("gemini_quota_pause:primary", JSON.stringify({
    reason: "rate", resumeAt: Date.now() - 1000, source: "default"
  }));
  assert.equal(await typedQuota.getModelPause(e, "primary"), null);
  assert.equal(e.writes.length, 0);
});

test("rate pause with RetryInfo keeps its key, TTL floor and source", async () => {
  const e = env();
  const pause = await typedQuota.pauseModel(e, "primary", "rate", 1.5);
  assert.equal(pause.reason, "rate");
  assert.equal(pause.source, "RetryInfo");
  assert.equal(e.writes[0].key, "gemini_quota_pause:primary");
  assert.equal(e.writes[0].options.expirationTtl, 60);
  assert.ok(pause.resumeAt >= Date.now());
});

test("daily pause defaults to the same 24-hour duration", async () => {
  const e = env();
  const pause = await typedQuota.pauseModel(e, "primary", "daily", null);
  assert.equal(pause.source, "default");
  assert.equal(e.writes[0].options.expirationTtl, 86405);
  assert.ok(pause.resumeAt >= Date.now() + 86390000);
});

test("RetryInfo and daily quota parsing preserve their classifications", () => {
  const rate = typedQuota.parseGeminiLimitError(JSON.stringify({
    error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo",
      retryDelay: { seconds: "3", nanos: 500000000 } }] }
  }));
  assert.deepEqual(rate, { reason: "rate", retryDelaySeconds: 3.5 });
  const daily = typedQuota.parseGeminiLimitError(JSON.stringify({
    error: { message: "requests per day exceeded" }
  }));
  assert.equal(daily.reason, "daily");
});

test("KV outages still propagate rather than allowing untracked requests", async () => {
  await assert.rejects(typedQuota.getModelPause({
    BRAIN_CONFIG: { async get() { throw new Error("KV unavailable"); } }
  }, "primary"), /KV unavailable/);
});

test("quota pause reads and writes fall back to legacy MICHANBOT_CONFIG binding", async () => {
  const store = new Map();
  const legacyEnv = {
    MICHANBOT_CONFIG: {
      async get(key) { return store.get(key) ?? null; },
      async put(key, value) { store.set(key, value); }
    }
  };
  await typedQuota.pauseModel(legacyEnv, "primary", "rate", 60);
  const pause = await typedQuota.getModelPause(legacyEnv, "primary");
  assert.equal(pause?.reason, "rate");
});
