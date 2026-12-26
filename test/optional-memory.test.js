import test from "node:test";
import assert from "node:assert/strict";
import {
  createMemoryModules, saveOptionalMemory, loadOptionalMemory
} from "../src/modules/memory.ts";

const message = {
  messageId: "m1", platform: "twitch", channelId: "100000001",
  username: "viewer", text: "@example_bot hi"
};

function fakeHandlers() {
  const calls = [];
  return {
    calls,
    handlers: {
      async save() { calls.push("save"); },
      async load() { calls.push("load"); return [{ username: "viewer", text: "context" }]; },
      async cleanup() { calls.push("cleanup"); }
    }
  };
}

test("explicit D1 selections retain memory reads, writes, and cleanup", async () => {
  const { calls, handlers } = fakeHandlers();
  const { memory, cleanup } = createMemoryModules({ MODULE_MEMORY: "d1", MODULE_MEMORY_CLEANUP: "d1" }, handlers);
  await saveOptionalMemory(memory, message, () => {});
  assert.deepEqual(await loadOptionalMemory(memory, message, () => {}), [
    { username: "viewer", text: "context" }
  ]);
  await cleanup.run();
  assert.deepEqual(calls, ["save", "load", "cleanup"]);
});

test("disabling memory does not disable retention cleanup", async () => {
  const { calls, handlers } = fakeHandlers();
  const { memory, cleanup } = createMemoryModules(
    { MODULE_MEMORY: "disabled", MODULE_MEMORY_CLEANUP: "d1" }, handlers
  );
  await saveOptionalMemory(memory, message, () => {});
  assert.deepEqual(await loadOptionalMemory(memory, message, () => {}), []);
  await cleanup.run();
  assert.deepEqual(calls, ["cleanup"]);
});

test("memory write and read failures degrade gracefully", async () => {
  const { handlers } = fakeHandlers();
  handlers.save = async () => { throw new Error("D1 down"); };
  handlers.load = async () => { throw new Error("D1 down"); };
  const { memory } = createMemoryModules({ MODULE_MEMORY: "d1", MODULE_MEMORY_CLEANUP: "d1" }, handlers);
  const logs = [];
  await saveOptionalMemory(memory, message, (event, fields) => logs.push({ event, fields }));
  assert.deepEqual(await loadOptionalMemory(memory, message, (event, fields) => logs.push({ event, fields })), []);
  assert.deepEqual(logs.map(e => e.event), ["memory_save_failed", "memory_load_failed"]);
  assert.ok(logs.every(e => e.fields.continuedWithoutMemory));
});

test("unknown module selections throw instead of silently disabling retention", () => {
  const { handlers } = fakeHandlers();
  assert.throws(() => createMemoryModules({ MODULE_MEMORY: "typo" }, handlers), /MODULE_MEMORY/);
  assert.throws(() => createMemoryModules({ MODULE_MEMORY: "d1", MODULE_MEMORY_CLEANUP: "typo" }, handlers), /MODULE_MEMORY_CLEANUP/);
});

test("cleanup can be disabled separately (with operational retention warning)", async () => {
  const { calls, handlers } = fakeHandlers();
  const { memory, cleanup } = createMemoryModules(
    { MODULE_MEMORY: "d1", MODULE_MEMORY_CLEANUP: "disabled" }, handlers
  );
  await saveOptionalMemory(memory, message, () => {});
  await cleanup.run();
  assert.deepEqual(calls, ["save"]);
});
