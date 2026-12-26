import { configuredEnv } from "./helpers/config.js";
import test from "node:test";
import assert from "node:assert/strict";
import typed from "../src/worker-core.ts";


test("health endpoint returns canonical configuration-readiness status without exposing internal module configuration", async () => {
  const env = configuredEnv({
    MODULE_MEMORY: "disabled",
    MODULE_MEMORY_CLEANUP: "disabled"
  });
  const publicResult = await typed.fetch(new Request("https://brain.example/"), env);
  assert.equal(publicResult.status, 200);
  assert.equal(publicResult.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await publicResult.json(), {
    status: "online",
    service: "michanbot-brain",
    readiness: "configuration"
  });
});

test("unknown endpoint remains 404", async () => {
  const result = await typed.fetch(new Request("https://brain.example/unknown"), {});
  assert.equal(result.status, 404);
  assert.deepEqual(await result.json(), { error: "Not found" });
});

test("queue acknowledges invalid payloads without accessing providers", async () => {
  const events = [];
  const batch = { messages: [{
    body: { version: 99 }, attempts: 1,
    ack() { events.push("ack"); },
    retry() { events.push("retry"); }
  }] };
  await typed.queue(batch, {});
  assert.deepEqual(events, ["ack"]);
});

test("scheduled cleanup honors disabled module", async () => {
  await typed.scheduled({}, configuredEnv({ MODULE_MEMORY_CLEANUP: "disabled" }));
});
