// The run's process's writes of who drives its browser (browser-hold.ts), over a stand-in of the server's settings whose
// write is slow, as a store's commit can be: a quick take and hand-back land in order, and a take an earlier process of
// the run left is gone once a new process starts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserHeld, browserHoldKey, browserHoldWriter } from "../dist/browser-hold.js";

function memorySettings(beforePublish = async () => {}) {
  const rows = new Map();
  return {
    get: async (key) => rows.has(key) ? JSON.parse(rows.get(key)) : undefined,
    put: async (key, value) => void rows.set(key, JSON.stringify(value)),
    browserHoldText: async (id) => rows.get(browserHoldKey(id)),
    async moveBrowserHold(id, change) {
      const key = browserHoldKey(id);
      if (change.kind === "publish") await beforePublish();
      if (rows.get(key) !== change.expected) return false;
      if (change.kind === "clear") return rows.delete(key);
      rows.set(key, change.value);
      return true;
    },
  };
}

test("a take handed back at once leaves no take: the hand-back's removal waits for the take's write", async () => {
  const ready = Promise.withResolvers();
  const settings = memorySettings(() => ready.promise);
  const writer = browserHoldWriter(settings, { runId: "run-1", epoch: 1 });
  const take = writer.held(writer.binding, "ar-run-1-1", true, 0, 1);
  const back = writer.held(writer.binding, "ar-run-1-1", false, 0, 1);
  ready.resolve();
  await Promise.all([take, back]);
  assert.equal(await browserHeld(settings, "run-1"), false, "handed back: the agent drives");
  await writer.held(writer.binding, "ar-run-1-1", true, 0, 2);
  assert.equal(await browserHeld(settings, "run-1"), true, "taken again: the owner drives");
});

test("a new process of the run starts with nobody holding its browser: a take an earlier one left is gone", async () => {
  const settings = memorySettings();
  const key = browserHoldKey("run-2");
  const at = new Date(0).toISOString();
  await settings.put(key, { session: "ar-run-2-1", at, epoch: 1 });
  const writer = browserHoldWriter(settings, { runId: "run-2", epoch: 1 });
  await writer.held(writer.binding, "ar-run-2-2", false, 0, 1);
  assert.equal(await browserHeld(settings, "run-2"), false);
  await settings.put(key, { session: "ar-run-2-3", at, epoch: 2 });
  const older = browserHoldWriter(settings, { runId: "run-2", epoch: 1 });
  await older.held(older.binding, "ar-run-2-3", false, 0, 1);
  assert.equal(await browserHeld(settings, "run-2"), true, "a later claim's take stays");
});
