import test from "node:test";
import assert from "node:assert/strict";
import { selectModule } from "../src/modules/registry.ts";
import { createMemoryModule, createMemoryCleanupModule } from "../src/modules/memory.ts";
import { createTwitchReplyModule } from "../src/modules/reply.ts";
import { createModelSelectionModule } from "../src/modules/model-selection.ts";
import { createQuotaModule } from "../src/modules/quota.ts";

test("shared resolver returns exact allowlisted module object", () => {
  const instance = { id: "known" };
  assert.strictEqual(
    selectModule("known", { known: instance }, "invalid"),
    instance
  );
});

test("shared resolver rejects unknown, disabled and prototype property names", () => {
  for (const name of ["disabled", "unknown", "", "toString", "__proto__", "constructor"]) {
    assert.throws(
      () => selectModule(name, { allowed: {} }, "unregistered module"),
      /unregistered module/
    );
  }
});

test("each existing module keeps its own invalid-selection error", () => {
  assert.throws(() => createMemoryModule({ MODULE_MEMORY: "invalid" }), /MODULE_MEMORY/);
  assert.throws(() => createMemoryCleanupModule({ MODULE_MEMORY_CLEANUP: "invalid" }), /MODULE_MEMORY_CLEANUP/);
  assert.throws(() => createTwitchReplyModule({ MODULE_TWITCH_REPLY: "invalid" }), /MODULE_TWITCH_REPLY/);
  assert.throws(() => createModelSelectionModule({ MODULE_MODEL_SELECTION: "invalid" }), /MODULE_MODEL_SELECTION/);
  assert.throws(() => createQuotaModule({ MODULE_QUOTA: "invalid" }), /MODULE_QUOTA/);
});

test("memory disabled and maintenance enabled remain independently selectable", async () => {
  const memory = createMemoryModule({ MODULE_MEMORY: "disabled" });
  assert.deepEqual(await memory.load({
    messageId: "m", platform: "twitch", channelId: "1", username: "u", text: "text"
  }), []);
  const cleanup = createMemoryCleanupModule({ MODULE_MEMORY_CLEANUP: "d1" }, {
    save: async () => {},
    load: async () => [],
    cleanup: async () => {}
  });
  await cleanup.run();
});
